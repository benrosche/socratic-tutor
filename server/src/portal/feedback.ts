/**
 * What happens to feedback after a student sends it, in the background.
 *
 * At once, Claude checks each comment for danger to someone and the owners are told.
 * Every Monday at 7:00 AM Claude summarizes the anonymous comments for each person,
 * and staff get an email. Each step is saved before the next begins and is tried again
 * until it works, so a restart neither loses nor repeats anything.
 *
 * Nothing here may record when an anonymous comment was written, not even in the cost
 * overview or the log: next to the sign-ins, a time would show who wrote it.
 */
import { UnusableAnswer, type FeedbackReader } from './claude.js';
import { withoutName } from './checks.js';
import {
    claimEmail, commentsToSummarize, emailLater, emailSent, finishCheck, logSummaryCall, namesIn, openWeeks, runningCourses, saveSummary,
    skipWeek, uncheckedComments, writeWeekEmails, type Email, type NewComment, type Person, type WeekPart,
} from './data.js';
import { NotSent, type SendEmail } from './email.js';
import { summaryMonday, summaryTime, toLocalInput } from './time.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Attempts at one answer that Claude gives but that cannot be used. */
const TRIES = 3;
/** After this, a Monday is closed without the summary, so that the others go out. */
const GIVE_UP_SUMMARY = 24 * HOUR;
const GIVE_UP_EMAIL = 72 * HOUR;
/** Characters per summary, far more than a class writes. The rest waits for the next one. */
const MOST = 400_000;

export interface FeedbackJob {
    wake(): void;
    /** Resolves when there is nothing left to do right now. */
    idle(): Promise<void>;
    start(): void;
}

type Name = Awaited<ReturnType<typeof namesIn>>[number];

/** First names that are also ordinary words. Alone, they are left in the text. */
const WORDS = new Set(['will', 'may', 'mark', 'grace', 'faith', 'hope', 'joy', 'rose', 'summer', 'june', 'april', 'august', 'art', 'bill', 'long', 'an', 'so', 'can', 'the', 'and', 'you', 'way', 'wing', 'sun', 'sky', 'dean', 'chase', 'grant', 'young', 'king', 'price', 'case', 'he', 'me', 'my', 'in', 'no', 'do', 'to', 'it', 'we', 'is', 'as', 'at', 'by', 'go', 'if', 'on', 'or', 'up', 'us', 'am']);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Takes the names on the class list out of a comment. Nicknames and other names stay. */
export function withoutNames(text: string, people: Name[], recipientId: number): string {
    let out = text;
    // Staff first, so that a shared first name counts as theirs.
    for (const p of [...people].sort((a, b) => Number(a.role === 'student') - Number(b.role === 'student'))) {
        const label = p.role === 'student' ? '[student]' : p.id === recipientId ? '[recipient]' : '[other instructor]';
        out = withoutName(out, p).replaceAll('[student]', label === '[student]' ? label : '\u0000').replaceAll('\u0000', label);
        for (const part of p.name.split(/[\s,]+/).filter((s) => s.length >= 2 && !WORDS.has(s.toLowerCase()))) {
            // Students' and very short names only when capitalized: some are words in lower case.
            out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_[])${escape(part)}(?![\\p{L}\\p{N}_\\]])`, p.role === 'student' || part.length < 3 ? 'gu' : 'giu'), label);
        }
    }
    // "Ada Demo" can end up as two.
    return out.replace(/(\[(?:student|recipient|other instructor)\])(?:\s+\1)+/g, '$1');
}

const wordsOf = (s: string): string[] => s.toLowerCase().replace(/[’]/g, "'").match(/[\p{L}\p{N}']+/gu) ?? [];

/** Whether a text repeats six words in a row from a comment, or carries a link or an address. */
export function givesAway(text: string, comments: string[]): boolean {
    if (/https?:|www\.|\S@\S/i.test(text)) return true;
    const runs = (s: string): string[] => {
        const w = wordsOf(s);
        return w.slice(5).map((_, i) => w.slice(i, i + 6).join(' '));
    };
    const said = new Set(runs(text));
    return comments.some((c) => runs(c).some((r) => said.has(r)));
}

const NO_DETAILS = 'Claude flagged a comment as urgent but could not describe it without giving away its wording.';
const NOT_READ = 'Claude could not read one comment, so it is not known whether it is urgent.';

export function createFeedbackJob(options: {
    reader: FeedbackReader;
    /** Null while no email service is set up: everything then appears only in the portal. */
    send: SendEmail | null;
    origin: string | null;
    now?: () => Date;
}): FeedbackJob {
    const { reader, send, origin, now = () => new Date() } = options;
    const firstName = (p: Person) => p.name.trim().split(/\s+/)[0] || p.github || 'there';
    const link = (course: string) => (origin ? `${origin}/portal/c/${course}/feedback` : 'the Feedback page of the portal');

    /** What failed, and when to try it again. Forgotten on restart, which only means an earlier try. */
    const waiting = new Map<string, { tries: number; until: number }>();
    const mayTry = (key: string) => (waiting.get(key)?.until ?? 0) <= now().getTime();
    const failed = (key: string, what: string, err: unknown): number => {
        const tries = (waiting.get(key)?.tries ?? 0) + 1;
        waiting.set(key, { tries, until: now().getTime() + Math.min(5 * 2 ** (tries - 1), 60) * MINUTE });
        console.error(`[feedback] ${what}: ${(err as Error).message}. Trying again later.`);
        return tries;
    };

    async function checkComment(c: NewComment, people: Name[]): Promise<void> {
        const key = `comment ${c.id}`;
        if (!mayTry(key)) return;
        let about: string | null = null;
        try {
            const answer = await reader.readComment(withoutNames(c.body, people, c.recipient_id));
            if (answer.urgent) {
                const text = answer.about.trim().slice(0, 1000);
                about = !text || givesAway(text, [c.body]) ? NO_DETAILS : text;
            }
        } catch (err) {
            // No comment id in the log: together with its time it would point to the author.
            if (failed(key, 'cannot check a comment', err) < TRIES || !(err instanceof UnusableAnswer)) return;
            about = NOT_READ;
        }
        const at = now();
        const to = people.find((p) => p.id === c.recipient_id)?.name || 'an instructor';
        await finishCheck(c, about === null ? null : {
            about,
            email: send && {
                subject: 'Urgent feedback in the course portal',
                body: `Hello,\n\nA comment for ${to} may need attention today. In Claude's words:\n\n${about}\n\n${c.signed
                    ? 'The student gave their name. You can read the comment here:'
                    : 'It was written anonymously, so the original is not shown and the portal does not know who wrote it.\n'}\n${link(c.course)}\n\nClaude\n`,
            },
        }, at, toLocalInput(at).slice(0, 10));
        waiting.delete(key);
    }

    async function summarize(p: Person, monday: string, people: Name[]): Promise<void> {
        const key = `summary ${p.id} ${monday}`;
        if (!mayTry(key)) return;
        let size = 0;
        const comments = (await commentsToSummarize(p.id)).filter((c) => (size += c.body.length) <= MOST);
        if (comments.length === 0) return skipWeek(p, monday, 0);
        try {
            const texts = comments.map((c) => withoutNames(c.body, people, p.id));
            for (let i = 0; ; i++) {
                const answer = await reader.summarize(texts, i > 0);
                await logSummaryCall(p.course, answer.usage, now());
                const actions = answer.actions.map((a) => a.trim()).filter(Boolean).slice(0, 3);
                const body = answer.summary.trim()
                    + (actions.length ? `\n\nSuggested ${actions.length === 1 ? 'action' : 'actions'}:\n${actions.map((a) => `- ${a}`).join('\n')}` : '');
                if (answer.summary.trim() && body.length <= 6000 && !givesAway(body, comments.map((c) => c.body))) {
                    await saveSummary(p, comments.map((c) => c.id), body, monday);
                    waiting.delete(key);
                    return;
                }
                if (i + 1 === TRIES) throw new Error('every summary repeated a comment or was empty');
            }
        } catch (err) {
            if (err instanceof UnusableAnswer) await logSummaryCall(p.course, err.usage, now());
            failed(key, 'cannot write a summary', err);
            if (now().getTime() > summaryTime(monday).getTime() + GIVE_UP_SUMMARY) await skipWeek(p, monday, comments.length);
        }
    }

    /** The Monday email. Summaries address the person the comments are for as "you". */
    function compose(title: string, reader: Person, parts: WeekPart[]): Email | null {
        if (!parts.some((x) => x.comments + x.missed + x.signed > 0)) return null;
        const section = (x: WeekPart): string => {
            const own = x.recipient.id === reader.id;
            const who = own ? 'you' : firstName(x.recipient);
            const n = x.comments + x.missed;
            const were = (k: number, kind: string) => `${k === 1 ? 'was' : 'were'} ${k} ${kind} ${k === 1 ? 'comment' : 'comments'}`;
            if (n + x.signed === 0) return `There were no comments for ${who}.`;
            return [
                n > 0 && `There ${were(n, 'anonymous')} for ${who}.${x.summary && !own ? ` In this summary, "you" means ${who}.` : ''}`,
                x.summary,
                x.missed > 0 && `I could not summarize ${n === 1 ? 'it' : 'them'} this time, so I will try again next Monday.`,
                x.signed > 0 && `There ${n > 0 ? 'also ' : ''}${were(x.signed, 'signed')} for ${who}, which you can read in the portal.`,
            ].filter(Boolean).join('\n\n');
        };
        // Late only if something went wrong at 7:00 AM.
        const greeting = Number(toLocalInput(now()).slice(11, 13)) < 12 ? 'Good morning' : 'Hello';
        // The reader's own comments first.
        const ordered = [...parts].sort((a, b) => Number(b.recipient.id === reader.id) - Number(a.recipient.id === reader.id));
        return {
            subject: `Your weekly student feedback: ${title}`,
            body: [
                `${greeting} ${firstName(reader)},`,
                `Here is your weekly summary of the student feedback in ${title}.`,
                ...ordered.map(section),
                `You can find all summaries in the course portal:\n${link(reader.course)}`,
                'Have a good week!\nClaude',
                parts.some((x) => x.summary) && 'PS: I am an AI model and wrote this from the anonymous comments. The originals have been deleted.',
            ].filter(Boolean).join('\n\n') + '\n',
        };
    }

    async function mondays(titles: Map<string, string>, unchecked: Set<number>): Promise<void> {
        const monday = summaryMonday(now());
        for (const [course, title] of titles) {
            const open = await openWeeks(course, monday);
            if (open.length > 0) {
                const people = await namesIn(course);
                // A comment is checked for urgency before a summary may delete it.
                for (const p of open) if (!unchecked.has(p.id)) await summarize(p, monday, people);
                if ((await openWeeks(course, monday)).length > 0) continue;
            }
            await writeWeekEmails(course, monday, now(), (r, parts) => (send ? compose(title, r, parts) : null));
        }
    }

    async function sendEmails(): Promise<void> {
        if (!send) return;
        for (;;) {
            const at = now();
            const email = await claimEmail(at, new Date(at.getTime() + 10 * MINUTE));
            if (!email) return;
            try {
                await send({ to: email.to, subject: email.subject, text: email.body });
                await emailSent(email.id, now());
            } catch (err) {
                if (!(err instanceof NotSent) && !email.urgent) {
                    console.error(`[feedback] email ${email.id} may not have been sent: ${(err as Error).message}. Not sent again, so that it cannot arrive twice.`);
                    continue;
                }
                const next = new Date(at.getTime() + Math.min(5 * 2 ** (email.tries - 1), 120) * MINUTE);
                const giveUp = next.getTime() > email.created_at.getTime() + GIVE_UP_EMAIL;
                console.error(`[feedback] email ${email.id} not sent: ${(err as Error).message}. ${giveUp ? 'Giving up.' : 'Trying again later.'}`);
                await emailLater(email.id, giveUp ? null : next);
            }
        }
    }

    async function round(): Promise<void> {
        const names = new Map<string, Name[]>();
        for (const c of await uncheckedComments()) {
            if (!names.has(c.course)) names.set(c.course, await namesIn(c.course));
            await checkComment(c, names.get(c.course)!);
        }
        const unchecked = new Set((await uncheckedComments()).map((c) => c.recipient_id));
        await sendEmails();
        await mondays(await runningCourses(), unchecked);
        await sendEmails();
    }

    let running: Promise<void> | null = null;
    let again = false;
    const wake = (): void => {
        again = true;
        running ??= (async () => {
            while (again) {
                again = false;
                await round().catch((err) => console.error('[feedback] job failed, trying again later', err));
            }
        })().finally(() => { running = null; });
    };
    return {
        wake,
        async idle() {
            while (running) await running;
        },
        start() {
            wake();
            setInterval(wake, MINUTE).unref();
        },
    };
}

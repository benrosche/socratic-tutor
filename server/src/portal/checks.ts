/**
 * Checking homework answers with Claude, in the background.
 *
 * An upload or a reply is stored first and marked with check_after. Workers here take
 * marked turns one at a time, ask Claude, and apply the rules. If Claude is slow or
 * down, or the server restarts, the mark stays and the turn is tried again, so no
 * answer is ever lost.
 */
import { getPool } from '../db.js';
import { ClaudeUnavailable, UnusableAnswer, type Judge, type Judgment, type Usage } from './claude.js';
import { limitsOf, transaction, type Status } from './data.js';
import { sameWork } from './homework.js';
import { isPast, nextMidnight, startOfDay } from './time.js';

/** Wrong uploads, or replies that miss the question, before an exercise goes to staff. */
export const TRIES = 3;

const MINUTE = 60_000;
/** Longer than a call can take, so a check is only repeated when its server is gone. */
const LEASE = 5 * MINUTE;
const RETRY_UNAVAILABLE = 10 * MINUTE;
const RETRY_UNUSABLE = 1 * MINUTE;
const UNUSABLE_LIMIT = 3;
/** How long after closing a check that cannot run is still tried. Then staff decide. */
const GIVE_UP = 48 * 60 * MINUTE;
const WORKERS = 4;

export interface Checker {
    /** Something new is waiting. */
    wake(): void;
    /** Resolves when nothing is being checked. */
    idle(): Promise<void>;
    /** Also looks for delayed checks every half minute. */
    start(): void;
}

interface Job {
    id: number;
    person_id: number;
    assignment_id: number;
    task_id: string;
    source: 'upload' | 'tutor';
    work: string;
    message: string | null;
    check_tries: number;
    course: string;
    closes_at: Date;
    name: string;
    github: string | null;
    email: string | null;
    starter: string | null;
    status: Status;
    /** The upload that counts. */
    turn_id: number | null;
}

interface Turn {
    id: number;
    source: 'upload' | 'tutor';
    work: string;
    message: string | null;
    judgment: Outcome['judgment'] | null;
    reply: string | null;
    note: string | null;
    created_at: Date;
}

/** What a finished check does to the exercise. */
interface Outcome {
    judgment: 'question' | 'hint' | 'blank' | 'accepted' | 'retry' | 'staff';
    reply: string | null;
    note: string;
    /** Known from an earlier upload of the same answer, so it is not another try. */
    known?: boolean;
}

const NEUTRAL = {
    hint: 'This does not solve the exercise yet. Read the question again and go through your code step by step. The tutor in Positron can help you.',
    question: 'How does your answer solve the exercise? Explain it in one or two sentences.',
    staff: 'Your instructors will look at this one.',
};

/** Whether a message contains a line of the solution that the student has not written or been given. */
export function revealsSolution(message: string, solution: string, known: string): boolean {
    const squash = (s: string) => s.replace(/\s+/g, '');
    const said = squash(message);
    const seen = squash(known);
    let code = false;
    return solution.split('\n').some((raw) => {
        const line = raw.trim();
        if (/^(`{3,}|~{3,})/.test(line)) {
            code = !code;
            return false;
        }
        if (code && line.startsWith('#')) return false;
        const text = squash(code ? line.replace(/\s#.*$/, '') : line.replace(/^[-*]\s+/, ''));
        return text.length >= (code ? 8 : 30) && said.includes(text) && !seen.includes(text);
    });
}

/** Takes the student's own name and username out of what they wrote. */
export function withoutName(text: string, who: { name: string; github: string | null; email: string | null }): string {
    const turned = who.name.includes(',') ? who.name.split(',').map((s) => s.trim()).reverse().join(' ') : '';
    return [who.email, turned, who.github, who.name]
        .filter((s): s is string => !!s && s.length >= 4)
        .reduce((out, s) => out.replace(
            new RegExp(`(?<![\\w])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![\\w])`, 'gi'), '[student]'), text);
}

async function claim(now: Date): Promise<Job | null> {
    const { rows } = await getPool().query<{ id: string }>(
        `update turns set check_after = $2, check_delay = null
         where id = (select id from turns where check_after <= $1 order by check_after, id limit 1 for update skip locked)
         returning id`,
        [now, new Date(now.getTime() + LEASE)]
    );
    if (rows.length === 0) return null;
    const { rows: jobs } = await getPool().query<Job>(
        `select t.id::int, t.person_id::int, t.assignment_id::int, t.task_id, t.source, t.work, t.message, t.check_tries,
                a.course, a.closes_at, p.name, p.github, p.email, e.starter, s.status, s.turn_id::int
         from turns t
         join assignments a on a.id = t.assignment_id
         join people p on p.id = t.person_id
         join exercise_status s using (person_id, assignment_id, task_id)
         left join assignment_exercises e on e.assignment_id = t.assignment_id and e.task_id = t.task_id and e.removed_at is null
         where t.id = $1`,
        [rows[0].id]
    );
    return jobs[0] ?? null;
}

/** An upload counts while it is the current one, a reply while its question is open. */
const stillCounts = (job: Job, now: { status: Status; turn_id: number | null }): boolean =>
    now.turn_id !== null && (job.source === 'upload'
        ? now.status === 'submitted' && now.turn_id === job.id
        : now.status === 'follow_up' && now.turn_id === job.turn_id);

const drop = (job: Job) => getPool().query('update turns set check_after = null where id = $1', [job.id]);

async function delay(job: Job, reason: 'claude' | 'limit' | 'solution', until: Date): Promise<void> {
    await getPool().query(
        'update turns set check_after = $2, check_delay = $3 where id = $1 and check_after is not null', [job.id, until, reason]);
}

async function logCall(job: Job, usage: Usage, at: Date): Promise<void> {
    await getPool().query(
        `insert into claude_calls (course, person_id, turn_id, model, input_tokens, cached_tokens, output_tokens, dollars, at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [job.course, job.person_id, job.id, usage.model, usage.input, usage.cached, usage.output, usage.dollars, at]
    );
}

async function callsToday(job: Job, at: Date): Promise<{ student: number; course: number }> {
    const { rows } = await getPool().query<{ student: number; course: number }>(
        `select count(*) filter (where person_id = $2)::int as student, count(*)::int as course
         from claude_calls where course = $1 and at >= $3`, [job.course, job.person_id, startOfDay(at)]);
    return rows[0];
}

/** The solution, and since when it is loaded. */
async function solutionFor(job: Job): Promise<{ solution: string; updated_at: Date } | undefined> {
    const { rows } = await getPool().query<{ solution: string; updated_at: Date }>(
        `select solution, updated_at from tasks where course = $1 and task_id = $2 and solution <> ''`, [job.course, job.task_id]);
    return rows[0];
}

/** After closing, the student can neither answer a question nor try again, so staff decide. */
function afterClosing(o: Outcome): Outcome {
    const why = o.judgment === 'question' ? 'The answer looks right, but the homework closed before Claude could ask about it.'
        : o.judgment === 'hint' ? 'The answer looks wrong, but the homework closed before the student could try again.'
        : o.judgment === 'retry' ? 'The reply misses the question, but the homework closed before the student could try again.'
        : null;
    return why ? { judgment: 'staff', reply: NEUTRAL.staff, note: `${why} ${o.note}` } : o;
}

async function apply(job: Job, o: Outcome, at: Date): Promise<void> {
    await transaction(async (db) => {
        await db.query('select 1 from people where id = $1 for update', [job.person_id]);
        const key = [job.person_id, job.assignment_id, job.task_id];
        const { rows: [now] } = await db.query<{ status: Status; turn_id: number | null; attempts: number }>(
            `select status, turn_id::int, attempts from exercise_status where person_id = $1 and assignment_id = $2 and task_id = $3`, key);
        await db.query(
            'update turns set judgment = $2, reply = $3, note = $4, check_after = null, check_delay = null where id = $1',
            [job.id, o.judgment, o.reply, o.note]
        );
        // A new upload or a decision by staff in the meantime wins. The judgment is kept on record.
        if (!stillCounts(job, now)) return;

        let attempts = now.attempts;
        let status: Status = now.status;
        let result: 'hint' | 'staff' | null = null;
        if (o.judgment === 'question') status = 'follow_up';
        if (o.judgment === 'accepted') status = 'accepted';
        if (o.judgment === 'blank') [status, result] = ['open', 'hint'];
        if (o.judgment === 'hint') {
            if (!o.known) attempts++;
            [status, result] = attempts >= TRIES ? ['submitted', 'staff'] : ['open', 'hint'];
        }
        if (o.judgment === 'retry') {
            const { rows: [missed] } = await db.query<{ n: number }>(
                `select count(*)::int as n from turns where person_id = $1 and assignment_id = $2 and task_id = $3 and id > $4 and judgment = 'retry'`,
                [...key, now.turn_id]);
            if (missed.n >= TRIES) [status, result] = ['submitted', 'staff'];
        }
        if (o.judgment === 'staff') [status, result] = ['submitted', 'staff'];

        await db.query(
            `update exercise_status set status = $4, result = $5, attempts = $6, accepted_by = null,
                    accepted_at = $7, updated_at = $8
             where person_id = $1 and assignment_id = $2 and task_id = $3`,
            [...key, status, result, attempts, status === 'accepted' ? at : null, at]
        );
    });
}

export function createChecker(options: { judge: Judge; now?: () => Date }): Checker {
    const { judge, now = () => new Date() } = options;
    /** Calls under way, which are not in the database yet but count for the limits. */
    const calling = new Set<Job>();

    async function check(job: Job): Promise<void> {
        const at = now();
        if (job.starter === null || !stillCounts(job, job)) {
            await drop(job);
            return;
        }
        const handOver = (note: string) => apply(job, { judgment: 'staff', reply: NEUTRAL.staff, note }, at);
        const wait = async (reason: 'claude' | 'limit' | 'solution', until: Date): Promise<void> => {
            if (at.getTime() > job.closes_at.getTime() + GIVE_UP) await handOver('Claude could not check this before the homework closed.');
            else await delay(job, reason, until);
        };

        const task = await solutionFor(job);
        if (!task) return wait('solution', new Date(at.getTime() + RETRY_UNAVAILABLE));

        const { rows: turns } = await getPool().query<Turn>(
            `select id::int, source, work, message, judgment, reply, note, created_at from turns
             where person_id = $1 and assignment_id = $2 and task_id = $3 and id <= $4 order by id`,
            [job.person_id, job.assignment_id, job.task_id, job.id]
        );
        const upload = turns.find((t) => t.id === job.turn_id)!;
        const { solution } = task;
        const finish = (o: Outcome, when = at) => apply(job, isPast(at, job.closes_at) ? afterClosing(o) : o, when);

        // The same answer, or the same reply about it, gets the same result without asking again,
        // unless the solution was loaded anew since.
        const earlier = [...turns].reverse().find((t) => t.id < job.id && t.source === job.source && t.judgment && t.created_at > task.updated_at
            && (job.source === 'upload' ? sameWork(t.work, job.work) : t.id > upload.id && t.message === job.message));
        if (earlier) return finish({ judgment: earlier.judgment!, reply: earlier.reply, note: earlier.note ?? '', known: true });

        const limits = await limitsOf(job.course);
        if (upload.work.length > limits.answerLength) {
            return finish({
                judgment: 'blank', note: 'Too long to be checked.',
                reply: 'This answer is too long to be checked. Remove printed output and data from this exercise and keep only your code and your text.',
            });
        }
        const used = await callsToday(job, at);
        const others = [...calling].filter((c) => c.course === job.course);
        if (used.student + others.filter((c) => c.person_id === job.person_id).length >= limits.perStudent
            || used.course + others.length >= limits.perCourse) return wait('limit', nextMidnight(at));
        calling.add(job);

        const input = {
            exercise: job.starter, solution, work: withoutName(upload.work, job),
            hints: [...new Set(turns.filter((t) => t.judgment === 'hint' && t.reply).map((t) => t.reply!))].slice(-5),
        };
        // Lines the student already has are no secret.
        const known = `${job.starter}\n${upload.work}`;
        const say = (j: Judgment<string>, fallback: string): string => {
            const message = j.message.trim().slice(0, 1500);
            return !message || revealsSolution(message, solution, known) ? fallback : message;
        };

        try {
            let outcome: Outcome;
            let judged: Judgment<string>;
            if (job.source === 'upload') {
                const j = judged = await judge.checkWork(input);
                outcome = j.verdict === 'right' ? { judgment: 'question', reply: say(j, NEUTRAL.question), note: j.note }
                    : { judgment: j.verdict === 'wrong' ? 'hint' : 'blank', reply: say(j, NEUTRAL.hint), note: j.note };
            } else {
                const replies = turns.filter((t) => t.id > upload.id && t.id < job.id && t.source === 'tutor');
                const j = judged = await judge.checkReply({
                    ...input, question: upload.reply ?? '', reply: withoutName(job.message ?? '', job),
                    exchange: replies.map((t) => ({ student: withoutName(t.message ?? '', job), claude: t.reply ?? '' })),
                });
                outcome = { judgment: j.verdict === 'understood' ? 'accepted' : 'retry', reply: say(j, j.verdict === 'understood' ? 'Thank you.' : NEUTRAL.question), note: j.note };
            }
            if (judged.addressesChecker && (outcome.judgment === 'question' || outcome.judgment === 'accepted')) {
                outcome = { judgment: 'staff', reply: NEUTRAL.staff, note: `The answer contains text addressed to the checker. ${judged.note}` };
            }
            await logCall(job, judged.usage, at);
            await finish(outcome, now());
        } catch (err) {
            if (err instanceof ClaudeUnavailable) {
                console.error(`[homework] Claude cannot be reached (${err.message}). Trying again later.`);
                await wait('claude', new Date(at.getTime() + RETRY_UNAVAILABLE));
            } else if (err instanceof UnusableAnswer) {
                console.error(`[homework] no usable judgment for turn ${job.id}: ${err.message}`);
                await logCall(job, err.usage, at);
                if (job.check_tries + 1 >= UNUSABLE_LIMIT) {
                    await handOver('Claude gave no usable judgment.');
                } else {
                    await getPool().query('update turns set check_tries = check_tries + 1 where id = $1', [job.id]);
                    await wait('claude', new Date(at.getTime() + RETRY_UNUSABLE));
                }
            } else throw err;
        } finally {
            calling.delete(job);
        }
    }

    const running = new Set<Promise<void>>();
    let signal = 0;

    async function work(): Promise<void> {
        for (;;) {
            const seen = signal;
            const job = await claim(now());
            if (job) await check(job).catch((err) => console.error(`[homework] check of turn ${job.id} failed`, err));
            else if (seen === signal) return;
        }
    }
    const wake = (): void => {
        signal++;
        while (running.size < WORKERS) {
            const p: Promise<void> = work()
                .catch((err) => console.error('[homework] cannot look for answers to check', err))
                .finally(() => running.delete(p));
            running.add(p);
        }
    };
    return {
        wake,
        async idle() {
            while (running.size > 0) await Promise.all(running);
        },
        start() {
            wake();
            setInterval(wake, 30_000).unref();
        },
    };
}

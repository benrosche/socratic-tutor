/** The portal's pages. Everything under /portal/c/:course requires a roster entry in that course. */
import crypto from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { tutorActivity } from '../dashboard.js';
import { tutorAccess } from '../db.js';
import { normalizeStudent } from '../usernames.js';
import { TRIES } from './checks.js';
import type { PortalConfig } from './config.js';
import {
    addExercise, assignments, checkUsage, claimRosterEntries, classTable, conversation, createCourse, createSession, deleteSession, dueFor, editExercise, ExerciseProblem, exercises, exerciseStates,
    extensions, feedbackBoxes, feedbackNews, findAssignment, findPerson, findSubmission, hasClass, issueToken, limitHits, saveTutorAccess, landingCourse, limitsOf, markOpened, nextTaskId, openWeeks, peopleForAccount, personDetails, PersonProblem, renameCourse, revokeToken,
    roster, saveFeedback, saveLimits, saveReply, savePerson, sessionAccount, setArchived, staffOf, setExtension, setRemoved, setStatus, statusChanges, submissions, summarize, tokenInfo, withSolution,
    type Assignment, type Exercise, type ExerciseState, type Limits, type Membership, type Person, type PersonDetails, type Role, type Summary, type Turn,
} from './data.js';
import { bulkZip, downloadName, sendFile } from './downloads.js';
import { exerciseTemplate, readExercise } from './homework.js';
import { html, page, SCRIPT, STYLE, type Html } from './html.js';
import { randomToken, rateLimiter, readCookie, requireSameOrigin } from './security.js';
import { formatExact, formatTime, isPast, parseLocal, startOfDay, summaryMonday, summaryTime, toLocalInput } from './time.js';
import { acceptUpload, inspect, MAX_BYTES, UploadProblem } from './upload.js';

interface Locals {
    me: Membership;
    /** All courses of whoever is signed in. */
    mine: Membership[];
    /** Whether this course has students or homework, not only the tutor. */
    classroom: boolean;
}
type PortalResponse = Response<unknown, Locals & Record<string, unknown>>;

const isStaff = (p: Person): boolean => p.role === 'instructor' || p.role === 'owner';
const displayName = (p: Person): string => p.name || p.github || 'Unnamed';
const githubLabel = (p: Person): string => p.github || 'no GitHub username yet';
const home = (p: Person): string => `/portal/c/${encodeURIComponent(p.course)}`;

const DAY = 24 * 60 * 60_000;

export function portalRouter(config: PortalConfig): Router {
    const router = Router();
    const { origin, identity, storage, now, checker, feedback } = config;

    router.use((_req, res, next) => {
        res.set({
            'Cache-Control': 'private, no-store',
            'Content-Security-Policy':
                "default-src 'none'; style-src 'self'; script-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
            'X-Content-Type-Options': 'nosniff',
            // Not no-referrer: that would blank the Origin header our form check needs.
            'Referrer-Policy': 'same-origin',
        });
        next();
    });

    if (!origin || !identity || !storage) {
        router.use((_req, res) => {
            res.status(503).type('text/plain').send(
                'The course portal is not set up on this server.\n' +
                'It needs PORTAL_URL, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and UPLOAD_DIR.'
            );
        });
        return router;
    }

    router.get('/portal.css', (_req, res) => { res.type('css').send(STYLE); });
    router.get('/portal.js', (_req, res) => { res.type('js').send(SCRIPT); });

    // The server answers on more than one address (Railway's and our own). Cookies and
    // sign-in belong to one, so pages opened on another move over.
    router.use((req, res, next) => {
        if (req.method === 'GET' && req.get('host') !== new URL(origin).host) res.redirect(302, origin + req.originalUrl);
        else next();
    });
    router.use(requireSameOrigin(origin));
    router.use(express.urlencoded({ extended: false, limit: '100kb' }));

    // --- signing in ------------------------------------------------------------

    const secure = origin.startsWith('https://');
    // The __Host- prefix makes the browser itself refuse a cookie set by any other host.
    const SESSION = secure ? '__Host-portal' : 'portal';
    const OAUTH = secure ? '__Host-portal-oauth' : 'portal-oauth';
    const cookie = { httpOnly: true, secure, sameSite: 'lax' as const, path: '/' };
    const redirectUri = `${origin}/portal/callback`;

    // Generous, because a whole classroom can share one campus address.
    const signIns = rateLimiter(150, 10);
    const uploads = rateLimiter(20, 10);
    const replies = rateLimiter(60, 10);
    const tokens = rateLimiter(10, 10);

    const show = (res: Response, title: string, body: Html, status = 200): void => {
        res.status(status).type('html').send(page({ title, body }));
    };

    /** The line above every page: which course this is, the way to the others, and signing out. */
    const topLine = (mine: Membership[], me?: Membership): Html => {
        const name = me?.title ?? 'Course portal';
        // An owner of one course needs the list too: courses are added and restored there.
        const hasList = me && (mine.length > 1 || mine.some((m) => m.role === 'owner'));
        return html`<header><div>${hasList && html`<a class="back" href="/portal/courses">← Back to courses</a>`}<strong>${name}</strong></div>
            <form method="post" action="/portal/logout"><span class="muted">${mine[0].github}</span><button class="quiet">Sign out</button></form></header>`;
    };
    const account = async (req: Request) => {
        const id = readCookie(req, SESSION);
        return id ? sessionAccount(id, now()) : null;
    };

    router.get('/', async (req, res) => {
        const who = await account(req);
        const landing = who && landingCourse(await peopleForAccount(who.id));
        if (landing) {
            res.redirect(303, home(landing));
            return;
        }
        show(res, 'Course portal', html`<h1>Course portal</h1>
            <p>Hand in your homework and set up the Socratic Tutor.</p>
            <p><a class="button" href="/portal/login">Sign in with GitHub</a></p>
            <p class="muted">Use the GitHub account you gave your instructor. The portal sees only your public GitHub profile.</p>`);
    });

    router.get('/login', (req, res) => {
        if (!signIns.hit(req.ip ?? '')) {
            show(res, 'Please wait', html`<h1>Too many sign-ins</h1><p>Please try again in ten minutes.</p>`, 429);
            return;
        }
        const state = randomToken();
        const verifier = randomToken();
        const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        res.cookie(OAUTH, `${state}.${verifier}`, { ...cookie, maxAge: 10 * 60_000 });
        res.redirect(303, identity.authorizeUrl({ state, challenge, redirectUri }));
    });

    router.get('/callback', async (req, res) => {
        const [state, verifier] = (readCookie(req, OAUTH) ?? '').split('.');
        res.clearCookie(OAUTH, cookie);
        const { code, state: returned } = req.query;

        const failed = (): void => show(res, 'Sign-in failed', html`<h1>Sign-in did not work</h1>
            <p>Please <a href="/portal/login">try again</a>. If it keeps failing, tell your instructor.</p>`, 400);

        if (!state || !verifier || returned !== state || typeof code !== 'string') {
            failed();
            return;
        }
        let who;
        try {
            who = await identity.fetchAccount({ code, verifier, redirectUri });
        } catch (err) {
            console.error('[portal] sign-in failed', err);
            failed();
            return;
        }

        const login = normalizeStudent(who.login) ?? '';
        const entries = await claimRosterEntries(login, who.id);
        if (entries.length === 0) {
            show(res, 'Not on the course list', html`<h1>You are not on the course list</h1>
                <p>You signed in to GitHub as <strong>${who.login}</strong>, but no course here lists that username.</p>
                <p>If you have another GitHub account, sign in to that one on github.com first. Otherwise, email your
                instructor the username above.</p>
                <p><a class="button quiet" href="/portal">Back</a></p>`, 403);
            return;
        }
        res.cookie(SESSION, await createSession({ login, id: who.id }, now()), { ...cookie, maxAge: 14 * 24 * 60 * 60_000 });
        res.redirect(303, '/portal');
    });

    router.post('/logout', async (req, res) => {
        const id = readCookie(req, SESSION);
        if (id) await deleteSession(id);
        res.clearCookie(SESSION, cookie);
        res.redirect(303, '/portal');
    });

    const notFound = (res: Response): void =>
        show(res, 'Not found', html`<h1>Page not found</h1><p><a href="/portal">Go to the portal</a></p>`, 404);

    const field = (req: Request, name: string): string => {
        const value: unknown = req.body?.[name];
        return typeof value === 'string' ? value : '';
    };

    // --- the list of courses ---------------------------------------------------------

    const showCourses = (res: Response, mine: Membership[], problem?: { text: string; name: string; id: string }): void => {
        const card = (m: Membership): Html => html`<div class="card">
            <a href="${home(m)}"><strong>${m.title}</strong></a>
            <div class="muted"><span>${m.role}</span>${m.role === 'owner' && ` · ${m.course}`}</div>
            ${m.role === 'owner' && html`<details class="edit"><summary aria-label="Edit ${m.title}">Edit</summary>
                <form class="row" method="post" action="/portal/courses/${m.course}/rename">
                    <input type="text" name="name" value="${m.title}" maxlength="80" required aria-label="Name"><button>Save name</button>
                    <button class="quiet" formnovalidate formaction="/portal/courses/${m.course}/${m.archived ? 'restore' : 'archive'}">${m.archived ? 'Restore' : 'Archive'} course</button></form></details>`}</div>`;
        const archived = mine.filter((m) => m.archived);
        const current = mine.filter((m) => !m.archived);
        const owns = mine.some((m) => m.role === 'owner');

        res.status(problem ? 400 : 200).type('html').send(page({
            title: 'Your courses',
            nav: topLine(mine),
            body: html`<div class="courses"><h1>Your courses</h1>
                ${problem && html`<div class="message problem" role="alert">${problem.text}</div>`}
                ${current.length === 0 && html`<p class="muted">No current courses.</p>`}
                ${current.map(card)}
                ${archived.length > 0 && html`<h2>Archived</h2>
                    <p class="muted">Everything in them can still be opened${owns && ', and the tutor keeps working'}.</p>${archived.map(card)}`}
                ${owns && html`<h2>Add a course</h2>
                <form method="post" action="/portal/courses">
                    <p><label for="name">Name</label><input type="text" id="name" name="name" maxlength="80" required
                        placeholder="Social Network Analysis, Fall 2027" value="${problem?.name ?? ''}"></p>
                    <p><label for="id">Short name, for addresses. It cannot be changed later.</label><input type="text" id="id" name="id" maxlength="40" required
                        placeholder="sna-2027-fall" value="${problem?.id ?? ''}"></p>
                    <button>Add course</button></form>`}</div>`,
        }));
    };

    /** Runs a handler for someone signed in who is on at least one course list. */
    const signedIn = (work: (req: Request, res: Response, mine: Membership[], githubId: number) => Promise<void> | void) =>
        async (req: Request, res: Response): Promise<void> => {
            const who = await account(req);
            const mine = who ? await peopleForAccount(who.id) : [];
            if (who && mine.length > 0) await work(req, res, mine, who.id);
            else res.redirect(303, '/portal');
        };

    router.get('/courses', signedIn((_req, res, mine) => showCourses(res, mine)));

    router.post('/courses', signedIn(async (req, res, mine, githubId) => {
        const owner = mine.find((m) => m.role === 'owner');
        if (!owner) {
            notFound(res);
            return;
        }
        const name = field(req, 'name').trim();
        const id = field(req, 'id').trim().toLowerCase();
        const problem = (message: string): void => showCourses(res, mine, { text: message, name, id });
        if (!name || name.length > 80) problem('Please give the course a name of at most 80 characters.');
        else if (!/^[a-z\d]+(-[a-z\d]+)*$/.test(id) || id.length < 3 || id.length > 40) {
            problem('The short name needs 3 to 40 lowercase letters, digits, and single hyphens, such as sna-2027-fall.');
        } else if (await createCourse(owner, githubId, id, name)) res.redirect(303, `/portal/c/${id}/staff/manage`);
        else problem(`The short name ${id} is already taken.`);
    }));

    router.post('/courses/:course/:action', signedIn(async (req, res, mine) => {
        const owned = mine.find((m) => m.course === req.params.course && m.role === 'owner');
        const { action } = req.params;
        if (!owned || !['archive', 'restore', 'rename'].includes(String(action))) {
            notFound(res);
            return;
        }
        if (action === 'rename') {
            const name = field(req, 'name').trim().slice(0, 80);
            if (name) await renameCourse(owned, name);
        } else await setArchived(owned, action === 'archive');
        res.redirect(303, '/portal/courses');
    }));

    // --- inside a course -----------------------------------------------------------

    const course = Router({ mergeParams: true });
    router.use('/c/:course', course);

    course.use(async (req: Request<{ course: string }>, res: PortalResponse, next: NextFunction) => {
        const who = await account(req);
        if (!who) {
            res.redirect(303, '/portal');
            return;
        }
        // Looked up again on every request, so a changed role or a removed student
        // takes effect immediately.
        const mine = await peopleForAccount(who.id);
        const me = mine.find((p) => p.course === req.params.course);
        if (!me) {
            notFound(res);
            return;
        }
        const latest = Math.max(...mine.map((m) => m.opened_at?.getTime() ?? 0));
        if (mine.length > 1 && (!me.opened_at || me.opened_at.getTime() < latest)) await markOpened(me.id, now());
        Object.assign(res.locals, { me, mine, classroom: await hasClass(me.course) });
        next();
    });

    /** 404 rather than 403, so a student learns nothing about what exists. */
    const only = (...roles: Person['role'][]) => (_req: Request, res: PortalResponse, next: NextFunction): void => {
        if (roles.includes(res.locals.me.role)) next();
        else notFound(res);
    };
    const staff = only('instructor', 'owner');
    const owner = only('owner');

    const send = (res: PortalResponse, active: string, title: string, body: Html, opts: { status?: number } = {}): void => {
        const { me, mine, classroom } = res.locals;
        // For staff, the pages reached through Manage keep Manage highlighted.
        if (isStaff(me) && ['people', 'homework', 'setup', 'exercises', 'access', 'usage'].includes(active)) active = 'manage';
        const link = (key: string, path: string, label: string) =>
            html`<a class="${active === key ? 'on' : ''}" href="${home(me)}${path}">${label}</a>`;
        // A course that only runs the tutor has no use for Home and Feedback.
        const nav = html`${topLine(mine, me)}<nav>
            ${isStaff(me)
                ? [classroom && link('staff', '/staff', 'Home'), link('tutor', '/staff/tutor', 'Tutor'),
                    classroom && link('feedback', '/feedback', 'Feedback'), link('manage', '/staff/manage', 'Manage')]
                : [link('homework', '/homework', 'Homework'), link('feedback', '/feedback', 'Feedback'), link('setup', '/setup', 'Tutor setup')]}</nav>`;
        res.status(opts.status ?? 200).type('html').send(page({ title, nav, body }));
    };

    course.get('/', (_req, res: PortalResponse) => {
        res.redirect(303, `${home(res.locals.me)}/${!isStaff(res.locals.me) ? 'homework' : res.locals.classroom ? 'staff' : 'staff/tutor'}`);
    });

    // --- homework ---

    /** Staff can try a homework before it opens. */
    const hasOpened = (a: Assignment, me: Person): boolean => isStaff(me) || now() >= a.opens_at;
    const isOpen = (a: Assignment, me: Person): boolean => hasOpened(a, me) && !isPast(now(), a.closes_at);

    /** One plain status. Which exercises are missing is shown on the homework's own page. */
    const progress = (s: Summary, forStaff = false): Html => {
        if (s.excused) return html`<span class="muted">Excused</span>`;
        const late = s.late && html` <span class="warn tag">late</span>`;
        if (s.accepted === s.total) return html`<span class="good">Accepted</span>${late}`;
        if (forStaff && s.forStaff > 0) return html`<span class="warn">${s.forStaff} for you to decide</span>${late}`;
        if (forStaff && s.questions > 0) return html`<span class="warn">Claude’s question not answered yet</span>${late}`;
        if (s.done === 0) return s.again > 0 ? html`<span class="warn">Try again</span>` : html`<span class="muted">Not handed in</span>`;
        if (s.questions > 0) return html`<span class="warn">${s.questions === 1 ? 'A question for you' : `${s.questions} questions for you`}</span>${late}`;
        if (s.done < s.total) return html`<span class="warn">Incomplete</span>${late}`;
        return html`<span class="good">Handed in</span>${late}`;
    };

    const dates = (a: Assignment, s: Summary): Html => {
        const t = now();
        const due = s.extendedTo ?? a.due_at;
        if (t < a.opens_at) return html`Opens ${formatTime(a.opens_at)}`;
        if (isPast(t, a.closes_at)) return html`Closed ${formatTime(a.closes_at)}`;
        if (isPast(t, due)) return html`Was due ${formatTime(due)}. Late work is accepted until ${formatTime(a.closes_at)}`;
        return html`Due ${formatTime(due)}${s.extendedTo && ' (extended for you)'}`;
    };

    course.get('/homework', async (_req, res: PortalResponse) => {
        const { me } = res.locals;
        const list = await assignments(me.course);
        const ids = list.map((a) => a.id);
        const [all, states, exts] = await Promise.all([exercises(ids), exerciseStates(ids, me.id), extensions(ids, me.id)]);
        send(res, 'homework', 'Homework', html`<h1>Homework</h1>
            ${isStaff(me) && html`<p class="muted">This is what students see. You can upload a file to try it, also before it opens for them. Your own uploads do not appear on Home.</p>`}
            <p>To hand in, write your answers in the homework file in Positron and save it. Then open the homework below and upload the file.${checker && ' Claude checks each exercise and asks you a short question about your answer.'}</p>
            ${list.length === 0 && html`<p class="muted">No homework yet.</p>`}
            ${list.map((a) => {
                const s = summarize(a, all.filter((e) => e.assignment_id === a.id),
                    states.filter((x) => x.assignment_id === a.id), exts.find((x) => x.assignment_id === a.id));
                return html`<a class="card" href="${home(me)}/homework/${a.slug}">
                    <div class="top"><strong>${a.title}</strong><span>${hasOpened(a, me) && progress(s)}</span></div>
                    <div class="muted">${dates(a, s)}</div></a>`;
            })}`);
    });


    /** Where one exercise stands, in the student's words. */
    const standing = (a: Assignment, x: ExerciseState | undefined, me: Person): Html => {
        const say = (text: string, cls = ''): Html => html`<span class="${cls}">${text}</span>`;
        if (!x) return say('Not handed in', 'muted');
        if (x.status === 'accepted') return say('Accepted', 'good');
        if (x.checking && !x.delay) return say('Being checked');
        if (x.result === 'staff') return say('With your instructors');
        if (x.status === 'follow_up' && !x.checking) return isOpen(a, me) ? say('A question for you', 'warn') : say('With your instructors');
        if (x.status === 'open') return x.result === 'hint' ? say(isOpen(a, me) ? 'Try again' : 'Not accepted', 'warn') : say('Not handed in', 'muted');
        return say('Handed in');
    };

    const talk = (who: string, text: string | null): Html | false => !!text && html`<b>${who}</b><p class="said">${text}</p>`;

    /** What was said about the current answer, and the form if a reply is due. */
    const dialogue = (a: Assignment, x: ExerciseState | undefined, turns: Turn[], me: Person, limits: Limits): Html | false => {
        if (!x || x.turn_id === null || (x.status === 'open' && x.result !== 'hint')) return false;
        const said = turns.filter((t) => t.task_id === x.task_id && t.id >= x.turn_id! && (t.reply || t.message));
        const asks = x.status === 'follow_up' && !x.checking && isOpen(a, me);
        return html`${said.length > 0 && html`<div class="talk ${asks ? 'asks' : ''}">${said.map((t) => html`${talk('You', t.message)}${talk('Claude', t.reply)}`)}</div>`}
            ${x.checking && !x.delay && html`<p class="muted" data-waiting>Claude is reading your answer. This page updates by itself.</p>`}
            ${x.checking && x.delay && html`<p class="muted">${x.delay === 'limit'
                ? 'Claude has done all its checks for today. Your answer is stored and will be checked tomorrow. The time you uploaded it is what counts.'
                : 'Your answer is stored. Checking it takes longer than usual, so please look again later.'}</p>`}
            ${asks && html`<form class="reply" method="post" action="${home(me)}/homework/${a.slug}/${x.task_id}/reply">
                <input type="hidden" name="turn" value="${x.turn_id}">
                <label for="reply-${x.turn_id}">Your answer, in one or two sentences. Your English does not matter.</label>
                <textarea id="reply-${x.turn_id}" name="reply" required maxlength="${limits.replyLength}"></textarea>
                <button>Send</button></form>`}
            ${x.status === 'open' && isOpen(a, me) && html`<p class="muted">Correct it in your homework file, save it, and upload the file again.</p>`}
            ${x.result === 'staff' && isOpen(a, me) && html`<p class="muted">Your instructors decide on this exercise. You can still upload a better answer.</p>`}`;
    };

    const showHomework = async (res: PortalResponse, a: Assignment, note?: { problem?: string; receipt?: string }): Promise<void> => {
        const { me } = res.locals;
        const [all, states, [ext], files, turns, limits] = await Promise.all([
            exercises([a.id]), exerciseStates([a.id], me.id), extensions([a.id], me.id), submissions(a.id, me.id), conversation(a.id, me.id), limitsOf(me.course),
        ]);
        const s = summarize(a, all, states, ext);
        const receipt = files.find((x) => String(x.id) === note?.receipt);

        send(res, 'homework', a.title, html`<h1>${a.title}</h1>
            <p>${hasOpened(a, me) && html`${progress(s)}<br>`}<span class="muted">${dates(a, s)}</span></p>
            ${note?.problem && html`<div class="message problem" role="alert">${note.problem}</div>`}
            ${receipt && html`<div class="message">We have your file. <a href="${home(me)}/receipt/${receipt.id}">See the receipt</a></div>`}
            ${hasOpened(a, me) && all.map((e) => {
                const x = states.find((y) => y.task_id === e.task_id);
                return html`<div class="card" id="${e.task_id}"><div class="top"><a href="${home(me)}/homework/${a.slug}/${e.task_id}">${e.title || e.task_id}</a>
                    ${standing(a, x, me)}</div>${dialogue(a, x, turns, me, limits)}</div>`;
            })}
            ${isOpen(a, me) && html`<h2>Upload your homework</h2>
                <form method="post" enctype="multipart/form-data" action="${home(me)}/homework/${a.slug}/upload">
                <label for="file">Your homework file (.qmd). Save it in Positron first.</label>
                <input type="file" id="file" name="file" accept=".qmd" required>
                <button>Hand in</button></form>
                <p class="muted">You can upload again until ${formatTime(a.closes_at)}. Answers changed after the deadline are marked late, the others keep their original time.
                    ${checker && 'If Claude asks you something, answer before that time too.'}</p>`}
            ${files.length > 0 && html`<h2>Your uploads</h2>
                ${files.map((f) => html`<p>${formatTime(f.received_at)}: <a href="${home(me)}/receipt/${f.id}">receipt</a>,
                    <a href="${home(me)}/file/${f.id}">file</a></p>`)}`}`,
        { status: note?.problem ? 400 : 200 });
    };

    course.get('/homework/:slug', async (req, res: PortalResponse) => {
        const a = await findAssignment(res.locals.me.course, req.params.slug);
        if (a) await showHomework(res, a, { receipt: String(req.query.receipt ?? '') });
        else notFound(res);
    });

    course.get('/homework/:slug/:task', async (req, res: PortalResponse) => {
        const { me } = res.locals;
        const a = await findAssignment(me.course, req.params.slug);
        const e = a && hasOpened(a, me) && (await exercises([a.id])).find((x) => x.task_id === req.params.task);
        if (!a || !e) {
            notFound(res);
            return;
        }
        const [states, [ext], turns, limits] = await Promise.all([
            exerciseStates([a.id], me.id), extensions([a.id], me.id), conversation(a.id, me.id), limitsOf(me.course)]);
        const mine = states.find((x) => x.task_id === e.task_id);
        send(res, 'homework', e.title || e.task_id, html`<p><a href="${home(me)}/homework/${a.slug}">${a.title}</a></p>
            <h1>${e.title || e.task_id}</h1>
            <p>${standing(a, mine, me)}${mine?.answered_at && html`<br>
                <span class="muted">Your answer arrived ${formatTime(mine.answered_at)}${isPast(mine.answered_at, dueFor(a, ext)) && ', after the deadline'}</span>`}</p>
            ${dialogue(a, mine, turns, me, limits)}
            ${mine?.work && html`<h2>Your answer</h2><pre>${mine.work}</pre>`}
            <h2>The exercise</h2>
            <p class="muted">Answer it in your homework file in Positron. If it is missing there, or looks different, copy it from here.</p>
            <pre id="exercise">${e.starter}</pre>
            <button type="button" class="quiet" data-copy="exercise" hidden>Copy</button>`);
    });

    const receive = multer({ storage: multer.memoryStorage(), defParamCharset: 'utf8', limits: { fileSize: MAX_BYTES, files: 1, fields: 5 } }).single('file');

    course.post('/homework/:slug/upload', async (req: Request<{ slug: string }>, res: PortalResponse) => {
        // Before the file is read: a slow connection must not make anyone late.
        const receivedAt = now();
        const { me } = res.locals;
        const a = await findAssignment(me.course, req.params.slug);
        if (!a) {
            notFound(res);
            return;
        }
        try {
            if (!uploads.hit(String(me.id))) throw new UploadProblem('Too many uploads in a short time. Please wait ten minutes.');
            await new Promise<void>((resolve, reject) => {
                receive(req, res, (err: unknown) => (err ? reject(err) : resolve()));
            });
            const id = await acceptUpload({ assignment: a, person: me, file: req.file, receivedAt, storage, check: !!checker });
            checker?.wake();
            // With a check, the questions on the homework page are the next step.
            res.redirect(303, checker ? `${home(me)}/homework/${a.slug}?receipt=${id}` : `${home(me)}/receipt/${id}`);
        } catch (err) {
            const problem = err instanceof UploadProblem ? err.message
                : err instanceof multer.MulterError ? 'This file is too large. A homework file is well under 2 MB.'
                : null;
            if (!problem) throw err;
            await showHomework(res, a, { problem });
        }
    });

    course.post('/homework/:slug/:task/reply', async (req: Request<{ slug: string; task: string }>, res: PortalResponse) => {
        const at = now();
        const { me } = res.locals;
        const a = await findAssignment(me.course, req.params.slug);
        if (!a || !(await exercises([a.id])).some((e) => e.task_id === req.params.task)) {
            notFound(res);
            return;
        }
        const text = field(req, 'reply').replace(/\r\n?/g, '\n').trim();
        const turnId = Number(field(req, 'turn'));
        const { replyLength } = await limitsOf(me.course);
        const problem = !isOpen(a, me) ? `This homework closed on ${formatTime(a.closes_at)}, so your answer was not stored. Your instructors will look at the exercise.`
            : !text ? 'Please write an answer first.'
            : text.length > replyLength ? `Please keep your answer under ${replyLength} characters.`
            : !replies.hit(String(me.id)) ? 'Too many answers in a short time. Please wait ten minutes.'
            : null;
        if (problem) {
            await showHomework(res, a, { problem });
            return;
        }
        // A second click, or a page that is out of date, changes nothing and shows the current state.
        if (Number.isSafeInteger(turnId) && await saveReply({ person: me, assignment: a, taskId: req.params.task, turnId, text, at })) checker?.wake();
        res.redirect(303, `${home(me)}/homework/${a.slug}#${req.params.task}`);
    });

    /** A submission the signed-in person may see: their own, or any for staff. */
    const visibleSubmission = async (me: Person, id: string) => {
        const found = /^\d{1,15}$/.test(id) ? await findSubmission(me.course, Number(id)) : null;
        return found && (found.person.id === me.id || isStaff(me)) ? found : null;
    };

    course.get('/receipt/:id', async (req, res: PortalResponse) => {
        const { me } = res.locals;
        const found = await visibleSubmission(me, req.params.id);
        if (!found) {
            notFound(res);
            return;
        }
        const { submission: s, assignment: a, person } = found;
        const all = await exercises([a.id]);
        const report = inspect(await storage.read(s.storage_key), all);
        const complete = report.answered.length === all.length;
        const [ext] = await extensions([a.id], person.id);
        const late = isPast(s.received_at, dueFor(a, ext));

        send(res, 'homework', 'Receipt', html`<h1>Receipt ${s.id}</h1>
            <div class="message ${complete ? '' : 'problem'}">${complete
                ? html`We have your homework. All ${all.length} exercises are answered.`
                : html`We have your file, but only ${report.answered.length} of ${all.length} exercises are answered in it.`}</div>
            <table>
                <tr><th>Homework</th><td>${a.title}</td></tr>
                <tr><th>Student</th><td>${displayName(person)} (${person.github})</td></tr>
                <tr><th>Received</th><td>${formatExact(s.received_at)}, Abu Dhabi time${late && html` <span class="warn tag">after the deadline</span>`}</td></tr>
                <tr><th>File</th><td>${s.filename} (${(s.bytes / 1024).toFixed(1)} KB)</td></tr>
                <tr><th>Checksum</th><td><code>${s.sha256.slice(0, 16)}</code></td></tr>
            </table>
            <h2>Exercises in this file</h2>
            <table>${all.map((e) => html`<tr><td>${e.title || e.task_id}</td><td>${
                report.answered.some((x) => x.taskId === e.task_id) ? html`<span class="good">Answered</span>`
                : report.blank.includes(e) ? html`<span class="warn">Not answered yet</span>`
                : html`<span class="warn">Not in this file</span>`}</td></tr>`)}</table>
            <p class="row">${checker && person.id === me.id && html`<a class="button" href="${home(me)}/homework/${a.slug}">What Claude says</a>`}
            <a class="button quiet" href="${home(me)}/file/${s.id}">Download the file</a>
            <a class="button quiet" href="${home(me)}/homework">All homework</a></p>`);
    });

    course.get('/file/:id', async (req, res: PortalResponse) => {
        const found = await visibleSubmission(res.locals.me, req.params.id);
        if (!found) {
            notFound(res);
            return;
        }
        const { submission: s, assignment: a, person } = found;
        const [ext] = await extensions([a.id], person.id);
        sendFile(res, downloadName(a, person, s, isPast(s.received_at, dueFor(a, ext))), await storage.read(s.storage_key));
    });

    // --- tutor setup ---

    const showSetup = async (res: PortalResponse, token?: string): Promise<void> => {
        const { me } = res.locals;
        const existing = await tokenInfo(me.id);
        const steps = token && html`
            <div class="message">Copy the command now. It contains your personal token and is shown only once.</div>
            <h2>1. Run this in the R console in Positron</h2>
            <pre id="command">source("${config.installer}")
install_tutor(
  token   = "${token}",
  student = "${me.github}",
  url     = "${origin}"
)</pre>
            <button type="button" data-copy="command" hidden>Copy</button>
            <h2>2. Quit Positron completely and open it again</h2>
            <p>Close every window. Reloading is not enough.</p>
            <h2>3. Ask the tutor</h2>
            <pre>/tutor are you connected?</pre>
            <p>It should answer with the course <strong>${me.course}</strong> and your username <strong>${me.github}</strong>.</p>`;

        send(res, 'setup', 'Tutor setup', html`<h1>Socratic Tutor setup</h1>
            ${steps || html`<p>The tutor runs inside Positron. You install it with one command that contains your personal token.
                Do not share the token: it identifies you.</p>
                ${existing && html`<p class="muted">You created a token on ${formatTime(existing.created_at)}. ${existing.last_used_at
                    ? html`The tutor last used it on ${formatTime(existing.last_used_at)}.` : 'The tutor has not used it yet.'}</p>`}
                <form method="post" action="${home(me)}/setup"><button>${existing ? 'Create a new command' : 'Create my install command'}</button></form>
                ${existing && html`<p class="muted">A new command replaces the old token. If the tutor already works, you do not need one.
                    To use it on a second computer, create a new command and run it on both.</p>`}`}`);
    };

    course.get('/setup', async (_req, res: PortalResponse) => showSetup(res));

    // Answered directly rather than with a redirect: the token must not end up in a
    // URL or be stored anywhere we could show it from again.
    course.post('/setup', async (_req, res: PortalResponse) => {
        const { me } = res.locals;
        if (!tokens.hit(String(me.id))) {
            send(res, 'setup', 'Please wait', html`<h1>Too many new tokens</h1><p>Please wait ten minutes.</p>`, { status: 429 });
            return;
        }
        await showSetup(res, await issueToken(me.id));
    });

    // --- feedback ---

    const feedbackLimit = rateLimiter(10, 60);

    const showFeedback = async (res: PortalResponse, note?: { text: string; problem?: boolean; draft?: Request }): Promise<void> => {
        const { me } = res.locals;
        const recipients = await staffOf(me.course);
        const owners = recipients.filter((p) => p.role === 'owner');
        const readers = (to: Person): string => {
            const names = [...new Set([to, ...owners])].map(displayName);
            return names.length === 1 ? `Only ${names[0]} reads this.` : `${names.join(' and ')} read this.`;
        };
        const draft = (name: string): string => (note?.draft ? field(note.draft, name) : '');

        send(res, 'feedback', 'Feedback', html`<h1>Feedback</h1>
            ${note && html`<div class="message ${note.problem ? 'problem' : ''}" role="status">${note.text}</div>`}
            <p>What helps you learn in this course, and what should change? Fill in one box or both.</p>
            <p class="muted">Your comments are anonymous. Every Monday, Claude, an AI model, summarizes them, and staff read
                only the summary and how many comments there were. The originals are then deleted. If only a few people write, a summary can still
                hint at who did, so leave out details that identify you.</p>
            ${feedback && html`<p class="muted">Claude also reads each comment right after you send it. If it sounds as if someone is in danger or being harmed,
                ${owners.map(displayName).join(' and ')} ${owners.length === 1 ? 'is' : 'are'} told at once what it is about, but not your words or who wrote it.</p>`}
            <form method="post" action="${home(me)}/feedback">
                ${recipients.map((p) => html`<h2><label for="for-${p.id}">For ${displayName(p)}</label></h2>
                <p class="muted" id="readers-${p.id}">${readers(p)}</p>
                <textarea id="for-${p.id}" name="for-${p.id}" maxlength="4000" aria-describedby="readers-${p.id}">${draft(`for-${p.id}`)}</textarea>
                <label class="choice"><input type="checkbox" name="named-${p.id}" value="yes" ${draft(`named-${p.id}`) === 'yes' && html`checked`}>
                    <span>Add my name to this comment. It is then shown as written, so that I can get an answer.</span></label>`)}
                <button>Send feedback</button></form>
            <p class="muted">This page is not read every day. For anything urgent, email your instructors.</p>`,
        { status: note?.problem ? 400 : 200 });
    };

    const comments = (n: number): string => `${n} anonymous ${n === 1 ? 'comment' : 'comments'}`;

    course.get('/feedback', async (_req, res: PortalResponse) => {
        const { me } = res.locals;
        if (!isStaff(me)) {
            await showFeedback(res);
            return;
        }
        const monday = summaryMonday(now());
        const [boxes, news, open] = await Promise.all([
            feedbackBoxes(me.course, me), feedbackNews(me, toLocalInput(new Date(now().getTime() - 14 * DAY)).slice(0, 10)), openWeeks(me.course, monday),
        ]);
        const late = (id: number): boolean => !!feedback && open.some((p) => p.id === id) && now().getTime() > summaryTime(monday).getTime() + DAY / 24;
        send(res, 'feedback', 'Feedback', html`<h1>Feedback</h1>
            <p class="muted">Anonymous comments are summarized every Monday and then deleted. Nobody sees the originals here.
                Comments with a name are shown as written. ${me.role === 'owner'
                ? 'You see the feedback for everyone. Instructors see only their own.'
                : 'The course owner sees your feedback too.'}</p>
            ${news.alerts.map((a) => html`<div class="message problem"><strong>May need attention at once</strong> (${a.made_on}, for ${a.name}, ${a.signed ? 'signed, see below' : 'anonymous'})
                <div class="said">${a.about}</div></div>`)}
            ${news.unsent > 0 && html`<div class="message">${news.unsent === 1 ? 'An email' : `${news.unsent} emails`} to you may not have arrived. Everything is on this page.</div>`}
            ${boxes.map((b) => html`<h2>For ${b.recipient.name}</h2>
                <div class="message">${b.waiting === 0 ? 'No new anonymous comments.' : `${comments(b.waiting)} since the last summary.`}${b.waiting > 0 && late(b.recipient.id) && ' This Monday’s summary is late. The portal keeps trying.'}</div>
                ${b.summaries.map((s) => html`<div class="card"><div class="muted">Summary of ${s.made_on} · ${comments(s.comments)}</div>
                    <div class="said">${s.body}</div></div>`)}
                ${b.signed.map((x) => html`<div class="card"><div class="muted">${x.given_on} · from ${x.name}</div>
                    <div class="said">${x.body}</div></div>`)}`)}`);
    });

    course.post('/feedback', only('student'), async (req, res: PortalResponse) => {
        const { me } = res.locals;
        const refuse = (text: string) => showFeedback(res, { text, problem: true, draft: req });

        const filled = (await staffOf(me.course))
            .map((to) => ({ to, body: field(req, `for-${to.id}`).trim(), named: field(req, `named-${to.id}`) === 'yes' }))
            .filter((x) => x.body);
        if (filled.length === 0) return refuse('Please write something in at least one box.');
        if (filled.some((x) => x.body.length > 4000)) return refuse('Please keep each comment under 4000 characters.');
        // Counted in memory only, so no trace of the author is left.
        if (!feedbackLimit.hit(String(me.id))) return refuse('That is a lot of feedback at once. Please try again in an hour.');

        const today = toLocalInput(now()).slice(0, 10);
        for (const x of filled) await saveFeedback(x.to, x.named ? me : null, x.body, today);
        feedback?.wake();
        await showFeedback(res, { text: `Thank you. Your feedback for ${filled.map((x) => displayName(x.to)).join(' and ')} was sent.` });
    });

    // --- staff ---

    const pausedToday = async (id: string): Promise<boolean> => {
        const [limits, usage] = await Promise.all([limitsOf(id), checkUsage(id, startOfDay(now()))]);
        return usage.reduce((n, u) => n + u.today, 0) >= limits.perCourse;
    };

    course.get('/staff', staff, async (req, res: PortalResponse) => {
        const { me } = res.locals;
        const { homework, rows } = await classTable(me.course);
        const sections = [...new Set(rows.map((r) => r.person.section))].filter(Boolean);
        const section = sections.find((s) => s === req.query.section);
        const query = section ? `?section=${encodeURIComponent(section)}` : '';
        const t = now();

        const cell = (a: Assignment, s: Summary): Html => {
            const tags = html`${s.late && html` <span class="warn tag">late</span>`}${s.extendedTo && html` <span class="muted tag">extended</span>`}`;
            if (s.excused) return html`<span class="muted">excused</span>`;
            if (s.forStaff > 0) return html`<span class="warn">${s.forStaff} for you</span>${tags}`;
            if (s.accepted === s.total) return html`<span class="good">accepted</span>${tags}`;
            if (s.questions > 0 && isPast(t, a.closes_at)) return html`<span class="warn">question not answered</span>${tags}`;
            if (s.done + s.again > 0) return html`<span class="${s.done < s.total ? 'warn' : ''}">${s.done < s.total ? 'incomplete' : 'handed in'}</span>${tags}`;
            const overdue = isPast(t, s.extendedTo ?? a.due_at);
            return html`<span class="${overdue ? 'warn' : 'muted'}">${overdue ? 'not handed in' : 'not yet'}</span>${tags}`;
        };

        const paused = checker && await pausedToday(me.course);
        const { alerts } = await feedbackNews(me, toLocalInput(new Date(t.getTime() - 3 * DAY)).slice(0, 10));
        send(res, 'staff', 'Home', html`<h1>Homework submissions</h1>
            ${alerts.length > 0 && html`<div class="message problem">A comment from a student may need attention at once. <a href="${home(me)}/feedback">Read more under Feedback</a></div>`}
            ${paused && html`<div class="message problem">Claude has reached the limit for the whole course, so new answers are stored and checked tomorrow.
                ${me.role === 'owner' ? html`<a href="${home(me)}/staff/usage">See the usage</a>` : 'The course owner can raise the limit.'}</div>`}
            ${sections.length > 1 && html`<p class="row">Section:
                <a class="button quiet" href="?">All</a>
                ${sections.map((s) => html`<a class="button quiet" href="?section=${encodeURIComponent(s)}">${s}</a>`)}
                ${section && html`<span class="muted">showing ${section}</span>`}</p>`}
            ${homework.length === 0 ? html`<p class="muted">No homework yet.</p>` : html`
            <div class="scroll"><table class="grid">
            <tr><th>Student</th>${homework.map((a) => html`<th>${a.title}<br>due ${formatTime(a.due_at)}<br>
                <a href="${home(me)}/staff/download/${a.slug}${query}">Download all</a></th>`)}</tr>
            ${rows.filter((r) => !section || r.person.section === section).map(({ person, cells }) => html`<tr>
                <td>${displayName(person)}<br><span class="muted tag">${githubLabel(person)}${person.section && ` · ${person.section}`}</span></td>
                ${homework.map((a, i) => html`<td><a href="${home(me)}/staff/${person.id}/${a.slug}">${cell(a, cells[i])}</a></td>`)}</tr>`)}
            </table></div>
            <p class="muted">Incomplete means that some exercises are not answered${checker && ' or not solved yet. “For you” means that Claude left the decision to you, for example after three tries'}. Select a status to see which ones, read the answers, accept or reopen them, give an extension, or excuse the homework.</p>`}`);
    });

    course.get('/staff/download/:slug', staff, async (req, res: PortalResponse) => {
        const a = await findAssignment(res.locals.me.course, req.params.slug as string);
        if (!a) {
            notFound(res);
            return;
        }
        const section = typeof req.query.section === 'string' ? req.query.section : undefined;
        sendFile(res, `${a.slug}${section ? `_${section}` : ''}.zip`, await bulkZip(a, storage, section));
    });

    course.get('/staff/manage', staff, (_req, res: PortalResponse) => {
        const { me, classroom } = res.locals;
        const card = (path: string, title: string, text: string): Html =>
            html`<a class="card" href="${home(me)}${path}"><strong>${title}</strong><div class="muted">${text}</div></a>`;
        send(res, 'manage', 'Manage', html`<h1>Manage</h1>
            ${me.role === 'owner' && card('/staff/people', 'People',
                'Add people, change roles and email addresses, and see who has signed in and set up the tutor.')}
            ${me.role === 'owner' && card('/staff/access', 'Tutor access',
                'Whether the shared class token still works, and how many exercises a student can look up in a day.')}
            ${classroom && card('/staff/exercises', 'Exercises', 'Add, edit, or delete the exercises of a homework.')}
            ${classroom && checker && me.role === 'owner' && card('/staff/usage', 'Claude usage',
                'How many answers Claude checked for each student, what that cost, and the daily limits.')}
            ${classroom && card('/homework', 'Homework as students see it', 'The dates and exercises of each homework, and the upload form.')}
            ${card('/setup', 'Tutor setup', 'Optional. An install command for you, to try the tutor the way students use it.')}`);
    });

    const LIMITS: { key: keyof Limits; label: string; min: number; max: number }[] = [
        { key: 'perStudent', label: 'Checks per student and day', min: 0, max: 1000 },
        { key: 'perCourse', label: 'Checks for the whole course per day', min: 0, max: 10_000 },
        { key: 'answerLength', label: 'Longest answer to an exercise, in characters', min: 500, max: 20_000 },
        { key: 'replyLength', label: 'Longest reply to a question, in characters', min: 100, max: 5000 },
    ];

    const showUsage = async (res: PortalResponse, problem?: string): Promise<void> => {
        const { me } = res.locals;
        const [limits, usage, people] = await Promise.all([limitsOf(me.course), checkUsage(me.course, startOfDay(now())), roster(me.course)]);
        const sum = (key: 'today' | 'total' | 'dollars'): number => usage.reduce((n, u) => n + u[key], 0);
        const money = (d: number): string => (d > 0 && d < 0.01 ? 'under $0.01' : `$${d.toFixed(2)}`);
        const names = new Map(people.map((p) => [p.id, displayName(p)]));
        send(res, 'usage', 'Claude usage', html`<h1>Claude usage</h1>
            ${problem && html`<div class="message problem" role="alert">${problem}</div>`}
            <p>Today: ${sum('today')} of ${limits.perCourse} checks. Since the start: ${sum('total')} checks, about ${money(sum('dollars'))}.</p>
            <p class="muted">A check is one uploaded exercise or one reply that Claude reads. The cost is an estimate from Anthropic’s list prices. The bill is in the Claude Console.</p>
            ${usage.length > 0 && html`<div class="scroll"><table class="grid"><tr><th>Student</th><th>Today</th><th>In total</th><th>Cost</th></tr>
            ${usage.map((u) => html`<tr><td>${u.person_id === null ? 'Feedback summaries' : names.get(u.person_id) ?? 'No longer on the list'}</td>
                <td>${u.person_id !== null && u.today >= limits.perStudent ? html`<span class="warn">${u.today}, limit reached</span>` : u.today}</td><td>${u.total}</td><td>${money(u.dollars)}</td></tr>`)}
            </table></div>`}
            <h2>Limits</h2>
            <p class="muted">When a daily limit is reached, uploads are still stored with their time and checked the next day. 0 pauses the check.
                A homework with four exercises needs 8 checks if everything is right at once, and 24 if a student uses every try.
                After ${TRIES} wrong tries, an exercise goes to staff. The same answer is never checked twice.</p>
            <form method="post" action="${home(me)}/staff/usage">
                ${LIMITS.map((l) => html`<p><label for="${l.key}">${l.label}</label>
                    <input type="number" id="${l.key}" name="${l.key}" min="${l.min}" max="${l.max}" value="${limits[l.key]}" required></p>`)}
                <button>Save limits</button></form>`, { status: problem ? 400 : 200 });
    };

    course.get('/staff/usage', owner, async (_req, res: PortalResponse) => showUsage(res));

    course.post('/staff/usage', owner, async (req, res: PortalResponse) => {
        const { me } = res.locals;
        const wanted = LIMITS.map((l) => ({ ...l, value: /^\d{1,6}$/.test(field(req, l.key).trim()) ? Number(field(req, l.key)) : NaN }));
        const wrong = wanted.find((l) => !(l.value >= l.min && l.value <= l.max));
        if (wrong) {
            await showUsage(res, `“${wrong.label}” must be a number from ${wrong.min} to ${wrong.max}. Nothing was changed.`);
            return;
        }
        await saveLimits(me, Object.fromEntries(wanted.map((l) => [l.key, l.value])) as unknown as Limits, now());
        checker?.wake();
        res.redirect(303, `${home(me)}/staff/usage`);
    });

    const showAccess = async (res: PortalResponse, problem?: string): Promise<void> => {
        const { me } = res.locals;
        const access = await tutorAccess(me.course);
        send(res, 'access', 'Tutor access', html`<h1>Tutor access</h1>
            ${problem && html`<div class="message problem" role="alert">${problem}</div>`}
            <form method="post" action="${home(me)}/staff/access">
                <label class="choice"><input type="checkbox" name="personalOnly" value="yes" ${access.personalOnly && html`checked`}>
                    <span>Accept personal tokens only. The shared class token stops working at once.</span></label>
                <p><label for="dailyExercises">Different lab exercises per student and day</label>
                    <input type="number" id="dailyExercises" name="dailyExercises" min="1" max="200" value="${access.dailyExercises}" required></p>
                <p class="muted">Every lookup sends the solution of that exercise to the student’s computer, where the tutor uses it.
                    Set the limit at least as high as your longest lab. Asking again about the same exercise does not count.
                    Homework does not count either, because its solutions stay here.</p>
                <button>Save</button></form>`, { status: problem ? 400 : 200 });
    };

    course.get('/staff/access', owner, async (_req, res: PortalResponse) => showAccess(res));

    course.post('/staff/access', owner, async (req, res: PortalResponse) => {
        const { me } = res.locals;
        const typed = field(req, 'dailyExercises').trim();
        const dailyExercises = /^\d{1,3}$/.test(typed) ? Number(typed) : 0;
        if (dailyExercises < 1 || dailyExercises > 200) {
            await showAccess(res, 'The number of exercises must be from 1 to 200. Nothing was changed.');
            return;
        }
        await saveTutorAccess(me, { personalOnly: field(req, 'personalOnly') === 'yes', dailyExercises });
        res.redirect(303, `${home(me)}/staff/access`);
    });

    const ROLES: { role: Role; label: string; can: string }[] = [
        { role: 'student', label: 'Student', can: 'hands in homework and gives feedback.' },
        { role: 'instructor', label: 'Instructor', can: 'sees all homework and can change it. Gets feedback and reads only their own.' },
        { role: 'owner', label: 'Owner', can: 'can also read everyone’s feedback, gets urgent alerts, and manages people and settings.' },
    ];

    course.get('/staff/people', owner, async (_req, res: PortalResponse) => {
        const { me } = res.locals;
        const list = await roster(me.course);
        send(res, 'people', 'People', html`<h1>People</h1>
            <p><a class="button" href="${home(me)}/staff/people/new">Add a person</a></p>
            <p class="muted">Select a name to change the entry. You can also load a roster file with <code>npm run roster</code>.
                What the file says then replaces what was entered here, so correct the file too.</p>
            <div class="scroll"><table class="grid"><tr><th>Name</th><th>Role</th><th>Email</th><th>Section</th><th>Signed in</th><th>Tutor last used</th></tr>
            ${list.map((p) => html`<tr><td><a href="${home(me)}/staff/people/${p.id}">${displayName(p)}</a><br><span class="muted tag">${githubLabel(p)}</span></td>
                <td>${p.active ? p.role : html`<span class="muted">no access</span>`}</td>
                <td>${p.email ?? html`<span class="${isStaff(p) && p.active ? 'warn' : 'muted'}">none</span>`}</td><td>${p.section}</td>
                <td>${p.signed_in ? 'yes' : 'not yet'}</td>
                <td>${p.last_used_at ? formatTime(p.last_used_at) : p.has_token ? 'not yet' : 'no token'}</td></tr>`)}
            </table></div>`);
    });

    /** `id` is null for someone new. */
    const showPerson = async (res: PortalResponse, id: number | null, p: PersonDetails, problem?: string): Promise<void> => {
        const { me } = res.locals;
        const self = id === me.id;
        const title = id === null ? 'Add a person' : p.name || p.github || 'Unnamed';
        const text = (key: 'name' | 'github' | 'section', label: string, note?: string): Html => html`<p><label for="${key}">${label}</label>
            <input type="text" autocomplete="off" id="${key}" name="${key}" maxlength="200" value="${p[key] ?? ''}">
            ${note && html`<span class="muted">${note}</span>`}</p>`;
        send(res, 'people', title, html`<p><a href="${home(me)}/staff/people">People</a></p>
            <h1>${title}</h1>
            ${problem && html`<div class="message problem" role="alert">${problem}</div>`}
            <form method="post" action="${home(me)}/staff/people/${id ?? 'new'}">
                ${text('name', 'Name')}
                <p><label for="email">Email</label>
                    <input type="email" autocomplete="off" id="email" name="email" maxlength="200" value="${p.email ?? ''}">
                    <span class="muted">For instructors and owners, feedback emails go here.</span></p>
                ${self ? html`<p class="muted">You are an owner and sign in as ${me.github}. Only another owner can change that.</p>` : html`
                ${text('github', 'GitHub username', 'Needed to sign in. It can be added later. Changing it signs out the old account and revokes its tutor token.')}
                <fieldset><legend>Role</legend>${ROLES.map((r) => html`<label class="choice"><input type="radio" name="role" value="${r.role}" ${p.role === r.role && html`checked`}>
                    <span><strong>${r.label}</strong> ${r.can}</span></label>`)}</fieldset>`}
                ${text('section', 'Section')}
                ${!self && html`<label class="choice"><input type="checkbox" name="active" value="yes" ${p.active && html`checked`}>
                    <span>Has access to the course. Without access, this person cannot sign in or use a personal tutor token. Their work is kept.</span></label>`}
                <button>${id === null ? 'Add' : 'Save'}</button></form>
            ${id !== null && await tokenInfo(id) && html`<h2>Tutor token</h2>
                <form method="post" action="${home(me)}/staff/people/${id}/revoke"><button class="quiet">Revoke token</button></form>`}`,
        { status: problem ? 400 : 200 });
    };

    course.get('/staff/people/:person', owner, async (req, res: PortalResponse) => {
        if (req.params.person === 'new') {
            await showPerson(res, null, { name: '', email: null, github: null, role: 'student', section: '', active: true });
            return;
        }
        const person = await personParam(req, res.locals.me);
        const details = person && await personDetails(person.course, person.id);
        if (person && details) await showPerson(res, person.id, details);
        else notFound(res);
    });

    course.post('/staff/people/:person', owner, async (req, res: PortalResponse) => {
        const { me } = res.locals;
        const person = req.params.person === 'new' ? null : await personParam(req, me);
        const now = person && await personDetails(me.course, person.id);
        if (req.params.person !== 'new' && !now) {
            notFound(res);
            return;
        }
        const [typedGithub, role] = [field(req, 'github').trim(), ROLES.find((r) => r.role === field(req, 'role'))?.role];
        const self = person?.id === me.id;
        const to: PersonDetails = {
            name: field(req, 'name').trim(), email: field(req, 'email').trim().toLowerCase() || null, section: field(req, 'section').trim(),
            ...(self && now
                ? { github: now.github, role: now.role, active: now.active }
                : { github: typedGithub || null, role: role ?? now?.role ?? 'student', active: field(req, 'active') === 'yes' }),
        };
        const github = to.github && normalizeStudent(to.github);
        const problem = !to.name ? 'Enter a name.'
            : Math.max(to.name.length, to.section.length, to.email?.length ?? 0) > 200 ? 'A field is too long.'
            : to.email && !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(to.email) ? `“${to.email}” is not an email address.`
            : to.github && !github ? `“${to.github}” is not a GitHub username.`
            : !self && !role ? 'Choose a role.' : null;
        try {
            if (problem) throw new PersonProblem(problem);
            await savePerson(me, person?.id ?? null, { ...to, github: github || null });
        } catch (err) {
            if (!(err instanceof PersonProblem)) throw err;
            await showPerson(res, person?.id ?? null, to, `${err.message} Nothing was changed.`);
            return;
        }
        res.redirect(303, `${home(me)}/staff/people`);
    });

    /** What students ask the tutor: the /dashboard numbers, for this course. */
    course.get('/staff/tutor', staff, async (_req, res: PortalResponse) => {
        const { me } = res.locals;
        const t = await tutorActivity(me.course, (d) => toLocalInput(d).slice(0, 10));
        const hits = await limitHits(me.course);
        const names = new Map((await roster(me.course)).map((p) => [p.github, displayName(p)]));
        const who = (github: string): string => names.get(github) ?? github;

        const bars = (rows: { label: string; value: number; max: number; note?: string }[]): Html => html`<table class="bars">${rows.map((r) => html`<tr>
            <td>${r.label}</td><td><progress max="${r.max}" value="${r.value}"></progress></td><td>${r.note ?? r.value}</td></tr>`)}</table>`;
        const part = (title: string, text: string, body: Html): Html => html`<h2>${title}</h2><p class="muted">${text}</p>${body}`;
        const named = (id: string, title: string | null): string => (title ? `${title} (${id})` : id);

        send(res, 'tutor', 'Tutor', html`<h1>What students ask the tutor</h1>
            ${hits.length > 0 && html`<h2>Reached the daily limit</h2>
                <p class="muted">These students tried to look up more different exercises in a day than the limit allows. It can be a long evening of work, or someone collecting solutions.</p>
                <table>${hits.map((h) => html`<tr><td>${who(h.student)}</td><td>${formatTime(h.at)}</td><td>limit ${h.limit}</td></tr>`)}</table>`}
            ${t.events.length === 0 ? html`<p class="muted">No questions yet.</p>` : html`
            <p>${t.events.length} questions from ${t.students.size} students about ${t.perTask.size} exercises.</p>
            ${part('Most questions', 'Exercises that students ask about most.',
                bars(t.topTasks.map(([id, v]) => ({ label: named(id, v.title), value: v.n, max: t.maxTask }))))}
            ${t.stuck.length > 0 && part('Where students get stuck', 'Share of the students asking about an exercise who asked three times or more.',
                bars(t.stuck.map((s) => ({ label: named(s.id, t.perTask.get(s.id)?.title ?? null), value: s.pct, max: 100, note: `${s.pct}% (${s.deep} of ${s.all})` }))))}
            ${part('Who asks', 'For support, never for grading.',
                bars(t.topStudents.map(([s, n]) => ({ label: who(s), value: n, max: t.maxStudent }))))}
            ${part('When', 'Questions per day, the last 21 days with any.',
                bars(t.days.map(([d, n]) => ({ label: d, value: n, max: t.maxDay }))))}
            ${t.missingRows.length > 0 && part('No solution loaded', 'Students asked about these, but the tutor has no solution for them.',
                html`<table>${t.missingRows.map(([id, n]) => html`<tr><td>${id}</td><td>${n}</td></tr>`)}</table>`)}
            ${part('Questions', t.events.length > 100 ? `The 100 most recent of ${t.events.length}.` : 'Most recent first.',
                html`${t.events.slice(0, 100).map((e) => html`<div class="card"><div class="muted">${formatTime(e.ts)} · ${who(e.student)} · ${e.task_id}</div>
                    <div class="said">${e.question ?? '(no text)'}</div></div>`)}`)}`}
            ${t.silent.length > 0 && t.events.length > 0 && html`<h2>Never asked about</h2>
                <p class="muted">${t.silent.length} of ${t.allTasks.length} exercises. Either everyone managed, or nobody tried.</p>
                <p>${t.silent.map((s) => s.task_id).join(', ')}</p>`}`);
    });

    // --- exercises: registered before /staff/:person/:slug ---

    course.get('/staff/exercises', staff, async (_req, res: PortalResponse) => {
        const { me } = res.locals;
        const list = await assignments(me.course);
        const all = await exercises(list.map((a) => a.id));
        send(res, 'exercises', 'Exercises', html`<h1>Exercises</h1>
            ${list.length === 0 && html`<p class="muted">No homework yet.</p>`}
            ${list.map((a) => {
                const n = all.filter((e) => e.assignment_id === a.id).length;
                return html`<a class="card" href="${home(me)}/staff/exercises/${a.slug}"><strong>${a.title}</strong>
                    <div class="muted">${n} ${n === 1 ? 'exercise' : 'exercises'} · due ${formatTime(a.due_at)}</div></a>`;
            })}`);
    });

    /** Runs a handler for one homework, and one of its exercises if the address names one, or answers 404. */
    const forExercise = (handler: (req: Request, res: PortalResponse, a: Assignment, all: Exercise[], e: Exercise | undefined) => Promise<void>) =>
        async (req: Request, res: PortalResponse): Promise<void> => {
            const a = await findAssignment(res.locals.me.course, String(req.params.slug));
            const all = a ? await exercises([a.id], true) : [];
            const e = all.find((x) => x.task_id === req.params.task);
            if (a && (e || req.params.task === undefined)) await handler(req, res, a, all, e);
            else notFound(res);
        };

    const showExercises = async (res: PortalResponse, a: Assignment, all: Exercise[], problem?: string): Promise<void> => {
        const here = `${home(res.locals.me)}/staff/exercises/${a.slug}`;
        const [answers, solved] = await Promise.all([exerciseStates([a.id]), withSolution(a)]);
        const card = (e: Exercise): Html => {
            const n = answers.filter((x) => x.task_id === e.task_id && x.work).length;
            return html`<div class="card"><div class="top"><strong>${e.title || e.task_id}</strong><span class="muted">${n} ${n === 1 ? 'answer' : 'answers'}</span></div>
                <div class="muted">${e.task_id}</div>
                ${checker && !e.removed && !solved.has(e.task_id) && html`<div class="warn">No reference solution loaded, so Claude cannot check this exercise yet.</div>`}
                <form class="row" method="post" action="${here}/${e.task_id}/${e.removed ? 'restore' : 'delete'}">
                    ${!e.removed && html`<a class="button quiet" href="${here}/${e.task_id}">Edit</a>`}
                    <button class="quiet">${e.removed ? 'Put back' : 'Delete'}</button></form></div>`;
        };
        const removed = all.filter((e) => e.removed);
        send(res, 'exercises', a.title, html`<p><a href="${home(res.locals.me)}/staff/exercises">Exercises</a></p>
            <h1>${a.title}</h1>
            ${problem && html`<div class="message problem" role="alert">${problem}</div>`}
            ${all.filter((e) => !e.removed).map(card)}
            ${isPast(now(), a.closes_at)
                ? html`<p class="muted">This homework is closed, so no exercise can be added.</p>`
                : html`<p><a class="button" href="${here}/new">Add an exercise</a></p>`}
            <p class="muted">Changes here do not reach the homework file on the students' computers. Change that file in the course
                repository too, or ask students to copy the exercise from its page in the portal.</p>
            ${removed.length > 0 && html`<h2>Deleted</h2><p class="muted">Students no longer see these and they do not count. Their answers are kept.</p>${removed.map(card)}`}`,
        { status: problem ? 400 : 200 });
    };

    const showEditor = (res: PortalResponse, a: Assignment, taskId: string, isNew: boolean, text: string, problem?: string): void => {
        const list = `${home(res.locals.me)}/staff/exercises/${a.slug}`;
        send(res, 'exercises', isNew ? 'New exercise' : 'Edit exercise', html`<p><a href="${list}">${a.title}</a></p>
            <h1>${isNew ? 'New exercise' : 'Edit exercise'}</h1>
            ${problem && html`<div class="message problem" role="alert">${problem}</div>`}
            <form method="post" action="${list}/${isNew ? 'new' : taskId}">
                <label for="text">The exercise as students see it, without the solution. Keep the ID <code>${taskId}</code> in the heading and the chunk.</label>
                <textarea class="code" id="text" name="text" required spellcheck="false">${text}</textarea>
                <p class="row"><button>Save</button><a class="button quiet" href="${list}">Cancel</a></p></form>
            <p class="muted">${isNew
                ? 'Students who already handed in this homework will show as incomplete until they answer the new exercise.'
                : 'Answers that students already handed in stay as they are.'}</p>`,
        { status: problem ? 400 : 200 });
    };

    course.get('/staff/exercises/:slug', staff, forExercise((_req, res, a, all) => showExercises(res, a, all)));

    course.get('/staff/exercises/:slug/new', staff, forExercise(async (_req, res, a) => {
        const id = await nextTaskId(a);
        showEditor(res, a, id, true, exerciseTemplate(id));
    }));

    course.post('/staff/exercises/:slug/new', staff, forExercise(async (req, res, a, all) => {
        if (isPast(now(), a.closes_at)) return showExercises(res, a, all, 'This homework is closed, so no exercise can be added.');
        const id = await nextTaskId(a);
        const text = field(req, 'text');
        const read = readExercise(text, id);
        if (typeof read === 'string') return showEditor(res, a, id, true, text, read);
        await addExercise(res.locals.me, a, read);
        res.redirect(303, `${home(res.locals.me)}/staff/exercises/${a.slug}`);
    }));

    course.get('/staff/exercises/:slug/:task', staff, forExercise(async (_req, res, a, _all, e) => {
        showEditor(res, a, e!.task_id, false, e!.starter);
    }));

    course.post('/staff/exercises/:slug/:task', staff, forExercise(async (req, res, a, _all, e) => {
        const text = field(req, 'text');
        const read = readExercise(text, e!.task_id);
        if (typeof read === 'string') return showEditor(res, a, e!.task_id, false, text, read);
        await editExercise(res.locals.me, a, read);
        res.redirect(303, `${home(res.locals.me)}/staff/exercises/${a.slug}`);
    }));

    for (const action of ['delete', 'restore'] as const) {
        course.post(`/staff/exercises/:slug/:task/${action}`, staff, forExercise(async (_req, res, a, all, e) => {
            try {
                await setRemoved(res.locals.me, a, e!.task_id, action === 'delete');
            } catch (err) {
                if (!(err instanceof ExerciseProblem)) throw err;
                return showExercises(res, a, all, err.message);
            }
            res.redirect(303, `${home(res.locals.me)}/staff/exercises/${a.slug}`);
        }));
    }

    const personParam = async (req: Request, me: Person): Promise<Person | null> =>
        /^\d{1,15}$/.test(String(req.params.person)) ? findPerson(me.course, Number(req.params.person)) : null;

    course.post('/staff/people/:person/revoke', owner, async (req, res: PortalResponse) => {
        const { me } = res.locals;
        const person = await personParam(req, me);
        if (!person) {
            notFound(res);
            return;
        }
        await revokeToken(me, person);
        res.redirect(303, `${home(me)}/staff/people`);
    });

    /** Runs a handler for one student and one homework of this course, or answers 404. */
    const forStudent = (handler: (req: Request, res: PortalResponse, person: Person, a: Assignment) => Promise<void>) =>
        async (req: Request, res: PortalResponse): Promise<void> => {
            const { me } = res.locals;
            const [person, a] = await Promise.all([personParam(req, me), findAssignment(me.course, String(req.params.slug))]);
            if (person && a) await handler(req, res, person, a);
            else notFound(res);
        };

    const showStudent = async (res: PortalResponse, person: Person, a: Assignment, problem?: string): Promise<void> => {
        const { me } = res.locals;
        const [all, states, [ext], files, changes, turns] = await Promise.all([
            exercises([a.id]), exerciseStates([a.id], person.id), extensions([a.id], person.id), submissions(a.id, person.id),
            statusChanges(a.id, person.id), conversation(a.id, person.id),
        ]);
        const s = summarize(a, all, states, ext);
        const due = dueFor(a, ext);
        const here = `${home(me)}/staff/${person.id}/${a.slug}`;

        const stands = (x: ExerciseState | undefined): Html => {
            if (x?.status === 'accepted') return html`<span class="good">Accepted by ${x.accepted_by ?? 'Claude'}</span>`;
            if (x?.result === 'staff') return html`<span class="warn">For you to decide</span>`;
            if (x?.checking) return html`<span>${x.delay === 'solution' ? 'No reference solution loaded' : x.delay ? 'Waiting for Claude' : 'Being checked'}</span>`;
            if (x?.status === 'follow_up') return html`<span>Question not answered</span>`;
            if (x?.result === 'hint') return html`<span>Not solved yet</span>`;
            return x && x.status !== 'open' ? html`<span>Handed in</span>` : html`<span class="muted">${x?.work ? 'Reopened' : 'Not handed in'}</span>`;
        };
        /** What was said about one answer. The notes are not shown to the student. */
        const said = (list: Turn[]): Html | false => list.some((t) => t.reply || t.message || t.note) && html`<div class="talk">${list.map((t) => html`
            ${talk(displayName(person), t.message)}${talk('Claude', t.reply)}${t.note && html`<p class="muted">Claude’s reason, only for staff: ${t.note}</p>`}`)}</div>`;
        const history = (x: ExerciseState | undefined): { current: Turn[]; earlier: Turn[] } => {
            const mine = turns.filter((t) => t.task_id === x?.task_id);
            return { current: mine.filter((t) => t.id >= (x?.turn_id ?? 0)), earlier: mine.filter((t) => t.id < (x?.turn_id ?? 0)) };
        };

        send(res, 'staff', `${displayName(person)}: ${a.title}`, html`
            <h1>${displayName(person)}</h1>
            <p>${a.title}: ${progress(s, true)}<br>
            <span class="muted">${githubLabel(person)}${person.section && ` · ${person.section}`} · due ${formatTime(due)}${s.extendedTo && ' (extended)'} · closes ${formatTime(a.closes_at)}</span></p>
            ${problem && html`<div class="message problem" role="alert">${problem}</div>`}

            <h2>Answers</h2>
            ${all.map((e) => {
                const x = states.find((st) => st.task_id === e.task_id);
                const status = x?.status ?? 'open';
                const { current, earlier } = history(x);
                const tries = earlier.filter((t) => t.source === 'upload').length;
                return html`<div class="card"><div class="top"><strong>${e.title || e.task_id}</strong>${stands(x)}</div>
                    ${x?.answered_at && html`<div class="muted">${formatTime(x.answered_at)}${isPast(x.answered_at, due) && html` <span class="warn tag">late</span>`}</div>`}
                    ${x?.work && html`<pre>${x.work}</pre>`}
                    ${said(current)}
                    ${tries > 0 && html`<details><summary>${tries} earlier ${tries === 1 ? 'answer' : 'answers'}</summary>
                        ${earlier.map((t) => html`${t.source === 'upload' && html`<p class="muted">${formatTime(t.created_at)}</p><pre>${t.work}</pre>`}${said([t])}`)}</details>`}
                    <form method="post" action="${here}/status"><input type="hidden" name="task" value="${e.task_id}">
                    ${status === 'accepted' ? html`<button class="quiet" name="status" value="open">Reopen</button>`
                        : html`<div class="row"><button class="quiet" name="status" value="accepted">Accept</button>
                            ${(status !== 'open' || x?.result === 'hint') && html`<button class="quiet" name="status" value="open">Reopen</button>`}</div>`}</form></div>`;
            })}
            ${s.accepted < s.total && html`<form method="post" action="${here}/status"><button name="status" value="accepted">Accept all ${all.length}</button></form>`}
            <p class="muted">A reopened exercise has to be handed in again before ${formatTime(a.closes_at)}. After the deadline it counts as late unless you give an extension.</p>

            <h2>Extension</h2>
            <form class="row" method="post" action="${here}/extension">
                <label for="due">New deadline (Abu Dhabi time)</label>
                <input type="datetime-local" id="due" name="due" required max="${toLocalInput(a.closes_at)}" value="${toLocalInput(ext?.due_at ?? a.closes_at)}">
                <button class="quiet">Save extension</button></form>
            ${ext?.due_at && html`<form method="post" action="${here}/extension"><button class="quiet" name="due" value="">Remove extension</button></form>`}
            <form class="row" method="post" action="${here}/excuse">
                <button class="quiet" name="excused" value="${s.excused ? 'no' : 'yes'}">${s.excused ? 'Undo excuse' : 'Excuse this homework'}</button>
                <span class="muted">Excused homework is left out of the average.</span></form>

            <h2>Files</h2>
            ${files.length === 0 && html`<p class="muted">Nothing uploaded.</p>`}
            ${files.map((f) => html`<p>${formatTime(f.received_at)}${isPast(f.received_at, due) && html` <span class="warn tag">late</span>`}:
                <a href="${home(me)}/file/${f.id}">download</a>, <a href="${home(me)}/receipt/${f.id}">receipt</a></p>`)}

            ${changes.length > 0 && html`<h2>Changes by staff</h2>
                ${changes.map((c) => html`<p class="muted">${formatTime(c.at)}: ${c.by} ${c.action === 'accept' ? 'accepted' : 'reopened'}
                    ${c.changes.map((x) => x.taskId + (x.byTutor ? ' (Claude had accepted it)' : '')).join(', ')}</p>`)}`}`,
        { status: problem ? 400 : 200 });
    };

    course.get('/staff/:person/:slug', staff, forStudent((_req, res, person, a) => showStudent(res, person, a)));

    const back = (res: PortalResponse, person: Person, a: Assignment): void =>
        res.redirect(303, `${home(res.locals.me)}/staff/${person.id}/${a.slug}`);

    course.post('/staff/:person/:slug/status', staff, forStudent(async (req, res, person, a) => {
        const status = field(req, 'status');
        const task = field(req, 'task');
        const ids = (await exercises([a.id])).map((e) => e.task_id).filter((id) => !task || id === task);
        if (ids.length === 0 || (status !== 'accepted' && status !== 'open')) {
            await showStudent(res, person, a, 'That change was not understood. Nothing was saved.');
            return;
        }
        await setStatus(res.locals.me, person, a, ids, status);
        back(res, person, a);
    }));

    course.post('/staff/:person/:slug/extension', staff, forStudent(async (req, res, person, a) => {
        const text = field(req, 'due');
        const dueAt = text ? parseLocal(text) : null;
        if (text && (!dueAt || dueAt <= a.due_at || dueAt > a.closes_at)) {
            await showStudent(res, person, a,
                `An extension must be after ${formatTime(a.due_at)} and no later than ${formatTime(a.closes_at)}, because the solutions come out after that. For a longer absence, excuse the homework.`);
            return;
        }
        await setExtension(res.locals.me, person, a, { dueAt });
        back(res, person, a);
    }));

    course.post('/staff/:person/:slug/excuse', staff, forStudent(async (req, res, person, a) => {
        await setExtension(res.locals.me, person, a, { excused: field(req, 'excused') === 'yes' });
        back(res, person, a);
    }));

    router.use((_req, res) => notFound(res));
    router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
        if (res.headersSent) {
            next(err);
            return;
        }
        console.error('[portal] request failed', err);
        show(res, 'Something went wrong', html`<h1>Something went wrong</h1>
            <p>This is a problem on our side. If you were handing in homework and did not get a receipt, it was not
            stored. Please try again, and email your instructors if it keeps happening.</p>`, 500);
    });
    return router;
}

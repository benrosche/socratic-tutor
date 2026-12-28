/**
 * The portal on your own computer, with invented people and homework.
 *
 *   npm run dev:db        in one terminal, leave it running
 *   npm run dev:portal    in another, then open http://localhost:3000/portal
 *
 * Instead of GitHub, a page asks which invented person you want to be. That page is
 * a way around the sign-in, so it exists only in this folder, which is not part of
 * the deployed image, and it refuses any database that is not on this computer.
 *
 * --reset starts over with fresh dates. Homework is checked by a simulated Claude
 * (simulated-claude.mjs). --claude uses the real one, with the key in ANTHROPIC_API_KEY.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const DATABASE_URL = process.env.DEV_DATABASE_URL ?? `postgresql://postgres:test@127.0.0.1:${process.env.DEV_DB_PORT ?? 5433}/tutor_dev`;
const db = new URL(DATABASE_URL);
if (!['127.0.0.1', 'localhost'].includes(db.hostname) || !db.pathname.endsWith('_dev') || process.env.RAILWAY_ENVIRONMENT) {
    console.error('Refusing to start: this practice server only works with a local database whose name ends in _dev.');
    process.exit(1);
}
process.env.DATABASE_URL = DATABASE_URL;
process.env.DASHBOARD_PASSWORD ??= 'practice';

const { createApp } = await import('../dist/app.js');
const { closePool, getPool, upsertCourse, upsertTask } = await import('../dist/db.js');
const { SCHEMA_SQL } = await import('../dist/schema.js');
const data = await import('../dist/portal/data.js');
const { readHomeworkFile } = await import('../dist/portal/homework.js');
const { parseRoster } = await import('../dist/portal/roster.js');
const { folderStorage } = await import('../dist/portal/storage.js');
const { sundayNight, toLocalInput, parseLocal } = await import('../dist/portal/time.js');
const { acceptUpload } = await import('../dist/portal/upload.js');
const { createChecker } = await import('../dist/portal/checks.js');
const { claudeJudge, claudeReader } = await import('../dist/portal/claude.js');
const { createFeedbackJob } = await import('../dist/portal/feedback.js');
const { listTasks } = await import('../dist/solutions.js');
const { simulatedClaude, simulatedReader } = await import('./simulated-claude.mjs');
const { html, page } = await import('../dist/portal/html.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const origin = `http://localhost:${PORT}`;
const COURSE = 'practice-course';
const ADMIN_KEY = 'practice-admin-key-not-a-secret-0000';
const storage = folderStorage(path.join(here, '.data', 'uploads'));

const REAL = process.argv.includes('--claude');
if (REAL && !process.env.ANTHROPIC_API_KEY) {
    console.error('--claude needs a key in ANTHROPIC_API_KEY.');
    process.exit(1);
}
const checker = createChecker({ judge: REAL ? claudeJudge({ apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.HOMEWORK_MODEL }) : simulatedClaude(1500) });

// Emails are only printed here, never sent.
const feedback = createFeedbackJob({
    origin,
    reader: REAL ? claudeReader({ apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.HOMEWORK_MODEL }) : simulatedReader,
    send: async ({ to, subject, text }) => console.log(`\n--- email to ${to} ---\nSubject: ${subject}\n\n${text}--- end ---\n`),
});

// --- invented data ------------------------------------------------------------

const DAY = 24 * 60 * 60_000;
const now = new Date();

/** Thursday 11:59 PM, `weeks` from the one this week's work is due. */
function thursday(weeks) {
    const sunday = sundayNight(now);
    return new Date(sunday.getTime() - 3 * DAY + weeks * 7 * DAY);
}

async function seed() {
    await upsertCourse(COURSE, 'practice-class-token');
    await data.saveRoster(COURSE, parseRoster(await fs.readFile(path.join(here, 'example-roster.csv'), 'utf8')), false);
    await upsertTask({ course: COURSE, taskId: '01_practice_lab-1', notebook: '01_practice_lab', title: 'A lab exercise', solution: 'sum(1:10)' });

    // One closed homework, and two whose deadlines lie around today.
    const plan = [[1, -1], [2, 0], [3, 1]];
    const answered = await fs.readFile(path.join(here, 'homework', 'answered', '03_practice_homework.qmd'), 'utf8');
    const people = await data.students(COURSE);

    for (const [n, week] of plan) {
        const slug = `0${n}_practice_homework`;
        const dueAt = thursday(week);
        const homework = readHomeworkFile(`${slug}.qmd`, await fs.readFile(path.join(here, 'homework', `${slug}.qmd`), 'utf8'));
        const opensAt = parseLocal(`${toLocalInput(new Date(dueAt.getTime() - 13 * DAY)).slice(0, 10)}T08:00`);
        await data.saveHomework({ course: COURSE, ...homework, opensAt, dueAt, closesAt: sundayNight(dueAt) });
        const assignment = await data.findAssignment(COURSE, slug);

        const full = answered.replaceAll('03_practice', `0${n}_practice`);
        const partial = full.replace('nrow(mtcars)', '# Your code here');
        // Ada is left alone in homework 3, so there is something to try.
        const hours = n === 3 ? [] : [['demo-ada', full, -30], ['demo-bo', partial, -5], ['demo-dee', full, n === 1 ? 14 : -50]];
        for (const [github, content, offset] of hours) {
            const receivedAt = new Date(dueAt.getTime() + offset * 60 * 60_000);
            if (receivedAt > now) continue;
            await acceptUpload({
                assignment, storage, receivedAt,
                person: people.find((p) => p.github === github),
                file: { originalname: `${slug}.qmd`, buffer: Buffer.from(content) },
            });
        }
    }
    // Dee is stuck on one exercise of homework 2, so it waits for staff. The simulated Claude answers here.
    const seeding = createChecker({ judge: simulatedClaude(0) });
    const second = await data.findAssignment(COURSE, '02_practice_homework');
    for (const [i, code] of ['ncol(mtcars)', 'length(mtcars)', 'sum(mtcars)'].entries()) {
        await acceptUpload({
            assignment: second, storage, receivedAt: new Date(now.getTime() - (4 - i) * 3_600_000), check: true,
            person: people.find((p) => p.github === 'demo-dee'),
            file: { originalname: '02_practice_homework.qmd', buffer: Buffer.from(answered.replaceAll('03_practice', '02_practice').replace('nrow(mtcars)', code)) },
        });
        seeding.wake();
        await seeding.idle();
    }
    const today = toLocalInput(now).slice(0, 10);
    for (const person of await data.staffOf(COURSE)) {
        await data.saveFeedback(person, null, person.role === 'owner'
            ? 'More worked examples before the quiz would help.'
            : 'The live coding is fast. Could we pause after each step?', today);
    }
}

// The database may still be starting, above all after it was closed abruptly.
for (let tries = 1; ; tries++) {
    try {
        await getPool().query('select 1');
        break;
    } catch (err) {
        if (tries === 1) console.log('Waiting for the local database. Is `npm run dev:db` running in another terminal?');
        if (tries === 60) {
            console.error(`No database after a minute: ${err.message}`);
            process.exit(1);
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
    }
}

await getPool().query(SCHEMA_SQL);
if (process.argv.includes('--reset')) {
    await getPool().query(`truncate emails, feedback_alerts, feedback_weeks, feedback, feedback_summaries, audit_log, exercise_status, claude_calls, turns, submissions, extensions,
        assignment_exercises, assignments, personal_tokens, sessions, people, events, tasks, courses restart identity`);
}
// The reference solutions, in the format the real ones have.
const solutions = await fs.readFile(path.join(here, 'homework', 'solutions', 'practice_homework.qmd'), 'utf8');
await upsertCourse(COURSE, 'practice-class-token');
for (const n of [1, 2, 3]) {
    for (const t of listTasks(solutions.replaceAll('{practice', `{0${n}_practice`))) {
        await upsertTask({ course: COURSE, taskId: t.taskId, notebook: `0${n}_practice_homework`, title: t.title, solution: t.solution, kind: 'homework' });
    }
}
if ((await data.assignments(COURSE)).length === 0) await seed();

// An example of a weekly summary, written by hand. The server makes the real ones on Mondays.
if ((await getPool().query('select 1 from feedback_summaries')).rowCount === 0) {
    const lastMonday = toLocalInput(new Date(sundayNight(now).getTime() - 6 * DAY)).slice(0, 10);
    for (const person of await data.staffOf(COURSE)) {
        const texts = ['The pace is fast.', 'Please pause after each step.', 'The examples help.'];
        for (const text of texts) await data.saveFeedback(person, null, text, lastMonday);
        if ((await data.openWeeks(COURSE, lastMonday)).every((p) => p.id !== person.id)) continue;
        const added = (await data.commentsToSummarize(person.id)).filter((c) => texts.includes(c.body)).map((c) => c.id);
        await data.saveSummary(person, added,
            '(Example) Most comments say the pace is fast. The worked examples are popular.\n\nSuggested action: pause for a minute after each new step.', lastMonday);
    }
}

// Invented tutor questions, in this course and in a finished second one, where only the tutor was used.
const OTHER = 'practice-networks';
if (!(await getPool().query('select 1 from events where course = $1', [OTHER])).rowCount) {
    await upsertCourse(OTHER, 'practice-networks-token');
    for (const [task, title] of [['01_networks_lab-1', 'Draw a network'], ['01_networks_lab-2', 'Count the ties']]) {
        await upsertTask({ course: OTHER, taskId: task, notebook: '01_networks_lab', title, solution: '1' });
    }
    const asked = [
        [COURSE, 'demo-ada', '01_practice_lab-1', 1, 'What does the colon in 1:10 do?', 50], [COURSE, 'demo-bo', '01_practice_lab-1', 1, 'I get "object not found"', 30],
        [COURSE, 'demo-bo', '01_practice_lab-1', 2, 'Still the same error', 29], [COURSE, 'demo-bo', '01_practice_lab-1', 3, 'Is it because of the capital letter?', 28],
        [COURSE, 'demo-dee', '02_practice_homework-2', 1, 'Why is mtcars[mpg] wrong?', 5], [OTHER, 'net-student', '01_networks_lab-1', 1, 'How do I color the nodes?', 20],
    ];
    for (const [course, student, task, level, question, hours] of asked) {
        await getPool().query('insert into events (course, student, task_id, level, question, found, ts) values ($1, $2, $3, $4, $5, true, $6)',
            [course, student, task, level, question, new Date(now - hours * 3_600_000)]);
    }
}

for (const [course, title] of [[COURSE, 'Practice Statistics, Spring 2027'], [OTHER, 'Practice Networks, Fall 2026']]) {
    await getPool().query('update courses set title = $2, archived_at = case when $3 then now() end where course = $1 and title is null', [course, title, course === OTHER]);
}
await getPool().query(`insert into people (course, email, github, github_id, name, role)
    select $2, email, github, github_id, name, role from people where course = $1 and role = 'owner' on conflict do nothing`, [COURSE, OTHER]);

// --- the stand-in for GitHub -----------------------------------------------------

const EXTRA = 'someone-not-on-the-list';
const accountId = (login) => 1000 + [...login].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1_000_000, 7);

const app = express();
app.get('/dev/sign-in', async (req, res) => {
    const people = (await data.roster(COURSE)).filter((p) => p.github);
    const link = (login, label) => html`<a class="card" href="/portal/callback?${new URLSearchParams({ code: login, state: String(req.query.state) }).toString()}">${label}</a>`;
    res.type('html').send(page({
        title: 'Practice sign-in',
        body: html`<h1>Practice sign-in</h1><p>On the real portal, GitHub appears here. Who do you want to be?</p>
            ${people.map((p) => link(p.github, `${p.name} (${p.role})`))}${link(EXTRA, 'Someone who is not on the course list')}`,
    }));
});
app.use(createApp({
    origin,
    storage,
    adminKey: ADMIN_KEY,
    checker,
    feedback,
    installer: path.resolve(here, '..', '..', 'install.R').replaceAll('\\', '/'),
    now: () => new Date(),
    identity: {
        authorizeUrl: ({ state }) => `${origin}/dev/sign-in?state=${encodeURIComponent(state)}`,
        fetchAccount: async ({ code }) => ({ login: code, id: accountId(code) }),
    },
}));

const server = app.listen(PORT, '127.0.0.1', () => {
    console.log(`\nPractice portal:  ${origin}/portal`);
    console.log(`Homework to hand in as Ada:  ${path.join(here, 'homework', 'answered', '03_practice_homework.qmd')}`);
    console.log(REAL ? 'Homework is checked by the real Claude. This costs money.'
        : 'Homework is checked by a simulated Claude. It knows only the practice exercises.');
    checker.start();
    feedback.start();
    console.log(`Admin API key (practice only):  ${ADMIN_KEY}\nCtrl+C stops it.`);
});
server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Set PORT to another number.` : err);
    process.exit(1);
});
process.on('SIGINT', () => server.close(() => closePool().then(() => process.exit(0))));

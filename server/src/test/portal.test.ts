/**
 * The portal, tested through HTTP against a real Postgres, in a database of its
 * own (<name>_portal) so it can run next to integration.test.ts.
 *
 * All people, homework and answers here are invented.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import http, { type Server } from 'node:http';
import pg from 'pg';

const baseUrl = new URL(process.env.DATABASE_URL ?? 'postgresql://unset/unset');
if (!/test/i.test(baseUrl.pathname)) throw new Error('Refusing to run: DATABASE_URL does not name a test database.');
const dbName = `${baseUrl.pathname.slice(1)}_portal`;
const ownUrl = new URL(baseUrl);
ownUrl.pathname = `/${dbName}`;
process.env.DATABASE_URL = ownUrl.href;
process.env.RATE_LIMIT ??= '1000';

const { createApp } = await import('../app.js');
const { closePool, getPool, upsertCourse, upsertTask } = await import('../db.js');
const { SCHEMA_SQL } = await import('../schema.js');
const { commentsToSummarize, saveHomework, saveRoster, saveSummary, staffOf, students } = await import('../portal/data.js');
const { parseHomework, readHomeworkFile } = await import('../portal/homework.js');
const { parseRoster } = await import('../portal/roster.js');
const { folderStorage } = await import('../portal/storage.js');
const { isPast, parseLocal, sundayNight, formatTime } = await import('../portal/time.js');
const { portalFromEnv } = await import('../portal/config.js');

// --- fixtures ------------------------------------------------------------------

const COURSE = 'stats-test';
const SNA = 'sna-test';
const CLASS_TOKEN = 'stats-class-token';
const SNA_TOKEN = 'sna-class-token';
const ADMIN_KEY = 'admin-key-for-tests-0123456789abcdef';
const SLUG = '01_demo_homework';

const f = '```';
const STARTER = `---
title: "Homework 1"
---

${f}{r}
#| task: ${SLUG}
library(tidyverse)
${f}

# 1. Count the rows \`{${SLUG}-1}\`

${f}{r}
#| task: ${SLUG}-1

# Your code here
${f}

# 2. Explain the result \`{${SLUG}-2}\`

${f}{r}
#| task: ${SLUG}-2
mean(c(1, 2, 6))
${f}

Your answer:
`;
const ONE = STARTER.replace('# Your code here', 'nrow(cars)');
const BOTH = ONE.replace('Your answer:', 'Your answer: The mean is 3 because of the 6.');

const ACCOUNTS: Record<string, number> = { 'ada-demo': 101, 'bo-demo': 102, 'ina-demo': 201, 'olu-demo': 301, stranger: 999, 'sna-kid': 103 };

let clock = new Date();
const at = (local: string): void => { clock = parseLocal(local)!; };

let server: Server;
let app: (req: http.IncomingMessage, res: http.ServerResponse) => void;
let freshApp: () => typeof app;
let base: string;
let uploadDir: string;

/** A browser: keeps cookies, sends Origin on posts, does not follow redirects. */
class Browser {
    cookies = new Map<string, string>();

    async request(url: string, init: RequestInit = {}): Promise<Response> {
        const headers = new Headers(init.headers);
        if (this.cookies.size) headers.set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
        if (init.method === 'POST' && !headers.has('Origin')) headers.set('Origin', base);
        const res = await fetch(new URL(url, base), { ...init, headers, redirect: 'manual' });
        for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(';');
            const eq = pair.indexOf('=');
            if (pair.slice(eq + 1) === '') this.cookies.delete(pair.slice(0, eq));
            else this.cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
        }
        return res;
    }
    get = (url: string) => this.request(url);
    text = async (url: string) => (await this.get(url)).text();
    post = (url: string, form: Record<string, string> = {}, headers: Record<string, string> = {}) =>
        this.request(url, { method: 'POST', body: new URLSearchParams(form), headers });

    upload(content: string | Buffer, name = `${SLUG}.qmd`, slug = SLUG): Promise<Response> {
        const form = new FormData();
        form.set('file', new Blob([content as string]), name);
        return this.request(`${C}/homework/${slug}/upload`, { method: 'POST', body: form });
    }
    /** Uploads and returns the receipt's number. */
    async handIn(content: string): Promise<number> {
        const res = await this.upload(content);
        assert.equal(res.status, 303, await res.text());
        return Number(res.headers.get('location')!.split('/').pop());
    }
}
const C = `/portal/c/${COURSE}`;

async function signIn(login: string): Promise<Browser> {
    const b = new Browser();
    const start = await b.get('/portal/login');
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    await b.get(`/portal/callback?code=${login}&state=${encodeURIComponent(state)}`);
    return b;
}

const personId = async (github: string): Promise<number> =>
    Number((await getPool().query('select id from people where course = $1 and github = $2', [COURSE, github])).rows[0].id);

const statuses = async (github: string): Promise<Record<string, string>> => {
    const { rows } = await getPool().query(
        'select task_id, status from exercise_status where person_id = $1 order by task_id', [await personId(github)]);
    return Object.fromEntries(rows.map((r) => [r.task_id, r.status]));
};

const admin = (url: string, init: RequestInit = {}, key = ADMIN_KEY) =>
    fetch(`${base}/api/admin/courses/${COURSE}${url}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${key}` } });

async function tool(token: string, name: string, args: object = {}, student?: string): Promise<{ status: number; payload: any; isError?: boolean }> {
    const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${token}`, ...(student ? { 'X-Tutor-Student': student } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const text = await res.text();
    if (res.status !== 200) return { status: res.status, payload: JSON.parse(text) };
    const { result } = JSON.parse(text.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
    return { status: 200, payload: JSON.parse(result.content[0].text), isError: !!result.isError };
}

async function newToken(b: Browser): Promise<string> {
    const token = (await (await b.post(`${C}/setup`)).text()).match(/pt-[\w-]+/)?.[0];
    assert.ok(token, 'the setup page should show a token');
    return token;
}

before(async () => {
    const root = new pg.Client({ connectionString: baseUrl.href });
    await root.connect();
    if (!(await root.query('select 1 from pg_database where datname = $1', [dbName])).rowCount) {
        await root.query(`create database "${dbName}"`);
    }
    await root.end();
    await getPool().query(SCHEMA_SQL);
    uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-test-'));

    const config = {
        origin: '' as string,
        identity: {
            authorizeUrl: ({ state }: { state: string }) => `https://github.test/authorize?state=${encodeURIComponent(state)}`,
            fetchAccount: async ({ code }: { code: string }) => {
                if (!ACCOUNTS[code]) throw new Error('bad code');
                return { login: code, id: ACCOUNTS[code] };
            },
        },
        storage: folderStorage(uploadDir),
        adminKey: ADMIN_KEY,
        installer: 'https://example.test/install.R',
        now: () => clock,
    };
    // A new app for every test, so one test's rate limits do not reach the next.
    server = http.createServer((req, res) => app(req, res));
    await new Promise<void>((resolve) => { server.listen(0, () => resolve()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config.origin = base;
    freshApp = () => createApp(config);
});

after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closePool();
    await fs.rm(uploadDir, { recursive: true, force: true });
});

const ROSTER = `github,name,section,role
ada-demo,"Demo, Ada",REC5,student
bo-demo,Bo Demo,REC6,student
ina-demo,Ina Structor,,instructor
olu-demo,Olu Owner,,owner
`;

beforeEach(async () => {
    app = freshApp();
    await getPool().query(`truncate feedback, feedback_summaries, audit_log, exercise_status, turns, submissions, extensions, assignment_exercises,
        assignments, personal_tokens, sessions, people, events, tasks, courses restart identity`);
    await upsertCourse(COURSE, CLASS_TOKEN);
    await upsertCourse(SNA, SNA_TOKEN);
    await saveRoster(COURSE, parseRoster(ROSTER), false);
    await saveRoster(SNA, parseRoster('github,name\nsna-kid,Sna Kid'), false);
    // Thursday, Jan 28, 2027. Closes by itself on Sunday, Jan 31.
    const due = parseLocal('2027-01-28 23:59')!;
    await saveHomework({
        course: COURSE, ...readHomeworkFile(`${SLUG}.qmd`, STARTER),
        opensAt: parseLocal('2027-01-22 08:00')!, dueAt: due, closesAt: sundayNight(due),
    });
    at('2027-01-25 12:00');
});

// --- tests -----------------------------------------------------------------------

describe('Abu Dhabi time', () => {
    it('reads and shows local time as UTC+4', () => {
        assert.equal(parseLocal('2027-01-28 23:59')!.toISOString(), '2027-01-28T19:59:00.000Z');
        assert.equal(formatTime(new Date('2027-01-28T19:59:00Z')), 'Thu, Jan 28, 11:59 PM');
        assert.equal(parseLocal('2027-02-30 10:00'), null);
        assert.equal(parseLocal('tomorrow'), null);
    });
    it('counts the whole last minute', () => {
        const due = parseLocal('2027-01-28 23:59')!;
        assert.equal(isPast(new Date('2027-01-28T19:59:59.999Z'), due), false);
        assert.equal(isPast(new Date('2027-01-28T20:00:00.000Z'), due), true);
    });
    it('closes on the following Sunday, also across a month end', () => {
        assert.equal(sundayNight(parseLocal('2027-01-28 23:59')!).toISOString(), parseLocal('2027-01-31 23:59')!.toISOString());
        assert.equal(sundayNight(parseLocal('2027-04-29 23:59')!).toISOString(), parseLocal('2027-05-02 23:59')!.toISOString());
        // 01:00 on Sunday in Abu Dhabi is still Saturday in UTC.
        assert.equal(sundayNight(parseLocal('2027-01-31 01:00')!).toISOString(), parseLocal('2027-01-31 23:59')!.toISOString());
    });
});

describe('reading a homework file', () => {
    const ids = (s: string) => parseHomework(s).map((e) => e.taskId);

    it('takes everything under the heading, including text below the chunk', () => {
        const [, second] = parseHomework(BOTH);
        assert.match(second.text, /because of the 6/);
        assert.equal(second.title, '2. Explain the result');
    });
    it('gives the same result for Windows line endings', () => {
        assert.deepEqual(parseHomework(BOTH.replace(/\n/g, '\r\n')), parseHomework(BOTH));
    });
    it('is not confused by R comments that look like headings', () => {
        const [first] = parseHomework(ONE.replace('nrow(cars)', '# Step one\nnrow(cars)\n# Done'));
        assert.match(first.text, /# Step one\nnrow\(cars\)\n# Done/);
    });
    it('still finds later exercises when a chunk is not closed', () => {
        assert.deepEqual(ids(ONE.replace(`nrow(cars)\n${f}`, 'nrow(cars)')), [`${SLUG}-1`, `${SLUG}-2`]);
    });
    it('matches a marked chunk without its heading', () => {
        const [e] = parseHomework(`${f}{r}\n#| task: ${SLUG}-1\nx <- 1\n${f}`);
        assert.equal(e.taskId, `${SLUG}-1`);
        assert.match(e.text, /x <- 1/);
    });
    it('refuses a file with solutions or with foreign IDs', () => {
        assert.throws(() => readHomeworkFile(`${SLUG}.qmd`, STARTER + '\n::: {.callout-tip title="Solution"}\n1\n:::'), /Solution/);
        assert.throws(() => readHomeworkFile('02_other_homework.qmd', STARTER), /must match the file name/);
    });
});

describe('roster', () => {
    it('reads quotes, semicolons, a byte order mark, and mixed-case usernames', () => {
        assert.deepEqual(parseRoster('\uFEFFGitHub;Name;Section\r\n@Ada-Demo;"Demo; Ada";REC5\r\n'),
            [{ email: null, github: 'ada-demo', name: 'Demo; Ada', section: 'REC5', role: null }]);
    });
    it('reports every problem and imports nothing', () => {
        assert.throws(() => parseRoster('github,name,role\nnot valid!,A,\nx,B,boss\ny,C,\ny,D,'),
            (e: Error) => /Line 2/.test(e.message) && /Line 3/.test(e.message) && /Line 5/.test(e.message));
    });
    it('keeps roles when the file has none, and removes access only when asked', async () => {
        const some = parseRoster('github,name\nolu-demo,Olu Owner\nada-demo,Ada');
        assert.deepEqual((await saveRoster(COURSE, some, false)).missing.sort(), ['bo-demo', 'ina-demo']);
        const owner = await signIn('olu-demo');
        assert.equal((await owner.get(`${C}/staff/people`)).status, 200);
        assert.equal((await students(COURSE)).length, 2);
        await saveRoster(COURSE, some, true);
        assert.equal((await students(COURSE)).length, 1);
    });
});

describe('a roster that gets its GitHub usernames later', () => {
    const count = async () => (await getPool().query(`select count(*)::int as n from people where course = $1`, [COURSE])).rows[0].n;
    const load = (csv: string) => saveRoster(COURSE, parseRoster(csv), false);

    it('lists students without one, who can sign in once it is added, with nobody doubled', async () => {
        await load('email,github,name,section\nCy@school.test,,Cy Demo,');
        const total = await count();
        const ina = await signIn('ina-demo');
        assert.match(await ina.text(`${C}/staff`), /Cy Demo[\s\S]*no GitHub username yet/);

        ACCOUNTS['cy-demo'] = 104;
        assert.equal((await (await signIn('cy-demo')).get(`${C}/homework`)).status, 303);
        const { added } = await load('email,github,name,section\ncy@school.test,Cy-Demo,Cy Demo,REC6');
        assert.equal(added, 0);
        assert.equal(await count(), total);
        assert.equal((await (await signIn('cy-demo')).get(`${C}/homework`)).status, 200);

        // An older file without the username or section must not undo that.
        await load('email,github,name,section\ncy@school.test,,Cy Demo,');
        const { rows } = await getPool().query(`select github, section from people where email = 'cy@school.test'`);
        assert.deepEqual(rows, [{ github: 'cy-demo', section: 'REC6' }]);
    });
    it('hands access over when a username is corrected', async () => {
        await load('email,github,name\nada@school.test,ada-demo,Ada');
        const wrong = await signIn('ada-demo');
        await load('email,github,name\nada@school.test,stranger,Ada');
        assert.equal((await wrong.get(`${C}/homework`)).status, 404);
        assert.equal((await (await signIn('stranger')).get(`${C}/homework`)).status, 200);
        assert.equal(await count(), 4);
    });
    it('refuses to give one username to two people', async () => {
        await load('email,github,name\nada@school.test,ada-demo,Ada');
        await assert.rejects(load('email,github,name\nnew@school.test,ada-demo,New'), /already listed/);
        assert.throws(() => parseRoster('email,name\n,Nobody'), /needs an email or a GitHub/);
    });
});

describe('feedback', () => {
    const give = async (from: Browser, to: string, body: string, named = false) => {
        const id = await personId(to);
        return from.post(`${C}/feedback`, { [`for-${id}`]: body, ...(named && { [`named-${id}`]: 'yes' }) });
    };
    const page = async (login: string) => (await signIn(login)).text(`${C}/feedback`);
    const summarizeFor = async (login: string, text: string) => {
        const person = (await staffOf(COURSE)).find((p) => p.github === login)!;
        await saveSummary(person, (await commentsToSummarize(person.id)).map((c) => c.id), text, '2027-01-25');
    };

    it('takes a comment for each person at once and stores nothing about the author', async () => {
        const ada = await signIn('ada-demo');
        const [olu, ina] = [await personId('olu-demo'), await personId('ina-demo')];
        const res = await ada.post(`${C}/feedback`, { [`for-${olu}`]: 'to the owner', [`for-${ina}`]: 'to the instructor' });
        assert.match(await res.text(), /was sent/);
        const { rows } = await getPool().query('select recipient_id::int, person_id, body, given_on::text from feedback order by body desc');
        assert.deepEqual(rows, [
            { recipient_id: olu, person_id: null, body: 'to the owner', given_on: '2027-01-25' },
            { recipient_id: ina, person_id: null, body: 'to the instructor', given_on: '2027-01-25' },
        ]);
        assert.equal((await getPool().query(`select 1 from audit_log where action <> 'import_roster'`)).rowCount, 0);
    });
    it('shows no one an anonymous original, before or after the summary', async () => {
        await give(await signIn('ada-demo'), 'olu-demo', 'SECRET-WORDS one');
        await give(await signIn('bo-demo'), 'ina-demo', 'SECRET-WORDS two');
        const nobodySees = async () => {
            for (const login of ['olu-demo', 'ina-demo', 'ada-demo', 'bo-demo']) {
                const b = await signIn(login);
                for (const url of ['/feedback', '/feedback?all=1', '/staff', '/staff/manage', '/homework']) {
                    assert.doesNotMatch(await b.text(C + url), /SECRET-WORDS/, `${login} ${url}`);
                }
            }
            assert.doesNotMatch(await (await admin('/feedback')).text(), /SECRET-WORDS/);
        };
        await nobodySees();
        await summarizeFor('olu-demo', 'A summary');
        await nobodySees();
    });
    it('shows the count at once, even for one comment, and then the summary', async () => {
        await give(await signIn('ada-demo'), 'olu-demo', 'one');
        assert.match(await page('olu-demo'), /1 anonymous comment since the last summary\./);
        await give(await signIn('bo-demo'), 'olu-demo', 'two');
        assert.match(await page('olu-demo'), /2 anonymous comments since/);

        await summarizeFor('olu-demo', 'Both want <b>more</b> examples.');
        const after = await page('olu-demo');
        assert.match(after, /Summary of 2027-01-25 · 2 anonymous comments[\s\S]*Both want &lt;b&gt;more/);
        assert.doesNotMatch(after, /since the last/);
        assert.equal((await getPool().query('select 1 from feedback')).rowCount, 0);
    });
    it('deletes only the comments a summary covers, and never summarizes them twice', async () => {
        const ada = await signIn('ada-demo');
        await give(ada, 'olu-demo', 'first');
        const person = (await staffOf(COURSE)).find((p) => p.github === 'olu-demo')!;
        const ids = (await commentsToSummarize(person.id)).map((c) => c.id);
        await give(ada, 'olu-demo', 'arrived meanwhile');
        await give(ada, 'olu-demo', 'signed one', true);
        await saveSummary(person, ids, 'S', '2027-01-25');
        await assert.rejects(saveSummary(person, ids, 'S again', '2027-01-25'), /already summarized/);
        assert.deepEqual((await commentsToSummarize(person.id)).map((c) => c.body), ['arrived meanwhile']);
        const text = await page('olu-demo');
        assert.match(text, /from Demo, Ada<\/div>\s*<div class="said">signed one/);
        assert.doesNotMatch(text, /S again/);
    });
    it('keeps the owner\'s feedback from the instructor: summary, count and signed comments', async () => {
        const ada = await signIn('ada-demo');
        await give(ada, 'olu-demo', 'x');
        await summarizeFor('olu-demo', 'OWNER-SUMMARY');
        await give(ada, 'ina-demo', 'y');
        await summarizeFor('ina-demo', 'INSTRUCTOR-SUMMARY');
        await give(ada, 'olu-demo', 'z');
        await give(ada, 'olu-demo', 'OWNER-SIGNED', true);

        const owner = await page('olu-demo');
        for (const text of [/OWNER-SUMMARY/, /INSTRUCTOR-SUMMARY/, /OWNER-SIGNED/, /For Ina Structor/]) assert.match(owner, text);

        const ina = await signIn('ina-demo');
        for (const url of ['/feedback', `/feedback?to=${await personId('olu-demo')}`, `/feedback?recipient_id=${await personId('olu-demo')}`]) {
            const text = await ina.text(C + url);
            assert.match(text, /INSTRUCTOR-SUMMARY/);
            assert.doesNotMatch(text, /OWNER|For Olu|since the last/);
        }
        assert.equal((await ina.get(`/api/admin/courses/${COURSE}/feedback`)).status, 401);
        assert.doesNotMatch(await page('bo-demo'), /SUMMARY|SIGNED/);
    });
    it('tells students who reads it and that it is summarized', async () => {
        const text = await page('ada-demo');
        assert.match(text, /For Olu Owner[\s\S]*Only Olu Owner reads this/);
        assert.match(text, /For Ina Structor[\s\S]*Ina Structor and Olu Owner read this/);
        assert.match(text, /Claude, an AI model, summarizes them/);
    });
    it('goes only to staff of this course, needs text, and keeps what was typed', async () => {
        const ada = await signIn('ada-demo');
        assert.equal((await give(ada, 'bo-demo', 'hello')).status, 400);
        assert.equal((await give(ada, 'olu-demo', '  ')).status, 400);
        const long = await give(ada, 'olu-demo', 'long'.repeat(1001), true);
        assert.equal(long.status, 400);
        assert.match(await long.text(), /longlong[\s\S]*checked/);
        assert.equal((await getPool().query('select 1 from feedback')).rowCount, 0);
    });
    it('is available through the admin key as counts, summaries and signed comments', async () => {
        await give(await signIn('ada-demo'), 'ina-demo', 'hi');
        assert.deepEqual(await (await admin('/feedback')).json(), [
            { recipient: { id: await personId('olu-demo'), name: 'Olu Owner' }, waiting: 0, summaries: [], signed: [] },
            { recipient: { id: await personId('ina-demo'), name: 'Ina Structor' }, waiting: 1, summaries: [], signed: [] },
        ]);
    });
});

describe('signing in', () => {
    it('lets a student on the roster in', async () => {
        const b = await signIn('ada-demo');
        assert.equal((await b.get('/portal')).headers.get('location'), C);
        assert.match(await b.text(`${C}/homework`), /Homework 1/);
    });
    it('refuses someone who is not on the roster and names the account', async () => {
        const b = await signIn('stranger');
        assert.equal(b.cookies.size, 0);
        assert.equal((await b.get(`${C}/homework`)).status, 303);
    });
    it('refuses a sign-in that this browser did not start', async () => {
        const b = new Browser();
        assert.equal((await b.get('/portal/callback?code=ada-demo&state=made-up')).status, 400);
        await b.get('/portal/login');
        assert.equal((await b.get('/portal/callback?code=ada-demo&state=made-up')).status, 400);
        assert.equal((await b.get('/portal/callback?code=ada-demo&state=undefined')).status, 400);
        assert.equal((await b.get(`${C}/homework`)).status, 303);
    });
    it('remembers the account, so a recycled username does not inherit records', async () => {
        await signIn('ada-demo');
        ACCOUNTS['ada-demo'] = 555;
        try {
            const impostor = await signIn('ada-demo');
            assert.equal((await impostor.get(`${C}/homework`)).status, 303);
        } finally {
            ACCOUNTS['ada-demo'] = 101;
        }
    });
    it('sets a cookie scripts cannot read and stores it only hashed', async () => {
        const b = new Browser();
        const start = await b.get('/portal/login');
        const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
        const res = await b.get(`/portal/callback?code=ada-demo&state=${state}`);
        const cookie = res.headers.getSetCookie().find((c) => c.startsWith('portal='))!;
        assert.match(cookie, /HttpOnly/);
        assert.match(cookie, /SameSite=Lax/);
        const { rows } = await getPool().query('select id_hash from sessions');
        assert.notEqual(rows[0].id_hash, b.cookies.get('portal'));
    });
    it('ends with sign-out, with time, and with removal from the roster', async () => {
        const b = await signIn('ada-demo');
        const stolen = new Browser();
        stolen.cookies = new Map(b.cookies);
        await b.post('/portal/logout');
        assert.equal((await stolen.get(`${C}/homework`)).status, 303);

        const c = await signIn('ada-demo');
        await getPool().query(`update people set active = false where github = 'ada-demo'`);
        assert.equal((await c.get(`${C}/homework`)).status, 404);

        const d = await signIn('bo-demo');
        at('2027-02-09 12:00');
        assert.equal((await d.get(`${C}/homework`)).status, 303);
    });
});

describe('students reach only their own records', () => {
    it('hides another student\'s receipt and file', async () => {
        const ada = await signIn('ada-demo');
        const bo = await signIn('bo-demo');
        const id = await ada.handIn(BOTH);
        for (const page of ['receipt', 'file']) {
            assert.equal((await ada.get(`${C}/${page}/${id}`)).status, 200);
            assert.equal((await bo.get(`${C}/${page}/${id}`)).status, 404);
            assert.equal((await new Browser().get(`${C}/${page}/${id}`)).status, 303);
        }
        assert.doesNotMatch(await bo.text(`${C}/homework/${SLUG}`), /receipt/);
    });
    it('closes every staff page and action to students, and owner pages to instructors', async () => {
        const ada = await signIn('ada-demo');
        const ina = await signIn('ina-demo');
        const bo = await personId('bo-demo');
        const me = await personId('ada-demo');

        for (const url of ['/staff', `/staff/download/${SLUG}`, `/staff/${bo}/${SLUG}`, `/staff/${me}/${SLUG}`, '/staff/manage', '/staff/people']) {
            assert.equal((await ada.get(C + url)).status, 404, url);
            assert.equal((await ina.get(C + url)).status, url === '/staff/people' ? 404 : 200, url);
        }
        for (const [url, form] of [
            [`/staff/${me}/${SLUG}/status`, { status: 'accepted' }],
            [`/staff/${me}/${SLUG}/extension`, { due: '2027-01-30T23:59' }],
            [`/staff/${me}/${SLUG}/excuse`, { excused: 'yes' }],
            [`/staff/people/${me}/revoke`, {}],
        ] as [string, Record<string, string>][]) {
            assert.equal((await ada.post(C + url, form)).status, 404, url);
        }
        assert.equal((await ina.post(`${C}/staff/people/${me}/revoke`)).status, 404);
        const { rows } = await getPool().query('select (select count(*) from extensions)::int + (select count(*) from exercise_status)::int as n');
        assert.equal(rows[0].n, 0);
    });
    it('keeps courses apart, for students and staff', async () => {
        const kid = await signIn('sna-kid');
        const ina = await signIn('ina-demo');
        const id = await (await signIn('ada-demo')).handIn(BOTH);
        assert.equal((await kid.get(`${C}/homework`)).status, 404);
        assert.equal((await kid.get(`/portal/c/${SNA}/receipt/${id}`)).status, 404);
        assert.equal((await ina.get(`/portal/c/${SNA}/staff`)).status, 404);
    });
    it('refuses forms sent from another website', async () => {
        const ina = await signIn('ina-demo');
        const url = `${C}/staff/${await personId('ada-demo')}/${SLUG}/status`;
        for (const origin of ['https://evil.example', 'null', '']) {
            assert.equal((await ina.post(url, { status: 'accepted' }, { Origin: origin })).status, 403, origin);
        }
        assert.deepEqual(await statuses('ada-demo'), {});
    });
});

describe('handing in', () => {
    it('stores the file unchanged, marks the exercises, and shows a receipt', async () => {
        const ada = await signIn('ada-demo');
        const id = await ada.handIn(BOTH);
        assert.deepEqual(await statuses('ada-demo'), { [`${SLUG}-1`]: 'submitted', [`${SLUG}-2`]: 'submitted' });
        const receipt = await ada.text(`${C}/receipt/${id}`);
        assert.match(receipt, /All 2 exercises are answered/);
        assert.match(receipt, /Mon, Jan 25, 2027, 12:00:00 PM/);

        const file = await ada.get(`${C}/file/${id}`);
        assert.equal(await file.text(), BOTH);
        assert.match(file.headers.get('content-disposition')!, /^attachment/);
        assert.equal(file.headers.get('content-type'), 'application/octet-stream');
    });
    it('says which exercises are still blank', async () => {
        const ada = await signIn('ada-demo');
        const id = await ada.handIn(ONE);
        assert.deepEqual(await statuses('ada-demo'), { [`${SLUG}-1`]: 'submitted' });
        assert.match(await ada.text(`${C}/receipt/${id}`), /only 1 of 2[\s\S]*Not answered yet/);
    });
    it('shows one plain status per homework', async () => {
        const ada = await signIn('ada-demo');
        assert.match(await ada.text(`${C}/homework`), /Not handed in/);
        await ada.handIn(ONE);
        assert.match(await ada.text(`${C}/homework`), /Incomplete/);
        await ada.handIn(BOTH);
        const page = await ada.text(`${C}/homework`);
        assert.match(page, />Handed in</);
        assert.doesNotMatch(page, /Incomplete|Not handed in|\d of \d/);
    });
    it('gives students and staff their own menu, and instructors no way to People', async () => {
        const menu = async (login: string) => (await (await signIn(login)).text(`${C}/feedback`)).match(/<nav>[\s\S]*<\/nav>/)![0];
        assert.match(await menu('ada-demo'), /Homework<[\s\S]*Feedback<[\s\S]*Tutor setup</);
        assert.doesNotMatch(await menu('ada-demo'), /Home<|Tutor<|Manage/);
        assert.match(await menu('olu-demo'), /Home<[\s\S]*Tutor<[\s\S]*Feedback<[\s\S]*Manage</);
        assert.doesNotMatch(await menu('olu-demo'), /Tutor setup/);
        assert.match(await (await signIn('olu-demo')).text(`${C}/staff/manage`), /staff\/people/);
        assert.doesNotMatch(await (await signIn('ina-demo')).text(`${C}/staff/manage`), /staff\/people/);
    });
    it('refuses blank, wrong, unreadable and oversized files, and stores nothing', async () => {
        const ada = await signIn('ada-demo');
        for (const [content, name, message] of [
            [STARTER, 'hw.qmd', /still unanswered/],
            ['# Notes', 'hw.qmd', /no exercises from/],
            [BOTH, 'hw.html', /upload the .qmd/],
            [Buffer.from([0xff, 0xfe, 0x00, 0x41]), 'hw.qmd', /cannot be read/],
            ['x'.repeat(2 * 1024 * 1024 + 1), 'hw.qmd', /too large/],
        ] as [string | Buffer, string, RegExp][]) {
            const res = await ada.upload(content, name);
            assert.equal(res.status, 400, name);
            assert.match(await res.text(), message);
        }
        assert.equal((await getPool().query('select 1 from submissions')).rowCount, 0);
    });
    it('escapes student text and ignores a hostile file name', async () => {
        const ada = await signIn('ada-demo');
        await ada.upload(BOTH.replace('The mean', '<script>alert(1)</script> The mean'), '../../<img src=x>.qmd');
        const ina = await signIn('ina-demo');
        const page = await ina.text(`${C}/staff/${await personId('ada-demo')}/${SLUG}`);
        assert.match(page, /&lt;script&gt;alert/);
        assert.doesNotMatch(page, /<script>alert|<img/);
        assert.doesNotMatch(await ada.text(`${C}/receipt/1`), /<img/);
        for (const file of await fs.readdir(uploadDir, { recursive: true })) assert.doesNotMatch(file, /img/);
    });
    it('keeps accepted exercises and answers missing from a later file', async () => {
        const ada = await signIn('ada-demo');
        await ada.handIn(BOTH);
        const ina = await signIn('ina-demo');
        await ina.post(`${C}/staff/${await personId('ada-demo')}/${SLUG}/status`, { task: `${SLUG}-1`, status: 'accepted' });
        await ada.handIn(ONE.replace('nrow(cars)', 'ncol(cars)'));
        assert.deepEqual(await statuses('ada-demo'), { [`${SLUG}-1`]: 'accepted', [`${SLUG}-2`]: 'submitted' });
    });
});

describe('deadlines', () => {
    const late = async (github = 'ada-demo') => {
        const rows = await (await admin('/status')).json() as any[];
        return rows.find((r) => r.github === github).homework[SLUG];
    };

    it('is on time until the end of Thursday 11:59 PM and late from midnight', async () => {
        const ada = await signIn('ada-demo');
        clock = new Date('2027-01-28T19:59:59Z');
        await ada.handIn(BOTH);
        assert.equal((await late()).late, false);

        const bo = await signIn('bo-demo');
        clock = new Date('2027-01-28T20:00:00Z');
        const id = await bo.handIn(BOTH);
        assert.equal((await late('bo-demo')).late, true);
        assert.match(await bo.text(`${C}/receipt/${id}`), /after the deadline/);
    });
    it('closes for everyone after Sunday 11:59 PM, extension or not', async () => {
        const ada = await signIn('ada-demo');
        const ina = await signIn('ina-demo');
        const url = `${C}/staff/${await personId('ada-demo')}/${SLUG}/extension`;
        assert.equal((await ina.post(url, { due: '2027-01-31T23:59' })).status, 303);

        clock = new Date('2027-01-31T19:59:59Z');
        await ada.handIn(ONE);
        clock = new Date('2027-01-31T20:00:00Z');
        const res = await ada.upload(BOTH);
        assert.equal(res.status, 400);
        assert.match(await res.text(), /closed on Sun, Jan 31, 11:59 PM/);
        assert.equal((await late()).done, 1);
    });
    it('does not accept anything before it opens', async () => {
        at('2027-01-22 07:59');
        const ada = await signIn('ada-demo');
        const res = await ada.upload(BOTH);
        assert.equal(res.status, 400);
        assert.match(await res.text(), /opens on Fri, Jan 22, 8:00 AM/);
    });
    it('does not make unchanged answers late when one is fixed on Friday', async () => {
        const ada = await signIn('ada-demo');
        await ada.handIn(ONE);
        at('2027-01-29 10:00');
        await ada.handIn(ONE);
        assert.equal((await late()).late, false);
        await ada.handIn(BOTH);
        assert.equal((await late()).late, true);
        const { rows } = await getPool().query('select task_id from exercise_status where answered_at > $1', [parseLocal('2027-01-29 00:00')]);
        assert.deepEqual(rows, [{ task_id: `${SLUG}-2` }]);
    });
    it('lifts the late mark with an extension, also one given afterwards, for that student only', async () => {
        at('2027-01-30 12:00');
        const ada = await signIn('ada-demo');
        const bo = await signIn('bo-demo');
        await ada.handIn(BOTH);
        await bo.handIn(BOTH);
        const ina = await signIn('ina-demo');
        const url = `${C}/staff/${await personId('ada-demo')}/${SLUG}/extension`;
        await ina.post(url, { due: '2027-01-30T23:59' });
        assert.equal((await late()).late, false);
        assert.equal((await late('bo-demo')).late, true);
        await ina.post(url, { due: '' });
        assert.equal((await late()).late, true);
    });
    it('refuses extensions past Sunday, before the deadline, or that make no sense', async () => {
        const ina = await signIn('ina-demo');
        const url = `${C}/staff/${await personId('ada-demo')}/${SLUG}/extension`;
        for (const due of ['2027-02-01T00:00', '2027-01-28T12:00', 'soon']) {
            assert.equal((await ina.post(url, { due })).status, 400, due);
        }
        assert.equal((await getPool().query('select 1 from extensions')).rowCount, 0);
    });
});

describe('exercises', () => {
    const list = `${C}/staff/exercises/${SLUG}`;
    const third = `# 3. Draw it \`{${SLUG}-3}\`\n\nPlot <b>cars</b>.\n\n${f}{r}\n#| task: ${SLUG}-3\n\n# Your code here\n${f}`;

    it('open for students, with their own answer only', async () => {
        const ada = await signIn('ada-demo');
        const bo = await signIn('bo-demo');
        const url = `${C}/homework/${SLUG}/${SLUG}-1`;
        assert.match(await ada.text(`${C}/homework/${SLUG}`), new RegExp(`href="${url}"`));
        assert.match(await ada.text(url), /Not handed in[\s\S]*Your code here/);
        await ada.handIn(ONE);
        assert.match(await ada.text(url), /Your answer<[\s\S]*nrow\(cars\)/);
        assert.doesNotMatch(await bo.text(url), /nrow\(cars\)/);
        assert.equal((await ada.get(`${C}/homework/${SLUG}/${SLUG}-9`)).status, 404);
        at('2027-01-20 12:00');
        assert.equal((await ada.get(url)).status, 404, 'before it opens');
    });
    it('can be added, edited and deleted by owner and instructor, and by no student', async () => {
        const ada = await signIn('ada-demo');
        for (const url of ['', '/new', `/${SLUG}-1`]) assert.equal((await ada.get(list + url)).status, 404, url);
        assert.equal((await ada.get(`${C}/staff/exercises`)).status, 404);
        for (const url of ['/new', `/${SLUG}-1`, `/${SLUG}-1/delete`, `/${SLUG}-1/restore`]) {
            assert.equal((await ada.post(list + url, { text: third })).status, 404, url);
        }

        const ina = await signIn('ina-demo');
        const olu = await signIn('olu-demo');
        assert.match(await ina.text(`${list}/new`), new RegExp(`task: ${SLUG}-3`));
        assert.equal((await ina.post(`${list}/new`, { text: third.replace(/\n/g, '\r\n') })).status, 303);
        assert.match(await ada.text(`${C}/homework/${SLUG}/${SLUG}-3`), /3\. Draw it[\s\S]*Plot &lt;b&gt;cars/);
        assert.equal((await olu.post(`${list}/${SLUG}-3`, { text: third.replace('Draw it', 'Plot it') })).status, 303);
        assert.match(await ada.text(`${C}/homework/${SLUG}`), /3\. Plot it/);
        assert.equal((await olu.post(`${list}/${SLUG}-3/delete`)).status, 303);
        assert.doesNotMatch(await ada.text(`${C}/homework/${SLUG}`), /Plot it/);
        assert.equal((await ada.get(`${C}/homework/${SLUG}/${SLUG}-3`)).status, 404);
        const { rows } = await getPool().query(`select action from audit_log where action like '%exercise' order by id`);
        assert.deepEqual(rows.map((r) => r.action), ['add_exercise', 'edit_exercise', 'delete_exercise']);
    });
    it('keep their answers when deleted, stop counting, and come back', async () => {
        const ada = await signIn('ada-demo');
        await ada.handIn(ONE);
        const ina = await signIn('ina-demo');
        await ina.post(`${list}/${SLUG}-2/delete`);
        assert.match(await ada.text(`${C}/homework`), />Handed in</);
        await ina.post(`${list}/${SLUG}-2/restore`);
        assert.match(await ada.text(`${C}/homework`), />Incomplete</);

        await ina.post(`${list}/${SLUG}-1/delete`);
        assert.equal((await statuses('ada-demo'))[`${SLUG}-1`], 'submitted');
        assert.equal((await ina.post(`${list}/${SLUG}-2/delete`)).status, 400, 'the last one');
        // A deleted ID is not given to a different exercise.
        await ina.post(`${list}/new`, { text: third });
        await ina.post(`${list}/${SLUG}-3/delete`);
        assert.match(await ina.text(`${list}/new`), new RegExp(`${SLUG}-4`));
    });
    it('still count as blank in a file from before an edit', async () => {
        const ina = await signIn('ina-demo');
        const text = `# 2. Explain the result \`{${SLUG}-2}\`\n\nNew wording.\n\n${f}{r}\n#| task: ${SLUG}-2\nmean(c(1, 2, 6))\n${f}`;
        assert.equal((await ina.post(`${list}/${SLUG}-2`, { text })).status, 303);
        await (await signIn('ada-demo')).handIn(ONE);
        assert.deepEqual(await statuses('ada-demo'), { [`${SLUG}-1`]: 'submitted' });
    });
    it('refuse text that would break the match with students\' files or show a solution', async () => {
        const ina = await signIn('ina-demo');
        for (const text of [
            'No heading', third.replaceAll(`${SLUG}-3`, `${SLUG}-1`), `Intro\n\n${third}`, `${third}\n\n# Another heading\n\ntext`,
            third.replace(`#| task: ${SLUG}-3\n`, ''), `${third}\n\n::: {.callout-tip title="Solution"}\n1\n:::`,
        ]) {
            const res = await ina.post(`${list}/new`, { text });
            assert.equal(res.status, 400, text);
        }
        assert.equal((await getPool().query('select 1 from assignment_exercises')).rowCount, 2);
        at('2027-02-02 12:00');
        assert.equal((await ina.post(`${list}/new`, { text: third })).status, 400, 'closed');
    });
    it('keep changes made in the portal when the file is loaded again', async () => {
        const ina = await signIn('ina-demo');
        await ina.post(`${list}/new`, { text: third });
        await ina.post(`${list}/${SLUG}-1`, { text: `# 1. Portal title \`{${SLUG}-1}\`\n\nIn words.` });
        await ina.post(`${list}/${SLUG}-2/delete`);
        const again = (overwrite: boolean) => saveHomework({
            course: COURSE, ...readHomeworkFile(`${SLUG}.qmd`, STARTER), overwrite,
            opensAt: parseLocal('2027-01-22 08:00')!, dueAt: parseLocal('2027-01-28 23:59')!, closesAt: parseLocal('2027-01-31 23:59')!,
        });
        assert.deepEqual((await again(false)).sort(), [`${SLUG}-1`, `${SLUG}-2`, `${SLUG}-3`]);
        const ada = await signIn('ada-demo');
        const page = await ada.text(`${C}/homework/${SLUG}`);
        assert.match(page, /Portal title[\s\S]*Draw it/);
        assert.doesNotMatch(page, /Explain the result/);
        assert.deepEqual((await again(true)).sort(), [`${SLUG}-2`, `${SLUG}-3`]);
        assert.match(await ada.text(`${C}/homework/${SLUG}`), /Count the rows/);
    });
});

describe('staff', () => {
    it('can overrule the tutor, both owner and instructor, and it is recorded who did', async () => {
        const ada = await signIn('ada-demo');
        await ada.handIn(BOTH);
        // As the tutor will do in step 2: accepted, by no person.
        await getPool().query(`update exercise_status set status = 'accepted', accepted_at = now()`);
        const here = `${C}/staff/${await personId('ada-demo')}/${SLUG}`;
        const ina = await signIn('ina-demo');
        const olu = await signIn('olu-demo');
        await ina.post(`${here}/status`, { status: 'open', task: `${SLUG}-1` });
        await ina.post(`${here}/status`, { status: 'open', task: `${SLUG}-1` });
        assert.equal((await statuses('ada-demo'))[`${SLUG}-1`], 'open');
        await olu.post(`${here}/status`, { status: 'accepted' });
        assert.deepEqual(Object.values(await statuses('ada-demo')), ['accepted', 'accepted']);
        const { rows } = await getPool().query(`select action, detail from audit_log where action in ('accept', 'reopen') order by id`);
        assert.deepEqual(rows, [
            { action: 'reopen', detail: { changes: [{ taskId: `${SLUG}-1`, from: 'accepted', byTutor: true }] } },
            { action: 'accept', detail: { changes: [{ taskId: `${SLUG}-1`, from: 'open', byTutor: false }] } },
        ]);
        assert.match(await ina.text(here), /Olu Owner accepted[\s\S]*Ina Structor reopened[\s\S]*the tutor had accepted it/);
        assert.doesNotMatch(await ada.text(`${C}/homework/${SLUG}/${SLUG}-1`), /Ina Structor|Olu Owner/);
    });
    it('see the class, accept, reopen, and excuse, and it is written down', async () => {
        const ada = await signIn('ada-demo');
        await ada.handIn(ONE);
        const ina = await signIn('ina-demo');
        const here = `${C}/staff/${await personId('ada-demo')}/${SLUG}`;
        const table = await ina.text(`${C}/staff`);
        assert.match(table, /Demo, Ada[\s\S]*incomplete[\s\S]*Bo Demo[\s\S]*not yet/);
        assert.doesNotMatch(table, /Ina Structor/);

        await ina.post(`${here}/status`, { status: 'accepted' });
        assert.deepEqual(Object.values(await statuses('ada-demo')), ['accepted', 'accepted']);
        assert.match(await ina.text(here), /Accepted by Ina Structor/);

        await ina.post(`${here}/status`, { status: 'open', task: `${SLUG}-1` });
        assert.equal((await statuses('ada-demo'))[`${SLUG}-1`], 'open');
        await ada.handIn(ONE);
        assert.equal((await statuses('ada-demo'))[`${SLUG}-1`], 'submitted');

        await ina.post(`${here}/excuse`, { excused: 'yes' });
        assert.match(await ada.text(`${C}/homework`), /Excused/);

        const { rows } = await getPool().query(
            `select a.action, p.github from audit_log a join people p on p.id = a.actor_id order by a.id`);
        assert.deepEqual(rows.map((r) => `${r.github} ${r.action}`),
            ['ina-demo accept', 'ina-demo reopen', 'ina-demo extension']);
    });
    it('download everything as a zip, with the last on-time file next to a late one', async () => {
        const ada = await signIn('ada-demo');
        await ada.handIn(ONE);
        at('2027-01-29 10:00');
        await ada.handIn(BOTH);
        await (await signIn('bo-demo')).handIn(ONE);

        const ina = await signIn('ina-demo');
        const zip = Buffer.from(await (await ina.get(`${C}/staff/download/${SLUG}`)).arrayBuffer());
        const names = [...zip.toString('latin1').matchAll(/PK\x01\x02[\s\S]{42}([\w/.-]+\.qmd)/g)].map((m) => m[1]);
        assert.deepEqual(names.sort(), [
            `${SLUG}/REC5/${SLUG}_ada-demo_2027-01-25_1200.qmd`,
            `${SLUG}/REC5/${SLUG}_ada-demo_2027-01-29_1000_late.qmd`,
            `${SLUG}/REC6/${SLUG}_bo-demo_2027-01-29_1000_late.qmd`,
        ]);
        assert.ok(zip.includes(BOTH));

        const one = Buffer.from(await (await ina.get(`${C}/staff/download/${SLUG}?section=REC6`)).arrayBuffer());
        assert.doesNotMatch(one.toString('latin1'), /ada-demo/);
    });
});

describe('personal tutor tokens', () => {
    it('are shown once, inside the finished command, and stored only hashed', async () => {
        const ada = await signIn('ada-demo');
        const page = await (await ada.post(`${C}/setup`)).text();
        const token = page.match(/pt-[\w-]+/)![0];
        assert.match(page, new RegExp(`student = &quot;ada-demo&quot;|student = "ada-demo"`));
        assert.ok(page.includes(base));
        assert.ok(!(await ada.text(`${C}/setup`)).includes(token));
        const { rows } = await getPool().query('select token_hash from personal_tokens');
        assert.ok(rows.length === 1 && !rows[0].token_hash.includes(token));
    });
    it('decide the identity, whatever the header claims', async () => {
        const token = await newToken(await signIn('ada-demo'));
        const { payload } = await tool(token, 'check_connection', {}, 'bo-demo');
        assert.equal(payload.student_seen_by_server, 'ada-demo');
        assert.equal(payload.course, COURSE);
        assert.equal((await tool(token, 'check_connection')).payload.student_seen_by_server, 'ada-demo');
    });
    it('stop working when replaced, revoked, or removed from the roster', async () => {
        const ada = await signIn('ada-demo');
        const first = await newToken(ada);
        const second = await newToken(ada);
        assert.equal((await tool(first, 'check_connection')).status, 401);
        assert.equal((await tool(second, 'check_connection')).status, 200);

        const owner = await signIn('olu-demo');
        await owner.post(`${C}/staff/people/${await personId('ada-demo')}/revoke`);
        assert.equal((await tool(second, 'check_connection')).status, 401);

        const third = await newToken(ada);
        await getPool().query(`update people set active = false where github = 'ada-demo'`);
        assert.equal((await tool(third, 'check_connection')).status, 401);
    });
    it('open neither the portal, the dashboard, nor the admin API', async () => {
        const token = await newToken(await signIn('olu-demo'));
        const auth = { headers: { Authorization: `Bearer ${token}`, Cookie: `portal=${token}` }, redirect: 'manual' as const };
        assert.equal((await fetch(`${base}${C}/staff`, auth)).status, 303);
        assert.equal((await fetch(`${base}/api/admin/courses/${COURSE}/submissions`, auth)).status, 401);
        process.env.DASHBOARD_PASSWORD = 'dashboard-secret';
        assert.equal((await fetch(`${base}/dashboard`, { headers: { Authorization: `Basic ${Buffer.from(`x:${token}`).toString('base64')}` } })).status, 401);
        assert.equal((await fetch(`${base}/dashboard`, { headers: { Authorization: `Basic ${Buffer.from('x:dashboard-secret').toString('base64')}` } })).status, 200);
    });
});

describe('the Tutor page', () => {
    it('is announced to students', async () => {
        assert.match(await (await signIn('ada-demo')).text(`${C}/setup`), /questions you ask the tutor\. Your instructors can read both, together with your name/);
    });
    const ask = async (course: string, student: string, question: string) =>
        getPool().query(`insert into events (course, student, task_id, level, question, found) values ($1, $2, '01_lab-1', 1, $3, true)`, [course, student, question]);

    it('shows staff this course only, and a student nothing', async () => {
        await ask(COURSE, 'ada-demo', 'STATS <b>question</b>');
        await ask(SNA, 'sna-kid', 'SNA question');
        const url = `${C}/staff/tutor`;
        for (const login of ['olu-demo', 'ina-demo']) {
            const b = await signIn(login);
            assert.match(await b.text(url), /Demo, Ada[\s\S]*STATS &lt;b&gt;question/);
            assert.doesNotMatch(await b.text(`${url}?show=${SNA}`), /SNA question/);
        }
        assert.equal((await (await signIn('ada-demo')).get(url)).status, 404);
    });
    it('counts questions about homework, also when no solution is loaded', async () => {
        const refused = await tool(CLASS_TOKEN, 'get_task_context', { task_id: `${SLUG}-1`, question: 'help with homework' }, 'ada-demo');
        assert.equal(refused.payload.error, 'homework_task');
        const page = await (await signIn('ina-demo')).text(`${C}/staff/tutor`);
        assert.match(page, /help with homework/);
        assert.doesNotMatch(page, /No solution loaded/);
    });
});

describe('courses', () => {
    const S = `/portal/c/${SNA}`;
    const own = async () => saveRoster(SNA, [{ email: null, github: 'olu-demo', name: 'Olu Owner', section: '', role: 'owner' }], false);
    const landing = async (b: Browser) => (await b.get('/portal')).headers.get('location');

    it('show one name to those in one course, and a list to the owner', async () => {
        await own();
        const top = async (login: string) => (await (await signIn(login)).text(`${C}/feedback`)).match(/<header>[\s\S]*<\/header>/)![0];
        assert.match(await top('olu-demo'), new RegExp(`<details[\\s\\S]*${SNA}[\\s\\S]*Your courses`));
        for (const login of ['ina-demo', 'ada-demo']) {
            assert.match(await top(login), new RegExp(COURSE));
            assert.doesNotMatch(await top(login), new RegExp(`<details|${SNA}|Your courses`));
        }
    });

    it('cannot be opened by changing the address, not even by the owner of another one', async () => {
        // sna-test has a tutor and students, but none of these three is on its list.
        for (const login of ['ada-demo', 'ina-demo', 'olu-demo']) {
            const b = await signIn(login);
            for (const page of ['', '/homework', '/feedback', '/setup', '/staff', '/staff/tutor', '/staff/manage', '/staff/people', '/staff/exercises']) {
                assert.equal((await b.get(S + page)).status, 404, `${login} ${page}`);
            }
            assert.equal((await b.post(`${S}/setup`)).status, 404);
            for (const action of ['archive', 'restore', 'rename']) {
                assert.equal((await b.post(`/portal/courses/${SNA}/${action}`, { name: 'Mine' })).status, 404, `${login} ${action}`);
            }
        }
        const { rows } = await getPool().query('select title, archived_at from courses where course = $1', [SNA]);
        assert.deepEqual(rows, [{ title: null, archived_at: null }]);
    });

    it('give a role only where it was given', async () => {
        // Ina teaches one course and is a student in the other.
        await saveRoster(SNA, [{ email: null, github: 'ina-demo', name: 'Ina', section: '', role: 'student' }], false);
        const ina = await signIn('ina-demo');
        assert.equal((await ina.get(`${C}/staff`)).status, 200);
        assert.equal((await ina.get(`${S}/homework`)).status, 200);
        for (const page of ['/staff', '/staff/tutor', '/staff/manage', '/staff/people']) assert.equal((await ina.get(S + page)).status, 404, page);
        assert.doesNotMatch(await ina.text(`${S}/homework`), /Manage</);
        assert.match(await ina.text('/portal/courses'), new RegExp(`${SNA}<[\\s\\S]*>student<[\\s\\S]*${COURSE}<[\\s\\S]*>instructor<`));
        assert.doesNotMatch(await ina.text('/portal/courses'), /Archive|Rename|Add a course/);
        assert.equal((await ina.post(`/portal/courses/${COURSE}/archive`)).status, 404);
        assert.equal((await ina.post('/portal/courses', { name: 'New', id: 'new-course' })).status, 404);
    });

    it('open where the person was last, on any device', async () => {
        await own();
        const olu = await signIn('olu-demo');
        await olu.get(`${C}/staff`);
        clock = new Date(clock.getTime() + 60_000);
        await olu.get(`${S}/staff/tutor`);
        assert.equal(await landing(await signIn('olu-demo')), S);
        clock = new Date(clock.getTime() + 60_000);
        await olu.get(`${C}/staff`);
        assert.equal(await landing(await signIn('olu-demo')), C);
    });

    it('show only the pages they use', async () => {
        await getPool().query('delete from people where course = $1', [SNA]);
        await own();
        const olu = await signIn('olu-demo');
        assert.equal((await olu.get(S)).headers.get('location'), `${S}/staff/tutor`);
        const menu = (await olu.text(`${S}/staff/tutor`)).match(/<nav>[\s\S]*<\/nav>/)![0];
        assert.match(menu, /Tutor<[\s\S]*Manage</);
        assert.doesNotMatch(menu, /Home<|Feedback</);
    });

    it('can be archived and restored, while the tutor and the old dashboard keep working', async () => {
        await own();
        process.env.DASHBOARD_PASSWORD = 'dashboard-secret';
        const olu = await signIn('olu-demo');
        await olu.get(`${S}/staff/tutor`);
        assert.equal((await olu.post(`/portal/courses/${SNA}/archive`)).status, 303);

        assert.equal(await landing(olu), C);
        assert.doesNotMatch((await olu.text(`${C}/staff`)).match(/<header>[\s\S]*<\/header>/)![0], new RegExp(SNA));
        assert.match(await olu.text('/portal/courses'), new RegExp(`Archived[\\s\\S]*${SNA}[\\s\\S]*Restore`));
        assert.equal((await olu.get(`${S}/staff/tutor`)).status, 200);

        const check = await tool(SNA_TOKEN, 'check_connection', {}, 'sna-kid');
        assert.equal(check.status, 200);
        assert.equal(check.payload.course, SNA);
        const dashboard = await fetch(`${base}/dashboard?course=${SNA}`, { headers: { Authorization: `Basic ${Buffer.from('x:dashboard-secret').toString('base64')}` } });
        assert.equal(dashboard.status, 200);
        assert.match(await dashboard.text(), new RegExp(SNA));

        await olu.post(`/portal/courses/${SNA}/restore`);
        assert.doesNotMatch(await olu.text('/portal/courses'), /<h2>Archived/);
    });

    it('can be added and renamed by an owner, but never taken over', async () => {
        const olu = await signIn('olu-demo');
        const before = (await getPool().query('select token_hash from courses where course = $1', [SNA])).rows;
        const taken = await olu.post('/portal/courses', { name: 'Mine now', id: SNA });
        assert.equal(taken.status, 400);
        assert.match(await taken.text(), /already taken/);
        assert.equal((await olu.get(`${S}/staff/tutor`)).status, 404);
        assert.deepEqual((await getPool().query('select token_hash from courses where course = $1', [SNA])).rows, before);
        for (const id of ['', 'ab', 'with space', '../up', 'a--b', 'x'.repeat(41)]) {
            assert.equal((await olu.post('/portal/courses', { name: 'New', id })).status, 400, id);
        }

        const made = await olu.post('/portal/courses', { name: 'Networks <2027>', id: 'Net-2027' });
        assert.equal(made.headers.get('location'), '/portal/c/net-2027/staff/manage');
        assert.match(await olu.text('/portal/c/net-2027/staff/manage'), /Networks &lt;2027&gt;/);
        assert.equal((await (await signIn('ina-demo')).get('/portal/c/net-2027')).status, 404);
        await olu.post('/portal/courses/net-2027/rename', { name: 'Better name' });
        assert.match(await olu.text('/portal/courses'), /Better name/);
        const { rows } = await getPool().query("select action from audit_log where course = 'net-2027' order by id");
        assert.deepEqual(rows.map((r) => r.action), ['create_course', 'rename_course']);
    });
});

describe('homework solutions stay on the server', () => {
    const lab = { course: COURSE, taskId: 'lab-1', notebook: 'lab', title: 'Lab', solution: 'lab_answer' };
    const hw = { course: COURSE, taskId: `${SLUG}-1`, notebook: SLUG, title: 'HW', solution: 'secret_answer' };

    it('for class tokens and personal tokens alike, while lab hints still work', async () => {
        await upsertTask(lab);
        await upsertTask({ ...hw, kind: 'homework' });
        const personal = await newToken(await signIn('ada-demo'));
        for (const token of [CLASS_TOKEN, personal]) {
            const refused = await tool(token, 'get_task_context', { task_id: hw.taskId }, 'ada-demo');
            assert.equal(refused.payload.error, 'homework_task');
            assert.doesNotMatch(JSON.stringify(refused.payload), /secret_answer/);
            assert.equal((await tool(token, 'get_task_context', { task_id: 'lab-1' }, 'ada-demo')).payload.reference_solution, 'lab_answer');
        }
    });
    it('also when the solution was loaded before the homework was created', async () => {
        await upsertTask(hw);
        await saveHomework({
            course: COURSE, ...readHomeworkFile(`${SLUG}.qmd`, STARTER),
            opensAt: parseLocal('2027-01-22 08:00')!, dueAt: parseLocal('2027-01-28 23:59')!, closesAt: parseLocal('2027-01-31 23:59')!,
        });
        assert.equal((await tool(CLASS_TOKEN, 'get_task_context', { task_id: hw.taskId }, 'ada-demo')).payload.error, 'homework_task');
    });
});

describe('admin API', () => {
    it('lists and downloads submissions', async () => {
        await (await signIn('ada-demo')).handIn(BOTH);
        const [s] = await (await admin(`/submissions?assignment=${SLUG}`)).json() as any[];
        assert.equal(s.github, 'ada-demo');
        assert.equal(s.late, false);
        assert.equal(await (await admin(`/submissions/${s.id}/file`)).text(), BOTH);
        assert.ok(Buffer.from(await (await admin(`/assignments/${SLUG}/download`)).arrayBuffer()).includes(BOTH));
        assert.equal((await fetch(`${base}/api/admin/courses/${SNA}/submissions/${s.id}/file`, { headers: { Authorization: `Bearer ${ADMIN_KEY}` } })).status, 404);
    });
    it('loads a roster, whole or not at all', async () => {
        const post = (body: string) => admin('/roster', { method: 'POST', body, headers: { 'Content-Type': 'text/csv' } });
        assert.equal((await post('github,name\nnew-demo,New\n!!,Bad')).status, 400);
        assert.equal((await students(COURSE)).length, 2);
        assert.equal((await (await post('github,name\nnew-demo,New')).json() as any).added, 1);
    });
    it('refuses every other key, and guessing', async () => {
        for (const key of ['', 'wrong', CLASS_TOKEN]) assert.equal((await admin('/submissions', {}, key)).status, 401);
        const session = await signIn('olu-demo');
        assert.equal((await session.get(`/api/admin/courses/${COURSE}/submissions`)).status, 401);
        for (let i = 0; i < 20; i++) await admin('/submissions', {}, `guess-${i}`);
        assert.equal((await admin('/submissions', {}, 'guess')).status, 429);
    });
});

describe('a server without portal settings', () => {
    it('keeps the tutor running and the portal and admin API shut', async () => {
        const bare = await new Promise<Server>((resolve) => { const s = createApp(portalFromEnv({})).listen(0, () => resolve(s)); });
        const url = `http://127.0.0.1:${(bare.address() as AddressInfo).port}`;
        try {
            assert.equal((await fetch(`${url}/healthz`)).status, 200);
            assert.equal((await fetch(`${url}/portal`)).status, 503);
            assert.equal((await fetch(`${url}/api/admin/courses/${COURSE}/submissions`)).status, 503);
        } finally {
            await new Promise((resolve) => bare.close(resolve));
        }
    });
});

describe('upgrading the live database', () => {
    it('leaves existing courses, solutions and logs untouched, and can run twice', async () => {
        const { rows: before } = await getPool().query('select * from courses order by course');
        await upsertTask({ course: SNA, taskId: 'net-1', notebook: 'net', title: 'T', solution: 'S' });
        await getPool().query(SCHEMA_SQL);
        assert.deepEqual((await getPool().query('select * from courses order by course')).rows, before);
        assert.equal((await tool(SNA_TOKEN, 'get_task_context', { task_id: 'net-1' }, 'sna-kid')).payload.reference_solution, 'S');
    });
    it('serves hints even if the new code starts before the migration', async () => {
        await upsertTask({ course: SNA, taskId: 'net-1', notebook: 'net', title: 'T', solution: 'S' });
        await getPool().query('alter table tasks drop column kind');
        try {
            assert.equal((await tool(SNA_TOKEN, 'get_task_context', { task_id: 'net-1' }, 'sna-kid')).payload.reference_solution, 'S');
        } finally {
            await getPool().query(SCHEMA_SQL);
        }
    });
});

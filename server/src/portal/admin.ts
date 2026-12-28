/**
 * The admin API, for working with submissions from Claude Code or a script. It has
 * its own key (ADMIN_API_KEY): no student credential, class token, or browser
 * session opens it.
 */
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { listCourses } from '../db.js';
import type { PortalConfig } from './config.js';
import {
    assignments, classTable, dueFor, extensions, findAssignment, feedback, findSubmission, roster, saveRoster, submissions,
} from './data.js';
import { bulkZip, downloadName, sendFile } from './downloads.js';
import { parseRoster } from './roster.js';
import { rateLimiter, secretsEqual } from './security.js';
import { isPast, parseLocal } from './time.js';

export function adminRouter(config: PortalConfig): Router {
    const router = Router();
    const failures = rateLimiter(20, 10);

    router.use((req: Request, res: Response, next: NextFunction) => {
        res.set('Cache-Control', 'no-store');
        if (!config.adminKey || config.adminKey.length < 32) {
            res.status(503).json({ error: 'disabled', message: 'Set ADMIN_API_KEY (at least 32 characters) to enable the admin API.' });
            return;
        }
        const ip = req.ip ?? '';
        if (failures.exceeded(ip)) {
            res.status(429).json({ error: 'rate_limited' });
            return;
        }
        const key = (req.get('authorization') ?? '').match(/^Bearer\s+(.+)$/i)?.[1] ?? '';
        if (!secretsEqual(key, config.adminKey)) {
            failures.hit(ip);
            res.status(401).json({ error: 'unauthorized' });
            return;
        }
        next();
    });

    router.param('course', async (_req, res, next, course: string) => {
        if ((await listCourses()).some((c) => c.course === course)) next();
        else res.status(404).json({ error: 'unknown_course' });
    });

    const times = (a: { opens_at: Date; due_at: Date; closes_at: Date }) =>
        ({ opens_at: a.opens_at, due_at: a.due_at, closes_at: a.closes_at });

    router.get('/courses/:course/assignments', async (req, res) => {
        res.json((await assignments(req.params.course)).map((a) => ({ slug: a.slug, title: a.title, ...times(a) })));
    });

    router.get('/courses/:course/status', async (req, res) => {
        const { homework, rows } = await classTable(req.params.course);
        res.json(rows.map(({ person, cells }) => ({
            github: person.github, name: person.name, section: person.section,
            homework: Object.fromEntries(homework.map((a, i) => [a.slug, cells[i]])),
        })));
    });

    router.get('/courses/:course/submissions', async (req, res) => {
        const wanted = typeof req.query.assignment === 'string' ? req.query.assignment : null;
        const list = (await assignments(req.params.course)).filter((a) => !wanted || a.slug === wanted);
        if (wanted && list.length === 0) {
            res.status(404).json({ error: 'unknown_assignment' });
            return;
        }
        const exts = await extensions(list.map((a) => a.id));
        const out = await Promise.all(list.map(async (a) =>
            (await submissions(a.id)).map((s) => ({
                id: s.id,
                assignment: a.slug,
                github: s.github,
                name: s.name,
                section: s.section,
                role: s.role,
                received_at: s.received_at,
                late: isPast(s.received_at, dueFor(a, exts.find((x) => x.assignment_id === a.id && x.person_id === s.person_id))),
                filename: s.filename,
                bytes: s.bytes,
                sha256: s.sha256,
            }))
        ));
        res.json(out.flat());
    });

    router.get('/courses/:course/submissions/:id/file', async (req, res) => {
        const found = /^\d{1,15}$/.test(req.params.id) ? await findSubmission(req.params.course, Number(req.params.id)) : null;
        if (!found || !config.storage) {
            res.status(found ? 503 : 404).json({ error: found ? 'no_storage' : 'unknown_submission' });
            return;
        }
        const { submission, assignment, person } = found;
        const [ext] = await extensions([assignment.id], person.id);
        const late = isPast(submission.received_at, dueFor(assignment, ext));
        sendFile(res, downloadName(assignment, person, submission, late), await config.storage.read(submission.storage_key));
    });

    router.get('/courses/:course/assignments/:slug/download', async (req, res) => {
        const assignment = await findAssignment(req.params.course, req.params.slug);
        if (!assignment || !config.storage) {
            res.status(assignment ? 503 : 404).json({ error: assignment ? 'no_storage' : 'unknown_assignment' });
            return;
        }
        const section = typeof req.query.section === 'string' ? req.query.section : undefined;
        sendFile(res, `${assignment.slug}.zip`, await bulkZip(assignment, config.storage, section));
    });

    router.get('/courses/:course/roster', async (req, res) => {
        res.json((await roster(req.params.course)).map(({ id: _id, course: _course, ...p }) => p));
    });

    router.post('/courses/:course/roster', express.text({ type: 'text/csv', limit: '1mb' }), async (req, res) => {
        if (typeof req.body !== 'string') {
            res.status(415).json({ error: 'expected_csv', message: 'Send the file with Content-Type: text/csv.' });
            return;
        }
        let entries;
        try {
            entries = parseRoster(req.body);
        } catch (err) {
            res.status(400).json({ error: 'invalid_roster', message: (err as Error).message });
            return;
        }
        try {
            res.json(await saveRoster(req.params.course, entries, req.query.deactivate_missing === 'true'));
        } catch (err) {
            // A pg error has a code; ours are messages about the file.
            if (!(err instanceof Error) || 'code' in err) throw err;
            res.status(409).json({ error: 'roster_conflict', message: err.message });
        }
    });

    router.get('/courses/:course/feedback', async (req, res) => {
        const since = req.query.since;
        if (since !== undefined && (typeof since !== 'string' || !parseLocal(`${since} 00:00`))) {
            res.status(400).json({ error: 'invalid_since', message: 'Use since=YYYY-MM-DD.' });
            return;
        }
        res.json(await feedback(req.params.course, null, since));
    });

    router.use((_req, res) => { res.status(404).json({ error: 'not_found' }); });
    router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
        console.error('[admin] request failed', err);
        res.status(500).json({ error: 'internal_error' });
    });
    return router;
}

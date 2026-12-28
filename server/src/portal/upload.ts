/** Checking an uploaded homework file and recording it. */
import crypto from 'node:crypto';
import type { Assignment, Exercise, Person } from './data.js';
import { exercises, recordUpload } from './data.js';
import { parseHomework, sameWork, type ParsedExercise } from './homework.js';
import type { FileStorage } from './storage.js';
import { formatTime, isPast } from './time.js';

export const MAX_BYTES = 2 * 1024 * 1024;

/** Something the student can fix. The message is shown to them. */
export class UploadProblem extends Error {}

export interface FileReport {
    answered: ParsedExercise[];
    /** Present, but still exactly as handed out. */
    blank: Exercise[];
    missing: Exercise[];
}

export function inspect(data: Buffer, expected: Exercise[]): FileReport {
    let text: string;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
        text = '\0';
    }
    if (text.includes('\0')) throw new UploadProblem('This file cannot be read as text. Please upload the .qmd file you worked in.');

    const parsed = parseHomework(text);
    const report: FileReport = { answered: [], blank: [], missing: [] };
    for (const exercise of expected) {
        const match = parsed.find((p) => p.taskId === exercise.task_id);
        if (!match) report.missing.push(exercise);
        else if ([exercise.starter, ...exercise.old_starters].some((s) => sameWork(match.text, s))) report.blank.push(exercise);
        else report.answered.push(match);
    }
    return report;
}

/** Only students wait for the opening: staff try a homework first. */
export function checkOpen(assignment: Assignment, at: Date, person: Person): void {
    if (person.role === 'student' && at < assignment.opens_at) throw new UploadProblem(`This homework opens on ${formatTime(assignment.opens_at)}.`);
    if (isPast(at, assignment.closes_at)) {
        throw new UploadProblem(`This homework closed on ${formatTime(assignment.closes_at)}. Nothing was stored. If something went wrong, email your instructors.`);
    }
}

export async function acceptUpload(u: {
    assignment: Assignment;
    person: Person;
    file: { originalname: string; buffer: Buffer } | undefined;
    receivedAt: Date;
    storage: FileStorage;
    /** Whether Claude checks the answers. */
    check?: boolean;
}): Promise<number> {
    checkOpen(u.assignment, u.receivedAt, u.person);
    if (!u.file) throw new UploadProblem('Please choose your homework file first.');
    if (!/\.qmd$/i.test(u.file.originalname)) {
        throw new UploadProblem('Please upload the .qmd file you worked in, not the rendered page or a PDF.');
    }

    const report = inspect(u.file.buffer, await exercises([u.assignment.id]));
    if (report.answered.length === 0) {
        throw new UploadProblem(report.blank.length > 0
            ? 'All exercises in this file are still unanswered, so nothing was handed in. Did you save the file in Positron?'
            : `This file has no exercises from "${u.assignment.title}". Did you pick the right homework?`);
    }

    // The file goes first: a stray file is harmless, a receipt without a file is not.
    const storageKey = `${u.assignment.course}/${u.assignment.slug}/${u.person.id}/${crypto.randomUUID()}.qmd`;
    await u.storage.save(storageKey, u.file.buffer);

    return recordUpload({
        assignment: u.assignment,
        person: u.person,
        filename: u.file.originalname.replace(/[\u0000-\u001f]/g, '').slice(-200),
        data: u.file.buffer,
        storageKey,
        receivedAt: u.receivedAt,
        answered: report.answered,
        check: u.check ?? false,
    });
}

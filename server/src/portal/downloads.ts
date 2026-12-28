import type { Response } from 'express';
import {
    dueFor, extensions, findPerson, submissions,
    type Assignment, type Person, type Submission,
} from './data.js';
import type { FileStorage } from './storage.js';
import { isPast, toLocalInput } from './time.js';
import { zip } from './zip.js';

/** Student files are only ever offered as downloads, never shown as a page. */
export function sendFile(res: Response, filename: string, data: Buffer): void {
    res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
    });
    res.send(data);
}

/** Names say whose file it is and when it came in, since the student's own name for it rarely does. */
export function downloadName(assignment: Assignment, person: Person, s: Submission, late: boolean): string {
    const time = toLocalInput(s.received_at).replace('T', '_').replace(':', '');
    return `${assignment.slug}_${person.github}_${time}${late ? '_late' : ''}.qmd`;
}

/**
 * The newest file of every student. If that one is late, the last on-time file is
 * included too, because which one counts is a decision for staff.
 */
export async function bulkZip(assignment: Assignment, storage: FileStorage, section?: string): Promise<Buffer> {
    const [all, exts] = await Promise.all([submissions(assignment.id), extensions([assignment.id])]);
    const files: { name: string; data: Buffer }[] = [];

    for (const personId of new Set(all.map((s) => s.person_id))) {
        const person = await findPerson(assignment.course, personId);
        if (!person || person.role !== 'student' || (section && person.section !== section)) continue;

        const due = dueFor(assignment, exts.find((x) => x.person_id === personId));
        const mine = all.filter((s) => s.person_id === personId);
        const isLate = (s: Submission) => isPast(s.received_at, due);
        const chosen = new Set([mine[0], ...(isLate(mine[0]) ? mine.filter((s) => !isLate(s)).slice(0, 1) : [])]);

        for (const s of chosen) {
            const folder = person.section ? `${person.section.replace(/[^\w-]/g, '_')}/` : '';
            files.push({
                name: `${assignment.slug}/${folder}${downloadName(assignment, person, s, isLate(s))}`,
                data: await storage.read(s.storage_key),
            });
        }
    }
    return zip(files);
}

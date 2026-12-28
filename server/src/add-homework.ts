/**
 * Creates a homework in the portal, or updates its dates and exercises, from the
 * student version of its notebook.
 *
 *   npm run add-homework -- <NN_topic_homework.qmd> --course stats-2027-spring \
 *       --opens "2027-01-22 08:00" --due "2027-01-28 23:59"
 *
 * Times are Abu Dhabi time. It closes on the Sunday after the deadline at 11:59 PM
 * unless --closes says otherwise. Changes staff made to exercises in the portal are kept,
 * unless --overwrite says that the file's wording should replace them.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { closePool, listCourses } from './db.js';
import { saveHomework } from './portal/data.js';
import { readHomeworkFile } from './portal/homework.js';
import { formatTime, parseLocal, sundayNight } from './portal/time.js';

function time(flag: string, value: string): Date {
    const date = parseLocal(value);
    if (!date) throw new Error(`--${flag} "${value}" is not a time like "2027-01-28 23:59".`);
    return date;
}

async function main(): Promise<void> {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            course: { type: 'string' },
            opens: { type: 'string' },
            due: { type: 'string' },
            closes: { type: 'string' },
            overwrite: { type: 'boolean', default: false },
            'dry-run': { type: 'boolean', default: false },
        },
    });
    const [file] = positionals;
    if (!file || !values.course || !values.opens || !values.due) {
        throw new Error('Usage: npm run add-homework -- <file.qmd> --course <course> --opens "YYYY-MM-DD HH:MM" --due "YYYY-MM-DD HH:MM" [--closes "..."] [--overwrite] [--dry-run]');
    }

    const homework = readHomeworkFile(path.basename(file), await fs.readFile(file, 'utf8'));
    const opensAt = time('opens', values.opens);
    const dueAt = time('due', values.due);
    const closesAt = values.closes ? time('closes', values.closes) : sundayNight(dueAt);
    if (!(opensAt < dueAt && dueAt <= closesAt)) throw new Error('The order must be: opens, due, closes.');

    console.log(`\n${homework.title}  (${homework.slug})`);
    console.log(`  opens   ${formatTime(opensAt)}\n  due     ${formatTime(dueAt)}\n  closes  ${formatTime(closesAt)}\n`);
    for (const e of homework.exercises) console.log(`  ${e.taskId.padEnd(32)} ${e.title}`);

    if (values['dry-run']) {
        console.log('\n[dry run] nothing saved.');
        return;
    }
    if (!(await listCourses()).some((c) => c.course === values.course)) {
        throw new Error(`Unknown course "${values.course}". Create it with:  npm run add-course -- ${values.course}`);
    }
    const kept = await saveHomework({ course: values.course, ...homework, opensAt, dueAt, closesAt, overwrite: values.overwrite });
    console.log('\nSaved.');
    if (kept.length > 0) console.log(`Added, edited or deleted in the portal, and left that way: ${kept.join(', ')}`);
}

main()
    .catch((err) => {
        console.error(err instanceof Error ? err.message : err);
        process.exitCode = 1;
    })
    .finally(() => closePool());

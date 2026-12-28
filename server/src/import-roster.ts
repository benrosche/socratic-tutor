/**
 * Loads the class list into the portal from a local CSV file.
 *
 *   npm run roster -- <roster.csv> --course stats-2027-spring [--dry-run] [--deactivate-missing]
 *
 * Columns: email,github,name,section,role. A person needs an email or a GitHub
 * username; add usernames later and load the file again. Keep it out of git.
 */
import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { closePool, listCourses } from './db.js';
import { saveRoster } from './portal/data.js';
import { parseRoster } from './portal/roster.js';

async function main(): Promise<void> {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            course: { type: 'string' },
            'dry-run': { type: 'boolean', default: false },
            'deactivate-missing': { type: 'boolean', default: false },
        },
    });
    const [file] = positionals;
    if (!file || !values.course) {
        throw new Error('Usage: npm run roster -- <roster.csv> --course <course> [--dry-run] [--deactivate-missing]');
    }

    const entries = parseRoster(await fs.readFile(file, 'utf8'));
    for (const e of entries) {
        console.log(`  ${(e.github ?? '-').padEnd(24)} ${(e.email ?? '-').padEnd(24)} ${(e.role ?? '').padEnd(11)} ${e.section.padEnd(8)} ${e.name}`);
    }
    if (values['dry-run']) {
        console.log(`\n[dry run] ${entries.length} people read, nothing saved.`);
        return;
    }

    if (!(await listCourses()).some((c) => c.course === values.course)) {
        throw new Error(`Unknown course "${values.course}". Create it with:  npm run add-course -- ${values.course}`);
    }
    const { added, updated, missing } = await saveRoster(values.course, entries, values['deactivate-missing']);
    console.log(`\n${added} added, ${updated} updated.`);
    if (missing.length > 0) {
        console.log(values['deactivate-missing']
            ? `Access removed for ${missing.length} no longer listed: ${missing.join(', ')}`
            : `${missing.length} in the portal but not in this file: ${missing.join(', ')}\nAdd --deactivate-missing to remove their access. Their work is kept.`);
    }
}

main()
    .catch((err) => {
        console.error(err instanceof Error ? err.message : err);
        process.exitCode = 1;
    })
    .finally(() => closePool());

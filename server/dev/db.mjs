/**
 * A throwaway local Postgres for development and tests. No Docker needed.
 *
 *   npm run dev:db          (from server/; leave it running, Ctrl+C stops it)
 *
 * Listens on 127.0.0.1:5433 only. The data lives in dev/.data, which git ignores;
 * delete that folder to start from scratch.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

const here = path.dirname(fileURLToPath(import.meta.url));
const databaseDir = path.join(here, '.data', 'pg');
const port = Number(process.env.DEV_DB_PORT ?? 5433);

const db = new EmbeddedPostgres({
    databaseDir,
    user: 'postgres',
    password: 'test',
    port,
    persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
    onLog: () => {},
    onError: (e) => { if (e) console.error(String(e)); },
});

if (!fs.existsSync(path.join(databaseDir, 'PG_VERSION'))) await db.initialise();

/** Whether a database from an earlier start still answers. */
async function alreadyRunning() {
    const probe = db.getPgClient();
    probe.on('error', () => {});
    try {
        await probe.connect();
        await probe.end();
        return true;
    } catch {
        return false;
    }
}

if (await alreadyRunning()) {
    console.log(`The local Postgres is already running on port ${port}. Nothing to do.`);
    process.exit(0);
}
try {
    await db.start();
} catch {
    console.error(`Postgres could not start on port ${port}. Usually a part of an earlier one is still there.`);
    console.error('End it in the Task Manager (postgres.exe) and try again, or set DEV_DB_PORT to another port.');
    process.exit(1);
}

const client = db.getPgClient();
await client.connect();
for (const name of ['tutor_test', 'tutor_dev']) {
    const { rowCount } = await client.query('select 1 from pg_database where datname = $1', [name]);
    if (!rowCount) await client.query(`create database ${name}`);
}
await client.end();

console.log(`Local Postgres is running on 127.0.0.1:${port} (databases: tutor_test, tutor_dev). Ctrl+C stops it.`);

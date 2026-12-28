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
await db.start();

const client = db.getPgClient();
await client.connect();
for (const name of ['tutor_test', 'tutor_dev']) {
    const { rowCount } = await client.query('select 1 from pg_database where datname = $1', [name]);
    if (!rowCount) await client.query(`create database ${name}`);
}
await client.end();

console.log(`Local Postgres is running on 127.0.0.1:${port} (databases: tutor_test, tutor_dev). Ctrl+C stops it.`);

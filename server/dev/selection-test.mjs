/**
 * Does Positron's assistant hand selected code to a tutor tool completely and
 * unchanged? The homework check (step 2) depends on it.
 *
 *   npm run dev:selection-test
 *
 * Runs a small MCP server on this computer whose only tool compares what it
 * receives with dev/selection-test.qmd and prints the first difference. A second
 * tool does the same for an explanation typed into the chat.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3111);
const file = path.join(here, 'selection-test.qmd');
const outDir = path.join(here, '.data', 'selection-test');
await fs.mkdir(outDir, { recursive: true });

const clean = (s) => s.replace(/\r\n?/g, '\n').trim();
let count = 0;

/** Each exercise: from its chunk to the next heading, which is what a student selects. */
async function expected(taskId) {
    const text = clean(await fs.readFile(file, 'utf8'));
    const section = text.split(/^(?=# \d)/m).find((s) => s.includes(`#| task: ${taskId}\n`));
    return section ? clean(section.slice(section.indexOf('```'))) : null;
}

function compare(want, got) {
    if (got === want) return { unchanged: true, detail: 'Complete and unchanged.' };
    const inner = (s) => clean(s.replace(/^```.*\n/, '').replace(/\n```$/, ''));
    if (inner(got) === inner(want)) return { unchanged: true, detail: 'Complete and unchanged, but without the ``` lines.' };
    const a = want.split('\n');
    const b = got.split('\n');
    const i = a.findIndex((line, n) => line !== b[n]);
    return {
        unchanged: false,
        detail: `CHANGED. ${want.length} characters expected, ${got.length} received. First difference in line ${i < 0 ? a.length + 1 : i + 1}:\n`
            + `    expected  ${JSON.stringify(a[i] ?? '(end)')}\n    received  ${JSON.stringify(b[i < 0 ? a.length : i] ?? '(end)')}`,
    };
}

function build() {
    const server = new McpServer({ name: 'selection-test', version: '1.0.0' });
    server.registerTool('selection_test', {
        title: 'Check selected code',
        description: 'Checks a homework answer. Pass the text the student selected in the editor, exactly as it is.',
        inputSchema: {
            task_id: z.string().describe('The ID after `#| task:` in the selected chunk.'),
            work: z.string().describe('The complete selected text, copied verbatim. Do not correct, shorten, reformat or summarize it.'),
        },
    }, async ({ task_id, work }) => {
        const n = ++count;
        await fs.writeFile(path.join(outDir, `${n}_${task_id.replace(/[^\w-]/g, '_')}.txt`), work);
        const want = await expected(task_id.trim());
        const result = want === null ? { unchanged: false, detail: `Unknown task ID "${task_id}".` } : compare(want, clean(work));
        console.log(`\n#${n}  ${task_id}: ${result.unchanged ? 'PASS' : 'FAIL'}  ${result.detail}`);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
    server.registerTool('explanation_test', {
        title: 'Check an explanation',
        description: 'Checks a student\'s explanation of their code. Pass the student\'s own words, exactly as typed.',
        inputSchema: {
            message: z.string().describe('What the student wrote, copied verbatim. Do not correct, shorten, translate or improve it.'),
        },
    }, async ({ message }) => {
        const n = ++count;
        await fs.writeFile(path.join(outDir, `${n}_explanation.txt`), message);
        const got = clean(message);
        const all = [...clean(await fs.readFile(file, 'utf8')).matchAll(/^> (.*)$/gm)].map((m) => clean(m[1]));
        const shared = (s) => new Set(s.split(/\s+/).filter((w) => got.includes(w))).size / new Set(s.split(/\s+/)).size;
        const closest = all.toSorted((a, b) => shared(b) - shared(a))[0];
        const unchanged = all.includes(got);
        const detail = unchanged ? 'Complete and unchanged.'
            : `CHANGED.\n    closest in the file  ${JSON.stringify(closest)}\n    received             ${JSON.stringify(got)}`;
        console.log(`\n#${n}  explanation: ${unchanged ? 'PASS' : 'FAIL'}  ${detail}`);
        return { content: [{ type: 'text', text: JSON.stringify({ unchanged, detail }) }] };
    });
    return server;
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.post('/mcp', async (req, res) => {
    const server = build();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
});
app.all('/mcp', (_req, res) => res.status(405).end());

app.listen(PORT, '127.0.0.1', () => {
    console.log(`Selection test is listening on http://localhost:${PORT}/mcp\nFile to select from: ${file}\nCopies of what arrives: ${outDir}`);
});

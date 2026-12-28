/**
 * Splitting a homework notebook into its exercises.
 *
 * An exercise is everything under the heading that carries its `{id}` chip, plus
 * any chunk elsewhere with its `#| task: id` marker. The whole section counts, not
 * only the marked chunk, because written answers (INTERPRET) may stand below it.
 */
import { notebookOf } from '../solutions.js';

export interface ParsedExercise {
    taskId: string;
    title: string;
    text: string;
}

const MARKER = /^\s*#\|\s*task:\s*([\w-]+-\d+)\s*$/;
const CHIP = /\{([\w-]+-\d+)\}/g;
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

export function parseHomework(content: string): ParsedExercise[] {
    const lines = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const found = new Map<string, { title: string; lines: string[] }>();

    const add = (taskId: string, title: string, more: string[]): void => {
        const entry = found.get(taskId) ?? { title: '', lines: [] };
        entry.title ||= title;
        entry.lines.push(...more);
        found.set(taskId, entry);
    };

    let section: { taskId: string; level: number } | null = null;
    let chunk: { fence: string; taskId: string | null; lines: string[] } | null = null;

    const closeChunk = (): void => {
        if (!chunk) return;
        const taskId = chunk.taskId ?? section?.taskId;
        if (taskId) add(taskId, '', chunk.lines);
        chunk = null;
    };

    for (const line of lines) {
        const heading = line.match(/^(#{1,6})\s+(.*)$/);
        const chip = heading ? [...heading[2].matchAll(CHIP)].pop() : undefined;

        // A chip heading starts an exercise even inside an open chunk. Otherwise
        // one deleted ``` would swallow every exercise after it.
        if (heading && chip) {
            closeChunk();
            section = { taskId: chip[1], level: heading[1].length };
            add(chip[1], heading[2].replace(chip[0], '').replace(/`/g, '').replace(/\s+/g, ' ').trim(), [line]);
            continue;
        }

        const fence = line.match(FENCE);

        if (chunk) {
            chunk.lines.push(line);
            chunk.taskId ??= line.match(MARKER)?.[1] ?? null;
            if (fence && fence[1].startsWith(chunk.fence) && fence[2].trim() === '') closeChunk();
            continue;
        }
        if (fence) {
            chunk = { fence: fence[1], taskId: null, lines: [line] };
            continue;
        }
        if (heading && section && heading[1].length <= section.level) section = null;
        if (section) add(section.taskId, '', [line]);
    }
    closeChunk();

    return [...found].map(([taskId, e]) => ({ taskId, title: e.title, text: e.lines.join('\n').trim() }));
}

/** What a new exercise starts from. */
export const exerciseTemplate = (taskId: string): string => `# ${taskId.match(/\d+$/)}. Title \`{${taskId}}\`

**REPEAT.** Write the question here.

\`\`\`{r}
#| task: ${taskId}

# Your code here
\`\`\``;

/** Reads one exercise typed into the portal. Returns it, or says what is wrong. */
export function readExercise(input: string, taskId: string): ParsedExercise | string {
    const text = input.replace(/\r\n?/g, '\n').trim();
    if (text.length > 20_000) return 'This text is too long.';
    if (/title\s*=\s*"Solution"/.test(text)) return 'This text contains a Solution callout, which students would see. Please remove it.';
    const parsed = parseHomework(text);
    if (parsed.length !== 1 || parsed[0].taskId !== taskId || !parsed[0].title || parsed[0].text !== text) {
        return `The text must start with one heading that ends in \`{${taskId}}\` and contain only this exercise.`;
    }
    if (/^\s*```+\s*\{r/m.test(text) && !text.split('\n').some((line) => line.match(MARKER)?.[1] === taskId)) {
        return `The code chunk needs the line "#| task: ${taskId}", so that the tutor recognizes the exercise.`;
    }
    return parsed[0];
}

/** Whether two versions of an exercise differ in more than spacing. */
export function sameWork(a: string, b: string): boolean {
    const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
    return squash(a) === squash(b);
}

/** Reads the student version of a homework file. Throws with a message for the instructor. */
export function readHomeworkFile(filename: string, content: string): {
    slug: string;
    title: string;
    exercises: ParsedExercise[];
} {
    const slug = filename.replace(/\.qmd$/i, '').replace(/-student$/, '');
    if (!/^[\w-]+$/.test(slug)) throw new Error(`"${slug}" cannot be a homework name. Use letters, digits, _ and -.`);

    // Its text is stored as the blank version, so it must be what students get.
    if (/title\s*=\s*"Solution"/.test(content)) {
        throw new Error('This file contains Solution callouts. Use the student version of the homework.');
    }

    const exercises = parseHomework(content).filter((e) => notebookOf(e.taskId) === slug);
    if (exercises.length === 0) {
        throw new Error(`No exercises with IDs like ${slug}-1 in this file. The IDs must match the file name.`);
    }

    const title = content.match(/^title:\s*(.+?)\s*$/m)?.[1].replace(/^(["'])(.*)\1$/, '$2') ?? slug;
    return { slug, title, exercises };
}

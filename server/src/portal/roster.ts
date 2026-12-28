/** Reading the class list: a CSV file with the columns email, github, name, section, role. */
import { normalizeStudent } from '../usernames.js';
import type { Role, RosterEntry } from './data.js';

const ROLES: Role[] = ['student', 'instructor', 'owner'];

/** One CSV line. Handles quotes, which names like "Doe, Jane" need. */
function cells(line: string, separator: string): string[] {
    const out: string[] = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quoted && c === '"' && line[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') quoted = !quoted;
        else if (c === separator && !quoted) { out.push(cell); cell = ''; }
        else cell += c;
    }
    out.push(cell);
    return out.map((s) => s.trim());
}

/** Throws one error listing every problem, so a file is imported whole or not at all. */
export function parseRoster(text: string): RosterEntry[] {
    const lines = text.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
    // Excel saves "CSV" with semicolons in some regions.
    const separator = lines[0].includes(';') ? ';' : ',';
    const header = cells(lines[0].toLowerCase(), separator);
    const at = (name: string) => header.indexOf(name);
    if (at('name') < 0 || (at('github') < 0 && at('email') < 0)) {
        throw new Error('The first line must name the columns: email,github,name,section,role');
    }

    const problems: string[] = [];
    const entries: RosterEntry[] = [];
    lines.forEach((line, i) => {
        if (i === 0 || line.trim() === '') return;
        const row = cells(line, separator);
        const get = (name: string) => (at(name) < 0 ? '' : row[at(name)] ?? '');

        const github = get('github') ? normalizeStudent(get('github')) : null;
        const email = get('email').toLowerCase() || null;
        const role = get('role').toLowerCase();
        if (!github && get('github')) problems.push(`Line ${i + 1}: "${get('github')}" is not a valid GitHub username.`);
        else if (email && !/^[^\s@]+@[^\s@]+$/.test(email)) problems.push(`Line ${i + 1}: "${email}" is not an email address.`);
        else if (!github && !email) problems.push(`Line ${i + 1}: needs an email or a GitHub username.`);
        else if (entries.some((e) => (github && e.github === github) || (email && e.email === email))) problems.push(`Line ${i + 1}: ${github ?? email} is listed twice.`);
        else if (role && !ROLES.includes(role as Role)) problems.push(`Line ${i + 1}: unknown role "${role}". Use ${ROLES.join(', ')}.`);
        else entries.push({ email, github, name: get('name'), section: get('section'), role: role ? (role as Role) : null });
    });

    if (problems.length > 0) throw new Error(problems.join('\n'));
    if (entries.length === 0) throw new Error('The file lists nobody.');
    return entries;
}

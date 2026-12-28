/**
 * All portal queries. Every function that touches a record takes the course (or an
 * assignment and person already looked up within it), so a page cannot reach
 * another course by accident.
 */
import type pg from 'pg';
import { getPool, hashToken, tutorAccess, type TutorAccess } from '../db.js';
import type { Account } from './identity.js';
import { sameWork, type ParsedExercise } from './homework.js';
import { randomToken, sha256 } from './security.js';
import { isPast } from './time.js';

export type Role = 'student' | 'instructor' | 'owner';

export interface Person {
    id: number;
    course: string;
    /** Empty until the roster has their username. Never empty for someone signed in. */
    github: string;
    name: string;
    role: Role;
    section: string;
}

/** A person's place in one course, with what the course list needs. Roles belong to the course. */
export interface Membership extends Person {
    title: string;
    archived: boolean;
    opened_at: Date | null;
}

export interface Assignment {
    id: number;
    course: string;
    slug: string;
    title: string;
    opens_at: Date;
    due_at: Date;
    closes_at: Date;
}

export interface Extension {
    person_id: number;
    assignment_id: number;
    due_at: Date | null;
    excused: boolean;
}

export type Status = 'open' | 'follow_up' | 'submitted' | 'accepted';

export interface ExerciseState {
    person_id: number;
    assignment_id: number;
    task_id: string;
    status: Status;
    answered_at: Date | null;
    accepted_by: string | null;
    work: string | null;
    /** The upload that counts. */
    turn_id: number | null;
    attempts: number;
    /** Why an exercise is open again, or that staff have to decide. */
    result: 'hint' | 'staff' | null;
    /** Waiting for Claude. A reason means that it takes longer than usual. */
    checking: boolean;
    delay: 'claude' | 'limit' | 'solution' | null;
}

export interface Submission {
    id: number;
    assignment_id: number;
    person_id: number;
    filename: string;
    bytes: number;
    sha256: string;
    storage_key: string;
    received_at: Date;
}

const PERSON = `p.id::int, p.course, coalesce(p.github, '') as github, p.name, p.role, p.section`;
const ASSIGNMENT = 'a.id::int, a.course, a.slug, a.title, a.opens_at, a.due_at, a.closes_at';
const SUBMISSION = `s.id::int, s.assignment_id::int, s.person_id::int, s.filename, s.bytes::int,
                    s.sha256, s.storage_key, s.received_at`;

async function many<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await getPool().query<T>(sql, params)).rows;
}

export async function transaction<T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
    const db = await getPool().connect();
    try {
        await db.query('begin');
        const result = await work(db);
        await db.query('commit');
        return result;
    } catch (err) {
        await db.query('rollback').catch(() => {});
        throw err;
    } finally {
        db.release();
    }
}

// --- SIGN-IN AND SESSIONS ----------------------------------------------------

const SESSION_DAYS = 14;

/**
 * Ties a GitHub account to its roster entries and returns them. A username is
 * trusted only until its first sign-in. From then on the account number decides,
 * so whoever later takes over a freed username does not inherit the records.
 */
export async function claimRosterEntries(login: string, githubId: number): Promise<Membership[]> {
    await getPool().query(
        `update people p set github_id = $2
         where p.github = $1 and p.github_id is null and p.active
           and not exists (select 1 from people o where o.course = p.course and o.github_id = $2)`,
        [login, githubId]
    );
    return peopleForAccount(githubId);
}

/** The active roster entries of an account, one per course that is still running. */
export async function peopleForAccount(githubId: number): Promise<Membership[]> {
    return many<Membership>(
        `select ${PERSON}, coalesce(c.title, c.course) as title, c.archived_at is not null as archived, p.opened_at
         from people p join courses c on c.course = p.course and c.active
         where p.github_id = $1 and p.active order by title, p.course`,
        [githubId]
    );
}

// --- COURSES -------------------------------------------------------------------

/** The course to show after signing in: the one opened last, archived ones only if there is no other. */
export function landingCourse(list: Membership[]): Membership | undefined {
    const time = (m: Membership): number => m.opened_at?.getTime() ?? 0;
    return [...list].sort((a, b) => Number(a.archived) - Number(b.archived) || time(b) - time(a))[0];
}

export async function markOpened(personId: number, now: Date): Promise<void> {
    await getPool().query('update people set opened_at = $2 where id = $1', [personId, now]);
}

/** Whether a course has students or homework here. One that only runs the tutor has neither. */
export async function hasClass(course: string): Promise<boolean> {
    const [row] = await many<{ yes: boolean }>(
        `select exists (select 1 from people where course = $1 and role = 'student' and active)
             or exists (select 1 from assignments where course = $1) as yes`,
        [course]
    );
    return row.yes;
}

/**
 * Adds a course, with the actor as its owner. False if the short name is taken: an existing
 * course is never touched, or this would be a way into one that is not yours.
 */
export async function createCourse(actor: Membership, githubId: number, course: string, title: string): Promise<boolean> {
    return transaction(async (db) => {
        // Every course needs a class token. Students here get personal ones, so nobody is
        // shown this one, and it is refused until an owner allows class tokens.
        const { rowCount } = await db.query(
            'insert into courses (course, token_hash, title, personal_only) values ($1, $2, $3, true) on conflict do nothing',
            [course, hashToken(randomToken()), title]
        );
        if (!rowCount) return false;
        const { rows: [me] } = await db.query<Person>(
            `insert into people as p (course, email, github, github_id, name, role)
             select $1, o.email, o.github, $3, o.name, 'owner' from people o where o.id = $2
             returning ${PERSON}`,
            [course, actor.id, githubId]
        );
        await audit(db, { course, actor: me, action: 'create_course', detail: { title } });
        return true;
    });
}

export async function renameCourse(owner: Membership, title: string): Promise<void> {
    await transaction(async (db) => {
        await db.query('update courses set title = $2 where course = $1', [owner.course, title]);
        await audit(db, { course: owner.course, actor: owner, action: 'rename_course', detail: { from: owner.title, to: title } });
    });
}

export async function setArchived(owner: Membership, archived: boolean): Promise<void> {
    await transaction(async (db) => {
        await db.query('update courses set archived_at = case when $2 then now() end where course = $1', [owner.course, archived]);
        await audit(db, { course: owner.course, actor: owner, action: archived ? 'archive_course' : 'restore_course' });
    });
}

export async function createSession(account: Account, now: Date): Promise<string> {
    const id = randomToken();
    await getPool().query('delete from sessions where expires_at < $1', [now]);
    await getPool().query(
        `insert into sessions (id_hash, github, github_id, created_at, expires_at)
         values ($1, $2, $3, $4, $4::timestamptz + interval '${SESSION_DAYS} days')`,
        [sha256(id), account.login, account.id, now]
    );
    return id;
}

export async function sessionAccount(id: string, now: Date): Promise<Account | null> {
    const [row] = await many<{ github: string; github_id: string }>(
        'select github, github_id from sessions where id_hash = $1 and expires_at > $2',
        [sha256(id), now]
    );
    return row ? { login: row.github, id: Number(row.github_id) } : null;
}

export async function deleteSession(id: string): Promise<void> {
    await getPool().query('delete from sessions where id_hash = $1', [sha256(id)]);
}

// --- PERSONAL TOKENS -----------------------------------------------------------

/** Creates a token, replacing the person's previous one. The only time it is readable. */
export async function issueToken(personId: number): Promise<string> {
    const token = `pt-${randomToken(24)}`;
    await getPool().query(
        `insert into personal_tokens (person_id, token_hash) values ($1, $2)
         on conflict (person_id) do update
           set token_hash = excluded.token_hash, created_at = now(), last_used_at = null`,
        [personId, hashToken(token)]
    );
    return token;
}

export async function tokenInfo(personId: number): Promise<{ created_at: Date; last_used_at: Date | null } | null> {
    const [row] = await many<{ created_at: Date; last_used_at: Date | null }>(
        'select created_at, last_used_at from personal_tokens where person_id = $1',
        [personId]
    );
    return row ?? null;
}

export async function personForToken(token: string): Promise<Person | null> {
    const [person] = await many<Person>(
        `select ${PERSON} from personal_tokens t
         join people p on p.id = t.person_id and p.active
         join courses c on c.course = p.course and c.active
         where t.token_hash = $1`,
        [hashToken(token)]
    );
    if (!person) return null;
    await getPool().query('update personal_tokens set last_used_at = now() where person_id = $1', [person.id]);
    return person;
}

export async function revokeToken(actor: Person, person: Person): Promise<void> {
    await getPool().query('delete from personal_tokens where person_id = $1', [person.id]);
    await audit(getPool(), { course: person.course, actor, action: 'revoke_token', person });
}

// --- TUTOR ACCESS --------------------------------------------------------------

export async function saveTutorAccess(actor: Person, to: TutorAccess): Promise<void> {
    const from = await tutorAccess(actor.course);
    await transaction(async (db) => {
        await db.query('update courses set personal_only = $2, daily_exercises = $3 where course = $1',
            [actor.course, to.personalOnly, to.dailyExercises]);
        await audit(db, { course: actor.course, actor, action: 'tutor_access', detail: { from, to } });
    });
}

/** Who reached the daily limit of lab exercises, and when, latest first. */
export async function limitHits(course: string): Promise<{ student: string; limit: number; at: Date }[]> {
    return many(
        `select detail ->> 'student' as student, (detail ->> 'limit')::int as "limit", at
         from audit_log where course = $1 and action = 'tutor_limit' order by at desc limit 50`, [course]);
}

// --- ROSTER ----------------------------------------------------------------------

export interface RosterRow extends Person {
    email: string | null;
    active: boolean;
    signed_in: boolean;
    has_token: boolean;
    last_used_at: Date | null;
}

export async function roster(course: string): Promise<RosterRow[]> {
    return many<RosterRow>(
        `select ${PERSON}, coalesce(p.notify_email, p.email) as email, p.active, p.github_id is not null as signed_in,
                t.person_id is not null as has_token, t.last_used_at
         from people p left join personal_tokens t on t.person_id = p.id
         where p.course = $1 order by p.active desc, p.role, p.section, p.name, p.github`,
        [course]
    );
}

/** What an owner can enter about someone. An empty text means there is none. */
export interface PersonDetails {
    name: string;
    email: string | null;
    github: string | null;
    role: Role;
    section: string;
    active: boolean;
}

/** A change to the class list that cannot be made. The message is for the owner. */
export class PersonProblem extends Error {}

export async function personDetails(course: string, id: number): Promise<PersonDetails | null> {
    return (await many<PersonDetails>(
        `select name, coalesce(notify_email, email) as email, github, role, section, active
         from people where course = $1 and id = $2`, [course, id]))[0] ?? null;
}

/**
 * Adds someone (id null) or changes their entry. Owners cannot change their own role, access,
 * or username, so a course always keeps an owner who can sign in.
 */
export async function savePerson(actor: Person, id: number | null, to: PersonDetails): Promise<void> {
    if (!to.email && !to.github) throw new PersonProblem('Enter an email address or a GitHub username.');
    await transaction(async (db) => {
        // Everyone at once: two owners could otherwise remove each other at the same moment.
        const { rows } = await db.query<PersonDetails & { id: number }>(
            `select id::int, name, email, github, role, section, active from people
             where course = $1 order by people.id for update`, [actor.course]);
        const me = rows.find((r) => r.id === actor.id);
        if (me?.role !== 'owner' || !me.active) throw new PersonProblem('You are no longer an owner of this course.');
        const from = rows.find((r) => r.id === id);
        if (id !== null && !from) throw new PersonProblem('This person is not in the course.');
        if (id === actor.id && (to.role !== me.role || to.active !== me.active || to.github !== me.github)) {
            throw new PersonProblem('You cannot change your own role, access, or GitHub username. Ask another owner.');
        }
        for (const key of ['email', 'github'] as const) {
            const other = to[key] && rows.find((r) => r.id !== id && r[key] === to[key]);
            if (other) throw new PersonProblem(`${to[key]} already belongs to ${other.name || other.github || other.email}.`);
        }
        let person = id;
        if (person === null) {
            const { rows: [added] } = await db.query<{ id: number }>(
                `insert into people (course, name, email, github, role, section, active) values ($1, $2, $3, $4, $5, $6, $7) returning id::int`,
                [actor.course, to.name, to.email, to.github, to.role, to.section, to.active]);
            person = added.id;
        } else {
            // Another username is another account: the old one is let go, with its token, and
            // the new one is tied in at its first sign-in.
            await db.query(
                `update people set name = $2, email = $3, notify_email = null, github = $4, role = $5, section = $6, active = $7,
                        github_id = case when github = $4 then github_id end
                 where id = $1`,
                [person, to.name, to.email, to.github, to.role, to.section, to.active]);
            if (from!.github !== to.github) await db.query('delete from personal_tokens where person_id = $1', [person]);
        }
        // Which fields changed, without names and addresses.
        const changed = from && (Object.keys(to) as (keyof PersonDetails)[]).filter((k) => from[k] !== to[k]);
        await audit(db, {
            course: actor.course, actor, action: from ? 'edit_person' : 'add_person', person: { id: person } as Person,
            detail: { ...(changed && { changed }), role: to.role, active: to.active },
        });
    });
}

export async function students(course: string): Promise<Person[]> {
    return many<Person>(
        `select ${PERSON} from people p where p.course = $1 and p.role = 'student' and p.active
         order by p.section, p.name, p.github`,
        [course]
    );
}

export async function findPerson(course: string, id: number): Promise<Person | null> {
    return (await many<Person>(`select ${PERSON} from people p where p.course = $1 and p.id = $2`, [course, id]))[0] ?? null;
}

// --- ASSIGNMENTS -----------------------------------------------------------------

export async function assignments(course: string): Promise<Assignment[]> {
    return many<Assignment>(
        `select ${ASSIGNMENT} from assignments a where a.course = $1 and a.type = 'homework' order by a.due_at, a.slug`,
        [course]
    );
}

export async function findAssignment(course: string, slug: string): Promise<Assignment | null> {
    return (await many<Assignment>(
        `select ${ASSIGNMENT} from assignments a where a.course = $1 and a.slug = $2 and a.type = 'homework'`,
        [course, slug]
    ))[0] ?? null;
}

export interface Exercise {
    assignment_id: number;
    task_id: string;
    title: string;
    starter: string;
    old_starters: string[];
    removed: boolean;
}

/** The exercises that count. Removed ones only on request. */
export async function exercises(assignmentIds: number[], withRemoved = false): Promise<Exercise[]> {
    return many<Exercise>(
        `select assignment_id::int, task_id, title, starter, old_starters, removed_at is not null as removed
         from assignment_exercises where assignment_id = any($1) and ($2 or removed_at is null)
         order by assignment_id, position, task_id`,
        [assignmentIds, withRemoved]
    );
}

/** Something staff can fix. The message is shown to them. */
export class ExerciseProblem extends Error {}

/** The next exercise ID never used in this homework, not even by a removed exercise. */
export async function nextTaskId(a: Assignment): Promise<string> {
    const rows = await many<{ task_id: string }>(
        `select task_id from assignment_exercises where assignment_id = $1
         union select task_id from turns where assignment_id = $1
         union select task_id from tasks where course = $2 and notebook = $3`,
        [a.id, a.course, a.slug]
    );
    const numbers = rows.map((r) => Number(r.task_id.match(/-(\d+)$/)?.[1] ?? 0));
    return `${a.slug}-${Math.max(0, ...numbers) + 1}`;
}

export async function addExercise(actor: Person, a: Assignment, e: ParsedExercise): Promise<void> {
    await transaction(async (db) => {
        await db.query('select 1 from assignments where id = $1 for update', [a.id]);
        const { rowCount } = await db.query(
            `insert into assignment_exercises (assignment_id, task_id, position, title, starter, edited_at)
             select $1, $2, coalesce(max(position), 0) + 1, $3, $4, now() from assignment_exercises where assignment_id = $1
             on conflict do nothing`,
            [a.id, e.taskId, e.title, e.text]
        );
        if (!rowCount) throw new ExerciseProblem(`The ID ${e.taskId} is already taken.`);
        await db.query(`update tasks set kind = 'homework' where course = $1 and task_id = $2`, [a.course, e.taskId]);
        await audit(db, { course: a.course, actor, action: 'add_exercise', assignment: a, detail: { taskId: e.taskId } });
    });
}

export async function editExercise(actor: Person, a: Assignment, e: ParsedExercise): Promise<void> {
    await transaction(async (db) => {
        await db.query(
            `update assignment_exercises
             set old_starters = case when starter = $4 then old_starters else array_append(old_starters, starter) end,
                 title = $3, starter = $4, edited_at = now()
             where assignment_id = $1 and task_id = $2`,
            [a.id, e.taskId, e.title, e.text]
        );
        await audit(db, { course: a.course, actor, action: 'edit_exercise', assignment: a, detail: { taskId: e.taskId } });
    });
}

/** Takes an exercise out of the homework, or puts it back. Answers are kept either way. */
export async function setRemoved(actor: Person, a: Assignment, taskId: string, removed: boolean): Promise<void> {
    await transaction(async (db) => {
        await db.query('select 1 from assignments where id = $1 for update', [a.id]);
        const { rows } = await db.query<{ n: number }>(
            `select count(*)::int as n from assignment_exercises
             where assignment_id = $1 and task_id <> $2 and removed_at is null`, [a.id, taskId]
        );
        if (removed && rows[0].n === 0) throw new ExerciseProblem('A homework needs at least one exercise. Add another one first.');
        await db.query(
            `update assignment_exercises set removed_at = case when $3 then now() end where assignment_id = $1 and task_id = $2`,
            [a.id, taskId, removed]
        );
        await audit(db, { course: a.course, actor, action: removed ? 'delete_exercise' : 'restore_exercise', assignment: a, detail: { taskId } });
    });
}

export async function homeworkTaskIds(course: string): Promise<string[]> {
    const rows = await many<{ task_id: string }>(
        `select e.task_id from assignment_exercises e join assignments a on a.id = e.assignment_id where a.course = $1`,
        [course]
    );
    return rows.map((r) => r.task_id);
}

/**
 * Creates a homework, or updates one that exists. Exercises that staff added, edited
 * or deleted in the portal stay that way; their IDs are returned. With `overwrite`,
 * the file's wording replaces edits made in the portal.
 */
export async function saveHomework(h: {
    course: string;
    slug: string;
    title: string;
    opensAt: Date;
    dueAt: Date;
    closesAt: Date;
    exercises: ParsedExercise[];
    overwrite?: boolean;
}): Promise<string[]> {
    return transaction(async (db) => {
        const { rows } = await db.query<{ id: string }>(
            `insert into assignments (course, slug, type, title, opens_at, due_at, closes_at)
             values ($1, $2, 'homework', $3, $4, $5, $6)
             on conflict (course, slug) do update
               set title = excluded.title, opens_at = excluded.opens_at,
                   due_at = excluded.due_at, closes_at = excluded.closes_at
             returning id`,
            [h.course, h.slug, h.title, h.opensAt, h.dueAt, h.closesAt]
        );
        const id = rows[0].id;
        const ids = h.exercises.map((e) => e.taskId);

        // Dropping an exercise somebody has answered would silently hide their work.
        const { rows: answered } = await db.query<{ task_id: string }>(
            `select distinct s.task_id from exercise_status s join assignment_exercises e using (assignment_id, task_id)
             where assignment_id = $1 and not (task_id = any($2)) and e.edited_at is null and e.removed_at is null`,
            [id, ids]
        );
        if (answered.length > 0) {
            throw new Error(`Students have already answered ${answered.map((r) => r.task_id).join(', ')}, which this file no longer contains. Nothing was changed.`);
        }

        await db.query(
            `delete from assignment_exercises
             where assignment_id = $1 and not (task_id = any($2)) and edited_at is null and removed_at is null`, [id, ids]
        );
        for (const [i, e] of h.exercises.entries()) {
            await db.query(
                `insert into assignment_exercises as x (assignment_id, task_id, position, title, starter) values ($1, $2, $3, $4, $5)
                 on conflict (assignment_id, task_id) do update
                   set position = excluded.position, title = excluded.title, starter = excluded.starter, edited_at = null,
                       old_starters = case when x.starter = excluded.starter then x.old_starters
                                           else array_append(x.old_starters, x.starter) end
                   where x.edited_at is null or $6`,
                [id, e.taskId, i + 1, e.title, e.text, h.overwrite ?? false]
            );
        }
        const { rows: kept } = await db.query<{ task_id: string }>(
            `select task_id from assignment_exercises
             where assignment_id = $1 and (edited_at is not null or removed_at is not null) order by position`, [id]
        );
        // In case the solutions were loaded first.
        await db.query(`update tasks set kind = 'homework' where course = $1 and task_id = any($2)`, [h.course, ids]);
        return kept.map((r) => r.task_id);
    });
}

// --- WHERE STUDENTS STAND ----------------------------------------------------------

export async function extensions(assignmentIds: number[], personId?: number): Promise<Extension[]> {
    return many<Extension>(
        `select person_id::int, assignment_id::int, due_at, excused from extensions
         where assignment_id = any($1) and ($2::bigint is null or person_id = $2)`,
        [assignmentIds, personId ?? null]
    );
}

export async function exerciseStates(assignmentIds: number[], personId?: number): Promise<ExerciseState[]> {
    return many<ExerciseState>(
        `select e.person_id::int, e.assignment_id::int, e.task_id, e.status, e.answered_at,
                coalesce(nullif(b.name, ''), b.github) as accepted_by, t.work,
                e.turn_id::int, e.attempts, e.result, q.id is not null as checking, q.check_delay as delay
         from exercise_status e
         left join people b on b.id = e.accepted_by
         left join turns t on t.id = e.turn_id
         left join lateral (
             select id, check_delay from turns w
             where w.person_id = e.person_id and w.assignment_id = e.assignment_id and w.task_id = e.task_id and w.check_after is not null
             order by id desc limit 1) q on true
         where e.assignment_id = any($1) and ($2::bigint is null or e.person_id = $2)`,
        [assignmentIds, personId ?? null]
    );
}

/** When work starts to count as late for one student. An extension never shortens the deadline. */
export function dueFor(a: Assignment, ext: Extension | undefined): Date {
    return ext?.due_at && ext.due_at > a.due_at ? ext.due_at : a.due_at;
}

export interface Summary {
    total: number;
    /** Exercises with an answer or accepted by staff. */
    done: number;
    accepted: number;
    /** Exercises whose question the student has not answered yet. */
    questions: number;
    /** Exercises that did not solve the task yet and can be tried again. */
    again: number;
    /** Exercises that staff have to decide on. */
    forStaff: number;
    late: boolean;
    excused: boolean;
    extendedTo: Date | null;
}

/**
 * "Late" is worked out here rather than stored, so granting an extension after the
 * fact clears the mark by itself.
 */
export function summarize(a: Assignment, all: Exercise[], states: ExerciseState[], ext: Extension | undefined): Summary {
    const due = dueFor(a, ext);
    const relevant = states.filter((s) => all.some((e) => e.task_id === s.task_id));
    return {
        total: all.length,
        done: relevant.filter((s) => s.status !== 'open').length,
        accepted: relevant.filter((s) => s.status === 'accepted').length,
        questions: relevant.filter((s) => s.status === 'follow_up' && !s.checking).length,
        again: relevant.filter((s) => s.status === 'open' && s.result === 'hint').length,
        forStaff: relevant.filter((s) => s.result === 'staff').length,
        late: relevant.some((s) => s.status !== 'open' && s.answered_at !== null && isPast(s.answered_at, due)),
        excused: ext?.excused ?? false,
        extendedTo: due > a.due_at ? due : null,
    };
}

/** Every student by every homework: the staff table and its JSON twin. */
export async function classTable(course: string): Promise<{
    homework: Assignment[];
    rows: { person: Person; cells: Summary[] }[];
}> {
    const [homework, people] = await Promise.all([assignments(course), students(course)]);
    const ids = homework.map((a) => a.id);
    const [allExercises, states, exts] = await Promise.all([exercises(ids), exerciseStates(ids), extensions(ids)]);

    const rows = people.map((person) => ({
        person,
        cells: homework.map((a) =>
            summarize(
                a,
                allExercises.filter((e) => e.assignment_id === a.id),
                states.filter((s) => s.assignment_id === a.id && s.person_id === person.id),
                exts.find((x) => x.assignment_id === a.id && x.person_id === person.id)
            )
        ),
    }));
    return { homework, rows };
}

// --- SUBMISSIONS -----------------------------------------------------------------

/** Submissions of one assignment, newest first. For one person, or everyone. */
export async function submissions(assignmentId: number, personId?: number): Promise<(Submission & Person & { person_id: number })[]> {
    return many(
        `select coalesce(p.github, '') as github, p.name, p.role, p.section, p.course, ${SUBMISSION}
         from submissions s join people p on p.id = s.person_id
         where s.assignment_id = $1 and ($2::bigint is null or s.person_id = $2)
         order by s.received_at desc, s.id desc`,
        [assignmentId, personId ?? null]
    );
}

/** One submission within a course. The caller decides whether the viewer may see it. */
export async function findSubmission(course: string, id: number): Promise<{ submission: Submission; assignment: Assignment; person: Person } | null> {
    const [submission] = await many<Submission>(
        `select ${SUBMISSION} from submissions s join assignments a on a.id = s.assignment_id
         where s.id = $1 and a.course = $2`,
        [id, course]
    );
    if (!submission) return null;
    const [assignment] = await many<Assignment>(`select ${ASSIGNMENT} from assignments a where a.id = $1`, [submission.assignment_id]);
    const person = await findPerson(course, submission.person_id);
    return person ? { submission, assignment, person } : null;
}

/**
 * Records an uploaded file and marks its answered exercises as submitted.
 *
 * An answer that did not change keeps its original time, so re-uploading the file
 * on Friday to fix one exercise does not make the other three late. Accepted
 * exercises stay accepted, and an exercise missing from the new file keeps the
 * answer handed in before. With `check`, new answers wait for Claude.
 */
export async function recordUpload(u: {
    assignment: Assignment;
    person: Person;
    filename: string;
    data: Buffer;
    storageKey: string;
    receivedAt: Date;
    answered: ParsedExercise[];
    check: boolean;
}): Promise<number> {
    return transaction(async (db) => {
        // One upload per person at a time, so a double click cannot interleave.
        await db.query('select 1 from people where id = $1 for update', [u.person.id]);

        const { rows } = await db.query<{ id: number }>(
            `insert into submissions (assignment_id, person_id, filename, bytes, sha256, storage_key, received_at)
             values ($1, $2, $3, $4, $5, $6, $7) returning id::int`,
            [u.assignment.id, u.person.id, u.filename, u.data.length, sha256(u.data), u.storageKey, u.receivedAt]
        );
        const submissionId = rows[0].id;

        const { rows: before } = await db.query<{ task_id: string; status: Status; result: string | null; work: string | null }>(
            `select e.task_id, e.status, e.result, t.work from exercise_status e left join turns t on t.id = e.turn_id
             where e.person_id = $1 and e.assignment_id = $2`,
            [u.person.id, u.assignment.id]
        );

        for (const exercise of u.answered) {
            const old = before.find((b) => b.task_id === exercise.taskId);
            if (old?.status === 'accepted') continue;
            // Reopened by staff, the same answer can be handed in again. After a hint it cannot.
            if (old && (old.status !== 'open' || old.result === 'hint') && sameWork(old.work ?? '', exercise.text)) continue;

            await stopChecks(db, u.person.id, u.assignment.id, [exercise.taskId]);
            const { rows: turn } = await db.query<{ id: string }>(
                `insert into turns (person_id, assignment_id, task_id, source, work, submission_id, created_at, check_after)
                 values ($1, $2, $3, 'upload', $4, $5, $6, $7) returning id`,
                [u.person.id, u.assignment.id, exercise.taskId, exercise.text, submissionId, u.receivedAt, u.check ? u.receivedAt : null]
            );
            await db.query(
                `insert into exercise_status (person_id, assignment_id, task_id, status, turn_id, answered_at, updated_at)
                 values ($1, $2, $3, 'submitted', $4, $5, $5)
                 on conflict (person_id, assignment_id, task_id) do update
                   set status = 'submitted', result = null, turn_id = excluded.turn_id,
                       answered_at = excluded.answered_at, updated_at = excluded.updated_at`,
                [u.person.id, u.assignment.id, exercise.taskId, turn[0].id, u.receivedAt]
            );
        }
        return submissionId;
    });
}

/** Answers that were replaced or decided on by staff need no check any more. */
async function stopChecks(db: pg.PoolClient, personId: number, assignmentId: number, taskIds: string[]): Promise<void> {
    await db.query(
        `update turns set check_after = null, check_delay = null
         where person_id = $1 and assignment_id = $2 and task_id = any($3) and check_after is not null`,
        [personId, assignmentId, taskIds]
    );
}

/** Stores a reply to the open question, to be checked. False if that question is no longer waiting for one. */
export async function saveReply(r: { person: Person; assignment: Assignment; taskId: string; turnId: number; text: string; at: Date }): Promise<boolean> {
    return transaction(async (db) => {
        await db.query('select 1 from people where id = $1 for update', [r.person.id]);
        const { rowCount } = await db.query(
            `insert into turns (person_id, assignment_id, task_id, source, message, created_at, check_after)
             select s.person_id, s.assignment_id, s.task_id, 'tutor', $5, $6, $6 from exercise_status s
             where s.person_id = $1 and s.assignment_id = $2 and s.task_id = $3 and s.turn_id = $4 and s.status = 'follow_up'
               and not exists (select 1 from turns t where t.person_id = $1 and t.assignment_id = $2 and t.task_id = $3 and t.check_after is not null)`,
            [r.person.id, r.assignment.id, r.taskId, r.turnId, r.text, r.at]
        );
        return !!rowCount;
    });
}

export interface Turn {
    id: number;
    task_id: string;
    source: 'upload' | 'tutor';
    work: string;
    message: string | null;
    judgment: string | null;
    reply: string | null;
    /** For staff only. */
    note: string | null;
    created_at: Date;
}

/** Everything one student handed in and was told for one homework, oldest first. */
export async function conversation(assignmentId: number, personId: number): Promise<Turn[]> {
    return many<Turn>(
        `select id::int, task_id, source, work, message, judgment, reply, note, created_at
         from turns where assignment_id = $1 and person_id = $2 order by id`,
        [assignmentId, personId]
    );
}

/** Which of a homework's exercises have a reference solution, without which Claude cannot check them. */
export async function withSolution(a: Assignment): Promise<Set<string>> {
    const rows = await many<{ task_id: string }>(
        `select t.task_id from tasks t join assignment_exercises e on e.task_id = t.task_id and e.assignment_id = $1
         where t.course = $2 and t.solution <> ''`, [a.id, a.course]);
    return new Set(rows.map((r) => r.task_id));
}

// --- STAFF ACTIONS -----------------------------------------------------------------

// --- LIMITS AND USAGE OF THE HOMEWORK CHECK ----------------------------------------

export interface Limits {
    /** Calls to Claude per student and per course, each per day in Abu Dhabi. 0 pauses the check. */
    perStudent: number;
    perCourse: number;
    /** Characters of one exercise as handed in, and of one reply. */
    answerLength: number;
    replyLength: number;
}

/** A homework with four exercises needs 8 calls, and 24 if a student uses every try. */
export const DEFAULT_LIMITS: Limits = { perStudent: 30, perCourse: 400, answerLength: 6000, replyLength: 1000 };

export async function limitsOf(course: string): Promise<Limits> {
    const [row] = await many<{ homework_limits: Partial<Limits> | null }>('select homework_limits from courses where course = $1', [course]);
    return { ...DEFAULT_LIMITS, ...row?.homework_limits };
}

/** Answers that waited for a limit are looked at again at once. */
export async function saveLimits(actor: Person, limits: Limits, now: Date): Promise<void> {
    const before = await limitsOf(actor.course);
    await transaction(async (db) => {
        await db.query('update courses set homework_limits = $2 where course = $1', [actor.course, JSON.stringify(limits)]);
        await db.query(
            `update turns t set check_after = $2 from assignments a
             where a.id = t.assignment_id and a.course = $1 and t.check_after is not null and t.check_delay = 'limit'`, [actor.course, now]);
        await audit(db, { course: actor.course, actor, action: 'limits', detail: { from: before, to: limits } });
    });
}

export interface CheckUsage {
    /** Null for feedback summaries. */
    person_id: number | null;
    today: number;
    total: number;
    dollars: number;
}

/** Calls to Claude per student, most first. */
export async function checkUsage(course: string, dayStart: Date): Promise<CheckUsage[]> {
    return many<CheckUsage>(
        `select person_id::int, count(*) filter (where at >= $2)::int as today, count(*)::int as total, sum(dollars)::float8 as dollars
         from claude_calls where course = $1 group by person_id order by total desc, person_id`,
        [course, dayStart]
    );
}

async function audit(
    db: pg.Pool | pg.PoolClient,
    e: { course: string; actor: Person | null; action: string; person?: Person; assignment?: Assignment; detail?: unknown }
): Promise<void> {
    await db.query(
        `insert into audit_log (course, actor_id, action, person_id, assignment_id, detail) values ($1, $2, $3, $4, $5, $6)`,
        [e.course, e.actor?.id ?? null, e.action, e.person?.id ?? null, e.assignment?.id ?? null, JSON.stringify(e.detail ?? {})]
    );
}

/** Sets a new deadline (null removes it) and whether the homework is excused. */
export async function setExtension(
    actor: Person, person: Person, assignment: Assignment, change: { dueAt?: Date | null; excused?: boolean }
): Promise<void> {
    if (change.dueAt && change.dueAt > assignment.closes_at) throw new Error('An extension cannot go past the closing time.');
    await transaction(async (db) => {
        await db.query(
            `insert into extensions (person_id, assignment_id) values ($1, $2) on conflict do nothing`,
            [person.id, assignment.id]
        );
        await db.query(
            `update extensions set due_at = case when $3 then $4 else due_at end,
                    excused = coalesce($5, excused), updated_by = $6, updated_at = now()
             where person_id = $1 and assignment_id = $2`,
            [person.id, assignment.id, change.dueAt !== undefined, change.dueAt ?? null, change.excused ?? null, actor.id]
        );
        await audit(db, { course: person.course, actor, action: 'extension', person, assignment, detail: change });
    });
}

/**
 * Staff accept or reopen exercises, also over Claude's decision. What it was before goes
 * into the log. Reopening means the student has to hand in again, with all tries back.
 */
export async function setStatus(
    actor: Person, person: Person, assignment: Assignment, taskIds: string[], status: 'accepted' | 'open'
): Promise<void> {
    const accepted = status === 'accepted';
    await transaction(async (db) => {
        await db.query('select 1 from people where id = $1 for update', [person.id]);
        const { rows: before } = await db.query<{ task_id: string; status: string; result: string | null; accepted_by: string | null }>(
            'select task_id, status, result, accepted_by from exercise_status where person_id = $1 and assignment_id = $2', [person.id, assignment.id]
        );
        const changes = taskIds
            .map((taskId) => {
                const was = before.find((b) => b.task_id === taskId);
                return { taskId, from: was?.status ?? 'open', result: was?.result ?? null, byTutor: was?.status === 'accepted' && was.accepted_by === null };
            })
            // After a hint an exercise is open already, but reopening still gives new tries.
            .filter((c) => c.from !== status || c.result !== null);
        if (changes.length === 0) return;
        await stopChecks(db, person.id, assignment.id, changes.map((c) => c.taskId));
        for (const { taskId } of changes) {
            await db.query(
                `insert into exercise_status (person_id, assignment_id, task_id, status, accepted_by, accepted_at)
                 values ($1, $2, $3, $4, $5, $6)
                 on conflict (person_id, assignment_id, task_id) do update
                   set status = excluded.status, accepted_by = excluded.accepted_by,
                       accepted_at = excluded.accepted_at, updated_at = now(), result = null,
                       attempts = case when excluded.status = 'open' then 0 else exercise_status.attempts end`,
                [person.id, assignment.id, taskId, status, accepted ? actor.id : null, accepted ? new Date() : null]
            );
        }
        await audit(db, { course: person.course, actor, action: accepted ? 'accept' : 'reopen', person, assignment,
            detail: { changes: changes.map(({ result, ...c }) => (result ? { ...c, result } : c)) } });
    });
}

export interface StatusChange {
    at: Date;
    action: 'accept' | 'reopen';
    by: string;
    changes: { taskId: string; from: string; byTutor: boolean }[];
}

/** Which staff member accepted or reopened what for one student, newest first. */
export async function statusChanges(assignmentId: number, personId: number): Promise<StatusChange[]> {
    return many<StatusChange>(
        `select l.at, l.action, coalesce(nullif(p.name, ''), p.github) as by, l.detail->'changes' as changes
         from audit_log l join people p on p.id = l.actor_id
         where l.assignment_id = $1 and l.person_id = $2 and l.action in ('accept', 'reopen') order by l.id desc`,
        [assignmentId, personId]
    );
}

export interface RosterEntry {
    /** At least one of the two is given. */
    email: string | null;
    github: string | null;
    name: string;
    section: string;
    /** Null when the file does not say: new people become students, others keep their role. */
    role: Role | null;
}

/**
 * Adds and updates people. An entry is matched by email, or else by GitHub username,
 * so usernames can be filled in later without creating anyone twice. Empty fields
 * keep what is stored. Never deletes: with `deactivateMissing`, people no longer
 * listed lose access and their work stays.
 */
export async function saveRoster(course: string, entries: RosterEntry[], deactivateMissing: boolean): Promise<{
    added: number; updated: number; missing: string[];
}> {
    return transaction(async (db) => {
        const { rows: existing } = await db.query<{ id: string; email: string | null; github: string | null; name: string; role: Role; active: boolean }>(
            'select id, email, github, name, role, active from people where course = $1 for update', [course]
        );
        const seen = new Set<string>();
        let added = 0;

        for (const e of entries) {
            const byEmail = e.email ? existing.find((p) => p.email === e.email) : undefined;
            const byGithub = e.github ? existing.find((p) => p.github === e.github) : undefined;
            if (byEmail && byGithub && byEmail !== byGithub) {
                throw new Error(`${e.github} already belongs to ${byGithub.name || byGithub.email || 'someone else'}, not to ${e.email}. Nothing was changed.`);
            }
            // The same username under a different email is a different person.
            if (!byEmail && byGithub?.email && e.email) {
                throw new Error(`${e.github} is already listed with the email ${byGithub.email}, not ${e.email}. Nothing was changed.`);
            }
            const known = byEmail ?? byGithub;
            if (!known) {
                await db.query(
                    `insert into people (course, email, github, name, section, role) values ($1, $2, $3, $4, $5, $6)`,
                    [course, e.email, e.github, e.name, e.section, e.role ?? 'student']
                );
                added++;
                continue;
            }
            seen.add(known.id);
            // A corrected username belongs to another account, so the old account is
            // let go and the new one is tied in at its first sign-in.
            await db.query(
                `update people set email = coalesce($2, email), notify_email = case when $2::text is null then notify_email end,
                        github = coalesce($3, github),
                        github_id = case when $3::text is null or $3 = github then github_id end,
                        name = coalesce(nullif($4, ''), name), section = coalesce(nullif($5, ''), section),
                        role = coalesce($6, role), active = true
                 where id = $1`,
                [known.id, e.email, e.github, e.name, e.section, e.role]
            );
        }

        const gone = existing.filter((p) => p.active && p.role !== 'owner' && !seen.has(p.id));
        if (deactivateMissing) {
            await db.query('update people set active = false where id = any($1)', [gone.map((p) => p.id)]);
        }
        await audit(db, { course, actor: null, action: 'import_roster', detail: { added, listed: entries.length, deactivated: deactivateMissing ? gone.length : 0 } });
        return { added, updated: entries.length - added, missing: gone.map((p) => p.github ?? p.email ?? '') };
    });
}

// --- FEEDBACK ------------------------------------------------------------------------

export interface FeedbackBox {
    recipient: { id: number; name: string };
    /** Anonymous comments that the next summary will cover. Only their number ever leaves this module for staff. */
    waiting: number;
    summaries: { made_on: string; comments: number; body: string }[];
    /** Comments whose authors gave their name, as written. */
    signed: { given_on: string; name: string; body: string }[];
}

/** `author` is null for anonymous feedback, and then nothing about them is stored. */
export async function saveFeedback(recipient: Person, author: Person | null, body: string, day: string): Promise<void> {
    await getPool().query(
        'insert into feedback (course, recipient_id, person_id, body, given_on) values ($1, $2, $3, $4, $5)',
        [recipient.course, recipient.id, author?.id ?? null, body, day]
    );
}

/**
 * The feedback `reader` may see, one box per recipient: owners all of them, an
 * instructor only their own. A null reader is the admin key, which is the owner's.
 */
export async function feedbackBoxes(course: string, reader: Person | null): Promise<FeedbackBox[]> {
    const all = await feedbackRecipients(course);
    const visible = reader === null || reader.role === 'owner' ? all : all.filter((p) => p.id === reader.id);
    const ids = visible.map((p) => p.id);
    const [waiting, summaries, signed] = await Promise.all([
        many<{ to: number; n: number }>(
            `select recipient_id::int as to, count(*)::int as n from feedback
             where recipient_id = any($1) and person_id is null group by 1`, [ids]),
        many<{ to: number; made_on: string; comments: number; body: string }>(
            `select recipient_id::int as to, to_char(made_on, 'YYYY-MM-DD') as made_on, comments, body
             from feedback_summaries where recipient_id = any($1) order by feedback_summaries.made_on desc, id desc`, [ids]),
        many<{ to: number; given_on: string; name: string; body: string }>(
            `select f.recipient_id::int as to, to_char(f.given_on, 'YYYY-MM-DD') as given_on, f.body,
                    coalesce(nullif(p.name, ''), p.github) as name
             from feedback f join people p on p.id = f.person_id
             where f.recipient_id = any($1) order by f.given_on desc, f.id desc`, [ids]),
    ]);
    const mine = <T extends { to: number }>(rows: T[], id: number) => rows.filter((r) => r.to === id).map(({ to: _, ...rest }) => rest);
    return visible.map((p) => ({
        recipient: { id: p.id, name: p.name || p.github || 'Unnamed' },
        waiting: waiting.find((w) => w.to === p.id)?.n ?? 0,
        summaries: mine(summaries, p.id),
        signed: mine(signed, p.id),
    }));
}

/** The anonymous comments waiting for a summary. For the summary job only: no page or API may return them. */
export async function commentsToSummarize(recipientId: number): Promise<{ id: number; body: string }[]> {
    return many(
        'select id::int as id, body from feedback where recipient_id = $1 and person_id is null order by body', [recipientId]
    );
}

/**
 * Saves a Monday's summary and deletes exactly the comments it covers, so one that arrived
 * meanwhile waits for the next. All or nothing: if anything fails, the comments are still there.
 */
export async function saveSummary(recipient: Person, commentIds: number[], body: string, day: string): Promise<void> {
    await transaction(async (db) => {
        const { rowCount } = await db.query(
            'delete from feedback where recipient_id = $1 and person_id is null and id = any($2)', [recipient.id, commentIds]
        );
        if (!rowCount || rowCount !== commentIds.length) throw new Error('These comments were already summarized.');
        const { rows: [saved] } = await db.query<{ id: string }>(
            'insert into feedback_summaries (course, recipient_id, comments, body, made_on) values ($1, $2, $3, $4, $5) returning id',
            [recipient.course, recipient.id, rowCount, body, day]
        );
        // Fails if another server finished this Monday first.
        await db.query(
            'insert into feedback_weeks (course, recipient_id, monday, summary_id) values ($1, $2, $3, $4)',
            [recipient.course, recipient.id, day, saved.id]
        );
    });
}

/** Closes a Monday without a summary: there was nothing to summarize, or Claude could not do it. */
export async function skipWeek(recipient: Person, day: string, missed: number): Promise<void> {
    await getPool().query(
        'insert into feedback_weeks (course, recipient_id, monday, missed) values ($1, $2, $3, $4) on conflict do nothing',
        [recipient.course, recipient.id, day, missed]
    );
}

/** Courses that are not archived, with their titles. */
export async function runningCourses(): Promise<Map<string, string>> {
    const rows = await many<{ course: string; title: string }>(
        'select course, coalesce(title, course) as title from courses where archived_at is null order by course');
    return new Map(rows.map((c) => [c.course, c.title]));
}

/** Staff whose summary for this Monday is not finished. */
export async function openWeeks(course: string, day: string): Promise<Person[]> {
    const done = await many<{ id: number }>('select recipient_id::int as id from feedback_weeks where course = $1 and monday = $2', [course, day]);
    return (await feedbackRecipients(course)).filter((p) => !done.some((d) => d.id === p.id));
}

export interface NewComment {
    id: number;
    course: string;
    recipient_id: number;
    signed: boolean;
    body: string;
}

/** Comments nobody has checked for urgency. For the feedback job only, like commentsToSummarize. */
export async function uncheckedComments(): Promise<NewComment[]> {
    return many<NewComment>(
        `select id::int, course, recipient_id::int, person_id is not null as signed, body from feedback where not urgent_checked order by id`);
}

/** Names on the class list, to take them out of comments before Claude reads them. */
export async function namesIn(course: string): Promise<{ id: number; name: string; github: string | null; email: string | null; role: Role }[]> {
    return many('select id::int, name, github, email, role from people where course = $1', [course]);
}

export interface Email {
    subject: string;
    body: string;
}

/** Only people with an address get one. */
async function writeEmail(db: pg.PoolClient, to: Person, email: Email, at: Date, urgent = false): Promise<void> {
    await db.query(
        `insert into emails (course, recipient_id, subject, body, urgent, created_at, next_try)
         select course, id, $2, $3, $5, $4, $4 from people where id = $1 and coalesce(notify_email, email) is not null`,
        [to.id, email.subject, email.body, at, urgent]
    );
}

/** Notes that a comment was checked, and if it is urgent, stores the alert with its email to the owners. */
export async function finishCheck(comment: NewComment, alert: { about: string; email: Email | null } | null, at: Date, day: string): Promise<void> {
    await transaction(async (db) => {
        const { rowCount } = await db.query('update feedback set urgent_checked = true where id = $1 and not urgent_checked', [comment.id]);
        if (!rowCount || !alert) return;
        await db.query(
            'insert into feedback_alerts (course, recipient_id, signed, about, made_on) values ($1, $2, $3, $4, $5)',
            [comment.course, comment.recipient_id, comment.signed, alert.about, day]
        );
        const owners = (await staffOf(comment.course)).filter((p) => p.role === 'owner');
        if (alert.email) for (const p of owners) await writeEmail(db, p, alert.email, at, true);
    });
}

export interface WeekPart {
    recipient: Person;
    comments: number;
    summary: string | null;
    missed: number;
    /** Comments with a name since the Monday before. */
    signed: number;
}

/** Writes the Monday emails of a course, once. `compose` returns null for someone with nothing to read. */
export async function writeWeekEmails(
    course: string, day: string, at: Date, compose: (reader: Person, parts: WeekPart[]) => Email | null
): Promise<void> {
    const staff = await staffOf(course);
    await transaction(async (db) => {
        const { rows: open } = await db.query(
            'select 1 from feedback_weeks where course = $1 and monday = $2 and not emailed for update', [course, day]);
        if (open.length === 0) return;
        const { rows } = await db.query<{ to: number; missed: number; comments: number | null; body: string | null; signed: number }>(
            `select w.recipient_id::int as to, w.missed, s.comments, s.body,
                    (select count(*)::int from feedback f where f.recipient_id = w.recipient_id and f.person_id is not null
                       and f.given_on >= w.monday - 7 and f.given_on < w.monday) as signed
             from feedback_weeks w left join feedback_summaries s on s.id = w.summary_id
             where w.course = $1 and w.monday = $2`, [course, day]);
        const parts = (await feedbackRecipients(course)).flatMap((recipient) => rows.filter((r) => r.to === recipient.id)
            .map((r) => ({ recipient, comments: r.comments ?? 0, summary: r.body, missed: r.missed, signed: r.signed })))
            .filter((x) => staff.some((p) => p.id === x.recipient.id) || x.comments + x.missed + x.signed > 0);
        for (const reader of staff) {
            const email = compose(reader, readableBy(reader, parts));
            if (email) await writeEmail(db, reader, email, at);
        }
        await db.query('update feedback_weeks set emailed = true where course = $1 and monday = $2', [course, day]);
    });
}

/** Owners read everyone's feedback, instructors only their own. */
const readableBy = <T extends { recipient: { id: number } }>(reader: Person, parts: T[]): T[] =>
    parts.filter((p) => reader.role === 'owner' || p.recipient.id === reader.id);

export interface DueEmail extends Email {
    id: number;
    to: string;
    tries: number;
    urgent: boolean;
    created_at: Date;
}

/**
 * Takes the next email to send. If the server dies while sending, nobody knows whether it
 * went out: an urgent one is due again after `until`, any other is not sent a second time.
 */
export async function claimEmail(at: Date, until: Date): Promise<DueEmail | undefined> {
    const [email] = await many<DueEmail>(
        `update emails e set next_try = case when e.urgent then $2::timestamptz end, tries = e.tries + 1 from people p
         where p.id = e.recipient_id
           and e.id = (select id from emails where next_try <= $1 order by next_try, id limit 1 for update skip locked)
         returning e.id::int, coalesce(p.notify_email, p.email, '') as to, e.subject, e.body, e.tries, e.urgent, e.created_at`, [at, until]);
    return email;
}

export async function emailSent(id: number, at: Date): Promise<void> {
    await getPool().query('update emails set sent_at = $2, next_try = null where id = $1', [id, at]);
}

export async function emailLater(id: number, next: Date | null): Promise<void> {
    await getPool().query('update emails set next_try = $2 where id = $1 and sent_at is null', [id, next]);
}

/** What the Feedback page tells `reader` besides the feedback itself. */
export async function feedbackNews(reader: Person, since: string): Promise<{
    alerts: { made_on: string; about: string; signed: boolean; name: string }[];
    /** Emails to the reader that did not go out at the first try, or perhaps never. */
    unsent: number;
}> {
    const [alerts, [mail]] = await Promise.all([
        reader.role !== 'owner' ? [] : many<{ made_on: string; about: string; signed: boolean; name: string }>(
            `select to_char(made_on, 'YYYY-MM-DD') as made_on, about, signed, coalesce(nullif(p.name, ''), p.github) as name
             from feedback_alerts a join people p on p.id = a.recipient_id
             where a.course = $1 and made_on >= $2 order by a.id desc`, [reader.course, since]),
        many<{ unsent: number }>(
            'select count(*)::int as unsent from emails where recipient_id = $1 and sent_at is null and tries > 0 and created_at >= $2', [reader.id, since]),
    ]);
    return { alerts, unsent: mail.unsent };
}

/** For the cost overview. Has neither a person nor, for a single comment, a record at all: see feedback.ts. */
export async function logSummaryCall(course: string, u: { model: string; input: number; cached: number; output: number; dollars: number }, at: Date): Promise<void> {
    await getPool().query(
        `insert into claude_calls (course, model, input_tokens, cached_tokens, output_tokens, dollars, at) values ($1, $2, $3, $4, $5, $6, $7)`,
        [course, u.model, u.input, u.cached, u.output, u.dollars, at]);
}

/**
 * Staff, and anyone who has feedback from when they were. Otherwise their last comments would
 * never be summarized and deleted, as students were promised.
 */
async function feedbackRecipients(course: string): Promise<Person[]> {
    const former = await many<Person>(
        `select ${PERSON} from people p where p.course = $1 and not (p.role in ('owner', 'instructor') and p.active)
           and (exists (select 1 from feedback f where f.recipient_id = p.id)
             or exists (select 1 from feedback_summaries s where s.recipient_id = p.id))
         order by p.name, p.github`, [course]);
    return [...await staffOf(course), ...former];
}

/** The people students can address feedback to, owners first. */
export async function staffOf(course: string): Promise<Person[]> {
    return many<Person>(
        `select ${PERSON} from people p where p.course = $1 and p.role in ('owner', 'instructor') and p.active
         order by p.role desc, p.name, p.github`,
        [course]
    );
}

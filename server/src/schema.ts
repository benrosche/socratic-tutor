/**
 * The database schema, as a string rather than a .sql file on disk, so the
 * deployable image needs no files outside src/ and `npm run migrate` and the
 * tests provably apply the same SQL.
 *
 * Idempotent, including the upgrade from the single-course 0.2.0 shape.
 */
export const SCHEMA_SQL = `
-- One row per course. The token IS the course identity: a request's bearer token
-- decides which course's content it can see, so a stats token cannot reach an SNA
-- solution even by guessing task ids. Tokens are stored hashed.
create table if not exists courses (
    course     text        primary key,   -- e.g. 'sna-2026-fall'
    token_hash text        not null unique,
    active     boolean     not null default true,
    created_at timestamptz not null default now()
);

-- Reference solutions, loaded from the private solutions repo by \`npm run load\`.
-- Task ids are only unique within a course: two courses can both have a notebook
-- called 01_intro_to_r, hence the composite key.
create table if not exists tasks (
    course     text        not null,
    task_id    text        not null,      -- e.g. 'r-lab-1'
    notebook   text        not null,      -- e.g. 'r-lab' (prefix before the last '-')
    title      text,                      -- heading text, for the dashboard
    solution   text        not null,      -- raw Solution callout body
    updated_at timestamptz not null default now(),
    primary key (course, task_id)
);

-- One row per tutor request. Doubles as the escalation counter: a student's level
-- on a task is 1 + the number of prior rows for that (course, student, task_id).
-- Question text is logged verbatim; this is disclosed in the README and syllabus.
create table if not exists events (
    id       bigserial   primary key,
    course   text        not null,
    student  text        not null,   -- normalized, self-reported GitHub username
    task_id  text        not null,
    level    smallint    not null,   -- nth ask by this student on this task
    question text,                   -- what the student actually typed
    found    boolean     not null,   -- whether task_id resolved to a solution
    ts       timestamptz not null default now()
);

create index if not exists events_course_task_ts_idx on events (course, task_id, ts);
create index if not exists events_course_student_idx on events (course, student, task_id);
create index if not exists events_ts_idx             on events (ts);

-- Upgrade path from the single-course 0.2.0 schema. No-ops on a fresh database.
-- Solutions are reloadable, so backfilling them to a placeholder course is safe;
-- re-run \`npm run load\` with the real --course afterwards.
do $$
begin
    if not exists (select 1 from information_schema.columns
                   where table_name = 'tasks' and column_name = 'course') then
        alter table tasks add column course text not null default 'default';
        alter table tasks drop constraint if exists tasks_pkey;
        alter table tasks add primary key (course, task_id);
        alter table tasks alter column course drop default;
    end if;

    if not exists (select 1 from information_schema.columns
                   where table_name = 'events' and column_name = 'course') then
        alter table events add column course text not null default 'default';
        alter table events alter column course drop default;
    end if;
end $$;

-- --- COURSE PORTAL ---------------------------------------------------------
-- Everything below is additive. Like tasks and events, these tables name their
-- course without a foreign key to courses, so nothing about how existing courses
-- are created, rotated or removed changes.

-- 'homework' solutions are never sent to a student's computer.
alter table tasks add column if not exists kind text not null default 'lab';

-- The roster. The class list has emails first and GitHub usernames later, so a
-- person is recognized by either. Without a username they cannot sign in yet.
-- github_id is GitHub's permanent account number, filled in at the
-- first sign-in: usernames can be renamed and then taken by someone else.
create table if not exists people (
    id         bigserial   primary key,
    course     text        not null,
    email      text,                      -- lowercased
    github     text,                      -- normalized username
    github_id  bigint,
    name       text        not null default '',
    role       text        not null default 'student' check (role in ('student', 'instructor', 'owner')),
    section    text        not null default '',
    active     boolean     not null default true,
    created_at timestamptz not null default now(),
    unique (course, github),
    unique (course, email),
    check (email is not null or github is not null)
);
create unique index if not exists people_course_github_id_idx
    on people (course, github_id) where github_id is not null;

-- When the person last opened this course: after signing in they land in the latest.
alter table people add column if not exists opened_at timestamptz;

-- The course's name in the portal, and whether it is over. Archiving only moves a course
-- in the portal's lists. Tokens and the tutor look at active, never at archived_at.
alter table courses add column if not exists title text;
alter table courses add column if not exists archived_at timestamptz;

-- One personal tutor token per person. Creating a new one replaces the old one.
create table if not exists personal_tokens (
    person_id    bigint      primary key references people (id),
    token_hash   text        not null unique,
    created_at   timestamptz not null default now(),
    last_used_at timestamptz
);

-- due_at is when work starts to count as late, closes_at when nothing more is
-- accepted. Both name the last minute that still counts (see portal/time.ts).
create table if not exists assignments (
    id         bigserial   primary key,
    course     text        not null,
    slug       text        not null,      -- homework: the notebook name
    type       text        not null default 'homework' check (type in ('homework', 'hackathon')),
    title      text        not null,
    opens_at   timestamptz not null,
    due_at     timestamptz not null,
    closes_at  timestamptz not null,
    created_at timestamptz not null default now(),
    unique (course, slug),
    check (opens_at < due_at and due_at <= closes_at)
);

-- Which exercises a homework consists of. Separate from tasks, which holds only
-- exercises whose solution is loaded and is pruned by the loader. starter is the
-- untouched text students receive, used to recognize an exercise left blank.
create table if not exists assignment_exercises (
    assignment_id bigint  not null references assignments (id),
    task_id       text    not null,
    position      integer not null,
    title         text    not null default '',
    starter       text    not null default '',
    primary key (assignment_id, task_id)
);

-- Exercises can also be edited in the portal. old_starters keeps earlier wordings, so
-- an exercise left blank in an older copy of the file is still recognized. Removed
-- exercises stay, with their answers, and their IDs are never used again.
alter table assignment_exercises add column if not exists old_starters text[] not null default '{}';
alter table assignment_exercises add column if not exists edited_at timestamptz;
alter table assignment_exercises add column if not exists removed_at timestamptz;

create table if not exists extensions (
    person_id     bigint      not null references people (id),
    assignment_id bigint      not null references assignments (id),
    due_at        timestamptz,
    excused       boolean     not null default false,
    updated_by    bigint      references people (id),
    updated_at    timestamptz not null default now(),
    primary key (person_id, assignment_id)
);

-- Uploaded files. The bytes live in file storage under storage_key.
create table if not exists submissions (
    id            bigserial   primary key,
    assignment_id bigint      not null references assignments (id),
    person_id     bigint      not null references people (id),
    filename      text        not null,
    bytes         bigint      not null,
    sha256        text        not null,
    storage_key   text        not null unique,
    received_at   timestamptz not null
);
create index if not exists submissions_assignment_person_idx on submissions (assignment_id, person_id, received_at);

-- Every answer to a homework exercise. Uploads write work; the tutor check will
-- also write message, judgment and reply.
create table if not exists turns (
    id            bigserial   primary key,
    person_id     bigint      not null references people (id),
    assignment_id bigint      not null references assignments (id),
    task_id       text        not null,
    source        text        not null check (source in ('upload', 'tutor')),
    work          text        not null default '',
    message       text,
    judgment      text,
    reply         text,
    submission_id bigint      references submissions (id),
    created_at    timestamptz not null default now()
);
create index if not exists turns_person_assignment_idx on turns (person_id, assignment_id, task_id, id);

create table if not exists exercise_status (
    person_id     bigint      not null references people (id),
    assignment_id bigint      not null references assignments (id),
    task_id       text        not null,
    status        text        not null default 'open' check (status in ('open', 'follow_up', 'submitted', 'accepted')),
    attempts      integer     not null default 0,
    turn_id       bigint      references turns (id),   -- the answer that counts
    answered_at   timestamptz,                          -- when it arrived; decides "late"
    accepted_by   bigint      references people (id),   -- null when the tutor accepted it
    accepted_at   timestamptz,
    updated_at    timestamptz not null default now(),
    primary key (person_id, assignment_id, task_id)
);

-- The homework check. For an upload, judgment and reply are Claude's verdict and its
-- hint or question. For source 'tutor', message is the student's reply to the question.
-- note is for staff only. A turn waits to be checked while check_after is set;
-- check_delay says why it has to wait longer (claude, limit, solution).
alter table turns add column if not exists note text;
alter table turns add column if not exists check_after timestamptz;
alter table turns add column if not exists check_delay text;
alter table turns add column if not exists check_tries integer not null default 0;
create index if not exists turns_check_after_idx on turns (check_after) where check_after is not null;

-- 'hint': open because the last try was wrong. 'staff': submitted, and staff decide.
alter table exercise_status add column if not exists result text;

-- What was sent to Claude: for the daily limits, and to see the cost.
create table if not exists claude_calls (
    id            bigserial   primary key,
    course        text        not null,
    person_id     bigint      references people (id),
    turn_id       bigint      references turns (id),
    model         text        not null,
    input_tokens  integer     not null,       -- all input, cached or not
    cached_tokens integer     not null,
    output_tokens integer     not null,
    dollars       numeric     not null,       -- estimated from list prices at the time
    at            timestamptz not null default now()
);
create index if not exists claude_calls_person_at_idx on claude_calls (person_id, at);
create index if not exists claude_calls_course_at_idx on claude_calls (course, at);

-- Limits an owner changed, as {perStudent, perCourse, answerLength, replyLength}.
alter table courses add column if not exists homework_limits jsonb;

-- Who may use the tutor, and how much of the course one person can look up in a day.
-- With personal_only the shared class token is refused. The limit counts different lab
-- exercises, not questions, because each lookup sends a solution to the student's computer.
alter table courses add column if not exists personal_only boolean not null default false;
alter table courses add column if not exists daily_exercises integer not null default 12;

-- A session belongs to a GitHub account, not to a person row: the roster is
-- checked again on every request, so removing someone takes effect at once.
create table if not exists sessions (
    id_hash    text        primary key,
    github     text        not null,
    github_id  bigint      not null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null
);

-- Student comments, addressed to one staff member. person_id is set only when the
-- student chose to give their name. Comments without a name are never shown to anyone:
-- they wait here for the weekly summary and are deleted when it is saved. Only the day is kept: an exact time could be matched against
-- sign-ins or uploads and would give an anonymous author away.
create table if not exists feedback (
    id         bigserial   primary key,
    course     text        not null,
    recipient_id bigint    not null references people (id),
    person_id  bigint      references people (id),
    body       text        not null,
    given_on   date        not null
);
-- Whether Claude has looked if it is urgent. No time is stored, for the reason above.
alter table feedback add column if not exists urgent_checked boolean not null default false;

-- What staff read instead of the anonymous comments. Owners see all summaries,
-- instructors only their own.
create table if not exists feedback_summaries (
    id           bigserial   primary key,
    course       text        not null,
    recipient_id bigint      not null references people (id),
    comments     integer     not null check (comments > 0),   -- how many it covers
    body         text        not null,
    made_on      date        not null
);

-- One row per recipient and Monday, so that every week is summarized once.
create table if not exists feedback_weeks (
    recipient_id bigint      not null references people (id),
    monday       date        not null,
    course       text        not null,
    summary_id   bigint      references feedback_summaries (id),   -- null: nothing to summarize, or not possible
    missed       integer     not null default 0,                   -- comments Claude could not summarize; they wait for the next Monday
    emailed      boolean     not null default false,               -- the course's Monday emails are written
    primary key (recipient_id, monday)
);

-- Comments that sounded urgent, in Claude's words. Only owners see these.
create table if not exists feedback_alerts (
    id           bigserial   primary key,
    course       text        not null,
    recipient_id bigint      not null references people (id),
    signed       boolean     not null,
    about        text        not null,
    made_on      date        not null
);

-- Another address for emails to staff than the one on the class list.
alter table people add column if not exists notify_email text;

-- Emails to staff, stored together with what they report, and then sent.
create table if not exists emails (
    id           bigserial   primary key,
    course       text        not null,
    recipient_id bigint      not null references people (id),
    subject      text        not null,
    body         text        not null,
    created_at   timestamptz not null,
    urgent       boolean     not null default false,               -- rather sent twice than not at all
    next_try     timestamptz,                                      -- null: sent, being sent, unclear, or given up
    tries        integer     not null default 0,
    sent_at      timestamptz
);
create index if not exists emails_next_try_idx on emails (next_try) where next_try is not null;

create table if not exists audit_log (
    id            bigserial   primary key,
    course        text        not null,
    actor_id      bigint      references people (id),   -- null for the admin key
    action        text        not null,
    person_id     bigint      references people (id),
    assignment_id bigint      references assignments (id),
    detail        jsonb       not null default '{}',
    at            timestamptz not null default now()
);
create index if not exists audit_log_course_at_idx on audit_log (course, at);
`;

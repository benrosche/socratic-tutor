import { createChecker, type Checker } from './checks.js';
import { claudeJudge, claudeReader } from './claude.js';
import { hostingerEmail } from './email.js';
import { createFeedbackJob, type FeedbackJob } from './feedback.js';
import { githubIdentity, type IdentityProvider } from './identity.js';
import { folderStorage, type FileStorage } from './storage.js';

/**
 * Everything the portal needs from outside. A missing piece switches off only
 * what depends on it, so a server without any portal settings (or one that only
 * runs the tutor for other courses) starts and works exactly as before.
 */
export interface PortalConfig {
    /** e.g. https://socratic-tutor.up.railway.app, no trailing slash. */
    origin: string | null;
    identity: IdentityProvider | null;
    storage: FileStorage | null;
    adminKey: string | null;
    /** Checks homework with Claude. Without it, answers wait for staff. */
    checker?: Checker | null;
    /** Summarizes feedback with Claude and emails staff. Without it, comments wait. */
    feedback?: FeedbackJob | null;
    /** What the install command sources: the published install.R, or a local copy in development. */
    installer: string;
    /** The clock, so tests can stand on either side of a deadline. */
    now: () => Date;
}

export function portalFromEnv(env: NodeJS.ProcessEnv = process.env): PortalConfig {
    const { PORTAL_URL, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, UPLOAD_DIR, ADMIN_API_KEY, ANTHROPIC_API_KEY, HOMEWORK_MODEL,
        HOSTINGER_MAIL_TOKEN, EMAIL_FROM } = env;
    const origin = PORTAL_URL ? new URL(PORTAL_URL).origin : null;
    return {
        origin,
        identity: GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET
            ? githubIdentity(GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET)
            : null,
        // No default folder: in a container it would be wiped by the next deploy,
        // and the students' work with it.
        storage: UPLOAD_DIR ? folderStorage(UPLOAD_DIR) : null,
        adminKey: ADMIN_API_KEY || null,
        checker: ANTHROPIC_API_KEY
            ? createChecker({ judge: claudeJudge({ apiKey: ANTHROPIC_API_KEY, model: HOMEWORK_MODEL }) })
            : null,
        feedback: ANTHROPIC_API_KEY
            ? createFeedbackJob({
                reader: claudeReader({ apiKey: ANTHROPIC_API_KEY, model: HOMEWORK_MODEL }), origin,
                send: HOSTINGER_MAIL_TOKEN && EMAIL_FROM ? hostingerEmail({ token: HOSTINGER_MAIL_TOKEN, from: EMAIL_FROM }) : null,
            })
            : null,
        installer: 'https://raw.githubusercontent.com/benrosche/socratic-tutor/master/install.R',
        now: () => new Date(),
    };
}

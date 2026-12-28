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
    /** What the install command sources: the published install.R, or a local copy in development. */
    installer: string;
    /** The clock, so tests can stand on either side of a deadline. */
    now: () => Date;
}

export function portalFromEnv(env: NodeJS.ProcessEnv = process.env): PortalConfig {
    const { PORTAL_URL, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, UPLOAD_DIR, ADMIN_API_KEY } = env;
    return {
        origin: PORTAL_URL ? new URL(PORTAL_URL).origin : null,
        identity: GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET
            ? githubIdentity(GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET)
            : null,
        // No default folder: in a container it would be wiped by the next deploy,
        // and the students' work with it.
        storage: UPLOAD_DIR ? folderStorage(UPLOAD_DIR) : null,
        adminKey: ADMIN_API_KEY || null,
        installer: 'https://raw.githubusercontent.com/benrosche/socratic-tutor/master/install.R',
        now: () => new Date(),
    };
}

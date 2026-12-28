/**
 * "Who is this?", answered by GitHub. An interface because tests and the local
 * dev server answer it with invented accounts. That stand-in lives in dev/,
 * which is not part of the deployed image.
 */
export interface Account {
    login: string;
    id: number;
}

export interface IdentityProvider {
    /** Where to send the browser. No scopes: the public profile is all we need. */
    authorizeUrl(p: { state: string; challenge: string; redirectUri: string }): string;
    /** Trades the code GitHub sent back for the account that signed in. */
    fetchAccount(p: { code: string; verifier: string; redirectUri: string }): Promise<Account>;
}

export function githubIdentity(clientId: string, clientSecret: string): IdentityProvider {
    return {
        authorizeUrl({ state, challenge, redirectUri }) {
            const url = new URL('https://github.com/login/oauth/authorize');
            url.search = new URLSearchParams({
                client_id: clientId,
                redirect_uri: redirectUri,
                state,
                code_challenge: challenge,
                code_challenge_method: 'S256',
                allow_signup: 'false',
            }).toString();
            return url.href;
        },

        async fetchAccount({ code, verifier, redirectUri }) {
            const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    client_id: clientId,
                    client_secret: clientSecret,
                    code,
                    code_verifier: verifier,
                    redirect_uri: redirectUri,
                }),
                signal: AbortSignal.timeout(10_000),
            });
            const token = (await tokenRes.json()) as { access_token?: string; error?: string };
            if (!token.access_token) throw new Error(`GitHub refused the sign-in: ${token.error ?? tokenRes.status}`);

            // Used once and then forgotten; we never store it.
            const userRes = await fetch('https://api.github.com/user', {
                headers: {
                    Accept: 'application/vnd.github+json',
                    Authorization: `Bearer ${token.access_token}`,
                    'User-Agent': 'course-portal',
                },
                signal: AbortSignal.timeout(10_000),
            });
            const user = (await userRes.json()) as { login?: unknown; id?: unknown };
            if (!userRes.ok || typeof user.login !== 'string' || typeof user.id !== 'number') {
                throw new Error(`GitHub did not return an account (${userRes.status})`);
            }
            return { login: user.login, id: user.id };
        },
    };
}

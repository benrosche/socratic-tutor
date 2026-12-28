/**
 * Sending email. This file is the only place that knows how, so another service
 * needs only another function of type SendEmail.
 */
export interface OutgoingEmail {
    to: string;
    subject: string;
    text: string;
}

/**
 * Resolves when the email was accepted. Throws NotSent if it certainly was not.
 * After any other error nobody knows, so sending again could deliver it twice.
 */
export type SendEmail = (email: OutgoingEmail) => Promise<void>;

export class NotSent extends Error {}

const API = 'https://api.mail.hostinger.com/api/v1';

/**
 * Hostinger's Mail API. It uses HTTPS, because Railway blocks the mail ports on its
 * smaller plans. A token can also read the mailbox, but only two addresses are called
 * here: the account, for the ID of the mailbox `from`, and send.
 */
export function hostingerEmail(options: { token: string; from: string; api?: string }): SendEmail {
    const { token, from, api = API } = options;
    const call = async (path: string, body?: unknown): Promise<Response> => fetch(`${api}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
    });

    let mailbox: string | null = null;
    const findMailbox = async (): Promise<string> => {
        const res = await call('/me');
        if (!res.ok) throw new Error(`the mail service answered ${res.status} to the token`);
        const { data } = await res.json() as { data?: { mailboxes?: { resourceId: string; address: string }[] } };
        const found = data?.mailboxes?.find((m) => m.address.toLowerCase() === from.toLowerCase());
        if (!found) throw new Error(`the token does not reach the mailbox ${from}`);
        return found.resourceId;
    };

    return async ({ to, subject, text }) => {
        try {
            mailbox ??= await findMailbox();
        } catch (err) {
            throw new NotSent((err as Error).message);
        }
        let res: Response;
        try {
            res = await call(`/mailboxes/${encodeURIComponent(mailbox)}/send`, { to: [to], displayName: 'Course portal', subject, text });
        } catch (err) {
            const code = ((err as Error).cause as { code?: string } | undefined)?.code ?? '';
            if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) throw new NotSent(code);
            throw new Error('no answer from the mail service');
        }
        if (res.ok) return;
        // Only the status: the answer can repeat the address.
        const message = `the mail service answered ${res.status}`;
        if (res.status === 403 || res.status === 404) mailbox = null;
        throw res.status < 500 || res.status === 503 ? new NotSent(message) : new Error(message);
    };
}

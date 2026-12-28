import crypto from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

export function randomToken(bytes = 32): string {
    return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(data: string | Buffer): string {
    return crypto.createHash('sha256').update(data).digest('hex');
}

/** Constant-time. Hashing first makes the lengths equal, so length does not leak either. */
export function secretsEqual(a: string, b: string): boolean {
    return crypto.timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
}

export function readCookie(req: Request, name: string): string | null {
    for (const part of (req.get('cookie') ?? '').split(';')) {
        const eq = part.indexOf('=');
        if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
    }
    return null;
}

/**
 * Refuses form posts that did not come from our own pages. Browsers attach Origin
 * to every POST and a page cannot fake it, so this and the SameSite cookie stop
 * another site from acting as a signed-in student.
 */
export function requireSameOrigin(origin: string): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
        if (req.method === 'GET' || req.method === 'HEAD' || req.get('origin') === origin) {
            next();
            return;
        }
        res.status(403).type('text/plain').send(
            `This form was not sent from the portal itself. Open ${origin}/portal and try again.`
        );
    };
}

export interface RateLimiter {
    /** Counts one event and says whether it is still within the limit. */
    hit(key: string): boolean;
    exceeded(key: string): boolean;
}

/** In memory, which is enough for one server process. A restart forgives everyone. */
export function rateLimiter(limit: number, windowMinutes: number): RateLimiter {
    const seen = new Map<string, { count: number; resets: number }>();
    const current = (key: string) => {
        const now = Date.now();
        if (seen.size > 5000) for (const [k, v] of seen) if (v.resets <= now) seen.delete(k);
        const entry = seen.get(key);
        return entry && entry.resets > now ? entry : { count: 0, resets: now + windowMinutes * 60_000 };
    };
    return {
        hit(key) {
            const entry = current(key);
            entry.count++;
            seen.set(key, entry);
            return entry.count <= limit;
        },
        exceeded: (key) => current(key).count >= limit,
    };
}

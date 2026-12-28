/**
 * Normalizing keeps "Alice-NYU", "alice-nyu " and "@alice-nyu" from becoming
 * three students. It is not authentication: with a class token the name is
 * self-reported. Only a GitHub sign-in or a personal token proves who someone is.
 */
export function normalizeStudent(raw: string): string | null {
    const value = raw.trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/.test(value)) return null;
    return value;
}

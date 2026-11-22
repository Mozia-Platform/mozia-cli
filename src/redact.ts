/**
 * Removes credentials from text before it reaches the terminal: every secret this process
 * has seen (the stored token, a new token, a password) and anything shaped like one, so a
 * server error that echoes a header, or a stack trace, cannot print a token.
 *
 * `keys create` prints the raw key it just made on purpose and does not go through here.
 */
const known = new Set<string>();

/** Remember a secret so that redact() removes it wherever it appears. */
export function registerSecret(secret: string | undefined | null): void {
  if (typeof secret !== 'string' || secret.length < 6) return;
  known.add(secret);
  // A Sanctum token is `<id>|<secret>`; the secret half alone must not leak either.
  const bar = secret.indexOf('|');
  if (bar > 0 && secret.length - bar - 1 >= 6) known.add(secret.slice(bar + 1));
}

export function redact(text: string): string {
  let out = text;
  // Longest first, so a token is replaced whole before its secret half is looked for.
  for (const secret of [...known].sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('[redacted]');
  }
  return out
    .replace(/\bBearer\s+(?!\[redacted\])[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/\b\d+\|[A-Za-z0-9]{20,}/g, '[redacted token]')
    .replace(/\bmz_[a-z]+_[A-Za-z0-9]{16,}/g, 'mz_[redacted key]');
}

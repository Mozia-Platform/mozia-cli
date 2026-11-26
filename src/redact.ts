/**
 * Removes credentials from text before it reaches the terminal: every secret this process
 * has seen (the stored token, a new token, a password, a two-factor code or recovery code)
 * and anything shaped like one, so a server error that echoes a header or a request body,
 * or a stack trace, cannot print a token or a code.
 *
 * `keys create` and `apps create` print the raw keys they just made, on stdout only, on purpose
 * and do not go through here.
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
    .replace(/\bmz_[a-z]+_[A-Za-z0-9]{16,}/g, 'mz_[redacted key]')
    // A request body echoed back: the values of the login's secret fields.
    .replace(/"(password|code|recovery_code)"(\s*:\s*)"[^"]*"/g, '"$1"$2"[redacted]"')
    // Fortify's recovery-code shape (10 + 10 characters joined by a hyphen).
    .replace(/\b[A-Za-z0-9]{10}-[A-Za-z0-9]{10}\b/g, '[redacted code]');
}

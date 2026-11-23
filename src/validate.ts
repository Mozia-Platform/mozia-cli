/**
 * Input checks that run before any request. Ids and counts are interpolated into request
 * paths and query strings, so a value like "1/../../apps/9/collections/3" or "10&skip=0"
 * would otherwise retarget the request after URL normalisation. Each check prints one line
 * and exits 1 on bad input.
 */

/**
 * A canonical positive decimal id, or exit. `Number()` alone also took `0x1`, `1e0`,
 * `1.0` and padded values as ids, and rounded past 2^53 to a different one.
 */
export function parseId(flag: string, raw: unknown): number {
  const id = typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : NaN;

  if (!Number.isSafeInteger(id)) {
    console.error(`${flag} must be a positive whole number, such as 42 (got ${JSON.stringify(raw)}).`);
    process.exit(1);
  }

  return id;
}

/** A comma-separated list of ids, each checked like `parseId`. */
export function parseIdList(flag: string, raw: string): number[] {
  return raw.split(',').map((part) => parseId(flag, part.trim()));
}

/** A canonical non-negative decimal count no smaller than `min`, or exit. */
export function parseCount(flag: string, raw: unknown, min: number): number {
  const value = typeof raw === 'string' && /^(0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : NaN;

  if (!Number.isSafeInteger(value) || value < min) {
    console.error(`${flag} must be a whole number of at least ${min} (got ${JSON.stringify(raw)}).`);
    process.exit(1);
  }

  return value;
}

/** `limit` (at least 1) and `skip` (at least 0) as a query string. */
export function pageQuery(opts: { limit?: unknown; skip?: unknown }): URLSearchParams {
  return new URLSearchParams({
    limit: String(parseCount('--limit', opts.limit, 1)),
    skip: String(parseCount('--skip', opts.skip, 0)),
  });
}

/**
 * A Mozia server base URL: http or https, no embedded credentials, no query or fragment.
 * Returns it without a trailing slash, or exits.
 */
export function parseServerURL(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    console.error(`The server URL must be an http:// or https:// URL (got ${JSON.stringify(raw)}).`);
    process.exit(1);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    console.error(`The server URL must be an http:// or https:// URL (got ${JSON.stringify(raw)}).`);
    process.exit(1);
  }
  if (url.username || url.password) {
    console.error('The server URL must not contain a user name or password.');
    process.exit(1);
  }
  if (url.search || url.hash) {
    console.error('The server URL must not contain a query string or fragment.');
    process.exit(1);
  }

  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/** True for localhost, 127.0.0.0/8 and ::1, where plain http does not cross a network. */
export function isLoopback(serverURL: string): boolean {
  const host = new URL(serverURL).hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

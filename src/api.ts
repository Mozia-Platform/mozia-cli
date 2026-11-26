import { isExpired, loadConfig } from './config.js';

/** Core answered with an error envelope `{success:false, message, code, errors?}`. Exit 1. */
export class ApiError extends Error {
  readonly exitCode = 1;
  /** One more line a command adds about this failure, printed after the message. */
  hint?: string;

  constructor(
    message: string,
    public status: number,
    public code?: string,
    public errors?: Record<string, string[]>,
    public body?: unknown,
    public retryAfter?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** No HTTP answer at all: refused, unresolvable, TLS failure or timeout. Exit 3. */
export class NetworkError extends Error {
  readonly exitCode = 3;

  constructor(public serverURL: string, public reason: string) {
    super(`Cannot reach the Mozia server at ${serverURL}: ${reason}.`);
    this.name = 'NetworkError';
  }
}

/**
 * A Retry-After header as one sentence: delta-seconds, or an HTTP date. Undefined when the
 * header is missing or unreadable.
 */
export function describeRetryAfter(value: string | undefined, now: number = Date.now()): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (/^[0-9]+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return `Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`;
  }
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  return at <= now ? 'Try again now.' : `Try again after ${new Date(at).toISOString()}.`;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function timeoutMs(): number {
  const raw = process.env.MOZIA_TIMEOUT_MS;
  const value = raw && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) ? value : DEFAULT_TIMEOUT_MS;
}

/** One human phrase for why fetch() failed, from the undici cause code. */
function describeFailure(error: unknown, ms: number): string {
  const err = error as { name?: string; cause?: { code?: string; name?: string; message?: string } };
  if (err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError') {
    return `no answer within ${Math.round(ms / 100) / 10} s`;
  }
  const code = err?.cause?.code;
  switch (code) {
    case 'ECONNREFUSED': return 'connection refused (ECONNREFUSED)';
    case 'ENOTFOUND': return 'host not found (ENOTFOUND)';
    case 'EAI_AGAIN': return 'host name lookup failed (EAI_AGAIN)';
    case 'ECONNRESET': return 'connection reset (ECONNRESET)';
    case 'EHOSTUNREACH': return 'host unreachable (EHOSTUNREACH)';
    case 'ENETUNREACH': return 'network unreachable (ENETUNREACH)';
    case 'ETIMEDOUT': return 'connection timed out (ETIMEDOUT)';
    case 'UND_ERR_SOCKET': return 'the connection closed unexpectedly';
    case undefined:
      // fetch() refuses some ports outright ("bad port"), with a message and no code.
      return err?.cause?.message ? `the request failed (${err.cause.message})` : 'the request failed';
    default:
      if (/CERT|SSL|TLS/i.test(code)) return `TLS certificate problem (${code})`;
      return `the request failed (${code})`;
  }
}

export async function apiRequest<T>(
  path: string,
  options: { method?: string; body?: unknown; noAuth?: boolean; serverURL?: string; warnExpired?: boolean } = {},
): Promise<T> {
  const config = loadConfig();
  const base = (options.serverURL ?? config.serverURL).replace(/\/+$/, '');
  const url = `${base}/api${path}`;

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  if (!options.noAuth && config.token) {
    headers['Authorization'] = `Bearer ${config.token}`;
    // The server decides (clocks differ), so the request still goes out; this only explains
    // the 401 that will most likely follow.
    if (options.warnExpired !== false && isExpired(config)) {
      process.stderr.write(
        `Warning: your login expired at ${new Date(config.tokenExpiresAt as string).toISOString()}. Run: mozia login\n`,
      );
    }
  }

  const ms = timeoutMs();
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(ms),
    });
    text = await res.text();
  } catch (error) {
    throw new NetworkError(base, describeFailure(error, ms));
  }

  let body: unknown;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  const envelope = (body !== null && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  if (!res.ok) {
    // A null, missing or non-string message (or a non-JSON body) must still give one line.
    const message = typeof envelope.message === 'string' && envelope.message !== ''
      ? envelope.message
      : `Request failed: ${res.status}`;
    const code = typeof envelope.code === 'string' ? envelope.code : undefined;
    const errors = envelope.errors !== null && typeof envelope.errors === 'object'
      ? (envelope.errors as Record<string, string[]>)
      : undefined;
    throw new ApiError(message, res.status, code, errors, body, res.headers.get('retry-after') ?? undefined);
  }

  if (body === null || typeof body !== 'object') {
    throw new ApiError(
      `The server at ${base} answered ${res.status} without a JSON body; check that the server URL points at Mozia Core.`,
      res.status,
      'INVALID_RESPONSE',
    );
  }

  return body as T;
}

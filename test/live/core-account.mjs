// Helpers for the live suites: a throwaway dashboard account on a disposable Core, driven
// through Core's own web routes (registration, then Fortify's two-factor setup), and RFC 6238
// TOTP codes computed here from the secret Fortify hands out. Never point these at a real
// server: registration must be enabled, which is only acceptable on a throwaway instance.
import { createHmac } from 'node:crypto';

/** A cookie-jar session against Core's web routes, sending Laravel's XSRF header. */
export function webSession(base) {
  const cookies = {};
  const absorb = (res) => {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
  };
  const request = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Referer: `${base}/`,
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '),
        'X-XSRF-TOKEN': decodeURIComponent(cookies['XSRF-TOKEN'] ?? ''),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    absorb(res);
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    return { status: res.status, json };
  };
  return {
    async start() {
      absorb(await fetch(`${base}/login`, { headers: { Accept: 'text/html' } }));
    },
    request,
  };
}

/** Registers a throwaway account and returns its credentials and the logged-in web session. */
export async function registerAccount(base, label = 'cli-live') {
  const session = webSession(base);
  await session.start();
  const tag = `${Date.now()}${Math.random().toString(16).slice(2, 6)}`;
  const email = `${label}-${tag}@example.com`;
  const password = `Live-${tag}-pw!`;
  const r = await session.request('POST', '/register', { name: 'CLI Live', email, password, password_confirmation: password });
  if (![200, 201, 204, 302].includes(r.status)) throw new Error(`register -> ${r.status}`);
  return { email, password, session };
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(text) {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const v = BASE32.indexOf(ch);
    if (v < 0) throw new Error('the two-factor secret is not base32');
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30 s), as Google2FA computes it for Fortify. */
export function totpAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, '0');
}

export const currentStep = (now = Date.now()) => Math.floor(now / 30_000);

/**
 * Codes for one account, each from a time step no code was taken from before: Fortify
 * refuses a code it has already accepted, so a test never reuses one by accident.
 */
export function totpSource(secret) {
  let last = -1;
  return {
    async next() {
      // Not in the last 2 s of a step either, so the code is still current when Core checks it.
      for (;;) {
        const now = Date.now();
        const step = currentStep(now);
        if (step > last && now % 30_000 < 28_000) {
          last = step;
          return totpAt(secret, step);
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    },
    /** A well-formed code that is not valid now (from a step far outside any window). */
    wrong() {
      const now = currentStep();
      const valid = new Set([-2, -1, 0, 1, 2].map((d) => totpAt(secret, now + d)));
      for (let step = now - 1000; ; step--) {
        const code = totpAt(secret, step);
        if (!valid.has(code)) return code;
      }
    },
  };
}

/**
 * Starts two-factor setup for the session's account through Fortify's own routes (confirm
 * password, enable, read the secret) WITHOUT confirming it. `confirm(code)` then posts a code
 * to Fortify's confirmation route and returns its { status, json }; `recoveryCodes()` reads the
 * recovery codes once setup is confirmed.
 */
export async function startTwoFactor(account) {
  const { session, password } = account;
  const step = async (method, path, body, ok) => {
    const r = await session.request(method, path, body);
    if (!ok.includes(r.status)) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
    return r.json;
  };
  await step('POST', '/user/confirm-password', { password }, [200, 201]);
  await step('POST', '/user/two-factor-authentication', {}, [200, 204]);
  const { secretKey } = await step('GET', '/user/two-factor-secret-key', undefined, [200]);
  if (typeof secretKey !== 'string' || secretKey === '') throw new Error('no two-factor secret was returned');
  return {
    secretKey,
    codes: totpSource(secretKey),
    confirm: (code) => session.request('POST', '/user/confirmed-two-factor-authentication', { code }),
    async recoveryCodes() {
      const recovery = await step('GET', '/user/two-factor-recovery-codes', undefined, [200]);
      if (!Array.isArray(recovery) || recovery.length === 0) throw new Error('no recovery codes were returned');
      return recovery;
    },
  };
}

/**
 * Turns on two-factor authentication for the session's account through Fortify's own routes
 * (confirm password, enable, read the secret, confirm with a code, read the recovery codes).
 */
export async function enableTwoFactor(account) {
  const setup = await startTwoFactor(account);
  const confirmed = await setup.confirm(await setup.codes.next());
  if (![200, 204].includes(confirmed.status)) {
    throw new Error(`POST /user/confirmed-two-factor-authentication -> ${confirmed.status} ${JSON.stringify(confirmed.json)?.slice(0, 200)}`);
  }
  const recovery = await setup.recoveryCodes();
  return { secretKey: setup.secretKey, codes: setup.codes, recovery };
}

/**
 * Core throttles POST /api/cli/token per client (5 a minute in Core 1.0: a fixed window that
 * starts at the first attempt). Each login attempt goes through here, which waits for a new
 * window when the next attempts would not fit, instead of running into a 429.
 */
export function loginBudget(perMinute = Number(process.env.MOZIA_LIVE_CLI_LOGINS_PER_MINUTE ?? 5)) {
  let windowStart = null;
  let used = 0;
  return async (attempts) => {
    const now = Date.now();
    if (windowStart !== null && now - windowStart >= 61_000) { windowStart = null; used = 0; }
    if (used + attempts > perMinute && windowStart !== null) {
      const wait = windowStart + 61_000 - now;
      console.log(`# waiting ${Math.ceil(wait / 1000)} s for Core's CLI login throttle window`);
      await new Promise((r) => setTimeout(r, wait));
      windowStart = null;
      used = 0;
    }
    if (windowStart === null) windowStart = Date.now();
    used += attempts;
  };
}

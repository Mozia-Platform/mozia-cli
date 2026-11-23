// Live suite: two-factor CLI login and server-side logout against a disposable Mozia Core
// that implements CLI-TOKEN-CONTRACT-03. Not part of `npm test`; run with
// `npm run test:live:2fa`.
//
//   MOZIA_LIVE_URL       base URL of a disposable Core instance with registration enabled
//                        (required; never point this at a real server)
//   MOZIA_CLI_BIN        the `mozia` executable to test (default: node dist/index.js)
//
// The suite registers its own throwaway account and turns on two-factor authentication for
// it through Core's own Fortify routes (confirm password, enable, secret key, confirm with a
// code, recovery codes). TOTP codes are computed here from that secret. Core throttles CLI
// logins (5 a minute per client); the suite waits for a new window instead of hitting it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerAccount, enableTwoFactor, loginBudget } from './core-account.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE = (process.env.MOZIA_LIVE_URL ?? '').replace(/\/+$/, '');
if (!BASE) {
  console.error('MOZIA_LIVE_URL is not set: the live suite needs a disposable Core instance.');
  process.exit(1);
}
const BIN = process.env.MOZIA_CLI_BIN ? [process.env.MOZIA_CLI_BIN] : [process.execPath, join(ROOT, 'dist', 'index.js')];
const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-2fa-'));
const CONFIG_DIR = join(SCRATCH, '.mozia');
const POSIX = process.platform !== 'win32';

const account = await registerAccount(BASE, 'cli-2fa');
const twoFactor = await enableTwoFactor(account);
const budget = loginBudget();

// Every secret the suite handles, and everything the CLI printed, for the final check.
const secrets = new Set([account.password, ...twoFactor.recovery]);
const transcript = [];

function run(args, { input, dir = CONFIG_DIR } = {}) {
  for (const arg of args) {
    assert.ok(![...secrets].some((s) => arg.includes(s)), 'no password or code is ever passed on the command line');
  }
  return new Promise((resolve) => {
    const child = spawn(BIN[0], [...BIN.slice(1), ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: dir, NO_COLOR: '1', MOZIA_EMAIL: '', MOZIA_PASSWORD: '', MOZIA_DEBUG: '1' },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    if (input !== undefined) { child.stdin.write(input); child.stdin.end(); }
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('close', (code) => {
      clearTimeout(timer);
      console.log(`# mozia ${args.join(' ')} -> exit ${code}`);
      transcript.push(stdout, stderr);
      resolve({ code, stdout, stderr });
    });
  });
}

const configFile = join(CONFIG_DIR, 'config.json');
const stored = () => (existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : undefined);
const mode = (p) => (statSync(p).mode & 0o777).toString(8).padStart(4, '0');
const login = (extra = []) => ['login', '--server', BASE, '--email', account.email, '--password-stdin', ...extra];
const apps = (token) => fetch(`${BASE}/api/apps`, { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } });
const state = {};

test('Core refuses a password-only CLI token for a 2FA account: 401 TWO_FACTOR_REQUIRED, no token', async () => {
  await budget(1);
  const res = await fetch(`${BASE}/api/cli/token`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  const body = await res.json();
  assert.equal(res.status, 401);
  assert.equal(body.code, 'TWO_FACTOR_REQUIRED');
  assert.equal(body.data?.token, undefined);
});

test('mozia login with the password only (no terminal, no second line): refused, nothing stored', async () => {
  await budget(1);
  const r = await run(login(), { input: `${account.password}\n` });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /two-factor authentication/);
  assert.match(r.stderr, /second line/);
  assert.equal(stored()?.token, undefined);
});

test('a wrong TOTP code: Core answers 422 on `code`, exit 1, nothing stored', async () => {
  await budget(2);
  const wrong = twoFactor.codes.wrong();
  secrets.add(wrong);
  const r = await run(login(), { input: `${account.password}\n${wrong}\n` });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /\(HTTP 422, VALIDATION_ERROR\)/);
  assert.match(r.stderr, /^ {2}code: /m);
  assert.equal(stored()?.token, undefined);
});

test('the TOTP code computed from the secret is accepted: token stored 0600 with its expiry, and it works', async () => {
  await budget(2);
  const code = await twoFactor.codes.next();
  secrets.add(code);
  const old = process.umask(0o022);
  let r;
  try {
    r = await run(login(), { input: `${account.password}\n${code}\n` });
  } finally {
    process.umask(old);
  }
  assert.equal(r.code, 0, r.stderr);
  const cfg = stored();
  assert.match(cfg.token, /^\d+\|\S{40,}$/);
  state.totpToken = cfg.token;
  secrets.add(cfg.token);
  const expires = Date.parse(cfg.tokenExpiresAt);
  assert.ok(expires > Date.now() + 3600_000 && expires < Date.now() + 400 * 86400_000, `a finite expiry is stored: ${cfg.tokenExpiresAt}`);
  assert.match(r.stdout, new RegExp(`The token expires ${new Date(expires).toISOString().replace(/[.]/g, '\\.')}`));
  if (POSIX) {
    assert.equal(mode(CONFIG_DIR), '0700');
    assert.equal(mode(configFile), '0600');
  }
  const list = await run(['apps', 'list']);
  assert.equal(list.code, 0, list.stderr);
});

test('a recovery code works once: accepted, then refused when used again (the stored token is kept)', async () => {
  const code = twoFactor.recovery[0];
  await budget(2);
  const first = await run(login(['--recovery-code']), { input: `${account.password}\n${code}\n` });
  assert.equal(first.code, 0, first.stderr);
  state.recoveryToken = stored().token;
  secrets.add(state.recoveryToken);
  assert.notEqual(state.recoveryToken, state.totpToken);
  assert.equal((await apps(state.totpToken)).status, 401, 'a new CLI login deletes the earlier CLI token');
  assert.equal((await apps(state.recoveryToken)).status, 200);

  await budget(2);
  const again = await run(login(['--recovery-code']), { input: `${account.password}\n${code}\n` });
  assert.equal(again.code, 1);
  assert.match(again.stderr, /\(HTTP 422, VALIDATION_ERROR\)/);
  assert.match(again.stderr, /^ {2}recovery_code: /m);
  assert.equal(stored().token, state.recoveryToken, 'a refused login leaves the stored login untouched');
  assert.equal((await apps(state.recoveryToken)).status, 200);
});

test('logout revokes the token on Core first: the old token then gets 401, and is gone locally', async () => {
  const r = await run(['logout']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /revoked on the server/);
  assert.doesNotMatch(r.stdout, /not revoked/);
  assert.equal(stored().token, undefined);
  assert.equal(stored().serverURL, BASE);
  assert.equal((await apps(state.recoveryToken)).status, 401, 'Core no longer accepts the logged-out token');

  // The revoked token, if it were still stored somewhere, is explained without being shown.
  const dir = join(SCRATCH, 'revoked');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ serverURL: BASE, token: state.recoveryToken }), { mode: 0o600 });
  const after = await run(['apps', 'list'], { dir });
  assert.equal(after.code, 1);
  assert.match(after.stderr, /\(HTTP 401/);
  assert.match(after.stderr, /Your login expired or was revoked\. Run: mozia login/);
});

test('no password, code, recovery code or token appeared in any output (MOZIA_DEBUG=1 throughout)', () => {
  const all = transcript.join('\n');
  for (const secret of secrets) {
    assert.ok(!all.includes(secret), 'a secret reached the output');
    const bar = secret.indexOf('|');
    if (bar > 0) assert.ok(!all.includes(secret.slice(bar + 1)), 'a token secret reached the output');
  }
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-2fa-')) {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

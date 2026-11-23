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
//
// A second throwaway account logs in with the CLI BEFORE it has two-factor authentication,
// then turns it on: the suite checks that Core revokes the account's existing CLI token when
// (and only when) two-factor setup is confirmed. That needs a Core that revokes CLI tokens on
// 2FA confirmation (Core #3 rc/core-n1-n2-01 with that fix); Core 1.0.0 does not, and this
// suite only runs against a contract-03 Core (CI: the live-core-2fa workflow).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerAccount, enableTwoFactor, startTwoFactor, loginBudget } from './core-account.mjs';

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
// Registered now, two-factor turned on later by the revocation test.
const late = await registerAccount(BASE, 'cli-2fa-late');
const budget = loginBudget();

// Every secret the suite handles, and everything the CLI printed, for the final check.
const secrets = new Set([account.password, ...twoFactor.recovery, late.password]);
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
const login = (extra = [], email = account.email) => ['login', '--server', BASE, '--email', email, '--password-stdin', ...extra];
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

test('confirming 2FA revokes the existing CLI token: enable alone and a wrong code do not; then a code is required', async () => {
  const dir = join(SCRATCH, 'late');
  const lateFile = join(dir, 'config.json');
  const lateStored = () => (existsSync(lateFile) ? JSON.parse(readFileSync(lateFile, 'utf8')) : undefined);
  const lateApps = () => run(['apps', 'list'], { dir });

  // 1. No two-factor yet: a password-only CLI login works and its token is accepted.
  await budget(1);
  const first = await run(login([], late.email), { input: `${late.password}\n`, dir });
  assert.equal(first.code, 0, first.stderr);
  const oldToken = lateStored()?.token;
  assert.match(oldToken ?? '', /^\d+\|\S{40,}$/);
  secrets.add(oldToken);
  assert.equal((await apps(oldToken)).status, 200);
  assert.equal((await lateApps()).code, 0, 'the CLI works with the password-only token');

  // 2. Two-factor enabled through Fortify but NOT confirmed: the token still works.
  const setup = await startTwoFactor(late);
  secrets.add(setup.secretKey);
  assert.equal((await apps(oldToken)).status, 200, 'enabling (without confirming) 2FA does not revoke the CLI token');
  assert.equal((await lateApps()).code, 0);

  // 3. A wrong confirmation code: Fortify refuses it (422), 2FA stays unconfirmed, the token still works.
  const wrong = setup.codes.wrong();
  secrets.add(wrong);
  const refused = await setup.confirm(wrong);
  assert.equal(refused.status, 422, `a wrong confirmation code is refused: ${refused.status}`);
  assert.equal((await apps(oldToken)).status, 200, 'a failed confirmation does not revoke the CLI token');
  assert.equal((await lateApps()).code, 0);

  // 4. A valid TOTP code confirms 2FA: the old CLI token is revoked on Core.
  const confirmCode = await setup.codes.next();
  secrets.add(confirmCode);
  const confirmed = await setup.confirm(confirmCode);
  assert.ok([200, 204].includes(confirmed.status), `2FA is confirmed: ${confirmed.status}`);
  for (const code of await setup.recoveryCodes()) secrets.add(code);
  assert.equal((await apps(oldToken)).status, 401, 'confirming 2FA revokes the existing CLI token');
  const revoked = await lateApps();
  assert.equal(revoked.code, 1);
  assert.match(revoked.stderr, /\(HTTP 401/);
  assert.match(revoked.stderr, /Your login expired or was revoked\. Run: mozia login/);

  // 5. A password-only CLI login is now refused (TWO_FACTOR_REQUIRED): nothing new stored.
  await budget(1);
  const passwordOnly = await run(login([], late.email), { input: `${late.password}\n`, dir });
  assert.equal(passwordOnly.code, 1);
  assert.match(passwordOnly.stderr, /two-factor authentication/);
  assert.match(passwordOnly.stderr, /second line/);
  assert.equal(lateStored()?.token, oldToken, 'a refused login leaves the stored (revoked) token as it was');

  // 6. With a TOTP code the login succeeds: a new token that works; the old one stays revoked.
  await budget(2);
  const code = await setup.codes.next();
  secrets.add(code);
  const again = await run(login([], late.email), { input: `${late.password}\n${code}\n`, dir });
  assert.equal(again.code, 0, again.stderr);
  const newToken = lateStored()?.token;
  assert.match(newToken ?? '', /^\d+\|\S{40,}$/);
  secrets.add(newToken);
  assert.notEqual(newToken, oldToken);
  assert.equal((await apps(newToken)).status, 200);
  assert.equal((await apps(oldToken)).status, 401);
  assert.equal((await lateApps()).code, 0);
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

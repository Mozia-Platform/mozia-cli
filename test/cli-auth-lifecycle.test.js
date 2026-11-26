// The CLI token lifecycle of CLI-TOKEN-CONTRACT-03: two-factor login (masked terminal prompt,
// recovery code, two-line stdin), codes kept out of argv and every output, the token's
// expiry stored with it, expired or revoked tokens explained, and logout revoking the token
// on the server before removing it locally (with a fallback for servers that cannot).
//
// The only thing mocked is Core: a local stub records every request. Config is redirected
// with MOZIA_CONFIG_DIR into a mkdtemp directory removed at the end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const PTY = join(ROOT, 'test', 'helpers', 'pty-run.py');
const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-auth-'));
let n = 0;
const freshDir = () => join(SCRATCH, `cfg-${++n}`);

const TOKEN = '9|Wb7nQ2xLr5TkM8cVp3HyD6sJf0gEa4uZo1iNqR9t2u3v4w5x';
const OLD_TOKEN = '8|Oo1dToKeNoLdToKeNoLdToKeNoLdToKeN0a1b2c3d4e5f6g7';
const PASSWORD = 'Correct-Horse-9';
const CODE = '482913';
const WRONG_CODE = '000111';
const RECOVERY = 'Xk3pQ9rLmT-a8BvC2nWzY';
const EXPIRES = '2099-01-31T12:00:00Z';
const SECRETS = [PASSWORD, CODE, WRONG_CODE, RECOVERY, TOKEN, TOKEN.split('|')[1]];
// import() takes a URL: a bare `C:\...` path is read as the scheme `c:` on Windows.
const { redact, registerSecret } = await import(pathToFileURL(join(ROOT, 'test', '.units', 'redact.js')).href);
const NO_TERMINAL_SKIP = process.platform === 'win32' && 'needs a POSIX pseudo-terminal (Python pty is Unix-only)';

function run(args, { dir, env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENTRY, ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: dir, NO_COLOR: '1', MOZIA_EMAIL: '', MOZIA_PASSWORD: '', MOZIA_DEBUG: '', ...env },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    if (input !== undefined) { child.stdin.write(input); child.stdin.end(); }
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

// Runs the CLI on a pseudo-terminal and answers its prompts in order ([prompt text, answer]).
function runOnTerminal(args, script, { dir }) {
  return new Promise((resolve) => {
    const child = spawn('python3', [PTY, '--script', JSON.stringify(script), process.execPath, ENTRY, ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: dir, NO_COLOR: '1', MOZIA_EMAIL: '', MOZIA_PASSWORD: '', MOZIA_DEBUG: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', (code) => resolve({ code, text }));
  });
}

// A stub Core. `routes` maps "METHOD /path" to [status, body, headers?] or a function of the request.
async function core(routes = {}, fallback = [200, { success: true, data: [] }]) {
  const requests = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const [pathname] = req.url.split('?');
      const entry = { method: req.method, path: pathname, body: raw ? JSON.parse(raw) : undefined, headers: req.headers };
      requests.push(entry);
      let reply = routes[`${req.method} ${pathname}`] ?? fallback;
      if (typeof reply === 'function') reply = reply(entry);
      const [status, body, headers = {}] = reply;
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  srv.unref(); // a failed assertion before close() must not keep the test file alive
  return { url: `http://127.0.0.1:${srv.address().port}`, requests, close: () => srv.close() };
}

const success = (extra = {}) => [200, { success: true, data: { token: TOKEN, token_type: 'Bearer', expires_at: EXPIRES, user: { id: 1, name: 'Dev', email: 'dev@example.com' }, ...extra } }];
const TWO_FACTOR_REQUIRED = [401, { success: false, code: 'TWO_FACTOR_REQUIRED', message: 'Two-factor authentication code required.' }];
const invalid = (field, message) => [422, { success: false, code: 'VALIDATION_ERROR', message: 'Validation failed.', errors: { [field]: [message] } }];

// Core with confirmed 2FA on the account, as the contract describes POST /api/cli/token.
function twoFactorAccount(overrides = {}) {
  return (req) => {
    const { password, code, recovery_code: recovery } = req.body ?? {};
    if (password !== PASSWORD) return invalid('email', 'The provided credentials are incorrect.');
    if (code !== undefined && recovery !== undefined) return invalid('code', 'Send a code or a recovery code, not both.');
    if (code !== undefined) return code === CODE ? (overrides.success ?? success()) : (overrides.badCode ?? invalid('code', 'The provided two factor authentication code was invalid.'));
    if (recovery !== undefined) return recovery === RECOVERY ? success() : invalid('recovery_code', 'The provided two factor recovery code was invalid.');
    return TWO_FACTOR_REQUIRED;
  };
}

function seed(dir, cfg) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg), { mode: 0o600 });
}
const stored = (dir) => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
const tokenRequests = (s) => s.requests.filter((r) => r.method === 'POST' && r.path === '/api/cli/token');
const noSecrets = (text, label = 'output') => {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${label} must not contain ${secret.slice(0, 3)}…: ${text}`);
};
const noStack = (r) => assert.doesNotMatch(r.stdout + r.stderr, /^\s+at .+[:(]/m, 'no stack trace');

// ---------------------------------------------------------------------------------------
// Two-factor login on a terminal

test('2FA on a terminal: TWO_FACTOR_REQUIRED leads to a masked code prompt, then the token is stored', { skip: NO_TERMINAL_SKIP }, async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const out = await runOnTerminal(['login', '--server', s.url, '--email', 'dev@example.com'],
    [['Password', `${PASSWORD}\r`], ['Two-factor code', `${CODE}\r`]], { dir });
  s.close();
  assert.equal(out.code, 0, out.text);
  assert.match(out.text, /Two-factor code/);
  assert.match(out.text, /\*{6}/, 'the code prompt shows a mask while typing');
  noSecrets(out.text, 'terminal output');
  const sent = tokenRequests(s);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].body, { email: 'dev@example.com', password: PASSWORD }, 'the first attempt carries no code');
  assert.deepEqual(sent[1].body, { email: 'dev@example.com', password: PASSWORD, code: CODE });
  assert.deepEqual(stored(dir), { serverURL: s.url, token: TOKEN, tokenExpiresAt: EXPIRES });
});

test('2FA on a terminal: Enter at the code prompt switches to a masked recovery-code prompt', { skip: NO_TERMINAL_SKIP }, async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const out = await runOnTerminal(['login', '--server', s.url, '--email', 'dev@example.com'],
    [['Password', `${PASSWORD}\r`], ['Two-factor code', '\r'], ['Recovery code', `${RECOVERY}\r`]], { dir });
  s.close();
  assert.equal(out.code, 0, out.text);
  assert.match(out.text, /Recovery code/);
  noSecrets(out.text, 'terminal output');
  const sent = tokenRequests(s);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].body, { email: 'dev@example.com', password: PASSWORD, recovery_code: RECOVERY });
  assert.equal(stored(dir).token, TOKEN);
});

test('2FA on a terminal with --recovery-code asks for the recovery code directly; a wrong one stores nothing', { skip: NO_TERMINAL_SKIP }, async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const out = await runOnTerminal(['login', '--server', s.url, '--email', 'dev@example.com', '--recovery-code'],
    [['Password', `${PASSWORD}\r`], ['Recovery code', 'Zz9zZz9zZz-Yy8yYy8yYy\r']], { dir });
  s.close();
  assert.equal(out.code, 1, out.text);
  assert.doesNotMatch(out.text, /Two-factor code/);
  assert.match(out.text, /recovery_code: The provided two factor recovery code was invalid\./);
  assert.ok(!out.text.includes('Zz9zZz9zZz-Yy8yYy8yYy'), 'the typed recovery code is not echoed');
  assert.equal(existsSync(join(dir, 'config.json')), false, 'nothing is stored after a refused code');
});

// ---------------------------------------------------------------------------------------
// Two-factor login without a terminal: --password-stdin, line 1 password, line 2 code

test('2FA with --password-stdin: line 2 is the code, sent only after Core asks for it', async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: `${PASSWORD}\n${CODE}\n` });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  noSecrets(r.stdout + r.stderr);
  const sent = tokenRequests(s);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].body, { email: 'dev@example.com', password: PASSWORD });
  assert.deepEqual(sent[1].body, { email: 'dev@example.com', password: PASSWORD, code: CODE });
  assert.deepEqual(stored(dir), { serverURL: s.url, token: TOKEN, tokenExpiresAt: EXPIRES });
  assert.match(r.stdout, /Logged in as dev@example\.com/);
  assert.match(r.stdout, /expires 2099-01-31T12:00:00\.000Z/);
});

test('2FA with --password-stdin --recovery-code: line 2 is sent as the recovery code', async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin', '--recovery-code'], { dir, input: `${PASSWORD}\r\n${RECOVERY}\r\n` });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  noSecrets(r.stdout + r.stderr);
  assert.deepEqual(tokenRequests(s)[1].body, { email: 'dev@example.com', password: PASSWORD, recovery_code: RECOVERY });
  assert.equal(stored(dir).token, TOKEN);
});

test('2FA: a wrong code is a clear refusal, exit 1, and the previous login is kept untouched', async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: OLD_TOKEN, tokenExpiresAt: EXPIRES });
  const before = readFileSync(join(dir, 'config.json'), 'utf8');
  const r = await run(['login', '--email', 'dev@example.com', '--password-stdin'], { dir, input: `${PASSWORD}\n${WRONG_CODE}\n` });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Validation failed\. \(HTTP 422, VALIDATION_ERROR\)/);
  assert.match(r.stderr, /code: The provided two factor authentication code was invalid\./);
  noSecrets(r.stdout + r.stderr);
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), before, 'nothing is stored after a refused code');
  assert.deepEqual(readdirSync(dir), ['config.json']);
});

test('2FA: a wrong recovery code is refused, exit 1, nothing stored', async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin', '--recovery-code'], { dir, input: `${PASSWORD}\nAa1aAa1aAa-Bb2bBb2bBb\n` });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /recovery_code: The provided two factor recovery code was invalid\./);
  assert.ok(!(r.stdout + r.stderr).includes('Aa1aAa1aAa-Bb2bBb2bBb'));
  assert.equal(existsSync(join(dir, 'config.json')), false);
});

test('2FA required but no second line and no terminal: one request, a clear message, nothing stored', async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: `${PASSWORD}\n` });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /two-factor/i);
  assert.match(r.stderr, /second line/);
  assert.match(r.stderr, /--recovery-code/);
  assert.equal(tokenRequests(s).length, 1);
  assert.equal(existsSync(join(dir, 'config.json')), false);
  noStack(r);
});

test('2FA required with MOZIA_PASSWORD and no terminal: refuses and points at --password-stdin', async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url], { dir, env: { MOZIA_EMAIL: 'dev@example.com', MOZIA_PASSWORD: PASSWORD } });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--password-stdin/);
  assert.equal(tokenRequests(s).length, 1);
  assert.equal(existsSync(join(dir, 'config.json')), false);
});

test('2FA: a code that is not 6 digits is refused locally, before it is sent', async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: `${PASSWORD}\n12ab56\n` });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /6 digits/);
  assert.ok(!r.stderr.includes('12ab56'));
  assert.equal(tokenRequests(s).length, 1, 'the malformed code never left the machine');
});

test('a code given to an account without 2FA is never sent: one request with email and password only', async () => {
  const s = await core({ 'POST /api/cli/token': success() });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: `${PASSWORD}\n${CODE}\n` });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(tokenRequests(s).length, 1);
  assert.deepEqual(tokenRequests(s)[0].body, { email: 'dev@example.com', password: PASSWORD });
});

test('codes have no command-line flag: --code and --totp are unknown options and echo nothing', async () => {
  const dir = freshDir();
  for (const flag of ['--code', '--totp', '--otp']) {
    const r = await run(['login', '--server', 'http://127.0.0.1:9', '--email', 'a@example.com', flag, CODE], { dir });
    assert.notEqual(r.code, 0, flag);
    assert.match(r.stderr, /unknown option/, flag);
    assert.ok(!(r.stdout + r.stderr).includes(CODE), `${flag}: the value is not echoed`);
  }
  const help = await run(['login', '--help'], { dir });
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--recovery-code/);
  assert.match(help.stdout, /second line/);
  assert.doesNotMatch(help.stdout, /--code\b|--totp|--otp/);
});

test('a server that echoes the code or recovery code back has it redacted, also with MOZIA_DEBUG', async () => {
  const echo = (req) => {
    const value = req.body.code ?? req.body.recovery_code;
    if (value === undefined) return TWO_FACTOR_REQUIRED;
    return [422, { success: false, code: 'VALIDATION_ERROR', message: `Code ${value} rejected for "code":"${value}"`, errors: { code: [`${value} is not valid`] } }];
  };
  const s = await core({ 'POST /api/cli/token': echo });
  for (const [extra, secret] of [[[], CODE], [['--recovery-code'], RECOVERY]]) {
    const dir = freshDir();
    const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin', ...extra], { dir, input: `${PASSWORD}\n${secret}\n`, env: { MOZIA_DEBUG: '1' } });
    assert.equal(r.code, 1);
    assert.ok(!(r.stdout + r.stderr).includes(secret), r.stderr);
    assert.match(r.stderr, /\[redacted\]/);
  }
  s.close();
});

test('a 429 on the code step gives Retry-After and stores nothing', async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount({ success: [429, { success: false, code: 'RATE_LIMIT', message: 'Too many attempts.' }, { 'Retry-After': '37' }] }) });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: `${PASSWORD}\n${CODE}\n` });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Too many attempts\. \(HTTP 429, RATE_LIMIT\)/);
  assert.match(r.stderr, /Try again in 37 seconds\./);
  assert.equal(existsSync(join(dir, 'config.json')), false);
});

test('a 429 with an HTTP-date Retry-After names the time', async () => {
  const when = 'Wed, 21 Oct 2099 07:28:00 GMT';
  const s = await core({ 'POST /api/cli/token': [429, { success: false, code: 'RATE_LIMIT', message: 'Too many attempts.' }, { 'Retry-After': when }] });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: 'pw\n' });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Try again after 2099-10-21T07:28:00\.000Z\./);
});

test('--password-stdin with more than two lines is refused before anything is sent', async () => {
  const s = await core({ 'POST /api/cli/token': twoFactorAccount() });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: `${PASSWORD}\n${CODE}\nextra\n` });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /more than two lines/);
  assert.equal(s.requests.length, 0);
  noSecrets(r.stdout + r.stderr);
});

test('redaction: a registered code, an echoed request body and a recovery-code shape; field reasons stay readable', () => {
  registerSecret('731904');
  assert.equal(redact('the code 731904 was used'), 'the code [redacted] was used');
  assert.equal(redact('{"email":"a@b.c","password":"pw-x","code":"555123","recovery_code":"r"}'),
    '{"email":"a@b.c","password":"[redacted]","code":"[redacted]","recovery_code":"[redacted]"}');
  assert.equal(redact('used Qw3rTy9uIo-Pa5sDf7gHj already'), 'used [redacted code] already');
  // The per-field reason Core sends must stay readable: only values are removed, not prose.
  assert.equal(redact('  code: The provided two factor authentication code was invalid.'), '  code: The provided two factor authentication code was invalid.');
  assert.equal(redact('  recovery_code: The provided two factor recovery code was invalid.'), '  recovery_code: The provided two factor recovery code was invalid.');
});

// ---------------------------------------------------------------------------------------
// Token expiry

test('login and logout help say Mozia Core 1.0.0 and later expire and revoke CLI tokens', async () => {
  for (const command of ['login', 'logout']) {
    const r = await run([command, '--help'], { dir: freshDir() });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Mozia Core 1\.0\.0 and later/);
    // Core 1.0.0 issues CLI tokens with an expiry (30 days by default) and revokes them on logout.
    assert.doesNotMatch(r.stdout, /Core 1\.0 tokens do not expire|cannot be revoked|Mozia Core 1\.0, which has no revoke endpoint/);
  }
});

test('login without expires_at (an older server) stores no expiry and says the token does not expire', async () => {
  const s = await core({ 'POST /api/cli/token': [200, { success: true, data: { token: TOKEN, user: { id: 1, name: 'Dev', email: 'dev@example.com' } } }] });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: 'pw\n' });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stored(dir), { serverURL: s.url, token: TOKEN });
  assert.match(r.stdout, /does not expire/);
});

test('login ignores an expires_at that is not a date, rather than storing it', async () => {
  const s = await core({ 'POST /api/cli/token': success({ expires_at: 'tomorrow-ish' }) });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: 'pw\n' });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stored(dir), { serverURL: s.url, token: TOKEN });
});

test('config show reports the expiry (not secret) and whether it has passed; set-server keeps it with the token', async () => {
  const dir = freshDir();
  seed(dir, { serverURL: 'https://a.example', token: TOKEN, tokenExpiresAt: '2020-01-01T00:00:00Z' });
  const r = await run(['config', 'show'], { dir });
  assert.equal(r.code, 0, r.stderr);
  const shown = JSON.parse(r.stdout);
  assert.equal(shown.tokenExpiresAt, '2020-01-01T00:00:00Z');
  assert.equal(shown.tokenExpired, true);
  noSecrets(r.stdout);
  const same = await run(['config', 'set-server', 'https://a.example'], { dir });
  assert.equal(same.code, 0, same.stderr);
  assert.deepEqual(stored(dir), { serverURL: 'https://a.example', token: TOKEN, tokenExpiresAt: '2020-01-01T00:00:00Z' });
  const other = await run(['config', 'set-server', 'https://b.example'], { dir });
  assert.equal(other.code, 0, other.stderr);
  assert.deepEqual(stored(dir), { serverURL: 'https://b.example' }, 'the expiry goes with the token');
});

test('a stored token past its expiry: a local warning, then Core\'s 401 is explained without the token', async () => {
  const s = await core({}, [401, { success: false, message: 'Unauthenticated.', code: 'UNAUTHENTICATED' }]);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN, tokenExpiresAt: '2020-01-01T00:00:00Z' });
  const r = await run(['apps', 'list'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Warning: your login expired at 2020-01-01T00:00:00\.000Z\. Run: mozia login/);
  assert.match(r.stderr, /Your login expired or was revoked\. Run: mozia login/);
  noSecrets(r.stdout + r.stderr);
  noStack(r);
});

test('an unexpired stored token gives no expiry warning', async () => {
  const s = await core({}, [200, { success: true, data: [], meta: { total: 0, limit: 20, skip: 0 } }]);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN, tokenExpiresAt: EXPIRES });
  const r = await run(['apps', 'list'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /expired/);
});

test('a revoked token (401 on any command) says the login expired or was revoked, exit 1', async () => {
  const s = await core({}, [401, { success: false, message: 'Unauthenticated.', code: 'UNAUTHENTICATED' }]);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN, tokenExpiresAt: EXPIRES });
  const r = await run(['collections', 'list', '--app', '1'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Your login expired or was revoked\. Run: mozia login/);
  assert.doesNotMatch(r.stderr, /Warning: your login expired at/, 'no local expiry warning for a token that has not expired');
  noSecrets(r.stdout + r.stderr);
});

// ---------------------------------------------------------------------------------------
// Logout: revoke on the server first, then remove locally

test('logout revokes the token with DELETE /api/cli/token, then removes it locally', async () => {
  let fileAtRevoke;
  const dir = freshDir();
  const s = await core({ 'DELETE /api/cli/token': () => { fileAtRevoke = readFileSync(join(dir, 'config.json'), 'utf8'); return [200, { success: true, message: 'CLI token revoked.' }]; } });
  seed(dir, { serverURL: s.url, token: TOKEN, tokenExpiresAt: EXPIRES });
  const r = await run(['logout'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests.length, 1);
  assert.equal(s.requests[0].method, 'DELETE');
  assert.equal(s.requests[0].path, '/api/cli/token');
  assert.equal(s.requests[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(fileAtRevoke.includes(TOKEN), 'the server is asked first, while the token is still stored');
  assert.deepEqual(stored(dir), { serverURL: s.url });
  assert.deepEqual(readdirSync(dir), ['config.json']);
  assert.match(r.stdout, /revoked on the server/);
  assert.doesNotMatch(r.stdout + r.stderr, /not revoked/);
  noSecrets(r.stdout + r.stderr);
});

for (const status of [404, 405]) {
  test(`logout against an older Core (DELETE answers ${status}) removes the token locally and says it was not revoked`, async () => {
    const s = await core({}, [status, { success: false, message: status === 404 ? 'Not found.' : 'Method not allowed.' }]);
    const dir = freshDir();
    seed(dir, { serverURL: s.url, token: TOKEN });
    const r = await run(['logout'], { dir });
    s.close();
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(stored(dir), { serverURL: s.url });
    assert.match(r.stdout + r.stderr, /not revoked on the server/);
    assert.match(r.stdout + r.stderr, /cannot revoke CLI tokens/);
    // Core 1.0.0 and later have the revoke endpoint: only an older server lacks it.
    assert.match(r.stdout + r.stderr, /Mozia Core 1\.0\.0 and later have one/);
    assert.doesNotMatch(r.stdout + r.stderr, /Mozia Core 1\.0 has no endpoint/);
    assert.match(r.stdout + r.stderr, /mozia login/);
    noSecrets(r.stdout + r.stderr);
  });
}

test('logout when the server is unreachable removes the token locally and says it was not revoked', async () => {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  const dir = freshDir();
  seed(dir, { serverURL: `http://127.0.0.1:${port}`, token: TOKEN });
  const r = await run(['logout'], { dir });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stored(dir), { serverURL: `http://127.0.0.1:${port}` });
  assert.match(r.stderr, /Cannot reach the Mozia server/);
  assert.match(r.stdout + r.stderr, /not revoked on the server/);
  noSecrets(r.stdout + r.stderr);
  noStack(r);
});

test('logout with a token Core no longer accepts (401) removes it and says it had already expired or been revoked', async () => {
  const s = await core({ 'DELETE /api/cli/token': [401, { success: false, message: 'Unauthenticated.', code: 'UNAUTHENTICATED' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN, tokenExpiresAt: EXPIRES });
  const r = await run(['logout'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stored(dir), { serverURL: s.url });
  assert.match(r.stdout, /already expired or been revoked/);
});

test('logout: a server error that echoes the token is redacted, and the token is still removed locally', async () => {
  const s = await core({ 'DELETE /api/cli/token': (req) => [500, { success: false, message: `boom ${req.headers.authorization}`, code: 'SERVER_ERROR' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['logout'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stored(dir), { serverURL: s.url });
  assert.match(r.stdout + r.stderr, /not revoked on the server/);
  noSecrets(r.stdout + r.stderr);
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-auth-')) {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

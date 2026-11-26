// Live suite: every CLI command against a real Mozia Core 1.0.0 (PostgreSQL), as a child
// process, the way a user runs it. Not part of `npm test`; run with `npm run test:live`.
//
//   MOZIA_LIVE_URL       base URL of a disposable Core instance (required)
//   MOZIA_LIVE_EMAIL     dashboard account email  } or MOZIA_LIVE_REGISTER=1 to register a
//   MOZIA_LIVE_PASSWORD  dashboard account password } throwaway account (registration must be
//                                                     enabled; never point this at a real server)
//   MOZIA_CLI_BIN        the `mozia` executable to test (default: node dist/index.js), e.g.
//                        the binary of a clean `npm install -g` of the packed tarball
//   MOZIA_LIVE_CLI_CONTRACT=03  the Core under test implements CLI-TOKEN-CONTRACT-03 (CLI
//                        tokens carry expires_at, DELETE /api/cli/token revokes; Mozia Core
//                        1.0.0 and later do); unset, the suite expects an older server
//                        without that contract (no expiry, no revoke endpoint)
//
// Two-factor login is covered by test/live/cli-2fa.live.test.mjs (contract 03 only).
//
// It creates an app, collections, records and keys on that instance. Core's CLI login is
// throttled to 5 per minute per client; this suite logs in 4 times.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE = (process.env.MOZIA_LIVE_URL ?? '').replace(/\/+$/, '');
if (!BASE) {
  console.error('MOZIA_LIVE_URL is not set: the live suite needs a disposable Core instance.');
  process.exit(1);
}
const BIN = process.env.MOZIA_CLI_BIN ? [process.env.MOZIA_CLI_BIN] : [process.execPath, join(ROOT, 'dist', 'index.js')];
const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-live-'));
const CONFIG_DIR = join(SCRATCH, '.mozia');
const POSIX = process.platform !== 'win32';

function run(args, { input, env = {}, dir = CONFIG_DIR } = {}) {
  return new Promise((resolve) => {
    const child = spawn(BIN[0], [...BIN.slice(1), ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: dir, NO_COLOR: '1', MOZIA_EMAIL: '', MOZIA_PASSWORD: '', ...env },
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
      // One line per command in the log, without secrets: the token never reaches stdout.
      console.log(`# mozia ${args.join(' ')} -> exit ${code}`);
      resolve({ code, stdout, stderr });
    });
  });
}

// Registers a throwaway dashboard account through the web routes (as live-env/provision.mjs).
async function register() {
  const cookies = {};
  const jar = () => Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  const absorb = (res) => {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [kv] = c.split(';'); const i = kv.indexOf('=');
      cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
  };
  absorb(await fetch(`${BASE}/login`, { headers: { Accept: 'text/html' } }));
  const tag = `${Date.now()}${Math.random().toString(16).slice(2, 6)}`;
  const email = `cli-live-${tag}@example.com`;
  const password = `Live-${tag}-pw!`;
  const res = await fetch(`${BASE}/register`, {
    method: 'POST', redirect: 'manual',
    headers: {
      Accept: 'application/json', 'Content-Type': 'application/json', Referer: `${BASE}/`, Cookie: jar(),
      'X-XSRF-TOKEN': decodeURIComponent(cookies['XSRF-TOKEN'] ?? ''),
    },
    body: JSON.stringify({ name: 'CLI Live', email, password, password_confirmation: password }),
  });
  if (![200, 201, 204, 302].includes(res.status)) throw new Error(`register -> ${res.status}`);
  return { email, password };
}

const creds = process.env.MOZIA_LIVE_EMAIL
  ? { email: process.env.MOZIA_LIVE_EMAIL, password: process.env.MOZIA_LIVE_PASSWORD ?? '' }
  : process.env.MOZIA_LIVE_REGISTER === '1' ? await register() : null;
if (!creds) {
  console.error('Set MOZIA_LIVE_EMAIL/MOZIA_LIVE_PASSWORD, or MOZIA_LIVE_REGISTER=1 on a throwaway instance.');
  process.exit(1);
}

const CONTRACT_03 = process.env.MOZIA_LIVE_CLI_CONTRACT === '03';
const storedToken = () => JSON.parse(readFileSync(join(CONFIG_DIR, 'config.json'), 'utf8')).token;
const storedExpiry = () => JSON.parse(readFileSync(join(CONFIG_DIR, 'config.json'), 'utf8')).tokenExpiresAt;
const mode = (p) => (statSync(p).mode & 0o777).toString(8).padStart(4, '0');
const noStack = (r) => assert.doesNotMatch(r.stdout + r.stderr, /^\s+at .+[:(]/m);
const state = {};

test('login --password-stdin against Core: token stored 0600 in a 0700 directory, never printed', async () => {
  const old = process.umask(0o022);
  let r;
  try {
    r = await run(['login', '--server', BASE, '--email', creds.email, '--password-stdin'], { input: `${creds.password}\n` });
  } finally {
    process.umask(old);
  }
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`Logged in as ${creds.email.replace(/[.+]/g, '\\$&')}`));
  state.token = storedToken();
  assert.match(state.token, /^\d+\|\S{40,}$/, 'Core issues a Sanctum personal access token');
  assert.ok(!(r.stdout + r.stderr).includes(state.token));
  if (CONTRACT_03) {
    const expires = Date.parse(storedExpiry());
    assert.ok(expires > Date.now() + 3600_000 && expires < Date.now() + 400 * 86400_000, `a finite expiry is stored: ${storedExpiry()}`);
    assert.match(r.stdout, /The token expires /);
  } else {
    assert.equal(storedExpiry(), undefined, 'Core 1.0 sets no expiry');
    assert.match(r.stdout, /does not expire/);
  }
  if (POSIX) {
    assert.equal(mode(CONFIG_DIR), '0700');
    assert.equal(mode(join(CONFIG_DIR, 'config.json')), '0600');
  }
});

test('config show: server stored, token redacted', async () => {
  const r = await run(['config', 'show']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).serverURL, BASE);
  assert.match(r.stdout, /<redacted: \d+ characters>/);
  assert.ok(!r.stdout.includes(state.token.split('|')[1].slice(0, 6)));
});

test('login with a wrong password: Core 422, exit 1, stored token unchanged', async () => {
  const r = await run(['login', '--email', creds.email, '--password-stdin'], { input: 'definitely-wrong\n' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Validation failed\. \(HTTP 422, VALIDATION_ERROR\)/);
  assert.match(r.stderr, /email: The provided credentials are incorrect\./);
  assert.equal(storedToken(), state.token);
});

test('apps create --template blog, then apps list shows it', async () => {
  const name = `CLI Live ${Date.now()}`;
  const c = await run(['apps', 'create', '--name', name, '--description', 'live suite', '--template', 'blog']);
  assert.equal(c.code, 0, c.stderr);
  state.appId = Number(c.stdout.match(/\(id: (\d+)\)/)[1]);
  assert.ok(state.appId > 0);
  assert.match(c.stdout, /posts/);
  assert.match(c.stdout, /comments/);
  const l = await run(['apps', 'list', '--limit', '100']);
  assert.equal(l.code, 0, l.stderr);
  assert.ok(l.stdout.includes(name));
  assert.match(l.stdout, /Total: \d+/);
});

test('collections create and list (both permission maps shown)', async () => {
  const c = await run(['collections', 'create', '--app', String(state.appId), '--name', 'notes', '--description', 'live']);
  assert.equal(c.code, 0, c.stderr);
  state.collectionId = Number(c.stdout.match(/\(id: (\d+)\)/)[1]);
  assert.match(c.stdout, /No caller can reach its records yet/);
  const l = await run(['collections', 'list', '--app', String(state.appId)]);
  assert.equal(l.code, 0, l.stderr);
  assert.match(l.stdout, /notes/);
  assert.match(l.stdout, /posts/);
  assert.match(l.stdout, /Total: 3/);
});

test('collections permissions: show, --app-user, --public-read --yes, revoke both', async () => {
  const p = (...extra) => ['collections', 'permissions', '--app', String(state.appId), '--collection', String(state.collectionId), ...extra];
  let r = await run(p());
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /app users:\s+none/);
  assert.match(r.stdout, /public key:\s+none/);

  r = await run(p('--app-user', 'create,read'));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /app users:\s+create,read|app users:\s+read,create/);

  r = await run(p('--public-read', '--yes'));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /public key:\s+read/);

  r = await run(p('--public-read'));
  assert.equal(r.code, 1, 'no terminal, no --yes: refused');
  assert.match(r.stderr, /no terminal to ask on/);

  r = await run(p('--revoke-public', '--revoke-app-user'));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /app users:\s+none/);
  assert.match(r.stdout, /public key:\s+none/);

  r = await run(p('--app-user', 'create,read,update,delete'));
  assert.equal(r.code, 0, r.stderr);
});

test('records create, then query with where, order, includeTotal=false and a cursor walk', async () => {
  for (const title of ['alpha', 'bravo', 'charlie']) {
    const r = await run(['records', 'create', '-a', String(state.appId), '-c', String(state.collectionId), '-d', JSON.stringify({ title, n: title.length })]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).data.title, title);
  }

  let q = await run(['records', 'query', '-a', String(state.appId), '-c', String(state.collectionId), '-w', '{"title":"bravo"}']);
  assert.equal(q.code, 0, q.stderr);
  assert.match(q.stdout, /"bravo"/);
  assert.doesNotMatch(q.stdout, /"alpha"/);
  assert.match(q.stdout, /Total: 1/);

  q = await run(['records', 'query', '-a', String(state.appId), '-c', String(state.collectionId), '-l', '1', '-o', '-id', '--include-total', 'false']);
  assert.equal(q.code, 0, q.stderr);
  assert.match(q.stdout, /"charlie"/);
  assert.match(q.stdout, /Total: -/);
  const next = q.stdout.match(/Next cursor: (\S+)/)?.[1];
  assert.ok(next && next !== '-', 'the first keyset page carries a next cursor');

  q = await run(['records', 'query', '-a', String(state.appId), '-c', String(state.collectionId), '-l', '1', '-o', '-id', '--cursor', next, '--cursor-direction', 'after']);
  assert.equal(q.code, 0, q.stderr);
  assert.match(q.stdout, /"bravo"/);
});

test('records create --data must be an object (refused locally); Core still validates', async () => {
  const r = await run(['records', 'create', '-a', String(state.appId), '-c', String(state.collectionId), '-d', '[1]']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /must be a JSON object/);
});

test('keys create (client, rest, master) with type-aware hints, and keys list', async () => {
  const c = await run(['keys', 'create', '-a', String(state.appId), '-t', 'client_key']);
  assert.equal(c.code, 0, c.stderr);
  assert.match(c.stdout, /Raw key: mz_client_/);
  assert.match(c.stdout, /Public client key/);
  const rest = await run(['keys', 'create', '-a', String(state.appId), '-t', 'rest_api_key', '-e', '2099-01-01T00:00:00Z']);
  assert.equal(rest.code, 0, rest.stderr);
  assert.match(rest.stdout, /Secret server key/);
  const bad = await run(['keys', 'create', '-a', String(state.appId), '-t', 'not_a_type']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /HTTP 422, VALIDATION_ERROR/);
  const l = await run(['keys', 'list', '-a', String(state.appId), '--include-revoked']);
  assert.equal(l.code, 0, l.stderr);
  assert.match(l.stdout, /client_key/);
  assert.match(l.stdout, /rest_api_key/);
  assert.doesNotMatch(l.stdout, /mz_client_[A-Za-z0-9]{40}/, 'list shows masked keys only');
});

test('push send: Core 1.0 answers 501 PUSH_UNAVAILABLE, the CLI says so and exits 1', async () => {
  const r = await run(['push', 'send', '-a', String(state.appId), '-t', 'Hi', '-b', 'There', '-u', '1']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Push delivery is not available in Mozia Core 1\.0\. No notification was queued\. \(HTTP 501, PUSH_UNAVAILABLE\)/);
  assert.match(r.stderr, /not available on this Mozia server/);
  noStack(r);
});

test('functions deploy -p <absolute>: Core 1.0 answers 503 CLOUD_CODE_DISABLED, exit 1', async () => {
  const fnDir = join(SCRATCH, 'functions');
  mkdirSync(fnDir, { recursive: true });
  writeFileSync(join(fnDir, 'hello.php'), '<?php\nreturn ["ok" => true];\n');
  const r = await run(['functions', 'deploy', '-a', String(state.appId), '-p', fnDir]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Failed hello/);
  assert.match(r.stderr, /Cloud Code execution is disabled until an isolated runtime is available\. \(HTTP 503, CLOUD_CODE_DISABLED\)/);
  noStack(r);
});

test('help for push and functions warns they are unavailable on Core 1.0', async () => {
  for (const argv of [['push', 'send', '--help'], ['functions', 'deploy', '--help']]) {
    const r = await run(argv);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /not available on Mozia Core 1\.0/);
  }
});

test('the audit probe is refused before it reaches Core', async () => {
  const r = await run(['records', 'create', '-a', `${state.appId}/../../apps/9/collections/3`, '-c', '1', '-d', '{"x":1}']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--app must be a positive whole number/);
});

test('another developer\'s app id: Core refuses (403/404), exit 1', async () => {
  const r = await run(['collections', 'list', '--app', '999999']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /HTTP (403|404)/);
});

test('an invalid stored token: Core 401 UNAUTHENTICATED, "Run: mozia login", token not printed', async () => {
  const dir = join(SCRATCH, 'bad-token');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ serverURL: BASE, token: '999999|notarealtokennotarealtokennotarealtoken00' }), { mode: 0o600 });
  const r = await run(['apps', 'list'], { dir });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /\(HTTP 401/);
  assert.match(r.stderr, /Your login expired or was revoked\. Run: mozia login/);
  assert.ok(!r.stderr.includes('notarealtoken'));
});

test('an unreachable server: one line, exit 3', async () => {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  const dir = join(SCRATCH, 'unreachable');
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ serverURL: `http://127.0.0.1:${port}`, token: state.token }), { mode: 0o600 });
  const r = await run(['apps', 'list'], { dir });
  assert.equal(r.code, 3);
  assert.equal(r.stderr.trim(), `Cannot reach the Mozia server at http://127.0.0.1:${port}: connection refused (ECONNREFUSED).`);
});

const logoutTitle = CONTRACT_03
  ? 'logout revokes the token on Core (DELETE /api/cli/token), then removes it locally; the old token gets 401'
  : 'logout removes the token locally; Core still accepts it (no revoke endpoint) until the next login replaces it';
test(logoutTitle, async () => {
  const r = await run(['logout']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(storedToken(), undefined);
  assert.equal(JSON.parse(readFileSync(join(CONFIG_DIR, 'config.json'), 'utf8')).serverURL, BASE);
  assert.ok(!(r.stdout + r.stderr).includes(state.token.split('|')[1]));

  const auth = { headers: { Accept: 'application/json', Authorization: `Bearer ${state.token}` } };
  if (CONTRACT_03) {
    assert.match(r.stdout, /revoked on the server/);
    assert.doesNotMatch(r.stdout, /not revoked/);
    assert.equal((await fetch(`${BASE}/api/apps`, auth)).status, 401, 'the revoked token is refused by Core');
  } else {
    assert.match(r.stdout, /not revoked on the server/);
    assert.equal((await fetch(`${BASE}/api/apps`, auth)).status, 200, 'Core 1.0: the logged-out token is still valid');
  }

  const after = await run(['apps', 'list']);
  assert.equal(after.code, 1);
  assert.match(after.stderr, /Not logged in/);

  const again = await run(['login', '--email', creds.email, '--password-stdin'], { input: `${creds.password}\n` });
  assert.equal(again.code, 0, again.stderr);
  const second = storedToken();
  assert.notEqual(second, state.token);
  if (!CONTRACT_03) {
    assert.equal((await fetch(`${BASE}/api/apps`, auth)).status, 401, 'a new login deletes the earlier CLI token');
  }
  state.token = second;
});

test('config set-server to another server drops the token; login there with no terminal refuses to prompt', async () => {
  const r = await run(['config', 'set-server', 'http://127.0.0.1:9']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(storedToken(), undefined);
  const l = await run(['login']);
  assert.equal(l.code, 1);
  assert.match(l.stderr, /no terminal to prompt on/);
  // Back to the instance through MOZIA_EMAIL / MOZIA_PASSWORD, with --server.
  const back = await run(['login', '--server', BASE], { env: { MOZIA_EMAIL: creds.email, MOZIA_PASSWORD: creds.password } });
  assert.equal(back.code, 0, back.stderr);
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-live-')) {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

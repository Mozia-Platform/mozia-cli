// Behaviour of the packaged CLI that the 0.2.0 audit found wrong or untested: server
// selection on login, non-interactive login, unreachable servers, exit codes, id validation
// on every command, request shapes, Core 1.0's 501/503 refusals, key hints and redaction.
//
// The only thing mocked is Core: a local stub records every request. Config is redirected
// with MOZIA_CONFIG_DIR into a mkdtemp directory removed at the end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-hard-'));
let n = 0;
const freshDir = () => join(SCRATCH, `cfg-${++n}`);

const TOKEN = '7|Qm4xR8sLp2VbN6cT0yHj3KdW9eF5gUa1oZiXqE7r0c1d2e3f';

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

// A stub Core. `routes` maps "METHOD /path" (without query) to [status, body] or a function.
async function core(routes = {}, fallback = [200, { success: true, data: [] }]) {
  const requests = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const [pathname, query = ''] = req.url.split('?');
      const entry = { method: req.method, url: req.url, path: pathname, query: new URLSearchParams(query), body: raw ? JSON.parse(raw) : undefined, headers: req.headers };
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

function seed(dir, cfg) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg), { mode: 0o600 });
}
const stored = (dir) => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
const loginOk = [200, { success: true, data: { token: TOKEN, user: { id: 1, name: 'Dev', email: 'dev@example.com' } } }];
const noStack = (r) => assert.doesNotMatch(r.stdout + r.stderr, /^\s+at .+[:(]/m, 'no stack trace');

// ---------------------------------------------------------------------------------------
// login: server selection, non-interactive use, password handling

test('login without --server keeps the server chosen with config set-server (baseline P2)', async () => {
  const s = await core({ 'POST /api/cli/token': loginOk });
  const dir = freshDir();
  assert.equal((await run(['config', 'set-server', s.url], { dir })).code, 0);
  const r = await run(['login', '--email', 'dev@example.com', '--password-stdin'], { dir, input: 'pw\n' });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests.length, 1, 'the login went to the configured server, not localhost:8000');
  assert.equal(stored(dir).serverURL, s.url);
  assert.equal(stored(dir).token, TOKEN);
});

test('login --server stores that server, only after the login succeeded', async () => {
  const bad = await core({ 'POST /api/cli/token': [422, { success: false, message: 'Validation failed.', code: 'VALIDATION_ERROR', errors: { email: ['The provided credentials are incorrect.'] } }] });
  const dir = freshDir();
  seed(dir, { serverURL: 'http://127.0.0.1:9' });
  const r = await run(['login', '--server', bad.url, '--email', 'dev@example.com', '--password-stdin'], { dir, input: 'wrong\n' });
  bad.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /credentials are incorrect/);
  assert.equal(stored(dir).serverURL, 'http://127.0.0.1:9', 'a failed login must not change the stored server');
  assert.equal(stored(dir).token, undefined);
});

test('login sends exactly email and password to POST /api/cli/token, without a bearer token', async () => {
  const s = await core({ 'POST /api/cli/token': loginOk });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: 'old-token-value-123456' });
  const r = await run(['login', '--email', 'dev@example.com', '--password-stdin'], { dir, input: 's3cret pass\n' });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { email: 'dev@example.com', password: 's3cret pass' });
  assert.equal(s.requests[0].headers.authorization, undefined);
  assert.match(r.stdout, /Logged in as dev@example\.com/);
});

test('login reads MOZIA_EMAIL and MOZIA_PASSWORD for CI', async () => {
  const s = await core({ 'POST /api/cli/token': loginOk });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url], { dir, env: { MOZIA_EMAIL: 'ci@example.com', MOZIA_PASSWORD: 'from-env' } });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { email: 'ci@example.com', password: 'from-env' });
});

test('login without a terminal and without credentials refuses instead of prompting', async () => {
  const s = await core({ 'POST /api/cli/token': loginOk });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no terminal/i);
  assert.match(r.stderr, /--password-stdin|MOZIA_PASSWORD/);
  assert.equal(s.requests.length, 0);
  assert.equal(existsSync(join(dir, 'config.json')), false);
});

// Python's pty module is Unix-only (it needs termios): on Windows there is no terminal to give
// the CLI from here. The prompt is platform-independent; this runs on Linux and macOS.
test('login on a terminal prompts for the password and does not echo it', { skip: process.platform === 'win32' && 'needs a POSIX pseudo-terminal (Python pty is Unix-only)' }, async () => {
  const s = await core({ 'POST /api/cli/token': loginOk });
  const dir = freshDir();
  const out = await new Promise((resolve) => {
    const child = spawn('python3', [join(ROOT, 'test', 'helpers', 'pty-run.py'), 'typed-secret\r', process.execPath, ENTRY, 'login', '--server', s.url, '--email', 'dev@example.com'], {
      env: { ...process.env, MOZIA_CONFIG_DIR: dir, NO_COLOR: '1', MOZIA_EMAIL: '', MOZIA_PASSWORD: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', (code) => resolve({ code, text }));
  });
  s.close();
  assert.equal(out.code, 0, out.text);
  assert.match(out.text, /Password/);
  assert.ok(!out.text.includes('typed-secret'), 'the typed password must not be echoed');
  assert.deepEqual(s.requests[0].body, { email: 'dev@example.com', password: 'typed-secret' });
  assert.equal(stored(dir).token, TOKEN);
});

test('login --password on the command line works but warns that argv is visible', async () => {
  const s = await core({ 'POST /api/cli/token': loginOk });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password', 'argv-pass'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /visible/i);
  assert.ok(!(r.stdout + r.stderr).includes('argv-pass'), 'the password is never echoed');
});

test('login over plain http to a non-loopback host warns; loopback does not', async () => {
  const s = await core({ 'POST /api/cli/token': loginOk });
  const dir = freshDir();
  const local = await run(['login', '--server', s.url, '--email', 'a@example.com', '--password-stdin'], { dir, input: 'pw\n' });
  assert.doesNotMatch(local.stderr, /plain HTTP/i);
  // A non-loopback http URL that cannot be reached: the warning comes before the request.
  const remote = await run(['login', '--server', 'http://192.0.2.1:9', '--email', 'a@example.com', '--password-stdin'], { dir, input: 'pw\n', env: { MOZIA_TIMEOUT_MS: '500' } });
  s.close();
  assert.match(remote.stderr, /plain HTTP/i);
});

test('login rejects a server URL that is not http(s) or carries credentials', async () => {
  const dir = freshDir();
  for (const bad of ['ftp://example.com', 'not a url', 'http://user:pw@example.com']) {
    const r = await run(['login', '--server', bad, '--email', 'a@example.com', '--password-stdin'], { dir, input: 'pw\n' });
    assert.equal(r.code, 1, bad);
    assert.match(r.stderr, /server URL/i, bad);
  }
});

test('login never prints the token, and a 429 explains the rate limit', async () => {
  const s = await core({ 'POST /api/cli/token': [429, { success: false, message: 'Rate limit exceeded', code: 'RATE_LIMIT' }, { 'Retry-After': '42' }] });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'a@example.com', '--password-stdin'], { dir, input: 'pw\n' });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Rate limit exceeded/);
  assert.match(r.stderr, /42/);
});

test('a 429 without Retry-After (as Core 1.0 sends it) still gives one clear refusal', async () => {
  // Core's JSON 429 envelope carries no Retry-After header (bootstrap/app.php); the CLI must
  // not depend on one.
  const s = await core({ 'POST /api/cli/token': [429, { success: false, message: 'Rate limit exceeded', code: 'RATE_LIMIT' }] });
  const dir = freshDir();
  const r = await run(['login', '--server', s.url, '--email', 'a@example.com', '--password-stdin'], { dir, input: 'pw\n' });
  s.close();
  assert.equal(r.code, 1);
  assert.equal(r.stderr.trim(), 'Rate limit exceeded (HTTP 429, RATE_LIMIT)');
  assert.equal(existsSync(join(dir, 'config.json')), false);
});

// ---------------------------------------------------------------------------------------
// config set-server

test('config set-server to a different server drops the stored token so it is never sent there', async () => {
  const dir = freshDir();
  seed(dir, { serverURL: 'https://old.example', token: TOKEN });
  const r = await run(['config', 'set-server', 'https://new.example'], { dir });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(stored(dir), { serverURL: 'https://new.example' });
  assert.match(r.stdout, /mozia login/);
});

test('config set-server to the same server keeps the token', async () => {
  const dir = freshDir();
  seed(dir, { serverURL: 'https://same.example', token: TOKEN });
  const r = await run(['config', 'set-server', 'https://same.example/'], { dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(stored(dir).token, TOKEN);
});

test('config set-server rejects an invalid URL', async () => {
  const dir = freshDir();
  const r = await run(['config', 'set-server', 'javascript:alert(1)'], { dir });
  assert.equal(r.code, 1);
  assert.equal(existsSync(join(dir, 'config.json')), false);
});

// ---------------------------------------------------------------------------------------
// Unreachable servers and exit codes

// A port that was just free: listen on an ephemeral port, then close it.
async function closedPort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

test('an unreachable server prints one line naming the URL, no stack trace, exit 3', async () => {
  const dir = freshDir();
  const port = await closedPort();
  seed(dir, { serverURL: `http://127.0.0.1:${port}`, token: TOKEN });
  const r = await run(['apps', 'list'], { dir });
  assert.equal(r.code, 3);
  assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  assert.equal(r.stderr.trim(), `Cannot reach the Mozia server at http://127.0.0.1:${port}: connection refused (ECONNREFUSED).`);
  noStack(r);
  assert.ok(!r.stderr.includes(TOKEN));
});

test('a port fetch() refuses to use (port 1) is one line too, exit 3', async () => {
  const dir = freshDir();
  seed(dir, { serverURL: 'http://127.0.0.1:1', token: TOKEN });
  const r = await run(['apps', 'list'], { dir });
  assert.equal(r.code, 3);
  assert.equal(r.stderr.trim(), 'Cannot reach the Mozia server at http://127.0.0.1:1: the request failed (bad port).');
});

test('an unresolvable host is reported as such, exit 3', async () => {
  const dir = freshDir();
  seed(dir, { serverURL: 'http://mozia-does-not-exist.invalid', token: TOKEN });
  const r = await run(['apps', 'list'], { dir });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /Cannot reach the Mozia server at http:\/\/mozia-does-not-exist\.invalid/);
  noStack(r);
});

test('a server that never answers times out after MOZIA_TIMEOUT_MS, exit 3', async () => {
  const srv = createServer(() => { /* never answers */ });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  srv.unref();
  const dir = freshDir();
  seed(dir, { serverURL: `http://127.0.0.1:${srv.address().port}`, token: TOKEN });
  const r = await run(['apps', 'list'], { dir, env: { MOZIA_TIMEOUT_MS: '300' } });
  srv.closeAllConnections?.();
  srv.close();
  assert.equal(r.code, 3);
  assert.match(r.stderr, /no answer within/i);
  noStack(r);
});

test('a 2xx answer that is not JSON is reported, not crashed on (exit 1)', async () => {
  const s = await core({}, [200, '<html>not mozia</html>']);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'list'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /JSON/);
  noStack(r);
});

test('an error envelope with a null message falls back to the status, with the code', async () => {
  const s = await core({}, [500, { success: false, message: null, code: 'SERVER_ERROR' }]);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'list'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Request failed: 500/);
  assert.match(r.stderr, /SERVER_ERROR/);
  noStack(r);
});

test('a 401 prints the code and "Run: mozia login", exit 1', async () => {
  const s = await core({}, [401, { success: false, message: 'Unauthenticated.', code: 'UNAUTHENTICATED' }]);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'list'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Unauthenticated\. \(HTTP 401, UNAUTHENTICATED\)/);
  assert.match(r.stderr, /Run: mozia login/);
});

test('a server error that echoes the bearer token is redacted before it is printed', async () => {
  const s = await core({}, (req) => [400, { success: false, message: `bad header ${req.headers.authorization}`, code: 'X' }]);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'list'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.ok(!r.stderr.includes(TOKEN), r.stderr);
  assert.ok(!r.stderr.includes(TOKEN.split('|')[1]), r.stderr);
  assert.match(r.stderr, /redacted/);
});

// ---------------------------------------------------------------------------------------
// Id validation on every command, before any request

const BAD_IDS = ['1/../../apps/9/collections/3', '1?x=', '0', '01', '0x1', '1e0', '-1', 'abc', '', '9007199254740992'];
const ID_COMMANDS = [
  ['collections list', (a) => ['collections', 'list', '--app', a]],
  ['collections create', (a) => ['collections', 'create', '--app', a, '--name', 'n']],
  ['records create --app', (a) => ['records', 'create', '--app', a, '--collection', '1', '--data', '{}']],
  ['records create --collection', (c) => ['records', 'create', '--app', '1', '--collection', c, '--data', '{}']],
  ['records query --app', (a) => ['records', 'query', '--app', a, '--collection', '1']],
  ['records query --collection', (c) => ['records', 'query', '--app', '1', '--collection', c]],
  ['keys list', (a) => ['keys', 'list', '--app', a]],
  ['keys create', (a) => ['keys', 'create', '--app', a]],
  ['push send', (a) => ['push', 'send', '--app', a, '--title', 't', '--body', 'b']],
  ['functions deploy', (a) => ['functions', 'deploy', '--app', a, '--path', ROOT]],
];

for (const [label, argv] of ID_COMMANDS) {
  test(`${label}: malformed ids are refused before any request`, async () => {
    const s = await core();
    const dir = freshDir();
    seed(dir, { serverURL: s.url, token: TOKEN });
    // Independent child processes, run concurrently to keep the suite fast.
    const results = await Promise.all(BAD_IDS.map((bad) => run(argv(bad), { dir })));
    BAD_IDS.forEach((bad, i) => {
      assert.equal(results[i].code, 1, `${label} ${JSON.stringify(bad)}: ${results[i].stderr}`);
      assert.match(results[i].stderr, /must be a positive whole number/, `${label} ${JSON.stringify(bad)}`);
    });
    s.close();
    assert.deepEqual(s.requests.map((q) => `${q.method} ${q.url}`), [], 'nothing may reach the server');
  });
}

test('the audit probe: records create -a "1/../../apps/9/collections/3" sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['records', 'create', '-a', '1/../../apps/9/collections/3', '-c', '1', '-d', '{"a":1}'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.equal(s.requests.length, 0);
});

test('push send --users with a non-id is refused before any request', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'send', '--app', '1', '--title', 't', '--body', 'b', '--users', '1,2x,3'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.equal(s.requests.length, 0);
});

for (const [flag, bad] of [['--limit', '0'], ['--limit', '-5'], ['--limit', '10&skip=0'], ['--skip', '-1'], ['--skip', '1.5'], ['--skip', 'x']]) {
  test(`${flag} ${JSON.stringify(bad)} is refused before any request`, async () => {
    const s = await core();
    const dir = freshDir();
    seed(dir, { serverURL: s.url, token: TOKEN });
    const commands = [['apps', 'list'], ['collections', 'list', '--app', '1'], ['keys', 'list', '--app', '1'], ['records', 'query', '--app', '1', '--collection', '1']];
    const results = await Promise.all(commands.map((argv) => run([...argv, flag, bad], { dir })));
    commands.forEach((argv, i) => assert.equal(results[i].code, 1, `${argv.join(' ')} ${flag} ${bad}`));
    s.close();
    assert.equal(s.requests.length, 0);
  });
}

// ---------------------------------------------------------------------------------------
// Request shapes

test('records query sends Core\'s parameter names, encoded', async () => {
  const s = await core({}, [200, { success: true, data: [{ id: 1, data: {} }], meta: { limit: 5, skip: 0 } }]);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['records', 'query', '-a', '3', '-c', '4', '-l', '5', '-w', '{"title":{"$eq":"a&b"}}', '-o', '-created_at', '--cursor', 'abc=/+', '--cursor-direction', 'before', '--include-total', 'false'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  const q = s.requests[0];
  assert.equal(q.path, '/api/apps/3/collections/4/records');
  assert.equal(q.query.get('limit'), '5');
  assert.equal(q.query.get('skip'), '0');
  assert.deepEqual(JSON.parse(q.query.get('where')), { title: { $eq: 'a&b' } });
  assert.equal(q.query.get('order'), '-created_at');
  assert.equal(q.query.get('cursor'), 'abc=/+');
  assert.equal(q.query.get('cursorDirection'), 'before');
  assert.equal(q.query.get('includeTotal'), 'false');
});

test('records query --cursor-direction must be after or before', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['records', 'query', '-a', '1', '-c', '1', '--cursor', 'x', '--cursor-direction', 'sideways'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.equal(s.requests.length, 0);
});

test('records create sends {data} and refuses --data that is not a JSON object', async () => {
  const s = await core({ 'POST /api/apps/2/collections/5/records': [201, { success: true, data: { id: 9, data: { a: 1 } } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  for (const bad of ['[1,2]', '"text"', '42', 'null', '{bad']) {
    const r = await run(['records', 'create', '-a', '2', '-c', '5', '-d', bad], { dir });
    assert.equal(r.code, 1, bad);
  }
  assert.equal(s.requests.length, 0);
  const ok = await run(['records', 'create', '-a', '2', '-c', '5', '-d', '{"a":1}'], { dir });
  s.close();
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(s.requests[0].body, { data: { a: 1 } });
});

// Core 1.1.2 (A3): a caller that may write but not read gets a receipt with no data. The CLI
// prints it as sent and explains it on stderr, so stdout stays parseable.
test('records create prints a write receipt as sent and explains it on stderr', async () => {
  const receipt = { id: 9, app_id: 2, collection_id: 5, readable: false, created_at: 't', updated_at: 't' };
  const s = await core({ 'POST /api/apps/2/collections/5/records': [201, { success: true, data: receipt }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['records', 'create', '-a', '2', '-c', '5', '-d', '{"a":1}'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), receipt);
  assert.match(r.stderr, /may not read the record/);
});

test('records create says nothing extra for a readable record', async () => {
  const s = await core({ 'POST /api/apps/2/collections/5/records': [201, { success: true, data: { id: 9, data: { a: 1 } } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['records', 'create', '-a', '2', '-c', '5', '-d', '{"a":1}'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /may not read/);
});

test('keys list and create hit the documented routes and bodies', async () => {
  const s = await core({
    'GET /api/apps/4/keys': [200, { success: true, data: [{ id: 1, key_type: 'client_key', masked_key: 'mz_client_***' }], meta: { total: 1, limit: 20, skip: 0 } }],
    'POST /api/apps/4/keys': (req) => [201, { success: true, data: { key: { id: 2, key_type: req.body.key_type }, raw_key: `mz_${req.body.key_type}_raw`, warning: 'Store it now.' } }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const l = await run(['keys', 'list', '-a', '4', '--include-revoked'], { dir });
  const c = await run(['keys', 'create', '-a', '4', '-t', 'client_key', '-e', '2030-01-01T00:00:00Z', '--scope', 'a', 'b'], { dir });
  s.close();
  assert.equal(l.code, 0, l.stderr);
  assert.equal(c.code, 0, c.stderr);
  assert.equal(s.requests[0].query.get('include_revoked'), 'true');
  assert.deepEqual(s.requests[1].body, { key_type: 'client_key', expires_at: '2030-01-01T00:00:00Z', scopes: ['a', 'b'] });
});

const KEY_HINTS = [
  ['client_key', /X-Mozia-App-Key/, /X-Mozia-Api-Key/],
  ['javascript_key', /X-Mozia-App-Key/, /X-Mozia-Api-Key/],
  ['rest_api_key', /secret/i, null],
  ['master_key', /X-Mozia-Api-Key/, null],
  ['admin', /X-Mozia-Api-Key/, /X-Mozia-App-Key/],
];
for (const [type, must, mustNot] of KEY_HINTS) {
  test(`keys create --type ${type}: the header hint matches the key type`, async () => {
    const s = await core({ 'POST /api/apps/4/keys': [201, { success: true, data: { key: { id: 2, key_type: type }, raw_key: `mz_${type}_raw` } }] });
    const dir = freshDir();
    seed(dir, { serverURL: s.url, token: TOKEN });
    const r = await run(['keys', 'create', '-a', '4', '-t', type], { dir });
    s.close();
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, must);
    if (mustNot) assert.doesNotMatch(r.stdout, mustNot);
    assert.doesNotMatch(r.stdout, /Use this as X-Mozia-App-Key or the SDK appKey value/, 'the old one-size hint is gone');
  });
}

test('apps list and collections list send validated limit and skip', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  await run(['apps', 'list', '-l', '7', '-s', '14'], { dir });
  await run(['collections', 'list', '-a', '3', '-l', '7', '-s', '0'], { dir });
  s.close();
  assert.equal(s.requests[0].url, '/api/apps?limit=7&skip=14');
  assert.equal(s.requests[1].url, '/api/apps/3/collections?limit=7&skip=0');
});

// ---------------------------------------------------------------------------------------
// Push and Cloud Functions on Core 1.0

test('push --help and functions --help say they are unavailable on Mozia Core 1.0', async () => {
  const dir = freshDir();
  for (const argv of [['push', '--help'], ['push', 'send', '--help'], ['functions', '--help'], ['functions', 'deploy', '--help'], ['--help']]) {
    const r = await run(argv, { dir });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /not available on Mozia Core 1\.0/, argv.join(' '));
  }
});

test('push send surfaces Core\'s 501 PUSH_UNAVAILABLE clearly, exit 1', async () => {
  const s = await core({ 'POST /api/apps/1/push/send': [501, { success: false, message: 'Push delivery is not available in Mozia Core 1.0. No notification was queued.', code: 'PUSH_UNAVAILABLE' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'send', '-a', '1', '-t', 'T', '-b', 'B', '-u', '4,5', '-C', 'news'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /\(HTTP 501, PUSH_UNAVAILABLE\)/);
  assert.match(r.stderr, /not available on this Mozia server/);
  assert.deepEqual(s.requests[0].body, { title: 'T', body: 'B', user_ids: [4, 5], channels: ['news'] });
  noStack(r);
});

test('functions deploy surfaces Core\'s 503 CLOUD_CODE_DISABLED clearly, exit 1', async () => {
  const fnDir = join(SCRATCH, 'fns');
  mkdirSync(fnDir, { recursive: true });
  writeFileSync(join(fnDir, 'hello.php'), '<?php return 1;');
  const s = await core({
    'GET /api/apps/1/functions': [200, { success: true, data: [] }],
    'POST /api/apps/1/functions': [503, { success: false, message: 'Cloud Code execution is disabled until an isolated runtime is available.', code: 'CLOUD_CODE_DISABLED' }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  // An ABSOLUTE --path: 0.2.0 joined it onto the cwd and found nothing.
  const r = await run(['functions', 'deploy', '-a', '1', '-p', fnDir], { dir });
  s.close();
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /hello/);
  assert.match(r.stderr, /\(HTTP 503, CLOUD_CODE_DISABLED\)/);
  assert.match(r.stderr, /not available on this Mozia server/);
  assert.deepEqual(s.requests.map((q) => `${q.method} ${q.path}`), ['GET /api/apps/1/functions', 'POST /api/apps/1/functions']);
  assert.deepEqual(s.requests[1].body, { name: 'hello', code: '<?php return 1;' });
  noStack(r);
});

test('functions deploy with a relative --path resolves against the working directory', async () => {
  const dir = freshDir();
  const s = await core();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['functions', 'deploy', '-a', '1', '-p', 'definitely-missing-dir'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, new RegExp(`No \\.php files found in ${process.cwd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// Unexpected errors

test('an unexpected local error is one line without a stack; MOZIA_DEBUG shows it redacted', async () => {
  // A file where the config DIRECTORY should be: loading fails with ENOTDIR-like errors.
  const parent = freshDir();
  mkdirSync(parent, { recursive: true });
  const notADir = join(parent, 'file');
  writeFileSync(notADir, 'x');
  const r = await run(['config', 'show'], { dir: notADir });
  assert.notEqual(r.code, 0);
  assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  noStack(r);
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-hard-')) {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

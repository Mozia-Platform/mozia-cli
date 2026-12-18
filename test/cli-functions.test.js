// OSS Functions Runtime (Core 1.6.0) management + invocation CLI: function CRUD, config body
// mapping, name->id resolution (the control plane binds by id, the CLI addresses by name),
// immutable revision deploy from a local file, write-only secrets (value never echoed, read from a
// flag or stdin), sync/async invoke, invocation history, pagination, destructive-op confirmation,
// JSON-input validation, 403 capability mapping and token redaction. Core is mocked by a local stub
// that records every request; config is redirected with MOZIA_CONFIG_DIR into a mkdtemp directory
// removed at the end. Nothing here reaches a real network or a developer's ~/.mozia.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-functions-'));
let n = 0;
const freshDir = () => join(SCRATCH, `cfg-${++n}`);

const TOKEN = '7|Qm4xR8sLp2VbN6cT0yHj3KdW9eF5gUa1oZiXqE7r0c1d2e3f';
// A clearly fake secret value, to exercise write-only handling + redaction.
const SECRET_VALUE = 'super-secret-value-123456';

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
  srv.unref();
  return { url: `http://127.0.0.1:${srv.address().port}`, requests, close: () => srv.close() };
}

function seed(dir, cfg) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg), { mode: 0o600 });
}

const fnMeta = (over = {}) => ({
  id: 9, name: 'resize', runtime: 'javascript', description: null, active: false,
  active_revision_id: null, timeout_ms: 5000, memory_mb: 128, max_concurrency: 5,
  invoke_auth: ['server'], allow_net: false, allow_env: [],
  created_at: '2026-12-18T00:00:00.000000Z', updated_at: '2026-12-18T00:00:00.000000Z', ...over,
});

const revision = (over = {}) => ({
  id: 31, revision: 1, digest: 'd'.repeat(64), entrypoint: 'main.js', size_bytes: 42,
  created_at: '2026-12-18T00:00:00.000000Z', ...over,
});

const invocation = (over = {}) => ({
  id: 77, function_id: 9, revision_id: 31, correlation_id: '11111111-2222-3333-4444-555555555555',
  mode: 'async', trigger: 'dashboard', status: 'queued', attempts: 0, depth: 0,
  duration_ms: null, exit_code: null, error_code: null, truncated: false,
  started_at: null, finished_at: null, created_at: '2026-12-18T00:00:00.000000Z', ...over,
});

// The list route doubles as the name->id resolver for per-function operations.
const RESOLVE = { 'GET /api/apps/2/functions': [200, { success: true, data: [fnMeta()], meta: { limit: 200, skip: 0, total: 1 } }] };

// ---------------------------------------------------------------------------------------
// Auth and command surface

test('function subcommands require login', async () => {
  const dir = freshDir();
  rmSync(join(dir, 'config.json'), { force: true });
  const r = await run(['function', 'list', '-a', '1'], { dir });
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /not logged in/i);
});

test('--help lists the function command', async () => {
  const dir = freshDir();
  const r = await run(['--help'], { dir });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /\bfunction\b/);
});

test('function --help lists every operation', async () => {
  const dir = freshDir();
  const r = await run(['function', '--help'], { dir });
  assert.equal(r.code, 0, r.stderr);
  for (const cmd of ['list', 'create', 'show', 'update', 'delete', 'deploy', 'revisions', 'activate', 'deactivate', 'set-secret', 'delete-secret', 'invoke', 'invocations', 'invocation']) {
    assert.match(r.stdout, new RegExp(`\\b${cmd}\\b`), `missing ${cmd}`);
  }
});

// ---------------------------------------------------------------------------------------
// list

test('list hits GET /functions with limit/skip and shows safe metadata', async () => {
  const s = await core({ 'GET /api/apps/2/functions': [200, { success: true, data: [fnMeta({ active: true, invoke_auth: ['server', 'dashboard'] })], meta: { limit: 25, skip: 0, total: 1 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'list', '-a', '2', '-l', '10', '-s', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'GET');
  assert.equal(s.requests[0].query.get('limit'), '10');
  assert.equal(s.requests[0].query.get('skip'), '5');
  assert.match(r.stdout, /resize/);
  assert.match(r.stdout, /Total: 1/);
});

test('list prints a friendly line when empty', async () => {
  const s = await core({ 'GET /api/apps/2/functions': [200, { success: true, data: [], meta: { limit: 25, skip: 0, total: 0 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'list', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /No functions found/);
});

// ---------------------------------------------------------------------------------------
// show — resolves the name, then shows by id

test('show resolves the name and GETs /functions/{id}, never shows a source or secret field', async () => {
  const s = await core({ ...RESOLVE, 'GET /api/apps/2/functions/9': [200, { success: true, data: fnMeta() }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'show', 'resize', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[0].path, /\/functions$/); // resolution
  assert.match(s.requests[1].path, /\/functions\/9$/);
  assert.match(r.stdout, /"id": 9/);
  assert.doesNotMatch(r.stdout, /"source"|"secret"|"value"/);
});

test('show fails locally for an unknown function name and sends no targeted request', async () => {
  const s = await core(RESOLVE);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'show', 'nope', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /No function named "nope"/);
  assert.equal(s.requests.length, 1); // only the resolution lookup
});

// ---------------------------------------------------------------------------------------
// create — body mapping incl. invoke_auth/allow_net/allow_env/env, no resolution

test('create POSTs name + config and maps every flag (no resolution lookup)', async () => {
  const s = await core({ 'POST /api/apps/2/functions': [201, { success: true, data: fnMeta({ description: 'resize images' }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run([
    'function', 'create', 'resize', '-a', '2', '-d', 'resize images',
    '--timeout-ms', '3000', '--memory-mb', '256', '--max-concurrency', '2',
    '--invoke-auth', 'server,dashboard', '--allow-net', '--allow-env', 'API_KEY,REGION',
    '--env', 'LEVEL=high', '--env', 'MODE=fast=er',
  ], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'POST');
  assert.deepEqual(s.requests[0].body, {
    name: 'resize', description: 'resize images', timeout_ms: 3000, memory_mb: 256,
    max_concurrency: 2, invoke_auth: ['server', 'dashboard'], allow_net: true,
    allow_env: ['API_KEY', 'REGION'], env: { LEVEL: 'high', MODE: 'fast=er' },
  });
  assert.match(r.stdout, /Created function "resize"/);
});

test('create refuses an unknown --invoke-auth value and sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'create', 'resize', '-a', '2', '--invoke-auth', 'server,public'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Unknown --invoke-auth value\(s\): public/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// update — partial, resolves, empty refusal

test('update resolves then PATCHes only the fields given', async () => {
  const s = await core({ ...RESOLVE, 'PATCH /api/apps/2/functions/9': [200, { success: true, data: fnMeta({ timeout_ms: 9000 }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'update', 'resize', '-a', '2', '--timeout-ms', '9000'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[1].method, 'PATCH');
  assert.deepEqual(s.requests[1].body, { timeout_ms: 9000 });
  assert.ok(!('name' in s.requests[1].body));
});

test('update refuses an empty change before any resolution', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'update', 'resize', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Nothing to update/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// activate / deactivate

test('activate POSTs /activate with an optional revision_id', async () => {
  const s = await core({ ...RESOLVE, 'POST /api/apps/2/functions/9/activate': [200, { success: true, data: fnMeta({ active: true, active_revision_id: 31 }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'activate', 'resize', '-a', '2', '--revision', '31'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[1].path, /\/activate$/);
  assert.deepEqual(s.requests[1].body, { revision_id: 31 });
  assert.match(r.stdout, /Activated function "resize"/);
});

test('deactivate POSTs /deactivate with no body', async () => {
  const s = await core({ ...RESOLVE, 'POST /api/apps/2/functions/9/deactivate': [200, { success: true, data: fnMeta({ active: false }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'deactivate', 'resize', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[1].path, /\/deactivate$/);
  assert.equal(s.requests[1].body, undefined);
});

// ---------------------------------------------------------------------------------------
// deploy — reads the JS file, posts source, prints revision + digest

test('deploy reads the file, POSTs source + entrypoint, prints the revision number and digest', async () => {
  const s = await core({ ...RESOLVE, 'POST /api/apps/2/functions/9/revisions': [201, { success: true, data: revision({ revision: 2 }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const srcDir = freshDir();
  mkdirSync(srcDir, { recursive: true });
  const file = join(srcDir, 'main.js');
  writeFileSync(file, 'export default () => ({ ok: true });\n');
  const r = await run(['function', 'deploy', 'resize', '-a', '2', '-f', file, '--entrypoint', 'main.js'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[1].path, /\/revisions$/);
  assert.equal(s.requests[1].body.entrypoint, 'main.js');
  assert.match(s.requests[1].body.source, /export default/);
  assert.match(r.stdout, /Deployed revision 2/);
  assert.match(r.stdout, new RegExp(`Digest: ${'d'.repeat(64)}`));
});

test('deploy refuses an empty file and sends nothing', async () => {
  const s = await core(RESOLVE);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const srcDir = freshDir();
  mkdirSync(srcDir, { recursive: true });
  const file = join(srcDir, 'empty.js');
  writeFileSync(file, '   \n');
  const r = await run(['function', 'deploy', 'resize', '-a', '2', '-f', file], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /is empty/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// revisions

test('revisions lists a function\'s revisions as a table', async () => {
  const s = await core({ ...RESOLVE, 'GET /api/apps/2/functions/9/revisions': [200, { success: true, data: [revision()] }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'revisions', 'resize', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[1].path, /\/revisions$/);
  assert.match(r.stdout, /dddddddd/);
});

// ---------------------------------------------------------------------------------------
// secrets — write-only, value never echoed

test('set-secret with --value PUTs the value, prints name + version, never echoes the value', async () => {
  const s = await core({ ...RESOLVE, 'PUT /api/apps/2/functions/9/secrets/API_KEY': [200, { success: true, data: { name: 'API_KEY', secret_version: 1 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'set-secret', 'resize', 'API_KEY', '-a', '2', '--value', SECRET_VALUE], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[1].path, /\/secrets\/API_KEY$/);
  assert.equal(s.requests[1].method, 'PUT');
  assert.deepEqual(s.requests[1].body, { value: SECRET_VALUE });
  assert.match(r.stdout, /Set secret "API_KEY".*version 1/s);
  assert.doesNotMatch(r.stdout, new RegExp(SECRET_VALUE));
});

test('set-secret reads the value from stdin when --value is absent', async () => {
  const s = await core({ ...RESOLVE, 'PUT /api/apps/2/functions/9/secrets/API_KEY': [200, { success: true, data: { name: 'API_KEY', secret_version: 2 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'set-secret', 'resize', 'API_KEY', '-a', '2'], { dir, input: SECRET_VALUE + '\n' });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[1].body, { value: SECRET_VALUE });
  assert.doesNotMatch(r.stdout, new RegExp(SECRET_VALUE));
});

test('delete-secret DELETEs the secret', async () => {
  const s = await core({ ...RESOLVE, 'DELETE /api/apps/2/functions/9/secrets/API_KEY': [200, { success: true, message: 'Secret deleted.' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'delete-secret', 'resize', 'API_KEY', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[1].method, 'DELETE');
  assert.match(r.stdout, /Secret deleted/);
});

// ---------------------------------------------------------------------------------------
// delete — destructive-op confirmation

test('delete --yes DELETEs without a prompt', async () => {
  const s = await core({ ...RESOLVE, 'DELETE /api/apps/2/functions/9': [200, { success: true, message: 'Function deleted.' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'delete', 'resize', '-a', '2', '-y'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[1].method, 'DELETE');
  assert.match(r.stdout, /Function deleted/);
});

test('delete without --yes and a closed stdin is refused and sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'delete', 'resize', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /needs confirmation/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// invoke — sync / async, input validation

test('invoke defaults to sync, sends mode:sync + input, prints the result and status', async () => {
  const s = await core({ ...RESOLVE, 'POST /api/apps/2/functions/9/invoke': [200, { success: true, data: invocation({ mode: 'sync', status: 'succeeded', result: { ok: true }, logs: 'hello', error_message: null }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'invoke', 'resize', '-a', '2', '--input', '{"w":100}'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[1].path, /\/invoke$/);
  assert.deepEqual(s.requests[1].body, { mode: 'sync', input: { w: 100 } });
  assert.match(r.stdout, /status: succeeded/);
  assert.match(r.stdout, /"ok": true/);
});

test('invoke --async sends mode:async and prints the queued invocation id', async () => {
  const s = await core({ ...RESOLVE, 'POST /api/apps/2/functions/9/invoke': [202, { success: true, data: invocation({ mode: 'async', status: 'queued' }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'invoke', 'resize', '-a', '2', '--async'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[1].body.mode, 'async');
  assert.match(r.stdout, /Queued invocation 77/);
});

test('invoke refuses --input together with --input-file, and refuses invalid JSON', async () => {
  const s = await core(RESOLVE);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const both = await run(['function', 'invoke', 'resize', '-a', '2', '--input', '{}', '--input-file', '/tmp/x.json'], { dir });
  assert.equal(both.code, 1);
  assert.match(both.stderr, /one of --input or --input-file/);

  const bad = await run(['function', 'invoke', 'resize', '-a', '2', '--input', '{not json}'], { dir });
  s.close();
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /must be valid JSON/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// invocations / invocation

test('invocations lists history as a table', async () => {
  const s = await core({ ...RESOLVE, 'GET /api/apps/2/functions/9/invocations': [200, { success: true, data: [invocation({ status: 'succeeded' })] }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'invocations', 'resize', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[1].path, /\/invocations$/);
  assert.match(r.stdout, /succeeded/);
});

test('invocation shows one invocation with status, logs, result and error', async () => {
  const s = await core({ ...RESOLVE, 'GET /api/apps/2/functions/9/invocations/77': [200, { success: true, data: invocation({ status: 'failed', logs: 'boom', error_code: 'USER_ERROR', error_message: 'threw' }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'invocation', 'resize', '77', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[1].path, /\/invocations\/77$/);
  assert.match(r.stdout, /"status": "failed"/);
  assert.match(r.stdout, /"error_message": "threw"/);
});

test('an invocation id with a path separator is refused before the targeted request', async () => {
  const s = await core(RESOLVE);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'invocation', 'resize', '77/../9', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /must be a positive whole number/);
  // Only the resolution lookup ran; the invocation GET did not.
  assert.ok(!s.requests.some((req) => /\/invocations\//.test(req.path)));
});

// ---------------------------------------------------------------------------------------
// 403 capability mapping (read / manage / invoke)

test('a 403 on list explains the functions.read capability', async () => {
  const s = await core({ 'GET /api/apps/2/functions': [403, { success: false, message: 'This action is unauthorized.', code: 'FORBIDDEN' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'list', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /functions\.read/);
});

test('a 403 on create explains the functions.manage capability', async () => {
  const s = await core({ 'POST /api/apps/2/functions': [403, { success: false, message: 'This action is unauthorized.', code: 'FORBIDDEN' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'create', 'resize', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /functions\.manage/);
});

test('a 403 on invoke explains the functions.invoke capability', async () => {
  const s = await core({ ...RESOLVE, 'POST /api/apps/2/functions/9/invoke': [403, { success: false, message: 'This action is unauthorized.', code: 'FORBIDDEN' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'invoke', 'resize', '-a', '2', '--async'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /functions\.invoke/);
});

// ---------------------------------------------------------------------------------------
// A nested runtime error (fail-closed isolation) surfaces its message, not a bare status

test('a fail-closed invoke surfaces the nested error message as a hint', async () => {
  const s = await core({ ...RESOLVE, 'POST /api/apps/2/functions/9/invoke': [503, { success: false, error: { code: 'FUNCTIONS_ISOLATION_UNAVAILABLE', message: 'No hardened isolation provider is available.' } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'invoke', 'resize', '-a', '2', '--async'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /No hardened isolation provider is available/);
  assert.match(r.stderr, /FUNCTIONS_ISOLATION_UNAVAILABLE/);
});

// ---------------------------------------------------------------------------------------
// Token redaction: a server that echoes the auth token must not leak it

test('the stored auth token is redacted if the server echoes it in a function error', async () => {
  const s = await core({
    'GET /api/apps/2/functions': (req) => [500, { success: false, message: `Internal error. seen header ${req.headers.authorization}`, code: 'SERVER_ERROR' }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'list', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.stdout + r.stderr, /Qm4xR8sLp2VbN6cT0yHj3KdW9eF5gUa1oZiXqE7r0c1d2e3f/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(TOKEN.replace(/\|/g, '\\|')));
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-functions-')) {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

test('create maps --app-user-ids to app_user_access (M3)', async () => {
  const s = await core({ 'POST /api/apps/2/functions': [201, { success: true, data: fnMeta({}) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'create', 'notify', '-a', '2', '--invoke-auth', 'app_user', '--app-user-ids', '5,9'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { name: 'notify', invoke_auth: ['app_user'], app_user_access: { app_user_ids: [5, 9] } });
});

test('create maps --execution-identity + --service-grants (service identity)', async () => {
  const s = await core({ 'POST /api/apps/2/functions': [201, { success: true, data: fnMeta({}) }] });
  const dir = freshDir(); seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'create', 'svc', '-a', '2', '--execution-identity', 'service', '--service-grants', 'records.read,records.write'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { name: 'svc', execution_identity: 'service', service_grants: ['records.read', 'records.write'] });
});

test('create rejects an unknown --service-grants value', async () => {
  const s = await core();
  const dir = freshDir(); seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['function', 'create', 'svc', '-a', '2', '--service-grants', 'cloud-code.manage'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown value/i);
  assert.equal(s.requests.length, 0);
});

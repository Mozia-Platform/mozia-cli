// Lifecycle-hook management (Core 1.5.0): hook CRUD, activate/deactivate, one-time signing-secret
// handling on create and rotate, execution history, synthetic test request, event validation,
// pagination, destructive-op confirmation, 403 permission mapping, and secret redaction. Core is
// mocked by a local stub that records every request; config is redirected with MOZIA_CONFIG_DIR
// into a mkdtemp directory removed at the end. Nothing here reaches a real network or a
// developer's ~/.mozia.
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
const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-lifecycle-'));
let n = 0;
const freshDir = () => join(SCRATCH, `cfg-${++n}`);

const TOKEN = '7|Qm4xR8sLp2VbN6cT0yHj3KdW9eF5gUa1oZiXqE7r0c1d2e3f';
// A clearly fake but correctly shaped 64-hex signing secret, to exercise one-time output + redaction.
const SECRET = 'a'.repeat(32) + 'b'.repeat(32);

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

const hook = (over = {}) => ({
  id: 7, app_id: 2, collection_id: null, event: 'beforeCreate', phase: 'before',
  url: 'https://hooks.example.com/mozia', active: true, priority: 0, timeout_ms: null,
  transform_allowed: false, description: null, secret_version: 1,
  created_at: '2026-12-17T00:00:00.000000Z', updated_at: '2026-12-17T00:00:00.000000Z', ...over,
});

const execution = (over = {}) => ({
  id: 11, hook_id: 7, app_id: 2, event: 'beforeCreate', phase: 'before', url: 'https://hooks.example.com/mozia',
  record_id: null, outcome: 'allowed', status_code: 200, duration_ms: 42, attempt: 1,
  error_reason: null, correlation_id: '11111111-2222-3333-4444-555555555555',
  created_at: '2026-12-17T00:00:00.000000Z', ...over,
});

const testResult = (over = {}) => ({
  outcome: 'allowed', status_code: 200, duration_ms: 42,
  correlation_id: '11111111-2222-3333-4444-555555555555', error_reason: null, execution_id: 11, ...over,
});

// ---------------------------------------------------------------------------------------
// Auth and command surface

test('lifecycle-hook subcommands require login', async () => {
  const dir = freshDir();
  rmSync(join(dir, 'config.json'), { force: true });
  const r = await run(['lifecycle-hook', 'list', '-a', '1'], { dir });
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /not logged in/i);
});

test('--help lists the lifecycle-hook command', async () => {
  const dir = freshDir();
  const r = await run(['--help'], { dir });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /\blifecycle-hook\b/);
});

test('lifecycle-hook --help lists every operation', async () => {
  const dir = freshDir();
  const r = await run(['lifecycle-hook', '--help'], { dir });
  assert.equal(r.code, 0, r.stderr);
  for (const cmd of ['list', 'show', 'create', 'update', 'activate', 'deactivate', 'rotate-secret', 'delete', 'executions', 'test']) {
    assert.match(r.stdout, new RegExp(`\\b${cmd}\\b`), `missing ${cmd}`);
  }
});

// ---------------------------------------------------------------------------------------
// list / show — pagination, route mapping, safe output

test('list hits GET /lifecycle-hooks with clamp-able limit/skip and shows safe metadata', async () => {
  const s = await core({ 'GET /api/apps/2/lifecycle-hooks': [200, { success: true, data: [hook()], meta: { limit: 25, skip: 0, total: 1 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'list', '-a', '2', '-l', '10', '-s', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'GET');
  assert.equal(s.requests[0].query.get('limit'), '10');
  assert.equal(s.requests[0].query.get('skip'), '5');
  assert.match(r.stdout, /hooks\.example\.com/);
  assert.match(r.stdout, /beforeCreate/);
  assert.match(r.stdout, /Total: 1/);
});

test('list prints a friendly line when empty', async () => {
  const s = await core({ 'GET /api/apps/2/lifecycle-hooks': [200, { success: true, data: [], meta: { limit: 25, skip: 0, total: 0 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'list', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /No lifecycle hooks found/);
});

test('show hits GET /lifecycle-hooks/{id} and never contains a secret field', async () => {
  const s = await core({ 'GET /api/apps/2/lifecycle-hooks/7': [200, { success: true, data: hook() }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'show', '-a', '2', '-i', '7'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /"id": 7/);
  assert.doesNotMatch(r.stdout, /signing_secret|"secret"/);
});

// ---------------------------------------------------------------------------------------
// create — route+body mapping, required flags, event validation, one-time secret

test('create POSTs event+url and reveals the signing secret exactly once', async () => {
  const s = await core({ 'POST /api/apps/2/lifecycle-hooks': [201, { success: true, data: { hook: hook(), secret: SECRET } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'create', '-a', '2', '-u', 'https://hooks.example.com/mozia', '-e', 'beforeCreate', '-p', '5', '-t', '2000', '--transform', 'true'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'POST');
  assert.deepEqual(s.requests[0].body, { url: 'https://hooks.example.com/mozia', event: 'beforeCreate', priority: 5, timeout_ms: 2000, transform_allowed: true });
  assert.match(r.stdout, new RegExp(`Signing secret: ${SECRET}`));
  assert.match(r.stdout, /only time the signing secret is shown/i);
});

test('create passes collection_id when scoped', async () => {
  const s = await core({ 'POST /api/apps/2/lifecycle-hooks': [201, { success: true, data: { hook: hook({ collection_id: 9 }), secret: SECRET } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'create', '-a', '2', '-u', 'https://hooks.example.com/x', '-e', 'afterDelete', '-c', '9'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].body.collection_id, 9);
});

test('create requires --url and --event (commander enforces before any request)', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'create', '-a', '2'], { dir });
  s.close();
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /required option|--url|--event/i);
  assert.equal(s.requests.length, 0);
});

test('create refuses an http url locally and sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'create', '-a', '2', '-u', 'http://hooks.example.com/x', '-e', 'beforeCreate'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /must start with https:\/\//);
  assert.equal(s.requests.length, 0);
});

test('create refuses an unsupported event locally and sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'create', '-a', '2', '-u', 'https://hooks.example.com/x', '-e', 'beforecreate'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Unsupported event type: beforecreate/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// update — partial body, no event/collection/secret field, mutually-exclusive timeout flags

test('update PATCHes only the fields given and never sends event/collection/secret', async () => {
  const s = await core({ 'PATCH /api/apps/2/lifecycle-hooks/7': [200, { success: true, data: hook({ active: false, priority: 9 }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'update', '-a', '2', '-i', '7', '--active', 'false', '-p', '9'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'PATCH');
  assert.deepEqual(s.requests[0].body, { active: false, priority: 9 });
  assert.ok(!('event' in s.requests[0].body));
  assert.ok(!('collection_id' in s.requests[0].body));
  assert.ok(!('secret' in s.requests[0].body));
});

test('update --clear-timeout sends timeout_ms:null', async () => {
  const s = await core({ 'PATCH /api/apps/2/lifecycle-hooks/7': [200, { success: true, data: hook() }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'update', '-a', '2', '-i', '7', '--clear-timeout'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].body.timeout_ms, null);
});

test('update refuses --timeout together with --clear-timeout and refuses an empty change', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const conflict = await run(['lifecycle-hook', 'update', '-a', '2', '-i', '7', '-t', '2000', '--clear-timeout'], { dir });
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /one of --timeout or --clear-timeout/);

  const empty = await run(['lifecycle-hook', 'update', '-a', '2', '-i', '7'], { dir });
  s.close();
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /Nothing to update/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// activate / deactivate — dedicated routes

test('activate and deactivate POST to their dedicated routes with no body', async () => {
  const s = await core({
    'POST /api/apps/2/lifecycle-hooks/7/activate': [200, { success: true, data: hook({ active: true }) }],
    'POST /api/apps/2/lifecycle-hooks/7/deactivate': [200, { success: true, data: hook({ active: false }) }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const on = await run(['lifecycle-hook', 'activate', '-a', '2', '-i', '7'], { dir });
  assert.equal(on.code, 0, on.stderr);
  assert.equal(s.requests[0].method, 'POST');
  assert.match(s.requests[0].path, /\/activate$/);
  assert.equal(s.requests[0].body, undefined);

  const off = await run(['lifecycle-hook', 'deactivate', '-a', '2', '-i', '7'], { dir });
  s.close();
  assert.equal(off.code, 0, off.stderr);
  assert.match(s.requests[1].path, /\/deactivate$/);
});

// ---------------------------------------------------------------------------------------
// rotate-secret — one-time new secret

test('rotate-secret POSTs and reveals the new secret and version once', async () => {
  const s = await core({ 'POST /api/apps/2/lifecycle-hooks/7/rotate-secret': [200, { success: true, data: { secret: SECRET, secret_version: 2 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'rotate-secret', '-a', '2', '-i', '7'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[0].path, /\/rotate-secret$/);
  assert.match(r.stdout, /secret version 2/);
  assert.match(r.stdout, new RegExp(`Signing secret: ${SECRET}`));
  assert.match(r.stdout, /only time the new signing secret is shown/i);
});

// ---------------------------------------------------------------------------------------
// delete — destructive-op confirmation

test('delete --yes DELETEs without a prompt', async () => {
  const s = await core({ 'DELETE /api/apps/2/lifecycle-hooks/7': [200, { success: true, message: 'Lifecycle hook deleted.' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'delete', '-a', '2', '-i', '7', '-y'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'DELETE');
  assert.match(r.stdout, /Lifecycle hook deleted/);
});

test('delete without --yes and a closed stdin is refused and sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'delete', '-a', '2', '-i', '7'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /needs confirmation/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// executions — history

test('executions hits the executions route and renders a table', async () => {
  const s = await core({ 'GET /api/apps/2/lifecycle-hooks/7/executions': [200, { success: true, data: [execution()], meta: { limit: 25, skip: 0, total: 1 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'executions', '-a', '2', '-i', '7'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /allowed/);
  assert.match(r.stdout, /Total: 1/);
});

// ---------------------------------------------------------------------------------------
// test request

test('test sends a synthetic request (202) and prints the result', async () => {
  const s = await core({ 'POST /api/apps/2/lifecycle-hooks/7/test': [202, { success: true, data: { result: testResult({ outcome: 'allowed' }) } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'test', '-a', '2', '-i', '7'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[0].path, /\/lifecycle-hooks\/7\/test$/);
  assert.match(r.stdout, /Sent a test request/);
  assert.match(r.stdout, /"execution_id": 11/);
});

// ---------------------------------------------------------------------------------------
// id validation — a path separator is refused before any request

test('a hook id with a path separator is refused before any request', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'show', '-a', '2', '-i', '7/../9'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--id must be a positive whole number/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// 403 permission mapping (reads vs writes)

test('a 403 on list explains the lifecycle_hooks.read capability', async () => {
  const s = await core({ 'GET /api/apps/2/lifecycle-hooks': [403, { success: false, message: 'This action is unauthorized.', code: 'FORBIDDEN' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'list', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /lifecycle_hooks\.read/);
});

test('a 403 on create explains the lifecycle_hooks.manage capability', async () => {
  const s = await core({ 'POST /api/apps/2/lifecycle-hooks': [403, { success: false, message: 'This action is unauthorized.', code: 'FORBIDDEN' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'create', '-a', '2', '-u', 'https://hooks.example.com/x', '-e', 'beforeCreate'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /lifecycle_hooks\.manage/);
});

// ---------------------------------------------------------------------------------------
// Secret output + redaction
//
// The signing secret is server-generated and revealed only in the create/rotate response, on its
// own stdout line, with the "shown once" note. It is never written to CLI config and never appears
// in list/show/execution output (asserted above). The remaining risk is a server that echoes the
// stored auth token in an error diagnostic: the token is registered on config load, so redact()
// must strip it before anything reaches the terminal.

test('the stored auth token is redacted if the server echoes it in a lifecycle-hook error', async () => {
  const s = await core({
    'POST /api/apps/2/lifecycle-hooks/7/test': (req) => [500, { success: false, message: `Internal error. seen header ${req.headers.authorization}`, code: 'SERVER_ERROR' }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'test', '-a', '2', '-i', '7'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.stdout + r.stderr, /Qm4xR8sLp2VbN6cT0yHj3KdW9eF5gUa1oZiXqE7r0c1d2e3f/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(TOKEN.replace(/\|/g, '\\|')));
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-lifecycle-')) {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

test('create maps --target-function to a function target with no url (M4)', async () => {
  const s = await core({ 'POST /api/apps/2/lifecycle-hooks': [201, { success: true, data: { hook: hook(), secret: SECRET } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'create', '-a', '2', '--target-function', '7', '-e', 'afterCreate', '-c', '3'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { event: 'afterCreate', target_kind: 'function', target_function_id: 7, collection_id: 3 });
});

test('create refuses both --url and --target-function', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['lifecycle-hook', 'create', '-a', '2', '-u', 'https://x.test/h', '--target-function', '7', '-e', 'afterCreate'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /either --url or --target-function/i);
  assert.equal(s.requests.length, 0);
});

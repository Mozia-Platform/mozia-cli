// Webhook management (Core 1.4.0): subscription CRUD, enable/disable, one-time signing-secret
// handling on create and rotate, delivery history/inspect/retry, synthetic test delivery, event
// validation, pagination, destructive-op confirmation, 403 permission mapping, and secret
// redaction. Core is mocked by a local stub that records every request; config is redirected
// with MOZIA_CONFIG_DIR into a mkdtemp directory removed at the end. Nothing here reaches a real
// network or a developer's ~/.mozia.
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
const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-webhooks-'));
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

const subscription = (over = {}) => ({
  id: 5, name: 'orders', url: 'https://hooks.example.com/mozia', events: ['record.created'],
  collection_id: null, enabled: true, secret_version: 1,
  created_at: '2026-12-10T00:00:00.000000Z', updated_at: '2026-12-10T00:00:00.000000Z', ...over,
});

const delivery = (over = {}) => ({
  id: 11, event_id: '01JX8ZK4Q2', subscription_id: 5, status: 'failed', attempts: 3,
  last_status_code: 500, last_error_code: 'HTTP_5XX', response_summary: 'boom',
  next_attempt_at: null, last_attempt_at: '2026-12-10T00:05:00.000000Z', delivered_at: null,
  created_at: '2026-12-10T00:00:00.000000Z', ...over,
});

// ---------------------------------------------------------------------------------------
// Auth and command surface

test('webhook subcommands require login', async () => {
  const dir = freshDir();
  rmSync(join(dir, 'config.json'), { force: true });
  const r = await run(['webhook', 'list', '-a', '1'], { dir });
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /not logged in/i);
});

test('--help lists the webhook command', async () => {
  const dir = freshDir();
  const r = await run(['--help'], { dir });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /\bwebhook\b/);
});

test('webhook --help lists every operation', async () => {
  const dir = freshDir();
  const r = await run(['webhook', '--help'], { dir });
  assert.equal(r.code, 0, r.stderr);
  for (const cmd of ['list', 'inspect', 'create', 'update', 'enable', 'disable', 'rotate-secret', 'remove', 'deliveries', 'test']) {
    assert.match(r.stdout, new RegExp(`\\b${cmd}\\b`), `missing ${cmd}`);
  }
});

// ---------------------------------------------------------------------------------------
// list / inspect — pagination, route mapping, safe output

test('list hits GET /webhooks with clamp-able limit/skip and shows safe metadata', async () => {
  const s = await core({ 'GET /api/apps/2/webhooks': [200, { success: true, data: [subscription()], meta: { limit: 25, skip: 0, total: 1 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'list', '-a', '2', '-l', '10', '-s', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'GET');
  assert.equal(s.requests[0].query.get('limit'), '10');
  assert.equal(s.requests[0].query.get('skip'), '5');
  assert.match(r.stdout, /hooks\.example\.com/);
  assert.match(r.stdout, /record\.created/);
  assert.match(r.stdout, /Total: 1/);
});

test('list prints a friendly line when empty', async () => {
  const s = await core({ 'GET /api/apps/2/webhooks': [200, { success: true, data: [], meta: { limit: 25, skip: 0, total: 0 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'list', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /No webhook subscriptions found/);
});

test('inspect hits GET /webhooks/{id} and never contains a secret field', async () => {
  const s = await core({ 'GET /api/apps/2/webhooks/5': [200, { success: true, data: subscription() }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'inspect', '-a', '2', '-i', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /"id": 5/);
  assert.doesNotMatch(r.stdout, /signing_secret|secret"/);
});

// ---------------------------------------------------------------------------------------
// create — route+body mapping, required flags, event validation, one-time secret

test('create POSTs url+events and reveals the signing secret exactly once', async () => {
  const s = await core({ 'POST /api/apps/2/webhooks': [201, { success: true, data: { subscription: subscription(), signing_secret: SECRET } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'create', '-a', '2', '-u', 'https://hooks.example.com/mozia', '-e', 'record.created', 'record.updated', '-n', 'orders'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'POST');
  assert.deepEqual(s.requests[0].body, { url: 'https://hooks.example.com/mozia', events: ['record.created', 'record.updated'], name: 'orders' });
  assert.match(r.stdout, new RegExp(`Signing secret: ${SECRET}`));
  assert.match(r.stdout, /only time the signing secret is shown/i);
});

test('create passes collection_id when scoped', async () => {
  const s = await core({ 'POST /api/apps/2/webhooks': [201, { success: true, data: { subscription: subscription({ collection_id: 9 }), signing_secret: SECRET } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'create', '-a', '2', '-u', 'https://hooks.example.com/x', '-e', 'record.deleted', '-c', '9'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].body.collection_id, 9);
});

test('create requires --url and --event (commander enforces before any request)', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'create', '-a', '2'], { dir });
  s.close();
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /required option|--url|--event/i);
  assert.equal(s.requests.length, 0);
});

test('create refuses an http url locally and sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'create', '-a', '2', '-u', 'http://hooks.example.com/x', '-e', 'record.created'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /must start with https:\/\//);
  assert.equal(s.requests.length, 0);
});

test('create refuses an unsupported event locally and sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'create', '-a', '2', '-u', 'https://hooks.example.com/x', '-e', 'record.created', 'auth.login'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Unsupported event type\(s\): auth\.login/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// update — partial body, no signing_secret field, mutually-exclusive collection flags

test('update PATCHes only the fields given and never sends signing_secret', async () => {
  const s = await core({ 'PATCH /api/apps/2/webhooks/5': [200, { success: true, data: subscription({ enabled: false, events: ['record.deleted'] }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'update', '-a', '2', '-i', '5', '-e', 'record.deleted', '--enabled', 'false'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'PATCH');
  assert.deepEqual(s.requests[0].body, { events: ['record.deleted'], enabled: false });
  assert.ok(!('signing_secret' in s.requests[0].body));
});

test('update --clear-collection sends collection_id:null', async () => {
  const s = await core({ 'PATCH /api/apps/2/webhooks/5': [200, { success: true, data: subscription() }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'update', '-a', '2', '-i', '5', '--clear-collection'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].body.collection_id, null);
});

test('update refuses --collection together with --clear-collection and refuses an empty change', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const conflict = await run(['webhook', 'update', '-a', '2', '-i', '5', '-c', '9', '--clear-collection'], { dir });
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /one of --collection or --clear-collection/);

  const empty = await run(['webhook', 'update', '-a', '2', '-i', '5'], { dir });
  s.close();
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /Nothing to update/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// enable / disable — dedicated routes

test('enable and disable POST to their dedicated routes with no body', async () => {
  const s = await core({
    'POST /api/apps/2/webhooks/5/enable': [200, { success: true, data: subscription({ enabled: true }) }],
    'POST /api/apps/2/webhooks/5/disable': [200, { success: true, data: subscription({ enabled: false }) }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const en = await run(['webhook', 'enable', '-a', '2', '-i', '5'], { dir });
  assert.equal(en.code, 0, en.stderr);
  assert.equal(s.requests[0].method, 'POST');
  assert.match(s.requests[0].path, /\/enable$/);
  assert.equal(s.requests[0].body, undefined);

  const dis = await run(['webhook', 'disable', '-a', '2', '-i', '5'], { dir });
  s.close();
  assert.equal(dis.code, 0, dis.stderr);
  assert.match(s.requests[1].path, /\/disable$/);
});

// ---------------------------------------------------------------------------------------
// rotate-secret — one-time new secret + incremented version

test('rotate-secret POSTs and reveals the new secret and version once', async () => {
  const s = await core({ 'POST /api/apps/2/webhooks/5/rotate-secret': [200, { success: true, data: { signing_secret: SECRET, secret_version: 2 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'rotate-secret', '-a', '2', '-i', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[0].path, /\/rotate-secret$/);
  assert.match(r.stdout, /secret version 2/);
  assert.match(r.stdout, new RegExp(`Signing secret: ${SECRET}`));
  assert.match(r.stdout, /only time the new signing secret is shown/i);
});

// ---------------------------------------------------------------------------------------
// remove — destructive-op confirmation

test('remove --yes DELETEs without a prompt', async () => {
  const s = await core({ 'DELETE /api/apps/2/webhooks/5': [200, { success: true, message: 'Webhook subscription deleted.' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'remove', '-a', '2', '-i', '5', '-y'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'DELETE');
  assert.match(r.stdout, /Webhook subscription deleted/);
});

test('remove without --yes and a closed stdin is refused and sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'remove', '-a', '2', '-i', '5'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /needs confirmation/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// deliveries — list, inspect, retry eligibility

test('deliveries list hits the deliveries route and renders a table', async () => {
  const s = await core({ 'GET /api/apps/2/webhooks/5/deliveries': [200, { success: true, data: [delivery()], meta: { limit: 25, skip: 0, total: 1 } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'deliveries', 'list', '-a', '2', '-i', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /failed/);
  assert.match(r.stdout, /Total: 1/);
});

test('deliveries inspect hits the single-delivery route', async () => {
  const s = await core({ 'GET /api/apps/2/webhooks/5/deliveries/11': [200, { success: true, data: delivery() }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'deliveries', 'inspect', '-a', '2', '-i', '5', '-d', '11'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /"id": 11/);
});

test('deliveries retry POSTs to the retry route', async () => {
  const s = await core({ 'POST /api/apps/2/webhooks/5/deliveries/11/retry': [200, { success: true, data: delivery({ status: 'queued', attempts: 3 }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'deliveries', 'retry', '-a', '2', '-i', '5', '-d', '11'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'POST');
  assert.match(s.requests[0].path, /\/deliveries\/11\/retry$/);
  assert.match(r.stdout, /Re-enqueued delivery 11/);
});

test('deliveries retry on a non-retryable delivery surfaces the 409 with an explanation', async () => {
  const s = await core({
    'POST /api/apps/2/webhooks/5/deliveries/11/retry': [409, { success: false, message: 'Only a failed delivery can be retried; a delivered or in-flight delivery cannot.', code: 'CONFLICT' }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'deliveries', 'retry', '-a', '2', '-i', '5', '-d', '11'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /failed or cancelled delivery can be retried/i);
});

// ---------------------------------------------------------------------------------------
// test delivery

test('test enqueues a synthetic delivery (202) and prints it', async () => {
  const s = await core({ 'POST /api/apps/2/webhooks/5/test': [202, { success: true, data: { delivery: delivery({ status: 'queued' }) } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'test', '-a', '2', '-i', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(s.requests[0].path, /\/webhooks\/5\/test$/);
  assert.match(r.stdout, /Enqueued a test delivery/);
});

// ---------------------------------------------------------------------------------------
// id validation — a path separator is refused before any request

test('a webhook id with a path separator is refused before any request', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'inspect', '-a', '2', '-i', '5/../9'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--id must be a positive whole number/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// 403 permission mapping (reads vs writes)

test('a 403 on list explains the webhooks.read capability', async () => {
  const s = await core({ 'GET /api/apps/2/webhooks': [403, { success: false, message: 'This action is unauthorized.', code: 'FORBIDDEN' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'list', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /webhooks\.read/);
});

test('a 403 on create explains the webhooks.manage capability', async () => {
  const s = await core({ 'POST /api/apps/2/webhooks': [403, { success: false, message: 'This action is unauthorized.', code: 'FORBIDDEN' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'create', '-a', '2', '-u', 'https://hooks.example.com/x', '-e', 'record.created'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /webhooks\.manage/);
});

// ---------------------------------------------------------------------------------------
// Secret output + redaction
//
// The signing secret is server-generated and revealed only in the create/rotate response, on its
// own stdout line, with the "shown once" note. It is never written to CLI config and never
// appears in list/inspect/delivery output (asserted above). The remaining risk is a server that
// echoes the stored auth token in an error diagnostic: the token is registered on config load, so
// redact() must strip it before anything reaches the terminal.

test('the stored auth token is redacted if the server echoes it in a webhook error', async () => {
  const s = await core({
    'POST /api/apps/2/webhooks/5/test': (req) => [500, { success: false, message: `Internal error. seen header ${req.headers.authorization}`, code: 'SERVER_ERROR' }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['webhook', 'test', '-a', '2', '-i', '5'], { dir });
  s.close();
  assert.equal(r.code, 1);
  // The token (and its secret half) must not appear anywhere, even though the server echoed it.
  assert.doesNotMatch(r.stdout + r.stderr, /Qm4xR8sLp2VbN6cT0yHj3KdW9eF5gUa1oZiXqE7r0c1d2e3f/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(TOKEN.replace(/\|/g, '\\|')));
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-webhooks-')) {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

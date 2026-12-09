// Push management (Core 1.3.0): provider configuration, secure credential input, explicit
// targeting, scheduling, idempotency, notification history/cancel/retry, and sensitive-data
// redaction. Core is mocked by a local stub that records every request; config is redirected
// with MOZIA_CONFIG_DIR into a mkdtemp directory removed at the end. Nothing here reaches a
// real network or a developer's ~/.mozia.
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
const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-push-'));
let n = 0;
const freshDir = () => join(SCRATCH, `cfg-${++n}`);

const TOKEN = '7|Qm4xR8sLp2VbN6cT0yHj3KdW9eF5gUa1oZiXqE7r0c1d2e3f';
// Clearly fake, but shaped like a real service-account key so redaction and extraction are exercised.
const FAKE_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nMIIFAKEfakeFAKEfakeFAKEfakeFAKEfake0123456789abcdef\n-----END PRIVATE KEY-----\n';
const FAKE_P8 = '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49FAKEp8keyMATERIAL0123456789\n-----END PRIVATE KEY-----\n';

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

function writeFile(dir, name, contents) {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, contents, { mode: 0o600 });
  return p;
}

const providerMeta = (over = {}) => ({
  id: 3, provider: 'fcm', environment: 'production', enabled: true, version: 1,
  configured: true, metadata: { project_id: 'demo-proj' }, validated_at: null, ...over,
});

// ---------------------------------------------------------------------------------------
// Auth and command surface

test('push subcommands require login', async () => {
  const dir = freshDir();
  rmSync(join(dir, 'config.json'), { force: true });
  const r = await run(['push', 'providers', 'list', '-a', '1'], { dir });
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /not logged in/i);
});

test('--help lists the push command', async () => {
  const dir = freshDir();
  const r = await run(['--help'], { dir });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /\bpush\b/);
});

// ---------------------------------------------------------------------------------------
// Provider listing and inspection (safe metadata only)

test('providers list hits GET /push/providers and shows metadata', async () => {
  const s = await core({ 'GET /api/apps/2/push/providers': [200, { success: true, data: [providerMeta()] }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'providers', 'list', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'GET');
  assert.match(r.stdout, /fcm/);
  assert.match(r.stdout, /production/);
});

test('providers inspect finds a config by id and exits 1 when missing', async () => {
  const s = await core({ 'GET /api/apps/2/push/providers': [200, { success: true, data: [providerMeta({ id: 3 })] }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const found = await run(['push', 'providers', 'inspect', '-a', '2', '-i', '3'], { dir });
  assert.equal(found.code, 0, found.stderr);
  assert.match(found.stdout, /"id": 3/);

  const missing = await run(['push', 'providers', 'inspect', '-a', '2', '-i', '99'], { dir });
  s.close();
  assert.equal(missing.code, 1);
  assert.match(missing.stdout + missing.stderr, /No provider configuration 99/);
});

// ---------------------------------------------------------------------------------------
// Secure credential input: file and STDIN only, never an argument

test('configure fcm reads the service-account JSON from a file and sends the right body', async () => {
  const s = await core({ 'POST /api/apps/2/push/providers': [201, { success: true, data: providerMeta() }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const file = writeFile(dir, 'sa.json', JSON.stringify({ project_id: 'demo-proj', client_email: 'svc@demo.iam', private_key: FAKE_PRIVATE_KEY }));

  const r = await run(['push', 'providers', 'configure', 'fcm', '-a', '2', '--credentials-file', file], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, {
    provider: 'fcm',
    metadata: { project_id: 'demo-proj' },
    credentials: { client_email: 'svc@demo.iam', private_key: FAKE_PRIVATE_KEY },
  });
  // The private key reached the server but never the terminal.
  assert.doesNotMatch(r.stdout + r.stderr, /BEGIN PRIVATE KEY/);
});

test('configure fcm reads the service-account JSON from STDIN', async () => {
  const s = await core({ 'POST /api/apps/2/push/providers': [201, { success: true, data: providerMeta() }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const sa = JSON.stringify({ project_id: 'p', client_email: 'svc@demo.iam', private_key: FAKE_PRIVATE_KEY });

  const r = await run(['push', 'providers', 'configure', 'fcm', '-a', '2', '--credentials-stdin'], { dir, input: sa });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].body.credentials.private_key, FAKE_PRIVATE_KEY);
});

test('configure fcm refuses when no credential source is given and sends nothing', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'providers', 'configure', 'fcm', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--credentials-file|--credentials-stdin/);
  assert.equal(s.requests.length, 0);
});

test('there is no way to pass FCM credentials as a command-line argument', async () => {
  const dir = freshDir();
  seed(dir, { serverURL: 'http://127.0.0.1:9', token: TOKEN });
  const r = await run(['push', 'providers', 'configure', 'fcm', '-a', '2', '--private-key', FAKE_PRIVATE_KEY], { dir });
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /unknown option/i);
});

test('configure fcm --project-id overrides the project id and a missing one is refused', async () => {
  const s = await core({ 'POST /api/apps/2/push/providers': [201, { success: true, data: providerMeta() }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const noProject = writeFile(dir, 'noproj.json', JSON.stringify({ client_email: 'svc@demo.iam', private_key: FAKE_PRIVATE_KEY }));

  const refused = await run(['push', 'providers', 'configure', 'fcm', '-a', '2', '--credentials-file', noProject], { dir });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /project_id is required/);

  const ok = await run(['push', 'providers', 'configure', 'fcm', '-a', '2', '--project-id', 'flag-proj', '--credentials-file', noProject], { dir });
  s.close();
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(s.requests.at(-1).body.metadata.project_id, 'flag-proj');
});

test('configure apns reads the .p8 from a file and sends metadata plus p8_key', async () => {
  const s = await core({ 'POST /api/apps/2/push/providers': [201, { success: true, data: providerMeta({ provider: 'apns' }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const key = writeFile(dir, 'auth.p8', FAKE_P8);

  const r = await run([
    'push', 'providers', 'configure', 'apns', '-a', '2',
    '--team-id', 'TEAM123', '--key-id', 'KEY123', '--bundle-id', 'com.demo.app',
    '--environment', 'sandbox', '--key-file', key,
  ], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, {
    provider: 'apns',
    metadata: { team_id: 'TEAM123', key_id: 'KEY123', bundle_id: 'com.demo.app' },
    credentials: { p8_key: FAKE_P8 },
    environment: 'sandbox',
  });
  assert.doesNotMatch(r.stdout + r.stderr, /BEGIN PRIVATE KEY/);
});

test('configure apns requires team-id, key-id and bundle-id', async () => {
  const dir = freshDir();
  seed(dir, { serverURL: 'http://127.0.0.1:9', token: TOKEN });
  const r = await run(['push', 'providers', 'configure', 'apns', '-a', '2', '--key-stdin'], { dir, input: FAKE_P8 });
  // commander enforces the required options before the action runs.
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /team-id|required/i);
});

test('rotate fcm re-posts credentials to the same endpoint', async () => {
  const s = await core({ 'POST /api/apps/2/push/providers': [201, { success: true, data: providerMeta({ version: 2 }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const file = writeFile(dir, 'sa2.json', JSON.stringify({ project_id: 'p', client_email: 'svc@demo.iam', private_key: FAKE_PRIVATE_KEY }));
  const r = await run(['push', 'providers', 'rotate', 'fcm', '-a', '2', '--credentials-file', file], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'POST');
  assert.match(r.stdout, /Rotated credentials/);
});

// ---------------------------------------------------------------------------------------
// enable / disable / validate / remove

test('enable and disable PUT the enabled flag', async () => {
  const s = await core({ 'PUT /api/apps/2/push/providers/3': (req) => [200, { success: true, data: providerMeta({ enabled: req.body.enabled }) }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const enabled = await run(['push', 'providers', 'enable', '-a', '2', '-i', '3'], { dir });
  assert.equal(enabled.code, 0, enabled.stderr);
  assert.deepEqual(s.requests[0].body, { enabled: true });

  const disabled = await run(['push', 'providers', 'disable', '-a', '2', '-i', '3'], { dir });
  s.close();
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.deepEqual(s.requests[1].body, { enabled: false });
});

test('validate posts to the validate endpoint and exits 1 on an invalid config', async () => {
  const s = await core({
    'POST /api/apps/2/push/providers/3/validate': [200, { success: true, data: { validated: false, config: providerMeta({ enabled: false }) } }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'providers', 'validate', '-a', '2', '-i', '3'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stdout, /Invalid/);
});

test('remove deletes the configuration', async () => {
  const s = await core({ 'DELETE /api/apps/2/push/providers/3': [200, { success: true, data: { deleted: true } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'providers', 'remove', '-a', '2', '-i', '3'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].method, 'DELETE');
  assert.match(r.stdout, /Removed provider configuration 3/);
});

test('a 403 on configure explains the missing permission', async () => {
  const s = await core({ 'POST /api/apps/2/push/providers': [403, { success: false, message: 'This action is unauthorized.', code: 'FORBIDDEN' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const file = writeFile(dir, 'sa.json', JSON.stringify({ project_id: 'p', client_email: 'svc@demo.iam', private_key: FAKE_PRIVATE_KEY }));
  const r = await run(['push', 'providers', 'configure', 'fcm', '-a', '2', '--credentials-file', file], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /update permission on app 2/);
});

// ---------------------------------------------------------------------------------------
// send: explicit targeting, broadcast, data, idempotency, scheduling

const sendOk = (over = {}) => [200, { success: true, data: { notification_id: 10, status: 'queued', scheduled_at: null, deliveries: 1, ...over } }];

test('send to installations sends installation_ids only', async () => {
  const s = await core({ 'POST /api/apps/2/push/send': sendOk() });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'send', '-a', '2', '-t', 'Hi', '-b', 'There', '--installations', '4,5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { title: 'Hi', body: 'There', installation_ids: [4, 5] });
});

test('send to app-users and channels uses the matching field', async () => {
  const s = await core({ 'POST /api/apps/2/push/send': sendOk() });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const users = await run(['push', 'send', '-a', '2', '-t', 'Hi', '-b', 'B', '--app-users', '7'], { dir });
  assert.equal(users.code, 0, users.stderr);
  assert.deepEqual(s.requests[0].body.app_user_ids, [7]);

  const channels = await run(['push', 'send', '-a', '2', '-t', 'Hi', '-b', 'B', '--channels', 'news, ops'], { dir });
  s.close();
  assert.equal(channels.code, 0, channels.stderr);
  assert.deepEqual(s.requests[1].body.channels, ['news', 'ops']);
});

test('legacy --users sends user_ids', async () => {
  const s = await core({ 'POST /api/apps/2/push/send': sendOk() });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'send', '-a', '2', '-t', 'Hi', '-b', 'B', '--users', '9'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body.user_ids, [9]);
});

test('explicit broadcast sends broadcast:true', async () => {
  const s = await core({ 'POST /api/apps/2/push/send': sendOk() });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'send', '-a', '2', '-t', 'Hi', '-b', 'B', '--broadcast'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { title: 'Hi', body: 'B', broadcast: true });
});

test('send with no target is refused locally and nothing is sent', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'send', '-a', '2', '-t', 'Hi', '-b', 'B'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /A target is required/);
  assert.equal(s.requests.length, 0);
});

test('send refuses conflicting targets and broadcast combined with a target, locally', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const conflict = await run(['push', 'send', '-a', '2', '-t', 'H', '-b', 'B', '--installations', '1', '--channels', 'x'], { dir });
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /exactly one targeting mode/);

  const both = await run(['push', 'send', '-a', '2', '-t', 'H', '-b', 'B', '--broadcast', '--channels', 'x'], { dir });
  s.close();
  assert.equal(both.code, 1);
  assert.match(both.stderr, /broadcast cannot be combined/);
  assert.equal(s.requests.length, 0);
});

test('send passes a JSON data payload and refuses a non-object', async () => {
  const s = await core({ 'POST /api/apps/2/push/send': sendOk() });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const ok = await run(['push', 'send', '-a', '2', '-t', 'H', '-b', 'B', '--broadcast', '-d', '{"url":"x"}'], { dir });
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(s.requests[0].body.data, { url: 'x' });

  const bad = await run(['push', 'send', '-a', '2', '-t', 'H', '-b', 'B', '--broadcast', '-d', '[1,2]'], { dir });
  s.close();
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--data must be a JSON object/);
});

test('send forwards an idempotency key, and a 409 conflict is explained', async () => {
  const s = await core({
    'POST /api/apps/2/push/send': (req) => (req.body.idempotency_key === 'dup'
      ? [409, { success: false, message: 'Already accepted.', code: 'PUSH_IDEMPOTENCY_CONFLICT' }]
      : sendOk()),
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const ok = await run(['push', 'send', '-a', '2', '-t', 'H', '-b', 'B', '--broadcast', '--idempotency-key', 'abc'], { dir });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(s.requests[0].body.idempotency_key, 'abc');

  const dup = await run(['push', 'send', '-a', '2', '-t', 'H', '-b', 'B', '--broadcast', '--idempotency-key', 'dup'], { dir });
  s.close();
  assert.equal(dup.code, 1);
  assert.match(dup.stderr, /already accepted|idempotency key/i);
});

test('schedule converts a timezone-aware instant to UTC and refuses a zoneless time', async () => {
  const s = await core({ 'POST /api/apps/2/push/send': sendOk({ status: 'scheduled', scheduled_at: '2026-12-25T07:00:00.000Z' }) });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const scheduled = await run(['push', 'send', '-a', '2', '-t', 'H', '-b', 'B', '--broadcast', '--schedule-at', '2026-12-25T09:00:00+02:00'], { dir });
  assert.equal(scheduled.code, 0, scheduled.stderr);
  assert.equal(s.requests[0].body.scheduled_at, '2026-12-25T07:00:00.000Z');

  const zoneless = await run(['push', 'send', '-a', '2', '-t', 'H', '-b', 'B', '--broadcast', '--schedule-at', '2026-12-25T09:00:00'], { dir });
  s.close();
  assert.equal(zoneless.code, 1);
  assert.match(zoneless.stderr, /must include a timezone/);
});

test('send surfaces 501 PUSH_UNAVAILABLE and exits 1', async () => {
  const s = await core({ 'POST /api/apps/2/push/send': [501, { success: false, message: 'Push is unavailable.', code: 'PUSH_UNAVAILABLE' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'send', '-a', '2', '-t', 'H', '-b', 'B', '--broadcast'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not available|Nothing was sent/i);
});

// ---------------------------------------------------------------------------------------
// notifications: history, detail with delivery counts, cancel, retry

test('notifications list renders history', async () => {
  const s = await core({
    'GET /api/apps/2/push/notifications': [200, { success: true, data: [{ id: 'n1', status: 'provider_accepted', title: 'Hi', created_at: 't' }], meta: { total: 1 } }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'notifications', 'list', '-a', '2'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /provider_accepted/);
  assert.match(r.stdout, /Total: 1/);
});

test('notifications get prints delivery status counts', async () => {
  const s = await core({
    'GET /api/apps/2/push/notifications/n1': [200, { success: true, data: { id: 'n1', status: 'processing', delivery_status_counts: { provider_accepted: 3, failed: 1 } } }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'notifications', 'get', '-a', '2', '-i', 'n1'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Delivery status counts/);
  assert.match(r.stdout, /provider_accepted: 3/);
});

test('notifications cancel and retry hit the right methods', async () => {
  const s = await core({
    'DELETE /api/apps/2/push/notifications/n1': [200, { success: true, data: { status: 'cancelled' } }],
    'POST /api/apps/2/push/notifications/n1/retry': [200, { success: true, data: { retried: 2 } }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });

  const cancel = await run(['push', 'notifications', 'cancel', '-a', '2', '-i', 'n1'], { dir });
  assert.equal(cancel.code, 0, cancel.stderr);
  assert.equal(s.requests[0].method, 'DELETE');

  const retry = await run(['push', 'notifications', 'retry', '-a', '2', '-i', 'n1'], { dir });
  s.close();
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(s.requests[1].method, 'POST');
  assert.match(s.requests[1].path, /\/retry$/);
});

test('a notification id with a path separator is refused before any request', async () => {
  const s = await core();
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['push', 'notifications', 'get', '-a', '2', '-i', '1/../9'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--id must be a notification id/);
  assert.equal(s.requests.length, 0);
});

// ---------------------------------------------------------------------------------------
// Redaction: a server that echoes a credential must not leak it to the terminal

test('a provider private key is redacted if the server echoes it in an error', async () => {
  const s = await core({
    'POST /api/apps/2/push/providers': (req) => [422, {
      success: false, message: `Validation failed near ${req.body.credentials.private_key}`, code: 'VALIDATION_ERROR',
      errors: { 'credentials.private_key': [`Rejected: ${req.body.credentials.private_key}`] },
    }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const file = writeFile(dir, 'sa.json', JSON.stringify({ project_id: 'p', client_email: 'svc@demo.iam', private_key: FAKE_PRIVATE_KEY }));
  const r = await run(['push', 'providers', 'configure', 'fcm', '-a', '2', '--credentials-file', file], { dir });
  s.close();
  assert.equal(r.code, 1);
  // The key material must not appear anywhere in the output, even though the server echoed it.
  assert.doesNotMatch(r.stdout + r.stderr, /MIIFAKEfake/);
  assert.doesNotMatch(r.stdout + r.stderr, /BEGIN PRIVATE KEY/);
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-push-')) {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

// One-time key provisioning: `apps create` prints the keys Core issues with a new app
// (initial_keys), `keys create --name`, and `keys list` showing names, fingerprints and
// status instead of a masked value the server never sends.
//
// Raw key values may appear on stdout only. Every test checks stderr for anything shaped
// like a value, and the config directory for the values themselves. Older Core (1.0.x),
// which returns no initial_keys and none of the new key fields, is covered alongside.
//
// The only thing mocked is Core: a local stub records every request. Config is redirected
// with MOZIA_CONFIG_DIR into a mkdtemp directory removed at the end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-keys-'));
let n = 0;
const freshDir = () => join(SCRATCH, `cfg-${++n}`);

const TOKEN = '7|Qm4xR8sLp2VbN6cT0yHj3KdW9eF5gUa1oZiXqE7r0c1d2e3f';
const CLIENT_RAW = 'mz_client_Ab3dE5gH7jK9mN1pQ3sT5vX7zA9cE1gI3kM5oQ7sU9';
const REST_RAW = 'mz_rest_Zy8xW6vU4tS2rQ0pO8nM6lK4jI2hG0fE8dC6bA4z9c1e';
const VALUE_SHAPE = /mz_[a-z]+_[A-Za-z0-9]{20,}/;

function run(args, { dir, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENTRY, ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: dir, NO_COLOR: '1', MOZIA_EMAIL: '', MOZIA_PASSWORD: '', MOZIA_DEBUG: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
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
      const [status, body] = reply;
      res.writeHead(status, { 'Content-Type': 'application/json' });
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

// Every file under the config directory, as text.
function configText(dir) {
  let out = '';
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    out += statSync(path).isDirectory() ? configText(path) : readFileSync(path, 'utf8');
  }
  return out;
}

function assertDiscipline(r, dir) {
  assert.doesNotMatch(r.stderr, VALUE_SHAPE, `stderr must never carry a key value:\n${r.stderr}`);
  const stored = configText(dir);
  assert.ok(!stored.includes(CLIENT_RAW) && !stored.includes(REST_RAW), 'the config directory must never hold a key value');
  assert.doesNotMatch(stored, VALUE_SHAPE);
  assert.doesNotMatch(r.stdout + r.stderr, /undefined|\bnull\b/);
}

// The AppKey resource of the provisioning Core (fix/api-keys-p0-01).
function appKey(over = {}) {
  return {
    id: 11, app_id: 5, name: 'Default client key', key_type: 'client_key', key_type_label: 'Client Key',
    key_type_description: 'Public key for client apps.', key_hint: 'mz_client_…sU9',
    is_secret: false, is_master: false, is_identifier: false, is_dashboard_key: false, hash_only: true,
    scopes: null, expires_at: null, is_expired: false, is_revoked: false, is_active: true, status: 'active',
    last_used_at: null, revoked_at: null, created_at: '2026-11-25T10:00:00.000000Z', updated_at: '2026-11-25T10:00:00.000000Z',
    ...over,
  };
}
const CLIENT_KEY = appKey();
const SERVER_KEY = appKey({ id: 12, name: 'Server key', key_type: 'rest_api_key', key_type_label: 'REST API Key', key_hint: 'mz_rest_…9c1e', is_secret: true });

const APP = { id: 5, name: 'Blog', slug: 'blog', description: null };

function appsCreateReply(req) {
  const initial = [{ key: CLIENT_KEY, raw_key: CLIENT_RAW }];
  if (req.body.with_server_key === true) initial.push({ key: SERVER_KEY, raw_key: REST_RAW });
  return [201, { success: true, data: { ...APP, initial_keys: initial, warning: 'Store these keys securely. They will not be shown again.' } }];
}
const collectionReply = (req) => [201, { success: true, data: { id: 30 + req.body.name.length, name: req.body.name, app_id: 5 } }];

// ---------------------------------------------------------------------------------------
// apps create on the provisioning Core

test('apps create prints the initial client key: value alone on a stdout line, notes on stderr', async () => {
  const s = await core({ 'POST /api/apps': appsCreateReply });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'create', '--name', 'Blog'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { name: 'Blog', description: null }, 'with_server_key is not sent unless asked for');
  const lines = r.stdout.split('\n');
  assert.ok(lines.includes(CLIENT_RAW), 'the value is on a line of its own');
  assert.equal(r.stdout.split(CLIENT_RAW).length, 2, 'the value is printed exactly once');
  assert.match(r.stdout, /^Public key: Default client key \(client_key\)$/m);
  assert.match(r.stdout, /^Fingerprint: mz_client_…sU9$/m);
  assert.match(r.stdout, /SDK: use the public client key above as the SDK appKey/);
  assert.doesNotMatch(r.stdout, /rest_api_key/, 'no unconditional server-key suggestion');
  assert.match(r.stderr, /Shown once — store it now; if you lose it, rotate the key\./);
  assert.match(r.stderr, /stdout is not a terminal; the key value was written to stdout/);
  assert.doesNotMatch(r.stderr, /never put it in a browser/, 'a public key gets no server-key warning');
  assert.doesNotMatch(r.stderr, /did not return a key/);
  assertDiscipline(r, dir);
});

test('apps create --with-server-key sends with_server_key and prints both keys, server key warned', async () => {
  const s = await core({ 'POST /api/apps': appsCreateReply });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'create', '--name', 'Blog', '--with-server-key'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { name: 'Blog', description: null, with_server_key: true });
  const lines = r.stdout.split('\n');
  assert.ok(lines.includes(CLIENT_RAW) && lines.includes(REST_RAW));
  assert.ok(r.stdout.indexOf(CLIENT_RAW) < r.stdout.indexOf(REST_RAW));
  assert.match(r.stdout, /^Secret key: Server key \(rest_api_key\)$/m);
  assert.match(r.stdout, /^Fingerprint: mz_rest_…9c1e$/m);
  assert.match(r.stderr, /Server key — never put it in a browser or mobile app\./);
  assert.match(r.stderr, /the key values were written to stdout/);
  assertDiscipline(r, dir);
});

test('apps create prints the key before any collection is created, and keeps it when one fails', async () => {
  // The failing collection request echoes the client key value: the error must still be redacted.
  const s = await core({
    'POST /api/apps': appsCreateReply,
    'POST /api/apps/5/collections': [500, { success: false, message: `Server error near ${CLIENT_RAW}`, code: 'SERVER_ERROR' }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'create', '--name', 'Blog', '--template', 'blog'], { dir });
  s.close();
  assert.equal(r.code, 1, 'a failed collection request keeps exit 1');
  assert.deepEqual(s.requests.map((q) => `${q.method} ${q.path}`), ['POST /api/apps', 'POST /api/apps/5/collections']);
  assert.ok(r.stdout.split('\n').includes(CLIENT_RAW), 'the key was printed before the failure');
  assert.match(r.stdout, /Created app "Blog" \(id: 5\)/);
  assert.match(r.stderr, /\(HTTP 500, SERVER_ERROR\)/);
  assert.match(r.stderr, /redacted/);
  assertDiscipline(r, dir);
});

test('apps create --template blog on the provisioning Core: keys, then collections, then hints', async () => {
  const s = await core({ 'POST /api/apps': appsCreateReply, 'POST /api/apps/5/collections': collectionReply });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'create', '--name', 'Blog', '--template', 'blog'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].path, '/api/apps');
  assert.ok(s.requests.slice(1).every((q) => q.path === '/api/apps/5/collections'));
  assert.ok(r.stdout.indexOf(CLIENT_RAW) < r.stdout.indexOf('Template: Blog'));
  assert.match(r.stdout, /posts/);
  assert.match(r.stdout, /Next: mozia collections permissions --app 5 --collection \d+ --app-user create,read/);
  assert.match(r.stdout, /Then: mozia records create --app 5 --collection \d+/);
  assertDiscipline(r, dir);
});

// ---------------------------------------------------------------------------------------
// apps create on Core 1.0.x (no initial_keys)

for (const extra of [[], ['--with-server-key']]) {
  test(`apps create ${extra.join(' ')} on an older Core: guidance line, exit 0`.replace('  ', ' '), async () => {
    const s = await core({ 'POST /api/apps': [201, { success: true, data: APP }] });
    const dir = freshDir();
    seed(dir, { serverURL: s.url, token: TOKEN });
    const r = await run(['apps', 'create', '--name', 'Blog', ...extra], { dir });
    s.close();
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /This server did not return a key; create one with: mozia keys create --app 5 --type client_key/);
    assert.match(r.stdout, /Created app "Blog" \(id: 5\)/);
    assert.match(r.stdout, /Next: mozia collections create --app 5 --name posts/);
    assert.doesNotMatch(r.stdout, /SDK: use the public client key/);
    assert.doesNotMatch(r.stderr, /Shown once/);
    assertDiscipline(r, dir);
  });
}

test('apps create ignores malformed initial_keys entries instead of printing undefined', async () => {
  const s = await core({ 'POST /api/apps': [201, { success: true, data: { ...APP, initial_keys: [null, { key: CLIENT_KEY }, { raw_key: CLIENT_RAW }] } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'create', '--name', 'Blog'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /did not return a key/);
  assertDiscipline(r, dir);
});

test('apps create: a 401 is handled as before and prints no key', async () => {
  const s = await core({ 'POST /api/apps': [401, { success: false, message: 'Unauthenticated.', code: 'UNAUTHENTICATED' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['apps', 'create', '--name', 'Blog', '--with-server-key'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /Unauthenticated\. \(HTTP 401, UNAUTHENTICATED\)/);
  assert.match(r.stderr, /Run: mozia login/);
  assert.doesNotMatch(r.stderr, /did not return a key/);
});

// Python's pty module is Unix-only; the behaviour under test is platform-independent.
test('apps create on a terminal prints the value without the redirect note', { skip: process.platform === 'win32' && 'needs a POSIX pseudo-terminal (Python pty is Unix-only)' }, async () => {
  const s = await core({ 'POST /api/apps': appsCreateReply });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const out = await new Promise((resolve) => {
    const child = spawn('python3', [join(ROOT, 'test', 'helpers', 'pty-run.py'), '--script', '[]', process.execPath, ENTRY, 'apps', 'create', '--name', 'Blog'], {
      env: { ...process.env, MOZIA_CONFIG_DIR: dir, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let text = '';
    child.stdout.on('data', (d) => (text += d));
    child.stderr.on('data', (d) => (text += d));
    child.on('close', (code) => resolve({ code, text }));
  });
  s.close();
  assert.equal(out.code, 0, out.text);
  assert.ok(out.text.split(/\r?\n/).includes(CLIENT_RAW), out.text);
  assert.match(out.text, /Shown once — store it now/);
  assert.doesNotMatch(out.text, /not a terminal/);
});

// ---------------------------------------------------------------------------------------
// keys create

test('keys create --name sends the name and shows it with the fingerprint; value only on stdout', async () => {
  const s = await core({
    'POST /api/apps/5/keys': (req) => [201, { success: true, data: { key: { ...SERVER_KEY, name: req.body.name }, raw_key: REST_RAW, warning: 'Store this key securely. It will not be shown again.' } }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['keys', 'create', '-a', '5', '-t', 'rest_api_key', '--name', 'CI server'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(s.requests[0].body, { key_type: 'rest_api_key', name: 'CI server', expires_at: null });
  assert.match(r.stdout, /^Created rest_api_key for app 5$/m);
  assert.match(r.stdout, /^Name: CI server$/m);
  assert.ok(r.stdout.split('\n').includes(`Raw key: ${REST_RAW}`), 'the existing Raw key line is kept');
  assert.equal(r.stdout.split(REST_RAW).length, 2, 'the value is printed exactly once');
  assert.match(r.stdout, /^Fingerprint: mz_rest_…9c1e$/m);
  assert.match(r.stdout, /This is the only time the raw key is shown\./);
  assert.match(r.stderr, /Server key — never put it in a browser or mobile app\./);
  assert.match(r.stderr, /Shown once — store it now/);
  assert.match(r.stderr, /stdout is not a terminal/);
  assertDiscipline(r, dir);
});

test('keys create -n is the short form of --name', async () => {
  const s = await core({ 'POST /api/apps/5/keys': [201, { success: true, data: { key: CLIENT_KEY, raw_key: CLIENT_RAW } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['keys', 'create', '-a', '5', '-t', 'client_key', '-n', 'Web'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(s.requests[0].body.name, 'Web');
  assert.doesNotMatch(r.stderr, /never put it in a browser/, 'a public key gets no server-key warning');
  assertDiscipline(r, dir);
});

test('keys create against an older Core: no name or fingerprint lines, nothing undefined', async () => {
  const s = await core({ 'POST /api/apps/5/keys': [201, { success: true, data: { key: { id: 2, key_type: 'rest_api_key', is_revoked: false }, raw_key: REST_RAW, warning: 'Store it.' } }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['keys', 'create', '-a', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /^Name:|^Fingerprint:/m);
  assert.ok(r.stdout.split('\n').includes(`Raw key: ${REST_RAW}`));
  assert.match(r.stderr, /Server key — never put it/, 'secret decided from the type when is_secret is absent');
  assertDiscipline(r, dir);
});

// ---------------------------------------------------------------------------------------
// keys list

test('keys list shows name, type, fingerprint, status and dates, and no masked_key column', async () => {
  const s = await core({
    'GET /api/apps/5/keys': [200, { success: true, data: [
      CLIENT_KEY,
      { ...SERVER_KEY, status: 'revoked', is_revoked: true, is_active: false, revoked_at: '2026-11-25T11:00:00.000000Z', last_used_at: '2026-11-25T10:30:00.000000Z' },
      appKey({ id: 13, name: null, key_hint: null, expires_at: '2026-11-01T00:00:00.000000Z', is_expired: true, status: 'expired' }),
    ], meta: { total: 3, limit: 20, skip: 0 } }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['keys', 'list', '-a', '5', '--include-revoked'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  for (const column of ['name', 'type', 'fingerprint', 'status', 'created_at', 'expires_at', 'last_used_at']) {
    assert.match(r.stdout, new RegExp(`\\b${column}\\b`), column);
  }
  assert.doesNotMatch(r.stdout, /masked_key/);
  assert.match(r.stdout, /Default client key/);
  assert.match(r.stdout, /mz_client_…sU9/);
  assert.match(r.stdout, /mz_rest_…9c1e/);
  assert.match(r.stdout, /revoked/);
  assert.match(r.stdout, /expired/);
  assert.match(r.stdout, /2026-11-25T10:30:00/);
  assert.match(r.stdout, /Total: 3/);
  assertDiscipline(r, dir);
});

test('keys list against an older Core: missing fields are "-", status read from the flags', async () => {
  const s = await core({
    'GET /api/apps/5/keys': [200, { success: true, data: [
      { id: 1, key_type: 'client_key', masked_key: 'mz_client_***', is_revoked: false, expires_at: null, created_at: '2026-01-01T00:00:00Z' },
      { id: 2, key_type: 'rest_api_key', is_revoked: true },
      { id: 3, key_type: 'master_key' },
    ], meta: { total: 3, limit: 20, skip: 0 } }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['keys', 'list', '-a', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /active/);
  assert.match(r.stdout, /revoked/);
  assert.match(r.stdout, /'-'/);
  assert.doesNotMatch(r.stdout, /last_used_at/, 'no last_used_at column when the server does not report it');
  assert.doesNotMatch(r.stdout, /mz_client_\*\*\*/, 'masked_key is no longer shown');
  assertDiscipline(r, dir);
});

test('keys list never shows a value, even if a server put one where the fingerprint goes', async () => {
  const s = await core({
    'GET /api/apps/5/keys': [200, { success: true, data: [{ ...CLIENT_KEY, key_hint: CLIENT_RAW, raw_key: CLIENT_RAW, key: CLIENT_RAW }] }],
  });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['keys', 'list', '-a', '5'], { dir });
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, VALUE_SHAPE);
});

test('keys list: a 403 (no key-management permission) explains itself, exit 1', async () => {
  const s = await core({ 'GET /api/apps/5/keys': [403, { success: false, message: 'This action is unauthorized.', code: 'FORBIDDEN' }] });
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const r = await run(['keys', 'list', '-a', '5'], { dir });
  s.close();
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /This action is unauthorized\. \(HTTP 403, FORBIDDEN\)/);
  assert.match(r.stderr, /Listing keys needs the key-management permission on app 5/);
  assert.doesNotMatch(r.stderr, /mozia login/);
});

test('keys list and keys create: a 401 is handled as before', async () => {
  const s = await core({}, [401, { success: false, message: 'Unauthenticated.', code: 'UNAUTHENTICATED' }]);
  const dir = freshDir();
  seed(dir, { serverURL: s.url, token: TOKEN });
  const l = await run(['keys', 'list', '-a', '5'], { dir });
  const c = await run(['keys', 'create', '-a', '5', '--name', 'x'], { dir });
  s.close();
  for (const r of [l, c]) {
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'Unauthenticated. (HTTP 401, UNAUTHENTICATED)\nYour login expired or was revoked. Run: mozia login\n');
  }
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-keys-')) {
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

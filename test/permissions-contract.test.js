// What `collections permissions` actually sends, asserted against the Core 1.0 RC1 contract
// for PUT /api/apps/{app}/collections/{collection}:
//
// - Each map is written per column: a column left out of the body is left alone.
// - A map that is present replaces the stored one; `null` closes the collection to that
//   audience (default-deny).
// - Only boolean `true` grants. `public_key_permissions` accepts `read` alone; create, update
//   and delete are refused with 422.
//
// The only thing mocked is the server: a local stub records every request, so these tests
// check the method, path and exact body, and that nothing is sent when input is refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');

// Explicitly created temp dir; removed at the end by its own absolute path only.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), 'mozia-cli-perm-test-'));

// `input` undefined: stdin is closed, as in CI or a cron job. Otherwise it is written and closed.
function run(args, { input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENTRY, ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: CONFIG_DIR, NO_COLOR: '1' },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    if (input !== undefined) {
      child.stdin.write(input);
      child.stdin.end();
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

// A stub Core: GET returns the stored maps, PUT stores what it is sent and echoes it back,
// unless `reply` overrides the response.
async function core({ reply } = {}) {
  const requests = [];
  const stored = { app_user_permissions: null, public_key_permissions: null };
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, body, auth: req.headers.authorization, accept: req.headers.accept });
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (reply) return send(...reply);
      if (req.method === 'PUT') Object.assign(stored, body);
      send(200, { success: true, data: { id: 7, name: 'notes', app_id: 1, ...stored } });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(join(CONFIG_DIR, 'config.json'), JSON.stringify({ serverURL: `http://127.0.0.1:${srv.address().port}`, token: 'tok' }));
  return { requests, close: () => srv.close() };
}

const perms = (...extra) => ['collections', 'permissions', '--app', '1', '--collection', '7', ...extra];
const puts = (requests) => requests.filter((r) => r.method === 'PUT');

test('no flags: one GET of the collection, nothing written', async () => {
  const s = await core();
  const r = await run(perms());
  s.close();
  assert.equal(r.code, 0);
  assert.deepEqual(s.requests.map((q) => `${q.method} ${q.url}`), ['GET /api/apps/1/collections/7']);
  assert.match(r.stdout, /app users:\s+none/);
});

test('--app-user sends only the app-user map, as the full replacement set', async () => {
  const s = await core();
  const r = await run(perms('--app-user', 'Read, create,read'));
  s.close();
  assert.equal(r.code, 0);
  assert.equal(puts(s.requests).length, 1);
  assert.equal(puts(s.requests)[0].url, '/api/apps/1/collections/7');
  // Exactly these keys, each the boolean true; the public map is absent so Core leaves it alone.
  assert.deepEqual(puts(s.requests)[0].body, { app_user_permissions: { read: true, create: true } });
});

test('--revoke-app-user sends null for the app-user map only', async () => {
  const s = await core();
  const r = await run(perms('--revoke-app-user'));
  s.close();
  assert.equal(r.code, 0);
  assert.deepEqual(puts(s.requests)[0].body, { app_user_permissions: null });
});

test('--public-read --yes sends read and nothing else for the public map', async () => {
  const s = await core();
  const r = await run(perms('--public-read', '--yes'));
  s.close();
  assert.equal(r.code, 0);
  assert.deepEqual(puts(s.requests)[0].body, { public_key_permissions: { read: true } });
});

test('--revoke-public sends null for the public map only', async () => {
  const s = await core();
  const r = await run(perms('--revoke-public'));
  s.close();
  assert.equal(r.code, 0);
  assert.deepEqual(puts(s.requests)[0].body, { public_key_permissions: null });
});

test('both audiences in one call are written in a single PUT', async () => {
  const s = await core();
  const r = await run(perms('--app-user', 'read', '--public-read', '--yes'));
  s.close();
  assert.equal(r.code, 0);
  assert.equal(puts(s.requests).length, 1);
  assert.deepEqual(puts(s.requests)[0].body, { app_user_permissions: { read: true }, public_key_permissions: { read: true } });
});

test('the dashboard token is sent as a bearer token, asking for JSON', async () => {
  const s = await core();
  await run(perms('--app-user', 'read'));
  s.close();
  assert.equal(puts(s.requests)[0].auth, 'Bearer tok');
  assert.equal(puts(s.requests)[0].accept, 'application/json');
});

for (const [app, collection] of [['abc', '7'], ['0', '7'], ['-1', '7'], ['1/../2', '7'], ['1', '1.5']]) {
  test(`--app "${app}" --collection "${collection}" is refused before any request`, async () => {
    const s = await core();
    const r = await run(['collections', 'permissions', '--app', app, '--collection', collection, '--app-user', 'read']);
    s.close();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /positive integer/);
    assert.equal(s.requests.length, 0);
  });
}

for (const actions of ['read,admin', 'write', ' , ']) {
  test(`--app-user "${actions}" is refused before any request`, async () => {
    const s = await core();
    const r = await run(perms('--app-user', actions));
    s.close();
    assert.equal(r.code, 1);
    assert.equal(s.requests.length, 0);
  });
}

test('conflicting grant and revoke flags are refused before any request', async () => {
  const s = await core();
  const a = await run(perms('--app-user', 'read', '--revoke-app-user'));
  const b = await run(perms('--public-read', '--revoke-public'));
  s.close();
  assert.equal(a.code, 1);
  assert.equal(b.code, 1);
  assert.equal(s.requests.length, 0);
});

test('--public-read answered "n" writes nothing', async () => {
  const s = await core();
  const r = await run(perms('--public-read'), { input: 'n\n' });
  s.close();
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Aborted/);
  assert.equal(puts(s.requests).length, 0);
});

test('--public-read answered "y" grants read', async () => {
  const s = await core();
  const r = await run(perms('--public-read'), { input: 'y\n' });
  s.close();
  assert.equal(r.code, 0);
  assert.deepEqual(puts(s.requests)[0].body, { public_key_permissions: { read: true } });
});

// Fails closed: with no terminal the prompt cannot be answered and nothing is written. The
// exit is currently an interrupt rather than a clean exit 1 with a message; the assertion is
// deliberately only "not success, nothing sent" so it holds before and after that is fixed.
test('--public-read without --yes and with no stdin writes nothing and does not report success', async () => {
  const s = await core();
  const r = await run(perms('--public-read'));
  s.close();
  assert.notEqual(r.code, 0);
  assert.equal(puts(s.requests).length, 0);
});

test('a 422 from Core exits 1 and prints the per-field reason', async () => {
  const s = await core({ reply: [422, { message: 'The given data was invalid.', errors: { 'public_key_permissions.create': ['Public app keys cannot be granted write access.'] } }] });
  const r = await run(perms('--public-read', '--yes'));
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /public_key_permissions\.create: Public app keys cannot be granted write access\./);
});

test('a 403 from Core (no app.update) exits 1', async () => {
  const s = await core({ reply: [403, { message: 'This action is unauthorized.' }] });
  const r = await run(perms('--app-user', 'read'));
  s.close();
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unauthorized/i);
});

test.after(() => rmSync(CONFIG_DIR, { recursive: true, force: true }));

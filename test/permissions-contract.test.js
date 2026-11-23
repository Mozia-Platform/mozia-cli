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

// The same, on a pseudo-terminal, typing `answer` at the prompt. The CLI only prompts on a
// real terminal, so this is the only way to exercise an interactive answer.
const PTY = join(ROOT, 'test', 'helpers', 'pty-run.py');
// Python's pty module is Unix-only (it needs termios), so on Windows there is no terminal to
// give the CLI from here. The prompt itself is platform-independent; these run on Linux/macOS.
const NO_PTY = process.platform === 'win32' && 'needs a POSIX pseudo-terminal (Python pty is Unix-only)';
function runOnTerminal(args, answer) {
  return new Promise((resolve) => {
    const child = spawn('python3', [PTY, answer, process.execPath, ENTRY, ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: CONFIG_DIR, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stdout += d));
    child.on('error', (error) => resolve({ code: null, stdout: `could not start python3: ${error.message}` }));
    child.on('close', (code) => resolve({ code, stdout }));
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

// Canonical positive decimal ids only. Each of these is something Number() used to accept
// or round (0x1, 1e0, 1.0, padding, 2^53 + 1), or is plainly not an id.
const REJECTED_IDS = ['0', '-1', '1.5', '1.0', '1e0', '0x1', '0b1', '+1', '01', ' 7', '7 ', '7\n',
  'abc', '', '1/../2', '9007199254740992', '9007199254740993'];
for (const raw of REJECTED_IDS) {
  for (const flag of ['--app', '--collection']) {
    test(`${flag} ${JSON.stringify(raw)} is refused before any request`, async () => {
      const s = await core();
      const args = flag === '--app'
        ? ['collections', 'permissions', '--app', raw, '--collection', '7', '--app-user', 'read']
        : ['collections', 'permissions', '--app', '1', '--collection', raw, '--app-user', 'read'];
      const r = await run(args);
      s.close();
      assert.equal(r.code, 1);
      assert.match(r.stderr, new RegExp(`${flag} must be a positive whole number`));
      assert.equal(s.requests.length, 0);
    });
  }
}

for (const id of ['1', '42', '123456', '9007199254740991']) {
  test(`id ${id} is accepted and used exactly`, async () => {
    const s = await core();
    const r = await run(['collections', 'permissions', '--app', id, '--collection', id]);
    s.close();
    assert.equal(r.code, 0);
    assert.deepEqual(s.requests.map((q) => `${q.method} ${q.url}`), [`GET /api/apps/${id}/collections/${id}`]);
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

test('on a terminal, --public-read answered "n" writes nothing', { skip: NO_PTY }, async () => {
  const s = await core();
  const r = await runOnTerminal(perms('--public-read'), 'n\r');
  s.close();
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /Aborted\. Nothing was changed\./);
  assert.equal(puts(s.requests).length, 0);
});

test('on a terminal, --public-read answered "y" grants read', { skip: NO_PTY }, async () => {
  const s = await core();
  const r = await runOnTerminal(perms('--public-read'), 'y\r');
  s.close();
  assert.equal(r.code, 0, r.stdout);
  assert.equal(puts(s.requests).length, 1);
  assert.deepEqual(puts(s.requests)[0].body, { public_key_permissions: { read: true } });
});

// No terminal and no --yes: refused before any request, whether stdin is closed or carries
// an answer. A piped "y" is not a person confirming.
for (const [label, input] of [['closed stdin', undefined], ['a piped "y"', 'y\n']]) {
  test(`--public-read without --yes and with ${label} is refused and sends nothing`, async () => {
    const s = await core();
    const r = await run(perms('--public-read'), { input });
    s.close();
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no terminal to ask on/);
    assert.match(r.stderr, /pass --yes deliberately/);
    assert.equal(s.requests.length, 0);
  });
}

test('--public-read --yes needs no terminal', async () => {
  const s = await core();
  const r = await run(perms('--public-read', '--yes'));
  s.close();
  assert.equal(r.code, 0);
  assert.deepEqual(puts(s.requests)[0].body, { public_key_permissions: { read: true } });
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

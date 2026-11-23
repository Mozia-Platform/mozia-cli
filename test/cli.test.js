// Runs the PACKAGED entry point (dist/index.js) as a child process, the way a user
// invokes it, and asserts stdout and the exit code.
//
// The only thing mocked is the Mozia server: a local http stub stands in for the API, so
// these tests are deterministic and need no network. Config is redirected with
// MOZIA_CONFIG_DIR into a per-run temp directory, so a developer's ~/.mozia is never read
// or written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

// Explicitly created temp dir; removed at the end by its own absolute path only.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), 'mozia-cli-test-'));

function run(args, { env = {} } = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [ENTRY, ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: CONFIG_DIR, NO_COLOR: '1', ...env },
      timeout: 20000,
    }, (err, stdout, stderr) => {
      resolve({ code: err?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function stub(handler) {
  const srv = createServer(handler);
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => res({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};
const writeConfig = (cfg) => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(join(CONFIG_DIR, 'config.json'), JSON.stringify(cfg), 'utf8');
};

test('the packaged entry point resolves and runs', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Usage: mozia/);
});

test('--version reports the version from the package manifest', async () => {
  const r = await run(['--version']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), PKG_VERSION, `--version must track package.json (${PKG_VERSION})`);
});

test('--help lists the documented commands', async () => {
  const r = await run(['--help']);
  for (const cmd of ['login', 'logout', 'config', 'apps', 'collections', 'records', 'keys']) {
    assert.match(r.stdout, new RegExp(`\\b${cmd}\\b`), `help should mention ${cmd}`);
  }
});

test('an unknown command exits 1 and says so', async () => {
  const r = await run(['definitely-not-a-command']);
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /unknown command/i);
});

test('an unknown option exits non-zero', async () => {
  const r = await run(['apps', 'list', '--not-a-flag']);
  assert.notEqual(r.code, 0);
});

test('a command needing auth exits 1 when no credentials are stored', async () => {
  rmSync(join(CONFIG_DIR, 'config.json'), { force: true });
  const r = await run(['apps', 'list']);
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /not logged in/i);
});

test('config show reports the stored server URL', async () => {
  writeConfig({ serverURL: 'https://configured.example', token: 't' });
  const r = await run(['config', 'show']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /configured\.example/);
});

test('config with no subcommand prints usage and exits non-zero', async () => {
  const r = await run(['config']);
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /Usage: mozia config/);
});

test('a successful command exits 0 and renders the API result', async () => {
  const { srv, url } = await stub((req, res) => json(res, 200, { data: [{ id: 1, name: 'Stub App', slug: 'stub' }], meta: { total: 1 } }));
  writeConfig({ serverURL: url, token: 'tok' });
  const r = await run(['apps', 'list']);
  srv.close();
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Stub App/);
});

test('a 401 from the API exits 1', async () => {
  const { srv, url } = await stub((req, res) => json(res, 401, { message: 'Unauthenticated.' }));
  writeConfig({ serverURL: url, token: 'bad' });
  const r = await run(['apps', 'list']);
  srv.close();
  assert.equal(r.code, 1);
});

test('cross-tenant access is refused and exits 1', async () => {
  const { srv, url } = await stub((req, res) => json(res, 404, { message: 'Resource not found.' }));
  writeConfig({ serverURL: url, token: 'tok' });
  const r = await run(['collections', 'list', '--app', '99']);
  srv.close();
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /not found/i);
});

test('a 500 from the API exits 1 rather than crashing with a stack trace', async () => {
  const { srv, url } = await stub((req, res) => json(res, 500, { message: 'Server error.' }));
  writeConfig({ serverURL: url, token: 'tok' });
  const r = await run(['apps', 'list']);
  srv.close();
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.stderr, /at Object\.|at Module\./, 'an API failure should not print a raw stack');
});

test('an unreachable server exits 3 (cannot reach the server), with one line and no stack', async () => {
  // 0.2.0 exited 1 here with an uncaught "TypeError: fetch failed" stack; exit 3 now marks
  // the network class, distinct from a refusal by the server (1).
  writeConfig({ serverURL: 'http://127.0.0.1:1', token: 'tok' });
  const r = await run(['apps', 'list']);
  assert.equal(r.code, 3);
  assert.match(r.stderr, /^Cannot reach the Mozia server at http:\/\/127\.0\.0\.1:1: .+\.\n$/);
});

test.after(() => {
  // Absolute path created by mkdtemp in this process; never a user directory.
  if (CONFIG_DIR.startsWith(tmpdir()) && CONFIG_DIR.includes('mozia-cli-test-')) {
    rmSync(CONFIG_DIR, { recursive: true, force: true });
  }
});

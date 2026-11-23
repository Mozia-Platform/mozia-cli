// Credential storage: ~/.mozia/config.json holds a dashboard token that Core 1.0 never
// expires, so the file and its directory must be private to the user, written atomically,
// never reached through a symbolic link, and never echoed back.
//
// Two layers are tested:
// - the storage functions themselves (test/.units/config.js, built from src/config.ts by
//   `npm test`), with the platform injected so the Windows branch is exercised on any OS;
// - the packaged CLI (dist/index.js) as a child process, stat-ing what it leaves on disk.
//
// Every directory used here is created by mkdtemp under the OS temp dir and removed by its
// own absolute path; a developer's real ~/.mozia is never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, lstatSync,
  symlinkSync, chmodSync, rmSync, existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
// import() takes a URL: a bare `C:\...` path is read as the scheme `c:` on Windows.
const units = await import(pathToFileURL(join(ROOT, 'test', '.units', 'config.js')).href);
const POSIX = process.platform !== 'win32';

const SCRATCH = mkdtempSync(join(tmpdir(), 'mozia-cli-sec-'));
let n = 0;
const fresh = () => join(SCRATCH, `case-${++n}`);
const mode = (p) => statSync(p).mode & 0o777;
// File ids as BigInt: an NTFS file id is 64 bits, more than a Number holds exactly, so two
// different files can compare equal as Numbers on Windows.
const inode = (p) => statSync(p, { bigint: true }).ino;
const octal = (m) => m.toString(8).padStart(4, '0');

// A token in Sanctum's real shape (`<id>|<40 random><crc32>`), so redaction is tested on
// what Core actually issues.
const TOKEN = '41|Zq8yWc3HnR0pLm5TfV2xKs7bJd9gAe4uYo1iNwQc3f9a1b2c';

function run(args, { configDir, env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [ENTRY, ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: configDir, NO_COLOR: '1', MOZIA_EMAIL: '', MOZIA_PASSWORD: '', ...env },
      timeout: 20000,
    }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }));
    if (input !== undefined) { child.stdin.write(input); }
    child.stdin.end();
  });
}

function captureWarnings() {
  const warnings = [];
  return { warnings, warn: (m) => warnings.push(m) };
}

// A stub Core answering POST /api/cli/token.
async function tokenServer() {
  const requests = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : undefined });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { token: TOKEN, user: { id: 1, name: 'Dev', email: 'dev@example.com' } } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  srv.unref(); // a failed assertion before close() must not keep the test file alive
  return { url: `http://127.0.0.1:${srv.address().port}`, requests, close: () => srv.close() };
}

// ---------------------------------------------------------------------------------------
// Storage functions

test('a new config directory is created 0700 and the file 0600, whatever the umask', { skip: !POSIX && 'POSIX modes' }, () => {
  const dir = join(fresh(), 'nested', '.mozia');
  const old = process.umask(0o000); // the most permissive umask: modes must still be private
  try {
    units.saveConfig({ serverURL: 'http://127.0.0.1:1', token: TOKEN }, { dir });
  } finally {
    process.umask(old);
  }
  assert.equal(octal(mode(dir)), '0700');
  assert.equal(octal(mode(join(dir, 'config.json'))), '0600');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), { serverURL: 'http://127.0.0.1:1', token: TOKEN });
});

test('an existing 0644 file in a 0755 directory is tightened on load, with a warning', { skip: !POSIX && 'POSIX modes' }, () => {
  const dir = fresh();
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ serverURL: 'http://x.test', token: TOKEN }), { mode: 0o644 });
  chmodSync(join(dir, 'config.json'), 0o644);
  const { warnings, warn } = captureWarnings();

  const cfg = units.loadConfig({ dir, warn });

  assert.equal(cfg.token, TOKEN);
  assert.equal(octal(mode(dir)), '0700');
  assert.equal(octal(mode(join(dir, 'config.json'))), '0600');
  assert.equal(warnings.length, 2, warnings.join('\n'));
  assert.match(warnings.join('\n'), /0755.*0700/);
  assert.match(warnings.join('\n'), /0644.*0600/);
  assert.match(warnings.join('\n'), /mozia login/, 'the warning must say how to replace a token that may have leaked');
  assert.ok(!warnings.join('\n').includes(TOKEN), 'a warning must never contain the token');
});

test('an existing 0644 file is tightened on save too, and the result is 0600', { skip: !POSIX && 'POSIX modes' }, () => {
  const dir = fresh();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'config.json'), '{}', { mode: 0o666 });
  chmodSync(join(dir, 'config.json'), 0o666);
  const { warn } = captureWarnings();
  units.saveConfig({ serverURL: 'http://x.test', token: TOKEN }, { dir, warn });
  assert.equal(octal(mode(join(dir, 'config.json'))), '0600');
});

test('a group/world-writable directory is restricted before anything is written in it', { skip: !POSIX && 'POSIX modes' }, () => {
  const dir = fresh();
  mkdirSync(dir);
  chmodSync(dir, 0o777);
  const { warnings, warn } = captureWarnings();
  units.saveConfig({ serverURL: 'http://x.test', token: TOKEN }, { dir, warn });
  assert.equal(octal(mode(dir)), '0700');
  assert.match(warnings.join('\n'), /0777.*0700/);
});

test('a symlinked config FILE is refused for reading and writing; its target is untouched', () => {
  const dir = fresh();
  mkdirSync(dir, { mode: 0o700 });
  const victim = join(SCRATCH, `victim-${n}.txt`);
  writeFileSync(victim, 'do not overwrite', { mode: 0o644 });
  chmodSync(victim, 0o644); // explicit: the umask may have removed bits
  symlinkSync(victim, join(dir, 'config.json'));

  assert.throws(() => units.loadConfig({ dir }), (e) => e.exitCode === 4 && /symbolic link/.test(e.message));
  assert.throws(() => units.saveConfig({ serverURL: 'http://x.test', token: TOKEN }, { dir }), (e) => e.exitCode === 4 && /symbolic link/.test(e.message));

  assert.equal(readFileSync(victim, 'utf8'), 'do not overwrite');
  if (POSIX) assert.equal(octal(mode(victim)), '0644', 'the link target must not be chmod-ed either');
  assert.ok(lstatSync(join(dir, 'config.json')).isSymbolicLink(), 'the link itself is left for the user to inspect');
  assert.deepEqual(readdirSync(dir).filter((f) => f !== 'config.json'), [], 'no temp file may be left behind');
});

test('a symlinked config DIRECTORY is refused; nothing is written through it', () => {
  const real = fresh();
  mkdirSync(real, { mode: 0o755 });
  if (POSIX) chmodSync(real, 0o755); // explicit: the umask may have removed bits
  const link = `${real}-link`;
  symlinkSync(real, link);

  assert.throws(() => units.saveConfig({ serverURL: 'http://x.test', token: TOKEN }, { dir: link }), (e) => e.exitCode === 4 && /symbolic link/.test(e.message));
  assert.throws(() => units.loadConfig({ dir: link }), (e) => e.exitCode === 4);
  assert.deepEqual(readdirSync(real), []);
  if (POSIX) assert.equal(octal(mode(real)), '0755', 'the link target directory must not be chmod-ed');
});

test('a config path that is a directory, not a file, is refused', () => {
  const dir = fresh();
  mkdirSync(join(dir, 'config.json'), { recursive: true });
  assert.throws(() => units.saveConfig({ serverURL: 'http://x.test' }, { dir }), (e) => e.exitCode === 4);
  assert.throws(() => units.loadConfig({ dir }), (e) => e.exitCode === 4);
});

test('a directory owned by another user is refused', { skip: !POSIX && 'POSIX ownership' }, () => {
  const dir = fresh();
  mkdirSync(dir, { mode: 0o700 });
  // Pretend to be a different uid: the directory then belongs to "someone else".
  const otherUid = (process.getuid() + 1) % 65536;
  assert.throws(() => units.saveConfig({ serverURL: 'http://x.test', token: TOKEN }, { dir, uid: otherUid }), (e) => e.exitCode === 4 && /another user/.test(e.message));
  assert.equal(existsSync(join(dir, 'config.json')), false);
});

test('replacement is atomic: a new inode via rename, no temp or backup files remain', () => {
  const dir = fresh();
  units.saveConfig({ serverURL: 'http://a.test', token: TOKEN }, { dir });
  const before = inode(join(dir, 'config.json'));
  units.saveConfig({ serverURL: 'http://b.test' }, { dir });
  const after = inode(join(dir, 'config.json'));
  assert.notEqual(after, before, 'the file is replaced by rename, never rewritten in place');
  assert.deepEqual(readdirSync(dir), ['config.json'], 'no temp file and no backup copy holding the old token');
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8').includes(TOKEN), false);
});

test('the anti-swap check compares 64-bit file ids exactly (NTFS ids above 2^53)', () => {
  // An NTFS file id keeps a sequence number in its top 16 bits, so real ids exceed 2^53.
  // These two differ only in the lowest bit: equal as Numbers, different files all the same.
  const a = { dev: 7n, ino: (5n << 48n) * 8n + 1n };
  const b = { dev: 7n, ino: (5n << 48n) * 8n };
  assert.ok(a.ino > 2n ** 53n);
  assert.equal(Number(a.ino), Number(b.ino), 'precondition: the two ids collide as Numbers');
  assert.equal(units.sameFile(a, b), false, 'a different file must not pass as the one that was checked');
  assert.equal(units.sameFile(a, { dev: 7n, ino: a.ino }), true);
  assert.equal(units.sameFile(a, { dev: 8n, ino: a.ino }), false, 'same id on another device is another file');
});

test('a failed write leaves the previous file intact and no temp file behind', { skip: !POSIX && 'POSIX modes' }, () => {
  const dir = fresh();
  units.saveConfig({ serverURL: 'http://a.test', token: TOKEN }, { dir });
  chmodSync(dir, 0o500); // the temp file cannot be created
  try {
    assert.throws(() => units.saveConfig({ serverURL: 'http://b.test' }, { dir }), (e) => e.exitCode === 4 && /Nothing was saved/.test(e.message));
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')), { serverURL: 'http://a.test', token: TOKEN });
  assert.deepEqual(readdirSync(dir), ['config.json']);
});

test('a stale temp-named file in the directory is never followed or reused', () => {
  const dir = fresh();
  mkdirSync(dir, { mode: 0o700 });
  const victim = join(SCRATCH, `victim-tmp-${n}.txt`);
  writeFileSync(victim, 'keep');
  // An attacker cannot predict the random temp name; plant links at likely names anyway.
  for (const name of ['config.json.tmp', '.config.json.tmp', 'config.json~', 'config.json.bak']) {
    symlinkSync(victim, join(dir, name));
  }
  units.saveConfig({ serverURL: 'http://a.test', token: TOKEN }, { dir });
  assert.equal(readFileSync(victim, 'utf8'), 'keep');
});

test('Windows: no POSIX mode or ownership enforcement, an ACL notice instead, symlinks still refused', () => {
  const dir = fresh();
  mkdirSync(dir);
  if (POSIX) chmodSync(dir, 0o755);
  const { warnings, warn } = captureWarnings();

  units.saveConfig({ serverURL: 'http://x.test', token: TOKEN }, { dir, platform: 'win32', warn, uid: 12345 });

  if (POSIX) assert.equal(octal(mode(dir)), '0755', 'the win32 branch must not depend on chmod');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Windows/);
  assert.match(warnings[0], /ACL/);
  assert.equal(units.loadConfig({ dir, platform: 'win32', warn }).token, TOKEN);

  const linked = fresh();
  mkdirSync(linked);
  symlinkSync(join(dir, 'config.json'), join(linked, 'config.json'));
  assert.throws(() => units.loadConfig({ dir: linked, platform: 'win32' }), (e) => e.exitCode === 4);
});

test('Windows: the default directory is .mozia in the user profile; MOZIA_CONFIG_DIR overrides it', () => {
  assert.equal(units.resolveConfigDir({}, 'win32', 'C:\\Users\\ada'), 'C:\\Users\\ada\\.mozia');
  assert.equal(units.resolveConfigDir({ MOZIA_CONFIG_DIR: 'D:\\ci\\mozia' }, 'win32', 'C:\\Users\\ada'), 'D:\\ci\\mozia');
  assert.equal(units.resolveConfigDir({}, 'darwin', '/Users/ada'), '/Users/ada/.mozia');
  assert.equal(units.resolveConfigDir({ MOZIA_CONFIG_DIR: '' }, 'linux', '/home/ada'), '/home/ada/.mozia');
});

test('a corrupt config file is ignored with a warning, not a crash, and its content is not echoed', () => {
  const dir = fresh();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'config.json'), `{"token":"${TOKEN}"`, { mode: 0o600 });
  const { warnings, warn } = captureWarnings();
  const cfg = units.loadConfig({ dir, warn });
  assert.equal(cfg.token, undefined);
  assert.equal(cfg.serverURL, 'http://localhost:8000');
  assert.match(warnings.join('\n'), /not valid JSON/);
  assert.ok(!warnings.join('\n').includes(TOKEN));
});

// ---------------------------------------------------------------------------------------
// The packaged CLI

test('mozia login leaves ~/.mozia 0700 and config.json 0600 (umask 022)', { skip: !POSIX && 'POSIX modes' }, async () => {
  const dir = join(fresh(), '.mozia');
  const s = await tokenServer();
  const old = process.umask(0o022); // the common default; the child inherits it
  let r;
  try {
    r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { configDir: dir, input: 'pw\n' });
  } finally {
    process.umask(old);
  }
  s.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(octal(mode(dir)), '0700');
  assert.equal(octal(mode(join(dir, 'config.json'))), '0600');
  assert.ok(!(r.stdout + r.stderr).includes(TOKEN), 'login must not print the token');
});

test('mozia login into a symlinked config file exits 4, says why, and writes no token', async () => {
  const dir = fresh();
  mkdirSync(dir, { mode: 0o700 });
  const victim = join(SCRATCH, `victim-cli-${n}.txt`);
  writeFileSync(victim, 'untouched');
  symlinkSync(victim, join(dir, 'config.json'));
  const s = await tokenServer();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { configDir: dir, input: 'pw\n' });
  s.close();
  assert.equal(r.code, 4, r.stderr);
  assert.match(r.stderr, /symbolic link/);
  assert.equal(s.requests.length, 0, 'storage is checked before the password is sent anywhere');
  assert.equal(readFileSync(victim, 'utf8'), 'untouched');
  assert.doesNotMatch(r.stderr, /^\s+at /m, 'no stack trace');
});

test('mozia login when the directory cannot be secured exits 4 and stores nothing', { skip: !POSIX && 'POSIX modes' }, async () => {
  const parent = fresh();
  mkdirSync(parent, { mode: 0o500 }); // .mozia cannot be created inside it
  chmodSync(parent, 0o500);
  const dir = join(parent, '.mozia');
  const s = await tokenServer();
  const r = await run(['login', '--server', s.url, '--email', 'dev@example.com', '--password-stdin'], { configDir: dir, input: 'pw\n' });
  s.close();
  chmodSync(parent, 0o700);
  assert.equal(r.code, 4, r.stderr);
  assert.match(r.stderr, /Nothing was saved|could not/i);
  assert.equal(existsSync(join(dir, 'config.json')), false);
});

test('any command tightens a pre-existing 0644 token file and warns on stderr', { skip: !POSIX && 'POSIX modes' }, async () => {
  const dir = fresh();
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ serverURL: 'http://127.0.0.1:1', token: TOKEN }), { mode: 0o644 });
  chmodSync(join(dir, 'config.json'), 0o644);
  const r = await run(['config', 'show'], { configDir: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(octal(mode(join(dir, 'config.json'))), '0600');
  assert.equal(octal(mode(dir)), '0700');
  assert.match(r.stderr, /0644/);
});

test('config show never prints the token or any part of it', async () => {
  const dir = fresh();
  units.saveConfig({ serverURL: 'https://configured.example', token: TOKEN }, { dir });
  const r = await run(['config', 'show'], { configDir: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /configured\.example/);
  assert.match(r.stdout, /redacted/);
  // Not the whole token, not its secret part, not even the 10-character prefix 0.2.0 showed.
  assert.ok(!r.stdout.includes(TOKEN));
  assert.ok(!r.stdout.includes(TOKEN.split('|')[1].slice(0, 4)));
  assert.ok(!r.stdout.includes(TOKEN.slice(0, 10)));
});

test('logout removes the token by atomic replacement and says the server token is not revoked', async () => {
  // A Core that cannot revoke (Mozia Core 1.0 answers 404 to DELETE /api/cli/token): the
  // token must still be removed locally, by the same atomic replacement.
  const srv = createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"success":false,"message":"Not found."}'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  srv.unref();
  const server = `http://127.0.0.1:${srv.address().port}`;
  const dir = fresh();
  units.saveConfig({ serverURL: server, token: TOKEN }, { dir });
  const before = inode(join(dir, 'config.json'));
  const r = await run(['logout'], { configDir: dir });
  srv.close();
  assert.equal(r.code, 0, r.stderr);
  const left = readFileSync(join(dir, 'config.json'), 'utf8');
  assert.equal(left.includes(TOKEN), false);
  assert.equal(left.includes(TOKEN.split('|')[1]), false);
  assert.deepEqual(JSON.parse(left), { serverURL: server }, 'the server selection is kept');
  assert.notEqual(inode(join(dir, 'config.json')), before);
  assert.deepEqual(readdirSync(dir), ['config.json']);
  if (POSIX) assert.equal(octal(mode(join(dir, 'config.json'))), '0600');
  assert.match(r.stdout, /not revoked|stays valid/i, 'logout must say the server-side token is not revoked');
  assert.match(r.stdout, /mozia login/);
});

test('logout with no stored token exits 0 and writes nothing', async () => {
  const dir = fresh();
  const r = await run(['logout'], { configDir: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(existsSync(join(dir, 'config.json')), false);
});

test.after(() => {
  if (SCRATCH.startsWith(tmpdir()) && SCRATCH.includes('mozia-cli-sec-')) {
    // A case may have left a directory without write permission; restore before removing.
    for (const entry of readdirSync(SCRATCH)) {
      try { chmodSync(join(SCRATCH, entry), 0o700); } catch { /* symlink or gone */ }
    }
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

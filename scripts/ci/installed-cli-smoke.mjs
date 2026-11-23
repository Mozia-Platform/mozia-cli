// CI: drive a globally installed `mozia` (from the packed tarball) through the credential
// store of the platform it runs on, against a local stub of Core's CLI routes.
//
// Usage: node scripts/ci/installed-cli-smoke.mjs <path to the installed mozia launcher>
// (on Windows the npm `mozia.cmd` shim, elsewhere `<prefix>/bin/mozia`).
//
// HOME and USERPROFILE point at a fresh temp directory, so the default location
// (`~/.mozia`, `%USERPROFILE%\.mozia` on Windows) is the one used, and a real profile is
// never touched. Checks: --version, login stores the token in that file only (0700/0600 on
// POSIX; the ACL notice on Windows), the token is never printed, a later command reads it
// back as a bearer token, and logout revokes it on the server (DELETE /api/cli/token) and
// removes it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = process.argv[2];
if (!bin) {
  console.error('usage: installed-cli-smoke.mjs <installed mozia launcher>');
  process.exit(2);
}
const WIN = process.platform === 'win32';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const TOKEN = '12|Ci5mOkeTestTokenAbCdEfGhIjKlMnOpQrStUvWx0a1b2c3d';
const EXPIRES = '2099-01-31T12:00:00Z';

const home = mkdtempSync(join(tmpdir(), 'mozia-installed-'));
const configDir = join(home, '.mozia');
const configFile = join(configDir, 'config.json');

const requests = [];
const srv = createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'POST' && req.url === '/api/cli/token') {
      res.end(JSON.stringify({ success: true, data: { token: TOKEN, token_type: 'Bearer', expires_at: EXPIRES, user: { id: 1, name: 'CI', email: 'ci@example.com' } } }));
    } else if (req.method === 'DELETE' && req.url === '/api/cli/token') {
      res.end(JSON.stringify({ success: true, message: 'CLI token revoked.' }));
    } else {
      res.end(JSON.stringify({ success: true, data: [], meta: { total: 0, limit: 20, skip: 0 } }));
    }
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}`;

// The npm shim on Windows is a .cmd file, which Node only starts through a shell. Every
// argument here is a fixed string without shell metacharacters.
function mozia(args, input) {
  return new Promise((resolve) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: '1', MOZIA_EMAIL: '', MOZIA_PASSWORD: '' };
    delete env.MOZIA_CONFIG_DIR;
    const child = spawn(WIN ? `"${bin}"` : bin, args, { env, shell: WIN, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.end(input ?? '');
    const timer = setTimeout(() => child.kill(), 30000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}
const show = (r) => `exit ${r.code}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`;

try {
  const v = await mozia(['--version']);
  assert.equal(v.code, 0, show(v));
  assert.equal(v.stdout.trim(), version);
  console.log(`ok: ${bin} --version = ${version}`);

  const login = await mozia(['login', '--server', url, '--email', 'ci@example.com', '--password-stdin'], 'ci-password\n');
  assert.equal(login.code, 0, show(login));
  assert.ok(!(login.stdout + login.stderr).includes(TOKEN.split('|')[1]), 'login printed the token');
  assert.ok(login.stdout.includes(configFile), `login must name the default config file ${configFile}\n${show(login)}`);
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')), { serverURL: url, token: TOKEN, tokenExpiresAt: EXPIRES });
  assert.deepEqual(readdirSync(configDir), ['config.json'], 'no temp or backup file next to the token');
  if (WIN) {
    assert.match(login.stderr, /On Windows mozia does not change file ACLs/, show(login));
    console.log(`ok: login wrote ${configFile} through the Windows path (ACL notice shown)`);
  } else {
    const m = (p) => (statSync(p).mode & 0o777).toString(8);
    assert.equal(m(configDir), '700');
    assert.equal(m(configFile), '600');
    console.log(`ok: login wrote ${configFile} (dir 0700, file 0600)`);
  }

  const list = await mozia(['apps', 'list']);
  assert.equal(list.code, 0, show(list));
  const sent = requests.find((q) => q.method === 'GET' && q.url.startsWith('/api/apps'));
  assert.equal(sent?.auth, `Bearer ${TOKEN}`, 'the stored token is read back and sent');
  console.log('ok: apps list read the stored token back');

  const out = await mozia(['logout']);
  assert.equal(out.code, 0, show(out));
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')), { serverURL: url });
  assert.deepEqual(readdirSync(configDir), ['config.json']);
  const revoke = requests.find((q) => q.method === 'DELETE' && q.url === '/api/cli/token');
  assert.equal(revoke?.auth, `Bearer ${TOKEN}`, 'logout asks the server to revoke the stored token');
  assert.match(out.stdout, /revoked on the server/, show(out));
  console.log('ok: logout revoked the token on the server and removed it locally');
} finally {
  srv.close();
  rmSync(home, { recursive: true, force: true });
}

// A list response that carries no pagination metadata must not crash the CLI.
//
// Every case runs the packaged entry point as a child process and asserts the exit code
// and output, so these cover what a user experiences rather than an internal helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const CONFIG_DIR = mkdtempSync(join(tmpdir(), 'mozia-cli-meta-'));

function run(args, url) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(join(CONFIG_DIR, 'config.json'), JSON.stringify({ serverURL: url, token: 'tok' }), 'utf8');
  return new Promise((resolve) => {
    execFile(process.execPath, [ENTRY, ...args], {
      env: { ...process.env, MOZIA_CONFIG_DIR: CONFIG_DIR, NO_COLOR: '1' }, timeout: 20000,
    }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}

function serve(body, status = 200) {
  const srv = createServer((req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}

// One row shaped loosely enough for every list renderer under test.
const ROW = {
  id: 1, name: 'Item', slug: 'item', description: 'd',
  key_type: 'rest_api_key', masked_key: 'mz_***', scopes: [], created_at: '2026-01-01',
  record_count: 0, fields: [], data: { title: 'x' },
};

const COMMANDS = [
  { label: 'apps list', argv: ['apps', 'list'] },
  { label: 'keys list', argv: ['keys', 'list', '--app', '1'] },
  { label: 'collections list', argv: ['collections', 'list', '--app', '1'] },
  { label: 'records query', argv: ['records', 'query', '--app', '1', '--collection', '1'] },
];

for (const { label, argv } of COMMANDS) {
  test(`${label}: a response WITH meta.total still renders and exits 0`, async () => {
    const { srv, url } = await serve({ success: true, data: [ROW], meta: { total: 7, limit: 20, skip: 0 } });
    const r = await run(argv, url);
    srv.close();
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Total:\s*7/, 'the real total must still be printed');
  });

  test(`${label}: a total of 0 is preserved, not shown as missing`, async () => {
    // A row is included deliberately: every list command short-circuits with a
    // "nothing found" message on an empty data array and never reaches the total line,
    // which would make this assertion pass without testing anything.
    const { srv, url } = await serve({ success: true, data: [ROW], meta: { total: 0, limit: 20, skip: 0 } });
    const r = await run(argv, url);
    srv.close();
    assert.equal(r.code, 0, r.stderr);
    // Zero is a real count: `??` keeps it, `||` would render it as '-'.
    assert.match(r.stdout, /Total:\s*0/, 'a total of 0 must survive as 0, not become a dash');
  });

  test(`${label}: a response WITHOUT meta does not crash`, async () => {
    const { srv, url } = await serve({ success: true, data: [ROW] });
    const r = await run(argv, url);
    srv.close();
    assert.doesNotMatch(r.stderr, /TypeError/, 'a missing meta must not raise a TypeError');
    assert.equal(r.code, 0, `expected a clean exit, got ${r.code}: ${r.stderr}`);
  });

  test(`${label}: a response with meta = null does not crash`, async () => {
    const { srv, url } = await serve({ success: true, data: [ROW], meta: null });
    const r = await run(argv, url);
    srv.close();
    assert.doesNotMatch(r.stderr, /TypeError/, 'a null meta must not raise a TypeError');
    assert.equal(r.code, 0, `expected a clean exit, got ${r.code}: ${r.stderr}`);
  });

  test(`${label}: a genuine server error still exits non-zero`, async () => {
    const { srv, url } = await serve({ message: 'Server error.' }, 500);
    const r = await run(argv, url);
    srv.close();
    assert.equal(r.code, 1, 'an HTTP failure must not be swallowed by the meta handling');
  });
}

test.after(() => {
  if (CONFIG_DIR.startsWith(tmpdir()) && CONFIG_DIR.includes('mozia-cli-meta-')) {
    rmSync(CONFIG_DIR, { recursive: true, force: true });
  }
});

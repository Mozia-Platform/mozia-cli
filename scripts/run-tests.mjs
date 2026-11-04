// Runs the suite and refuses to report success on an empty run.
//
// `node --test` over a glob that matches nothing exits 0 on some versions, which would
// turn "the tests were deleted" into a green build. Collect the files first, fail if
// there are none, and fail if the runner reports any failure.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'test');

let files = [];
try {
  files = readdirSync(dir).filter((f) => f.endsWith('.test.js')).map((f) => join(dir, f));
} catch {
  console.error('FAIL: no test/ directory. A suite that does not exist cannot pass.');
  process.exit(1);
}

if (files.length === 0) {
  console.error('FAIL: no *.test.js files collected. An empty run is not a pass.');
  process.exit(1);
}

console.log(`collected ${files.length} test file(s)`);
const res = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(res.status === 0 ? 0 : 1);

// prepack: refuse to pack files that other users cannot read.
//
// npm keeps each file's mode in the tarball. A checkout made under a strict umask (077)
// has 0600 files, and a global install of such a tarball by root leaves `mozia` unreadable
// for every other user. Fail before packing, and say how to fix the checkout.
import { readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { files = [] } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function walk(path, out) {
  const st = statSync(path);
  if (st.isDirectory()) {
    for (const entry of readdirSync(path)) walk(join(path, entry), out);
  } else {
    out.push([path, st.mode]);
  }
}

const entries = [];
for (const f of ['package.json', ...files]) walk(join(root, f), entries);

const unreadable = entries.filter(([, mode]) => (mode & 0o044) !== 0o044);
if (process.platform !== 'win32' && unreadable.length > 0) {
  for (const [path] of unreadable) console.error(`not readable by group/others: ${path.slice(root.length + 1)}`);
  console.error('Refusing to pack: these modes would be copied into the tarball. Fix with:');
  console.error(`  chmod a+r ${unreadable.map(([p]) => p.slice(root.length + 1)).join(' ')}`);
  process.exit(1);
}
console.log(`pack modes ok: ${entries.length} file(s) readable by everyone`);

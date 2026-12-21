// The X and LinkedIn read workflows carry the same helper blocks; a fix to one copy must reach all.
// Run: node workflows/x/x_page_reader.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const blocks = [
  ['x', '// --- x page reader', '// --- end of x page reader ---', 14],
  ['linkedin', '// --- LinkedIn page helpers', '// --- end of LinkedIn page helpers ---', 9],
  ['linkedin', '// --- LinkedIn job cards', '// --- end of LinkedIn job cards ---', 2],
];
for (const [dir, from, to, least] of blocks) {
  const seen = new Map(); let count = 0;
  for (const file of fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.json'))) {
    for (const step of JSON.parse(fs.readFileSync(path.join(root, dir, file), 'utf8')).steps || []) {
      const script = step.action?.inputs?.script || ''; const at = script.indexOf(from); if (at < 0) continue;
      const block = script.slice(at, script.indexOf(to, at)); count++;
      seen.set(block, [...(seen.get(block) || []), file + ':' + step.id]);
    }
  }
  assert.equal(seen.size, 1, dir + ' copies of "' + from + '" differ: ' + JSON.stringify([...seen.values()]));
  assert.ok(count >= least, dir + ': only ' + count + ' copies of "' + from + '"');
}
console.log('ok');

// ADR-0003, decision 2: the vendored DETT reader is byte-for-byte the copy that vendor/lba-dett/VENDORED.md records.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const VENDOR = join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'lba-dett');
const ROW = /^\| `([^`]+)` \| `([^`]+)` \| (\d+) \| `([0-9a-f]{64})` \|$/;

const recorded = readFileSync(join(VENDOR, 'VENDORED.md'), 'utf8')
  .split(/\r?\n/)
  .map((line) => ROW.exec(line))
  .filter((match) => match !== null)
  .map(([, file, source, bytes, sha256]) => ({ file, source, bytes: Number(bytes), sha256 }));

test('VENDORED.md records nrbf.mjs and dett-events.mjs', () => {
  assert.deepEqual(recorded.map((r) => r.file).sort(), ['dett-events.mjs', 'nrbf.mjs']);
});

for (const { file, bytes, sha256 } of recorded) {
  test(`vendor/lba-dett/${file} has the size and SHA-256 that VENDORED.md records`, () => {
    const content = readFileSync(join(VENDOR, file));
    assert.equal(content.length, bytes);
    assert.equal(createHash('sha256').update(content).digest('hex'), sha256);
  });
}

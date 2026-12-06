// ADR-0003, decision 2: the vendored DETT reader is byte-for-byte the copy that vendor/lba-dett/VENDORED.md records.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const VENDOR = join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'lba-dett');
const REQUIREMENTS_VENDOR = join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'ecosystem-requirements');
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

test('vendor/ecosystem-requirements/VENDORED.md records the pinned upstream schema', () => {
  const manifest = readFileSync(join(REQUIREMENTS_VENDOR, 'VENDORED.md'), 'utf8');
  assert.match(manifest, /\| `ecosystem-requirements\.schema\.json` \| `requirements\/ecosystem-requirements\.schema\.json` \| 9502 \| `83a7f68a79a803371fa3ae2e2a6e4dbdc7a8a924c6b7ad5e5aec2402c7208742` \|/);
});

test('vendor/ecosystem-requirements/ecosystem-requirements.schema.json has the pinned size and SHA-256', () => {
  const content = readFileSync(join(REQUIREMENTS_VENDOR, 'ecosystem-requirements.schema.json'));
  assert.equal(content.length, 9502);
  assert.equal(createHash('sha256').update(content).digest('hex'), '83a7f68a79a803371fa3ae2e2a6e4dbdc7a8a924c6b7ad5e5aec2402c7208742');
});

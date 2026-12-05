import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeJson, verifyApproval } from './helpers/approvals.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const approvals = join(root, 'test', 'approvals');

test('canonical JSON sorts keys and preserves special numbers, integers and TDMS time', () => {
  assert.equal(encodeJson({ z: -0, a: [NaN, Infinity, -Infinity, 42n], time: { seconds: 2082844801n, fraction: 0n } }),
    '{\n  "a": [\n    "NaN",\n    "Infinity",\n    "-Infinity",\n    "42"\n  ],\n  "time": "1000000000",\n  "z": "-0"\n}\n');
  assert.equal(encodeJson({ 2: 2, 10: 10 }), '{\n  "10": 10,\n  "2": 2\n}\n');
});

test('long TDMS channels retain their type, properties, ends, length and canonical hash', () => {
  const values = Array.from({ length: 65 }, (_, i) => i);
  const input = { groups: new Map([['G', { channels: new Map([['C', { type: 'int32', properties: {}, values }]]) }]]) };
  const channel = JSON.parse(encodeJson(input)).groups.G.channels.C;
  assert.equal(channel.length, 65);
  assert.deepEqual(channel.values, {
    length: 65, first: values.slice(0, 8), last: values.slice(-8),
    sha256: createHash('sha256').update(encodeJson(values)).digest('hex'),
  });
  assert.equal(channel.type, 'int32');
  assert.deepEqual(channel.properties, {});
  input.groups.get('G').channels.get('C').values = values.slice(0, 64);
  const short = JSON.parse(encodeJson(input)).groups.G.channels.C;
  assert.equal(short.length, 64);
  assert.deepEqual(short.values, values.slice(0, 64));
});

test('missing approval writes received output and names its first differing line', (t) => {
  const name = 'harness-missing';
  const path = join(approvals, `${name}.received.txt`);
  try {
    assert.throws(() => verifyApproval(t, name, 'line one\r\nline two', { kind: 'text' }),
      /baseline missing; first difference at line 1\napproved: <EOF>\nreceived: line one/);
    assert.equal(readFileSync(path, 'utf8'), 'line one\nline two\n');
    assert.throws(() => verifyApproval(t, '../escape', {}, {}), /approval name/);
    assert.throws(() => verifyApproval(t, name, '', { kind: 'other' }), /unknown approval kind/);
  } finally {
    rmSync(path, { force: true });
  }
});

test('approval command lists without changing files and rejects invalid names', () => {
  const result = spawnSync(process.execPath, ['tools/approve.mjs', '../escape'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  const path = join(approvals, 'harness-list.received.txt');
  writeFileSync(path, 'not promoted\n');
  try {
    const listed = spawnSync(process.execPath, ['tools/approve.mjs'], { cwd: root, encoding: 'utf8' });
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /harness-list\.received\.txt/);
    assert.equal(readFileSync(path, 'utf8'), 'not promoted\n');
  } finally {
    rmSync(path, { force: true });
  }
  const ci = spawnSync(process.execPath, ['tools/approve.mjs', 'example'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, CI: 'true' },
  });
  assert.notEqual(ci.status, 0);
  assert.match(ci.stderr, /approving baselines in CI is not allowed/);
});

test('no received files are tracked', () => {
  const files = execFileSync('git', ['ls-files', 'test/approvals'], { cwd: root, encoding: 'utf8' });
  assert.equal(files.split('\n').filter((file) => /\.received\./.test(file)).length, 0);
});

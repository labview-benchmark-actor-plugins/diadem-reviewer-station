import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWebApproval } from '../tools/web-approval.mjs';

const directory = join(dirname(fileURLToPath(import.meta.url)), 'approvals');
const prefix = join(directory, 'web-drs-req-020.received');
const baseline = readFileSync(join(directory, 'web-drs-req-020.approved.txt'), 'utf8');

test('web approval captures a screenshot and diff only on a mismatch and always closes', () => {
  const calls = [];
  let snapshot = baseline;
  const run = (args) => {
    calls.push(args);
    if (args[0] === 'snapshot') return snapshot;
    if (args[0] === 'screenshot') writeFileSync(`${prefix}.png`, 'controlled image');
    return '';
  };
  try {
    checkWebApproval(run);
    assert.deepEqual(calls.map(([command]) => command), ['open', 'snapshot', 'close']);
    calls.length = 0;
    snapshot = baseline.replace('Ecosystem', 'Changed');
    assert.notEqual(snapshot, baseline);
    assert.throws(() => checkWebApproval(run), /first difference at line 1/);
    assert.deepEqual(calls.map(([command]) => command), ['open', 'snapshot', 'screenshot', 'close']);
    assert.deepEqual(calls[2].slice(0, 3), ['screenshot', '--if-changed', '.markdown-body']);
    assert.equal(readFileSync(`${prefix}.txt`, 'utf8'), snapshot);
    assert.match(readFileSync(`${prefix}.diff.txt`, 'utf8'), /first difference at line 1/);
    assert.equal(existsSync(`${prefix}.png`), true);
    calls.length = 0;
    snapshot = baseline;
    checkWebApproval(run);
    assert.deepEqual(calls.map(([command]) => command), ['open', 'snapshot', 'close']);
    for (const ext of ['txt', 'diff.txt', 'png']) assert.equal(existsSync(`${prefix}.${ext}`), false);
  } finally {
    for (const ext of ['txt', 'diff.txt', 'png']) rmSync(`${prefix}.${ext}`, { force: true });
  }
});

test('web approval closes the browser when snapshot fails', () => {
  const calls = [];
  assert.throws(() => checkWebApproval((args) => {
    calls.push(args[0]);
    if (args[0] === 'snapshot') throw new Error('capture failed');
    return '';
  }), /capture failed/);
  assert.deepEqual(calls, ['open', 'snapshot', 'close']);
});

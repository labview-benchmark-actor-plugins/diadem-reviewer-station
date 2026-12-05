import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

async function setup(t) {
  const sandbox = mkdtempSync(join(tmpdir(), 'drs-web-approval-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  for (const dir of ['tools', 'test/helpers', 'test/approvals']) mkdirSync(join(sandbox, dir), { recursive: true });
  for (const file of ['tools/web-approval.mjs', 'test/helpers/approvals.mjs', 'test/helpers/tdms-read.mjs',
    'test/approvals/web-drs-req-020.approved.txt']) copyFileSync(join(root, file), join(sandbox, file));
  const directory = join(sandbox, 'test', 'approvals');
  return {
    checkWebApproval: (await import(pathToFileURL(join(sandbox, 'tools/web-approval.mjs')))).checkWebApproval,
    prefix: join(directory, 'web-drs-req-020.received'),
    baseline: readFileSync(join(directory, 'web-drs-req-020.approved.txt'), 'utf8'),
  };
}

test('web approval captures a screenshot and diff only on a mismatch and always closes', async (t) => {
  const { checkWebApproval, prefix, baseline } = await setup(t);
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

test('web approval closes the browser when snapshot fails', async (t) => {
  const { checkWebApproval } = await setup(t);
  const calls = [];
  assert.throws(() => checkWebApproval((args) => {
    calls.push(args[0]);
    if (args[0] === 'snapshot') throw new Error('capture failed');
    return '';
  }), /capture failed/);
  assert.deepEqual(calls, ['open', 'snapshot', 'close']);
});

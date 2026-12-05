import assert from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { PNG } from 'pngjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

async function setup(t) {
  const sandbox = mkdtempSync(join(tmpdir(), 'drs-web-approval-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  for (const dir of ['tools', 'test/helpers', 'test/approvals']) mkdirSync(join(sandbox, dir), { recursive: true });
  for (const file of ['tools/web-approval.mjs', 'tools/web-pixels.mjs', 'tools/web-pixel-reference.mjs', 'test/helpers/approvals.mjs', 'test/helpers/tdms-read.mjs',
    'test/approvals/web-drs-req-020.approved.txt']) copyFileSync(join(root, file), join(sandbox, file));
  cpSync(join(root, 'node_modules', 'pngjs'), join(sandbox, 'node_modules', 'pngjs'), { recursive: true });
  const directory = join(sandbox, 'test', 'approvals');
  const { pixelDigest } = await import(pathToFileURL(join(sandbox, 'tools/web-pixels.mjs')));
  const image = new PNG({ width: 2, height: 1 });
  image.data.set([0, 0, 0, 255, 255, 255, 255, 255]);
  const fixture = join(sandbox, 'fixture.png');
  writeFileSync(fixture, PNG.sync.write(image));
  const text = readFileSync(join(directory, 'web-drs-req-020.approved.txt'));
  writeFileSync(join(directory, 'web-drs-req-020-pixels.approved.json'), JSON.stringify({
    ...pixelDigest(fixture), textSha256: createHash('sha256').update(text).digest('hex'),
  }));
  image.data[0] = 1;
  const changed = join(sandbox, 'changed.png');
  writeFileSync(changed, PNG.sync.write(image));
  return {
    checkWebApproval: (await import(pathToFileURL(join(sandbox, 'tools/web-approval.mjs')))).checkWebApproval,
    prefix: join(directory, 'web-drs-req-020.received'),
    baseline: readFileSync(join(directory, 'web-drs-req-020.approved.txt'), 'utf8'),
    fixture, changed, directory,
  };
}

test('web approval captures a screenshot and diff only on a mismatch and always closes', async (t) => {
  const { checkWebApproval, prefix, baseline, fixture, changed, directory } = await setup(t);
  const calls = [];
  let snapshot = baseline;
  let screenshot = fixture;
  const run = (args) => {
    calls.push(args);
    if (args[0] === 'get') return 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/wiki/DRS-REQ-020';
    if (args[0] === 'snapshot') return snapshot;
    if (args[0] === 'screenshot') copyFileSync(screenshot, args[3]);
    return '';
  };
  try {
    checkWebApproval(run);
    assert.deepEqual(calls.map(([command]) => command), ['open', 'get', 'snapshot', 'get', 'close']);
    calls.length = 0;
    snapshot = baseline.replace('Ecosystem', 'Changed');
    assert.notEqual(snapshot, baseline);
    assert.throws(() => checkWebApproval(run), /first difference at line 1/);
    assert.deepEqual(calls.map(([command]) => command), ['open', 'get', 'snapshot', 'get', 'screenshot', 'close']);
    assert.deepEqual(calls[4].slice(0, 3), ['screenshot', '--if-changed', '.markdown-body']);
    assert.equal(readFileSync(`${prefix}.txt`, 'utf8'), snapshot);
    assert.match(readFileSync(`${prefix}.diff.txt`, 'utf8'), /first difference at line 1/);
    assert.equal(existsSync(`${prefix}.png`), false);
    assert.equal(existsSync(`${prefix}.tmp.png`), false);
    assert.equal(existsSync(join(directory, 'web-drs-req-020-pixels.received.json')), true);
    calls.length = 0;
    screenshot = changed;
    assert.throws(() => checkWebApproval(run), /first difference at line 1/);
    assert.deepEqual(calls.map(([command]) => command), ['open', 'get', 'snapshot', 'get', 'screenshot', 'close']);
    assert.equal(existsSync(`${prefix}.png`), true);
    assert.deepEqual(readFileSync(`${prefix}.png`), readFileSync(changed));
    calls.length = 0;
    snapshot = baseline;
    checkWebApproval(run);
    assert.deepEqual(calls.map(([command]) => command), ['open', 'get', 'snapshot', 'get', 'close']);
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
    if (args[0] === 'get') return 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/wiki/DRS-REQ-020';
    if (args[0] === 'snapshot') throw new Error('capture failed');
    return '';
  }), /capture failed/);
  assert.deepEqual(calls, ['open', 'get', 'snapshot', 'close']);
});

test('web approval refuses navigation outside the GitHub origin', async (t) => {
  const { checkWebApproval } = await setup(t);
  const calls = [];
  assert.throws(() => checkWebApproval((args) => {
    calls.push(args[0]);
    if (args[0] === 'get') return 'https://github.githubassets.com/styles.css';
    return '';
  }), /W1 navigation left the approved GitHub origin/);
  assert.deepEqual(calls, ['open', 'get', 'close']);
});

test('capture and digest errors leave no screenshot or promotable digest', async (t) => {
  const { checkWebApproval, prefix, baseline, directory } = await setup(t);
  for (const fail of ['capture', 'digest']) {
    const calls = [];
    assert.throws(() => checkWebApproval((args) => {
      calls.push(args[0]);
      if (args[0] === 'get') return 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/wiki/DRS-REQ-020';
      if (args[0] === 'snapshot') return baseline.replace('Ecosystem', 'Changed');
      if (args[0] === 'screenshot') {
        if (fail === 'capture') throw new Error('capture failed');
        writeFileSync(args[3], 'not a PNG');
      }
      return '';
    }), /first difference/);
    assert.deepEqual(calls, ['open', 'get', 'snapshot', 'get', 'screenshot', 'close']);
    assert.equal(existsSync(`${prefix}.png`), false);
    assert.equal(existsSync(`${prefix}.tmp.png`), false);
    assert.equal(existsSync(join(directory, 'web-drs-req-020-pixels.received.json')), false);
  }
  rmSync(join(directory, 'web-drs-req-020-pixels.approved.json'));
  assert.throws(() => checkWebApproval(() => ''), /ENOENT/);
});

test('local renderer refresh captures a reviewable pair without a text mismatch', async (t) => {
  const { checkWebApproval, prefix, baseline, directory, fixture } = await setup(t);
  rmSync(join(directory, 'web-drs-req-020-pixels.approved.json'));
  const calls = [];
  const run = (args) => {
    calls.push(args[0]);
    if (args[0] === 'get') return 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/wiki/DRS-REQ-020';
    if (args[0] === 'snapshot') return baseline;
    if (args[0] === 'screenshot') copyFileSync(fixture, args[3]);
    return '';
  };
  const ci = process.env.CI;
  delete process.env.CI;
  try {
    checkWebApproval(run, { refreshPixels: true });
    assert.deepEqual(calls, ['open', 'get', 'snapshot', 'get', 'screenshot', 'close']);
    assert.equal(readFileSync(`${prefix}.txt`, 'utf8'), baseline);
    assert.equal(existsSync(`${prefix}.png`), true);
    assert.equal(existsSync(join(directory, 'web-drs-req-020-pixels.received.json')), true);
    process.env.CI = 'true';
    assert.throws(() => checkWebApproval(run, { refreshPixels: true }), /not allowed/);
  } finally {
    if (ci === undefined) delete process.env.CI;
    else process.env.CI = ci;
  }
});

test('local renderer refresh stops on a text mismatch without capturing pixels', async (t) => {
  const { checkWebApproval, prefix, baseline, directory } = await setup(t);
  const snapshot = baseline.replace('Ecosystem', 'Changed');
  assert.notEqual(snapshot, baseline);
  const calls = [];
  const ci = process.env.CI;
  delete process.env.CI;
  try {
    assert.throws(() => checkWebApproval((args) => {
      calls.push(args[0]);
      if (args[0] === 'get') return 'https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/wiki/DRS-REQ-020';
      return args[0] === 'snapshot' ? snapshot : '';
    }, { refreshPixels: true }), /first difference at line 1/);
    assert.deepEqual(calls, ['open', 'get', 'snapshot', 'get', 'close']);
    assert.equal(readFileSync(`${prefix}.txt`, 'utf8'), snapshot);
    assert.equal(existsSync(`${prefix}.png`), false);
    assert.equal(existsSync(`${prefix}.tmp.png`), false);
    assert.equal(existsSync(join(directory, 'web-drs-req-020-pixels.received.json')), false);
  } finally {
    if (ci === undefined) delete process.env.CI;
    else process.env.CI = ci;
  }
});

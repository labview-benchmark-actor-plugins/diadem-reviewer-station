import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

test('text approval reports mismatches and removes stale received output on a match', (t) => {
  const name = 'harness-lifecycle';
  const path = join(approvals, `${name}.received.txt`);
  const approved = 'first\nsecond\n\nfourth\n';
  try {
    for (const [value, diagnostic] of [
      ['first\nsecond\n\nchanged\n', 'first difference at line 4\napproved: fourth\nreceived: changed'],
      ['first\nsecond\n', 'first difference at line 4\napproved: fourth\nreceived: <EOF>'],
      ['first\nsecond\n\nfourth\n\nfifth\n', 'first difference at line 6\napproved: <EOF>\nreceived: fifth'],
    ]) {
      assert.throws(() => verifyApproval(t, name, value, { kind: 'text' }),
        (error) => error.message === `${name}: ${diagnostic}`);
      assert.equal(readFileSync(path, 'utf8'), value);
    }
    verifyApproval(t, name, approved, { kind: 'text' });
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(path, { force: true });
  }
});

test('web-text normalizes browser refs in standalone and compound attributes only', (t) => {
  const name = 'harness-web-missing';
  const path = join(approvals, `${name}.received.txt`);
  try {
    assert.throws(() => verifyApproval(t, name,
      '- link "literal [ref=e42]" [ref=e42] hint="example"\r\n- heading "x" [level=1, ref=e123, other=true]', { kind: 'web-text' }),
    /baseline missing/);
    assert.equal(readFileSync(path, 'utf8'),
      '- link "literal [ref=e42]" [ref] hint="example"\n- heading "x" [level=1, ref, other=true]\n');
  } finally {
    rmSync(path, { force: true });
  }
});

test('web-text preserves refs in names and hint values while normalizing node attributes', (t) => {
  const name = 'harness-web-missing';
  const path = join(approvals, `${name}.received.txt`);
  try {
    for (const ref of ['e42', 'e99']) {
      const input = `- link "Use [ref=${ref}] hint=example" [ref=e123] hint="literal [ref=${ref}]"\n`
        + '- heading [level=1, ref=e456, label="literal, ref=e789"]\n'
        + `- StaticText "Use [ref=${ref}] hint=example"\n`;
      assert.throws(() => verifyApproval(t, name, input, { kind: 'web-text' }), /baseline missing/);
      assert.equal(readFileSync(path, 'utf8'), input.replace('ref=e123', 'ref').replace('ref=e456', 'ref'));
    }
    const baseline = readFileSync(join(approvals, 'web-drs-req-020.approved.txt'), 'utf8');
    verifyApproval(t, 'web-drs-req-020', baseline.replaceAll('[ref]', '[ref=e123]')
      .replaceAll(', ref]', ', ref=e123]'), { kind: 'web-text' });
    assert.equal(readFileSync(join(approvals, 'web-drs-req-020.approved.txt'), 'utf8'), baseline);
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

test('approval command promotes JSON and text only in an isolated directory', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'drs-approval-'));
  try {
    const directory = join(sandbox, 'test', 'approvals');
    mkdirSync(directory, { recursive: true });
    mkdirSync(join(sandbox, 'test', 'helpers'), { recursive: true });
    mkdirSync(join(sandbox, 'tools'), { recursive: true });
    for (const file of ['tools/approve.mjs', 'tools/web-pixel-reference.mjs', 'test/helpers/approvals.mjs', 'test/helpers/tdms-read.mjs']) {
      copyFileSync(join(root, file), join(sandbox, file));
    }
    const files = {
      'selected-json.approved.json': '{"old":true}\n',
      'selected-json.received.json': '{\n  "new": true\n}\n',
      'selected-text.approved.txt': 'old text\n',
      'selected-text.received.txt': 'new text\n',
      'web-example.approved.txt': 'old web text\n',
      'web-example.received.txt': 'new web text\n',
      'unselected.approved.txt': 'untouched approved\n',
      'unselected.received.txt': 'untouched received\n',
    };
    for (const [file, contents] of Object.entries(files)) writeFileSync(join(directory, file), contents);
    const env = { ...process.env };
    delete env.CI;
    const result = spawnSync(process.execPath, ['tools/approve.mjs', 'selected-json', 'selected-text', 'web-example'], {
      cwd: sandbox, encoding: 'utf8', env,
    });
    assert.equal(result.status, 0, result.stderr);
    for (const [name, ext] of [['selected-json', 'json'], ['selected-text', 'txt'], ['web-example', 'txt']]) {
      assert.deepEqual(readFileSync(join(directory, `${name}.approved.${ext}`)),
        Buffer.from(files[`${name}.received.${ext}`]));
      assert.equal(existsSync(join(directory, `${name}.received.${ext}`)), false);
    }
    for (const file of ['unselected.approved.txt', 'unselected.received.txt']) {
      assert.deepEqual(readFileSync(join(directory, file)), Buffer.from(files[file]));
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('no received files are tracked', () => {
  const files = execFileSync('git', ['ls-files', 'test/approvals'], { cwd: root, encoding: 'utf8' });
  assert.equal(files.split('\n').filter((file) => /\.received\./.test(file)).length, 0);
});

test('W1 promotion requires the text and matching pixel digest together', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'drs-web-promotion-'));
  try {
    for (const dir of ['tools', 'test/helpers', 'test/approvals']) mkdirSync(join(sandbox, dir), { recursive: true });
    for (const file of ['tools/approve.mjs', 'tools/web-pixel-reference.mjs', 'test/helpers/approvals.mjs', 'test/helpers/tdms-read.mjs']) {
      copyFileSync(join(root, file), join(sandbox, file));
    }
    const directory = join(sandbox, 'test/approvals');
    const text = 'changed text\n';
    const textPath = join(directory, 'web-drs-req-020.received.txt');
    const pixelPath = join(directory, 'web-drs-req-020-pixels.received.json');
    writeFileSync(textPath, text);
    const env = { ...process.env };
    delete env.CI;
    const approve = (name) => spawnSync(process.execPath, ['tools/approve.mjs', name], {
      cwd: sandbox, encoding: 'utf8', env,
    });
    assert.notEqual(approve('web-drs-req-020').status, 0);
    writeFileSync(pixelPath, JSON.stringify({ textSha256: 'wrong' }));
    assert.notEqual(approve('web-drs-req-020').status, 0);
    assert.notEqual(approve('web-drs-req-020-pixels').status, 0);
    const reference = JSON.parse(readFileSync(join(approvals, 'web-drs-req-020-pixels.approved.json'), 'utf8'));
    const digest = JSON.stringify({ ...reference, textSha256: createHash('sha256').update(text).digest('hex') });
    writeFileSync(pixelPath, digest);
    assert.equal(approve('web-drs-req-020').status, 0);
    assert.equal(readFileSync(join(directory, 'web-drs-req-020.approved.txt'), 'utf8'), text);
    assert.equal(readFileSync(join(directory, 'web-drs-req-020-pixels.approved.json'), 'utf8'), digest);
    assert.equal(existsSync(textPath), false);
    assert.equal(existsSync(pixelPath), false);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DOCS_URL, GATE_WORKFLOWS } from '../tools/native-evidence-gate.mjs';
import { A6_SCHEMA, Refusal, compareA5, compareA6, jsonDifferences, main } from '../tools/native-evidence.mjs';
import { decodePng } from '../tools/png.mjs';
import { encodeRgba, encodeScanlines, makeRgba } from './helpers/png.mjs';

// Evidence lives outside every repository, so these tests work in the system temp folder, not under test/.runs.
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'drs-native-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(root, ...args) {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function checkout(t) {
  const root = join(scratch(t), 'repo');
  mkdirSync(root);
  git(root, 'init', '-q');
  writeFileSync(join(root, '.gitignore'), 'ignored/\n');
  git(root, 'add', '.gitignore');
  git(root, 'commit', '-q', '-m', 'init');
  return { root, head: git(root, 'rev-parse', 'HEAD') };
}

const image = (seed = 0) => makeRgba(4, 4, (x, y) => [x * 60 + seed, y * 60, 128, 255]);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function record(images, extra = {}) {
  return JSON.stringify({
    schema: A6_SCHEMA, approvedBy: 'operator', approvedAt: '2026-12-07T09:00:00Z', channelTolerance: 0, images, ...extra,
  });
}

/** Approved and received A5 and A6 evidence, all passing, in a fresh folder outside any repository. */
function evidence(t) {
  const base = scratch(t);
  const dirs = {};
  for (const name of ['a5-approved', 'a5-received', 'a6-approved', 'a6-received']) {
    dirs[name] = join(base, name);
    mkdirSync(dirs[name]);
  }
  writeFileSync(join(dirs['a5-approved'], 'view.approved.json'), '{"a":1,"b":[1,2,{"c":"x"}]}');
  writeFileSync(join(dirs['a5-received'], 'view.received.json'), '{"b":[1,2,{"c":"x"}],"a":1}');
  writeFileSync(join(dirs['a5-approved'], 'report.approved.json'), '{"page":5}');
  writeFileSync(join(dirs['a5-received'], 'report.received.json'), '{ "page": 5 }\n');
  const png = encodeRgba(4, 4, image());
  writeFileSync(join(dirs['a6-approved'], 'view.approved.png'), png);
  writeFileSync(join(dirs['a6-received'], 'view.received.png'), png);
  writeFileSync(join(dirs['a6-approved'], 'a6-approval.json'),
    record({ view: { sha256: sha256(png), maxDifferentPixels: 0 } }));
  return dirs;
}

const args = (dirs) => Object.entries(dirs).flatMap(([name, dir]) => [`--${name}`, dir]);

function output() {
  const chunks = [];
  return { write: (text) => chunks.push(text), text: () => chunks.join('') };
}

function fakeGitHub() {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const path = url.replace('https://api.github.com', '');
    calls.push({ method: init.method ?? 'GET', path, body: init.body ? JSON.parse(init.body) : undefined });
    if (path.includes('/actions/runs?')) {
      const sha = /head_sha=([0-9a-f]+)/.exec(path)[1];
      return { ok: true, status: 200, json: async () => ({ workflow_runs: [
        { id: 7, run_number: 2, head_sha: sha, path: GATE_WORKFLOWS.release, event: 'pull_request', head_branch: 'x', status: 'completed', conclusion: 'failure' },
        { id: 9, run_number: 3, head_sha: sha, path: GATE_WORKFLOWS.selfTest, event: 'pull_request', head_branch: 'x', status: 'completed', conclusion: 'failure' },
      ] }) };
    }
    return { ok: true, status: 201, json: async () => ({}) };
  };
  return { fetch, calls };
}

test('PNG decoding covers every colour type, bit depth and row filter it accepts', () => {
  const rgba = makeRgba(5, 5, (x, y) => [x * 50, y * 50, (x * y * 13) & 0xff, 255 - x * 10]);
  for (const filters of [[0, 1, 2, 3, 4], [4, 3, 2, 1, 0], [1, 1, 1, 1, 1], [3, 4, 3, 4, 3]]) {
    assert.deepEqual(decodePng(encodeRgba(5, 5, rgba, filters)), { width: 5, height: 5, rgba }, filters.join());
  }
  const rgb16 = encodeScanlines({ width: 2, height: 1, colorType: 2, depth: 16, filters: [4],
    rows: [Buffer.from([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xff, 0x00, 0x00, 0x01, 0x00, 0x02])],
    transparency: [0xff, 0x00, 0x00, 0x01, 0x00, 0x02] });
  assert.deepEqual([...decodePng(rgb16).rgba], [0x12, 0x56, 0x9a, 255, 0xff, 0x00, 0x00, 0]);
  const gray2 = encodeScanlines({ width: 5, height: 1, colorType: 0, depth: 2, rows: [Buffer.from([0b00011011, 0b11000000])] });
  assert.deepEqual([...decodePng(gray2).rgba].filter((_, i) => i % 4 === 0), [0, 85, 170, 255, 255]);
  const gray1 = encodeScanlines({ width: 3, height: 2, colorType: 0, depth: 1, filters: [0, 2], transparency: [0, 1],
    rows: [Buffer.from([0b10100000]), Buffer.from([0b01000000])] });
  assert.deepEqual([...decodePng(gray1).rgba], [255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255]);
  const gray4 = encodeScanlines({ width: 2, height: 1, colorType: 0, depth: 4, rows: [Buffer.from([0x0f])] });
  assert.deepEqual([...decodePng(gray4).rgba], [0, 0, 0, 255, 255, 255, 255, 255]);
  const palette = encodeScanlines({ width: 4, height: 1, colorType: 3, depth: 2, rows: [Buffer.from([0b00011011])],
    palette: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120], transparency: [0, 128] });
  assert.deepEqual([...decodePng(palette).rgba], [10, 20, 30, 0, 40, 50, 60, 128, 70, 80, 90, 255, 100, 110, 120, 255]);
  const grayAlpha = encodeScanlines({ width: 2, height: 1, colorType: 4, depth: 8, filters: [1], rows: [Buffer.from([9, 200, 250, 7])],
    extra: [['tEXt', Buffer.from('Comment\0synthetic')]] });
  assert.deepEqual([...decodePng(grayAlpha).rgba], [9, 9, 9, 200, 250, 250, 250, 7]);
});

test('PNG decoding refuses what it cannot decode exactly', () => {
  const row = { width: 1, height: 1, colorType: 6, depth: 8, rows: [Buffer.from([1, 2, 3, 4])] };
  assert.throws(() => decodePng(Buffer.from('GIF89a')), /not a PNG/);
  assert.throws(() => decodePng(encodeScanlines({ ...row, badCrc: true })), /IDAT fails its CRC/);
  assert.throws(() => decodePng(encodeScanlines({ ...row, interlace: 1 })), /interlaced PNG is not supported/);
  assert.throws(() => decodePng(encodeScanlines({ ...row, extra: [['ZZZZ', [1]]] })), /unknown critical chunk ZZZZ/);
  assert.throws(() => decodePng(encodeScanlines({ ...row, depth: 4 })), /colour type 6 with bit depth 4/);
  assert.throws(() => decodePng(encodeScanlines({ ...row, colorType: 3, depth: 8, rows: [Buffer.from([2])], palette: [1, 2, 3] })),
    /palette index 2 outside PLTE/);
  const truncated = encodeScanlines(row);
  assert.throws(() => decodePng(truncated.subarray(0, truncated.length - 12)), /ends before its IEND/);
});

test('A5 compares state JSON by value, ignoring key order and formatting, and posts only counts', (t) => {
  const dirs = evidence(t);
  const equal = compareA5({ approvedDir: dirs['a5-approved'], receivedDir: dirs['a5-received'] });
  assert.equal(equal.pass, true);
  assert.equal(equal.description, 'pass: 2 of 2 state files equal');
  writeFileSync(join(dirs['a5-received'], 'view.received.json'), '{"a":2,"b":[1,{"c":"secret value"}],"d":null}');
  writeFileSync(join(dirs['a5-approved'], 'menu.approved.json'), '{}');
  writeFileSync(join(dirs['a5-approved'], 'page.approved.json'), '[]');
  writeFileSync(join(dirs['a5-received'], 'page.received.json'), '[1,');
  writeFileSync(join(dirs['a5-received'], 'extra.received.json'), '{}');
  writeFileSync(join(dirs['a5-received'], 'bad name.received.json'), '{}');
  const failed = compareA5({ approvedDir: dirs['a5-approved'], receivedDir: dirs['a5-received'] });
  assert.equal(failed.pass, false);
  assert.equal(failed.description, 'fail: 1 of 6 state files equal; 1 differ, 1 missing, 1 unapproved, 2 unreadable');
  assert.ok(failed.local.includes('A5 view: 4 values differ'));
  assert.ok(!failed.local.join('\n').includes('secret value'));
  assert.equal(jsonDifferences({ a: [1, 2] }, { a: [1, 2, 3] }), 1);
  assert.equal(jsonDifferences({ a: { b: 1, c: 2 } }, { a: 5 }), 2);
  writeFileSync(join(dirs['a5-approved'], 'menu.approved.json'), '{');
  assert.throws(() => compareA5({ approvedDir: dirs['a5-approved'], receivedDir: dirs['a5-received'] }),
    (error) => error instanceof Refusal && /approved A5 baseline menu is not readable JSON/.test(error.message));
});

test('A6 compares screenshots by size and pixel difference within the operator record', (t) => {
  const dirs = evidence(t);
  const approvedDir = dirs['a6-approved'];
  const receivedDir = dirs['a6-received'];
  assert.equal(compareA6({ approvedDir, receivedDir }).description, 'pass: 1 of 1 images match; same size; 0 px differ, max 0.0000%');
  const shifted = image();
  shifted.set([0, 0, 0, 255], 0);
  shifted[6] = 129;
  writeFileSync(join(receivedDir, 'view.received.png'), encodeRgba(4, 4, shifted, [1, 2, 3, 4]));
  const approvedPng = encodeRgba(4, 4, image());
  const limits = (max, extra) => writeFileSync(join(approvedDir, 'a6-approval.json'),
    record({ view: { sha256: sha256(approvedPng), maxDifferentPixels: max } }, extra));
  assert.equal(compareA6({ approvedDir, receivedDir }).description, 'fail: 0 of 1 images match; 1 over limit; 2 px differ, max 12.5000%');
  limits(2);
  assert.equal(compareA6({ approvedDir, receivedDir }).description, 'pass: 1 of 1 images match; same size; 2 px differ, max 12.5000%');
  limits(0, { channelTolerance: 1 });
  assert.equal(compareA6({ approvedDir, receivedDir }).description, 'fail: 0 of 1 images match; 1 over limit; 1 px differ, max 6.2500%');

  const other = encodeRgba(2, 2, makeRgba(2, 2, () => [1, 2, 3, 4]));
  writeFileSync(join(approvedDir, 'report.approved.png'), other);
  writeFileSync(join(approvedDir, 'a6-approval.json'), record({
    view: { sha256: sha256(approvedPng), maxDifferentPixels: 2 }, report: { sha256: sha256(other).toUpperCase(), maxDifferentPixels: 0 },
  }));
  writeFileSync(join(receivedDir, 'extra.received.png'), other);
  writeFileSync(join(receivedDir, 'view.received.png'), encodeRgba(4, 3, makeRgba(4, 3, () => [0, 0, 0, 255])));
  assert.equal(compareA6({ approvedDir, receivedDir }).description,
    'fail: 0 of 3 images match; 1 size mismatch, 1 missing, 1 unapproved; 0 px differ, max 0.0000%');
  writeFileSync(join(receivedDir, 'report.received.png'), Buffer.from('not an image'));
  assert.equal(compareA6({ approvedDir, receivedDir }).description,
    'fail: 0 of 3 images match; 1 size mismatch, 1 unapproved, 1 unreadable; 0 px differ, max 0.0000%');
});

test('A6 refuses without an operator record that names and hashes exactly the approved images', (t) => {
  const dirs = evidence(t);
  const approvedDir = dirs['a6-approved'];
  const receivedDir = dirs['a6-received'];
  const png = encodeRgba(4, 4, image());
  const refused = (pattern) => assert.throws(() => compareA6({ approvedDir, receivedDir }),
    (error) => error instanceof Refusal && pattern.test(error.message));
  writeFileSync(join(approvedDir, 'a6-approval.json'), record({ view: { sha256: sha256(Buffer.from('x')), maxDifferentPixels: 0 } }));
  refused(/approved A6 image view does not match the sha256 in a6-approval\.json/);
  writeFileSync(join(approvedDir, 'a6-approval.json'), record({}));
  refused(/must list exactly the <name>\.approved\.png images/);
  writeFileSync(join(approvedDir, 'a6-approval.json'), record({ view: { sha256: sha256(png), maxDifferentPixels: -1 } }));
  refused(/images\.view must be/);
  writeFileSync(join(approvedDir, 'a6-approval.json'), record({ view: { sha256: sha256(png), maxDifferentPixels: 0 } }, { approvedBy: '' }));
  refused(/approvedBy/);
  writeFileSync(join(approvedDir, 'a6-approval.json'), record({ view: { sha256: sha256(png), maxDifferentPixels: 0 } }, { schema: 'x' }));
  refused(/schema must be/);
  rmSync(join(approvedDir, 'a6-approval.json'));
  refused(/no readable a6-approval\.json; the operator writes it/);
});

test('the poster refuses a HEAD other than the commit claimed, a dirty tree and evidence inside a working tree', async (t) => {
  const { root, head } = checkout(t);
  const dirs = evidence(t);
  const run = async (argv) => {
    const api = fakeGitHub();
    const stdout = output();
    const code = await main(argv, { env: {}, fetch: api.fetch, stdout, stderr: stdout, root, token: 't' });
    assert.equal(api.calls.length, 0);
    return { code, text: stdout.text() };
  };
  const other = 'f'.repeat(40);
  let result = await run(['--commit', other, ...args(dirs)]);
  assert.equal(result.code, 1);
  assert.match(result.text, new RegExp(`^REFUSED: HEAD is ${head}, not the commit claimed \\(${other}\\);.*nothing was posted\\.\\n$`));

  writeFileSync(join(root, 'stray.txt'), 'x');
  result = await run(['--commit', head, ...args(dirs)]);
  assert.match(result.text, /^REFUSED: the working tree has uncommitted or untracked changes/);
  rmSync(join(root, 'stray.txt'));

  const inside = join(root, 'ignored', 'received');
  mkdirSync(inside, { recursive: true });
  result = await run(['--commit', head, ...args({ ...dirs, 'a5-received': inside })]);
  assert.match(result.text, /^REFUSED: the A5 received directory is inside a git working tree/);
  const dotted = join(root, '..evidence');
  mkdirSync(dotted);
  result = await run(['--commit', head, ...args({ ...dirs, 'a5-received': dotted })]);
  assert.match(result.text, /^REFUSED: the A5 received directory is inside a git working tree/);
  rmSync(dotted, { recursive: true });
  const sibling = join(root, '..', 'other');
  mkdirSync(sibling);
  for (const name of ['view.received.json', 'report.received.json']) {
    writeFileSync(join(sibling, name), readFileSync(join(dirs['a5-received'], name)));
  }
  result = await run(['--commit', head, '--dry-run', ...args({ ...dirs, 'a5-received': sibling })]);
  assert.equal(result.code, 0, result.text);
  const elsewhere = checkout(t).root;
  result = await run(['--commit', head, ...args({ ...dirs, 'a6-approved': elsewhere })]);
  assert.match(result.text, /^REFUSED: the A6 approved directory is inside a git working tree/);
  result = await run(['--commit', head, ...args({ ...dirs, 'a6-approved': join(dirs['a6-approved'], 'none') })]);
  assert.match(result.text, /^REFUSED: the A6 approved directory does not exist/);
});

test('the poster refuses received evidence older than the checkout and any real post from CI', async (t) => {
  const { root, head } = checkout(t);
  const dirs = evidence(t);
  const stdout = output();
  const api = fakeGitHub();
  assert.equal(await main(['--commit', head, ...args(dirs)], { env: { CI: 'true' }, fetch: api.fetch, stdout, root, token: 't' }), 1);
  assert.match(stdout.text(), /^REFUSED: posting native evidence from CI is not allowed/);
  utimesSync(join(dirs['a6-received'], 'view.received.png'), new Date('2000-01-01'), new Date('2000-01-01'));
  const stale = output();
  assert.equal(await main(['--commit', head, ...args(dirs)], { env: {}, fetch: api.fetch, stdout: stale, root, token: 't' }), 1);
  assert.match(stale.text(), /REFUSED: a received file is older than the checkout of this commit/);
  assert.equal(api.calls.length, 0);
});

test('a dry run prints the statuses it would post, verdict and counts only, and posts nothing', async (t) => {
  const { root, head } = checkout(t);
  const dirs = evidence(t);
  const api = fakeGitHub();
  const stdout = output();
  assert.equal(await main(['--commit', head, '--dry-run', '--repo', 'o/n', ...args(dirs)],
    { env: { CI: 'true' }, fetch: api.fetch, stdout, root, token: 't' }), 0);
  const posted = stdout.text().split('\n').filter((line) => line.startsWith('dry run:'));
  assert.deepEqual(posted, [
    `dry run: would post to o/n on ${head}: ${JSON.stringify({ context: 'drs/A5', state: 'success', description: 'pass: 2 of 2 state files equal', target_url: DOCS_URL })}`,
    `dry run: would post to o/n on ${head}: ${JSON.stringify({ context: 'drs/A6', state: 'success', description: 'pass: 1 of 1 images match; same size; 0 px differ, max 0.0000%', target_url: DOCS_URL })}`,
  ]);
  assert.equal(api.calls.length, 0);
  writeFileSync(join(dirs['a5-received'], 'report.received.json'), '{"page":6}');
  const failing = output();
  assert.equal(await main(['--commit', head, '--dry-run', '--self-test', ...args(dirs)], { env: {}, fetch: api.fetch, stdout: failing, root, token: 't' }), 3);
  assert.match(failing.text(), /"context":"drs\/self-test\/A5","state":"failure","description":"fail: 1 of 2 state files equal; 1 differ"/);
  assert.equal(api.calls.length, 0);
});

test('posting sends only the verdict statuses to the commit, then re-runs its failed gate', async (t) => {
  const { root, head } = checkout(t);
  const dirs = evidence(t);
  const api = fakeGitHub();
  const stdout = output();
  assert.equal(await main(['--commit', head, '--self-test', '--repo', 'o/n', ...args(dirs)],
    { env: {}, fetch: api.fetch, stdout, root, token: 't' }), 0);
  assert.deepEqual(api.calls, [
    { method: 'POST', path: `/repos/o/n/statuses/${head}`, body: { context: 'drs/self-test/A5', state: 'success', description: 'pass: 2 of 2 state files equal', target_url: DOCS_URL } },
    { method: 'POST', path: `/repos/o/n/statuses/${head}`, body: { context: 'drs/self-test/A6', state: 'success', description: 'pass: 1 of 1 images match; same size; 0 px differ, max 0.0000%', target_url: DOCS_URL } },
    { method: 'GET', path: `/repos/o/n/actions/runs?head_sha=${head}&per_page=100`, body: undefined },
    { method: 'POST', path: '/repos/o/n/actions/runs/9/rerun-failed-jobs', body: undefined },
  ]);
  assert.match(stdout.text(), /re-running failed gate runs 9 on/);
  const posted = api.calls.flatMap((call) => (call.body ? Object.values(call.body) : [])).filter((value) => value !== DOCS_URL).join('\n');
  for (const leak of [root, dirs['a5-approved'], 'view', 'report', 'operator', '\\', '/A']) {
    assert.ok(!posted.replaceAll('drs/self-test/A', '').includes(leak), leak);
  }
});

test('the poster rejects incomplete or unknown arguments', async () => {
  const sha = 'a'.repeat(64);
  const stderr = output();
  for (const argv of [
    [], ['--commit', 'abc1234', '--a5-approved', 'a', '--a5-received', 'b'], ['--commit', sha],
    ['--commit', sha, '--a5-approved', 'a'], ['--commit', sha, '--a6-received', 'b'],
    ['--commit', sha, '--a5-approved', 'a', '--a5-received', 'b', '--context', 'drs/A5'],
    ['--commit', sha, '--commit', sha, '--a5-approved', 'a', '--a5-received', 'b'],
  ]) assert.equal(await main(argv, { env: {}, stderr, stdout: stderr, token: 't' }), 2, argv.join(' '));
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { REQUIREMENTS_SNAPSHOT_MAX_BYTES } from '../src/requirements.mjs';
import { writeSyntheticRun } from '../src/synthetic-run.mjs';
import { verifyApproval } from './helpers/approvals.mjs';
import { readTdms } from './helpers/tdms-read.mjs';
import { workDir } from './helpers/work-dir.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const convertCli = join(here, '..', 'bin', 'drs-convert.mjs');
const requirementsCli = join(here, '..', 'bin', 'drs-requirements.mjs');
const snapshot = join(here, 'fixtures', 'requirements', 'public.json');
let work;
before(() => { work = workDir('cli-approvals'); });
after(() => work.remove());

function run(cli, args, status) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return `exit: ${result.status}\nstdout:\n${result.stdout}stderr:\n${result.stderr}`;
}

function normalize(text, replacements) {
  for (const [path, placeholder] of replacements) {
    text = text.replaceAll(JSON.stringify(path).slice(1, -1), placeholder);
    text = text.replaceAll(path, placeholder);
  }
  return text;
}

function normalizeRequirementsSuccess(text, root) {
  const summary = JSON.parse(text.slice('exit: 0\nstdout:\n'.length, -'stderr:\n'.length));
  assert.ok(isAbsolute(summary.tdms));
  const output = relative(root, summary.tdms);
  assert.ok(output && output !== '..' && !output.startsWith(`..${sep}`) && !isAbsolute(output));
  return normalize(text, [[summary.tdms, `<station>/${output.split(sep).join('/')}`]]);
}

test('CLI usage output', async (t) => {
  for (const [name, cli, args, status] of [
    ['cli-drs-convert-help', convertCli, ['--help'], 0],
    ['cli-drs-convert-usage', convertCli, [], 2],
    ['cli-drs-requirements-help', requirementsCli, ['--help'], 0],
    ['cli-drs-requirements-usage', requirementsCli, [snapshot], 2],
  ]) {
    await t.test(name, (t) => verifyApproval(t, name, run(cli, args, status), { kind: 'text' }));
  }
});

test('CLI conversion success', async (t) => {
  const parent = join(work.dir, 'success');
  const runFixture = await writeSyntheticRun(parent);
  const station = join(parent, 'station');
  let text = run(convertCli, [runFixture.runDir, '--station-root', station], 0);
  const summary = JSON.parse(text.slice('exit: 0\nstdout:\n'.length, -'stderr:\n'.length));
  const tdms = readFileSync(summary.tdms);
  assert.equal(summary.bytes, tdms.length);
  assert.equal(readTdms(tdms).properties.lba_run_dir, runFixture.runDir);
  const normalizedRunDir = '<work>/success/captures/run-<uuid>';
  const normalizedBytes = summary.bytes - Buffer.byteLength(runFixture.runDir) + Buffer.byteLength(normalizedRunDir);
  text = text.replace(` "bytes": ${summary.bytes},\n`, ` "bytes": ${normalizedBytes},\n`);
  await t.test('convert success', (t) => verifyApproval(t, 'cli-drs-convert-success', normalize(text, [
    [join(station, runFixture.runName, 'run.tdms'), '<station>/run-<uuid>/run.tdms'],
  ]), { kind: 'text' }));

  const root = join(work.dir, 'requirements-success');
  const requirements = run(requirementsCli, [snapshot, '--station-root', root], 0);
  await t.test('requirements success', (t) => verifyApproval(t, 'cli-drs-requirements-success', normalizeRequirementsSuccess(requirements, root), { kind: 'text' }));
});

test('requirements success normalizes an edited snapshot output path', () => {
  const root = join(work.dir, 'requirements-edited-station');
  const editedSnapshot = join(work.dir, 'requirements-edited.json');
  const data = JSON.parse(readFileSync(snapshot, 'utf8'));
  data.members[0].api[0].name = 'zero revised';
  const bytes = JSON.stringify(data);
  writeFileSync(editedSnapshot, bytes);
  const original = run(requirementsCli, [snapshot, '--station-root', root], 0);
  const edited = run(requirementsCli, [editedSnapshot, '--station-root', root], 0);
  const normalizedOriginal = normalizeRequirementsSuccess(original, root);
  const normalizedEdited = normalizeRequirementsSuccess(edited, root);
  const originalSummary = JSON.parse(normalizedOriginal.slice('exit: 0\nstdout:\n'.length, -'stderr:\n'.length));
  const summary = JSON.parse(normalizedEdited.slice('exit: 0\nstdout:\n'.length, -'stderr:\n'.length));
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
  assert.equal(summary.tdms, `<station>/requirements-20261205T130000Z-${hash}/requirements.tdms`);
  assert.notEqual(originalSummary.tdms, summary.tdms);
  assert.ok(!normalizedEdited.includes(work.dir));
  assert.ok(!normalizedEdited.includes(JSON.stringify(work.dir).slice(1, -1)));
  assert.throws(() => normalizeRequirementsSuccess(
    `exit: 0\nstdout:\n${JSON.stringify({ tdms: join(`${root}-other`, 'requirements.tdms') })}\nstderr:\n`, root,
  ));
});

test('reachable converter refusals', async (t) => {
  const parent = join(work.dir, 'convert-refusals');
  const runFixture = await writeSyntheticRun(parent);
  const station = join(parent, 'station');
  const replacements = [
    [join(runFixture.runDir, 'station'), '<work>/convert-refusals/captures/run-<uuid>/station'],
    [runFixture.runDir, '<work>/convert-refusals/captures/run-<uuid>'],
  ];
  const cases = [
    ['cli-drs-convert-bad-run-folder', [join(parent, 'not-a-run'), '--station-root', station], [[join(parent, 'not-a-run'), '<work>/convert-refusals/not-a-run']]],
    ['cli-drs-convert-root-in-run', [runFixture.runDir, '--station-root', join(runFixture.runDir, 'station')], replacements],
    ['cli-drs-convert-uniform-limit', [runFixture.runDir, '--station-root', station, '--uniform-max-mib', '0.00001'], replacements],
  ];
  const two = await writeSyntheticRun(join(parent, 'two-traces'), { nitraceFiles: { 'a.det': 'x', 'b.det': 'y' } });
  cases.push(['cli-drs-convert-two-traces', [two.runDir, '--station-root', station], [[join(two.runDir, 'NITraces'), '<work>/convert-refusals/two-traces/captures/run-<uuid>/NITraces']]]);
  const invalid = await writeSyntheticRun(join(parent, 'unknown-schema'), { captureSchema: 'unknown' });
  cases.push(['cli-drs-convert-unknown-schema', [invalid.runDir, '--station-root', station], []]);
  const badJson = await writeSyntheticRun(join(parent, 'bad-json'));
  writeFileSync(join(badJson.runDir, 'capture.json'), '{');
  cases.push(['cli-drs-convert-bad-json', [badJson.runDir, '--station-root', station], []]);
  const badInput = await writeSyntheticRun(join(parent, 'bad-input'));
  const capturePath = join(badInput.runDir, 'capture.json');
  const capture = JSON.parse(readFileSync(capturePath, 'utf8'));
  capture.startMs = null;
  writeFileSync(capturePath, JSON.stringify(capture));
  cases.push(['cli-drs-convert-bad-input', [badInput.runDir, '--station-root', station], []]);
  const txtOnly = await writeSyntheticRun(join(parent, 'txt-only'), { nitraceFiles: { 'invented.txt': 'invented' } });
  cases.push(['cli-drs-convert-txt-without-det', [txtOnly.runDir, '--station-root', station], [
    [join(txtOnly.runDir, 'NITraces'), '<work>/convert-refusals/txt-only/captures/run-<uuid>/NITraces'],
  ]]);
  const io = await writeSyntheticRun(join(parent, 'no-offset'), { iotrace: { format: 'xml' } });
  const ioDir = join(io.runDir, 'NITraces');
  cases.push(['cli-drs-convert-no-utc-offset', [io.runDir, '--station-root', station], [
    [join(ioDir, 'invented-capture.xml'), '<work>/convert-refusals/no-offset/captures/run-<uuid>/NITraces/invented-capture.xml'],
    [ioDir, '<work>/convert-refusals/no-offset/captures/run-<uuid>/NITraces'],
  ]]);
  const badExport = await writeSyntheticRun(join(parent, 'bad-export'), { nitraceFiles: { 'invented-capture.csv': 'a\n' } });
  cases.push(['cli-drs-convert-bad-export', [badExport.runDir, '--station-root', station, '--utc-offset', '+00:00'], []]);
  const hourUs = 3_600_000_000;
  const longTrace = await writeSyntheticRun(join(parent, 'time-span'), {
    dett: false,
    visa: { offsetsUs: [-hourUs, 5 * hourUs, 11 * hourUs + 1_000_000] },
    iotrace: { format: 'xml', offsetMinutes: 0 },
  });
  cases.push(['cli-drs-convert-time-span', [longTrace.runDir, '--station-root', station, '--utc-offset', '+00:00'], []]);
  for (const [name, args, paths] of cases) {
    await t.test(name, (t) => verifyApproval(t, name, normalize(run(convertCli, args, 1), paths), { kind: 'text' }));
  }
});

test('read-det refusals with synthetic files', async (t) => {
  const det = join(work.dir, 'invented.det');
  writeFileSync(det, Buffer.alloc(2048));
  const missing = join(work.dir, 'missing.det');
  for (const [name, path, args] of [
    ['cli-drs-convert-read-det-limit-input', det, ['--dett-max-mib', '0.0009765625']],
    ['cli-drs-convert-read-det-malformed', det, []],
    ['cli-drs-convert-read-det-missing', missing, []],
  ]) {
    await t.test(name, (t) => {
      const text = run(convertCli, ['--read-det', path, ...args], 1);
      return verifyApproval(t, name, normalize(text, [[path, `<work>/${path === det ? 'invented.det' : 'missing.det'}`]]), { kind: 'text' });
    });
  }
});

test('reachable requirements refusals', async (t) => {
  const dir = join(work.dir, 'requirements-refusals');
  mkdirSync(dir, { recursive: true });
  const large = join(dir, 'large.json');
  writeFileSync(large, '');
  truncateSync(large, REQUIREMENTS_SNAPSHOT_MAX_BYTES + 1);
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{');
  const unknown = join(dir, 'unknown.json');
  writeFileSync(unknown, JSON.stringify({ schema: 'ecosystem-requirements@2' }));
  const invalid = join(dir, 'invalid.json');
  const data = JSON.parse(readFileSync(snapshot, 'utf8'));
  data.members[0].level = 'L9';
  writeFileSync(invalid, JSON.stringify(data));
  const missing = join(dir, 'missing.json');
  for (const [name, path] of [
    ['cli-drs-requirements-snapshot-missing', missing],
    ['cli-drs-requirements-snapshot-too-large', large],
    ['cli-drs-requirements-bad-json', bad],
    ['cli-drs-requirements-unknown-schema', unknown],
    ['cli-drs-requirements-invalid-snapshot', invalid],
  ]) {
    await t.test(name, (t) => {
      const text = run(requirementsCli, [path, '--station-root', join(dir, 'station')], 1);
      return verifyApproval(t, name, normalize(text, [[path, `<work>/requirements-refusals/${path.slice(dir.length + 1)}`]]), { kind: 'text' });
    });
  }
});

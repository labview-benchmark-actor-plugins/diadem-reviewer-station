// T-024: tools/check-traces.ps1, LBA's trace check before DIAdem (DRS-REQ-024), run with LBA's command line, and the
// check-traces request of tools/drs-entry.mjs. The DIAdem stub has no registration.json, so a DIAdem detection would
// end the case with code 6, and it records every DIAdem call; no case may make one. Nothing may be written anywhere.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeSyntheticRun } from '../src/synthetic-run.mjs';
import {
  checkTracesEntry, readCalls, runEntry, skipWithoutPowerShell as skip, stationWithout, treeDigest, writeStub,
} from './helpers/open-review.mjs';

const nodeEntry = fileURLToPath(new URL('../tools/drs-entry.mjs', import.meta.url));

async function fixture(t, options = {}) {
  const parent = await mkdtemp(join(tmpdir(), 'drs-check-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { runDir } = await writeSyntheticRun(join(parent, 'captures'), options);
  const stub = join(parent, 'stub');
  await writeStub(stub, { registration: undefined });
  return { parent, runDir, stub };
}

/** Runs `run` and asserts that nothing under the fixture changed, the run folder included, and DIAdem had no call. */
async function unchanged(f, run) {
  const before = await treeDigest(f.parent);
  const runBefore = await treeDigest(f.runDir);
  const result = await run();
  assert.equal(await treeDigest(f.runDir), runBefore, 'the run folder is unchanged');
  assert.equal(await treeDigest(f.parent), before, 'nothing was written');
  assert.deepEqual(await readCalls(f.stub), [], 'DIAdem was not contacted');
  return result;
}

const ids = (check) => check.findings.map((finding) => `${finding.id}:${finding.level}`);

/** Exit 0 with one ASCII JSON line on stdout and nothing on stderr; resolves the check. */
function checked(result) {
  assert.equal(result.status, 0, `exit code; stderr: ${result.stderr}`);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^[^\r\n]+(\r?\n)?$/, 'exactly one line on stdout');
  assert.match(result.stdout, /^[\x20-\x7e\r\n]*$/, 'ASCII only, whatever the console code page');
  const line = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(line), ['code', 'check']);
  assert.equal(line.code, 0);
  assert.deepEqual(Object.keys(line.check), ['schema', 'verdict', 'inputs', 'utcOffset', 'capture', 'dett', 'ioTrace', 'findings']);
  assert.equal(line.check.schema, 'drs-trace-check@1');
  return line.check;
}

function assertRefused(result, code, line) {
  assert.equal(result.status, code, `exit code; stderr: ${result.stderr}`);
  assert.equal(result.stdout, '', 'nothing on stdout');
  assert.match(result.stderr, /^[^\r\n]+(\r?\n)?$/, 'exactly one line on stderr');
  const cause = result.stderr.trim();
  assert.match(cause, /\S\. \S.*\.$/, 'a cause and a fix hint');
  assert.match(cause, line);
}

const runArgs = (f) => ['-RunFolder', f.runDir];
const runFolder = async (f) => {
  f.runDir = join(f.parent, 'captures', `run-${randomUUID()}`);
  await mkdir(f.runDir);
};

const CASES = [
  // 2: bad arguments; nothing is checked.
  ['no arguments', { args: () => [], code: 2, line: /^Supply -RunFolder\. Use: check-traces\.ps1 -RunFolder / }],
  ['only an expected offset', { args: () => ['-ExpectUtcOffset', '+01:00'], code: 2, line: /^Supply -RunFolder\./ }],
  ['a parameter without its value', { args: (f) => [...runArgs(f), '-ExpectUtcOffset'], code: 2, line: /^-ExpectUtcOffset needs a value\./ }],
  ['a station root', { args: (f) => [...runArgs(f), '-StationRoot', join(f.parent, 'station')], code: 2, line: /^Unknown parameter '-StationRoot'\./ }],
  ['a repeated parameter', { args: (f) => [...runArgs(f), ...runArgs(f)], code: 2, line: /^-RunFolder is given twice\./ }],
  ['a positional argument', { args: (f) => [f.runDir], code: 2, line: /^Unexpected argument '/ }],
  ['a relative run folder', { args: () => ['-RunFolder', 'captures'], code: 2, line: /^Give -RunFolder as an absolute path\. Nothing was checked or written\.$/ }],
  ['a run folder that does not exist', { args: (f) => ['-RunFolder', join(f.parent, 'absent')], code: 2, line: /is not a folder\. Select a finished LBA run folder; nothing was checked or written\.$/ }],
  ['a file as run folder', { args: (f) => ['-RunFolder', join(f.runDir, 'capture.json')], code: 2, line: /is not a folder\. Select a finished LBA run folder/ }],
  ['a UNC run folder', { args: () => ['-RunFolder', '\\\\server\\share\\run'], code: 2, line: /^The run folder \\\\server\\share\\run is not on a local drive\. Give -RunFolder as a drive-letter path/ }],
  ['a device-path run folder', { args: (f) => ['-RunFolder', `\\\\?\\${f.runDir}`], code: 2, line: /^The run folder \\\\\?\\.* is not on a local drive\./ }],
  ...['+1', '01:00', '+01:30:00', '+14:30', '-12:30', '-5:00', '-05:00x', 'UTC'].map((offset) => [`the offset ${offset}`, {
    args: (f) => [...runArgs(f), '-ExpectUtcOffset', offset], code: 2,
    line: /^Give -ExpectUtcOffset as \+hh:mm or -hh:mm, from -12:00 to \+14:00\. Nothing was checked or written\.$/,
  }]),
  // 4: a folder that is not a finished LBA run.
  ['a folder that is not an LBA run', {
    setup: async (f) => { f.runDir = join(f.parent, 'captures', 'not-a-run'); await mkdir(f.runDir); },
    code: 4, line: /^The traces were not checked: the folder is not an LBA run folder \(run-<uuid>\)\. Select a finished LBA run folder; nothing was written and DIAdem was not contacted\.$/,
  }],
  ['a run without capture.json', { setup: runFolder, code: 4, line: /^The traces were not checked: the run folder has no capture\.json\. Select a finished LBA run folder/ }],
  ['a run whose capture.json is not JSON', {
    setup: async (f) => { await runFolder(f); await writeFile(join(f.runDir, 'capture.json'), '{'); },
    code: 4, line: /^The traces were not checked: the run's capture\.json was refused \([a-z-]+\)\. Select a finished LBA run folder/,
  }],
  // 1: the station cannot run.
  ['Node.js not on PATH', { node: false, code: 1, line: /^Node\.js is not on PATH\. Install Node\.js 24 or later and retry\.$/ }],
  ...['src/trace-check.mjs', 'tools/drs-entry.mjs'].map((missing) => [`a station without ${missing}`, {
    missing, code: 1, line: /^The station('s Node\.js step)? failed.*\. (Reinstall|Check Node\.js 24 or later on PATH and reinstall) the pinned station release/,
  }]),
  ['a station without tools/drs-entry.ps1', { missing: 'tools/drs-entry.ps1', code: 1, line: /^The station is incomplete: tools\/drs-entry\.ps1 did not load\./ }],
];

async function refusal(t, { args = runArgs, setup, code, line, node, missing }) {
  const f = await fixture(t);
  if (setup) await setup(f);
  const script = missing ? await stationWithout(join(f.parent, 'install'), missing, 'check-traces.ps1') : checkTracesEntry;
  const result = await unchanged(f, () => runEntry(args(f), { stub: f.stub, node, emptyDir: f.parent, script }));
  assertRefused(result, code, line);
}

test('T-024: each refusal of check-traces.ps1 exits with its code and one line, and writes nothing', { skip, concurrency: 4 }, async (t) => {
  await Promise.all(CASES.map(([name, options]) => t.test(name, (st) => refusal(st, options))));
});

test('T-024: check-traces.ps1 prints the check\'s one JSON line, whatever its verdict, and only reads the run', { skip, concurrency: 4 }, async (t) => {
  const cases = [
    ['no traces', {}, [], null, ['no-traces:warn']],
    ['a .nitrace without its export', { dett: false, nitraceFiles: { 'invented-capture.nitrace': 'x' } }, ['-ExpectUtcOffset', '-05:00'], -300, ['iotrace-export-missing:warn']],
    ['an I/O Trace XML without a DETT pair', { dett: false, iotrace: { format: 'xml', offsetMinutes: 60 } }, ['-ExpectUtcOffset', '+01:00'], 60, ['iotrace-export:fail']],
    ['an offset given with a colon', {}, ['-ExpectUtcOffset:-09:30'], -570, ['no-traces:warn']],
    ['an offset of -12:00', {}, ['-ExpectUtcOffset', '-12:00'], -720, ['no-traces:warn']],
  ];
  await Promise.all(cases.map(([name, options, extra, expected, findings]) => t.test(name, async (st) => {
    const f = await fixture(st, options);
    const check = checked(await unchanged(f, () => runEntry([...runArgs(f), ...extra], { stub: f.stub, script: checkTracesEntry })));
    assert.deepEqual(ids(check), findings);
    assert.equal(check.verdict, findings[0].split(':')[1]);
    assert.deepEqual(check.utcOffset, { minutes: expected, source: expected === null ? 'none' : 'expected' });
    // The fixes name DETT and I/O Trace menus such as File » Open; the line escapes them, and JSON restores them.
    if (name.includes('.nitrace')) assert.match(check.findings[0].fix, /File » Open/);
  })));
});

/** Runs tools/drs-entry.mjs as tools/drs-entry.ps1 does, with one JSON request on stdin. */
function runNode(request, stub) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, DRS_DIADEM_STUB: stub };
    const child = spawn(process.execPath, [nodeEntry], { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(request));
  });
}

test('T-024: the check-traces request checks the run without a station root or DIAdem detection', async (t) => {
  const f = await fixture(t, { dett: false, nitraceFiles: { 'invented-capture.nitrace': 'x' } });
  const check = checked(await unchanged(f, () => runNode({ action: 'check-traces', runFolder: f.runDir, expectUtcOffset: '+05:30' }, f.stub)));
  assert.deepEqual(ids(check), ['iotrace-export-missing:warn']);
  assert.deepEqual(check.utcOffset, { minutes: 330, source: 'expected' });
  assert.deepEqual(check.inputs, { dettDet: false, dettTxt: false, ioTraceCapture: true, ioTraceExport: false });
  const refused = await unchanged(f, () => runNode({ action: 'check-traces', runFolder: f.runDir, expectUtcOffset: 60 }, f.stub));
  assert.equal(refused.status, 2, refused.stderr);
  assert.deepEqual(JSON.parse(refused.stdout), {
    code: 2, message: 'Give -ExpectUtcOffset as +hh:mm or -hh:mm, from -12:00 to +14:00. Nothing was checked or written.',
  });
});

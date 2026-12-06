// T-022: tools/open-requirements.ps1 uses the shared live route with DIAdem stubbed; no case contacts DIAdem.
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  readCalls, requirementsEntry, runEntry, skipWithoutPowerShell as skip, supportedRegistration, stationWithout,
  writeStub,
} from './helpers/open-review.mjs';

const sourceSnapshot = fileURLToPath(new URL('./fixtures/requirements/public.json', import.meta.url));
const exists = (path) => stat(path).then(() => true, () => false);
const opened = /^DRS Requirements opened(\r?\n)?$/;

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), 'drs-requirements-entry-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const snapshot = join(parent, 'snapshot.json');
  await copyFile(sourceSnapshot, snapshot);
  return { parent, snapshot, stationRoot: join(parent, 'station'), stub: join(parent, 'stub') };
}

const args = ({ snapshot, stationRoot }) => ['-Snapshot', snapshot, '-StationRoot', stationRoot];

function assertRefused(result, code, pattern) {
  assert.equal(result.status, code, `exit code; stderr: ${result.stderr}`);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^[^\r\n]+(\r?\n)?$/);
  assert.match(result.stderr.trim(), pattern);
}

async function run(t, { options = {}, argumentsFor = args, script, code, line, calls, unchanged = true }) {
  const f = await fixture(t);
  if (options.setup) await options.setup(f);
  const before = await readFile(f.snapshot);
  await writeStub(f.stub, options.stub);
  const stationScript = script ? await stationWithout(join(f.parent, 'install'), script, 'open-requirements.ps1') : requirementsEntry;
  const result = await runEntry(argumentsFor(f), { stub: f.stub, script: stationScript, node: options.node, emptyDir: f.parent });
  assertRefused(result, code, line);
  if (unchanged) assert.deepEqual(await readFile(f.snapshot), before, 'the source snapshot is unchanged');
  const actualCalls = await readCalls(f.stub);
  if (typeof calls === 'function') calls(actualCalls);
  else if (calls !== undefined) assert.deepEqual(actualCalls, calls);
  if (!options.written) assert.equal(await exists(f.stationRoot), false, 'nothing was written under the station root');
}

const noNodeCalls = [];

test('T-022: each refusal has its documented code and one line and leaves the snapshot unchanged', { skip, concurrency: 3 }, async (t) => {
  const cases = [
    ['missing required arguments', { argumentsFor: () => [], code: 2, line: /^Supply -Snapshot and -StationRoot\./ }],
    ['relative snapshot path', { argumentsFor: (f) => ['-Snapshot', 'snapshot.json', '-StationRoot', f.stationRoot], code: 2, line: /absolute local paths/ }],
    ['UNC snapshot path', {
      argumentsFor: (f) => ['-Snapshot', '\\\\server\\share\\snapshot.json', '-StationRoot', f.stationRoot],
      code: 2, line: /absolute local paths/,
    }],
    ['unknown argument', { argumentsFor: (f) => [...args(f), '-RunFolder', 'x'], code: 2, line: /^Unknown parameter '-RunFolder'/ }],
    ['missing requirements layout', { script: 'diadem/requirements.vbs', code: 1, line: /^The station is incomplete: diadem\/requirements\.vbs is missing/, calls: noNodeCalls }],
    ['Node.js not on PATH', { options: { node: false }, code: 1, line: /^Node\.js is not on PATH/, calls: noNodeCalls }],
    ['station root is a file', {
      options: { setup: (f) => writeFile(f.stationRoot, 'not a directory'), written: true },
      code: 3, line: /^Station root refused: .* is not a folder/, calls: [],
    }],
    ['missing snapshot', {
      argumentsFor: (f) => ['-Snapshot', join(f.parent, 'missing.json'), '-StationRoot', f.stationRoot],
      code: 4, line: /^The snapshot was not converted: .*no such file/,
    }],
    ['snapshot with an unsupported schema', {
      options: { setup: (f) => writeFile(f.snapshot, '{"schema":"other"}') },
      code: 4, line: /expected ecosystem-requirements@1/,
    }],
    ['malformed snapshot JSON', {
      options: { setup: (f) => writeFile(f.snapshot, '{') },
      code: 4, line: /snapshot is not valid JSON/,
    }],
    ['no supported DIAdem', {
      options: { stub: { registration: null } }, code: 5, line: /^No 64-bit DIAdem is registered/,
    }],
    ['DIAdem automation is not registered', {
      options: { stub: { registered: false }, written: true }, code: 6, line: /^DIAdem automation \(DIAdem\.ToCommand\) is not registered/,
      calls: ['registered'],
    }],
    ['Data Portal is not empty', {
      options: { stub: { instances: 'one', scenario: 'portal' }, written: true }, code: 7,
      line: /^DIAdem did not open the requirements review: Data Portal is not empty/,
      calls: (actual) => {
        assert.ok(actual.some((call) => call.includes('DrsLaunchOpenRequirements')), actual.join('\n'));
      },
    }],
    ['two DIAdem instances', {
      options: { stub: { instances: 'two' }, written: true }, code: 7, line: /^Cannot identify a single DIAdem instance/,
      calls: ['registered', 'instances'],
    }],
    ['layout failure', {
      options: { stub: { scenario: 'error' }, written: true }, code: 8,
      line: /^DIAdem did not open the requirements review: Stub layout failure/,
    }],
    ['layout was not confirmed', {
      options: { stub: { scenario: 'pending' }, written: true }, code: 8,
      line: /^DIAdem did not confirm the requirements review/,
    }],
  ];
  await Promise.all(cases.map(([name, options]) => t.test(name, (st) => run(st, options))));
});

test('T-022: success prints only the confirmation after DIAdem reports the requirements sheet built', { skip }, async (t) => {
  const f = await fixture(t);
  await writeStub(f.stub);
  const before = await readFile(f.snapshot);
  const result = await runEntry(args(f), { stub: f.stub, script: requirementsEntry });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, opened);
  assert.equal(result.stderr, '');
  assert.deepEqual(await readFile(f.snapshot), before);
  const folders = await readdir(f.stationRoot);
  assert.equal(folders.length, 1);
  const tdms = join(f.stationRoot, folders[0], 'requirements.tdms');
  assert.ok(await exists(tdms));
  assert.equal((await readFile(tdms)).subarray(0, 4).toString('latin1'), 'TDSm');
  const calls = await readCalls(f.stub);
  assert.ok(calls.some((call) => call.includes('DrsLaunchOpenRequirements')), calls.join('\n'));
});

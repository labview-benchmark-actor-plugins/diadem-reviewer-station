// T-018 and T-019: tools/open-review.ps1, the station's entry from LBA (DRS-REQ-018, DRS-REQ-019), run with LBA's
// command line and DIAdem stubbed by test/helpers/diadem-stub.ps1. No case reaches DIAdem.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import test from 'node:test';
import { writeSyntheticRun } from '../src/synthetic-run.mjs';
import {
  holdMutex, readCalls, runEntry, skipWithoutPowerShell as skip, stationWithout, supportedRegistration, treeDigest,
  writeStub,
} from './helpers/open-review.mjs';

const OPENED = /^DRS Review opened(\r?\n)?$/;
const exists = (path) => stat(path).then(() => true, () => false);

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), 'drs-entry-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { runDir } = await writeSyntheticRun(join(parent, 'captures'));
  return { parent, runDir, stationRoot: join(parent, 'station'), stub: join(parent, 'stub') };
}

const reviewArgs = ({ runDir, stationRoot }) => ['-RunFolder', runDir, '-StationRoot', stationRoot];

function assertRefused(result, code, line) {
  assert.equal(result.status, code, `exit code; stderr: ${result.stderr}`);
  assert.equal(result.stdout, '', 'nothing on stdout');
  assert.match(result.stderr, /^[^\r\n]+(\r?\n)?$/, 'exactly one line on stderr');
  const cause = result.stderr.trim();
  assert.match(cause, /\S\. \S.*\.$/, 'a cause and a fix hint');
  assert.match(cause, line);
}

// `started`: no DIAdem was open, so the entry started one, counts the instances again and shows it. `fresh`: that
// DIAdem is still the only one, so the entry asks launch.vbs to empty it.
function assertHandshake(calls, tdms, started = true, fresh = started) {
  const opening = ['registered', 'instances', 'create held', ...(started ? ['instances'] : [])];
  assert.deepEqual(calls.slice(0, opening.length), opening);
  const transaction = calls.slice(opening.length);
  const shown = started ? ["command held keep=True wndshow('shell','normal')"] : [];
  assert.equal(transaction.length, shown.length + 6, calls.join('\n'));
  assert.deepEqual(transaction.slice(0, shown.length), shown);
  const [init, setTdms, setFresh, setResult, open, get] = transaction.slice(shown.length);
  assert.match(init, /^command held keep=True ScriptStart\(".+launch\.vbs", "DrsLaunchInit"\)$/);
  assert.equal(setTdms, `set held DrsLaunchTdms=${tdms}`);
  assert.equal(setFresh, `set held DrsLaunchFresh=${fresh ? 1 : 0}`);
  assert.equal(setResult, 'set held DrsLaunchResult=pending');
  assert.match(open, /^command held keep=True ScriptStart\(".+launch\.vbs", "DrsLaunchOpen"\)$/);
  assert.equal(get, 'get held DrsLaunchResult');
}

async function stationTdms(stationRoot, runDir) {
  const tdms = join(stationRoot, relative(join(runDir, '..'), runDir), 'run.tdms');
  assert.ok(await exists(tdms), 'the run was converted under the station root');
  return tdms;
}

/**
 * Runs one refusal: the code, one line matching `line`, the run folder byte for byte as it was, and the stub's
 * calls equal to `calls` (an array) or accepted by it (a function). `written` false: nothing under the station root.
 * `missing` runs a copy of the station without that file.
 */
async function refusal(t, { stub: config = {}, args = reviewArgs, setup, code, line, calls = [], written = false, hold, node, missing }) {
  const f = await fixture(t);
  if (setup) await setup(f);
  const stub = await writeStub(f.stub, config);
  const script = missing ? await stationWithout(join(f.parent, 'install'), missing) : undefined;
  const before = await treeDigest(f.runDir);
  const release = hold ? await holdMutex(stub.mutexName, hold) : null;
  let result;
  try {
    result = await runEntry(args(f), { stub: f.stub, node, emptyDir: f.parent, script });
  } finally {
    await release?.();
  }
  assertRefused(result, code, line);
  assert.equal(await treeDigest(f.runDir), before, 'the run folder is unchanged');
  const made = await readCalls(f.stub);
  if (typeof calls === 'function') calls(made, f, config);
  else assert.deepEqual(made, calls);
  assert.ok(!made.some((call) => /^(command|set|get) /.test(call)) || code >= 7, 'no review command before a refusal');
  if (!written) assert.equal(await exists(f.stationRoot), false, 'nothing was written under the station root');
}

const noCommand = (expected) => (calls) => assert.deepEqual(calls, expected);
const fullHandshake = (calls, f, config) => {
  const instances = config.instances ?? 'none';
  assertHandshake(calls, join(f.stationRoot, relative(join(f.runDir, '..'), f.runDir), 'run.tdms'), ['none', 'joined'].includes(instances), instances === 'none');
};
const throughCreate = (calls) => assert.deepEqual(calls.slice(0, 3), ['registered', 'instances', 'create held']);

const CASES = [
  // 2: bad arguments; nothing is written and DIAdem is not contacted.
  ['no arguments', { args: () => [], code: 2, line: /^Supply -RunFolder and -StationRoot\./ }],
  ['no station root', { args: (f) => ['-RunFolder', f.runDir], code: 2, line: /^Supply -RunFolder and -StationRoot\./ }],
  ['a parameter without its value', { args: (f) => ['-RunFolder', f.runDir, '-StationRoot'], code: 2, line: /^-StationRoot needs a value\./ }],
  ['an unknown parameter', { args: (f) => [...reviewArgs(f), '-Snapshot', 'x'], code: 2, line: /^Unknown parameter '-Snapshot'\./ }],
  ['a repeated parameter', { args: (f) => ['-RunFolder', f.runDir, ...reviewArgs(f)], code: 2, line: /^-RunFolder is given twice\./ }],
  ['a positional argument', { args: (f) => [f.runDir, f.stationRoot], code: 2, line: /^Unexpected argument '/ }],
  ['the developer route mixed in', { args: (f) => [...reviewArgs(f), '-UseOpenDIAdem'], code: 2, line: /^-Tdms and -UseOpenDIAdem cannot be combined/ }],
  ['a relative run folder', { args: (f) => ['-RunFolder', 'captures', '-StationRoot', f.stationRoot], code: 2, line: /absolute paths/ }],
  ['a run folder that does not exist', { args: (f) => ['-RunFolder', join(f.parent, 'absent'), '-StationRoot', f.stationRoot], code: 2, line: /is not a folder\. Select a finished LBA run folder/ }],
  ['a UNC run folder', { args: (f) => ['-RunFolder', '\\\\server\\share\\run', '-StationRoot', f.stationRoot], code: 2, line: /^The run folder \\\\server\\share\\run is not on a local drive\. Give -RunFolder as a drive-letter path/ }],
  ['an anchor without -CompareRunFolder', { args: (f) => [...reviewArgs(f), '-AnchorMarker', 'm-1234-1'], code: 2, line: /^-AnchorRunClose and -AnchorMarker choose the anchor of -CompareRunFolder\./ }],
  ['a run compared with itself', { args: (f) => [...reviewArgs(f), '-CompareRunFolder', f.runDir], code: 2, line: /^-CompareRunFolder is the same folder as -RunFolder, directly or through a junction or link\. Give a second, different finished LBA run folder; nothing was written and DIAdem was not contacted\.$/ }],
  // E4 checks both runs before converting either, so none of these writes run A.
  ['a run compared with a junction to it', {
    skip: process.platform === 'win32' ? false : 'a directory junction exists only on Windows',
    setup: async (f) => { f.runB = join(f.parent, 'links', `run-${randomUUID()}`); await mkdir(join(f.parent, 'links')); await symlink(f.runDir, f.runB, 'junction'); },
    args: (f) => [...reviewArgs(f), '-CompareRunFolder', f.runB], code: 2, line: /^-CompareRunFolder is the same folder as -RunFolder, directly or through a junction or link\./,
  }],
  ['two runs of the same folder name', {
    setup: async (f) => { f.runB = join(f.parent, 'other', basename(f.runDir)); await cp(f.runDir, f.runB, { recursive: true }); },
    args: (f) => [...reviewArgs(f), '-CompareRunFolder', f.runB], code: 2, line: /^Both run folders are named run-[0-9a-f-]+, so they would share one station copy\. Give -CompareRunFolder as a run with a different folder name; nothing was written and DIAdem was not contacted\.$/,
  }],
  ['a run B that does not exist', { args: (f) => [...reviewArgs(f), '-CompareRunFolder', join(f.parent, 'captures', `run-${randomUUID()}`)], code: 2, line: /^The run folder .* is not a folder\. Select a finished LBA run folder; nothing was written\.$/ }],
  ['a relative run B', { args: (f) => [...reviewArgs(f), '-CompareRunFolder', 'captures'], code: 2, line: /^Give -CompareRunFolder and -StationRoot as absolute paths\. Nothing was written and DIAdem was not contacted\.$/ }],
  ['two anchors', { args: (f) => [...reviewArgs(f), '-CompareRunFolder', join(f.parent, 'b'), '-AnchorMarker', 'x', '-AnchorRunClose', '1'], code: 2, line: /^Choose one anchor: give either a marker or a run-close event as the anchor, not both\. Nothing was written/ }],
  ['a run-close anchor that is not a whole number', { args: (f) => [...reviewArgs(f), '-CompareRunFolder', join(f.parent, 'b'), '-AnchorRunClose', '0'], code: 2, line: /^Choose one anchor: give the run-close event as a whole number from 1 to 1000000\./ }],
  ['a comparison on the developer route', { args: (f) => ['-Tdms', join(f.parent, 'run.tdms'), '-CompareRunFolder', f.runDir], code: 2, line: /^-Tdms and -UseOpenDIAdem cannot be combined with -RunFolder, -StationRoot or -CompareRunFolder\./ }],
  ['a device-path run folder', { args: (f) => ['-RunFolder', `\\\\?\\${f.runDir}`, '-StationRoot', f.stationRoot], code: 2, line: /^The run folder \\\\\?\\.* is not on a local drive\./ }],
  // 3: a refused station root, before anything is written.
  ['a station root inside the run folder', { args: (f) => ['-RunFolder', f.runDir, '-StationRoot', join(f.runDir, 'station')], code: 3, line: /^Station root refused: .*Choose a station root outside every LBA run folder; nothing was written\.$/ }],
  ['the run folder as station root', { args: (f) => ['-RunFolder', f.runDir, '-StationRoot', f.runDir], code: 3, line: /^Station root refused: / }],
  ['a station root that is a file', {
    setup: (f) => writeFile(f.stationRoot, 'not a folder'), written: true,
    code: 3, line: /^Station root refused: .* is not a folder\./,
  }],
  // 4: a failed conversion; DIAdem is not contacted.
  ['a folder that is not an LBA run', {
    setup: async (f) => { f.runDir = join(f.parent, 'captures', 'not-a-run'); await mkdir(f.runDir); },
    written: true, code: 4, line: /^The run was not converted: .*not an LBA run folder.*DIAdem was not contacted\.$/,
  }],
  ['runs without the anchor (E4)', {
    setup: async (f) => { f.runB = (await writeSyntheticRun(join(f.parent, 'captures'))).runDir; },
    args: (f) => [...reviewArgs(f), '-CompareRunFolder', f.runB],
    written: true, code: 4, line: /^The runs cannot be compared: run A has no DETT trace, so it has no DETT run-close event \(type 26\)\. Choose an anchor both runs hold; DIAdem was not contacted\.$/,
  }],
  ['a run whose capture.json is not JSON', {
    setup: async (f) => {
      f.runDir = join(f.parent, 'captures', `run-${randomUUID()}`);
      await mkdir(f.runDir);
      await writeFile(join(f.runDir, 'capture.json'), '{');
    },
    written: true, code: 4, line: /^The run was not converted: .*DIAdem was not contacted\.$/,
  }],
  // 5: no supported 64-bit DIAdem, refused before conversion (T-019 covers an unlisted release separately).
  ['no 64-bit DIAdem registered', { stub: { registration: null }, code: 5, line: /^No 64-bit DIAdem is registered\. Install a 64-bit DIAdem release listed in diadem-support\.json\.$/ }],
  ['a 32-bit DIAdem', { stub: { registration: { ...supportedRegistration, bitness: 32 } }, code: 5, line: /^DIAdem .* \(32-bit\) is not a supported release\. Install a 64-bit DIAdem release/ }],
  // 6: DIAdem automation not registered.
  ['unreadable registration metadata', { stub: { registration: undefined }, code: 6, line: /^Cannot read the DIAdem registration\. Repair the 64-bit DIAdem installation and retry\.$/ }],
  ['invalid registration metadata', { stub: { registration: { ...supportedRegistration, executable: 'DIAdem.exe' } }, code: 6, line: /^Invalid DIAdem registration metadata\. Repair/ }],
  ['no DIAdem.ToCommand class', { stub: { registered: false }, written: true, code: 6, line: /^DIAdem automation \(DIAdem\.ToCommand\) is not registered/, calls: ['registered'] }],
  // 7: a DIAdem session that cannot take the review.
  ['a DRS Review already open', { stub: { instances: 'one', scenario: 'exists' }, written: true, code: 7, line: /^DIAdem did not open the review: DRS Review already exists\. Use its sheet or start a separate review session\.$/, calls: fullHandshake }],
  ['a Data Portal that is not empty', { stub: { instances: 'one', scenario: 'portal' }, written: true, code: 7, line: /^DIAdem did not open the review: Data Portal is not empty\. Use an empty review session; DRS will not clear your data\.$/, calls: fullHandshake }],
  ['a session refusal after DIAdem\'s own words', { stub: { instances: 'one', scenario: 'prefixed-portal' }, written: true, code: 7, line: /^DIAdem did not open the review: Data Portal is not empty\. Use an empty review session; DRS will not clear your data\.$/, calls: fullHandshake }],
  ['DIAdem busy', { stub: { instances: 'one', locked: true }, written: true, code: 7, line: /^DIAdem is busy\./, calls: noCommand(['registered', 'instances', 'create held']) }],
  ['a DIAdem the user opened while the entry started one', { stub: { instances: 'joined', scenario: 'portal' }, written: true, code: 7, line: /^DIAdem did not open the review: Data Portal is not empty\. Use an empty review session; DRS will not clear your data\.$/, calls: fullHandshake }],
  ['two DIAdem instances', { stub: { instances: 'two' }, written: true, code: 7, line: /^Cannot identify a single DIAdem instance/, calls: ['registered', 'instances'] }],
  ['DIAdem in another Windows session', { stub: { instances: 'other-session' }, written: true, code: 7, line: /^Cannot identify a single DIAdem instance/, calls: ['registered', 'instances'] }],
  ['another launch in progress', { hold: 'held', written: true, code: 7, line: /^Another DRS review launch is in progress/, calls: ['registered'] }],
  ['a launch that stopped unexpectedly', { hold: 'abandoned', written: true, code: 7, line: /^A previous DRS launch stopped unexpectedly/, calls: ['registered'] }],
  // 8: DIAdem did not confirm the layout.
  ['a review error', { stub: { scenario: 'error' }, written: true, code: 8, line: /^DIAdem did not open the review: Stub layout failure\. See the DIAdem window/, calls: fullHandshake }],
  ['an unmarked error that names the Data Portal', { stub: { scenario: 'unmarked-portal' }, written: true, code: 8, line: /^DIAdem did not open the review: Data Portal export failed\. See the DIAdem window/, calls: fullHandshake }],
  ['a pending result', { stub: { scenario: 'pending' }, written: true, code: 8, line: /^DIAdem did not confirm the review \(DrsLaunchResult: pending\)/, calls: fullHandshake }],
  ['an unreadable result', { stub: { scenario: 'unreadable' }, written: true, code: 8, line: /DrsLaunchResult: unreadable/, calls: fullHandshake }],
  ['a failed result read', { stub: { scenario: 'read-threw' }, written: true, code: 8, line: /^DIAdem automation failed: Stub result read failed\./, calls: fullHandshake }],
  ['a refused command', { stub: { scenario: 'command-refused' }, written: true, code: 8, line: /^DIAdem refused the review command\./, calls: (calls) => { throughCreate(calls); assert.equal(calls.length, 10); } }],
  ['a failed command', { stub: { scenario: 'command-threw' }, written: true, code: 8, line: /^DIAdem automation failed: Stub command failed\./, calls: (calls) => { throughCreate(calls); assert.equal(calls.length, 10); } }],
  ['a refused variable', { stub: { scenario: 'set-refused' }, written: true, code: 8, line: /^DIAdem did not accept DrsLaunchTdms\./, calls: (calls) => { throughCreate(calls); assert.equal(calls.length, 7); } }],
  ['automation that does not start', { stub: { scenario: 'create-threw' }, written: true, code: 8, line: /^DIAdem automation did not start: Stub automation did not start\./, calls: ['registered', 'instances', 'create held'] }],
  // 1: the station cannot run.
  ['Node.js not on PATH', { node: false, code: 1, line: /^Node\.js is not on PATH\. Install Node\.js 24 or later and retry\.$/ }],
  ...['diadem/launch.vbs', 'diadem/review.vbs', 'diadem/report.vbs', 'diadem/compare.vbs', 'tools/diadem-registration.ps1'].map((missing) => [`a station without ${missing}`, {
    missing, code: 1, line: new RegExp(`^The station is incomplete: ${missing.replaceAll('.', '\\.')} is missing\\. Reinstall the pinned station release\\.$`),
  }]),
];

test('T-018: each refusal exits with its code and one line, and leaves the run folder unchanged', { skip, concurrency: 4 }, async (t) => {
  await Promise.all(CASES.map(([name, options]) => t.test(name, { skip: options.skip ?? false }, (st) => refusal(st, options))));
});

test('T-019: the live route refuses an unlisted DIAdem release before conversion or DIAdem contact', { skip }, async (t) => {
  await refusal(t, {
    stub: { registration: { ...supportedRegistration, productVersion: '26.3.0' } },
    code: 5, line: /^DIAdem 26\.3\.0 \(64-bit\) is not a supported release\. Install a 64-bit DIAdem release listed in diadem-support\.json\.$/,
  });
});

// DIAdem holds the run.tdms of a review it has loaded, so a second launch for that run cannot replace it: a session
// refusal before DIAdem is contacted, not a failed conversion. Only Windows refuses to replace an open file.
test('T-018: a station copy held open by its review refuses with code 7 and stays as it was', { skip: process.platform === 'win32' ? skip : 'only Windows refuses to replace an open file' }, async (t) => {
  let handle;
  let tdms;
  try {
    await refusal(t, {
      setup: async (f) => {
        tdms = join(f.stationRoot, relative(join(f.runDir, '..'), f.runDir), 'run.tdms');
        await mkdir(join(tdms, '..'), { recursive: true });
        await writeFile(tdms, 'held by DIAdem');
        handle = await open(tdms, constants.O_RDONLY | constants.UV_FS_O_EXLOCK);
      },
      written: true, code: 7,
      line: /^The station's copy of this run is in use, most likely by its DRS Review open in DIAdem: .*run\.tdms could not be replaced\. Use that review, or close DIAdem without saving and retry; the copy was left as it was and DIAdem was not contacted\.$/,
    });
  } finally {
    await handle?.close();
  }
  assert.equal(await readFile(tdms, 'utf8'), 'held by DIAdem');
});

test('T-018: success prints only "DRS Review opened" after DIAdem confirms the layout', { skip, concurrency: 2 }, async (t) => {
  await Promise.all(['none', 'one'].map((instances) => t.test(
    instances === 'none' ? 'DIAdem started by the entry' : 'an idle open DIAdem', async (st) => {
      const f = await fixture(st);
      await writeStub(f.stub, { instances });
      const before = await treeDigest(f.runDir);
      const result = await runEntry(reviewArgs(f), { stub: f.stub });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, OPENED);
      assert.equal(result.stderr, '');
      assert.equal(await treeDigest(f.runDir), before, 'the run folder is unchanged');
      const tdms = await stationTdms(f.stationRoot, f.runDir);
      assertHandshake(await readCalls(f.stub), tdms, instances === 'none');
      assert.equal((await readFile(tdms)).subarray(0, 4).toString('latin1'), 'TDSm');
    },
  )));
});

test('T-023 E4: a run B whose station copy is a junction to run A\'s is refused before anything is written', {
  skip: process.platform === 'win32' ? skip : 'a directory junction exists only on Windows',
}, async (t) => {
  const f = await fixture(t);
  const runB = (await writeSyntheticRun(join(f.parent, 'captures'))).runDir;
  const copyA = join(f.stationRoot, basename(f.runDir));
  await mkdir(copyA, { recursive: true });
  await writeFile(join(copyA, 'run.tdms'), 'run A station copy');
  await symlink(copyA, join(f.stationRoot, basename(runB)), 'junction');
  await writeStub(f.stub);
  const before = [await treeDigest(f.runDir), await treeDigest(runB), await treeDigest(copyA)];
  const result = await runEntry([...reviewArgs(f), '-CompareRunFolder', runB], { stub: f.stub });
  assertRefused(result, 2, /^The two runs would share one station copy through a junction or link under the station root\. Remove that link or choose another station root; nothing was written and DIAdem was not contacted\.$/);
  assert.deepEqual([await treeDigest(f.runDir), await treeDigest(runB), await treeDigest(copyA)], before, 'both runs and run A\'s station copy are unchanged');
  assert.deepEqual(await readCalls(f.stub), [], 'DIAdem was not contacted');
});

test('T-023 E4: a run B whose station copy is a junction to a missing folder is refused before anything is written', {
  skip: process.platform === 'win32' ? skip : 'a directory junction exists only on Windows',
}, async (t) => {
  const f = await fixture(t);
  const runB = (await writeSyntheticRun(join(f.parent, 'captures'))).runDir;
  const copyA = join(f.stationRoot, basename(f.runDir));
  await mkdir(f.stationRoot, { recursive: true });
  await symlink(copyA, join(f.stationRoot, basename(runB)), 'junction');
  await writeStub(f.stub);
  const before = [await treeDigest(f.runDir), await treeDigest(runB)];
  const result = await runEntry([...reviewArgs(f), '-CompareRunFolder', runB], { stub: f.stub });
  assertRefused(result, 2, /^The station copy of run B is a junction or link to a folder that does not exist\. Remove that link or choose another station root; nothing was written and DIAdem was not contacted\.$/);
  assert.deepEqual([await treeDigest(f.runDir), await treeDigest(runB)], before, 'both run folders are unchanged');
  assert.equal(await exists(copyA), false, 'run A\'s station copy was not created');
  assert.deepEqual(await readCalls(f.stub), [], 'DIAdem was not contacted');
});

// E4: the second run is converted beside the first and both anchor instants reach diadem/launch.vbs as numbers.
test('T-023 E4: -CompareRunFolder converts both runs and passes run B and both anchors to the launch', { skip }, async (t) => {
  const f = await fixture(t);
  const runB = (await writeSyntheticRun(join(f.parent, 'captures'), {
    markers: [{ id: 'm-1234-1', kind: 'user-marker', label: 'invented user marker', instantMs: 1500, frameIndex: 18 }],
  })).runDir;
  await writeStub(f.stub);
  const before = [await treeDigest(f.runDir), await treeDigest(runB)];
  const result = await runEntry([...reviewArgs(f), '-CompareRunFolder', runB, '-AnchorMarker', 'm-1234-1'], { stub: f.stub });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, OPENED);
  assert.equal(result.stderr, '');
  assert.deepEqual([await treeDigest(f.runDir), await treeDigest(runB)], before, 'both run folders are unchanged');
  const [tdmsA, tdmsB] = [await stationTdms(f.stationRoot, f.runDir), await stationTdms(f.stationRoot, runB)];
  const calls = await readCalls(f.stub);
  const compare = [
    `set held DrsLaunchCompareTdms=${tdmsB}`, 'set held DrsLaunchCompareAnchor=marker "m-1234-1"',
    'set held DrsLaunchAnchorA=1.2345', 'set held DrsLaunchAnchorB=1.5',
  ];
  const at = calls.indexOf(compare[0]);
  assert.deepEqual(calls.slice(at, at + 4), compare, calls.join('\n'));
  assertHandshake([...calls.slice(0, at), ...calls.slice(at + 4)], tdmsA);
});

test('T-018: a drive-letter run folder written with forward slashes passes validation and converts', { skip }, async (t) => {
  const f = await fixture(t);
  await writeStub(f.stub);
  const before = await treeDigest(f.runDir);
  // On Windows this is C:/…/run-<uuid>; convertRun resolves it to the C:\… form that diadem/review.vbs accepts.
  const result = await runEntry(['-RunFolder', f.runDir.replaceAll('\\', '/'), '-StationRoot', f.stationRoot], { stub: f.stub });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, OPENED);
  assert.equal(result.stderr, '');
  assert.equal(await treeDigest(f.runDir), before, 'the run folder is unchanged');
  assertHandshake(await readCalls(f.stub), await stationTdms(f.stationRoot, f.runDir));
});

test('T-018: every outcome releases the launch mutex', { skip }, async (t) => {
  const f = await fixture(t);
  const mutexName = `Local\\DRS.ReviewLaunch.test-${randomUUID()}`;
  const release = await holdMutex(mutexName, 'anchor');
  try {
    // A launch that kept the mutex past its exit would leave it abandoned for the next one.
    for (const [scenario, code] of [['command-threw', 8], ['portal', 7], ['read-threw', 8], ['opened', 0], ['create-threw', 8], ['opened', 0]]) {
      await rm(f.stub, { recursive: true, force: true });
      await writeStub(f.stub, { mutexName, scenario });
      const result = await runEntry(reviewArgs(f), { stub: f.stub });
      assert.equal(result.status, code, `${scenario}: ${result.stderr}`);
      assert.doesNotMatch(result.stderr, /previous DRS launch stopped unexpectedly/);
    }
  } finally {
    await release();
  }
});

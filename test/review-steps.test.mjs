import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { StubDriver } from '../src/agent-stub.mjs';
import { convertRun, readStationMarkers, RUN_FILE, STATION_MARKERS_FILE, UNREADABLE_LABEL } from '../src/convert.mjs';
import { placeholderPng, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { readTdms, tdmsTimeToUnixNs } from '../src/tdms-reader.mjs';
import { agentFixture, treeDigest } from './helpers/agent-fixture.mjs';
import { withDeletePending } from './helpers/delete-pending.mjs';
import { workDir } from './helpers/work-dir.mjs';
import { RESULT_EXIT, resultTarget, stationMarkerStep } from '../tools/station-marker.mjs';

const TOOL = fileURLToPath(new URL('../tools/station-marker.mjs', import.meta.url));
const TOOLS = dirname(TOOL);
const SCRIPT = fileURLToPath(new URL('./review-steps.wsf', import.meta.url));
const EMOJI = '\u{1F600}';
const exactly = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
// The converter's reason for refusing a label DIAdem 2026 cannot read, as the tool and the review give it.
const TOOL_UNREADABLE = exactly(`The station marker was refused: ${UNREADABLE_LABEL}. Nothing was saved.`);
const REVIEW_UNREADABLE = `${UNREADABLE_LABEL[0].toUpperCase()}${UNREADABLE_LABEL.slice(1)}; nothing was saved.`;
const hex = (text) => Array.from({ length: text.length },
  (_, i) => text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')).join('');
const unhex = (text) => String.fromCharCode(...(text.match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)));

function tool(args) {
  return spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
}

async function readResult(file) {
  const bytes = await readFile(file);
  assert.equal(bytes.subarray(0, 2).toString('hex'), 'fffe', 'UTF-16LE with a byte order mark');
  const [status, id, message, rest] = bytes.subarray(2).toString('utf16le').split('\r\n');
  assert.equal(rest, '');
  await rm(file);
  return { status, id, message };
}

async function tdmsMarkers(stationRunDir) {
  const { groups } = readTdms(await readFile(join(stationRunDir, RUN_FILE)));
  const values = (name) => groups.get('Markers').channels.get(name).values;
  return values('Id').map((id, i) => ({ id, kind: values('Kind')[i], label: values('Label')[i], instantS: values('Time_s')[i] }));
}

test('T-023 P4: tools/station-marker.mjs saves a station marker beside the run and converts the run again', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-station-marker-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const before = await treeDigest(run.runDir);
  const result = join(parent, 'result.txt');
  const common = ['--run-folder', run.runDir, '--station-root', args.stationRoot, '--result', result];
  const label = '\u2713'.repeat(80);

  let child = tool(['add', '--instant-ns=-5000000', `--label-hex=${hex(label)}`, ...common]);
  assert.equal(child.status, 0, child.stderr);
  const added = await readResult(result);
  assert.equal(added.status, 'ok');
  assert.match(added.id, /^s-[0-9a-f-]{36}$/);
  assert.equal(added.message, '');
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => [m.id, m.kind, m.instantMs, m.label]),
    [[added.id, 'station-marker', -5, label]]);
  assert.deepEqual((await tdmsMarkers(stationRunDir)).filter((m) => m.kind === 'station-marker'),
    [{ id: added.id, kind: 'station-marker', label, instantS: -0.005 }]);

  const sidecar = await readFile(join(stationRunDir, STATION_MARKERS_FILE));
  for (const [argv, pattern] of [
    [['add', '--instant-ns=0', `--label-hex=${hex(`x${label}`)}`], /at most 80 characters.*Nothing was saved\.$/],
    [['add', '--instant-ns=0', `--label-hex=${hex(`a${EMOJI}`)}`], TOOL_UNREADABLE],
    [['add', '--instant-ns=0', '--label-hex=D83D'], TOOL_UNREADABLE],
    [['add', '--instant-ns=0', '--label-hex=00e'], /--label-hex must be UTF-16 code units of four hex digits each\. Nothing was saved\.$/],
    [['add', '--instant-ns=86400000000001'], /within a day of the run's first frame\. Nothing was saved\.$/],
    [['add', '--instant-ns=1.5'], /give --instant-ns as whole nanoseconds\. Nothing was saved\.$/],
    [['add', '--instant-ns=0', '--bogus=1'], /was given Unknown option '--bogus'.*Nothing was saved\.$/],
    [['move', '--instant-ns=0'], /give the action add or remove\. Nothing was saved\.$/],
    [['remove', '--id-hex='], /give the id of the station marker to remove\. Nothing was saved\.$/],
    [['remove', `--id-hex=${hex('s-unknown')}`], /^That station marker is no longer in the station's markers; nothing was removed\.$/],
  ]) {
    child = tool([...argv, ...common]);
    assert.equal(child.status, 1, argv.join(' '));
    const refused = await readResult(result);
    assert.equal(refused.status, 'refused', argv.join(' '));
    assert.equal(refused.id, '');
    assert.match(refused.message, pattern);
  }
  assert.deepEqual(await readFile(join(stationRunDir, STATION_MARKERS_FILE)), sidecar, 'a refused step leaves the sidecar unchanged');

  child = tool(['remove', `--id-hex=${hex(added.id)}`, ...common]);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(await readResult(result), { status: 'ok', id: added.id, message: '' });
  assert.deepEqual(await readStationMarkers(stationRunDir), []);
  assert.deepEqual((await tdmsMarkers(stationRunDir)).map((m) => m.kind), ['user-marker', 'user-marker', 'user-marker']);

  const inRun = join(run.runDir, 'result.txt');
  for (const [argv, message, code] of [
    [['--result', inRun], /Give --result outside the LBA run folder; nothing was saved\./, RESULT_EXIT['run-folder']],
    [[], /Give --result; nothing was saved\./, RESULT_EXIT.missing],
  ]) {
    child = tool(['add', '--instant-ns=0', '--run-folder', run.runDir, '--station-root', args.stationRoot, ...argv]);
    assert.equal(child.status, code);
    assert.match(child.stderr, message);
  }
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');
  assert.deepEqual(await readStationMarkers(stationRunDir), []);
});

test('T-023 P4: tools/station-marker.mjs refuses a --result that is a link or leads into the run folder, before any edit', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-station-marker-result-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const capture = join(run.runDir, 'capture.json');
  const captureBytes = await readFile(capture);
  const before = await treeDigest(run.runDir);
  const add = (result) => tool(['add', '--instant-ns=0', `--label-hex=${hex('kept out')}`, '--run-folder', run.runDir,
    '--station-root', args.stationRoot, '--result', result]);
  const refused = async (result, message, where, code) => {
    const child = add(result);
    assert.equal(child.status, code, where);
    assert.match(child.stderr, message, where);
    assert.deepEqual(await readFile(capture), captureBytes, `${where}: capture.json is byte-identical`);
    assert.equal(await readStationMarkers(stationRunDir), null, `${where}: no marker was added`);
  };

  // A folder link (a junction on Windows) to the run folder: outside it as given, inside it once resolved.
  const runLink = join(parent, 'run-link');
  await symlink(run.runDir, runLink, 'junction');
  await refused(join(runLink, 'capture.json'), /^Give --result outside the LBA run folder; nothing was saved\.$/m, 'through a folder link', RESULT_EXIT['run-folder']);
  await refused(runLink, /^Give --result as a new or regular file, not a link or a folder; nothing was saved\.$/m, 'a folder link', RESULT_EXIT['not-file']);
  await refused(join(parent, 'missing', 'result.txt'), /^Give --result in a folder that exists; nothing was saved\.$/m, 'a missing folder', RESULT_EXIT['no-folder']);

  await t.test('a file link to capture.json', async (st) => {
    const fileLink = join(parent, 'result-link.txt');
    try {
      await symlink(capture, fileLink, 'file');
    } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') {
        st.skip('creating a file symbolic link needs Developer Mode or the Create symbolic links right on Windows; CI on Linux runs it');
        return;
      }
      throw error;
    }
    await refused(fileLink, /^Give --result as a new or regular file, not a link or a folder; nothing was saved\.$/m, 'a file link', RESULT_EXIT['not-file']);
  });

  // A hard link is a regular file: the result replaces the name, so capture.json keeps its bytes.
  const hardLink = join(parent, 'result-hard.txt');
  await link(capture, hardLink);
  const child = add(hardLink);
  assert.equal(child.status, 0, child.stderr);
  assert.equal((await readResult(hardLink)).status, 'ok');
  assert.deepEqual(await readFile(capture), captureBytes, 'a hard link to capture.json is replaced, not written through');
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => m.label), ['kept out']);
  assert.deepEqual((await readdir(parent)).filter((name) => name.endsWith('.tmp')), [], 'no temporary result is left');
});

test('T-023 P4: tools/station-marker.mjs refuses a --result in any other LBA run or the station root, before any edit', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-station-marker-other-run-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const sibling = await writeSyntheticRun(parent);
  const siblingCapture = join(sibling.runDir, 'capture.json');
  await mkdir(join(sibling.runDir, 'sub'));
  // A run outside LBA's captures\run-* layout is found by the marker files it holds.
  const copied = join(parent, 'copied run');
  await mkdir(join(copied, 'sub'), { recursive: true });
  await writeFile(join(copied, 'capture.json'), await readFile(siblingCapture));
  await mkdir(join(parent, 'ordinary'));
  const add = (label, result) => tool(['add', '--instant-ns=0', `--label-hex=${hex(label)}`, '--run-folder', run.runDir,
    '--station-root', args.stationRoot, '--result', result]);
  const before = await treeDigest(parent);
  const inCaptures = /^Give --result outside any LBA run folder \(.* is in a captures\\run-\* folder\); nothing was saved\.$/m;
  for (const [label, result, message, where, code] of [
    ['kept out', siblingCapture, inCaptures, "a sibling run's capture.json", RESULT_EXIT['lba-run']],
    ['kept out', join(sibling.runDir, 'sub', 'result.txt'), inCaptures, "a sibling run's sub-folder", RESULT_EXIT['lba-run']],
    ['kept out', join(copied, 'sub', 'result.txt'),
      /^Give --result outside any LBA run folder \(.*copied run holds capture\.json\); nothing was saved\.$/m, "a copied run's sub-folder", RESULT_EXIT['lba-run']],
    ['kept out', join(args.stationRoot, 'result.txt'),
      /^Give --result outside the station root, which holds the station markers of each run; nothing was saved\.$/m, 'the station root', RESULT_EXIT['station-root']],
    [`a${EMOJI}`, siblingCapture, inCaptures, 'a refused marker with a result in a sibling run', RESULT_EXIT['lba-run']],
  ]) {
    const child = add(label, result);
    assert.equal(child.status, code, where);
    assert.match(child.stderr, message, where);
    assert.deepEqual(await treeDigest(parent), before, `${where}: nothing is written anywhere`);
  }
  assert.equal(await readStationMarkers(stationRunDir), null, 'no marker was added');

  const ordinary = join(parent, 'ordinary', 'result.txt');
  const child = add('allowed', ordinary);
  assert.equal(child.status, 0, child.stderr);
  assert.equal((await readResult(ordinary)).status, 'ok', 'a result in a folder outside any run is written');
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => m.label), ['allowed']);
});

test('T-023 P4: tools/station-marker.mjs check-result checks a --result without any edit, its exit code naming the reason', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-station-marker-check-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  await mkdir(join(parent, 'ordinary'));
  const check = (result) => tool(['check-result', '--run-folder', run.runDir, '--station-root', args.stationRoot, '--result', result]);
  const before = await treeDigest(parent);
  for (const [result, code, where] of [
    [join(parent, 'ordinary', 'result.txt'), 0, 'an ordinary folder'],
    [join(run.runDir, 'result.txt'), RESULT_EXIT['run-folder'], 'the run folder'],
    [join(args.stationRoot, 'result.txt'), RESULT_EXIT['station-root'], 'the station root'],
    [join(parent, 'missing', 'result.txt'), RESULT_EXIT['no-folder'], 'a missing folder'],
  ]) {
    const child = check(result);
    assert.equal(child.status, code, `${where}: ${child.stderr}`);
    assert.deepEqual(await treeDigest(parent), before, `${where}: nothing is written, the checked file included`);
  }

  await t.test('a folder where no file can be written', async (st) => {
    if (process.platform === 'win32') {
      st.skip('a folder that the owner cannot write needs an ACL on Windows; CI on Linux runs it');
      return;
    }
    const locked = join(parent, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o555);
    st.after(() => chmod(locked, 0o755));
    const child = check(join(locked, 'result.txt'));
    if (process.getuid?.() === 0) {
      st.skip('root writes any folder');
      return;
    }
    assert.equal(child.status, RESULT_EXIT['not-writable'], child.stderr);
    assert.match(child.stderr, /^Give --result in a folder where a file can be written; nothing was saved\.$/m);
    assert.deepEqual(await readdir(locked), []);
  });
});

test('T-023 P4: a station marker step keeps the sidecar lock until its run.tdms is published, so a later step\'s set wins', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-station-marker-lock-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const common = ['--run-folder', run.runDir, '--station-root', args.stationRoot, '--result', join(parent, 'unused.txt')];
  const signal = () => {
    let done;
    const promise = new Promise((resolve) => { done = resolve; });
    return { promise, done };
  };
  // A stops right before it publishes run.tdms: its sidecar is saved and its run.tdms staged.
  const staged = signal();
  const publish = signal();
  const convertFs = {
    open,
    rename: async (from, to) => {
      if (basename(to) === RUN_FILE) {
        staged.done();
        await publish.promise;
      }
      return rename(from, to);
    },
  };
  const first = stationMarkerStep(['add', '--instant-ns=100000000', `--label-hex=${hex('first')}`, ...common], { convertFs });
  await staged.promise;
  // B starts while A is converting; A is let go once B finds the lock held, or once B ends without waiting.
  const waits = signal();
  const markerFs = {
    open: async (path, flags) => {
      try {
        return await open(path, flags);
      } catch (error) {
        if (error.code === 'EEXIST' && path.endsWith('.lock')) waits.done();
        throw error;
      }
    },
  };
  const second = stationMarkerStep(['add', '--instant-ns=200000000', `--label-hex=${hex('second')}`, ...common], { markerFs });
  await Promise.race([waits.promise, second]);
  publish.done();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map(([status, , message]) => [status, message]), [['ok', ''], ['ok', '']]);
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => m.label), ['first', 'second']);
  assert.deepEqual((await tdmsMarkers(stationRunDir)).filter((m) => m.kind === 'station-marker').map((m) => m.label), ['first', 'second'],
    'the run.tdms published last holds the newer marker set');
});

/** A run with its station run folder, and `add(label, options)`: one station marker step whose lock wait is 300 ms. */
async function busyFixture(t) {
  const work = workDir('station-marker-busy');
  t.after(() => work.remove());
  const { run, args } = await agentFixture(work.dir);
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const lockPath = join(stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  const common = ['--run-folder', run.runDir, '--station-root', args.stationRoot, '--result', join(work.dir, 'unused.txt')];
  const add = (label, options) => stationMarkerStep(['add', '--instant-ns=100000000', `--label-hex=${hex(label)}`, ...common], { lockTimeoutMs: 300, ...options });
  return { stationRunDir, lockPath, add };
}

const HELD = 'Another station step holds the station markers lock. Retry in a moment; nothing was saved.';

test('T-023 P4: a station marker step whose lock create gives EPERM with no lock to read keeps convert\'s busy message, naming the folder and the permission check, and claims no holder (#116)', async (t) => {
  const { stationRunDir, lockPath, add } = await busyFixture(t);
  // A folder that denies writes: every create of the lock gives EPERM, and there is no lock to read.
  const markerFs = { open: async (path, flags) => {
    if (String(path) === lockPath) throw Object.assign(new Error(`EPERM: operation not permitted, open '${path}'`), { code: 'EPERM', syscall: 'open', path });
    return open(path, flags);
  } };
  const [status, id, message] = await add('denied', { markerFs });
  assert.deepEqual([status, id], ['refused', ''], message);
  assert.ok(!/Another station step holds/.test(message), `no holder is claimed: ${message}`);
  assert.ok(message.includes(lockPath) && message.includes(stationRunDir) && /may deny writes/.test(message) && /check that DRS may write there/.test(message), message);
  assert.ok(/Nothing was saved\.$/.test(message), message);
  assert.deepEqual(await readdir(stationRunDir), [RUN_FILE], 'no lock or sidecar is made');
});

test('T-023 P4: a station marker step whose lock path cannot be inspected until the deadline keeps convert\'s busy message and claims no holder (#116)', async (t) => {
  const { stationRunDir, lockPath, add } = await busyFixture(t);
  const { outcome: [status, id, message] } = await withDeletePending({
    spy: (call, path) => {
      if (call === 'lstat' && path === lockPath) throw Object.assign(new Error(`EPERM: ${path}`), { code: 'EPERM', path });
    },
  }, () => add('uninspected'));
  assert.deepEqual([status, id], ['refused', ''], message);
  assert.ok(!/Another station step holds/.test(message), `no holder is claimed: ${message}`);
  assert.ok(/could not inspect the lock/.test(message) && message.includes(lockPath), message);
  assert.deepEqual(await readdir(stationRunDir), [RUN_FILE], 'no lock or sidecar is made');
});

test('T-023 P4: a station marker step that finds a lock held by another step keeps the held wording, and leaves that lock (#116 control)', async (t) => {
  const { stationRunDir, lockPath, add } = await busyFixture(t);
  await writeFile(lockPath, '{"pid":1}\n');
  const [status, id, message] = await add('held');
  assert.deepEqual([status, id, message], ['refused', '', HELD]);
  assert.equal(await readFile(lockPath, 'utf8'), '{"pid":1}\n', 'the other step\'s lock is left');
  assert.equal(await readStationMarkers(stationRunDir), null, 'nothing was saved');
});

test('T-023 P4: tools/station-marker.mjs converts a run again with the operator\'s UTC offset its conversion used', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-station-marker-offset-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // NI I/O Trace times of day at -05:00 and no DETT pair: only the operator's offset dates the calls (ADR-0005).
  const run = await writeSyntheticRun(parent, { dett: false, iotrace: { format: 'xml', offsetMinutes: -300 } });
  const stationRoot = join(parent, 'station');
  const { tdmsPath } = await convertRun({ runDir: run.runDir, stationRoot, utcOffset: -300 });
  const stationRunDir = dirname(tdmsPath);
  const converted = await readFile(tdmsPath);
  const before = await treeDigest(run.runDir);
  const common = ['--run-folder', run.runDir, '--station-root', stationRoot, '--result', join(parent, 'unused.txt')];
  const add = (label, ...extra) => stationMarkerStep(['add', '--instant-ns=100000000', `--label-hex=${hex(label)}`, ...extra, ...common]);

  for (const given of ['-5', '05:00', '+05:60', '+14:01', '']) {
    const [status, id, message] = await add('malformed', `--utc-offset=${given}`);
    assert.deepEqual([status, id], ['refused', ''], given);
    assert.match(message, /^The station marker was refused: --utc-offset ".*" must be \+hh:mm or -hh:mm, from -12:00 to \+14:00\. Nothing was saved\.$/, given);
  }
  assert.equal(await readStationMarkers(stationRunDir), null, 'a malformed --utc-offset is refused before any edit');
  assert.deepEqual(await readFile(tdmsPath), converted);

  // Without it the conversion is refused as before: the edit stays in the sidecar for the run's next conversion, and
  // run.tdms stays as it was.
  const [status, id, message] = await add('without');
  assert.equal(status, 'not-converted');
  assert.match(id, /^s-[0-9a-f-]{36}$/);
  assert.match(message, new RegExp('^The station marker change was saved in the station\'s markers, but run\\.tdms was not updated: ' +
    '.*has no UTC offset.*\\. The change is kept for the run\'s next conversion\\. Close DIAdem without saving'));
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => m.label), ['without']);
  assert.deepEqual(await readFile(tdmsPath), converted, 'run.tdms is not updated');

  // With it, as the review passes it, the run is converted again with the same offset, and run.tdms holds both markers.
  const [withStatus, , withMessage] = await add('with', '--utc-offset=-05:00');
  assert.deepEqual([withStatus, withMessage], ['ok', '']);
  const { properties, groups } = readTdms(await readFile(tdmsPath));
  assert.deepEqual([properties.utc_offset_minutes, properties.utc_offset_source], [-300, 'operator']);
  assert.deepEqual(groups.get('VisaCalls').channels.get('Time').values.map((time) => tdmsTimeToUnixNs(time) / 1000n),
    run.visaCalls.map((call) => call.epochUs), 'the I/O Trace calls are dated with the same offset');
  assert.deepEqual((await tdmsMarkers(stationRunDir)).filter((m) => m.kind === 'station-marker').map((m) => m.label), ['without', 'with']);
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');
});

// The exact double, so VBScript holds the value the converter wrote: (high * 2^26 + low) * 2^exponent.
function token(value) {
  if (value === null) return 'N';
  if (typeof value === 'string') return `S${hex(value)}`;
  if (typeof value === 'bigint') return token(Number(value));
  if (Number.isNaN(value)) return 'M';
  assert.ok(Number.isFinite(value), `no token for ${value}`);
  if (value === 0) return 'D+0_0_0';
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const high = view.getUint32(0);
  const biased = (high >>> 20) & 0x7ff;
  let mantissa = (BigInt(high & 0xfffff) << 32n) + BigInt(view.getUint32(4));
  let exponent = -1074;
  if (biased) {
    mantissa += 1n << 52n;
    exponent = biased - 1075;
  }
  while (!(mantissa & 1n)) {
    mantissa >>= 1n;
    exponent += 1;
  }
  return `D${high >>> 31 ? '-' : '+'}${mantissa >> 26n}_${mantissa & 0x3ffffffn}_${exponent}`;
}

function runScript(lines, env) {
  const child = spawnSync('cscript.exe', ['//nologo', SCRIPT], {
    input: `${lines.map((line) => line.join('\t')).join('\r\n')}\r\n`, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  const output = child.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'));
  assert.deepEqual(output[0], ['U', 'ok'], 'VBScript unit checks');
  return output.slice(1);
}

const MENU = ['frame:first', 'frame:previous', 'frame:next', 'frame:last', 'marker:previous', 'marker:next',
  'gap:previous', 'gap:next', 'dett:previous', 'dett:next', 'visa:previous', 'visa:next', 'marker-add', 'report-cursor', 'report-clip'];

test('T-023 P2, P4, P5, E1, E2, E3: the review steps, caption, timing sheet and context menu agree with the agent stub', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-steps-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // DIAdem cannot read a label with a character outside the Basic Multilingual Plane, so its remove entry says so. Such a
  // label is refused when added through the review, but a sidecar can already hold one.
  const stationLabel = `Estaci\u00f3n \u2713 ${EMOJI}`;
  const readableLabel = `Estaci\u00f3n \u2713`;
  const removeText = {
    'drs-review/marker-remove:s-fixture-station': 'Remove station marker (label not readable in DIAdem)',
    'drs-review/marker-remove:s-fixture-readable': `Remove station marker '${readableLabel}'`,
    'drs-review/marker-remove:s-fixture-tied': 'Remove station marker \'tied\'',
  };
  // Markers rows 2, 3 and 4 are at 0.2 s: the capture's middle marker and two station markers.
  const { run, args } = await agentFixture(parent, {
    stationMarkers: [
      { instantMs: 250, label: stationLabel, id: 's-fixture-station' },
      { instantMs: 200, label: readableLabel, id: 's-fixture-readable' },
      { instantMs: 200, label: 'tied', id: 's-fixture-tied' },
    ],
  });
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const tdms = join(stationRunDir, RUN_FILE);
  const file = readTdms(await readFile(tdms));
  const column = (group, name) => file.groups.get(group).channels.get(name).values;
  for (const image of column('Frames', 'Image')) if (image) await writeFile(join(run.runDir, image), placeholderPng(4, 4));
  const before = await treeDigest(run.runDir);
  const temp = join(parent, 'temp');
  await mkdir(temp);
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const env = { ...process.env, TEMP: temp, TMP: temp, [pathKey]: `${dirname(process.execPath)}${delimiter}${process.env[pathKey]}` };

  const lines = [];
  for (const [name, value] of Object.entries(file.properties)) {
    if (typeof value === 'string' || typeof value === 'number') lines.push(['P', hex(name), token(value)]);
  }
  for (const group of ['Frames', 'DettEvents', 'VisaCalls', 'Markers', 'Resources', 'Gpu']) {
    const { properties, channels } = file.groups.get(group);
    for (const [name, value] of Object.entries(properties)) if (typeof value === 'number') lines.push(['G', group, name, token(value)]);
    for (const [name, channel] of channels) if (channel.type !== 'timestamp') lines.push(['C', group, name, ...channel.values.map(token)]);
  }
  lines.push(['TIMING'], ['REVIEW', hex(tdms), hex(TOOLS)]);

  // Each operation's expected cursor, selected row and trace come from the agent stub on the same run.
  const driver = new StubDriver();
  await driver.open({}, { ...args, stationRunDir, matches: (value, selector) => value === selector });
  const ops = [];
  const at = () => ({ instantS: driver.instantS, state: driver.stateAt(driver.instantS) });
  const set = async (x) => {
    await driver.cursorSet({ instantS: x });
    ops.push({ line: ['X', 'set', token(x)], value: '', ...at() });
  };
  const step = async (line, args, { menu = false, log = '' } = {}) => {
    let row = 0;
    try {
      row = (await driver.cursorStep(args)).selection.row;
    } catch (error) {
      if (error?.code !== 'step-boundary') throw error;
    }
    ops.push({ line: ['X', ...line], value: menu ? '' : String(row), log, ...at(),
      note: row ? [`Stepped to the ${args.direction} `, `, row ${row}.`] : [`No ${args.direction} `, '; the cursor stays.'] });
    return row;
  };
  const any = (value) => value === undefined ? '*' : token(value);
  const dett = (direction, eventType, vi) => step(['dett', direction, any(eventType), any(vi)], { by: 'dett', direction, eventType, vi });
  const visa = (direction, minimumDurationS) => step(['visa', direction, token(minimumDurationS)], { by: 'visa', direction, minimumDurationS });
  const select = (tag, answers = []) => ['select', hex(`drs-review/${tag}`), answers.join(',')];
  const message = (text) => `message:${hex(text)}`;
  const defaults = (text) => `defaults:${hex(text)}`;
  // The type and VI of the first DETT event at the shown frame, or none.
  const dettDefaults = () => {
    const first = at().state.E1.dett[0];
    return defaults(first ? `${first.eventType}|${first.vi}` : '|');
  };

  await set(0);
  for (const direction of ['previous', 'next', 'next', 'next', 'next', 'previous', 'first', 'last']) {
    await step(['frame', direction], { by: 'frame', direction });
  }
  await set(-0.1);
  await step(['frame', 'previous'], { by: 'frame', direction: 'previous' });
  await step(['frame', 'next'], { by: 'frame', direction: 'next' });
  await set(-0.1);
  for (const direction of ['next', 'next', 'next', 'next', 'next', 'previous', 'previous']) {
    await step(['marker', direction], { by: 'marker', direction });
  }
  await set(-0.1);
  for (const direction of ['next', 'next', 'next', 'next', 'previous']) await step(['gap', direction], { by: 'gap', direction });
  await set(-0.1);
  for (const direction of ['next', 'next', 'next', 'previous', 'previous']) await dett(direction, 26);
  await set(0.15);
  for (const direction of ['next', 'next', 'previous']) await dett(direction, undefined, 'Invented VI 1.vi');
  await set(-1);
  for (const direction of ['next', 'next']) await dett(direction, 27, 'Invented VI 1.vi');
  await set(1);
  for (const direction of ['previous', 'previous', 'previous']) await dett(direction);
  await set(-0.1);
  for (const direction of ['next', 'next', 'next', 'previous']) await visa(direction, 0.0015);
  await set(-0.1);
  await dett('next', 26);
  await set(0.21);
  assert.equal(await dett('previous', 26), 5, 'a moved cursor starts the step from the cursor again');
  // A step goes on from where it left the cursor only while the cursor stays there; the review's own move, which runs
  // DrsCursorChanged, keeps it.
  assert.deepEqual(column('Markers', 'Time_s').slice(0, 5), [0.1, 0.2, 0.2, 0.2, 0.25]);
  const marker = (direction) => step(['marker', direction], { by: 'marker', direction });
  await set(0.15);
  assert.deepEqual([await marker('next'), await marker('next'), await marker('next')], [2, 3, 4], 'tied rows in row order');
  await set(0.15);
  assert.deepEqual([await marker('next'), await marker('next')], [2, 3]);
  // A note goes once the cursor leaves its instant, and does not come back with the cursor.
  for (const x of [0.5, 0.2]) {
    await set(x);
    ops.at(-1).absent = ['Stepped to the'];
  }
  assert.equal(await marker('next'), 5, 'moved away and back: the first marker after 0.2 s, not row 4');
  await marker('previous');
  await set(0.5);
  await set(0.25);
  assert.equal(await marker('previous'), 4, 'moved away and back: the last marker before 0.25 s');
  for (const x of [0.16, 0.24, 0.45, 0.62, 0.6, 0.7, 2]) await set(x);

  // The context menu: free IDs from 22000 down, and Remove for a station marker at the cursor.
  await set(0.25);
  ops.push({ line: ['X', 'menu'], menu: [...MENU, `marker-remove:s-fixture-station`], ...at() });
  await set(0.2);
  ops.push({ line: ['X', 'menu'], menu: [...MENU, 'marker-remove:s-fixture-readable', 'marker-remove:s-fixture-tied'], ...at() });
  await set(0.21);
  ops.push({ line: ['X', 'menu'], menu: MENU, ...at() });
  await set(-0.1);
  await step(select('frame:next'), { by: 'frame', direction: 'next' }, { menu: true });
  await set(0.15);
  const first = at().state.E1.dett[0];
  const typeAndVi = `${first.eventType}|${first.vi}`;
  for (const direction of ['next', 'previous']) {
    await step(select(`dett:${direction}`, [hex(typeAndVi)]), { by: 'dett', direction, eventType: first.eventType, vi: first.vi },
      { menu: true, log: dettDefaults() });
  }
  await step(select('dett:next', [hex('|')]), { by: 'dett', direction: 'next' }, { menu: true, log: dettDefaults() });
  await set(-0.1);
  await step(select('visa:next', [hex('1,5')]), { by: 'visa', direction: 'next', minimumDurationS: 1.5 / 1000 },
    { menu: true, log: defaults('100') });
  for (const [line, log] of [
    [select('visa:next', ['N']), defaults('100')],
    [select('visa:next', [hex('abc')]), `${defaults('100')};${message('Give a number such as 12 or 12.5.')}`],
    [select('visa:next', ['E']), `${defaults('100')};${message('Give the VISA duration in ms, such as 12.5.')}`],
    [select('dett:next', [hex('2.5|')]), `${dettDefaults()};${message('Give a number such as 12 or 12.5.')}`],
    [select('frame:sideways'), message('Step to the first, previous, next or last written frame.')],
    [['select', hex('other/frame:next')], ''],
  ]) ops.push({ line: ['X', ...line], value: '', log, ...at() });
  // The README gives the unit the VISA prompt asks for, as above: milliseconds.
  const readme = await readFile(join(TOOLS, '..', 'README.md'), 'utf8');
  assert.match(readme, /\*\*Next VISA call slower than\.\.\.\*\* \(E2\)\.\s+DIAdem asks for the type number and the VI \([^)]*\), or for the duration in milliseconds, such as 12\.5\./);

  // P4 through tools/station-marker.mjs: Node.js checks where its result goes, the review closes, Node.js saves and
  // converts, the review opens again.
  await set(0.25);
  const kept = at();
  const p4 = (line, expected) => ops.push({ line: ['X', ...line], instantS: kept.instantS, value: '', log: '', ...expected });
  const reopened = 'check;close;node;open';
  const addedLabel = `a\u00f1adido \u2713`;
  p4(select('marker-add', [hex(addedLabel)]), { log: `defaults:;${reopened}`, note: ['Station marker added at the cursor.'] });
  p4(['add', hex('\u2713'.repeat(80))], { value: /^s-[0-9a-f-]{36}$/, log: reopened, note: ['Station marker added at the cursor.'] });
  p4(['add', hex(`x${'\u2713'.repeat(80)}`)], { error: /^A station marker label has at most 80 characters; nothing was saved\.$/ });
  p4(['add', hex(`a${EMOJI}`)], { error: exactly(REVIEW_UNREADABLE) });
  // The review closes only while the Data Portal holds just what it opened: a change that keeps every count is refused too,
  // before the review closes (no close), so nothing is deleted.
  const portalChanged = /^The Data Portal changed since the review opened.*Nothing was saved\.$/;
  for (const [what, change, restore] of [['group', 'add', 'remove'], ['channel', 'replace', 'restore'], ['property', 'edit', 'unedit'],
    ['property', 'swap', 'unswap']]) {
    p4([what, change], {});
    p4(['add', hex('late')], { error: portalChanged });
    p4([what, restore], {});
  }
  p4(['property', 'unreadable'], {});
  p4(['add', hex('late')], { error: /^DRS cannot read every name and root property value in the Data Portal.*Nothing was saved\.$/ });
  p4(['property', 'readable'], {});
  // The review closes removing only its own user commands, by name: one it cannot tell from another script's is refused.
  p4(['callback', 'twice'], {});
  p4(['add', hex('late')], { error: /^View\.Events\.OnCursorChanged lists DrsCursorChanged more than once, .*Nothing was saved\.$/ });
  p4(['callback', 'clear'], {});
  p4(select('marker-remove:s-fixture-station'), { log: reopened, note: ['Station marker removed.'] });
  p4(['remove', hex('s-fixture-station')], {
    error: /^That station marker is no longer in the station's markers; nothing was removed\.$/, log: reopened });
  p4(['remove-added'], { value: 'added', log: reopened, note: ['Station marker removed.'] });
  // Node.js that cannot start or cannot check the result file is found before the review closes, so it stays open.
  p4(['nodefail', 'on'], {});
  p4(['add', hex('unsaved')], { error: exactly('Node.js could not be started from DIAdem: Permission denied (test). '
    + 'Check that Node.js 24 or later is on PATH. Nothing was saved.'), log: 'check' });
  p4(['nodefail', 'step'], {});
  p4(['add', hex('unsaved')], { error: exactly('Node.js could not be started from DIAdem: Permission denied (test). '
    + 'Check that Node.js 24 or later is on PATH. Nothing was saved; the run was opened again as it was.'), log: reopened });
  p4(['nodefail', 'off'], {});
  p4(['checkcode', '1'], {});
  p4(['add', hex('unsaved')], { error: exactly('tools\\station-marker.mjs could not check where to write its result (exit code 1). '
    + 'Check that Node.js 24 or later is on PATH. Nothing was saved.'), log: 'check' });
  p4(['checkcode', 'off'], {});
  // A result file refused by the step itself, its folder gone after the check, is named with the reason its exit code
  // gives, not as a Node.js problem.
  p4(['hidefolder', 'on'], {});
  p4(['add', hex('unsaved')], {
    error: /^The station marker step refused its result file .*\\drs-station-marker-[^\\]+, which is in a folder that does not exist; nothing was saved, and the run was opened again as it was\.$/,
    log: reopened });
  p4(['hidefolder', 'off'], {});
  // A step that wrote no result after it ran may have saved the change, so the review says to check: Node.js's own
  // failures, such as 5 for a fatal V8 error, are never taken for a refused result file (#78).
  for (const [code, error] of [
    [RESULT_EXIT.changed, /^The station marker step ran, but its result file .*\\drs-station-marker-[^\\]+ changed meanwhile, so it wrote none\. /],
    [1, /^The station marker step gave no result \(exit code 1\)\. /],
    [5, /^The station marker step gave no result \(exit code 5\)\. /],
    [9, /^The station marker step gave no result \(exit code 9\)\. /],
  ]) {
    p4(['stepcode', String(code)], {});
    p4(['add', hex('unsaved')], {
      error: new RegExp(`${error.source}The change may have been saved: check the station markers at the cursor before you try again\\.$`),
      log: reopened });
  }
  p4(['stepcode', 'off'], {});
  p4(['closefail'], {});
  p4(['add', hex('unsaved')], {
    error: /^The review could not be closed to save the station marker; nothing was saved\..*Callback removal refused \(test\)\.$/,
    log: 'check;close' });
  p4(['add', hex('unsaved')], { error: /^This review was not opened by DRS\./ });

  // The review refuses a label DIAdem 2026 cannot read before it closes: Node.js never runs and the sidecar is byte-identical.
  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  const sidecar = await readFile(sidecarPath);
  const refused = runScript([...lines, ['X', 'add', hex(`a${EMOJI}`)], ['X', 'add', hex('\uD83D')]], env).slice(1);
  assert.deepEqual(refused.map(([kind, sequence, status, value, , , log]) => [kind, sequence, status, unhex(value), unhex(log)]),
    ['1', '2'].map((sequence) => ['R', sequence, 'error', REVIEW_UNREADABLE, '']));
  assert.deepEqual(await readFile(sidecarPath), sidecar, 'a refused label leaves the sidecar byte-identical');

  // A station marker whose Kind or Id DIAdem cannot read gives no Remove entry, and the context menu still builds.
  const stationRow = column('Markers', 'Id').indexOf('s-fixture-station');
  const tags = (value) => unhex(value).split(',').filter(Boolean).map((entry) => entry.split('=')[1]);
  for (const name of ['Kind', 'Id']) {
    const edited = lines.map((line) => (line[0] === 'C' && line[1] === 'Markers' && line[2] === name
      ? line.map((field, i) => (i === 3 + stationRow ? token(`${column('Markers', name)[stationRow]}${EMOJI}`) : field)) : line));
    const menus = runScript([...edited, ['X', 'set', token(0.25)], ['X', 'menu'], ['X', 'set', token(0.2)], ['X', 'menu']], env).slice(1);
    assert.deepEqual(menus.map(([, , status]) => status), ['ok', 'ok', 'ok', 'ok'], name);
    assert.deepEqual(tags(menus[1][3]), MENU.map((tag) => `drs-review/${tag}`), `${name}: no Remove entry at 250 ms`);
    assert.deepEqual(tags(menus[3][3]), [...MENU, 'marker-remove:s-fixture-readable', 'marker-remove:s-fixture-tied']
      .map((tag) => `drs-review/${tag}`), `${name}: at 200 ms`);
  }

  // A run converted with the operator's UTC offset is converted again with it: the review passes the offset its run.tdms
  // records. The step is kept from running (nodefail step), so nothing is written.
  const withOffset = (source, minutes) => lines.map((line) => (line[0] !== 'P' ? line
    : line[1] === hex('utc_offset_source') ? ['P', line[1], token(source)]
      : line[1] === hex('utc_offset_minutes') ? ['P', line[1], token(minutes)] : line));
  for (const [source, minutes, log, error] of [
    ['operator', -300, 'check;close;node --utc-offset=-05:00;open', /^Node\.js could not be started/],
    ['operator', 330, 'check;close;node --utc-offset=+05:30;open', /^Node\.js could not be started/],
    ['dett-pair', 120, 'check;close;node;open', /^Node\.js could not be started/],
    ['operator', 2.5, '', /^This run's recorded UTC offset is not a whole number of minutes from -12:00 to \+14:00, .*Nothing was saved\.$/],
  ]) {
    const [, outcome] = runScript([...withOffset(source, minutes), ['X', 'nodefail', 'step'], ['X', 'add', hex('offset')]], env).slice(1);
    assert.deepEqual([outcome[2], unhex(outcome[6])], ['error', log], `${source} ${minutes}`);
    assert.match(unhex(outcome[3]), error, `${source} ${minutes}`);
  }

  // E7 (#55): diadem/agent-bridge.vbs, as tools/diadem-agent.ps1 starts it, runs the review's own user commands and reads
  // back what VIEW shows; the DIAdem driver compares that readout with run.tdms. Every step kind lands where the stub's
  // does, and a refusal carries the agent error code.
  const agentLine = (op, { direction = '', x, number, text, tdms = '=' } = {}) => ['X', 'agent', op, direction,
    x === undefined ? '*' : token(x), number === undefined ? '*' : token(number), text === undefined ? '*' : hex(text), tdms];
  const ns = (x) => (x === undefined ? 'empty' : String(Math.round(x * 1e9)));
  const readoutAt = (x) => {
    const shown = driver.stateAt(x).ShownRow;
    const frame = (name) => (shown ? String(column('Frames', name)[shown - 1]) : '0');
    return [hex(tdms), String(shown), '1', hex(shown ? column('Frames', 'Image')[shown - 1] : ''),
      ...['Frames', 'Markers', 'DettEvents', 'VisaCalls'].map((group) => String(column(group, 'Time_s').length)),
      ...['DettCount', 'VisaCount', 'MarkerCount', 'FirstDettRow', 'FirstVisaRow', 'FirstMarkerRow'].map(frame)].join('\t');
  };
  const ok = (x0, x, result = '') => ['ok', `ok\t${readoutAt(x)}\t${hex(result)}`, ns(x0), ns(x)];
  const agentRefused = (code, message, x0) => ['ok', `error\t${code}\t${hex(message)}`, ns(x0), 'empty'];
  const agentCalls = [];
  const agentExpected = [];
  let agentX = 0;
  const agentSet = (x) => {
    agentCalls.push(agentLine('set', { x }));
    agentExpected.push(ok(agentX, x));
    agentX = x;
  };
  for (const [from, args, direction, number] of [
    [0.15, { by: 'frame', direction: 'next' }, 'next'],
    [-1, { by: 'frame', direction: 'first' }, 'first'],
    [0.15, { by: 'frame', direction: 'last' }, 'last'],
    [0.25, { by: 'marker', direction: 'previous' }, 'previous'],
    [-0.1, { by: 'gap', direction: 'next' }, 'next'],
    [-0.1, { by: 'dett', direction: 'next', eventType: 26 }, 'next', 26],
    [-0.1, { by: 'visa', direction: 'next', minimumDurationS: 0.0015 }, 'next', 0.0015],
  ]) {
    agentSet(from);
    await driver.cursorSet({ instantS: from });
    const { row } = (await driver.cursorStep(args)).selection;
    agentCalls.push(agentLine(`step-${args.by}`, { direction, number }));
    agentExpected.push(ok(from, driver.instantS, String(row)));
    agentX = driver.instantS;
  }
  agentCalls.push(agentLine('readout'));
  agentExpected.push(ok(agentX, agentX));
  agentCalls.push(agentLine('set', { x: 0.15, tdms: hex(join(parent, 'other', RUN_FILE)) }));
  agentExpected.push(agentRefused('not-review-layout', 'DIAdem shows the review of another run.', agentX));
  agentCalls.push(['X', 'sheettag', 'other'], agentLine('readout'), ['X', 'sheettag', 'review']);
  agentExpected.push(['ok', ''], ['ok', `error\tnot-review-layout\t${hex('Activate the DRS Review sheet.')}`, 'empty', 'empty'],
    ['ok', '']);
  agentCalls.push(agentLine('launch'));
  agentExpected.push(agentRefused('diadem-failed', 'Unknown agent operation.', agentX));
  agentCalls.push(agentLine('marker-remove', { text: 's-unknown' }));
  agentExpected.push(agentRefused('diadem-failed', 'That station marker is no longer in the station\'s markers; nothing was removed.', agentX));
  // B1's refusals cross a registered user command, where DIAdem puts its own words first: the bridge finds the
  // [DRS-REPORT:<code>] marker anywhere (even after a ']' in DIAdem's words) and keeps only B1's code and message.
  const dimPrefix = 'Incorrect instruction or user command. In <report.vbs> (line: 4, column: 25): ';
  for (const [op, raised, code, message] of [
    ['report-clip', `${dimPrefix}[DRS-REPORT:clip-same-marker] Give two different markers; nothing was saved.`,
      'clip-same-marker', 'Give two different markers; nothing was saved.'],
    ['report-clip', '[DRS-REPORT:clip-order] The first marker is after the second.', 'clip-order',
      'The first marker is after the second.'],
    ['report-cursor', 'Error [42] in <x> (line: 4): [DRS-REPORT:report-busy] Close the DRS Report sheet.', 'report-busy',
      'Close the DRS Report sheet.'],
    ['report-clip', `${dimPrefix}[DRS-REPORT:] No code.`, 'diadem-failed', `${dimPrefix}[DRS-REPORT:] No code.`],
    ['report-clip', `${dimPrefix}[DRS-REPORT:report-failed no end`, 'diadem-failed', `${dimPrefix}[DRS-REPORT:report-failed no end`],
  ]) {
    agentCalls.push(['X', 'reportraise', hex(raised)], agentLine(op, { x: 1, number: 1 }));
    agentExpected.push(['ok', ''], agentRefused(code, message, agentX));
  }
  agentCalls.push(['X', 'bridge', 'unloaded'], agentLine('readout'));
  agentExpected.push(['ok', ''], ['ok', 'none', 'empty', 'empty']);
  const agentOutput = runScript([...lines, ...agentCalls], env).slice(1);
  assert.equal(agentOutput.length, agentExpected.length);
  agentOutput.forEach(([, , status, value], i) => {
    const parts = unhex(value).split('\t');
    const actual = parts.length > 1 ? [status, parts.slice(0, -2).join('\t'), ...parts.slice(-2)] : [status, ...parts];
    assert.deepEqual(actual, agentExpected[i], `agent call ${i}: ${agentCalls[i].join(' ')}`);
  });

  const output = runScript([...lines, ...ops.map((op) => op.line)], env);

  // E3: the interval histogram, independently binned from the run's Frames.
  const median = file.groups.get('Frames').properties.interval_median_s;
  const counts = Array(40).fill(0);
  let n = 0;
  let overflow = 0;
  let unwritten = 0;
  let slow = 0;
  for (const [i, written] of column('Frames', 'Written').entries()) {
    if (written !== 1) {
      unwritten += 1;
      continue;
    }
    if (column('Frames', 'Gap')[i] === 1) slow += 1;
    const interval = column('Frames', 'Interval_s')[i];
    if (!Number.isFinite(interval)) continue;
    n += 1;
    // Classes closed on the right: the first k from 1 to 40 with the interval at most k tenths of the median.
    const k = Array.from({ length: 40 }, (_, i) => i + 1).find((c) => interval >= 0 && interval <= (c / 10) * median);
    if (k) counts[k - 1] += 1;
    else overflow += 1;
  }
  assert.deepEqual([n, counts.filter(Boolean).length, unwritten, slow], [3, 3, 2, 1], 'the fixture fills three classes');
  const [timing, ...results] = output;
  assert.deepEqual(timing.slice(0, 3), ['T', 'drs-review/timing@1', `${counts.join(',')},${Math.round(2 * median * 1e9)}`]);
  const summary = unhex(timing[3]);
  assert.ok(summary.startsWith(`Written-frame intervals: ${n}; median ${median * 1000} ms; a gap is above ${2 * median * 1000} ms`), summary);
  assert.ok(summary.includes(`; ${overflow} intervals above it.`), summary);
  assert.ok(summary.includes(`Gaps: ${unwritten} unwritten packets, ${slow} slow written frames.`), summary);

  // E3 at the gap threshold: written intervals of 1, 1, 1, 2 and 2.5 s, median 1 s. Exactly twice the median is not a
  // gap and is in class 20, the top of which is the threshold; 2.5 s is a gap in class 25.
  const edgeParent = join(parent, 'edge');
  const edgeRun = await writeSyntheticRun(edgeParent, { frames: false, gpu: false, resources: { atMs: [0], disks: [], counters: [] } });
  await writeFile(join(edgeRun.runDir, 'frames.jsonl'), [0, 1000, 2000, 3000, 5000, 7500].map((ms, i) => JSON.stringify({
    frameIndex: i, epochMs: edgeRun.startMs + ms, written: true, file: `invented-${i}.png` })).join('\n') + '\n');
  const edgeConverted = await convertRun({ runDir: edgeRun.runDir, stationRoot: join(edgeParent, 'station') });
  const edgeFrames = readTdms(await readFile(edgeConverted.tdmsPath)).groups.get('Frames');
  assert.equal(edgeFrames.properties.interval_median_s, 1);
  assert.deepEqual(edgeFrames.channels.get('Interval_s').values.slice(1), [1, 1, 1, 2, 2.5]);
  assert.deepEqual(edgeFrames.channels.get('Gap').values, [0, 0, 0, 0, 0, 1], 'a gap is more than twice the median');
  const edgeLines = [
    ...Object.entries(edgeFrames.properties).flatMap(([name, value]) => (typeof value === 'number' ? [['G', 'Frames', name, token(value)]] : [])),
    ...[...edgeFrames.channels].flatMap(([name, channel]) => (channel.type === 'timestamp' ? [] : [['C', 'Frames', name, ...channel.values.map(token)]])),
    ['TIMING'],
  ];
  const [edgeTiming] = runScript(edgeLines, env);
  const edgeCounts = Array(40).fill(0);
  [edgeCounts[9], edgeCounts[19], edgeCounts[24]] = [3, 1, 1];
  assert.deepEqual(edgeTiming.slice(0, 3), ['T', 'drs-review/timing@1', `${edgeCounts.join(',')},${2e9}`]);
  const edgeSummary = unhex(edgeTiming[3]);
  assert.ok(edgeSummary.includes('; 0 intervals above it.') && edgeSummary.includes('Gaps: 0 unwritten packets, 1 slow written frames.'), edgeSummary);

  const times = column('Frames', 'Time_s');
  const writtenRows = column('Frames', 'Written').flatMap((w, i) => w === 1 && column('Frames', 'ShownRow')[i] === i + 1 ? [i + 1] : []);
  let nearestLines = 0;
  const missingKinds = new Set();
  function checkCaption(caption, { instantS: x, state }, where) {
    const shown = state.ShownRow;
    if (!shown) {
      assert.ok(caption.includes('No written frame at or before this cursor.'), where);
      assert.ok(caption.includes('\r\nTrace: none before the first written frame.'), where);
      assert.ok(!caption.includes('Interval:'), where);
    } else {
      assert.ok(caption.startsWith(`Frame ${state.frame.frameIndex} at `), where);
      const interval = /\r\nInterval: (none|-?[\d.]+ ms)/.exec(caption)?.[1];
      if (state.frame.intervalS === null) assert.equal(interval, 'none', where);
      else assert.ok(Math.abs(Number.parseFloat(interval) - state.frame.intervalS * 1000) < 0.0006, where);
      assert.equal(caption.includes(' (gap: above twice the median written interval)'), column('Frames', 'Gap')[shown - 1] === 1, where);
      const { E1 } = state;
      assert.ok(caption.includes(E1.untilS === null ? '\r\nTrace from this frame to the end of the run: '
        : `\r\nTrace from this frame to the next written frame at ${E1.untilS} s: `), where);
      assert.ok(caption.includes(`${E1.dettCount} DETT events, ${E1.visaCount} I/O Trace calls, ${E1.markerCount} markers`), where);
      assert.equal(caption.includes('\r\nFirst VI: '), E1.dett.length > 0, where);
      if (E1.dett.length) assert.ok(caption.includes(`\r\nFirst VI: ${E1.dett[0].vi} (${E1.dett[0].event})`), where);
      assert.equal(caption.includes('\r\nFirst call: '), E1.visa.length > 0, where);
      if (E1.visa.length) assert.ok(caption.includes(`\r\nFirst call: ${E1.visa[0].call}`), where);
    }
    // P1 (#91): each curve the stub reports not sampled, named once in E5's words, in the stub's order.
    const missing = state.curves.filter((c) => c.availability === 'not-sampled').map((c) => `${c.group}/${c.channel} (${
      c.sampleInstantS === null ? 'before the first sample'
        : x > column(c.group, 'Time_s').at(-1) ? `after the last sample at ${c.sampleInstantS} s`
          : `no value at ${c.sampleInstantS} s`})`);
    for (const line of missing) missingKinds.add(line.replace(/^.* \((before|after|no) .*$/, '$1'));
    assert.equal(/\r\nNot sampled at this cursor: ([^\r]*)/.exec(caption)?.[1] ?? null, missing.length ? missing.join('; ') : null, where);
    // P5: the written frame nearest the cursor, when neither the shown frame nor the nearest packet is it.
    const before = writtenRows.filter((row) => times[row - 1] <= x).at(-1) ?? 0;
    const after = writtenRows.find((row) => times[row - 1] > x) ?? 0;
    const nearest = after && (!before || times[after - 1] - x < x - times[before - 1]) ? after : before;
    const packets = times.filter((time) => time <= x).length;
    const nearestPacket = packets < times.length && (!packets || times[packets] - x < x - times[packets - 1]) ? packets + 1 : packets;
    const line = /\r\nNearest written frame: (\d+), (-?[\d.]+) ms from cursor/.exec(caption);
    if (nearest && nearest !== before && nearest !== nearestPacket) {
      nearestLines += 1;
      assert.equal(line?.[1], String(column('Frames', 'FrameIndex')[nearest - 1]), where);
      assert.ok(Math.abs(Number(line[2]) - (times[nearest - 1] - x) * 1000) < 0.0006, where);
    } else {
      assert.equal(line, null, where);
    }
  }

  assert.equal(results.length, ops.length);
  let addedId;
  for (const [i, op] of ops.entries()) {
    const [kind, sequence, status, value, x, caption, log] = results[i];
    const where = `operation ${i + 1}: ${op.line[1]} ${op.line[2] ?? ''}`;
    assert.deepEqual([kind, sequence], ['R', String(i + 1)], where);
    const text = unhex(value);
    if (op.error) {
      assert.equal(status, 'error', where);
      assert.match(text, op.error, where);
    } else {
      assert.equal(status, 'ok', `${where}: ${text}`);
      if (op.menu) {
        const used = new Set([22000, 21998]);
        let id = 22000;
        const entries = text.split(',').filter(Boolean).map((entry) => entry.split('='));
        assert.deepEqual(entries.map(([entryId, tag]) => [Number(entryId), tag]), op.menu.map((tag) => {
          while (used.has(id)) id -= 1;
          return [id--, `drs-review/${tag}`];
        }), where);
        for (const [, tag, entryText] of entries) {
          assert.ok(unhex(entryText).length > 0, where);
          if (tag.startsWith('drs-review/marker-remove:')) assert.equal(unhex(entryText), removeText[tag], where);
        }
      } else if (op.value instanceof RegExp) {
        assert.match(text, op.value, where);
        addedId = text;
      } else {
        assert.equal(text, op.value === 'added' ? addedId : op.value, where);
      }
    }
    assert.equal(unhex(log), op.log ?? '', where);
    assert.ok(Math.abs(Number(x) - op.instantS * 1e9) <= 1, `${where}: cursor at ${x} ns, expected ${op.instantS} s`);
    const shown = unhex(caption);
    for (const part of op.note ?? []) assert.ok(shown.includes(part), `${where}: ${JSON.stringify(shown)}`);
    for (const part of op.absent ?? []) assert.ok(!shown.includes(part), `${where}: ${JSON.stringify(shown)}`);
    if (op.error && op.log === reopened) assert.ok(shown.endsWith(`\r\n${text}`), `${where}: the reopened review shows the reason`);
    if (op.state) checkCaption(shown, op, where);
  }
  assert.ok(nearestLines >= 2, 'the fixture exercises the nearest written frame line');
  // A curve with no value inside its samples is test/review-cursor.wsf's case; this fixture has none.
  assert.deepEqual([...missingKinds].sort(), ['after', 'before'], 'the fixture names curves before and after their samples');

  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => [m.label, m.instantMs]),
    [[readableLabel, 200], ['tied', 200], [addedLabel, 250]]);
  assert.deepEqual((await tdmsMarkers(stationRunDir)).filter((m) => m.kind === 'station-marker').map((m) => [m.label, m.instantS]),
    [[readableLabel, 0.2], ['tied', 0.2], [addedLabel, 0.25]]);
  assert.deepEqual(await readdir(temp), [], 'every result file is removed');
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');

  const esc = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const resultFile = (folder) => `${esc(folder)}\\\\drs-station-marker-[^\\\\]+`;
  const outcome = ([, , status, value, x, caption, log]) => ({ status, value: unhex(value), x: Number(x), caption: unhex(caption), log: unhex(log) });

  // A station root that holds the temporary folder: the result file goes to the first folder tools/station-marker.mjs
  // accepts, here %LOCALAPPDATA%, checked before the review closes.
  const local = join(parent, 'local');
  await mkdir(local);
  const rootListing = await readdir(args.stationRoot);
  const fallback = outcome(runScript([...lines, ['X', 'set', token(0.25)], ['X', 'add', hex('fallback')]],
    { ...env, TEMP: args.stationRoot, TMP: args.stationRoot, LOCALAPPDATA: local }).slice(1)[1]);
  assert.deepEqual([fallback.status, fallback.log, fallback.x], ['ok', 'check;check;close;node;open', 0.25e9], fallback.value);
  assert.match(fallback.value, /^s-[0-9a-f-]{36}$/);
  assert.ok(fallback.caption.includes('Station marker added at the cursor.'), fallback.caption);
  assert.deepEqual((await readdir(local)).filter((name) => name.startsWith('drs-station-marker-')), [],
    'the result file in %LOCALAPPDATA% is removed');
  assert.deepEqual(await readdir(args.stationRoot), rootListing, 'nothing is written to the station root');

  // No folder outside the run folder, any LBA run and the station root: the review refuses before it closes, naming each
  // folder tried and its reason, and stays open at the cursor. Here the station root's parent holds an LBA run file.
  const holder = join(parent, 'holder');
  const heldRoot = join(holder, 'station');
  await mkdir(join(heldRoot, basename(run.runDir)), { recursive: true });
  await writeFile(join(holder, 'capture.json'), await readFile(join(run.runDir, 'capture.json')));
  const held = lines.map((line) => (line[0] === 'REVIEW' ? ['REVIEW', hex(join(heldRoot, basename(run.runDir), RUN_FILE)), hex(TOOLS)] : line));
  const nowhere = outcome(runScript([...held, ['X', 'set', token(0.25)], ['X', 'add', hex('nowhere')]],
    { ...env, TEMP: heldRoot, TMP: heldRoot, LOCALAPPDATA: run.runDir }).slice(1)[1]);
  assert.deepEqual([nowhere.status, nowhere.log, nowhere.x], ['error', 'check;check;check', 0.25e9], nowhere.value);
  assert.match(nowhere.value, new RegExp('^DRS found no folder for the station marker step\'s result outside the run folder, any LBA run '
    + `and the station root: ${resultFile(heldRoot)} is in an LBA run folder; ${resultFile(run.runDir)} is in the LBA run folder; `
    + `${resultFile(holder)} is in an LBA run folder\\. Set TEMP to a folder outside them\\. Nothing was saved\\.$`));
  assert.deepEqual([await readdir(holder), await readdir(join(heldRoot, basename(run.runDir)))], [['capture.json', 'station'], []]);
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');

  // The result file cannot be read, or deleted, after the step: the review still opens again at the cursor. An unread
  // result may hide a saved change, as here, so the review says to check; an undeleted one is named.
  const [, , unread, , undeleted] = runScript([...lines, ['X', 'set', token(0.25)], ['X', 'resultfail', 'read'], ['X', 'add', hex('unread')],
    ['X', 'resultfail', 'delete'], ['X', 'add', hex('undeleted')]], env).slice(1).map(outcome);
  assert.deepEqual([unread.status, unread.log, unread.x], ['error', reopened, 0.25e9], unread.value);
  assert.match(unread.value, new RegExp(`^DRS could not read the station marker step's result file ${resultFile(temp)}: `
    + 'Permission denied \\(test\\)\\. The change may have been saved: check the station markers at the cursor before you try again\\.$'));
  assert.ok(unread.caption.endsWith(`\r\n${unread.value}`), unread.caption);
  assert.deepEqual([undeleted.status, undeleted.log, undeleted.x], ['ok', reopened, 0.25e9], undeleted.value);
  assert.match(undeleted.caption, new RegExp(`\r\nStation marker added at the cursor\\. DRS could not delete its result file ${resultFile(temp)}: `
    + 'Permission denied \\(test\\)\\.$'));
  const left = await readdir(temp);
  assert.equal(left.length, 1, 'the undeleted result file');
  await rm(join(temp, left[0]));

  // Node.js fails with one of its own exit codes, 5 for a fatal V8 error, after the step saved its edit (#78): the review
  // says the change may have been saved, as it was, and never that nothing was saved.
  const crashed = outcome(runScript([...lines, ['X', 'set', token(0.25)], ['X', 'stepcode', '5', 'after-edit'], ['X', 'add', hex('crashed')]],
    env).slice(1)[2]);
  assert.deepEqual([crashed.status, crashed.log, crashed.x], ['error', reopened, 0.25e9], crashed.value);
  assert.equal(crashed.value, 'The station marker step gave no result (exit code 5). '
    + 'The change may have been saved: check the station markers at the cursor before you try again.');
  assert.deepEqual(await readdir(temp), [], 'no result file is left');
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => m.label).slice(-4), ['fallback', 'unread', 'undeleted', 'crashed'],
    'each change was saved');
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');
});

// E6 (#77): a run long enough that a scan would show. Frames 10 ms apart, all written, with gaps at rows 5001 and 15001; a
// DETT event 1 ms into each frame, rows 3 and 4 tied and one VI DIAdem cannot read; 1000 VISA calls; 10 markers. Each
// override [group, channel, rows, value] replaces values before the review opens, undefined with an empty value; times
// are the run's without them.
async function e6Run(parent, overrides = []) {
  for (const image of ['big-0.png', 'big-1.png']) await writeFile(join(parent, image), placeholderPng(4, 4));
  const n = 20000;
  const lin = (a, b, count) => Array.from({ length: count }, (_, i) => a + i * b);
  const times = { Frames: lin(0, 0.01, n), DettEvents: lin(0.001, 0.01, n), VisaCalls: lin(0.005, 0.2, 1000), Markers: lin(10.005, 20, 10) };
  times.DettEvents[3] = times.DettEvents[2];
  const lines = [['P', hex('lba_run_dir'), token(parent)], ['P', hex('absent_inputs'), token('')]];
  const fill = (group, name, kind, count, ...values) => lines.push(['F', group, name, kind, String(count), ...values.map(token)]);
  const put = (group, name, rows, value) => rows.forEach((row) => lines.push(['O', group, name, String(row), value === undefined ? 'E' : token(value)]));
  fill('Frames', 'Time_s', 'lin', n, 0, 0.01);
  fill('Frames', 'FrameIndex', 'lin', n, 0, 1);
  fill('Frames', 'Image', 'cycle', n, 'big-0.png', 'big-1.png');
  for (const name of ['Written', 'ArrivalTimed', 'DettCount']) fill('Frames', name, 'const', n, 1);
  for (const name of ['VisaCount', 'MarkerCount', 'FirstVisaRow']) fill('Frames', name, 'const', n, 0);
  fill('Frames', 'ShownRow', 'lin', n, 1, 1);
  fill('Frames', 'FirstDettRow', 'lin', n, 1, 1);
  fill('Frames', 'NextWrittenRow', 'lin', n, 2, 1);
  put('Frames', 'NextWrittenRow', [n], 0);
  fill('Frames', 'PrevWrittenRow', 'lin', n, 0, 1);
  fill('Frames', 'Interval_s', 'const', n, 0.01);
  put('Frames', 'Interval_s', [1], null);
  fill('Frames', 'Gap', 'const', n, 0);
  put('Frames', 'Gap', [5001, 15001], 1);
  fill('DettEvents', 'Time_s', 'lin', n, 0.001, 0.01);
  put('DettEvents', 'Time_s', [4], times.DettEvents[3]);
  fill('DettEvents', 'EventType', 'const', n, 26);
  put('DettEvents', 'EventType', [777, 7777, 9999], 27);
  fill('DettEvents', 'VI', 'const', n, 'Main.vi');
  put('DettEvents', 'VI', [777, 7777], 'Rare.vi');
  put('DettEvents', 'VI', [12345], `Emoji ${EMOJI}.vi`);
  fill('DettEvents', 'Event', 'const', n, 'Value Change');
  fill('VisaCalls', 'Time_s', 'lin', 1000, 0.005, 0.2);
  fill('VisaCalls', 'Duration_s', 'const', 1000, 0.001);
  put('VisaCalls', 'Duration_s', [100, 500, 900], 0.5);
  fill('VisaCalls', 'Call', 'const', 1000, 'viRead');
  fill('Markers', 'Time_s', 'lin', 10, 10.005, 20);
  for (const name of ['Kind', 'Id', 'Label']) fill('Markers', name, 'const', 10, name === 'Kind' ? 'user-marker' : 'x');
  for (const [group, name, rows, value] of overrides) put(group, name, rows, value);
  lines.push(['REVIEW', hex(join(parent, RUN_FILE)), hex(TOOLS)]);
  return { n, times, lines };
}

// Runs the operations on the E6 run and gives each one's status, result and cursor in ns.
function e6Ops(lines, ops) {
  const output = runScript([...lines, ...ops.map((op) => ['X', ...op])], process.env);
  assert.equal(output.length, ops.length);
  return output.map(([, , status, value, cursor]) => ({ status, value: unhex(value), cursor: Number(cursor) }));
}

test('E6: a cursor step updates the review once, without redrawing all of VIEW, and reads only a few rows of each channel', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-e6-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { n, times, lines } = await e6Run(parent);

  // The rows each step goes to, as in E2: strictly after or before the cursor, or the next matching row from where the
  // same step left the cursor.
  const rows = (count, keep = () => true) => Array.from({ length: count }, (_, i) => i + 1).filter(keep);
  const lists = {
    marker: ['Markers', rows(10)],
    gap: ['Frames', [5001, 15001]],
    rare: ['DettEvents', [777, 7777]],
    type26: ['DettEvents', rows(n, (row) => ![777, 7777, 9999].includes(row))],
    main: ['DettEvents', rows(n, (row) => ![777, 7777, 12345].includes(row))],
    visa: ['VisaCalls', [100, 500, 900]],
  };
  let x = 0;
  let place = null;
  const expectStep = (key, direction) => {
    const [group, list] = lists[key];
    const at = (row) => times[group][row - 1];
    let index;
    if (place?.key === key && place.x === x) index = place.index + (direction === 'next' ? 1 : -1);
    else index = direction === 'next' ? list.filter((row) => at(row) <= x).length : list.filter((row) => at(row) < x).length - 1;
    if (index < 0 || index >= list.length) return 0;
    x = at(list[index]);
    place = { key, index, x };
    return list[index];
  };
  const expectFrame = (direction) => {
    const packet = times.Frames.filter((time) => time <= x).length;
    const row = { first: 1, last: n, next: packet + 1, previous: packet - 1 }[direction];
    x = times.Frames[row - 1];
    place = { key: 'frame' };
    return row;
  };
  const script = [];
  const set = (to) => {
    x = to;
    place = null;
    script.push({ line: ['set', token(to)] });
  };
  const step = (line, row, first = false) => script.push({ line, row, x, direction: line[1], first });
  const frame = (direction) => step(['frame', direction], expectFrame(direction));
  const event = (line, key, first) => step(line, expectStep(key, line[1]), first);

  set(100.004);
  ['next', 'next', 'previous', 'first', 'last'].forEach(frame);
  set(100.004);
  ['next', 'next', 'previous'].forEach((direction, i) => event(['marker', direction], 'marker', i === 0));
  set(100.004);
  ['next', 'next', 'previous'].forEach((direction, i) => event(['gap', direction], 'gap', i === 0));
  set(100.004);
  ['next', 'previous', 'previous', 'previous'].forEach((direction, i) => event(['dett', direction, token(27), token('Rare.vi')], 'rare', i === 0));
  // VIEW may not call the callback for a cursor set to where it is, as for the tied rows 3 and 4: the step calls it.
  script.push({ line: ['cursorevents', 'change'] });
  set(0.0205);
  ['next', 'next', 'next'].forEach((direction, i) => event(['dett', direction, token(26), '*'], 'type26', i === 0));
  script.push({ line: ['cursorevents', 'always'] });
  // A block with a VI DIAdem cannot read is read row by row once; that VI matches none.
  set(123.44);
  ['next', 'next'].forEach((direction, i) => event(['dett', direction, '*', token('Main.vi')], 'main', i === 0));
  set(100.004);
  ['next', 'next', 'previous', 'previous'].forEach((direction, i) => event(['visa', direction, token(0.1)], 'visa', i === 0));
  assert.deepEqual(script.filter((op) => op.row !== undefined).map((op) => op.row),
    [10002, 10003, 10002, 1, n, 6, 7, 6, 15001, 0, 5001, 0, 7777, 777, 0, 3, 4, 5, 12346, 12347, 900, 0, 500, 100], 'the model');

  const output = runScript([...lines, ...script.flatMap((op) => [['X', ...op.line], ['X', 'counts']])], process.env);
  assert.equal(output.length, 2 * script.length);
  // A binary search over the run's frames reads about log2(n) times; a step reads at most three such searches' worth.
  const limit = 32 + 3 * Math.ceil(Math.log2(n + 1));
  for (const [i, op] of script.entries()) {
    const [[, , status, value, cursor, caption], [, , , counts]] = [output[2 * i], output[2 * i + 1]];
    const where = `step ${i + 1}: ${op.line.join(' ')}`;
    assert.equal(status, 'ok', `${where}: ${unhex(value)}`);
    if (op.row === undefined) continue;
    assert.equal(unhex(value), String(op.row), where);
    assert.ok(Math.abs(Number(cursor) - op.x * 1e9) <= 1, `${where}: cursor at ${cursor} ns, expected ${op.x} s`);
    const shown = unhex(caption);
    for (const part of op.row ? [`Stepped to the ${op.direction} `, `, row ${op.row}.`] : [`No ${op.direction} `, '; the cursor stays.']) {
      assert.ok(shown.includes(part), `${where}: ${JSON.stringify(shown)}`);
    }
    const [callbacks, refreshes, deadRefreshes, captions, liveCaptions, pictures, reads, blocks, autoRefresh] = unhex(counts).split(',');
    // A View.Refresh, or turning AutoRefresh off and on, redraws the whole layout; VIEW redraws what a step changes.
    assert.deepEqual({ callbacks, refreshes, deadRefreshes, captions, liveCaptions, autoRefresh },
      { callbacks: '1', refreshes: '0', deadRefreshes: '0', captions: '1', liveCaptions: '1', autoRefresh: 'True' },
      `${where}: one callback and one caption, which VIEW redraws as it changes, and no View.Refresh`);
    assert.ok(Number(pictures) <= 1, `${where}: ${pictures} picture writes`);
    // The first step of a filter lists its rows from blocks; the VI block that DIAdem cannot read is read row by row.
    const listed = op.first && op.line[0] === 'dett' && op.line[2] === '*' ? n : 0;
    assert.ok(Number(reads) <= limit + listed, `${where}: ${reads} values read, at most ${limit + listed}`);
    assert.ok(Number(blocks) <= (op.first ? 3 : 0), `${where}: ${blocks} blocks read`);
  }
});

// Copilot on #81: a warm step copied its filter's cached row and time arrays, O(m) work per step. A filter's list is one
// object that each of its steps gets again (Is) and searches in place; a step that goes on from its own place does not
// search it at all.
test('E6: each step of a filter gets the same list object and searches it in place', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-e6-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { lines } = await e6Run(parent);
  const ops = [['set', token(100.004)], ['counts'],
    ['marker', 'next'], ['lists'], ['counts'],
    ['marker', 'next'], ['lists'], ['counts'],
    ['set', token(50)], ['marker', 'next'], ['lists'], ['counts'],
    ['gap', 'next'], ['lists'], ['counts'],
    ['marker', 'next'], ['lists'], ['counts']];
  const results = e6Ops(lines, ops);
  for (const [i, result] of results.entries()) assert.equal(result.status, 'ok', `${ops[i].join(' ')}: ${result.value}`);
  const of = (name) => results.filter((_, i) => ops[i][0] === name);
  assert.deepEqual(results.filter((_, i) => ['marker', 'gap'].includes(ops[i][0])).map((result) => result.value), ['6', '7', '3', '15001', '8']);
  // Since the last lists: steps that got another list object than the step before, steps that got the same one, and the
  // searches the last list has made. The marker list made at the first step is the one the last step searches, again.
  assert.deepEqual(of('lists').map((result) => result.value), ['1,0,1', '0,1,1', '0,1,2', '1,0,1', '1,0,3']);
  // Only a filter's first step reads blocks: the marker times, then the frame times and gap flags.
  assert.deepEqual(of('counts').slice(1).map((result) => result.value.split(',')[7]), ['1', '0', '0', '2', '0']);
});

// The cursor steps timed by diadem/time-steps.vbs, read from its report: the first step after the review opened, then per
// kind its filter's label, first step, places and tied rows, and its moves, the moves that showed another frame,
// stationary steps and boundary steps; the cursor's own callback without a redraw last. Here time passes only when VIEW
// draws, 1 ms for a step's changes and 50 ms for a whole redraw after a Refresh, and when a block is read, 1 ms.
const stats = (count, median, max) => (count ? `n=${count} median_ms=${median}; max_ms=${max}` : 'n=0 median_ms=none; max_ms=none');
function e6Kind(name, first, { label, places, moves, pictures = moves, stationary = [0], boundary = [0] }) {
  const parts = [`${name}${label ? ` (${label})` : ''}: first step ${first}`];
  if (places) parts.push(`places ${places[0]}, tied rows ${places[1]}`);
  if (!moves[0]) parts.push('fewer than two places, no E6 samples');
  parts.push(`moves ${stats(...moves)}`, `new picture ${stats(...pictures)}`, `stationary ${stats(...stationary)}`, `boundary ${stats(...boundary)}`);
  return parts.join('; ');
}

// Copilot on #81 and the independent review's M1, L1 and L2: a step to a row tied with the cursor's time does not move
// it, so it is no E6 sample; only a step that finds no row turns the direction; a kind with fewer than two places to go
// times its boundary steps instead; DETT steps through the rarest type and VI at two or more times and VISA through calls
// slower than the 95th percentile. Sample 1 is the review's first step after it opened, and each kind's first step,
// which makes its list, is reported apart. A kind's start redraws VIEW whole, untimed: in a sample it would show as 50 ms.
test('E6: the timing starts cold, counts only moves as samples, and times tied rows and boundaries apart', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-e6-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // VISA calls 2 to 4 tied at 0.105 s and call 5 at 0.107 s, all in frame 11 and slower than the rest; a third event of
  // the rare DETT type and VI, tied with event 777.
  const { lines } = await e6Run(parent, [
    ['VisaCalls', 'Time_s', [2, 3, 4], 0.105], ['VisaCalls', 'Time_s', [5], 0.107], ['VisaCalls', 'Duration_s', [2, 3, 4, 5], 0.5],
    ['DettEvents', 'EventType', [778], 27], ['DettEvents', 'VI', [778], 'Rare.vi'], ['DettEvents', 'Time_s', [778], 0.001 + 776 * 0.01],
  ]);
  const [timed, after] = e6Ops(lines, [['timesteps'], ['counts']]);
  assert.equal(timed.status, 'ok', timed.value);
  assert.equal(timed.cursor, 0, 'the cursor is back where the review opened it');
  assert.deepEqual(timed.value.split(' | '), [
    'E6: first step after the review opened 1 ms, move',
    `E6 moves ${stats(100, 1, 4)}; new picture ${stats(95, 1, 4)}; stationary ${stats(29, 1, 1)}; boundary ${stats(42, 1, 1)}`,
    e6Kind('frame', '1 ms, move', { moves: [20, 1, 1] }),
    e6Kind('marker', '2 ms, move', { places: [10, 0], moves: [20, 1, 2], boundary: [2, 1, 1] }),
    e6Kind('gap', '3 ms, move', { places: [2, 0], moves: [20, 1, 3], boundary: [18, 1, 1] }),
    e6Kind('dett', '4 ms, move', { label: 'the rarest type and VI: type 27, 3 events; reading the run for it 3 ms', places: [2, 1],
      moves: [20, 1, 4], stationary: [19, 1, 1], boundary: [18, 1, 1] }),
    // Moves between 0.105 s and 0.107 s stay in frame 11.
    e6Kind('visa', '3 ms, move', { label: 'slower than the 95th percentile, 1 ms; reading the run for it 1 ms', places: [5, 2],
      moves: [20, 1, 3], pictures: [15, 1, 3], stationary: [10, 1, 1], boundary: [4, 1, 1] }),
    `callback without redraw ${stats(20, 0, 0)}`,
  ]);
  // The filters' reads and each kind's list: DETT's VI block, with a VI DIAdem cannot read, fails and is read row by row.
  assert.deepEqual(after.value.split(',').slice(-2), ['12', 'True'], 'blocks read, and VIEW refreshes itself again afterwards');
});

test('E6: a kind with fewer than two places to go times its boundary steps, and the frame steps fill the 100 moves', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-e6-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // No gaps, and all ten markers at one time.
  const { lines } = await e6Run(parent, [['Frames', 'Gap', [5001, 15001], 0], ['Markers', 'Time_s', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 10.005]]);
  const [timed] = e6Ops(lines, [['timesteps']]);
  assert.equal(timed.status, 'ok', timed.value);
  assert.deepEqual(timed.value.split(' | '), [
    'E6: first step after the review opened 1 ms, move',
    `E6 moves ${stats(100, 1, 4)}; new picture ${stats(100, 1, 4)}; stationary ${stats(180, 1, 1)}; boundary ${stats(67, 1, 3)}`,
    e6Kind('frame', '1 ms, move', { moves: [60, 1, 1] }),
    e6Kind('marker', '2 ms, move, not an E6 sample', { places: [1, 9], moves: [0], stationary: [180, 1, 1], boundary: [20, 1, 1] }),
    e6Kind('gap', '3 ms, boundary', { places: [0, 0], moves: [0], boundary: [20, 1, 3] }),
    e6Kind('dett', '4 ms, move', { label: 'the rarest type and VI: type 27, 2 events; reading the run for it 3 ms', places: [2, 0],
      moves: [20, 1, 4], boundary: [18, 1, 1] }),
    e6Kind('visa', '3 ms, move', { label: 'slower than the 95th percentile, 1 ms; reading the run for it 1 ms', places: [3, 0],
      moves: [20, 1, 3], boundary: [9, 1, 1] }),
    `callback without redraw ${stats(20, 0, 0)}`,
  ]);
});

test('E6: the timing refuses a review already stepped or moved, and the first step after the review opened costs what a later one does', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-e6-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { lines } = await e6Run(parent);
  const refusal = 'Timing starts with the review\'s first step. Open the review again and time it before any step or cursor move.';
  for (const ops of [[['frame', 'next'], ['timesteps']], [['set', token(100.004)], ['timesteps']], [['set', token(100.004)], ['set', token(0)], ['timesteps']]]) {
    const results = e6Ops(lines, ops);
    assert.deepEqual(results.at(-1).status === 'error' && results.at(-1).value, refusal, ops.map((op) => op.join(' ')).join(', '));
  }
  // The first frame step after the review opened makes no list, scan or refresh of its own: the same calls and blocks as
  // the next one, and as many values read within a binary search's step. The counts start once the review is open.
  const [, , first, , warm] = e6Ops(lines, [['counts'], ['frame', 'next'], ['counts'], ['frame', 'next'], ['counts']]);
  const [a, b] = [first, warm].map((result) => result.value.split(','));
  assert.deepEqual(a.filter((_, i) => i !== 6), b.filter((_, i) => i !== 6), `${first.value} against ${warm.value}`);
  assert.ok(Math.abs(Number(a[6]) - Number(b[6])) <= 2, `${first.value} against ${warm.value}`);
});

// The independent review's L3: a VI read in a block was compared as it came, NoValue or an empty value included, while a
// VI read row by row is text, so the empty VI matched those rows only row by row. Either way they match it now.
test('E6: a DETT step treats a VI of NoValue or an empty value as the empty VI, from a block as row by row', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-e6-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  for (const readable of [true, false]) {
    const overrides = [['DettEvents', 'VI', [100], null], ['DettEvents', 'VI', [200], undefined]];
    // With every VI readable the VI channel is read in one block; with the emoji, row by row.
    if (readable) overrides.push(['DettEvents', 'VI', [12345], 'Main.vi']);
    const { lines } = await e6Run(parent, overrides);
    const steps = e6Ops(lines, [['dett', 'next', '*', token('')], ['dett', 'next', '*', token('')], ['dett', 'next', '*', token('')], ['counts']]);
    assert.deepEqual(steps.slice(0, 3).map((step) => `${step.status} ${step.value}`), ['ok 100', 'ok 200', 'ok 0'], `readable ${readable}`);
    assert.equal(steps[3].value.split(',')[7], '2', `readable ${readable}: the times and VI blocks, read once`);
  }
});

// The independent review's nit: a list's key held a threshold to about 15 digits, so two thresholds that differ beyond
// them shared one list. VISA call 50 lasts one double more than 0.1 s.
test('E6: thresholds that differ beyond 15 digits get lists of their own', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-e6-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { lines } = await e6Run(parent, [['VisaCalls', 'Duration_s', [50], 0.1 + 2 ** -56]]);
  const steps = e6Ops(lines, [['visa', 'next', token(0.1)], ['set', token(0)], ['visa', 'next', token(0.1 + 2 ** -56)]]);
  assert.deepEqual([steps[0].value, steps[2].value], ['50', '100']);
});

test('E3: a run without a median written interval gets the timing sheet without a histogram', {
  skip: process.platform !== 'win32',
}, () => {
  const [timing, ...rest] = runScript([
    ['C', 'Frames', 'Written', token(1), token(0)], ['C', 'Frames', 'Interval_s', 'M', 'N'], ['C', 'Frames', 'Gap', token(0), token(1)],
    ['TIMING'],
  ], process.env);
  assert.deepEqual(rest, []);
  assert.deepEqual(timing.slice(0, 3), ['T', 'drs-review/timing@1', '']);
  assert.equal(unhex(timing[3]), 'No interval histogram: the run has no median written-frame interval; it needs two written frames.'
    + '\r\nGaps: 1 unwritten packets, 0 slow written frames. Step through them with Previous gap and Next gap in the DRS Review context menu.');
});

test('T-023 P4: --result through a junction into the target of a NITraces junction and back out is refused, beside the inbox accepted (#108)', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'drs-result-inbox-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const profile = join(base, 'profile');
  const store = join(profile, 'trace-store');
  const outside = join(base, 'outside');
  await mkdir(join(profile, 'Documents'), { recursive: true });
  await mkdir(store, { recursive: true });
  await mkdir(outside, { recursive: true });
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(store, join(profile, 'NITraces'), kind);
  await symlink(store, join(profile, 'Documents', 'alias'), kind);
  await symlink(outside, join(store, 'outbound'), kind);
  const refused = await resultTarget([`--result=${join(profile, 'Documents', 'alias', 'outbound', 'result.txt')}`]);
  assert.equal(refused.reason, 'lba-run', JSON.stringify(refused));
  assert.match(refused.refusal, /the target of the trace inbox link/);
  const accepted = await resultTarget([`--result=${join(profile, 'Documents', 'result.txt')}`]);
  assert.equal(accepted.reason, undefined, JSON.stringify(accepted));
  // C3: through an ordinary mid-path junction and back out.
  const plain = join(base, 'plain');
  await mkdir(plain, { recursive: true });
  await symlink(plain, join(profile, 'Documents', 'plainalias'), kind);
  await symlink(outside, join(plain, 'exit'), kind);
  const control = await resultTarget([`--result=${join(profile, 'Documents', 'plainalias', 'exit', 'result.txt')}`]);
  assert.equal(control.reason, undefined, JSON.stringify(control));

  const historicalInbox = join(base, 'historical', 'NITraces');
  const historicalOutside = join(base, 'historical-outside');
  await mkdir(historicalInbox, { recursive: true });
  await mkdir(historicalOutside);
  await symlink(historicalOutside, join(historicalInbox, 'outbound'), kind);
  await symlink(join(historicalInbox, 'outbound'), join(base, 'historical-alias'), kind);
  const throughHiddenInbox = await resultTarget([`--result=${join(base, 'historical-alias', 'result.txt')}`]);
  assert.equal(throughHiddenInbox.reason, 'lba-run', JSON.stringify(throughHiddenInbox));
  const historicalControl = await resultTarget([`--result=${join(historicalOutside, 'result.txt')}`]);
  assert.equal(historicalControl.reason, undefined, JSON.stringify(historicalControl));
});

test('T-023 P4: --result through a link into the run folder and a link in it back out is refused as in the run folder (#109)', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'drs-result-run-hop-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  // An unmarked run folder outside captures, so only the run-folder rule can refuse a path through it.
  const runFolder = join(base, 'input-run');
  const outside = join(base, 'outside');
  await mkdir(runFolder, { recursive: true });
  await mkdir(outside, { recursive: true });
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(runFolder, join(base, 'alias'), kind);
  await symlink(outside, join(runFolder, 'outbound'), kind);
  const refused = await resultTarget(['--run-folder', runFolder, `--result=${join(base, 'alias', 'outbound', 'result.txt')}`]);
  assert.equal(refused.reason, 'run-folder', JSON.stringify(refused));
  assert.equal(refused.refusal, 'Give --result outside the LBA run folder');
  const control = await resultTarget(['--run-folder', runFolder, `--result=${join(outside, 'result.txt')}`]);
  assert.equal(control.reason, undefined, JSON.stringify(control));
});

test('T-023 P4: a --result that a dangling NITraces link leads to is refused, and nothing is written there; beside it accepted (#109)', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'drs-result-inbox-file-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const profile = join(base, 'profile');
  const documents = join(profile, 'Documents');
  await mkdir(documents, { recursive: true });
  const result = join(documents, 'result.txt');
  const inbox = join(profile, 'NITraces');
  await symlink(result, inbox, process.platform === 'win32' ? 'junction' : 'file');
  const refused = await resultTarget([`--result=${result}`]);
  assert.equal(refused.reason, 'lba-run', JSON.stringify(refused));
  assert.ok(refused.refusal.includes(`the target of the trace inbox link ${inbox}`), refused.refusal);
  // The step itself: a refused --result writes nothing, so the inbox target is never made.
  const child = tool(['add', '--instant-ns=0', `--label-hex=${hex('kept out')}`, '--run-folder', join(base, 'run'),
    '--station-root', join(base, 'station'), `--result=${result}`]);
  assert.equal(child.status, RESULT_EXIT['lba-run'], child.stderr);
  assert.match(child.stderr, /the target of the trace inbox link .*; nothing was saved\.$/m);
  assert.deepEqual(await readdir(documents), [], 'nothing is written beside or at the inbox target');
  const control = await resultTarget([`--result=${join(documents, 'other.txt')}`]);
  assert.equal(control.reason, undefined, JSON.stringify(control));
});

test('T-023 P4: a --result named NITraces, new or an existing regular file, is no NITraces folder; one in a NITraces folder or that a NITraces link leads to is refused (#109)', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'drs-result-nitraces-name-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const fresh = join(base, 'fresh');
  const existing = join(base, 'existing');
  const traces = join(base, 'traces', 'NITraces');
  for (const dir of [fresh, existing, traces]) await mkdir(dir, { recursive: true });
  await writeFile(join(existing, 'nitraces'), 'earlier result');
  for (const [result, what] of [[join(fresh, 'NITraces'), 'a new file'], [join(existing, 'nitraces'), 'an existing regular file']]) {
    const accepted = await resultTarget([`--result=${result}`]);
    assert.equal(accepted.reason, undefined, `${what}: ${JSON.stringify(accepted)}`);
    const child = tool(['check-result', `--result=${result}`]);
    assert.equal(child.status, 0, `${what}: ${child.stderr}`);
  }
  assert.deepEqual(await readdir(fresh), [], 'check-result writes nothing');
  const inFolder = await resultTarget([`--result=${join(traces, 'result.txt')}`]);
  assert.equal(inFolder.reason, 'lba-run', JSON.stringify(inFolder));
  // The target of a NITraces link is refused whatever its name, a file named NITraces included.
  const profile = join(base, 'profile');
  await mkdir(join(profile, 'Documents'), { recursive: true });
  const linked = join(profile, 'Documents', 'NITraces');
  await symlink(linked, join(profile, 'NITraces'), process.platform === 'win32' ? 'junction' : 'file');
  const refused = await resultTarget([`--result=${linked}`]);
  assert.equal(refused.reason, 'lba-run', JSON.stringify(refused));
  assert.ok(refused.refusal.includes('the target of the trace inbox link'), refused.refusal);
});

test('T-023 P4: a file written beside --result, the staging file or the writability probe, that a NITraces link leads to is refused (#109)', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'drs-result-beside-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const documents = join(base, 'profile', 'Documents');
  await mkdir(documents, { recursive: true });
  const result = join(documents, 'result.txt');
  const staging = `.result.txt.${process.pid}.0123456789ab.tmp`;
  await symlink(join(documents, staging), join(base, 'profile', 'NITraces'), process.platform === 'win32' ? 'junction' : 'file');
  assert.equal((await resultTarget([`--result=${result}`])).reason, undefined, 'the result alone is outside the link target');
  const refused = await resultTarget([`--result=${result}`], [staging]);
  assert.equal(refused.reason, 'lba-run', JSON.stringify(refused));
  assert.ok(refused.refusal.includes('the target of the trace inbox link'), refused.refusal);
  assert.equal((await resultTarget([`--result=${result}`], ['.result.txt.other.tmp'])).reason, undefined, 'another name beside it is accepted');
});

// A preload for tools/station-marker.mjs that, once its result's staging file is opened or written, makes the result's
// folder LBA's: DRS_TEST_SWAP names the result, and either a folder to put a capture marker in or a NITraces link to make.
const SWAP_WHILE_STAGED = `data:text/javascript,${encodeURIComponent(`
import fsPromises from 'node:fs/promises';
import { symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const swap = JSON.parse(process.env.DRS_TEST_SWAP);
const prefix = '.' + basename(swap.result) + '.';
let done = false;
for (const name of ['open', 'writeFile']) {
  const original = fsPromises[name];
  fsPromises[name] = async (path, ...rest) => {
    const value = await original(path, ...rest);
    const leaf = basename(String(path));
    if (!done && leaf.startsWith(prefix) && leaf.endsWith('.tmp')) {
      done = true;
      if (swap.marker) writeFileSync(join(swap.marker, 'capture.json'), '{}');
      else symlinkSync(swap.target, swap.link, swap.type);
    }
    return value;
  };
}
syncBuiltinESMExports();
`)}`;

test('T-023 P4: a --result whose folder becomes LBA\'s while the result is staged is not published; the staged file is removed (#109)', async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'drs-result-staged-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  for (const [what, folder, swapOf] of [
    ['a capture marker put in its folder', 'marker-parent', (out) => ({ marker: out })],
    ['a NITraces link made to its folder', 'link-parent', (out) => ({ target: out, link: join(dirname(out), 'NITraces'), type: kind })],
  ]) {
    const out = join(parent, folder, 'out');
    await mkdir(out, { recursive: true });
    const result = join(out, 'result.txt');
    const child = spawnSync(process.execPath, ['--import', SWAP_WHILE_STAGED, TOOL, 'add', '--instant-ns=0', `--label-hex=${hex(what)}`,
      '--run-folder', run.runDir, '--station-root', args.stationRoot, `--result=${result}`],
    { encoding: 'utf8', env: { ...process.env, DRS_TEST_SWAP: JSON.stringify({ result, ...swapOf(out) }) } });
    assert.equal(child.status, RESULT_EXIT.changed, `${what}: ${child.stderr}`);
    assert.match(child.stderr, /^The station marker step ended with ok, but --result changed during it, so no result was written\.$/m, what);
    assert.deepEqual((await readdir(out)).filter((name) => name !== 'capture.json'), [], `${what}: no result, and no staged file, is left`);
  }
});

// A preload for tools/station-marker.mjs that, once its result's staging file is written and closed, moves the result's
// folder away and makes an ordinary folder in its place, holding another file under the staging file's name.
const REPLACE_WHILE_STAGED = `data:text/javascript,${encodeURIComponent(`
import fsPromises from 'node:fs/promises';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const swap = JSON.parse(process.env.DRS_TEST_SWAP);
const prefix = '.' + basename(swap.result) + '.';
const open = fsPromises.open;
fsPromises.open = async (path, ...rest) => {
  const handle = await open(path, ...rest);
  const leaf = basename(String(path));
  if (leaf.startsWith(prefix) && leaf.endsWith('.tmp')) {
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      renameSync(dirname(String(path)), swap.moved);
      mkdirSync(dirname(String(path)));
      writeFileSync(String(path), 'another file');
    };
  }
  return handle;
};
syncBuiltinESMExports();
`)}`;

test('T-023 P4: another file under the staging file\'s name, in a --result folder replaced while the result is staged, is neither published nor removed (#109)', async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'drs-result-replaced-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const out = join(parent, 'out');
  const moved = join(parent, 'moved');
  await mkdir(out);
  const result = join(out, 'result.txt');
  const child = spawnSync(process.execPath, ['--import', REPLACE_WHILE_STAGED, TOOL, 'add', '--instant-ns=0', `--label-hex=${hex('replaced')}`,
    '--run-folder', run.runDir, '--station-root', args.stationRoot, `--result=${result}`],
  { encoding: 'utf8', env: { ...process.env, DRS_TEST_SWAP: JSON.stringify({ result, moved }) } });
  assert.equal(child.status, RESULT_EXIT.changed, child.stderr);
  assert.match(child.stderr, /^The station marker step ended with ok, but --result changed during it, so no result was written\.$/m);
  const left = await readdir(out);
  assert.equal(left.length, 1, `only the other file is in the new folder: ${left}`);
  assert.match(left[0], /^\.result\.txt\..+\.tmp$/);
  assert.equal(await readFile(join(out, left[0]), 'utf8'), 'another file', 'the other file is left as it was');
  assert.ok(!(await readdir(moved)).includes('result.txt'), 'nothing is published in the moved folder either');
});
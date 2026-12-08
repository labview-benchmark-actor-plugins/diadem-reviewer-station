import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  alignedFrame, anchorSpec, compareRuns, CompareRefusal, findAnchor, frameAt, nanoseconds, onRunA, RUN_CLOSE_EVENT_TYPE,
} from '../src/compare.mjs';
import {
  convertRun, injectedDettSource, STATION_MARKER_KIND, STATION_MARKERS_FILE, STATION_MARKERS_SCHEMA,
} from '../src/convert.mjs';
import { placeholderPng, syntheticDettTrace, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { readTdms } from '../src/tdms-reader.mjs';
import { treeDigest } from './helpers/agent-fixture.mjs';

// DETT types cycle 25, 27, 28, 26 (syntheticDettTrace), so every fourth event closes a run.
const DETT_A = [-100_000, 0, 50_000, 300_000, 400_000, 450_000, 500_000, 700_000];
const DETT_B = [0, 100_000, 200_000, 550_000, 600_000, 650_000, 700_000, 1_250_000];

async function twoRuns(parent, { dettB = DETT_B, markersB, stationMarkerB } = {}) {
  const stationRoot = join(parent, 'station');
  const runs = [];
  for (const [name, offsetsUs, markers] of [['a', DETT_A, undefined], ['b', dettB, markersB]]) {
    const run = await writeSyntheticRun(join(parent, name), markers ? { markers } : {});
    if (name === 'b' && stationMarkerB) {
      const dir = join(stationRoot, basename(run.runDir));
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, STATION_MARKERS_FILE), `${JSON.stringify({
        schema: STATION_MARKERS_SCHEMA,
        markers: [{ id: 'invented-station-1', kind: STATION_MARKER_KIND, label: stationMarkerB.label, instantMs: stationMarkerB.instantMs, createdAt: '2031-03-14T09:40:00.000Z' }],
      }, null, 2)}\n`);
    }
    const digest = await treeDigest(run.runDir);
    const dett = offsetsUs === null ? undefined : injectedDettSource(syntheticDettTrace(run.t0Us, { offsetsUs }));
    const { tdmsPath } = await convertRun({ runDir: run.runDir, stationRoot, ...(dett ? { dett } : {}) });
    runs.push({ run, tdms: tdmsPath, digest });
  }
  return runs;
}

const values = (file, group, name) => file.groups.get(group).channels.get(name).values;
const refusal = (code, pattern) => (error) => error instanceof CompareRefusal && error.code === code && pattern.test(error.message);

test('E4: the anchor is the n-th DETT run-close event or one marker by id or label', async () => {
  assert.deepEqual(anchorSpec(), { kind: 'run-close', n: 1 });
  assert.deepEqual(anchorSpec({ anchorRunClose: '2' }), { kind: 'run-close', n: 2 });
  assert.deepEqual(anchorSpec({ anchorMarker: 'm-1234-1' }), { kind: 'marker', marker: 'm-1234-1' });
  for (const args of [{ anchorRunClose: '0' }, { anchorRunClose: '1.5' }, { anchorRunClose: '-1' }, { anchorMarker: ' ' },
    { anchorMarker: 'x', anchorRunClose: '1' }]) {
    assert.throws(() => anchorSpec(args), refusal('bad-anchor', /./), JSON.stringify(args));
  }

  const parent = await mkdtemp(join(tmpdir(), 'drs-compare-'));
  try {
    const [a, b] = await twoRuns(parent, {
      markersB: [
        { id: 'm-1234-1', kind: 'user-marker', label: 'invented user marker', instantMs: 1500, frameIndex: 18 },
        { id: 'cue-1-b', kind: 'agent-cue', label: 'invented twin', instantMs: 200, frameIndex: 3 },
        { id: 'cue-2-b', kind: 'agent-cue', label: 'invented twin', instantMs: 300, frameIndex: 4 },
      ],
      stationMarkerB: { label: 'invented station anchor', instantMs: 900 },
    });
    const close = await compareRuns({ tdmsA: a.tdms, tdmsB: b.tdms, spec: anchorSpec() });
    assert.equal(close.label, `DETT run-close event 1 (type ${RUN_CLOSE_EVENT_TYPE})`);
    assert.equal(close.anchorA, 0.3);
    assert.equal(close.anchorB, 0.55);
    assert.equal(close.offsetS, 0.55 - 0.3);
    const second = await compareRuns({ tdmsA: a.tdms, tdmsB: b.tdms, spec: anchorSpec({ anchorRunClose: '2' }) });
    assert.deepEqual([second.anchorA, second.anchorB], [0.7, 1.25]);
    await assert.rejects(compareRuns({ tdmsA: a.tdms, tdmsB: b.tdms, spec: anchorSpec({ anchorRunClose: '3' }) }),
      refusal('anchor-absent', /^run A has 2 DETT run-close events \(type 26\); the anchor is event 3$/));

    // A capture marker by id, the same id in both runs, at its own instant in each.
    const byId = await compareRuns({ tdmsA: a.tdms, tdmsB: b.tdms, spec: anchorSpec({ anchorMarker: 'm-1234-1' }) });
    assert.deepEqual([byId.anchorA, byId.anchorB, byId.label], [1.2345, 1.5, 'marker "m-1234-1"']);
    const fileB = readTdms(await readFile(b.tdms));
    assert.equal(findAnchor(fileB, anchorSpec({ anchorMarker: 'invented user marker' }), 'run B').timeS, 1.5);
    // A station marker (ADR-0008) by its label.
    assert.equal(findAnchor(fileB, anchorSpec({ anchorMarker: 'invented station anchor' }), 'run B').timeS, 0.9);
    assert.throws(() => findAnchor(fileB, anchorSpec({ anchorMarker: 'invented twin' }), 'run B'),
      refusal('anchor-ambiguous', /^run B has 2 markers with the anchor's label; choose one by its id$/));
    assert.equal(findAnchor(fileB, anchorSpec({ anchorMarker: 'cue-2-b' }), 'run B').timeS, 0.3);
    // An id can pick one marker only when each match has its own; otherwise another anchor is the advice.
    const withIds = (twinIds) => {
      const markers = new Map(fileB.groups.get('Markers').channels);
      const ids = [...markers.get('Id').values];
      const labels = markers.get('Label').values;
      let next = 0;
      labels.forEach((label, row) => { if (label === 'invented twin') ids[row] = twinIds[next++]; });
      markers.set('Id', { ...markers.get('Id'), values: ids });
      const groups = new Map(fileB.groups);
      groups.set('Markers', { ...fileB.groups.get('Markers'), channels: markers });
      return { ...fileB, groups };
    };
    const other = /^run B has 2 markers with the anchor's label; choose another marker, or a DETT run-close event with -AnchorRunClose$/;
    assert.throws(() => findAnchor(withIds(['', '']), anchorSpec({ anchorMarker: 'invented twin' }), 'run B'),
      refusal('anchor-ambiguous', other), 'blank ids, as DETT user markers have');
    assert.throws(() => findAnchor(withIds(['cue-1-b', ' ']), anchorSpec({ anchorMarker: 'invented twin' }), 'run B'),
      refusal('anchor-ambiguous', other), 'one blank id');
    assert.throws(() => findAnchor(withIds(['cue-9', 'cue-9']), anchorSpec({ anchorMarker: 'invented twin' }), 'run B'),
      refusal('anchor-ambiguous', other), 'a repeated label with one shared id');
    assert.throws(() => findAnchor(withIds(['cue-9', 'cue-9']), anchorSpec({ anchorMarker: 'cue-9' }), 'run B'),
      refusal('anchor-ambiguous', /^run B has 2 markers with the anchor's id; choose another marker, or a DETT run-close event with -AnchorRunClose$/),
      'a duplicate id');
    await assert.rejects(compareRuns({ tdmsA: a.tdms, tdmsB: b.tdms, spec: anchorSpec({ anchorMarker: 'invented station anchor' }) }),
      refusal('anchor-absent', /^run A has no marker with the anchor's id or label$/));

    // Conversion and comparison read the capture folders only.
    assert.deepEqual(await treeDigest(a.run.runDir), a.digest);
    assert.deepEqual(await treeDigest(b.run.runDir), b.digest);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('E4: a run without DETT or with too few run-close events is refused, never aligned', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-compare-absent-'));
  try {
    const [a, b] = await twoRuns(parent, { dettB: null });
    await assert.rejects(compareRuns({ tdmsA: a.tdms, tdmsB: b.tdms, spec: anchorSpec() }),
      refusal('anchor-absent', /^run B has no DETT trace, so it has no DETT run-close event \(type 26\)$/));
    await assert.rejects(compareRuns({ tdmsA: b.tdms, tdmsB: a.tdms, spec: anchorSpec() }),
      refusal('anchor-absent', /^run A has no DETT trace/));
    const notRun = join(parent, 'not-a-run.tdms');
    await writeFile(notRun, 'not a TDMS file');
    await assert.rejects(compareRuns({ tdmsA: a.tdms, tdmsB: notRun, spec: anchorSpec() }), refusal('not-a-run', /^run B's run\.tdms is not readable$/));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

// The causal frame at cursor x among instants on run A's time, by scanning, to check the search.
function scanned(times, shownRow, x) {
  let packet = 0;
  for (const t of times) if (t <= x) packet += 1;
  const row = packet > 0 ? shownRow[packet - 1] : 0;
  const state = row === 0 ? 'before-first' : packet === times.length && x > times[packet - 1] ? 'after-last' : 'frame';
  return { state, packet, row };
}

test('E4: each run shows its last written frame at or before the cursor, or says why none', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-compare-frames-'));
  try {
    const [a, b] = await twoRuns(parent);
    const anchors = await compareRuns({ tdmsA: a.tdms, tdmsB: b.tdms, spec: anchorSpec() });
    const frames = [a, b].map(async ({ tdms }) => {
      const file = readTdms(await readFile(tdms));
      return { timeS: values(file, 'Frames', 'Time_s'), shownRow: values(file, 'Frames', 'ShownRow'), index: values(file, 'Frames', 'FrameIndex') };
    });
    const [fa, fb] = await Promise.all(frames);
    const cases = [];
    const runs = [
      ['A', fa, fa.timeS, (x) => frameAt(fa, x)],
      ['B', fb, fb.timeS.map((s) => onRunA(s, anchors)), (x) => alignedFrame(fb, x, anchors)],
    ];
    for (const [run, f, onA, place] of runs) {
      const xs = [onA[0] - 0.001, ...onA, ...onA.map((s) => s + 0.0001), onA.at(-1) + 1, anchors.anchorA];
      for (const x of xs) {
        const got = place(x);
        assert.deepEqual(got, scanned(onA, f.shownRow, x), `run ${run} at ${x}`);
        cases.push(got.state);
      }
      assert.equal(place(onA[0] - 0.001).state, 'before-first');
      const last = place(onA.at(-1) + 1);
      assert.deepEqual([last.state, f.index[last.row - 1]], ['after-last', 24]);
      // The deferred packet 7 shows written frame 6 (P1).
      const deferred = place(onA[6]);
      assert.deepEqual([deferred.state, f.index[deferred.row - 1]], ['frame', 6]);
    }
    assert.deepEqual(new Set(cases), new Set(['before-first', 'frame', 'after-last']));

    // At run A's anchor each run is at its own anchor: run A at 0.3 s shows frame 4 (0.25 s); run B at 0.55 s is past
    // the deferred packet 7 (0.5 s), so it shows written frame 6.
    const zeroA = frameAt(fa, anchors.anchorA);
    const zeroB = alignedFrame(fb, anchors.anchorA, anchors);
    assert.deepEqual([zeroA.state, fa.index[zeroA.row - 1], zeroA.packet], ['frame', 4, 4]);
    assert.deepEqual([zeroB.state, fb.index[zeroB.row - 1], zeroB.packet], ['frame', 6, 7]);

    if (process.platform !== 'win32') {
      t.skip('diadem/compare.vbs runs under cscript.exe, which only Windows has');
      return;
    }
    // diadem/compare.vbs selects the same frames and states from the same instants (host-free stand-ins). Cursors are
    // whole tenths of nanoseconds: every frame of either run on run A's time, 0.3 ns before it and 5 ms after it.
    const framesDir = join(parent, 'compare-frames');
    await mkdir(framesDir);
    await writeFile(join(framesDir, 'frame-00001.png'), placeholderPng(4, 3));
    const ns = [fa, fb].map((f) => f.timeS.map(nanoseconds));
    const [anchorNsA, anchorNsB] = [nanoseconds(anchors.anchorA), nanoseconds(anchors.anchorB)];
    const exact = { anchorA: anchorNsA / 1e9, anchorB: anchorNsB / 1e9 };
    const [ga, gb] = [fa, fb].map((f, i) => ({ timeS: ns[i].map((n) => n / 1e9), shownRow: f.shownRow }));
    const lines = [`dir\t${framesDir}`, `anchors\t${anchorNsA}\t${anchorNsB}`];
    lines.push('A', ...ns[0].map((n, i) => `${n}\t${fa.shownRow[i]}`), 'B', ...ns[1].map((n, i) => `${n}\t${fb.shownRow[i]}`), 'queries');
    const onA = [...ns[0], ...ns[1].map((n) => n - anchorNsB + anchorNsA)];
    const tenths = [ns[0][0] * 10 - 10_000_000, ...onA.flatMap((n) => [n * 10, n * 10 - 3, n * 10 + 50_000_000])];
    for (const num of tenths) {
      const x = num / 1e10;
      const [ra, rb] = [frameAt(ga, x), alignedFrame(gb, x, exact)];
      lines.push(`${num}\t10000000000\t${ra.state}\t${ra.row}\t${rb.state}\t${rb.row}`);
    }
    const script = fileURLToPath(new URL('./review-compare.wsf', import.meta.url));
    const output = execFileSync('cscript.exe', ['//nologo', script, '/stdin'], { input: lines.join('\r\n'), encoding: 'utf8' });
    assert.match(output, new RegExp(`T-023 E4: ${tenths.length} cursors select the frames frameAt and alignedFrame select \\(no DIAdem\\)`));
    assert.match(output, /T-023 E4: run B's picture shows only a frame; captions name both runs' states \(no DIAdem\)/);
    assert.match(output, /T-023 E4: tied frames of both runs are shown together, and run A's line follows its picture \(no DIAdem\)/);
    assert.match(output, /T-023 E4: station marker edits are refused while two runs are compared \(no DIAdem\)/);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

// Frames of both runs at the same whole-nanosecond offset from their anchors are ties: shown at the same cursors, though
// their offsets differ in floating point. Expectations are counted by hand.
test('E4: run B is placed on run A\'s time in whole nanoseconds, so tied frames are shown together', () => {
  // Copilot's example: 0.4 - 0.3 = 0.10000000000000003 > 0.2 - 0.1.
  const close = { anchorA: 0.1, anchorB: 0.3 };
  const b = { timeS: [0.35, 0.4], shownRow: [1, 2] };
  assert.deepEqual(alignedFrame(b, 0.2, close), { state: 'frame', packet: 2, row: 2 }, 'tied with run B\'s last frame');
  assert.deepEqual(alignedFrame(b, 0.2 + 1e-9, close), { state: 'after-last', packet: 2, row: 2 });
  assert.deepEqual(alignedFrame(b, 0.15, close), { state: 'frame', packet: 1, row: 1 });
  assert.deepEqual(alignedFrame(b, 0.1499999999, close), { state: 'before-first', packet: 0, row: 0 });

  // Run B's anchor 5.2 s before run A's (a negative offset), with tied frames on both sides of the anchors.
  const anchors = { anchorA: 7.3, anchorB: 2.1 };
  const a = { timeS: [7.1, 7.2, 7.3, 7.4, 7.7], shownRow: [1, 2, 3, 4, 5] };
  const bb = { timeS: [1.9, 2.0, 2.1, 2.2, 2.5], shownRow: [1, 2, 3, 4, 5] };
  a.timeS.forEach((x, i) => {
    assert.deepEqual(frameAt(a, x), { state: 'frame', packet: i + 1, row: i + 1 }, `run A at its frame ${i + 1}`);
    assert.deepEqual(alignedFrame(bb, x, anchors), { state: 'frame', packet: i + 1, row: i + 1 }, `run B at run A's frame ${i + 1}`);
    // 0.3 ns before the tied frames, both runs show the frame before it.
    const before = (nanoseconds(x) * 10 - 3) / 1e10;
    const previous = i === 0 ? { state: 'before-first', packet: 0, row: 0 } : { state: 'frame', packet: i, row: i };
    assert.deepEqual(frameAt(a, before), previous, `run A 0.3 ns before its frame ${i + 1}`);
    assert.deepEqual(alignedFrame(bb, before, anchors), previous, `run B 0.3 ns before run A's frame ${i + 1}`);
  });
  assert.equal(onRunA(1.9, anchors), 7.1);
  assert.equal(alignedFrame(bb, 7.7 + 1e-9, anchors).state, 'after-last');

  // Every millisecond offset up to 2 s from anchors at 0.1 s and 0.3 s: run B's frame is shown at run A's tied frame.
  for (let ms = 1; ms < 2000; ms += 1) {
    const x = (nanoseconds(0.1) + ms * 1e6) / 1e9;
    const single = { timeS: [(nanoseconds(0.3) + ms * 1e6) / 1e9], shownRow: [1] };
    assert.deepEqual(alignedFrame(single, x, close), { state: 'frame', packet: 1, row: 1 }, `offset ${ms} ms`);
  }

  // Run A's frame is the review's lookup on Time_s, not on its aligned time: with its anchor at 1000 s, a cursor just
  // before its frame at 0.35 s has that frame's aligned instant, yet no frame is shown.
  const justBefore = 0.35 - 4e-17;
  assert.ok(justBefore < 0.35 && justBefore - 1000 === 0.35 - 1000);
  assert.deepEqual(frameAt({ timeS: [0.35, 0.4], shownRow: [1, 2] }, justBefore), { state: 'before-first', packet: 0, row: 0 });
});

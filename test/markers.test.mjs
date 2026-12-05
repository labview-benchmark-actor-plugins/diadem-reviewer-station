// T-010 (DRS-REQ-010): the Markers group holds every LBA marker, DETT User Defined event and station marker of a run
// on the shared time axis, and the station's markers.station.json beside run.tdms follows ADR-0008's rules.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rename, writeFile as writeFileAsync } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  addStationMarker,
  ConvertRefusal,
  convertRun,
  injectedDettSource,
  injectedVisaSource,
  readStationMarkers,
  STATION_MARKERS_FILE,
  STATION_MARKERS_SCHEMA,
} from '../src/convert.mjs';
import { syntheticDettTrace, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { readTdms, tdmsTimeToUnixNs } from './helpers/tdms-read.mjs';
import { workDir } from './helpers/work-dir.mjs';

const COLUMNS = ['Time_s', 'Id', 'Kind', 'Label', 'FrameIndex', 'GrabDeltaMs', 'GrabAdmitted', 'SourceKind', 'SourceSampleMs'];
const CREATED_AT = '2031-03-14T09:40:00.000Z';

let work;
before(() => {
  work = workDir('markers');
});
after(() => work.remove());

let counter = 0;
const nextDir = () => {
  counter += 1;
  return join(work.dir, `case-${counter}`);
};

/** The Markers rows of run.tdms as objects of COLUMNS, plus Time as Unix ns. */
function markerRows(tdms) {
  const { channels } = tdms.groups.get('Markers');
  return channels.get('Time_s').values.map((_, i) => ({
    ...Object.fromEntries(COLUMNS.map((c) => [c, channels.get(c).values[i]])),
    TimeNs: tdmsTimeToUnixNs(channels.get('Time').values[i]),
  }));
}

async function refusal(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ConvertRefusal, String(error));
    assert.equal(error.code, code, error.message);
    return true;
  });
}

/**
 * A synthetic run whose DETT trace has User Defined events at -0.25 s and 0.5 s and another event at 0.7 s, and the
 * same run's station run folder.
 */
async function runWithUserEvents() {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent);
  const trace = syntheticDettTrace(run.t0Us, { offsetsUs: [700_000, 500_000, -250_000] });
  Object.assign(trace.events[0], { vi: 'Invented.vi', event: 'VI Execution', details: 'not a tag' });
  Object.assign(trace.events[1], { vi: 'Invented.vi', event: 'User Defined', details: 'invented tag B' });
  Object.assign(trace.events[2], { vi: 'Invented.vi', event: 'User Defined', details: 'invented tag A' });
  const station = join(parent, 'station');
  const convert = () => convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(trace), visa: injectedVisaSource(run.visaCalls) });
  return { run, trace, station, stationRunDir: join(station, run.runName), convert };
}

test('T-010.1: each LBA marker kind gives one row in time order at Time_s = instantMs / 1000 with ADR-0008 fields', async () => {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent, {
    markers: [
      { id: 'm-1234-1', kind: 'user-marker', label: 'invented user marker', instantMs: 1234.5, frameIndex: 15, grabDeltaMs: 0.4, admitted: true },
      { id: 'cue-500-2', kind: 'agent-cue', label: 'invented agent cue', instantMs: 500, frameIndex: 6, grabDeltaMs: -3.5, admitted: false },
      { id: 'cue-900-3', kind: 'agent-cue', label: 'GPU 0 utilization rise', instantMs: 900, frameIndex: 11, grabDeltaMs: 16.7, admitted: true, gpuEdge: true },
    ],
  });
  // A marker with no label, frame, grab or source: LBA writes such fields only when it has them.
  const capturePath = join(run.runDir, 'capture.json');
  const capture = JSON.parse(readFileSync(capturePath, 'utf8'));
  capture.markers.push({ id: 'm-50-4', kind: 'user-marker', instantMs: 50.25 });
  writeFileSync(capturePath, `${JSON.stringify(capture, null, 2)}\n`);

  const result = await convertRun({ runDir: run.runDir, stationRoot: join(parent, 'station'), dett: injectedDettSource(null) });
  const rows = markerRows(readTdms(readFileSync(result.tdmsPath)));
  assert.deepEqual(rows.map((r) => r.Id), ['m-50-4', 'cue-500-2', 'cue-900-3', 'm-1234-1']);
  assert.deepEqual(rows.map((r) => r.Time_s), [0.05025, 0.5, 0.9, 1.2345]);
  const t0Ns = run.t0Us * 1000n;
  for (const r of rows) assert.ok(Math.abs(Number(r.TimeNs - t0Ns) - r.Time_s * 1e9) <= 1000, `${r.Id} Time`);

  const [bare, cue, gpuCue, user] = rows;
  assert.deepEqual([bare.Kind, bare.Label, bare.SourceKind], ['user-marker', '', '']);
  for (const c of ['FrameIndex', 'GrabDeltaMs', 'GrabAdmitted', 'SourceSampleMs']) assert.ok(Number.isNaN(bare[c]), `a missing ${c} is NaN`);
  assert.deepEqual(
    [cue.Kind, cue.Label, cue.FrameIndex, cue.GrabDeltaMs, cue.GrabAdmitted, cue.SourceKind],
    ['agent-cue', 'invented agent cue', 6, -3.5, 0, ''],
  );
  assert.ok(Number.isNaN(cue.SourceSampleMs));
  assert.deepEqual([gpuCue.Kind, gpuCue.SourceKind, gpuCue.SourceSampleMs, gpuCue.GrabAdmitted], ['agent-cue', 'gpu-edge', run.startMs - 0.5 + 860, 1]);
  assert.deepEqual([user.Kind, user.Label, user.FrameIndex, user.GrabDeltaMs, user.SourceKind], ['user-marker', 'invented user marker', 15, 0.4, '']);
});

test('T-010.2: each DETT User Defined event gives a dett-user-event row at its DETT time with its details as the label', async () => {
  const { convert } = await runWithUserEvents();
  const result = await convert();
  const tdms = readTdms(readFileSync(result.tdmsPath));
  const tags = markerRows(tdms).filter((r) => r.Kind === 'dett-user-event');
  assert.deepEqual(tags.map((r) => r.Label), ['invented tag A', 'invented tag B'], 'only User Defined events, in time order');
  assert.deepEqual(tags.map((r) => r.Time_s), [-0.25, 0.5]);
  const dett = tdms.groups.get('DettEvents').channels;
  for (const tag of tags) {
    const at = dett.get('Details').values.indexOf(tag.Label);
    assert.equal(tag.Time_s, dett.get('Time_s').values[at], 'the same Time_s as its DettEvents row');
    assert.equal(tdmsTimeToUnixNs(dett.get('Time').values[at]), tag.TimeNs, 'the same Time as its DettEvents row');
    assert.equal(tag.Id, '');
    for (const c of ['FrameIndex', 'GrabDeltaMs', 'GrabAdmitted', 'SourceSampleMs']) assert.ok(Number.isNaN(tag[c]), c);
  }

  const plain = await writeSyntheticRun(nextDir());
  const without = await convertRun({ runDir: plain.runDir, stationRoot: join(plain.runDir, '..', '..', 'station'), dett: injectedDettSource(plain.dettTrace) });
  const kinds = markerRows(readTdms(readFileSync(without.tdmsPath))).map((r) => r.Kind);
  assert.ok(!kinds.includes('dett-user-event'), 'a trace with no event text (a .det alone) gives no dett-user-event row');
});

test('T-010.3: each markers.station.json entry gives a station-marker row at its instantMs, merged in time order; a second conversion gives the same rows', async () => {
  const { run, station, stationRunDir, convert } = await runWithUserEvents();
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 500, label: 'invented station marker', createdAt: CREATED_AT, id: 's-500-1' });
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: -100, label: 'x'.repeat(80), createdAt: CREATED_AT });
  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  const sidecar = readFileSync(sidecarPath);

  const first = await convert();
  const rows = markerRows(readTdms(readFileSync(first.tdmsPath)));
  assert.deepEqual(
    rows.map((r) => [r.Time_s, r.Kind, r.Label]),
    [
      [-0.25, 'dett-user-event', 'invented tag A'],
      [-0.1, 'station-marker', 'x'.repeat(80)],
      [0.5, 'agent-cue', 'invented agent cue'],
      [0.5, 'dett-user-event', 'invented tag B'],
      [0.5, 'station-marker', 'invented station marker'],
      [0.9, 'agent-cue', 'GPU 0 utilization rise'],
      [1.2345, 'user-marker', 'invented user marker'],
    ],
    'one time order; at one instant, LBA markers, then DETT tags, then station markers',
  );
  const stationRows = rows.filter((r) => r.Kind === 'station-marker');
  assert.deepEqual(stationRows.map((r) => r.Id), ['', 's-500-1']);
  for (const c of ['FrameIndex', 'GrabDeltaMs', 'GrabAdmitted', 'SourceSampleMs']) assert.ok(stationRows.every((r) => Number.isNaN(r[c])), c);
  const t0Ns = run.t0Us * 1000n;
  assert.equal(stationRows[1].TimeNs, t0Ns + 500_000_000n);
  assert.equal(readTdms(readFileSync(first.tdmsPath)).groups.get('Markers').properties.marker_count, 7);

  const second = await convert();
  assert.deepEqual(markerRows(readTdms(readFileSync(second.tdmsPath))), rows, 'the same rows again');
  assert.deepEqual(readFileSync(sidecarPath), sidecar, 'a conversion never changes the sidecar');
  assert.deepEqual(readdirSync(stationRunDir).sort(), [STATION_MARKERS_FILE, 'run.tdms']);
});

test('T-010.3: addStationMarker writes the sidecar beside run.tdms, keeps earlier entries, and never touches the run folder', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  const runListing = readdirSync(run.runDir).sort();
  const capture = readFileSync(join(run.runDir, 'capture.json'));
  const one = await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 12.5, label: 'first', createdAt: CREATED_AT });
  assert.equal(one.path, join(stationRunDir, STATION_MARKERS_FILE));
  const two = await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 3, label: 'second' });
  const file = JSON.parse(readFileSync(two.path, 'utf8'));
  assert.equal(file.schema, STATION_MARKERS_SCHEMA);
  assert.deepEqual(file.markers[0], { kind: 'station-marker', instantMs: 12.5, label: 'first', createdAt: CREATED_AT });
  assert.equal(file.markers[1].label, 'second');
  assert.ok(Number.isFinite(Date.parse(file.markers[1].createdAt)), 'createdAt defaults to now');
  assert.deepEqual(await readStationMarkers(stationRunDir), file.markers);
  assert.equal(await readStationMarkers(join(station, 'run-00000000-0000-4000-8000-00000000000f')), null, 'no sidecar, no station markers');
  assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], 'no staging file is left');
  assert.deepEqual(readdirSync(run.runDir).sort(), runListing);
  assert.deepEqual(readFileSync(join(run.runDir, 'capture.json')), capture, 'capture.json is never written');
});

test('T-010.3: addStationMarker refuses a station root in a run, a bad marker, and a sidecar it cannot read, and writes nothing', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  const add = (fields) => addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'ok', createdAt: CREATED_AT, ...fields });
  await refusal(add({ stationRoot: run.runDir }), 'root-in-run');
  await refusal(add({ stationRoot: join(run.runDir, 'station') }), 'root-in-run');
  assert.equal(existsSync(join(run.runDir, run.runName)), false);
  assert.equal(existsSync(join(run.runDir, 'station')), false);
  await refusal(add({ runDir: join(run.runDir, '..', 'not-a-run') }), 'bad-run-folder');
  await refusal(add({ label: 'x'.repeat(81) }), 'bad-input');
  await refusal(add({ label: 42 }), 'bad-input');
  await refusal(add({ instantMs: Number.NaN }), 'bad-input');
  await refusal(add({ instantMs: '1' }), 'bad-input');
  await refusal(add({ createdAt: 'yesterday' }), 'bad-input');
  await refusal(add({ id: 7 }), 'bad-input');
  assert.equal(existsSync(stationRunDir), false, 'nothing was created');

  mkdirSync(stationRunDir, { recursive: true });
  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  for (const [content, code] of [
    ['{ not json', 'bad-json'],
    [JSON.stringify({ schema: 'diadem-reviewer-station/markers@2', markers: [] }), 'unknown-schema'],
    [JSON.stringify({ schema: STATION_MARKERS_SCHEMA }), 'bad-input'],
    [JSON.stringify({ schema: STATION_MARKERS_SCHEMA, markers: [{ kind: 'user-marker', instantMs: 1, label: '', createdAt: CREATED_AT }] }), 'bad-input'],
  ]) {
    writeFileSync(sidecarPath, content);
    await refusal(add({}), code);
    assert.equal(readFileSync(sidecarPath, 'utf8'), content, 'a sidecar that cannot be read is not replaced');
  }
});

test('T-010.3: a conversion refuses a markers.station.json that breaks ADR-0008 rather than drop its markers', async () => {
  const { run, stationRunDir, convert } = await runWithUserEvents();
  mkdirSync(stationRunDir, { recursive: true });
  const marker = { kind: 'station-marker', instantMs: 1, label: 'ok', createdAt: CREATED_AT };
  for (const [markers, code] of [
    [[{ ...marker, kind: 'agent-cue' }], 'bad-input'],
    [[{ ...marker, label: 'y'.repeat(81) }], 'bad-input'],
    [[{ ...marker, instantMs: null }], 'bad-input'],
    [[{ ...marker, createdAt: undefined }], 'bad-input'],
  ]) {
    writeFileSync(join(stationRunDir, STATION_MARKERS_FILE), JSON.stringify({ schema: STATION_MARKERS_SCHEMA, markers }));
    await refusal(convert(), code);
  }
  assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], 'no run.tdms or staging file was written');
  assert.ok(existsSync(run.runDir));
});

test('T-010.3: a staging write or rename of the sidecar that fails leaves the earlier sidecar and no staging file', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  const before = readFileSync(sidecarPath);
  const failing = (code) => Object.assign(new Error(code), { code });
  const cases = {
    'a write that runs out of space partway': {
      async writeFile(path, bytes, options) {
        await writeFileAsync(path, bytes.subarray(0, 10), options);
        throw failing('ENOSPC');
      },
      rename,
    },
    'a rename that fails': { writeFile: writeFileAsync, rename: async () => { throw failing('EXDEV'); } },
  };
  for (const [label, fs] of Object.entries(cases)) {
    await assert.rejects(addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'lost', createdAt: CREATED_AT, fs }), label);
    assert.deepEqual(readFileSync(sidecarPath), before, label);
    assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], label);
  }
});

test('T-010.3: concurrent addStationMarker calls take the lock in turn: every marker survives, or a caller is refused busy and loses nothing', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  for (const count of [2, 8]) {
    const labels = Array.from({ length: count }, (_, i) => `concurrent ${count}-${i}`);
    const outcomes = await Promise.allSettled(labels.map((label, i) => addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: i, label, createdAt: CREATED_AT })));
    const kept = (await readStationMarkers(stationRunDir)).map((m) => m.label);
    outcomes.forEach((outcome, i) => {
      if (outcome.status === 'fulfilled') assert.ok(kept.includes(labels[i]), `${labels[i]} was written and survives`);
      else assert.equal(outcome.reason.code, 'busy', String(outcome.reason));
    });
    assert.ok(outcomes.some((o) => o.status === 'fulfilled'));
    assert.equal(kept.filter((l) => l.startsWith(`concurrent ${count}-`)).length, outcomes.filter((o) => o.status === 'fulfilled').length, 'no marker lost, none twice');
  }
  assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], 'no lock or staging file is left');
});

test('T-010.3: a lock held by another writer is waited for about 2 s, then refused busy; it is never removed, and the sidecar stays', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  const lockPath = `${sidecarPath}.lock`;
  const foreign = `${JSON.stringify({ pid: 999999, createdAt: CREATED_AT, token: 'not ours' })}\n`;
  writeFileSync(lockPath, foreign);
  const before = readFileSync(sidecarPath);
  const started = Date.now();
  await assert.rejects(addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'waits', createdAt: CREATED_AT }), (error) => {
    assert.ok(error instanceof ConvertRefusal, String(error));
    assert.equal(error.code, 'busy');
    assert.ok(error.message.includes(lockPath) && /delete .* by hand/.test(error.message), error.message);
    return true;
  });
  const waited = Date.now() - started;
  assert.ok(waited >= 1900 && waited < 5000, `waited ${waited} ms`);
  assert.equal(readFileSync(lockPath, 'utf8'), foreign, 'another writer\'s lock, even a stale one, is left alone');
  assert.deepEqual(readFileSync(sidecarPath), before);

  const released = addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 3, label: 'after release', createdAt: CREATED_AT });
  setTimeout(() => rmSync(lockPath), 100);
  await released;
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => m.label), ['kept', 'after release']);
  assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE]);
});

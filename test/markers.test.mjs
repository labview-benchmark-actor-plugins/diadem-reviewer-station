// T-010 (DRS-REQ-010): the Markers group holds every LBA marker, DETT User Defined event and station marker of a run
// on the shared time axis, and the station's markers.station.json beside run.tdms follows ADR-0008's rules.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises, { open, rename, writeFile as writeFileAsync } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  addStationMarker,
  ConvertRefusal,
  convertRun,
  injectedDettSource,
  injectedVisaSource,
  readStationMarkers,
  STATION_MARKERS_FILE,
  STATION_MARKERS_SCHEMA,
  UNREADABLE_LABEL,
} from '../src/convert.mjs';
import { syntheticDettTrace, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { eachCase, withDeletePending } from './helpers/delete-pending.mjs';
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
  assert.equal(await readStationMarkers(join(station, ['run', randomUUID()].join('-'))), null, 'no sidecar, no station markers');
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
  await refusal(add({ label: '\u{1F600}' }), 'label-unreadable');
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

  // A label DIAdem 2026 cannot read is refused with the reason every route gives, before the sidecar is touched.
  const kept = Buffer.from(`${JSON.stringify({ schema: STATION_MARKERS_SCHEMA, markers: [
    { kind: 'station-marker', instantMs: 1, label: 'kept \u{1F600}', createdAt: CREATED_AT }] })}\n`);
  writeFileSync(sidecarPath, kept);
  for (const label of ['a\u{1F600}', '\uDE00', '\u{1F600}'.repeat(80)]) {
    await assert.rejects(add({ label }), (error) => {
      assert.ok(error instanceof ConvertRefusal, String(error));
      assert.deepEqual([error.code, error.message], ['label-unreadable', UNREADABLE_LABEL]);
      return true;
    });
    assert.deepEqual(readFileSync(sidecarPath), kept, 'a refused label leaves the sidecar byte-identical');
  }
  assert.equal((await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: '\u2713', createdAt: CREATED_AT }))
    .markers.length, 2, 'a sidecar that already holds such a label is still read');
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
      async open(path, flags) {
        const handle = await open(path, flags);
        if (!path.endsWith('.tmp')) return handle;
        return {
          stat: (options) => handle.stat(options),
          async writeFile(bytes) {
            await handle.writeFile(bytes.subarray(0, 10));
            throw failing('ENOSPC');
          },
          close: () => handle.close(),
        };
      },
      rename,
    },
    'a rename that fails': { rename: async () => { throw failing('EXDEV'); } },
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

// ---- The lock and the station root while a station marker is written (DRS-REQ-014, ADR-0008) ----

const CONVERT_URL = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'convert.mjs')).href;
const FOREIGN_LOCK = `${JSON.stringify({ pid: 999999, createdAt: CREATED_AT, token: 'not ours' })}\n`;
const failing = (code) => Object.assign(new Error(code), { code });

/** Every entry under `dir`: relative path, and size and SHA-256 for a file. */
function listing(dir) {
  const out = new Map();
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        out.set(`${relative(dir, path)}${sep}`, 'dir');
        walk(path);
      } else {
        const bytes = readFileSync(path);
        out.set(relative(dir, path), `${bytes.length} ${createHash('sha256').update(bytes).digest('hex')}`);
      }
    }
  };
  walk(dir);
  return out;
}

/** Move the station run folder away and put a junction into the LBA run in its place; false where links cannot be made. */
function swapIntoRun(stationRunDir, runDir) {
  // Windows refuses to move a folder while the writer briefly holds a handle inside it, so retry for a while.
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(stationRunDir, `${stationRunDir}-moved`);
      break;
    } catch (error) {
      if (attempt >= 100 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    symlinkSync(runDir, stationRunDir, 'junction');
    return true;
  } catch {
    return false;
  }
}

async function assertRootInRun(promise) {
  const outcome = await promise.then(() => null, (error) => error);
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', `expected root-in-run, got ${outcome}`);
}

test('T-014.1: a station run folder swapped for a link into the run while addStationMarker waits for the lock is refused root-in-run, and the run folder stays', async (t) => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  mkdirSync(stationRunDir, { recursive: true });
  writeFileSync(join(stationRunDir, `${STATION_MARKERS_FILE}.lock`), FOREIGN_LOCK);
  const before = listing(run.runDir);
  let swapped = false;
  let linked = false;
  let attempts = 0;
  const opensAfterSwap = [];
  // Swap right after the third attempt finds the lock held, while the writer sleeps before the next one: a swap
  // between a check and its open cannot be caught by any path check (the post-acquire check refuses it then).
  const fs = {
    writeFile: writeFileAsync,
    rename,
    async open(path, flags) {
      if (swapped) opensAfterSwap.push(path);
      try {
        return await open(path, flags);
      } catch (error) {
        attempts += 1;
        if (attempts === 3 && error.code === 'EEXIST') {
          linked = swapIntoRun(stationRunDir, run.runDir);
          swapped = true;
        }
        throw error;
      }
    },
  };
  const adding = addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'waits', createdAt: CREATED_AT, fs });
  await adding.catch(() => {});
  assert.ok(swapped, 'the writer waited for the lock');
  if (!linked) {
    t.skip('junctions cannot be made here');
    return;
  }
  await assertRootInRun(adding);
  assert.deepEqual(opensAfterSwap, [], 'no lock was taken through the link');
  assert.deepEqual(listing(run.runDir), before, 'no lock, sidecar or staging file in the run folder');
});

test('T-014.1: a station run folder swapped for a link into the run just after the lock is taken is refused before the sidecar is read or staged', async (t) => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  mkdirSync(stationRunDir, { recursive: true });
  const before = listing(run.runDir);
  let linked = null;
  const writes = [];
  const fs = {
    rename,
    async open(path, flags) {
      if (path.endsWith('.tmp')) {
        writes.push(path);
        return open(path, flags);
      }
      const handle = await open(path, flags);
      // Swap once the lock is written and closed: Windows cannot move a folder holding an open file.
      return {
        writeFile: (...args) => handle.writeFile(...args),
        async close() {
          await handle.close();
          linked = swapIntoRun(stationRunDir, run.runDir);
        },
      };
    },
  };
  const outcome = addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'swapped', createdAt: CREATED_AT, fs });
  if (!(await outcome.then(() => linked, () => linked))) {
    t.skip('junctions cannot be made here');
    return;
  }
  await assertRootInRun(outcome);
  assert.deepEqual(writes, [], 'no staging file was written through the link');
  assert.deepEqual(listing(run.runDir), before);
});

test('T-014.1: a station run folder swapped for a link into the run during the staging write is refused before the rename', async (t) => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  mkdirSync(stationRunDir, { recursive: true });
  const before = listing(run.runDir);
  let linked = null;
  const fs = {
    async open(path, flags) {
      const handle = await open(path, flags);
      if (!path.endsWith('.tmp')) return handle;
      // Swap once the staging file is written and closed: Windows cannot move a folder holding an open file.
      return {
        stat: (options) => handle.stat(options),
        writeFile: (...args) => handle.writeFile(...args),
        async close() {
          await handle.close();
          if (linked === null) linked = swapIntoRun(stationRunDir, run.runDir);
        },
      };
    },
    rename,
  };
  const outcome = addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'swapped', createdAt: CREATED_AT, fs });
  if (!(await outcome.then(() => linked, () => linked))) {
    t.skip('junctions cannot be made here');
    return;
  }
  await assertRootInRun(outcome);
  assert.deepEqual(listing(run.runDir), before);
});

test('T-014.1: a station run folder swapped for a link into the run while the sidecar rename waits to retry is refused before the retry (#109)', async (t) => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  mkdirSync(stationRunDir, { recursive: true });
  const before = listing(run.runDir);
  let linked = null;
  const renames = [];
  // The first rename is refused as Windows refuses one onto a file another rename is replacing (EBUSY), and the folder
  // is swapped while the writer waits to retry: only a check right before the retry can refuse it.
  const fs = {
    open,
    async rename(from, to) {
      renames.push(to);
      if (renames.length > 1) return rename(from, to);
      linked = swapIntoRun(stationRunDir, run.runDir);
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}' -> '${to}'`), { code: 'EBUSY', syscall: 'rename' });
    },
  };
  const outcome = addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'retried', createdAt: CREATED_AT, fs });
  if (!(await outcome.then(() => linked, () => linked))) {
    t.skip('junctions cannot be made here');
    return;
  }
  await assertRootInRun(outcome);
  assert.equal(renames.length, 1, 'the rename is not retried through the link');
  assert.deepEqual(listing(run.runDir), before);

  // Control: refused once with EBUSY and nothing swapped, the retry saves the marker.
  const control = await runWithUserEvents();
  let refusedOnce = false;
  const retrying = {
    open,
    async rename(from, to) {
      if (refusedOnce) return rename(from, to);
      refusedOnce = true;
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', syscall: 'rename' });
    },
  };
  await addStationMarker({ runDir: control.run.runDir, stationRoot: control.station, instantMs: 1, label: 'retried', createdAt: CREATED_AT, fs: retrying });
  assert.deepEqual((await readStationMarkers(control.stationRunDir)).map((marker) => marker.label), ['retried']);
});

test('T-014.1: a station run folder swapped for a link into the run just before the staging open is refused, and no staging file is left in the run', async (t) => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  mkdirSync(stationRunDir, { recursive: true });
  const before = listing(run.runDir);
  let linked = null;
  // The swap lands after the last root check and before the create (the known limit, DRS#22): the staging file is
  // created through the link, in the run, and must be removed by its identity once the next check refuses.
  const fs = {
    async open(path, flags) {
      if (path.endsWith('.tmp') && linked === null) linked = swapIntoRun(stationRunDir, run.runDir);
      return open(path, flags);
    },
    rename,
  };
  const outcome = addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'swapped', createdAt: CREATED_AT, fs });
  if (!(await outcome.then(() => linked, () => linked))) {
    t.skip('junctions cannot be made here');
    return;
  }
  await assertRootInRun(outcome);
  assert.deepEqual(listing(run.runDir), before);
});

test('T-010.3: writers in separate node processes take the lock in turn: every marker written survives, any refusal is busy', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  const children = 6;
  const each = 4;
  const child = `
    const [url, runDir, stationRoot, n, each] = process.argv.slice(1);
    const { addStationMarker } = await import(url);
    const results = [];
    for (let k = 0; k < Number(each); k += 1) {
      const label = 'process ' + n + '-' + k;
      try {
        await addStationMarker({ runDir, stationRoot, instantMs: k, label, createdAt: '${CREATED_AT}' });
        results.push({ label, ok: true });
      } catch (error) {
        results.push({ label, ok: false, code: error.code, message: error.message });
      }
    }
    process.stdout.write(JSON.stringify(results));
  `;
  const runChild = (n) => new Promise((done, fail) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', child, CONVERT_URL, run.runDir, station, String(n), String(each)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.on('data', (chunk) => { out += chunk; });
    proc.stderr.on('data', (chunk) => { err += chunk; });
    proc.on('error', fail);
    proc.on('close', (code) => (code === 0 ? done(JSON.parse(out)) : fail(new Error(`child ${n} exited ${code}: ${err}`))));
  });
  const results = (await Promise.all(Array.from({ length: children }, (_, n) => runChild(n)))).flat();
  assert.equal(results.length, children * each);
  for (const r of results.filter((x) => !x.ok)) assert.equal(r.code, 'busy', r.message);
  const kept = (await readStationMarkers(stationRunDir)).map((m) => m.label);
  const written = results.filter((r) => r.ok).map((r) => r.label);
  assert.ok(written.length > 0);
  assert.deepEqual([...kept].sort(), [...written].sort(), 'every marker written survives, once');
  assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], 'no lock or staging file is left');
});

/** Runs `body` while each fs/promises call named in `spies` (as the converter imports it) first calls its spy with the path, which may throw. */
async function withFsSpies(spies, body) {
  const originals = Object.fromEntries(Object.keys(spies).map((name) => [name, fsPromises[name]]));
  for (const [name, spy] of Object.entries(spies)) {
    fsPromises[name] = async (path, ...rest) => {
      spy(String(path));
      return originals[name](path, ...rest);
    };
  }
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    Object.assign(fsPromises, originals);
    syncBuiltinESMExports();
  }
}

const denied = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code, path });

/** addStationMarker with `fs.open` reporting each path opened to `onOpen`, under an lstat spy; resolves to its outcome. */
async function markerUnderLstat({ run, station }, lstatSpy, onOpen, lockTimeoutMs = 2000, spies = {}) {
  const fs = {
    async open(path, flags) {
      onOpen(String(path));
      return open(path, flags);
    },
    rename,
  };
  return withFsSpies({ ...spies, lstat: lstatSpy }, () => addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'new', createdAt: CREATED_AT, lockTimeoutMs, fs }))
    .then(() => null, (error) => error);
}

test('T-010.3: EPERM on the lock path alone, as when another writer\'s lock is created or removed, is waited out, and the lock is made only after a clean check (#109)', async () => {
  const setup = await runWithUserEvents();
  const { run, station, stationRunDir } = setup;
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  const lockPath = join(stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  let refusals = 0;
  let lastDenied = false;
  const opened = [];
  const openedWhileDenied = [];
  const outcome = await markerUnderLstat(setup, (path) => {
    if (path !== lockPath) return;
    lastDenied = refusals < 3;
    if (lastDenied) {
      refusals += 1;
      throw denied('EPERM', path);
    }
  }, (path) => {
    if (path === lockPath && lastDenied) openedWhileDenied.push(path);
    opened.push(path);
  });
  assert.equal(outcome, null, `the writer proceeds once the lock path can be inspected, got ${outcome}`);
  assert.equal(refusals, 3, 'the lock path was denied three times, so it was checked again after each');
  assert.deepEqual(openedWhileDenied, [], 'the lock is never opened while its path could not be inspected');
  assert.ok(opened.includes(lockPath), 'the lock was taken');
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => m.label), ['kept', 'new']);
  assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], 'no lock or staging file is left');
});

test('T-010.3: EPERM on the lock path that never clears is refused busy at the deadline, naming the lock; no lock or sidecar is made (#109)', async () => {
  const setup = await runWithUserEvents();
  const { stationRunDir } = setup;
  const lockPath = join(stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  let refusals = 0;
  const opened = [];
  const outcome = await markerUnderLstat(setup, (path) => {
    if (path !== lockPath) return;
    refusals += 1;
    throw denied('EPERM', path);
  }, (path) => opened.push(path), 300);
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'busy', `expected busy, got ${outcome}`);
  assert.ok(outcome.message.includes(lockPath) && /could not inspect .*\(EPERM\).*another writer may be holding or releasing it/.test(outcome.message), outcome.message);
  assert.ok(!/by hand/.test(outcome.message), 'no stale-lock hint while no holder was read');
  assert.ok(refusals >= 2, `the lock path was checked again while waiting (${refusals})`);
  assert.deepEqual(opened, [], 'nothing is opened, the lock included, while its path cannot be inspected');
  assert.deepEqual(existsSync(stationRunDir) ? readdirSync(stationRunDir) : [], [], 'no lock or sidecar is made');
});

test('T-010.3: EPERM on the sidecar or the station run folder, EACCES on the lock path, and EPERM on a lock already held are refused root-in-run (#109)', async () => {
  const setup = await runWithUserEvents();
  const { run, station, stationRunDir } = setup;
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  const lockPath = `${sidecarPath}.lock`;
  const before = readFileSync(sidecarPath);
  for (const [label, at, code] of [['the sidecar', sidecarPath, 'EPERM'], ['the station run folder', stationRunDir, 'EPERM'], ['the lock path', lockPath, 'EACCES']]) {
    const opened = [];
    const outcome = await markerUnderLstat(setup, (path) => {
      if (path === at) throw denied(code, path);
    }, (path) => opened.push(path));
    assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', `${code} on ${label}: expected root-in-run, got ${outcome}`);
    assert.ok(!opened.includes(lockPath), `${code} on ${label}: the lock is not taken`);
    assert.deepEqual(readFileSync(sidecarPath), before, `${code} on ${label}: the sidecar stays`);
    assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], `${code} on ${label}: no lock or staging file is made`);
  }
  const opened = [];
  const outcome = await markerUnderLstat(setup, (path) => {
    if (path === lockPath && opened.includes(lockPath)) throw denied('EPERM', path);
  }, (path) => opened.push(path));
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', `EPERM on a lock already held: expected root-in-run, got ${outcome}`);
  assert.deepEqual(readFileSync(sidecarPath), before, 'EPERM on a lock already held: the sidecar stays');
  assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], 'EPERM on a lock already held: our lock is released');
});

test('T-010.3: EPERM on the lock path with another uncertainty in the same check, reported after it or before it, is refused root-in-run at once, without a wait (#109)', async () => {
  const setup = await runWithUserEvents();
  const { run, station, stationRunDir } = setup;
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  const lockPath = `${sidecarPath}.lock`;
  const inside = join(lockPath, 'capture.json');
  const before = readFileSync(sidecarPath);
  const cases = [
    // The lock's EPERM is the first error of the check; an EIO looking inside the lock comes after it.
    ['EPERM first, then EIO', { lstat: { [lockPath]: 'EPERM', [inside]: 'EIO' } }],
    // An EIO on the lock path comes first; the lock's EPERM, on listing it, after it.
    ['EIO first, then EPERM', { lstat: { [lockPath]: 'EIO' }, readdir: { [lockPath]: 'EPERM' } }],
  ];
  for (const [label, rules] of cases) {
    const calls = [];
    const failed = [];
    const spy = (op) => (path) => {
      if (path === lockPath) calls.push(op);
      const code = rules[op]?.[path];
      if (code === undefined) return;
      failed.push(`${op} ${code}`);
      throw denied(code, path);
    };
    const opened = [];
    const outcome = await markerUnderLstat(setup, spy('lstat'), (path) => opened.push(path), 2000, { readdir: spy('readdir') });
    assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', `${label}: expected root-in-run, got ${outcome}`);
    assert.deepEqual(failed, label.startsWith('EPERM') ? ['lstat EPERM', 'lstat EIO'] : ['lstat EIO', 'readdir EPERM'], `${label}: both errors came in one check, in that order`);
    assert.equal(calls.filter((op) => op === 'lstat').length, 1, `${label}: one check, so no wait and no second check`);
    assert.ok(/EIO/.test(outcome.message), `${label}: the refusal names the other uncertainty: ${outcome.message}`);
    assert.deepEqual(opened, [], `${label}: nothing is opened`);
    assert.deepEqual(readFileSync(sidecarPath), before, `${label}: the sidecar stays`);
    assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], `${label}: no lock or staging file is made`);
  }
});

/**
 * addStationMarker of 'new', on the run of `setup` that holds 'kept', while the real path of the lock path is
 * delete-pending for its first `lockPendingFor` checks (withDeletePending: a file is there, deleted while realpath holds
 * it open), and of each other path that `pending(path, held)` accepts; `held` is whether this writer holds the lock.
 * Each check makes one lstat of the lock path, as its decision observes each path once. `extra(call, path, lockPending)`
 * runs first for each call and may throw. `fs.open` records each path opened, and each opened while the lock was
 * delete-pending at the last check.
 */
async function markerWhileDeletePending({ run, station, stationRunDir }, { lockPendingFor = Infinity, pending = () => false, extra = () => {}, lockTimeoutMs = 2000 } = {}) {
  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  const lockPath = `${sidecarPath}.lock`;
  const state = { lockChecks: 0, opened: [], openedWhilePending: [], renamed: [] };
  let lockPending = false;
  const held = () => state.opened.includes(lockPath);
  const fs = {
    async open(path, flags) {
      state.opened.push(String(path));
      if (lockPending) state.openedWhilePending.push(String(path));
      return open(path, flags);
    },
    async rename(from, to) {
      state.renamed.push(String(to));
      return rename(from, to);
    },
  };
  const { outcome, inspected } = await withDeletePending({
    spy: (call, path) => {
      if (call === 'lstat' && path === lockPath && !held()) {
        state.lockChecks += 1;
        lockPending = state.lockChecks <= lockPendingFor;
      }
      extra(call, path, lockPending);
    },
    lstatAs: (path) => (path === lockPath && lockPending && !held() ? sidecarPath : undefined),
    pending: (path) => (path === lockPath && lockPending && !held()) || pending(path, held()),
  }, () => addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'new', createdAt: CREATED_AT, lockTimeoutMs, fs }));
  return { ...state, outcome: outcome instanceof Error ? outcome : null, inspected, lockPath, sidecarPath };
}

/** runWithUserEvents with the station marker 'kept' added, and the sidecar's bytes. */
async function keptMarker() {
  const setup = await runWithUserEvents();
  await addStationMarker({ runDir: setup.run.runDir, stationRoot: setup.station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  return { ...setup, before: readFileSync(join(setup.stationRunDir, STATION_MARKERS_FILE)) };
}

test('T-010.3 (a): a lock path whose real path Windows gives in $Extend\\$Deleted (DELETE-PENDING), as for another writer\'s lock deleted while open, is waited out with nothing opened, and the lock is made only after a clean check (#109)', async () => {
  const setup = await keptMarker();
  const r = await markerWhileDeletePending(setup, { lockPendingFor: 3 });
  assert.equal(r.outcome, null, `the writer proceeds once the lock is gone, got ${r.outcome}`);
  assert.equal(r.lockChecks, 4, 'three checks saw the lock delete-pending; the lock was taken after the fourth, clean one');
  assert.deepEqual(r.openedWhilePending, [], 'nothing is opened, created or written while the lock is delete-pending');
  assert.equal(r.opened[0], r.lockPath, 'the lock is the first file opened');
  assert.deepEqual(r.inspected, [], 'nothing under $Extend is inspected');
  assert.deepEqual((await readStationMarkers(setup.stationRunDir)).map((m) => m.label), ['kept', 'new']);
  assert.deepEqual(readdirSync(setup.stationRunDir), [STATION_MARKERS_FILE], 'no lock or staging file is left');
});

test('T-010.3 (b): a lock path that stays delete-pending is refused busy at the deadline, naming the lock; nothing is created, opened or removed, and the sidecar stays (#109)', async () => {
  const setup = await keptMarker();
  const r = await markerWhileDeletePending(setup, { lockTimeoutMs: 300 });
  assert.ok(r.outcome instanceof ConvertRefusal && r.outcome.code === 'busy', `expected busy, got ${r.outcome}`);
  assert.ok(r.outcome.message.includes(r.lockPath) && /could not inspect .*\(DELETE-PENDING\).*another writer may be holding or releasing it/.test(r.outcome.message), r.outcome.message);
  assert.ok(!/by hand/.test(r.outcome.message), 'no stale-lock hint while no holder was read');
  assert.ok(r.lockChecks >= 4, `the lock path was checked again while waiting (${r.lockChecks})`);
  assert.deepEqual(r.opened, [], 'nothing is opened, the lock included');
  assert.deepEqual(r.inspected, [], 'nothing under $Extend is inspected');
  assert.deepEqual(readFileSync(r.sidecarPath), setup.before, 'the sidecar stays');
  assert.deepEqual(readdirSync(setup.stationRunDir), [STATION_MARKERS_FILE], 'no lock or staging file is made, and nothing is removed');
});

test('T-010.3 (c): DELETE-PENDING and EPERM on the lock path in the same check are both lock-only: the writer waits, and takes the lock after a clean check (#109)', async () => {
  const setup = await keptMarker();
  let both = 0;
  const r = await markerWhileDeletePending(setup, {
    lockPendingFor: 3,
    extra: (call, path, lockPending) => {
      if (call !== 'readdir' || !lockPending || path !== join(setup.stationRunDir, `${STATION_MARKERS_FILE}.lock`)) return;
      both += 1;
      throw denied('EPERM', path);
    },
  });
  assert.equal(r.outcome, null, `the writer proceeds once the lock is gone, got ${r.outcome}`);
  assert.equal(both, 3, 'each delete-pending check also gave EPERM listing the lock');
  assert.equal(r.lockChecks, 4, 'it waited, then took the lock after a clean check');
  assert.deepEqual(r.openedWhilePending, [], 'nothing is opened while the lock is delete-pending');
  assert.deepEqual((await readStationMarkers(setup.stationRunDir)).map((m) => m.label), ['kept', 'new']);
});

test('T-010.3 (d): DELETE-PENDING on the lock path with another uncertainty in the same check (EIO on an ancestor, EPERM on the sidecar) is refused root-in-run at once (#109)', async () => {
  const setup = await keptMarker();
  const sidecarPath = join(setup.stationRunDir, STATION_MARKERS_FILE);
  const ancestorMarker = join(setup.stationRunDir, 'capture.json');
  await eachCase([
    // The ancestor fails only in checks that include the sidecar and the lock, so not in the check made before them.
    ['EIO on an ancestor', 'EIO', (() => {
      let lockCheck = false;
      return (call, path) => {
        if (call === 'lstat' && path === sidecarPath) lockCheck = true;
        if (lockCheck && call === 'lstat' && path === ancestorMarker) throw denied('EIO', path);
      };
    })()],
    ['EPERM on the sidecar', 'EPERM', (call, path) => {
      if (call === 'lstat' && path === sidecarPath) throw denied('EPERM', path);
    }],
  ], async (label, code, fail) => {
    const r = await markerWhileDeletePending(setup, { extra: fail });
    assert.ok(r.outcome instanceof ConvertRefusal && r.outcome.code === 'root-in-run', `${label}: expected root-in-run, got ${r.outcome}`);
    assert.ok(r.outcome.message.includes(code), `${label}: the refusal names it: ${r.outcome.message}`);
    assert.equal(r.lockChecks, 1, `${label}: one check, so no wait`);
    assert.deepEqual(r.opened, [], `${label}: nothing is opened`);
    assert.deepEqual(r.inspected, [], `${label}: nothing under $Extend is inspected`);
    assert.deepEqual(readFileSync(sidecarPath), setup.before, `${label}: the sidecar stays`);
    assert.deepEqual(readdirSync(setup.stationRunDir), [STATION_MARKERS_FILE], `${label}: no lock or staging file is made`);
  });
});

test('T-010.3 (e): DELETE-PENDING on the sidecar, its staging file or a lock this writer holds is unverified, refused root-in-run, and the sidecar stays (#109)', async () => {
  const setup = await keptMarker();
  const sidecarPath = join(setup.stationRunDir, STATION_MARKERS_FILE);
  await eachCase([
    ['the sidecar', (path) => path === sidecarPath],
    ['its staging file', (path) => path.startsWith(`${sidecarPath}.`) && path.endsWith('.tmp')],
    ['the lock once held', (path, held) => held && path === `${sidecarPath}.lock`],
  ], async (label, pending) => {
    const r = await markerWhileDeletePending(setup, { lockPendingFor: 0, pending });
    assert.ok(r.outcome instanceof ConvertRefusal && r.outcome.code === 'root-in-run', `${label}: expected root-in-run, got ${r.outcome}`);
    assert.ok(r.outcome.message.includes('DELETE-PENDING'), `${label}: ${r.outcome.message}`);
    assert.deepEqual(r.renamed, [], `${label}: nothing is published`);
    assert.deepEqual(r.inspected, [], `${label}: nothing under $Extend is inspected`);
    assert.deepEqual(readFileSync(sidecarPath), setup.before, `${label}: the sidecar stays`);
    assert.deepEqual(readdirSync(setup.stationRunDir), [STATION_MARKERS_FILE], `${label}: no lock or staging file is left`);
  });
});

/** addStationMarker of 'new' while `spy(op, path)` runs first for each lstat and realpath, and may throw; its outcome and the paths opened. */
async function markerUnderSpy({ run, station }, spy, lockTimeoutMs = 2000) {
  const opened = [];
  const fs = {
    async open(path, flags) {
      opened.push(String(path));
      return open(path, flags);
    },
    rename,
  };
  const outcome = await withFsSpies({ lstat: (path) => spy('lstat', path), realpath: (path) => spy('realpath', path) },
    () => addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'new', createdAt: CREATED_AT, lockTimeoutMs, fs }))
    .then(() => null, (error) => error);
  return { outcome, opened };
}

test('T-010.3: EBADF from realpath of the lock, and EPERM from lstat of <lock>\\resources.jsonl, while another writer\'s lock is removed, are waited out; the lock is made only after a clean check (#116)', async () => {
  await eachCase([
    ['EBADF from realpath of the lock', 'realpath', (lockPath) => lockPath, 'EBADF'],
    ['EPERM from lstat of <lock>\\resources.jsonl', 'lstat', (lockPath) => join(lockPath, 'resources.jsonl'), 'EPERM'],
  ], async (label, failOp, failAt, code) => {
    const setup = await keptMarker();
    const lockPath = join(setup.stationRunDir, `${STATION_MARKERS_FILE}.lock`);
    const at = failAt(lockPath);
    // Another writer's lock is there for the first three checks; each fails on its path, and the third removes it.
    writeFileSync(lockPath, '{"pid":1}\n');
    let failures = 0;
    const { outcome, opened } = await markerUnderSpy(setup, (op, path) => {
      if (op !== failOp || path !== at || failures >= 3) return;
      failures += 1;
      if (failures === 3) rmSync(lockPath);
      throw denied(code, path);
    });
    assert.equal(outcome, null, `${label}: the writer proceeds once the lock path can be inspected, got ${outcome}`);
    assert.equal(failures, 3, `${label}: the path failed three times, so it was checked again after each`);
    assert.equal(opened[0], lockPath, `${label}: the lock is the first file opened, after a clean check`);
    assert.deepEqual((await readStationMarkers(setup.stationRunDir)).map((m) => m.label), ['kept', 'new'], label);
    assert.deepEqual(readdirSync(setup.stationRunDir), [STATION_MARKERS_FILE], `${label}: no lock or staging file is left`);
  });
});

test('T-010.3: EPERM from lstat of <lock>\\resources.jsonl that never clears is refused busy at the deadline; nothing is opened, and the sidecar stays (#116)', async () => {
  const setup = await keptMarker();
  const lockPath = join(setup.stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  const beneath = join(lockPath, 'resources.jsonl');
  let failures = 0;
  const { outcome, opened } = await markerUnderSpy(setup, (op, path) => {
    if (op !== 'lstat' || path !== beneath) return;
    failures += 1;
    throw denied('EPERM', path);
  }, 300);
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'busy', `expected busy, got ${outcome}`);
  assert.ok(outcome.message.includes(lockPath) && /could not inspect .*another writer may be holding or releasing it/.test(outcome.message), outcome.message);
  assert.ok(failures >= 2, `the path was checked again while waiting (${failures})`);
  assert.deepEqual(opened, [], 'nothing is opened, the lock included');
  assert.deepEqual(readFileSync(join(setup.stationRunDir, STATION_MARKERS_FILE)), setup.before, 'the sidecar stays');
  assert.deepEqual(readdirSync(setup.stationRunDir), [STATION_MARKERS_FILE], 'no lock or staging file is made');
});

test('T-010.3 control: EBADF from realpath and EPERM from lstat of a path that is not the lock or directly beneath it are refused root-in-run at once, as before (#116)', async () => {
  const setup = await keptMarker();
  const sidecarPath = join(setup.stationRunDir, STATION_MARKERS_FILE);
  const lockPath = `${sidecarPath}.lock`;
  await eachCase([
    ['EBADF from realpath of the sidecar', 'realpath', sidecarPath, 'EBADF'],
    ['EPERM from lstat of <sidecar>\\resources.jsonl', 'lstat', join(sidecarPath, 'resources.jsonl'), 'EPERM'],
    ['EPERM from lstat of the station run folder\'s resources.jsonl', 'lstat', join(setup.stationRunDir, 'resources.jsonl'), 'EPERM'],
  ], async (label, failOp, at, code) => {
    let failures = 0;
    let lockChecks = 0;
    const { outcome, opened } = await markerUnderSpy(setup, (op, path) => {
      if (op === 'lstat' && path === lockPath) lockChecks += 1;
      if (op !== failOp || path !== at) return;
      failures += 1;
      throw denied(code, path);
    });
    assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', `${label}: expected root-in-run, got ${outcome}`);
    assert.ok(outcome.message.includes(code), `${label}: the refusal names it: ${outcome.message}`);
    assert.ok(failures >= 1, `${label}: the path was inspected`);
    assert.ok(lockChecks <= 1, `${label}: no wait and no second check (${lockChecks})`);
    assert.deepEqual(opened, [], `${label}: nothing is opened`);
    assert.deepEqual(readFileSync(sidecarPath), setup.before, `${label}: the sidecar stays`);
    assert.deepEqual(readdirSync(setup.stationRunDir), [STATION_MARKERS_FILE], `${label}: no lock or staging file is made`);
  });
});

test('T-010.3: an open of the lock that gives EPERM until the deadline, with no lock to read, is refused busy naming both causes: a lock being released, or a folder that denies writes (#116)', async () => {
  const { run, station, stationRunDir, before } = await keptMarker();
  const lockPath = join(stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  let attempts = 0;
  const fs = {
    async open(path, flags) {
      if (String(path) === lockPath) {
        attempts += 1;
        throw Object.assign(new Error(`EPERM: operation not permitted, open '${path}'`), { code: 'EPERM', syscall: 'open', path });
      }
      return open(path, flags);
    },
    rename,
  };
  const outcome = await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'new', createdAt: CREATED_AT, lockTimeoutMs: 300, fs })
    .then(() => null, (error) => error);
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'busy', `expected busy, got ${outcome}`);
  assert.ok(outcome.message.includes(lockPath) && /EPERM/.test(outcome.message), outcome.message);
  assert.ok(/another writer may be releasing it/.test(outcome.message) && /may deny writes/.test(outcome.message), `both causes are named: ${outcome.message}`);
  assert.ok(!/by hand/.test(outcome.message), 'no stale-lock hint while no holder was read');
  assert.ok(attempts >= 2, `the open was retried until the deadline (${attempts})`);
  assert.deepEqual(readFileSync(join(stationRunDir, STATION_MARKERS_FILE)), before, 'the sidecar stays');
  assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], 'no lock or staging file is made');
});

test('T-010.3: a lock whose body another writer replaced while this one wrote is left in place on release', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  const lockPath = join(stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  const fs = {
    async open(path, flags) {
      if (path.endsWith('.tmp')) writeFileSync(lockPath, FOREIGN_LOCK);
      return open(path, flags);
    },
    rename,
  };
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'written', createdAt: CREATED_AT, fs });
  assert.equal(readFileSync(lockPath, 'utf8'), FOREIGN_LOCK, 'the replacement lock is not ours to remove');
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => m.label), ['written']);
});

test('T-010.3: a lock created whose body cannot be written is removed before the error is rethrown', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  const sidecar = readFileSync(join(stationRunDir, STATION_MARKERS_FILE));
  // With the handle's identity known, the part-written lock is ours and is removed.
  const lockPath = join(stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  for (const withStat of [true, false]) {
    const fs = {
      writeFile: writeFileAsync,
      rename,
      async open(path, flags) {
        const handle = await open(path, flags);
        return {
          ...(withStat ? { stat: (options) => handle.stat(options) } : {}),
          writeFile: async (body) => {
            await handle.writeFile(body.slice(0, 5));
            throw failing('ENOSPC');
          },
          close: () => handle.close(),
        };
      },
    };
    await assert.rejects(addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'lost', createdAt: CREATED_AT, fs }), { code: 'ENOSPC' });
    if (withStat) {
      assert.deepEqual(readdirSync(stationRunDir), [STATION_MARKERS_FILE], 'no part-written lock is left');
    } else {
      assert.equal(existsSync(lockPath), true, 'without the handle\'s identity nothing is proven ours, so the lock is left');
      rmSync(lockPath);
    }
    assert.deepEqual(readFileSync(join(stationRunDir, STATION_MARKERS_FILE)), sidecar);
  }
});

test('T-010.3: with no handle identity, an empty decoy lock in place of ours survives a failed lock write', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  const lockPath = join(stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  const fs = {
    writeFile: writeFileAsync,
    rename,
    async open(path, flags) {
      const handle = await open(path, flags);
      return {
        writeFile: async () => {
          await handle.close();
          rmSync(lockPath);
          writeFileSync(lockPath, '');
          throw failing('ENOSPC');
        },
        close: () => handle.close(),
      };
    },
  };
  await assert.rejects(addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'lost', createdAt: CREATED_AT, fs }), { code: 'ENOSPC' });
  assert.equal(existsSync(lockPath), true, 'the empty decoy lock survives');
  assert.equal(readFileSync(lockPath, 'utf8'), '');
});

test('T-010.3: a lock body replaced in place (same file identity) before a write or close failure leaves the foreign lock', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  const lockPath = join(stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  const cases = {
    'the write fails': (handle) => ({
      async writeFile(body) {
        await handle.writeFile(body);
        writeFileSync(lockPath, FOREIGN_LOCK);
        throw failing('EIO');
      },
      close: () => handle.close(),
    }),
    'the close fails': (handle) => ({
      writeFile: (body) => handle.writeFile(body),
      async close() {
        await handle.close().catch(() => {});
        writeFileSync(lockPath, FOREIGN_LOCK);
        throw failing('EIO');
      },
    }),
  };
  for (const [label, wrap] of Object.entries(cases)) {
    let identity = null;
    const fs = {
      rename,
      async open(path, flags) {
        const handle = await open(path, flags);
        if (!path.endsWith('.lock')) return handle;
        identity = await handle.stat({ bigint: true });
        return { stat: (options) => handle.stat(options), ...wrap(handle) };
      },
    };
    await assert.rejects(addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'lost', createdAt: CREATED_AT, fs }), { code: 'EIO' }, label);
    const now = statSync(lockPath, { bigint: true });
    assert.ok(now.ino === identity.ino && now.dev === identity.dev, `${label}: the replacement kept the file identity`);
    assert.equal(readFileSync(lockPath, 'utf8'), FOREIGN_LOCK, `${label}: the foreign body is not ours, so the lock stays`);
    rmSync(lockPath);
  }
});

test('T-010.3: a lock another writer put in place while ours was being written is left alone when our write fails', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'kept', createdAt: CREATED_AT });
  const sidecar = readFileSync(join(stationRunDir, STATION_MARKERS_FILE));
  const lockPath = join(stationRunDir, `${STATION_MARKERS_FILE}.lock`);
  for (const withStat of [true, false]) {
    const fs = {
      writeFile: writeFileAsync,
      rename,
      async open(path, flags) {
        const handle = await open(path, flags);
        return {
          ...(withStat ? { stat: (options) => handle.stat(options) } : {}),
          writeFile: async () => {
            // Windows keeps an open file's name, so close ours before the other writer replaces it.
            await handle.close();
            rmSync(lockPath);
            writeFileSync(lockPath, FOREIGN_LOCK);
            throw failing('ENOSPC');
          },
          close: () => handle.close(),
        };
      },
    };
    await assert.rejects(addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 2, label: 'lost', createdAt: CREATED_AT, fs }), { code: 'ENOSPC' });
    assert.equal(readFileSync(lockPath, 'utf8'), FOREIGN_LOCK, `the other writer's lock stays (stat ${withStat})`);
    assert.deepEqual(readFileSync(join(stationRunDir, STATION_MARKERS_FILE)), sidecar);
    rmSync(lockPath);
  }
});

test('T-010.3: addStationMarker refuses a lockTimeoutMs that is not a finite number of 0 or more, before it writes anything', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  for (const lockTimeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, -1, '100', null]) {
    await refusal(addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'x', createdAt: CREATED_AT, lockTimeoutMs }), 'bad-input');
  }
  assert.equal(existsSync(stationRunDir), false, 'nothing was created');
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'x', createdAt: CREATED_AT, lockTimeoutMs: 0 });
  assert.equal((await readStationMarkers(stationRunDir)).length, 1, 'a timeout of 0 tries once');
});

test('T-010.3: a createdAt naming a day its month does not have is refused on add and on sidecar read', async () => {
  const { run, station, stationRunDir } = await runWithUserEvents();
  const add = (createdAt) => addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1, label: 'x', createdAt });
  for (const bad of ['2031-02-30T00:00:00Z', '2031-02-29T00:00:00Z', '2100-02-29T00:00:00Z', '2031-04-31T00:00:00Z', '2031-13-01T00:00:00Z', '2031-00-10T00:00:00Z', '2031-03-00T00:00:00Z', '2031-03-14T24:00:00Z', '2031-03-14T09:60:00Z', '2031-03-14T09:40:61Z', '2031-03-14T09:40:00+25:00']) {
    await refusal(add(bad), 'bad-input');
  }
  assert.equal(existsSync(stationRunDir), false, 'nothing was created');
  for (const good of ['2032-02-29T00:00:00Z', '2000-02-29T23:59:59.999Z', '2031-12-31T23:59+01:00']) await add(good);
  assert.equal((await readStationMarkers(stationRunDir)).length, 3);

  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  const file = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  file.markers[1].createdAt = '2031-02-30T09:40:00.000Z';
  writeFileSync(sidecarPath, `${JSON.stringify(file, null, 2)}\n`);
  await refusal(readStationMarkers(stationRunDir), 'bad-input');
});

test('T-010.3: markers at one instant stay ties by integer nanoseconds (1.005 ms), so a DETT tag stays before a station marker', async () => {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent);
  const trace = syntheticDettTrace(run.t0Us, { offsetsUs: [1005] });
  Object.assign(trace.events[0], { vi: 'Invented.vi', event: 'User Defined', details: 'invented tag' });
  const station = join(parent, 'station');
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 1.005, label: 'invented station marker', createdAt: CREATED_AT });
  const result = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(trace), visa: injectedVisaSource(run.visaCalls) });
  const rows = markerRows(readTdms(readFileSync(result.tdmsPath))).filter((r) => r.Kind === 'dett-user-event' || r.Kind === 'station-marker');
  assert.deepEqual(rows.map((r) => r.Kind), ['dett-user-event', 'station-marker']);
  assert.equal(rows[0].TimeNs, rows[1].TimeNs, 'one instant');
  assert.equal(rows[1].Time_s, rows[0].Time_s, 'equal instants share the same Time_s');
});

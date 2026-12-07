import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { correlate } from '../src/correlate.mjs';
import { convertRun, injectedDettSource, injectedVisaSource } from '../src/convert.mjs';
import { syntheticDettTrace, syntheticVisaCalls, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { verifyApproval } from './helpers/approvals.mjs';
import { readTdms, tdmsTimeToUnixNs } from './helpers/tdms-read.mjs';
import { workDir } from './helpers/work-dir.mjs';

let work;
before(() => { work = workDir('correlate'); });
after(() => work.remove());

const names = ['ShownRow', 'PrevWrittenRow', 'NextWrittenRow', 'Gap', 'DettCount', 'VisaCount', 'MarkerCount', 'FirstDettRow', 'FirstVisaRow', 'FirstMarkerRow'];
const channel = (tdms, group, name) => tdms.groups.get(group).channels.get(name).values;

async function convertCase(name, offsets, markers, dettOffsets, visaOffsets) {
  const parent = join(work.dir, name);
  const run = await writeSyntheticRun(parent, { frames: false, markers });
  const packets = offsets.map(([ms, written], i) => ({
    frameIndex: i, epochMs: run.startMs + ms, written, file: written ? `invented-${i}.png` : null,
  }));
  writeFileSync(join(run.runDir, 'frames.jsonl'), packets.map((p) => JSON.stringify(p)).join('\n') + '\n');
  const dett = syntheticDettTrace(run.t0Us, { offsetsUs: dettOffsets });
  const visa = syntheticVisaCalls(run.t0Us, { offsetsUs: visaOffsets });
  const result = await convertRun({ runDir: run.runDir, stationRoot: join(parent, 'station'), dett: injectedDettSource(dett), visa: injectedVisaSource(visa) });
  return readTdms(readFileSync(result.tdmsPath));
}

function assertLookup(tdms) {
  const frames = tdms.groups.get('Frames').channels;
  const times = frames.get('Time_s').values;
  const shown = frames.get('ShownRow').values;
  const written = frames.get('Written').values;
  const lookup = (time) => {
    let packet = -1;
    for (let i = 0; i < times.length; i += 1) if (times[i] <= time) packet = i;
    return packet < 0 ? 0 : shown[packet];
  };
  for (const name of ['PrevWrittenRow', 'NextWrittenRow']) {
    for (const row of frames.get(name).values) if (row) assert.equal(lookup(times[row - 1]), row, name);
  }
  const all = [];
  for (const [name, group] of tdms.groups) {
    if (name === 'Uniform') continue;
    const instants = group.channels.get('Time').values.map(tdmsTimeToUnixNs);
    const seconds = group.channels.get('Time_s').values;
    for (let i = 0; i < instants.length; i += 1) all.push({ ns: instants[i], s: seconds[i] });
    if (!['DettEvents', 'VisaCalls', 'Markers'].includes(name)) continue;
    for (let i = 0; i < instants.length; i += 1) {
      let owner = 0;
      const frameNs = frames.get('Time').values.map(tdmsTimeToUnixNs);
      for (let j = 0; j < frameNs.length; j += 1) if (written[j] && frameNs[j] <= instants[i]) owner = j + 1;
      assert.equal(lookup(seconds[i]), owner, `${name} row ${i + 1}`);
    }
  }
  all.sort((a, b) => a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0);
  for (let i = 1; i < all.length; i += 1) {
    if (all[i - 1].ns === all[i].ns) assert.equal(all[i - 1].s, all[i].s);
    else assert.ok(all[i - 1].s < all[i].s);
  }
}

function verifyCase(t, name, tdms, expected) {
  const group = tdms.groups.get('Frames');
  const result = Object.fromEntries(names.map((key) => [key, group.channels.get(key).values]));
  result.interval_median_s = group.properties.interval_median_s;
  assert.deepEqual(result, expected);
  const frameRows = channel(tdms, 'Frames', 'Time').map((time, i) => ({
    timeNs: tdmsTimeToUnixNs(time), written: channel(tdms, 'Frames', 'Written')[i], intervalS: channel(tdms, 'Frames', 'Interval_s')[i],
  }));
  const instants = (groupName) => channel(tdms, groupName, 'Time').map(tdmsTimeToUnixNs);
  assert.deepEqual(correlate(frameRows, instants('DettEvents'), instants('VisaCalls'), instants('Markers')), expected);
  assertLookup(tdms);
  verifyApproval(t, `frames-correlation-${name}`, result);
}

test('correlate is pure and computes an even median without TDMS', () => {
  const frames = [
    { timeNs: 10n, written: true, intervalS: NaN },
    { timeNs: 20n, written: true, intervalS: 1 },
    { timeNs: 30n, written: true, intervalS: 3 },
  ];
  assert.deepEqual(correlate(frames, [9n, 10n, 20n, 31n], [], []), {
    ShownRow: [1, 2, 3], PrevWrittenRow: [0, 1, 2], NextWrittenRow: [2, 3, 0], Gap: [0, 0, 0],
    DettCount: [1, 1, 1], VisaCount: [0, 0, 0], MarkerCount: [0, 0, 0],
    FirstDettRow: [2, 3, 4], FirstVisaRow: [0, 0, 0], FirstMarkerRow: [0, 0, 0], interval_median_s: 2,
  });
  assert.ok(Number.isNaN(frames[0].intervalS));
});

test('T-023: a gap is an interval of more than twice the median, not exactly twice', () => {
  const frames = [NaN, 1, 1, 1, 2, 2.5].map((intervalS, i) => ({ timeNs: BigInt(i * 10), written: true, intervalS }));
  const { Gap, interval_median_s } = correlate(frames, [], [], []);
  assert.equal(interval_median_s, 1);
  assert.deepEqual(Gap, [0, 0, 0, 0, 0, 1]);
});

test('T-023: gaps, ties, unwritten rows and half-open trace windows', async (t) => {
  const tdms = await convertCase('windows', [[0, false], [100, true], [200, true], [200, true], [250, false], [600, true]],
    [{ id: 'm', kind: 'user-marker', label: 'invented', instantMs: 200 }, { id: 'n', kind: 'user-marker', label: 'invented', instantMs: 700 }],
    [-50000, 0, 100000, 200000, 700000], [-50000, 100000, 200000, 600000, 700000]);
  verifyCase(t, 'windows', tdms, {
    ShownRow: [0, 2, 4, 4, 4, 6], PrevWrittenRow: [0, 0, 2, 2, 2, 4], NextWrittenRow: [2, 4, 6, 6, 6, 0],
    Gap: [1, 0, 0, 0, 1, 1], DettCount: [-1, 1, 0, 1, -1, 1], VisaCount: [-1, 1, 0, 1, -1, 2], MarkerCount: [-1, 0, 0, 1, -1, 1],
    FirstDettRow: [0, 3, 0, 4, 0, 5], FirstVisaRow: [0, 2, 0, 3, 0, 4], FirstMarkerRow: [0, 0, 0, 1, 0, 2], interval_median_s: 0.1,
  });
});

for (const [name, offsets, expected] of [
  ['none', [[0, false]], { ShownRow: [0], PrevWrittenRow: [0], NextWrittenRow: [0], Gap: [1], DettCount: [-1], VisaCount: [-1], MarkerCount: [-1], FirstDettRow: [0], FirstVisaRow: [0], FirstMarkerRow: [0], interval_median_s: NaN }],
  ['single', [[0, true]], { ShownRow: [1], PrevWrittenRow: [0], NextWrittenRow: [0], Gap: [0], DettCount: [1], VisaCount: [0], MarkerCount: [0], FirstDettRow: [2], FirstVisaRow: [0], FirstMarkerRow: [0], interval_median_s: NaN }],
]) {
  test(`T-023: ${name} written frames`, async (t) => {
    const tdms = await convertCase(name, offsets, [], [-1000, 1000], []);
    verifyCase(t, name, tdms, expected);
  });
}

test('T-023: frame and marker share the exact nanosecond time key', async (t) => {
  const tdms = await convertCase('boundary', [[166.6669921875, true]],
    [{ id: 'm', kind: 'user-marker', label: 'invented', instantMs: 166.666992 }], [], []);
  assert.deepEqual(channel(tdms, 'Frames', 'Time_s'), [0.166666992]);
  assert.deepEqual(channel(tdms, 'Markers', 'Time_s'), [0.166666992]);
  verifyCase(t, 'boundary', tdms, {
    ShownRow: [1], PrevWrittenRow: [0], NextWrittenRow: [0], Gap: [0], DettCount: [0], VisaCount: [0], MarkerCount: [1],
    FirstDettRow: [0], FirstVisaRow: [0], FirstMarkerRow: [1], interval_median_s: NaN,
  });
});

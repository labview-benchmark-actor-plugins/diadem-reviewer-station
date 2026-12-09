// The Uniform group (src/uniform.mjs) on synthetic runs: T-011 (DRS-REQ-011), T-012 (DRS-REQ-012) and the group's
// size limit. Every expected value is computed here from the run's own input files or offsets, in integer µs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { convertRun, ConvertRefusal, injectedDettSource, injectedVisaSource } from '../src/convert.mjs';
import { writeSyntheticRun } from '../src/synthetic-run.mjs';
import { MIB, UniformLimitError, uniformGroup } from '../src/uniform.mjs';
import { readTdms, tdmsTimeToUnixNs } from './helpers/tdms-read.mjs';
import { workDir } from './helpers/work-dir.mjs';

let work;
before(() => {
  work = workDir('uniform');
});
after(() => work.remove());

let counter = 0;
async function convertSynthetic(options = {}, convertOptions = {}) {
  counter += 1;
  const parent = join(work.dir, `case-${counter}`);
  const run = await writeSyntheticRun(parent, options);
  const result = await convertRun({
    runDir: run.runDir,
    stationRoot: join(parent, 'station'),
    dett: injectedDettSource(run.dettTrace),
    visa: injectedVisaSource(run.visaCalls),
    ...convertOptions,
  });
  return { run, tdms: readTdms(readFileSync(result.tdmsPath)) };
}

const jsonl = (path) => readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const sum = (values, from = 0, to = values.length) => values.slice(from, to).reduce((a, b) => a + b, 0);
const lowerFirst = (text) => text[0].toLowerCase() + text.slice(1);

/** The 0.1 s grid of ADR-0010 on samples [{ us, v }] in time order: interpolation, NaN outside and in gaps over 0.5 s. */
function expectedGrid(samples, startUs, points) {
  const finite = samples.filter((s) => Number.isFinite(s.v));
  return Array.from({ length: points }, (_, k) => {
    const g = startUs + k * 100_000;
    const on = finite.filter((s) => s.us === g);
    if (on.length > 0) return on.at(-1).v;
    const a = finite.filter((s) => s.us < g).at(-1);
    const b = finite.find((s) => s.us > g);
    if (!a || !b || b.us - a.us > 500_000) return Number.NaN;
    return a.v + ((b.v - a.v) * (g - a.us)) / (b.us - a.us);
  });
}

// Resource samples, ms after T0 (whole ms on LBA's axis, so 0.5 ms before T0's fraction): irregular, one on the grid
// point 0.3 s, and a gap of 720 ms. GPU samples: a gap of exactly 500 ms (interpolated) and one of 650 ms (NaN).
const RESOURCES_AT_MS = [-130, -20, 75, 190, 300.5, 380, 1100, 1180, 1290, 1400];
const GPU_AT_MS = [-40, 60, 170, 230, 340, 455, 955, 1050, 1700];

test('T-011: each CPU, RAM, disk and GPU curve on a 0.1 s grid, NaN in gaps over 0.5 s, with its waveform properties', async () => {
  const { run, tdms } = await convertSynthetic({ resources: { atMs: RESOURCES_AT_MS }, gpu: { atMs: GPU_AT_MS }, dett: false, visa: false });
  const uniform = tdms.groups.get('Uniform');
  const t0Ns = run.t0Us * 1000n;
  const usOf = (ms) => Math.round((ms - run.startMs) * 1000);

  // Criterion 3: the grid starts at the multiple of 0.1 s at or before the first sample, -0.1305 s.
  const startUs = -200_000;
  const points = 19; // -0.2 s to 1.6 s: the last sample is the GPU's at 1.6995 s.
  const resources = jsonl(join(run.runDir, 'resources.jsonl'));
  const gpu = jsonl(join(run.runDir, 'gpu.jsonl'));
  const expectedNames = [
    'CpuPct', 'RamMb', 'DiskPct', 'Disk0WriteMBs', 'Disk0ReadMBs', 'Disk1WriteMBs', 'Disk1ReadMBs',
    ...[0, 1].flatMap((i) => ['UtilizationPct', 'MemoryUsedMb', 'PowerW', 'TemperatureC', 'MemoryTotalMb'].map((f) => `Gpu${i}${f}`)),
  ];
  assert.deepEqual([...uniform.channels.keys()], expectedNames, 'no Counter_ channel: counters are not CPU, RAM, disk or GPU curves');

  for (const [name, channel] of uniform.channels) {
    const p = channel.properties;
    assert.equal(channel.type, 'float64', name);
    assert.equal(p.wf_increment, 0.1, name);
    assert.equal(p.wf_start_offset, 0, name);
    assert.equal(p.drs_t0_offset_s, -0.2, name);
    assert.equal(tdmsTimeToUnixNs(p.wf_start_time), t0Ns + BigInt(startUs) * 1000n, `${name}: wf_start_time is the first point's instant`);
    assert.equal(p.wf_samples, points, name);
    assert.equal(channel.values.length, points, name);

    // Criteria 1 and 2: the values, from the input files.
    let read;
    if (p.source_group === 'Resources') {
      const field = { CpuPct: 'cpuPct', RamMb: 'ramMb', DiskPct: 'diskPct' }[name];
      const disk = /^Disk\d+(Write|Read)MBs$/.exec(name);
      read = (s) => (field ? s[field] : s.disks.find((d) => d.name === p.disk_name)[`${lowerFirst(disk[1])}MBs`]);
    } else {
      const [, index, suffix] = /^Gpu(\d+)(\w+)$/.exec(name);
      read = (s) => s.gpus.find((g) => g.index === Number(index))[lowerFirst(suffix)];
    }
    const source = p.source_group === 'Resources' ? resources : gpu;
    const samples = source.map((s) => ({ us: usOf(s.ms), v: typeof read(s) === 'number' ? read(s) : Number.NaN }));
    const finite = samples.map((s) => s.v).filter(Number.isFinite);
    const range = Math.max(...finite) - Math.min(...finite);
    expectedGrid(samples, startUs, points).forEach((want, k) => {
      const got = channel.values[k];
      if (Number.isNaN(want)) assert.ok(Number.isNaN(got), `${name}[${k}] is NaN, got ${got}`);
      else assert.ok(Math.abs(got - want) <= 1e-9 * range, `${name}[${k}]: ${got} vs ${want}`);
    });
  }

  // Hand-checked points of CpuPct (10, 11, 12, 13, 14, 15, 16, 10, 11, 12 at the resource samples).
  const cpu = uniform.channels.get('CpuPct').values;
  assert.ok(Number.isNaN(cpu[0]), '-0.2 s is before the first sample');
  assert.ok(Math.abs(cpu[1] - (10 + 30.5 / 110)) < 1e-9, '-0.1 s between -0.1305 s and -0.0205 s');
  assert.equal(cpu[5], 14, '0.3 s is on a sample');
  for (let k = 6; k <= 12; k += 1) assert.ok(Number.isNaN(cpu[k]), `${(k - 2) / 10} s is inside the 0.72 s gap`);
  assert.ok(Math.abs(cpu[13] - (16 - 6 * 0.5 / 80)) < 1e-9, '1.1 s just after the gap');
  assert.ok(Number.isNaN(cpu[16]), '1.4 s is after the last sample');
  const util = uniform.channels.get('Gpu0UtilizationPct').values;
  assert.ok(Number.isFinite(util[7]) && Number.isFinite(util[11]), 'a gap of exactly 0.5 s is interpolated');
  assert.ok([13, 14, 15, 16, 17, 18].every((k) => Number.isNaN(util[k])), 'a gap of 0.65 s, to the last sample at 1.6995 s, is NaN');

  // Criterion 5: the raw samples stay as they were, one row each.
  const raw = (group, channel) => tdms.groups.get(group).channels.get(channel).values;
  assert.deepEqual(raw('Resources', 'Time_s'), run.expected.Resources);
  assert.deepEqual(raw('Resources', 'CpuPct'), resources.map((s) => s.cpuPct));
  assert.deepEqual(raw('Resources', 'RamMb'), resources.map((s) => s.ramMb));
  assert.deepEqual(raw('Gpu', 'Time_s'), run.expected.Gpu);
  assert.deepEqual(raw('Gpu', 'Gpu1UtilizationPct'), gpu.map((s) => s.gpus[1].utilizationPct));
  assert.deepEqual(raw('Gpu', 'Gpu0PowerW'), gpu.map((s) => s.gpus[0].powerW ?? Number.NaN));

  assert.deepEqual([uniform.properties.drs_t0_offset_s, uniform.properties.grid_points], [-0.2, points]);
});

// DETT events at these µs after T0: the first on the grid start, others on bin starts, inside bins, on the start of a
// 0.1 s interval and two on one stamp. Event types run 25, 27, 28, 26 (src/synthetic-run.mjs).
const DETT_US = [-300_000, -249_001, -249_000, 0, 999, 1_000, 99_999, 100_000, 123_456, 123_456, 1_000_000, 1_999_999];
const VISA_US = [-100_000, 0, 1, 50_000, 1_500_000];

test('T-012: DETT events, per type, and NI I/O Trace calls in 1 ms bins with their waveform properties and sums', async () => {
  const { run, tdms } = await convertSynthetic({ resources: false, gpu: false, dett: { offsetsUs: DETT_US }, visa: { offsetsUs: VISA_US } });
  const uniform = tdms.groups.get('Uniform');
  const types = run.dettTrace.events.map((e) => e.eventType);
  assert.deepEqual([...uniform.channels.keys()], ['DettEventsPerMs', 'DettEventsPerMs_Type25', 'DettEventsPerMs_Type26', 'DettEventsPerMs_Type27', 'DettEventsPerMs_Type28', 'VisaCallsPerMs']);
  const startUs = -300_000;
  const points = 23; // -0.3 s to 1.9 s, the interval of the last event at 1.999999 s
  const bins = points * 100;
  const binOf = (us) => Math.floor((us - startUs) / 1000);
  const counted = {
    DettEventsPerMs: DETT_US,
    VisaCallsPerMs: VISA_US,
    ...Object.fromEntries([25, 26, 27, 28].map((t) => [`DettEventsPerMs_Type${t}`, DETT_US.filter((_, i) => types[i] === t)])),
  };

  for (const [name, channel] of uniform.channels) {
    const p = channel.properties;
    // Criterion 1: waveform properties.
    assert.equal(channel.type, 'int32', name);
    assert.equal(p.wf_increment, 0.001, name);
    assert.equal(p.wf_start_offset, 0, name);
    assert.equal(p.drs_t0_offset_s, -0.3, name);
    assert.equal(tdmsTimeToUnixNs(p.wf_start_time), run.t0Us * 1000n + BigInt(startUs) * 1000n, name);
    assert.equal(p.wf_samples, bins, name);
    assert.equal(channel.values.length, bins, name);
    if (name.includes('_Type')) assert.equal(p.dett_event_type, Number(name.slice(-2)), name);

    // Criterion 3: the channel sums to its events; an event on a bin's start counts in that bin.
    const stamps = counted[name];
    assert.equal(sum(channel.values), stamps.length, name);
    const want = new Array(bins).fill(0);
    for (const us of stamps) want[binOf(us)] += 1;
    assert.deepEqual(channel.values, want, name);

    // Criterion 2: each 100 bins sum to the events of the matching 0.1 s interval.
    for (let k = 0; k < points; k += 1) {
      const from = startUs + k * 100_000;
      const inInterval = stamps.filter((us) => us >= from && us < from + 100_000).length;
      assert.equal(sum(channel.values, k * 100, (k + 1) * 100), inInterval, `${name} interval ${k}`);
    }
  }
  const all = uniform.channels.get('DettEventsPerMs').values;
  assert.equal(all[0], 1, 'the event on the grid start is in bin 0');
  assert.deepEqual([all[50], all[51]], [1, 1], '-249.001 ms in bin 50, -249.000 ms on the start of bin 51');
  assert.deepEqual([all[300], all[301]], [2, 1], 'T0 and 0.999 ms in bin 300, 1 ms on the start of bin 301');
  assert.deepEqual([all[399], all[400]], [1, 1], '99.999 ms in bin 399, 100 ms on the start of bin 400 (interval 4)');
  assert.equal(all[423], 2, 'two events on one stamp');
  const visa = uniform.channels.get('VisaCallsPerMs').values;
  assert.deepEqual([visa[200], visa[300]], [1, 2], 'the calls at 0 and 1 µs share bin 300');
});

test('T-012.2: with curves and events, the bins start with the 0.1 s grid and 100 bins make one grid point', async () => {
  const { tdms } = await convertSynthetic();
  const uniform = tdms.groups.get('Uniform');
  const curve = uniform.channels.get('CpuPct').properties;
  const rate = uniform.channels.get('DettEventsPerMs').properties;
  assert.equal(curve.drs_t0_offset_s, -0.5, 'the first DETT event, at -0.5 s, is the earliest instant');
  assert.equal(rate.drs_t0_offset_s, curve.drs_t0_offset_s);
  assert.deepEqual(rate.wf_start_time, curve.wf_start_time);
  assert.equal(rate.wf_samples, 100 * curve.wf_samples);
  for (const [name, channel] of uniform.channels) {
    assert.equal(channel.properties.wf_start_offset, 0, name);
    assert.equal(channel.properties.drs_t0_offset_s, -0.5, name);
    assert.equal(channel.properties.wf_samples, channel.values.length, name);
  }
  assert.equal(sum(uniform.channels.get('DettEventsPerMs').values), 8);
  assert.equal(sum(uniform.channels.get('VisaCallsPerMs').values), 3);
});

test('a run with no samples, events or calls has an empty Uniform group; absent inputs give no channels', async () => {
  const none = await convertSynthetic({ resources: false, gpu: false, dett: false, visa: false });
  assert.equal(none.tdms.groups.get('Uniform').channels.size, 0);
  assert.equal(none.tdms.groups.get('Uniform').properties.grid_points, 0);
  const dettOnly = await convertSynthetic({ resources: false, gpu: false, visa: false });
  assert.deepEqual([...dettOnly.tdms.groups.get('Uniform').channels.keys()], ['DettEventsPerMs', 'DettEventsPerMs_Type25', 'DettEventsPerMs_Type26', 'DettEventsPerMs_Type27', 'DettEventsPerMs_Type28']);
});

test('a Uniform group over its limit is refused before it is built, naming the span, the limit and the remedy', async () => {
  const refused = async (promise) => {
    await assert.rejects(promise, (error) => {
      assert.ok(error instanceof ConvertRefusal, String(error));
      assert.equal(error.code, 'uniform-limit');
      assert.match(error.message, /the Uniform group would hold .* MiB: \d+ points of 0\.1 s from .* the limit is .* MiB .*--uniform-max-mib/);
      return true;
    });
  };
  // A trace three days after the capture would need gigabytes of bins.
  await refused(convertSynthetic({ dett: { offsetsUs: [0, 3 * 86_400 * 1_000_000] } }));
  await refused(convertSynthetic({}, { uniformMaxMib: 0.01 }));
  // Ten minutes of bins, about 10 MiB: refused under a 5 MiB limit, written under a raised one.
  const tenMinutes = { dett: { offsetsUs: [0, 600 * 1_000_000] } };
  await refused(convertSynthetic(tenMinutes, { uniformMaxMib: 5 }));
  const raised = await convertSynthetic(tenMinutes, { uniformMaxMib: 64 });
  assert.equal(raised.tdms.groups.get('Uniform').channels.get('DettEventsPerMs').values.length, 6003 * 100, '-0.2 s to 600 s');
});

// Groups in the converter's shape for uniformGroup itself: Time in BigInt Unix ns, at `ns` after T0.
const T0_NS = 1_000_000_000_000_000_000n;
const timeChannel = (ns) => ({ name: 'Time', type: 'timestamp', values: ns.map((n) => T0_NS + n) });
const cpuOnly = (ns) => ({ name: 'Resources', channels: [timeChannel(ns), { name: 'CpuPct', type: 'float64', values: ns.map((_, i) => i + 1), properties: {} }] });
const dettAt = (ns) => ({ name: 'DettEvents', channels: [timeChannel(ns), { name: 'EventType', type: 'int32', values: ns.map(() => 25) }] });
// A limit of Infinity MiB is the largest whole number of bytes, so no grid is limited by its size.
const build = (inputs, maxMib) => uniformGroup({
  t0Ns: T0_NS, resources: null, gpu: null, dett: null, visa: null, ...inputs,
  maxBytes: maxMib === Infinity ? Number.MAX_SAFE_INTEGER : Math.floor(maxMib * MIB),
});
const refusedFor = (reason) => (error) => {
  assert.ok(error instanceof UniformLimitError, String(error));
  assert.equal(error.reason, reason, error.message);
  return true;
};

// 24.9 days: 21,500,001 points of 0.1 s, so 2,150,000,100 bins of 1 ms, more than an int32, and 164 MiB for one curve.
const LONG_NS = 2_150_000_000n * 1_000_000n;

test('a curve-only run with more 1 ms bins than an int32 is limited by its size alone, which --uniform-max-mib raises', async () => {
  assert.throws(() => build({ resources: cpuOnly([0n, LONG_NS]) }, 100), refusedFor('uniform-size'));
  const group = build({ resources: cpuOnly([0n, LONG_NS]) }, 200);
  const cpu = group.channels.find((c) => c.name === 'CpuPct');
  assert.equal(cpu.values.length, 21_500_001);
  assert.equal(cpu.properties.wf_samples.value, 21_500_001);
  assert.deepEqual([cpu.values[0], cpu.values.at(-1)], [1, 2]);
  assert.ok(Number.isNaN(cpu.values[1]), 'the gap between the two samples is NaN');

  // With event-rate channels the bins are allocated, so the int32 cap holds whatever the limit.
  assert.throws(() => build({ resources: cpuOnly([0n, LONG_NS]), dett: dettAt([0n]) }, Infinity), refusedFor('uniform-bins'));

  // Through the converter (three curves, 492 MiB): refused under a lower limit, naming the remedy.
  await assert.rejects(convertSynthetic({ gpu: false, dett: false, visa: false, resources: { atMs: [0, 2_150_000_000], disks: [], counters: [] } }, { uniformMaxMib: 100 }), (error) => {
    assert.ok(error instanceof ConvertRefusal && error.code === 'uniform-limit' && error.reason === 'uniform-size', String(error));
    assert.match(error.message, /--uniform-max-mib/);
    return true;
  });
});

test('a grid of 2^53 ns or more, or of more than 2^31 - 1 points, is refused whatever the limit', () => {
  const pointNs = 100_000_000n;
  assert.throws(() => build({ resources: cpuOnly([0n, 2n ** 53n]) }, Infinity), refusedFor('uniform-span'));
  // The longest grid under 2^53 ns passes that check and meets the size limit instead.
  assert.throws(() => build({ resources: cpuOnly([0n, 90_071_991n * pointNs]) }, 512), refusedFor('uniform-size'));
  assert.throws(() => build({ resources: cpuOnly([0n, BigInt(2 ** 31 - 1) * pointNs]) }, Infinity), refusedFor('uniform-points'));
  assert.throws(() => build({ dett: dettAt([0n, 2n ** 53n]) }, Infinity), refusedFor('uniform-span'), 'events only');
});

test('a group with instants but no channels holds 0 bytes, and a limit that is not a whole number of bytes is refused', () => {
  const timeOnly = { name: 'Gpu', channels: [timeChannel([0n, 10_000_000_000n])] };
  const group = build({ gpu: timeOnly }, 1 / MIB);
  assert.deepEqual([group.channels.length, group.properties.grid_points.value, group.properties.drs_t0_offset_s], [0, 101, 0]);
  assert.throws(() => build({ gpu: timeOnly }, Number.NaN), RangeError);
  assert.throws(() => build({ resources: cpuOnly([0n, 1n]) }, Number.NaN), RangeError);
  assert.throws(() => build({ gpu: { name: 'Gpu', channels: [timeChannel([0n, 2n ** 53n])] } }, Infinity), refusedFor('uniform-span'), 'no channels, still exact');
});
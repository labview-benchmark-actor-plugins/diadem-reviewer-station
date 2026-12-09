// The converter (src/convert.mjs) on synthetic runs (src/synthetic-run.mjs): T-005 criteria 1 to 4 (DRS-REQ-005),
// T-007 (DRS-REQ-007), T-013 (DRS-REQ-013), its refusals and the drs-convert command line.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { convertRun, ConvertRefusal, GROUP_NAMES, INPUT_NAMES, injectedDettSource, injectedVisaSource, RUN_SCHEMA } from '../src/convert.mjs';
import { syntheticDettTrace, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { verifyApproval } from './helpers/approvals.mjs';
import { readTdms, tdmsTimeToUnixNs } from './helpers/tdms-read.mjs';
import { expectedSourceDigest } from './helpers/source-digest.mjs';
import { workDir } from './helpers/work-dir.mjs';
import { TRACE_NAME, verifiedPublicTrace } from './lba-public-trace.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'bin', 'drs-convert.mjs');
const TIMED_GROUPS = GROUP_NAMES.filter((name) => name !== 'Uniform');

let work;
before(() => {
  work = workDir('convert');
});
after(() => work.remove());

let counter = 0;
const nextDir = () => {
  counter += 1;
  return join(work.dir, `case-${counter}`);
};

/** Write a synthetic run, convert it with its decoded DETT trace and NI I/O Trace calls, and read run.tdms back. */
async function convertSynthetic(options = {}, { dett, visa } = {}) {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent, options);
  const result = await convertRun({
    runDir: run.runDir,
    stationRoot: join(parent, 'station'),
    dett: dett ?? injectedDettSource(run.dettTrace),
    visa: visa ?? injectedVisaSource(run.visaCalls),
  });
  return { run, result, tdms: readTdms(readFileSync(result.tdmsPath)) };
}

function approvalTdms(tdms, run) {
  const slash = (path) => path.replaceAll('\\', '/');
  const workPath = slash(work.dir);
  const casePath = slash(dirname(dirname(run.runDir)));
  const runPath = slash(run.runDir);
  assert.ok(casePath.startsWith(`${workPath}/`));
  const caseName = casePath.slice(workPath.length + 1);
  assert.match(caseName, /^case-\d+$/);
  assert.equal(runPath, `${casePath}/captures/${run.runName}`);
  assert.equal(slash(tdms.properties.lba_run_dir), runPath);
  assert.equal(tdms.properties.lba_run, run.runName);
  assert.equal(tdms.properties.name, run.runName);
  const relativePath = runPath.slice(workPath.length)
    .replace(`/${caseName}/`, '/<case>/')
    .replace(`/${run.runName}`, '/run-<uuid>');
  return {
    ...tdms,
    properties: {
      ...tdms.properties,
      lba_run_dir: `<work>${relativePath}`,
      lba_run: 'run-<uuid>',
      name: 'run-<uuid>',
    },
  };
}

const channelValues = (tdms, group, channel) => tdms.groups.get(group).channels.get(channel).values;

async function refusal(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ConvertRefusal, String(error));
    assert.equal(error.code, code, error.message);
    return true;
  });
}

// ---- T-005: the layout diadem-reviewer-station/run@1 (DRS-REQ-005 criteria 1 to 4) ----

test('T-005.1: run.tdms holds the seven groups and drs_schema', async (t) => {
  const { run, result, tdms } = await convertSynthetic();
  assert.equal(result.tdmsPath, join(dirname(dirname(run.runDir)), 'station', run.runName, 'run.tdms'));
  assert.deepEqual([...tdms.groups.keys()], ['Frames', 'Resources', 'Gpu', 'DettEvents', 'VisaCalls', 'Markers', 'Uniform']);
  assert.equal(tdms.properties.drs_schema, RUN_SCHEMA);
  assert.equal(RUN_SCHEMA, 'diadem-reviewer-station/run@1');
  await verifyApproval(t, 'convert-default', approvalTdms(tdms, run));
});

test('T-005.2: every group but Uniform has float64 Time_s and timestamp Time as long as its channels, Time_s never decreasing', async () => {
  const { tdms } = await convertSynthetic();
  const expectedChannels = {
    Frames: ['FrameIndex', 'Stream', 'Written', 'ArrivalTimed', 'Interval_s', 'Image', 'ShownRow', 'PrevWrittenRow', 'NextWrittenRow', 'Gap', 'DettCount', 'VisaCount', 'MarkerCount', 'FirstDettRow', 'FirstVisaRow', 'FirstMarkerRow'],
    Resources: ['CpuPct', 'RamMb', 'DiskPct', 'Disk0WriteMBs', 'Disk0ReadMBs', 'Disk1WriteMBs', 'Disk1ReadMBs', 'Counter_handles', 'Counter_threads'],
    Gpu: ['Gpu0UtilizationPct', 'Gpu0MemoryUsedMb', 'Gpu0PowerW', 'Gpu0TemperatureC', 'Gpu0MemoryTotalMb', 'Gpu1UtilizationPct'],
    DettEvents: ['Index', 'EventType', 'EvtSubType', 'ThreadID', 'CallChainID', 'CpuId', 'VI', 'Event', 'Details'],
    VisaCalls: ['Duration_s', 'StatusCode', 'ProcessId', 'ThreadId', 'Call', 'Type', 'StatusName'],
    Markers: ['Id', 'Kind', 'Label', 'FrameIndex'],
  };
  for (const name of TIMED_GROUPS) {
    const { channels } = tdms.groups.get(name);
    const names = [...channels.keys()];
    assert.deepEqual(names.slice(0, 2), ['Time_s', 'Time'], name);
    for (const c of expectedChannels[name]) assert.ok(channels.has(c), `${name}/${c}`);
    assert.equal(channels.get('Time_s').type, 'float64');
    assert.equal(channels.get('Time').type, 'timestamp');
    const length = channels.get('Time_s').values.length;
    assert.ok(length > 0, `${name} has rows`);
    for (const [c, channel] of channels) assert.equal(channel.values.length, length, `${name}/${c}`);
    const times = channels.get('Time_s').values;
    for (let i = 1; i < times.length; i += 1) assert.ok(times[i] >= times[i - 1], `${name} Time_s at ${i}`);
  }
  assert.deepEqual([...tdms.groups.get('Frames').channels.keys()].slice(2), expectedChannels.Frames);
  assert.equal(channelValues(tdms, 'Frames', 'ShownRow')[6], 6);
  assert.equal(channelValues(tdms, 'Frames', 'DettCount')[6], -1);
  assert.ok(Number.isFinite(tdms.groups.get('Frames').properties.interval_median_s));
  assert.deepEqual(channelValues(tdms, 'Resources', 'Disk0WriteMBs').length, 30);
  assert.equal(tdms.groups.get('Resources').channels.get('Disk0WriteMBs').properties.disk_name, 'Invented Disk 0');
  assert.equal(tdms.groups.get('Gpu').channels.get('Gpu1UtilizationPct').properties.gpu_name, 'Invented GPU Beta');
  const cpuId = tdms.groups.get('DettEvents').channels.get('CpuId');
  assert.ok(cpuId.values.every((v) => v === -1), 'CpuId is -1 while the trace does not give it');
  assert.match(cpuId.properties.description, /-1 = unknown/);
});

test('T-005.2: Frames keeps every packet, written or not, with Interval_s to the previous written frame', async () => {
  const { tdms } = await convertSynthetic();
  const frames = (c) => channelValues(tdms, 'Frames', c);
  assert.deepEqual(frames('FrameIndex'), Array.from({ length: 24 }, (_, i) => i + 1));
  assert.equal(frames('Written')[6], 0);
  assert.equal(frames('Image')[6], '');
  assert.equal(frames('Image')[7], 'frame-00008.png');
  const time = frames('Time_s');
  assert.ok(Number.isNaN(frames('Interval_s')[0]));
  assert.ok(Math.abs(frames('Interval_s')[7] - (time[7] - time[5])) < 1e-12, 'frame 8 counts from frame 6, the last written');
  assert.deepEqual(new Set(frames('Stream')), new Set([0, 1]));
  assert.deepEqual(new Set(frames('ArrivalTimed')), new Set([0]), 'recorder clock');
  const group = tdms.groups.get('Frames').properties;
  assert.deepEqual([group.frame_count, group.written_count, group.stream_count], [24, 23, 2]);
});

test('T-005.2: equal times keep their source order (stable sort), and unsorted input is put in time order', async (t) => {
  const { run, tdms } = await convertSynthetic({ dett: { offsetsUs: [300, 100, 200, 100, 100] } });
  assert.deepEqual(channelValues(tdms, 'DettEvents', 'Index'), [1, 3, 4, 2, 0]);
  assert.deepEqual(channelValues(tdms, 'DettEvents', 'Time_s'), [1e-4, 1e-4, 1e-4, 2e-4, 3e-4]);
  await verifyApproval(t, 'convert-stable-sort', approvalTdms(tdms, run));
});

test('T-005.3: every Uniform channel is a waveform with no Time_s or Time', async () => {
  const { tdms } = await convertSynthetic();
  const uniform = tdms.groups.get('Uniform');
  assert.ok(uniform, 'Uniform is written');
  assert.ok(uniform.channels.size > 0, 'the synthetic run gives Uniform curves and event-rate channels');
  for (const [name, channel] of uniform.channels) {
    assert.ok(!['Time_s', 'Time'].includes(name), name);
    for (const p of ['wf_start_offset', 'wf_start_time', 'wf_increment', 'wf_samples']) assert.ok(p in channel.properties, `${name} ${p}`);
  }
});

test('T-005.4: the root holds the properties of ADR-0002 and ADR-0009', async () => {
  const { run, tdms } = await convertSynthetic();
  const root = tdms.properties;
  const adr0002 = ['drs_schema', 'lba_run', 'lba_run_dir', 'source_digest', 't0_utc', 't0_unix_ms', 'utc_offset_minutes', 'utc_offset_source', 'reference_clock', 'frame_clock', 'absent_inputs'];
  const adr0009 = ['lba_run', 't0_utc', 'duration_s', 'frame_clock', 'frame_count', 'dett_event_count', 'visa_call_count', 'marker_count', 'absent_inputs', 'utc_offset_source', 'workload', 'plane', 'source'];
  for (const name of [...adr0002, ...adr0009]) assert.ok(name in root, name);
  assert.equal(root.lba_run, run.runName);
  assert.equal(root.lba_run_dir, run.runDir);
  assert.equal(root.source_digest, await expectedSourceDigest(run.runDir));
  assert.equal(root.frame_clock, 'recorder');
  assert.deepEqual([root.frame_count, root.dett_event_count, root.visa_call_count, root.marker_count], [24, 8, 3, 3]);
  assert.equal(root.duration_s, Math.round(run.expected.Frames.at(-1) * 1e9) / 1e9);
  assert.deepEqual([root.workload, root.plane, root.source], ['labview-launch', 'WIN', 'ffmpeg-gdigrab']);
  assert.equal(root.absent_inputs, 'dett-txt', 'every input but the DETT .txt export (#12) is there');
});

test('T-005.4: a run without traces, GPU or resources names them in absent_inputs, and its groups stay in the layout', async (t) => {
  const { run, tdms } = await convertSynthetic({ dett: false, visa: false, gpu: false, resources: false });
  assert.equal(tdms.properties.absent_inputs, 'resources.jsonl, gpu.jsonl, dett-det, dett-txt, iotrace-export');
  for (const name of INPUT_NAMES.filter((n) => n !== 'frames.jsonl')) assert.ok(tdms.properties.absent_inputs.includes(name), name);
  for (const name of ['Resources', 'Gpu', 'DettEvents', 'VisaCalls']) {
    const group = tdms.groups.get(name);
    assert.deepEqual([...group.channels.keys()].slice(0, 2), ['Time_s', 'Time'], name);
    assert.equal(group.channels.get('Time_s').values.length, 0, name);
    assert.ok(Number.isNaN(group.properties.span_first_s), name);
  }
  assert.deepEqual([tdms.properties.dett_event_count, tdms.properties.visa_call_count], [0, 0]);
  for (const name of ['DettCount', 'VisaCount']) {
    assert.deepEqual(channelValues(tdms, 'Frames', name), channelValues(tdms, 'Frames', 'Written').map((written) => written ? 0 : -1));
  }
  for (const name of ['FirstDettRow', 'FirstVisaRow']) assert.ok(channelValues(tdms, 'Frames', name).every((row) => row === 0));
  const noFrames = await convertSynthetic({ frames: false });
  assert.equal(noFrames.tdms.properties.absent_inputs, 'frames.jsonl, dett-txt');
  assert.equal(noFrames.tdms.properties.frame_clock, '');
  await t.test('approval: absent inputs', (subtest) => verifyApproval(subtest, 'convert-absent-inputs', approvalTdms(tdms, run)));
  await t.test('approval: no frames', (subtest) => verifyApproval(subtest, 'convert-no-frames', approvalTdms(noFrames.tdms, noFrames.run)));
});

// ---- T-007: the shared time axis (DRS-REQ-007) ----

test('T-007.1: every Time_s is within 1e-7 s of its known instant', async () => {
  const { run, tdms } = await convertSynthetic();
  for (const name of TIMED_GROUPS) {
    const times = channelValues(tdms, name, 'Time_s');
    assert.equal(times.length, run.expected[name].length, name);
    times.forEach((t, i) => assert.ok(Math.abs(t - run.expected[name][i]) <= 1e-7, `${name}[${i}]: ${t} vs ${run.expected[name][i]}`));
  }
});

test('T-007.2: a DETT event 1 µs after T0 has Time_s 1e-6 within 1e-9 s', async () => {
  const { tdms } = await convertSynthetic();
  const times = channelValues(tdms, 'DettEvents', 'Time_s');
  const at = times.findIndex((t) => t > 0);
  assert.ok(Math.abs(times[at] - 1e-6) <= 1e-9, String(times[at]));
  assert.equal(channelValues(tdms, 'DettEvents', 'Index')[at], 2);
});

test('T-007.3: each Time is T0 plus its Time_s within 1 µs; the root holds t0_utc, t0_unix_ms and reference_clock DETT', async () => {
  const { run, tdms } = await convertSynthetic();
  const t0Ns = run.t0Us * 1000n;
  assert.equal(tdmsTimeToUnixNs(tdms.properties.t0_utc), t0Ns);
  assert.equal(tdms.properties.t0_unix_ms, run.startMs);
  assert.equal(tdms.properties.reference_clock, 'DETT');
  for (const name of TIMED_GROUPS) {
    const seconds = channelValues(tdms, name, 'Time_s');
    channelValues(tdms, name, 'Time').forEach((stamp, i) => {
      const diffNs = Number(tdmsTimeToUnixNs(stamp) - t0Ns) - seconds[i] * 1e9;
      assert.ok(Math.abs(diffNs) <= 1000, `${name}[${i}] is ${diffNs} ns off`);
    });
  }
});

test('T-007.4: an offset added to all stamps of one input stays on the axis', async (t) => {
  const plain = await convertSynthetic({ runId: '00000000-0000-4000-8000-000000000001' });
  const shifted = await convertSynthetic({ runId: '00000000-0000-4000-8000-000000000002', resources: { offsetMs: 250 } });
  const a = channelValues(plain.tdms, 'Resources', 'Time_s');
  const b = channelValues(shifted.tdms, 'Resources', 'Time_s');
  b.forEach((t, i) => {
    assert.ok(Math.abs(t - shifted.run.expected.Resources[i]) <= 1e-7, `Resources[${i}]`);
    assert.ok(Math.abs(t - a[i] - 0.25) <= 1e-7, `Resources[${i}] keeps its 0.25 s offset`);
  });
  for (const name of TIMED_GROUPS.filter((n) => n !== 'Resources')) {
    assert.deepEqual(channelValues(shifted.tdms, name, 'Time_s'), channelValues(plain.tdms, name, 'Time_s'), `${name} does not move`);
  }
  await verifyApproval(t, 'convert-resources-offset', approvalTdms(shifted.tdms, shifted.run));
});

// ---- T-013: spans, overflow and timing limits (DRS-REQ-013) ----

test('T-013.1: each group but Uniform holds span_first_s and span_last_s, its first and last Time_s', async () => {
  const { tdms } = await convertSynthetic();
  for (const name of TIMED_GROUPS) {
    const group = tdms.groups.get(name);
    const times = group.channels.get('Time_s').values;
    assert.equal(group.properties.span_first_s, times[0], name);
    assert.equal(group.properties.span_last_s, times.at(-1), name);
  }
  assert.ok(!('span_first_s' in tdms.groups.get('Uniform').properties));
});

test('T-013.2: DettEvents holds isOverflowed, startIndex and messageCount; an overflowed trace gives isOverflowed true', async (t) => {
  const complete = await convertSynthetic();
  const props = complete.tdms.groups.get('DettEvents').properties;
  assert.deepEqual([props.isOverflowed, props.startIndex, props.messageCount, props.event_count], [false, 0, 8, 8]);
  const overflowed = await convertSynthetic({ dett: { isOverflowed: true, startIndex: 3 } });
  const over = overflowed.tdms.groups.get('DettEvents').properties;
  assert.deepEqual([over.isOverflowed, over.startIndex, over.messageCount], [true, 3, 8]);
  assert.equal(channelValues(overflowed.tdms, 'DettEvents', 'Time_s').length, 8, 'an overflowed trace is still converted');
  await verifyApproval(t, 'convert-overflowed', approvalTdms(overflowed.tdms, overflowed.run));
});

test('T-013.3: VisaCalls holds call_count and clock_assumed host-local; Gpu holds utilization_lag_s', async (t) => {
  const win = await convertSynthetic();
  const visa = win.tdms.groups.get('VisaCalls').properties;
  assert.deepEqual([visa.call_count, visa.clock_assumed], [3, 'host-local']);
  assert.equal(win.tdms.groups.get('Gpu').properties.utilization_lag_s, 0.45);
  const linux = await convertSynthetic({ plane: 'LINUX', visa: false });
  const gpu = linux.tdms.groups.get('Gpu').properties;
  assert.deepEqual([gpu.utilization_lag_s, gpu.utilization_lag_min_s, gpu.utilization_lag_max_s], [0.38, 0.18, 0.38]);
  assert.deepEqual([linux.tdms.groups.get('VisaCalls').properties.call_count, linux.tdms.groups.get('VisaCalls').properties.clock_assumed], [0, 'host-local']);
  await verifyApproval(t, 'convert-linux-no-visa', approvalTdms(linux.tdms, linux.run));
});

test('T-013.4: a trace whose first instant is after the first frame has late_start true; otherwise false', async (t) => {
  const early = await convertSynthetic();
  assert.equal(early.tdms.groups.get('DettEvents').properties.late_start, false);
  assert.equal(early.tdms.groups.get('VisaCalls').properties.late_start, false);
  const late = await convertSynthetic({ dett: { offsetsUs: [40_000, 90_000] }, visa: { offsetsUs: [1, 2] } });
  assert.equal(late.tdms.groups.get('DettEvents').properties.late_start, true);
  assert.equal(late.tdms.groups.get('VisaCalls').properties.late_start, true);
  const atFirstFrame = await convertSynthetic({ dett: { offsetsUs: [0, 10] } });
  assert.equal(atFirstFrame.tdms.groups.get('DettEvents').properties.late_start, false, 'at the first frame is not after it');
  await t.test('approval: late start', (subtest) => verifyApproval(subtest, 'convert-late-start', approvalTdms(late.tdms, late.run)));
  await t.test('approval: at first frame', (subtest) => verifyApproval(subtest, 'convert-at-first-frame', approvalTdms(atFirstFrame.tdms, atFirstFrame.run)));
});

// ---- inputs the converter refuses ----

test('unknown schema strings are refused', async () => {
  const cases = [
    [{ captureSchema: 'labview-benchmark-actor/launch-capture@2' }, null],
    [{ frames: { frameClock: 'sundial' } }, null],
    [{}, (runDir) => writeFileSync(join(runDir, 'ring.json'), '{"schema":"labview-benchmark-actor/capture-ring@9"}')],
    [{}, (runDir) => writeFileSync(join(runDir, 'gpu.json'), '{"schema":"labview-benchmark-actor/gpu-series@v2","available":true}')],
    [{}, (runDir) => writeFileSync(join(runDir, 'frames.jsonl'), `${readFileSync(join(runDir, 'frames.jsonl'), 'utf8')}{"record":"audio"}\n`)],
  ];
  for (const [options, change] of cases) {
    const parent = nextDir();
    const run = await writeSyntheticRun(parent, options);
    if (change) change(run.runDir);
    await refusal(convertRun({ runDir: run.runDir, stationRoot: join(parent, 'station'), dett: injectedDettSource(null) }), 'unknown-schema');
  }
});

test('a malformed line inside a JSON-lines file, or a malformed last line that ends with a newline, is refused; an unterminated last line is skipped and counted', async (t) => {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent);
  const file = join(run.runDir, 'resources.jsonl');
  const lines = readFileSync(file, 'utf8');
  writeFileSync(file, `${lines}{"ms": 12`);
  const result = await convertRun({ runDir: run.runDir, stationRoot: join(parent, 'station'), dett: injectedDettSource(null) });
  const tdms = readTdms(readFileSync(result.tdmsPath));
  assert.equal(tdms.groups.get('Resources').properties.partial_lines, 1);
  assert.equal(channelValues(tdms, 'Resources', 'Time_s').length, 30);
  writeFileSync(file, `{"ms": 12\n${lines}`);
  await refusal(convertRun({ runDir: run.runDir, stationRoot: join(parent, 'station'), dett: injectedDettSource(null) }), 'bad-json');
  for (const ending of ['\n', '\r\n', '\n\n']) {
    writeFileSync(file, `${lines}{"ms": 12${ending}`);
    await refusal(convertRun({ runDir: run.runDir, stationRoot: join(parent, 'station'), dett: injectedDettSource(null) }), 'bad-json');
  }
  await verifyApproval(t, 'convert-partial-line', approvalTdms(tdms, run));
});

test('two concurrent conversions of one run both succeed, each with its own staging file, and leave one valid run.tdms', async () => {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent);
  const station = join(parent, 'station');
  const convert = () => convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), visa: injectedVisaSource(run.visaCalls) });
  const results = await Promise.all([convert(), convert(), convert()]);
  const [first] = results;
  for (const result of results) assert.equal(result.tdmsPath, first.tdmsPath);
  assert.deepEqual(readdirSync(first.stationRunDir), ['run.tdms'], 'no staging file is left');
  const tdms = readTdms(readFileSync(first.tdmsPath));
  assert.equal(tdms.properties.lba_run, run.runName);
  assert.equal(channelValues(tdms, 'Frames', 'Time_s').length, 24);
});

test('a staging write or rename that fails leaves no staging file; one that is not ours (EEXIST) is left alone', async () => {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent);
  const station = join(parent, 'station');
  const failing = (code) => Object.assign(new Error(code), { code });
  const cases = {
    'a write that runs out of space partway': {
      async open(path, flags) {
        const handle = await open(path, flags);
        return {
          stat: (options) => handle.stat(options),
          close: () => handle.close(),
          async writeFile(bytes) {
            await handle.writeFile(bytes.subarray(0, 100));
            throw failing('ENOSPC');
          },
        };
      },
      rename,
    },
    'a rename that fails': { open, rename: async () => { throw failing('EXDEV'); } },
  };
  for (const [label, fs] of Object.entries(cases)) {
    const error = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs }).catch((e) => e);
    assert.ok(error instanceof Error && error.code !== undefined, label);
    assert.equal(error.abandonedStaging, undefined, label);
    assert.deepEqual(readdirSync(join(station, run.runName)), [], label);
  }
  let other;
  const collides = {
    async open(path) {
      other = path;
      writeFileSync(path, 'not ours');
      throw failing('EEXIST');
    },
    rename,
  };
  await assert.rejects(convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs: collides }), { code: 'EEXIST' });
  assert.equal(readFileSync(other, 'utf8'), 'not ours');
});

test('a station run.tdms that Windows will not let the rename replace is reported as in use and left as it was', async () => {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent);
  const station = join(parent, 'station');
  const held = (from, to) => Promise.reject(Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM', syscall: 'rename' }));
  const convert = (fs) => convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs }).catch((e) => e);
  const first = await convert({ open, rename: held });
  assert.equal(first.runFileInUse, undefined, 'no copy yet, so nothing is in use');
  assert.deepEqual(readdirSync(join(station, run.runName)), []);
  const { tdmsPath } = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace) });
  const before = readFileSync(tdmsPath);
  const second = await convert({ open, rename: held });
  assert.equal(second.runFileInUse, tdmsPath);
  assert.deepEqual(readdirSync(join(station, run.runName)), ['run.tdms'], 'the staging file was removed');
  assert.deepEqual(readFileSync(tdmsPath), before);
  const other = await convert({ open, rename: () => Promise.reject(Object.assign(new Error('EXDEV'), { code: 'EXDEV', syscall: 'rename' })) });
  assert.equal(other.runFileInUse, undefined, 'only a refusal to replace means the copy is in use');
});

test('a folder not named run-<uuid>, and two .det files in NITraces, are refused', async () => {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent, { nitraceFiles: { 'a.det': 'x', 'b.det': 'y' } });
  await refusal(convertRun({ runDir: run.runDir, stationRoot: join(parent, 'station') }), 'two-traces');
  const other = join(parent, 'not-a-run');
  mkdirSync(other);
  await refusal(convertRun({ runDir: other, stationRoot: join(parent, 'station') }), 'bad-run-folder');
});

// ---- the command line, with LBA's public DETT trace as the run's .det ----

test('drs-convert <runFolder> --station-root <dir> converts a run with the public .det, and refuses a root in captures\\run-*', async () => {
  const { trace, expected } = await verifiedPublicTrace();
  const parent = nextDir();
  // The run starts at the trace's first whole millisecond, so the trace lies on the capture's time axis.
  const run = await writeSyntheticRun(parent, { detBytes: trace, detName: TRACE_NAME, startMs: Number(BigInt(expected.firstEpochUs) / 1000n) });
  const station = join(parent, 'station');
  const ok = spawnSync(process.execPath, [CLI, run.runDir, '--station-root', station], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const summary = JSON.parse(ok.stdout);
  assert.equal(summary.tdms, join(station, run.runName, 'run.tdms'));
  assert.equal(summary.absent_inputs, 'dett-txt, iotrace-export');
  assert.equal(summary.groups.DettEvents, expected.messageCount);
  const tdms = readTdms(readFileSync(summary.tdms));
  const dett = tdms.groups.get('DettEvents').properties;
  assert.deepEqual([dett.isOverflowed, dett.startIndex, dett.messageCount], [expected.isOverflowed, expected.startIndex, expected.messageCount]);
  const firstUs = BigInt(expected.firstEpochUs);
  assert.equal(tdmsTimeToUnixNs(channelValues(tdms, 'DettEvents', 'Time')[0]), firstUs * 1000n);
  assert.equal(channelValues(tdms, 'Uniform', 'DettEventsPerMs').reduce((a, b) => a + b, 0), expected.messageCount);

  const tooBig = spawnSync(process.execPath, [CLI, run.runDir, '--station-root', station, '--uniform-max-mib', '0.01'], { encoding: 'utf8' });
  assert.equal(tooBig.status, 1);
  assert.match(tooBig.stderr, /Uniform group would hold .* the limit is 0\.01 MiB .*--uniform-max-mib/);

  const limited = spawnSync(process.execPath, [CLI, run.runDir, '--station-root', station, '--dett-max-records', '50'], { encoding: 'utf8' });
  assert.equal(limited.status, 1);
  assert.match(limited.stderr, /limit-records/);

  const inside = join(parent, 'captures', run.runName, 'station');
  const refused = spawnSync(process.execPath, [CLI, run.runDir, '--station-root', inside], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /captures\\run-\* folder/);
});

test('syntheticDettTrace stamps TimeStamp text as seconds since 1904 for the exact microseconds', () => {
  const trace = syntheticDettTrace(1_000_000n, { offsetsUs: [1] });
  assert.equal(trace.events[0].timeStamp, '2082844801.000001');
});

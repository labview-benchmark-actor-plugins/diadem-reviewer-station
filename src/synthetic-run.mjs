// The synthetic run generator (ADR-0015, decision 1): writes an LBA run folder in LBA's schemas with invented
// content, for the converter's tests. It runs at test time; its output is never committed.
//
//   writeSyntheticRun(parentDir, options) -> { runDir, runName, startMs, t0Us, expected, dettTrace, visaCalls }
//
// The folder is `<parentDir>/captures/run-<uuid>/` and holds capture.json, frames.jsonl (with a stream header line
// per stream), ring.json, resources.jsonl (with disks and counters), gpu.json, gpu.jsonl, a small PNG per written
// frame and, when `detBytes` is given, `NITraces/<detName>`.
//
// Every instant is chosen on T0 = startMs: frame times are multiples of 2^-10 ms, which a double holds exactly at
// present-day epoch milliseconds, and resource and GPU samples are whole milliseconds as LBA's samplers write them.
// `expected` holds each group's Time_s in time order, computed from those offsets and not by the converter.
// The DETT trace and the NI I/O Trace calls are returned in decoded form (dettTrace, visaCalls) for the converter's
// pluggable sources, since a .det cannot be synthesised here. Their text exports can be written to `NITraces` in the
// layouts of ADR-0014 (`dettText`, `iotrace`), with local times at an invented UTC offset.

import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

/** An invented first-frame time: 2031-03-14 09:26:53.0005 UTC, in Unix ms. */
export const SYNTHETIC_START_MS = Date.UTC(2031, 2, 14, 9, 26, 53) + 0.5;
const LABVIEW_EPOCH_OFFSET_US = 2_082_844_800_000_000n;
const TICK_MS = 1 / 1024;

const DEFAULTS = Object.freeze({
  startMs: SYNTHETIC_START_MS,
  plane: 'WIN',
  frames: { count: 24, fps: 12, frameClock: 'recorder', deferred: [7], streamSwitchAt: 13 },
  resources: { count: 30, firstMs: -150, intervalMs: 100, offsetMs: 0, disks: ['Invented Disk 1', 'Invented Disk 0'], counters: ['threads', 'handles'] },
  gpu: { count: 25, firstMs: -40, intervalMs: 100, gpus: [{ index: 0, name: 'Invented GPU Alpha' }, { index: 1, name: 'Invented GPU Beta' }] },
  markers: [
    { id: 'm-1234-1', kind: 'user-marker', label: 'invented user marker', instantMs: 1234.5, frameIndex: 15, grabDeltaMs: 0.4, admitted: true },
    { id: 'cue-500-2', kind: 'agent-cue', label: 'invented agent cue', instantMs: 500, frameIndex: 6, grabDeltaMs: -3.5, admitted: true },
    { id: 'cue-900-3', kind: 'agent-cue', label: 'GPU 0 utilization rise', instantMs: 900, frameIndex: 11, grabDeltaMs: 16.7, admitted: true, gpuEdge: true },
  ],
  // DETT events at these µs after T0; 1 is the event 1 µs after T0, and two share one stamp.
  dett: { offsetsUs: [-500_000, -250_000, 1, 125_000, 125_000, 333_333, 1_000_000, 1_750_001], isOverflowed: false, startIndex: 0 },
  visa: { offsetsUs: [-100_000, 400_000, 1_500_000] },
});

/** A tiny PNG of `width` x `height` RGB pixels: the frames are placeholders, never pictures of a screen. */
export function placeholderPng(width, height, shade = 0) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, shade & 0xff)]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A DETT TimeStamp text (decimal seconds since 1904-01-01 UTC) for exact Unix microseconds. */
export function dettTimeStampText(epochUs) {
  const us = epochUs + LABVIEW_EPOCH_OFFSET_US;
  return `${us / 1_000_000n}.${(us % 1_000_000n).toString().padStart(6, '0')}`;
}

/**
 * A decoded DETT trace in the form readDettTrace gives, at `offsetsUs` after T0 (`t0Us`, a BigInt). Event types run
 * 25, 27, 28, 26 as one benchmark run does; thread and call chain IDs are invented.
 */
export function syntheticDettTrace(t0Us, { offsetsUs, isOverflowed = false, startIndex = 0 }) {
  const types = [25, 27, 28, 26];
  const events = offsetsUs.map((offset, index) => {
    const epochUs = t0Us + BigInt(offset);
    return {
      index,
      eventType: types[index % types.length],
      evtSubType: index % 3,
      threadID: 7001 + (index % 2),
      callChainID: 90_000 + index,
      timeStamp: dettTimeStampText(epochUs),
      epochUs,
      epochMs: Number(epochUs) / 1000,
    };
  });
  return { isOverflowed, startIndex, messageCount: events.length, events };
}

/** NI I/O Trace calls in the parsed form of the converter's visa source, with invented resources. */
export function syntheticVisaCalls(t0Us, { offsetsUs }) {
  const calls = ['viOpen', 'viWrite', 'viRead'];
  return offsetsUs.map((offset, i) => ({
    epochUs: t0Us + BigInt(offset),
    durationS: 0.0005 * (i + 1),
    statusCode: 0,
    processId: 4242,
    threadId: 5150 + i,
    call: `${calls[i % calls.length]} (INVENTED::INSTR${i})`,
    type: 'VISA',
    statusName: 'VI_SUCCESS',
  }));
}

const jsonl = (records) => records.map((r) => `${JSON.stringify(r)}\n`).join('');
const byTime = (a, b) => a - b;

const DAY_NS = 86_400_000_000_000n;

const syntheticDurationNs = (durationS) => {
  const duration = BigInt(Math.round(durationS * 1e9));
  if (duration >= DAY_NS) throw new RangeError('synthetic I/O Trace duration must be less than 24 hours');
  return duration;
};

/** A local time of day `hh:mm:ss.f...` with `decimals` places for Unix ns `epochNs` at `offsetMinutes` east of UTC. */
export function timeOfDayText(epochNs, offsetMinutes, decimals) {
  const local = (((epochNs + BigInt(offsetMinutes) * 60_000_000_000n) % DAY_NS) + DAY_NS) % DAY_NS;
  const unit = 10n ** BigInt(9 - decimals);
  if (local % unit !== 0n) throw new RangeError(`${epochNs} ns is not a whole number of 10^-${decimals} s`);
  const s = local / 1_000_000_000n;
  const two = (n) => String(n).padStart(2, '0');
  const fraction = decimals > 0 ? `.${String((local % 1_000_000_000n) / unit).padStart(decimals, '0')}` : '';
  return `${two(s / 3600n)}:${two((s / 60n) % 60n)}:${two(s % 60n)}${fraction}`;
}

/**
 * DETT's text export of a decoded trace, as ADR-0014 describes it: no header, tab-separated number, local time of
 * day with `decimals` places, VI, event, thread ID, CPU ID and details, CRLF line ends. VI and event names are
 * invented. `rows` edits the rows (an array of field arrays) before they are written.
 */
export function dettTextExport(trace, { offsetMinutes = 0, decimals = 7, rows: edit = (rows) => rows } = {}) {
  const rows = trace.events.map((e, k) => [
    String(k),
    timeOfDayText(e.epochUs * 1000n, offsetMinutes, decimals),
    `Invented VI ${k % 3}.vi`,
    `Invented Event ${e.eventType}`,
    String(e.threadID),
    String(k % 4),
    k % 2 === 0 ? `invented detail ${k}` : '',
  ]);
  return edit(rows).map((fields) => `${fields.join('\t')}\r\n`).join('');
}

const xmlEscape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const hex32 = (value) => `0x${(value >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
const callParts = (call) => {
  const m = /^(\S+) \((.*)\)$/.exec(call.call);
  return m === null ? { description: call.call, parameters: [] } : { description: m[1], parameters: m[2] === '' ? [] : m[2].split(', ') };
};

/**
 * NI I/O Trace's XML export of `calls` (synthetic parsed calls with epochUs), in the schema of the operator's exports
 * (ADR-0014): times of day with four decimals at `offsetMinutes` east of UTC, with `decimalSeparator` ('.' or ',', as
 * the writer's regional format gives it) before the decimals.
 */
export function ioTraceXmlExport(calls, { offsetMinutes = 0, decimalSeparator = '.' } = {}) {
  if (decimalSeparator !== '.' && decimalSeparator !== ',') throw new RangeError('decimalSeparator must be "." or ","');
  const time = (ns) => timeOfDayText(ns, offsetMinutes, 4).replace('.', decimalSeparator);
  const lines = ['<?xml version="1.0" encoding="utf-8" standalone="yes"?>', '<iotracelog> '];
  for (const c of calls) {
    const { description, parameters } = callParts(c);
    const start = c.epochUs * 1000n;
    const end = start + syntheticDurationNs(c.durationS);
    lines.push(
      `\t<call type="${xmlEscape(c.type)}" description="${xmlEscape(description)}" process="${hex32(c.processId)}" thread="${hex32(c.threadId)}">`,
      `\t\t<status type="${c.statusCode < 0 ? 'error' : 'success'}" code="${hex32(c.statusCode)}" name="${xmlEscape(c.statusName)}">Invented status text.</status>`,
      `\t\t<input time="${time(start)}">`,
      ...parameters.map((p, k) => `\t\t\t<parameter name="&amp;param${k}">${xmlEscape(p)}</parameter>`),
      '\t\t\t<buffer name="buf" size="4">invented buffer</buffer>',
      '\t\t</input>',
      `\t\t<output time="${time(end)}" />`,
      '\t</call>',
    );
  }
  lines.push('</iotracelog>');
  return `${lines.join('\r\n')}\r\n`;
}

/** NI I/O Trace's CSV export of `calls`: no header, no call number, a trailing comma and CRLF line ends (ADR-0014). */
export function ioTraceCsvExport(calls, { offsetMinutes = 0 } = {}) {
  return calls
    .map((c) => {
      const start = timeOfDayText(c.epochUs * 1000n, offsetMinutes, 4);
      const duration = timeOfDayText(syntheticDurationNs(c.durationS), 0, 4);
      return `"${c.call.replace(/"/g, '""')}",Process ID: ${hex32(c.processId)}         Thread ID: ${hex32(c.threadId)},Start Time: ${start}      Call Duration ${duration},Status: ${c.statusCode} (${c.statusName}),\r\n`;
    })
    .join('');
}

/**
 * Write a synthetic run folder. Each of frames, resources, gpu, dett and visa may be false to leave that input out;
 * an object overrides the defaults. `resources.atMs` and `gpu.atMs` give the samples' offsets in ms (irregular, with
 * gaps) instead of `count`, `firstMs` and `intervalMs`. `detBytes` (a Buffer) is written as `NITraces/<detName>`;
 * `nitraceFiles` adds other files to `NITraces` ({ name: content }). `dettText` ({ offsetMinutes, decimals, rows,
 * name }) writes the DETT trace's text export; `iotrace` ({ format: 'xml' | 'csv', offsetMinutes, decimalSeparator,
 * name }) writes the calls' I/O Trace export (decimalSeparator for the XML only).
 */
export async function writeSyntheticRun(parentDir, options = {}) {
  const pick = (key) => (options[key] === false ? false : { ...DEFAULTS[key], ...(options[key] ?? {}) });
  const startMs = options.startMs ?? DEFAULTS.startMs;
  if (!Number.isInteger(startMs * 1000)) throw new RangeError('startMs must be a whole number of microseconds');
  const t0Us = BigInt(startMs * 1000);
  const plane = options.plane ?? DEFAULTS.plane;
  const runName = `run-${options.runId ?? randomUUID()}`;
  const runDir = join(parentDir, 'captures', runName);
  await mkdir(runDir, { recursive: true });
  const expected = {};

  const frames = pick('frames');
  const meta = { workload: 'labview-launch', plane, source: 'ffmpeg-gdigrab' };
  const captureFrames = [];
  if (frames !== false) {
    if (frames.frameClock !== undefined) meta.frameClock = frames.frameClock;
    if (frames.frameClockFallbackFrame !== undefined) meta.frameClockFallbackFrame = frames.frameClockFallbackFrame;
    const lines = [];
    const sizes = [[4, 3], [8, 6]];
    let stream = -1;
    const rel = [];
    for (let n = 1; n <= frames.count; n += 1) {
      const relMs = Math.round(((n - 1) * 1000) / frames.fps / TICK_MS) * TICK_MS;
      rel.push(relMs);
      const streamOf = n >= frames.streamSwitchAt ? 1 : 0;
      if (streamOf !== stream) {
        stream = streamOf;
        const [width, height] = sizes[stream];
        lines.push({ record: 'stream', stream, width, height, bitDepth: 8, colourType: 2, interlace: 0, firstFrameIndex: n, firstEpochMs: startMs + relMs });
      }
      const written = !frames.deferred.includes(n);
      const file = `frame-${String(n).padStart(5, '0')}.png`;
      let bytes = 0;
      if (written) {
        const png = placeholderPng(...sizes[stream], n);
        bytes = png.length;
        await writeFile(join(runDir, file), png);
        captureFrames.push({ index: captureFrames.length, tMs: Math.round(relMs), timingTicks64: String(Math.round(relMs) * 10000), image: file, imageBytes: bytes });
      }
      lines.push({
        frameIndex: n,
        stream,
        file: written ? file : null,
        timingTicks64: String(Math.round(relMs * 10000)),
        epochMs: startMs + relMs,
        bytes,
        written,
        ...(written ? {} : { deferred: 'ring-full' }),
      });
    }
    await writeFile(join(runDir, 'frames.jsonl'), jsonl(lines));
    await writeFile(join(runDir, 'ring.json'), `${JSON.stringify({ schema: 'labview-benchmark-actor/capture-ring@1', framesReceived: frames.count, framesWritten: captureFrames.length, framesDeferred: frames.count - captureFrames.length }, null, 2)}\n`);
    expected.Frames = rel.map((ms) => ms / 1000);
  }

  const resources = pick('resources');
  if (resources !== false) {
    const base = resources.atMs ?? Array.from({ length: resources.count }, (_, k) => resources.firstMs + k * resources.intervalMs);
    const rel = base.map((ms) => ms + resources.offsetMs);
    const samples = rel.map((ms, k) => ({
      ms: startMs - 0.5 + ms,
      cpuPct: 10 + (k % 7),
      ramMb: 8000 + k,
      diskPct: k % 5,
      disks: resources.disks.map((name, d) => ({ name, writeMBs: k + d / 10, readMBs: k / 2 + d })),
      ...(resources.counters.length > 0 ? { counters: Object.fromEntries(resources.counters.map((key, c) => [key, 100 * c + k])) } : {}),
    }));
    await writeFile(join(runDir, 'resources.jsonl'), jsonl(samples));
    // Resource stamps are whole ms on LBA's axis, so they sit 0.5 ms before T0's fraction.
    expected.Resources = [...rel].sort(byTime).map((ms) => (ms - 0.5) / 1000);
  }

  const gpu = pick('gpu');
  let gpuSamples = [];
  if (gpu !== false) {
    const rel = gpu.atMs ?? Array.from({ length: gpu.count }, (_, k) => gpu.firstMs + k * gpu.intervalMs);
    gpuSamples = rel.map((ms, k) => ({
      ms: startMs - 0.5 + ms,
      gpus: gpu.gpus.map((g) => ({ index: g.index, utilizationPct: (k * 7 + g.index) % 100, memoryUsedMb: 1000 + k, powerW: k % 3 === 0 ? null : 30 + k, temperatureC: 40 + g.index, memoryTotalMb: 8192 })),
    }));
    await writeFile(join(runDir, 'gpu.json'), `${JSON.stringify({ schema: 'labview-benchmark-actor/gpu-series@v1', source: 'nvidia-smi', available: true, gpus: gpu.gpus, sampleCount: rel.length }, null, 2)}\n`);
    await writeFile(join(runDir, 'gpu.jsonl'), jsonl(gpuSamples));
    expected.Gpu = rel.map((ms) => (ms - 0.5) / 1000);
  }

  const markerSpecs = options.markers ?? DEFAULTS.markers;
  const markers = markerSpecs.map((m) => ({
    id: m.id,
    kind: m.kind,
    label: m.label,
    instantMs: m.instantMs,
    frameIndex: m.frameIndex,
    createdAt: '2031-03-14T09:30:00.000Z',
    imageGrab: { toleranceMs: 200, nearestFrameIndex: m.frameIndex, nearestCaptureEpochMs: m.instantMs, deltaMs: m.grabDeltaMs, admitted: m.admitted, imageRef: null },
    ...(m.gpuEdge ? { source: { kind: 'gpu-edge', edge: 'utilization-rise', gpuIndex: 0, sampleMs: startMs - 0.5 + 860, utilizationLag: { platform: 'win32', minMs: 450, maxMs: 450, source: 'measured in #134' } } } : {}),
  }));
  expected.Markers = markers.map((m) => m.instantMs).sort(byTime).map((ms) => ms / 1000);

  const capture = {
    schema: 'labview-benchmark-actor/launch-capture@1',
    workload: meta.workload,
    plane,
    source: meta.source,
    fps: frames === false ? 12 : frames.fps,
    startMs,
    frameCount: captureFrames.length,
    durationMs: captureFrames.length > 0 ? captureFrames[captureFrames.length - 1].tMs : 0,
    screen: { width: 8, height: 6 },
    frames: captureFrames,
    markers,
    meta,
    ...(options.captureSchema !== undefined ? { schema: options.captureSchema } : {}),
  };
  await writeFile(join(runDir, 'capture.json'), `${JSON.stringify(capture, null, 2)}\n`);

  const dett = pick('dett');
  const dettTrace = dett === false ? null : syntheticDettTrace(t0Us, dett);
  if (dettTrace) expected.DettEvents = dett.offsetsUs.map((us) => ({ us })).sort((a, b) => a.us - b.us).map(({ us }) => us / 1e6);
  const visa = pick('visa');
  const visaCalls = visa === false ? null : syntheticVisaCalls(t0Us, visa);
  if (visaCalls) expected.VisaCalls = [...visa.offsetsUs].sort(byTime).map((us) => us / 1e6);

  const txt = options.dettText && dettTrace ? { name: 'invented-trace.txt', ...options.dettText } : null;
  const io = options.iotrace && visaCalls ? { format: 'xml', name: `invented-capture.${options.iotrace.format ?? 'xml'}`, ...options.iotrace } : null;
  if (options.detBytes || options.nitraceFiles || txt || io) {
    const dir = join(runDir, 'NITraces');
    await mkdir(dir, { recursive: true });
    if (options.detBytes) await writeFile(join(dir, options.detName ?? 'invented-trace.det'), options.detBytes);
    if (txt) await writeFile(join(dir, txt.name), dettTextExport(dettTrace, txt));
    if (io) await writeFile(join(dir, io.name), io.format === 'csv' ? ioTraceCsvExport(visaCalls, io) : ioTraceXmlExport(visaCalls, io));
    for (const [name, content] of Object.entries(options.nitraceFiles ?? {})) await writeFile(join(dir, name), content);
  }

  return { runDir, runName, startMs, t0Us, expected, dettTrace, visaCalls };
}

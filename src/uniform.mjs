// The `Uniform` group of run.tdms (ADR-0010, DRS-REQ-011, DRS-REQ-012): waveform copies of the run's irregular
// signals, for the analyses that need uniform samples.
//
//   - Each CPU, RAM, disk and GPU curve of `Resources` and `Gpu` on a 0.1 s grid, by linear interpolation of its two
//     neighbouring samples. A curve's samples are its finite values; a grid point inside a gap of more than 0.5 s
//     between two samples, or before the first or after the last, is NaN. A grid point on a sample takes its value.
//   - The DETT events (all, and one channel per event type) and the NI I/O Trace calls counted in 1 ms bins. A bin
//     holds the events from its start up to, not including, its end.
//
// Both grids start at one instant, the multiple of 0.1 s at or before the earliest sample, event or call of these
// inputs, and end with the 0.1 s interval that holds the latest, so each 100 bins sum to one 0.1 s interval. Every
// channel has wf_start_time (the first point's instant in UTC), wf_start_offset 0, wf_increment and wf_samples, as
// NI's waveform properties define them: a reader places point k at wf_start_time + wf_start_offset + k * wf_increment
// (npTDMS's time_track). drs_t0_offset_s keeps the first point's Time_s, its seconds after T0. Instants are placed
// in integer nanoseconds after T0, so a stamp on a bin's start counts in that bin.
//
// The group's size grows with the span of its inputs, not with their sample count. A span that would need more than
// the limit (512 MiB of channel data by default) is refused before anything is allocated. Whatever the limit, so is a
// grid of more than 2^31 - 1 points or a span of 2^53 ns or more (instants stay exact integers as doubles), and, when
// there are event-rate channels, more than 2^31 - 1 bins.

import { wholeBytes } from './bounded-read.mjs';

export const CURVE_INCREMENT_S = 0.1;
export const BIN_INCREMENT_S = 0.001;
export const BINS_PER_POINT = 100;
export const GAP_LIMIT_S = 0.5;
export const MIB = 1024 * 1024;
export const UNIFORM_DEFAULT_MAX_MIB = 512;

const POINT_NS = 100_000_000n;
const POINT_NS_NUMBER = 100_000_000;
const BIN_NS_NUMBER = 1_000_000;
const GAP_LIMIT_NS = 500_000_000;
const INT32_MAX = 2 ** 31 - 1;
const MAX_EXACT_NS = 2n ** 53n;
export const CURVE_CHANNELS = Object.freeze({
  Resources: /^(CpuPct|RamMb|DiskPct|Disk\d+(Write|Read)MBs)$/,
  Gpu: /^Gpu\d+/,
});

/** A Uniform group refused before it is built. `reason`: 'uniform-size' (over maxBytes; --uniform-max-mib can raise
 * it), 'uniform-bins' (more 1 ms bins than int32), 'uniform-points' (more grid points than int32) or 'uniform-span'
 * (a grid span of 2^53 ns or more). Only 'uniform-size' depends on the limit. */
export class UniformLimitError extends Error {
  constructor(message, reason = 'uniform-size') {
    super(message);
    this.name = 'UniformLimitError';
    this.code = 'uniform-limit';
    this.reason = reason;
  }
}

const floorDiv = (a, b) => {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
};

const channelOf = (group, name) => group.channels.find((c) => c.name === name);

/** A curve on the grid: `time` BigInt Unix ns in time order, `values` its samples, NaN where it has none. */
function resample(time, values, startNs, points) {
  const t = [];
  const v = [];
  for (let i = 0; i < values.length; i += 1) {
    if (Number.isFinite(values[i])) {
      t.push(Number(time[i] - startNs));
      v.push(values[i]);
    }
  }
  const out = new Float64Array(points);
  let j = -1;
  for (let k = 0; k < points; k += 1) {
    const g = k * POINT_NS_NUMBER;
    while (j + 1 < t.length && t[j + 1] <= g) j += 1;
    if (j < 0) out[k] = Number.NaN;
    else if (t[j] === g) out[k] = v[j];
    else if (j + 1 >= t.length || t[j + 1] - t[j] > GAP_LIMIT_NS) out[k] = Number.NaN;
    else out[k] = v[j] + ((v[j + 1] - v[j]) * (g - t[j])) / (t[j + 1] - t[j]);
  }
  return out;
}

/**
 * The Uniform group's grid for these inputs, checked against the group's limits without allocating it: null when no
 * input has a sample, event or call, else { curves, dettTypes, startIndex, startS, points }. A grid over a limit is
 * refused with a UniformLimitError, as uniformGroup refuses it. The options are uniformGroup's; `maxBytes` must be a
 * positive whole number of bytes, or it is refused with a RangeError before anything else.
 */
export function uniformGrid({ t0Ns, resources, gpu, dett, visa, maxBytes = UNIFORM_DEFAULT_MAX_MIB * MIB, limitMib }) {
  wholeBytes(maxBytes, 'maxBytes', 1);
  const curves = [];
  for (const group of [resources, gpu]) {
    if (!group) continue;
    const time = channelOf(group, 'Time').values;
    for (const channel of group.channels) {
      if (CURVE_CHANNELS[group.name]?.test(channel.name)) curves.push({ group: group.name, channel, time });
    }
  }
  let first = null;
  let last = null;
  for (const group of [resources, gpu, dett, visa]) {
    const time = group ? channelOf(group, 'Time').values : [];
    if (time.length === 0) continue;
    if (first === null || time[0] < first) first = time[0];
    if (last === null || time[time.length - 1] > last) last = time[time.length - 1];
  }
  if (first === null) return null;

  const startIndex = floorDiv(first - t0Ns, POINT_NS);
  const pointsBig = floorDiv(last - t0Ns, POINT_NS) - startIndex + 1n;
  const startS = Number(startIndex) / 10;
  const dettTypes = dett ? [...new Set(channelOf(dett, 'EventType').values)].sort((a, b) => a - b) : [];
  const eventChannels = (dett ? 1 + dettTypes.length : 0) + (visa ? 1 : 0);
  const span = `${pointsBig} points of 0.1 s from ${startS} s to ${Number(startIndex + pointsBig) / 10} s on Time_s`;
  const remedy = 'Check that the traces were recorded with this capture (ADR-0014).';
  // Instants are placed as Number ns after the grid start, so the grid's span must stay an exact integer there; and
  // a channel's length must fit a typed array and the int32 wf_samples. These hold whatever the size limit.
  if (pointsBig > BigInt(INT32_MAX)) {
    throw new UniformLimitError(`the Uniform grid would have ${span}, more than ${INT32_MAX} points (ADR-0010). ${remedy}`, 'uniform-points');
  }
  if (pointsBig * POINT_NS >= MAX_EXACT_NS) {
    throw new UniformLimitError(`the Uniform grid would span ${pointsBig * POINT_NS} ns, ${span}, at or over 2^53 ns, which a double does not hold exactly (ADR-0010). ${remedy}`, 'uniform-span');
  }
  const binsBig = pointsBig * BigInt(BINS_PER_POINT);
  if (eventChannels > 0 && binsBig > BigInt(INT32_MAX)) {
    throw new UniformLimitError(`the Uniform group's 1 ms bins would have ${binsBig} samples, ${span}, more than ${INT32_MAX} (ADR-0010). ${remedy}`, 'uniform-bins');
  }
  const bytesBig = pointsBig * BigInt(curves.length * 8 + eventChannels * BINS_PER_POINT * 4);
  const bytes = Number(bytesBig);
  if (!(bytes <= maxBytes)) {
    const mib = (n) => `${Number((n / MIB).toPrecision(4))} MiB`;
    const limit = typeof limitMib === 'number' ? `${Number(limitMib.toPrecision(4))} MiB` : mib(maxBytes);
    throw new UniformLimitError(
      `the Uniform group would hold ${mib(bytes)}: ${span}, ` +
        `${curves.length} curves and ${eventChannels} event-rate channels in 1 ms bins; the limit is ${limit} (ADR-0010). ` +
        `${remedy.slice(0, -1)}, or pass --uniform-max-mib with a higher limit.`,
    );
  }
  return { curves, dettTypes, startIndex, startS, points: Number(pointsBig) };
}

/**
 * Build the Uniform group.
 *
 * @param {object} options
 * @param {bigint} options.t0Ns T0 in Unix nanoseconds
 * @param {object|null} options.resources the Resources group, or null when the run has no resources.jsonl
 * @param {object|null} options.gpu the Gpu group, or null when the run has no GPU samples
 * @param {object|null} options.dett the DettEvents group, or null when the run has no DETT trace
 * @param {object|null} options.visa the VisaCalls group, or null when the run has no NI I/O Trace export
 * @param {number} [options.maxBytes] the most channel data the group may hold, a positive whole number of bytes
 * @param {number} [options.limitMib] the limit as the operator gave it in MiB, for the refusal's text
 */
export function uniformGroup(options) {
  // Each option is read once, here; uniformGrid is given those values, not the caller's object.
  const { t0Ns, resources, gpu, dett, visa, maxBytes, limitMib } = options;
  const properties = {
    curve_increment_s: CURVE_INCREMENT_S,
    bin_increment_s: BIN_INCREMENT_S,
    gap_limit_s: GAP_LIMIT_S,
  };
  const grid = uniformGrid({ t0Ns, resources, gpu, dett, visa, maxBytes, limitMib });
  if (grid === null) {
    return { name: 'Uniform', properties: { ...properties, drs_t0_offset_s: Number.NaN, grid_points: { type: 'int32', value: 0 } }, channels: [] };
  }
  const { curves, dettTypes, startIndex, startS, points } = grid;
  const bins = points * BINS_PER_POINT;
  const startNs = t0Ns + startIndex * POINT_NS;
  const waveform = (increment, samples) => ({
    wf_start_time: { type: 'timestamp', value: startNs },
    wf_start_offset: 0,
    wf_increment: increment,
    wf_samples: { type: 'int32', value: samples },
    wf_xname: 'Time',
    wf_xunit_string: 's',
    drs_t0_offset_s: startS,
  });

  const channels = curves.map(({ group, channel, time }) => {
    const { description, ...source } = channel.properties ?? {};
    return {
      name: channel.name,
      type: 'float64',
      values: resample(time, channel.values, startNs, points),
      properties: {
        ...waveform(CURVE_INCREMENT_S, points),
        ...source,
        source_group: group,
        source_channel: channel.name,
        description: `${group}/${channel.name} on a 0.1 s grid by linear interpolation; NaN in a gap of more than 0.5 s between samples and outside them (ADR-0010)`,
      },
    };
  });

  const binOf = (stamp) => Math.floor(Number(stamp - startNs) / BIN_NS_NUMBER);
  const rate = (name, values, description, extra = {}) => ({
    name,
    type: 'int32',
    values,
    properties: { ...waveform(BIN_INCREMENT_S, bins), unit_string: description.unit, ...extra, description: description.text },
  });
  if (dett) {
    const time = channelOf(dett, 'Time').values;
    const types = channelOf(dett, 'EventType').values;
    const all = new Int32Array(bins);
    const byType = new Map(dettTypes.map((type) => [type, new Int32Array(bins)]));
    for (let i = 0; i < time.length; i += 1) {
      const bin = binOf(time[i]);
      all[bin] += 1;
      byType.get(types[i])[bin] += 1;
    }
    const text = (what) => ({ unit: 'events', text: `${what} per 1 ms bin; a bin counts the events from its start up to, not including, its end (ADR-0010)` });
    channels.push(rate('DettEventsPerMs', all, text('DETT events'), { source_group: 'DettEvents' }));
    for (const type of dettTypes) {
      channels.push(rate(`DettEventsPerMs_Type${type}`, byType.get(type), text(`DETT events of type ${type}`), { source_group: 'DettEvents', dett_event_type: { type: 'int32', value: type } }));
    }
  }
  if (visa) {
    const time = channelOf(visa, 'Time').values;
    const all = new Int32Array(bins);
    for (const stamp of time) all[binOf(stamp)] += 1;
    channels.push(rate('VisaCallsPerMs', all, { unit: 'calls', text: 'NI I/O Trace calls per 1 ms bin; a bin counts the calls from its start up to, not including, its end (ADR-0010)' }, { source_group: 'VisaCalls' }));
  }

  return {
    name: 'Uniform',
    properties: { ...properties, drs_t0_offset_s: startS, grid_points: { type: 'int32', value: points } },
    channels,
  };
}

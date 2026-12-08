// E4, compare runs (ADR-0009, decision 2; ADR-0019): the anchor two converted runs are aligned on, and the frame each
// run shows at an aligned instant. tools/drs-entry.mjs finds the anchors here before DIAdem is contacted, and refuses a
// run without the chosen anchor; diadem/compare.vbs aligns the runs in DIAdem and makes the same causal lookup.
//
//   anchorSpec({ anchorMarker, anchorRunClose })  -> { kind: 'run-close', n } | { kind: 'marker', marker }
//   findAnchor(file, spec, run)                   -> { timeS, label }, or a CompareRefusal naming `run`
//   compareRuns({ tdmsA, tdmsB, spec })            -> { label, anchorA, anchorB, offsetS }
//   frameAt({ timeS, shownRow }, x)               -> { state, packet, row }, run A at cursor x
//   alignedFrame({ timeS, shownRow }, x, anchors)  -> { state, packet, row }, run B at cursor x
//   onRunA(timeS, { anchorA, anchorB })            -> run B's instant on run A's time
//
// The anchor is the n-th DETT run-close event (EventType 26) of each run, n = 1 by default, or a marker chosen by its
// id or label, a capture marker or a station marker (ADR-0008). A run's aligned time is its Time_s minus its anchor, so
// both anchors are at aligned time 0; Time_s itself is never changed. The cursor x is on run A's Time_s: run A's frame is
// the review's own lookup there, and run B's frames are moved onto run A's time in whole nanoseconds, so a frame of
// each run at the same offset from its anchor is shown at the same cursors.

import { readBounded } from './bounded-read.mjs';
import { RUN_SCHEMA } from './convert.mjs';
import { readTdms, TdmsReadError } from './tdms-reader.mjs';

/** DETT's run-close event type (ADR-0009, decision 2). */
export const RUN_CLOSE_EVENT_TYPE = 26;
const MAX_RUN_BYTES = 256 * 1024 * 1024;
const MAX_RUN_CLOSE = 1_000_000;

export class CompareRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CompareRefusal';
    this.code = code;
  }
}

const refuse = (code, message) => {
  throw new CompareRefusal(code, message);
};

/**
 * The anchor the operator chose: a marker id or label, or the n-th run-close event (a whole number from 1; "1" when
 * neither is given). Both together, a blank marker or another n is refused with code bad-anchor.
 */
export function anchorSpec({ anchorMarker, anchorRunClose } = {}) {
  const hasMarker = anchorMarker !== undefined && anchorMarker !== null;
  const hasRunClose = anchorRunClose !== undefined && anchorRunClose !== null;
  if (hasMarker && hasRunClose) refuse('bad-anchor', 'give either a marker or a run-close event as the anchor, not both');
  if (hasMarker) {
    if (typeof anchorMarker !== 'string' || anchorMarker.trim() === '') refuse('bad-anchor', 'give the anchor marker as its id or label');
    return { kind: 'marker', marker: anchorMarker };
  }
  const text = hasRunClose ? String(anchorRunClose) : '1';
  if (!/^[1-9][0-9]{0,6}$/.test(text) || Number(text) > MAX_RUN_CLOSE) {
    refuse('bad-anchor', `give the run-close event as a whole number from 1 to ${MAX_RUN_CLOSE}`);
  }
  return { kind: 'run-close', n: Number(text) };
}

/** The anchor's text in the comparison's caption; a marker is named by what the operator gave. */
export function anchorLabel(spec) {
  return spec.kind === 'run-close'
    ? `DETT run-close event ${spec.n} (type ${RUN_CLOSE_EVENT_TYPE})`
    : `marker ${JSON.stringify(spec.marker)}`;
}

function column(file, group, name, run) {
  const channel = file.groups.get(group)?.channels.get(name);
  if (!channel) refuse('not-a-run', `${run} has no ${group}/${name}; convert it with the current drs-convert`);
  return channel.values;
}

/** Rows of `values` in time order, ties in row order. */
function inTimeOrder(times, rows) {
  return rows.sort((a, b) => times[a] - times[b] || a - b);
}

/** The anchor of one converted run (`file`, as readTdms gives it); `run` names the run in a refusal. */
export function findAnchor(file, spec, run) {
  if (file.properties.drs_schema !== RUN_SCHEMA) refuse('not-a-run', `${run} is not a DRS run`);
  if (spec.kind === 'run-close') {
    if (file.groups.get('DettEvents')?.properties.source_format === 'text-only') {
      refuse('anchor-absent', `${run} has text-only DETT with no numeric event types; choose a capture or station marker as the anchor`);
    }
    if (`, ${file.properties.absent_inputs ?? ''},`.includes(', dett-det,')) {
      refuse('anchor-absent', `${run} has no DETT trace, so it has no DETT run-close event (type ${RUN_CLOSE_EVENT_TYPE})`);
    }
    const times = column(file, 'DettEvents', 'Time_s', run);
    const types = column(file, 'DettEvents', 'EventType', run);
    const rows = inTimeOrder(times, types.flatMap((type, row) => (type === RUN_CLOSE_EVENT_TYPE ? [row] : [])));
    if (rows.length < spec.n) {
      refuse('anchor-absent', `${run} has ${rows.length} DETT run-close event${rows.length === 1 ? '' : 's'} (type ${RUN_CLOSE_EVENT_TYPE}); the anchor is event ${spec.n}`);
    }
    return { timeS: times[rows[spec.n - 1]], label: anchorLabel(spec) };
  }
  const times = column(file, 'Markers', 'Time_s', run);
  const ids = column(file, 'Markers', 'Id', run);
  const labels = column(file, 'Markers', 'Label', run);
  const byId = ids.flatMap((id, row) => (id === spec.marker ? [row] : []));
  const rows = byId.length > 0 ? byId : labels.flatMap((label, row) => (label === spec.marker ? [row] : []));
  if (rows.length === 0) refuse('anchor-absent', `${run} has no marker with the anchor's id or label`);
  if (rows.length > 1) {
    // An id picks one marker only when each match has its own: DETT user markers have a blank id (src/convert.mjs).
    const matched = rows.map((row) => ids[row]);
    const distinct = matched.every((id) => typeof id === 'string' && id.trim() !== '') && new Set(matched).size === rows.length;
    const advice = distinct ? 'choose one by its id' : 'choose another marker, or a DETT run-close event with -AnchorRunClose';
    refuse('anchor-ambiguous', `${run} has ${rows.length} markers with the anchor's ${byId.length > 0 ? 'id' : 'label'}; ${advice}`);
  }
  return { timeS: times[rows[0]], label: anchorLabel(spec) };
}

async function readRun(path, run) {
  const bytes = await readBounded(path, MAX_RUN_BYTES, {
    tooLarge: () => new CompareRefusal('not-a-run', `${run}'s run.tdms is larger than the station reads`),
  });
  try {
    return readTdms(bytes);
  } catch (error) {
    if (error instanceof TdmsReadError || error instanceof RangeError) refuse('not-a-run', `${run}'s run.tdms is not readable`);
    throw error;
  }
}

/** Both runs' anchors, read from their converted run.tdms files; offsetS is run B's anchor minus run A's. */
export async function compareRuns({ tdmsA, tdmsB, spec }) {
  const files = [await readRun(tdmsA, 'run A'), await readRun(tdmsB, 'run B')];
  const [a, b] = files.map((file, i) => {
    const run = i === 0 ? 'run A' : 'run B';
    const anchor = findAnchor(file, spec, run);
    if (column(file, 'Frames', 'Time_s', run).length === 0) refuse('no-frames', `${run} has no frames to compare`);
    return anchor;
  });
  return { label: a.label, anchorA: a.timeS, anchorB: b.timeS, offsetS: b.timeS - a.timeS };
}

/** A converted instant in whole nanoseconds: Time_s is a whole number of nanoseconds / 1e9 (src/convert.mjs). */
export const nanoseconds = (s) => Math.floor(s * 1e9 + 0.5);

/**
 * Run B's instant `timeS` on run A's time: its nanoseconds from run B's anchor, from run A's anchor. The same division
 * as the converter's, so a frame of run B at the offset of one of run A's frames gets exactly that frame's Time_s.
 */
export function onRunA(timeS, { anchorA, anchorB }) {
  return (nanoseconds(timeS) - nanoseconds(anchorB) + nanoseconds(anchorA)) / 1e9;
}

// The review's lookup (diadem/review.vbs DrsFramePlace): the upper bound keeps the last packet at or before x.
function place(times, shownRow, x) {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (times[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  const packet = lo;
  const row = packet > 0 ? shownRow[packet - 1] : 0;
  if (row === 0) return { state: 'before-first', packet, row };
  if (packet === times.length && x > times[packet - 1]) return { state: 'after-last', packet, row };
  return { state: 'frame', packet, row };
}

/**
 * The frame run A shows at cursor `x` on its Time_s, as the review shows it and diadem/compare.vbs names it: the last
 * written frame at or before `x` (P1). state is 'before-first' when there is none, 'after-last' when `x` is after the
 * run's last packet, else 'frame'. packet counts the packets at or before `x`; row is the shown frame's 1-based row,
 * or 0.
 */
export function frameAt({ timeS, shownRow }, x) {
  return place(timeS, shownRow, x);
}

/** As frameAt, for run B at cursor `x` on run A's time: its frames are compared at onRunA of their Time_s. */
export function alignedFrame({ timeS, shownRow }, x, anchors) {
  return place(timeS.map((t) => onRunA(t, anchors)), shownRow, x);
}

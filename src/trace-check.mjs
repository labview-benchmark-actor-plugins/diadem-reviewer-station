// The trace check (DRS-REQ-024, ADR-0014): before LBA opens a run in DIAdem, it checks the run's DETT and NI I/O
// Trace files and their timing against the capture, with the rules conversion applies. It calls inspectTraces
// (src/convert.mjs) as convertRun does, using the LBA capture-time UTC offset but no --utc-offset, so a check with
// no fail finding means conversion will not refuse the traces for a trace reason. An expected offset checks the
// evidence; it does not supply missing dating metadata.
//
// It only reads the run folder, and writes nothing anywhere. It has no station root and never contacts DIAdem. The
// result holds aggregates only: counts, seconds from the capture start, UTC offsets and codes, never a path, a file
// name, a file's content or an event's text. The messages are the check's own, written from each refusal's code.

import { constants as fsConstants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { ConvertRefusal, RUN_DIRECTORY, inspectTraces, readCapture, traceKindOf, traceUniformLimit } from './convert.mjs';
import { dettOptions } from './dett.mjs';
import { refuse } from './refusal.mjs';
import { unixMsToNs } from './tdms-writer.mjs';
import { checkUtcOffset, formatUtcOffset } from './text-exports.mjs';

export const TRACE_CHECK_SCHEMA = 'drs-trace-check@1';
/** How far, in seconds, a trace may extend before the capture's start or after its stop without a warning. */
export const TRACE_CHECK_TOLERANCE_S = 2;
/** The finding levels, from the worst; the verdict is the worst level found, or pass. */
export const FINDING_LEVELS = Object.freeze(['fail', 'warn']);
// NI I/O Trace's default Call history depth; beyond it, NI I/O Trace keeps only the most recent calls (NI I/O Trace
// help, Capture Options).
const IOTRACE_DEFAULT_HISTORY_DEPTH = 1000;

const DETT_EXPORT_FIX = 'In DETT, use File » Export (Ctrl+E) to write the .txt into the same NITraces folder, with an absolute time of day.';
const DETT_ABSOLUTE_FIX = "In DETT, choose an absolute time of day on the General page of the Options dialog box, then use File » Export (Ctrl+E) to write the .txt again into the same NITraces folder.";
const DETT_SAVE_FIX = 'In DETT, use File » Save (Ctrl+S) to save the trace again as the .det in the same NITraces folder, replacing the refused file.';
const IOTRACE_EXPORT_FIX = 'In NI I/O Trace, open the .nitrace with File » Open and use File » Export, Comma Delimited, to write the .csv into the same NITraces folder.';
const REFUSED = 'so conversion refuses the run';

/**
 * The finding for the first trace refusal of inspectTraces, at `stage`, in the check's own words: { id, message, fix }
 * for its code. `inputs` and `pairOffset` tailor a few of them.
 */
function refusalFinding(stage, error, { pairOffset, captureUtcOffset }) {
  const reason = typeof error.code === 'string' ? error.code : null;
  if (stage === 'utc-offset' && reason === 'utc-offset-mismatch' && pairOffset !== null
    && error.message.includes('the DETT pair')) {
    return {
      id: 'utc-offset',
      level: 'fail',
      reason,
      message: `The DETT pair gives the UTC offset ${formatUtcOffset(pairOffset)}, not the capture offset ${formatUtcOffset(captureUtcOffset)}, so the .txt was exported in another time zone or setting.`,
      fix: 'On the capture\'s host, with its time zone unchanged, use File » Export (Ctrl+E) in DETT to write the .txt again into the same NITraces folder, with an absolute time of day.',
    };
  }
  const words = refusalWords(reason, pairOffset)[stage];
  const [message, fix] = words[reason] ?? words.default;
  return { id: stage, level: 'fail', reason, message: `${message}, ${REFUSED}.`, fix };
}

/**
 * The check's own words, [message, fix], for a refusal at each stage of inspectTraces, by the refusal's code; `default`
 * words any other code. `reason` and `pairOffset` tailor a few of them.
 */
function refusalWords(reason, pairOffset) {
  return {
    nitraces: {
      'two-traces': ['NITraces holds two files of one trace kind', 'Keep one file of each kind (.det, .txt, .nitrace, .csv) and one valid NI I/O Trace XML split set in NITraces.'],
      default: [`NITraces could not be read (${reason})`, 'Make NITraces a readable folder in the run folder that holds only this run\'s trace files.'],
    },
    'dett-det': {
      'limit-input': ['The DETT .det trace is larger than the converter reads', 'In DETT, set Maximum Events to at most 1,000,000 on the Data tab before the next capture, and save that trace with File » Save (Ctrl+S) into NITraces.'],
      'limit-records': ['The DETT .det trace has more records than the converter reads', 'In DETT, set Maximum Events to at most 1,000,000 on the Data tab before the next capture, and save that trace with File » Save (Ctrl+S) into NITraces.'],
      default: [`The DETT .det file is not a trace the converter reads (${reason})`, DETT_SAVE_FIX],
    },
    'dett-txt': {
      'no-utc-offset': ['The DETT text export holds local times of day and the run has no capture UTC offset', 'Use a capture that recorded both meta.utcOffsetMinutes (start) and meta.stopUtcOffsetMinutes (stop) in capture.json as integer minutes east of UTC, or convert with --utc-offset.'],
      'dett-text-relative-ambiguous': ['The text-only DETT export starts within 1 µs of midnight and could use relative time, which a UTC offset cannot disambiguate', 'Supply the matching .det and absolute-time .txt pair, or record and export again with an unambiguous absolute start time.'],
      'relative-time': ['The DETT .txt export has relative times, not absolute times of day', DETT_ABSOLUTE_FIX],
      'dett-pair': ['The DETT .txt export does not match its .det event by event', 'In DETT, open the trace saved as the .det and use File » Export (Ctrl+E) to write its .txt again into the same NITraces folder, with the default columns and an absolute time of day.'],
      'utc-offset-changes': ['The UTC offset of the DETT .txt export changes between events, as across a change of daylight saving time', 'Record DETT again on a stretch with one UTC offset, then save its .det and .txt into NITraces.'],
      'time-span': ['The DETT trace spans more than 12 hours, so the dates of its times of day are ambiguous', 'Record DETT again for less than 12 hours around the capture, then save its .det and .txt into NITraces.'],
      'bad-export': ['The DETT .txt export is not in the format the converter reads', 'In DETT, use File » Export (Ctrl+E) to write the .txt again into the same NITraces folder, tab-separated with the default columns and an absolute time of day.'],
      'limit-input': ['The DETT .txt export is larger than the converter reads', 'Record a shorter DETT trace around the capture, then save its .det and .txt into NITraces.'],
      'limit-records': ['The DETT .txt export has more records than the converter reads', 'Record a shorter DETT trace around the capture, then export its .txt into NITraces.'],
      default: [`The DETT .txt export could not be joined to its .det (${reason})`, 'In DETT, use File » Export (Ctrl+E) to write the .txt again from the trace saved as the .det, into the same NITraces folder, with an absolute time of day.'],
    },
    'utc-offset': {
      'dett-text-relative-ambiguous': ['The DETT .txt export starts at 00:00:00, as an export in relative time does, so the UTC offset it gives is not trusted', DETT_ABSOLUTE_FIX],
      'utc-offset-ambiguous': [
        `The DETT pair gives the UTC offset ${formatUtcOffset(pairOffset ?? 0)} or ${formatUtcOffset((pairOffset ?? 0) - 1440)}, a whole day apart, and the review entry cannot tell which`,
        'Convert this run with bin/drs-convert.mjs and --utc-offset to give its offset, and open the converted run.tdms; LBA\'s review entry cannot open it.',
      ],
      'utc-offset-changes': ['The capture UTC offset changes between capture start and stop', 'Record the capture and traces on a stretch with one UTC offset; LBA 3.1.0 records both offsets in capture.json.'],
      'utc-offset-mismatch': ['The supplied UTC offset does not agree with the LBA capture metadata', 'Use the capture-time offset recorded in capture.json, or correct the capture metadata before conversion.'],
      default: [`The run's UTC offset could not be derived (${reason})`, DETT_ABSOLUTE_FIX],
    },
    'iotrace-export': {
      'no-utc-offset': [
        'The NI I/O Trace export holds local times of day, and the run has no UTC offset',
        'Use a capture that recorded both meta.utcOffsetMinutes (start) and meta.stopUtcOffsetMinutes (stop) in capture.json as integer minutes east of UTC, or convert with --utc-offset.',
      ],
      'split-traces': ['The NI I/O Trace XML split set is incomplete or inconsistent', 'Keep one base XML file and its contiguous numbered parts together in NITraces, or export one unsplit XML file.'],
      'bad-export': ['The NI I/O Trace export is not in a format the converter reads', 'In NI I/O Trace, open the .nitrace with File » Open and use File » Export, Comma Delimited, to write a .csv into NITraces in place of the refused export.'],
      'time-span': ['The NI I/O Trace export spans more than 12 hours or steps back in time, so its calls cannot be dated', 'Record NI I/O Trace again for less than 12 hours around the capture, and export it into NITraces.'],
      'limit-input': ['The NI I/O Trace export is larger than the converter reads', 'Record NI I/O Trace for a shorter time around the capture, and export it into NITraces.'],
      default: [`The NI I/O Trace export could not be read (${reason})`, 'In NI I/O Trace, open the .nitrace with File » Open and use File » Export, Comma Delimited, to write a .csv into NITraces in place of the refused export.'],
    },
  };
}

/**
 * The closed set of trace-check rule IDs, each with the reason codes the check words itself: at a refusal stage, the
 * codes of its own words (any other code there gets the stage's default words); for every other rule, the one reason
 * it gives, null for none. DRS-REQ-027's draft bodies take their fixed text from these keys.
 */
export const TRACE_CHECK_RULES = Object.freeze(Object.fromEntries([
  ...Object.entries(refusalWords(null, null))
    .map(([stage, words]) => [stage, Object.freeze(Object.keys(words).filter((code) => code !== 'default'))]),
  ['utc-offset-expected', Object.freeze(['utc-offset-mismatch'])],
  ['trace-span-limit', Object.freeze(['uniform-limit'])],
  ...[
    'dett-no-events', 'dett-no-overlap', 'dett-before-start', 'dett-after-stop',
    'iotrace-no-calls', 'iotrace-no-overlap', 'iotrace-before-start', 'iotrace-after-stop', 'iotrace-history-depth',
    'capture-span', 'dett-txt-missing', 'iotrace-export-missing', 'no-traces',
  ].map((id) => [id, Object.freeze([null])]),
]));

/** The rule IDs of refusals at a stage of inspectTraces, whose reason is the refusal's code, open beyond their words. */
export const TRACE_REFUSAL_STAGES = Object.freeze(Object.keys(refusalWords(null, null)));

const seconds = (epochUs, t0Ns) => Number(epochUs * 1000n - t0Ns) / 1e9;
const rounded = (value) => Number(value.toFixed(3));
const LABVIEW_EPOCH_NS = 2_082_844_800n * 1_000_000_000n;
const DETT_TIMESTAMP = /^(\d{1,29})(?:\.(\d{1,28}))?$/;
const floorUs = (ns) => (ns - (((ns % 1000n) + 1000n) % 1000n)) / 1000n;

/**
 * A stamp's exact Unix ns: a dated export's `epochNs`, or a .det event's decimal `timeStamp` when it is a whole
 * number of ns. Null when the source keeps no exact instant or it disagrees with the stamp's `epochUs`.
 */
function exactNs(item) {
  let ns = null;
  if (typeof item?.epochNs === 'bigint') {
    ns = item.epochNs;
  } else if (typeof item?.timeStamp === 'string') {
    const match = DETT_TIMESTAMP.exec(item.timeStamp);
    const fraction = match?.[2] ?? '';
    if (match !== null && /^0*$/.test(fraction.slice(9))) {
      ns = BigInt(match[1]) * 1_000_000_000n + BigInt(fraction.slice(0, 9).padEnd(9, '0')) - LABVIEW_EPOCH_NS;
    }
  }
  return ns !== null && typeof item.epochUs === 'bigint' && floorUs(ns) === item.epochUs ? ns : null;
}

/**
 * The exact first and last Unix ns of the stamps that timing() measures, each decided on its own from the stamps in
 * its microsecond (the one timing() reports): an inexact stamp may lie anywhere in its microsecond, so an endpoint
 * whose microsecond holds one is null, whatever the stamps elsewhere are. Null when no stamp has an `epochUs`.
 */
function exactExtent(items) {
  if (!Array.isArray(items)) return null;
  let firstUs = null;
  let lastUs = null;
  for (const item of items) {
    if (typeof item?.epochUs !== 'bigint') continue;
    if (firstUs === null || item.epochUs < firstUs) firstUs = item.epochUs;
    if (lastUs === null || item.epochUs > lastUs) lastUs = item.epochUs;
  }
  if (firstUs === null) return null;
  const endpoint = (us, later) => {
    let found = null;
    for (const item of items) {
      if (item?.epochUs !== us) continue;
      const ns = exactNs(item);
      if (ns === null) return null;
      if (found === null || (later ? ns > found : ns < found)) found = ns;
    }
    return found;
  };
  return { firstNs: endpoint(firstUs, false), lastNs: endpoint(lastUs, true) };
}

/** { count, firstS, lastS } of the stamps' `epochUs` in seconds after T0: null for what is unknown. */
function timing(items, t0Ns) {
  if (!Array.isArray(items)) return { count: null, firstS: null, lastS: null };
  let first = null;
  let last = null;
  for (const item of items) {
    if (typeof item?.epochUs !== 'bigint') continue;
    if (first === null || item.epochUs < first) first = item.epochUs;
    if (last === null || item.epochUs > last) last = item.epochUs;
  }
  return { count: items.length, firstS: first === null ? null : seconds(first, t0Ns), lastS: last === null ? null : seconds(last, t0Ns) };
}

/** The timing findings of one trace against the capture span [0, spanS] (ADR-0014, decision 2). */
function timingFindings(trace, { count, firstS, lastS }, spanS) {
  const { prefix, name, items, empty, replace } = trace;
  if (count === 0) return [{ id: `${prefix}-no-${items}`, level: 'fail', reason: null, message: `The ${name} has no ${items}, so it cannot be reviewed.`, fix: empty }];
  if (firstS === null || spanS === null) return [];
  if (!(firstS <= spanS && lastS >= 0)) {
    return [{
      id: `${prefix}-no-overlap`, level: 'fail', reason: null,
      message: `The ${name}, from ${rounded(firstS)} s to ${rounded(lastS)} s, does not overlap the capture, from 0 s to ${rounded(spanS)} s, so it belongs to another run.`,
      fix: replace,
    }];
  }
  const findings = [];
  const beyond = `more than the ${TRACE_CHECK_TOLERANCE_S} s tolerance; its ${items} there cannot be matched to frames`;
  const next = `Continue if those ${items} are not needed; next time, start and stop ${trace.tool} within ${TRACE_CHECK_TOLERANCE_S} s of the capture.`;
  if (firstS < -TRACE_CHECK_TOLERANCE_S) {
    findings.push({ id: `${prefix}-before-start`, level: 'warn', reason: null, message: `The ${name} starts ${rounded(-firstS)} s before the capture start, ${beyond}.`, fix: next });
  }
  if (lastS > spanS + TRACE_CHECK_TOLERANCE_S) {
    findings.push({ id: `${prefix}-after-stop`, level: 'warn', reason: null, message: `The ${name} stops ${rounded(lastS - spanS)} s after the capture stop, ${beyond}.`, fix: next });
  }
  return findings;
}

const DETT = Object.freeze({
  prefix: 'dett', name: 'DETT trace', items: 'events', tool: 'DETT',
  empty: 'Record DETT during the capture and save its .det and .txt into NITraces, or remove the empty trace.',
  replace: 'Replace the DETT .det and .txt with the ones recorded during this capture, or remove them from NITraces.',
});
const IOTRACE = Object.freeze({
  prefix: 'iotrace', name: 'NI I/O Trace export', items: 'calls', tool: 'NI I/O Trace',
  empty: 'Record NI I/O Trace during the capture and export it into NITraces, or remove the empty export.',
  replace: 'Replace the NI I/O Trace files with the ones recorded during this capture, or remove them from NITraces.',
});

async function readCaptureOf(runPath) {
  const file = join(runPath, 'capture.json');
  const info = await stat(file).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (info === null) refuse('bad-run-folder', 'the run folder has no capture.json');
  if (!info.isFile()) refuse('bad-input', 'the run\'s capture.json is not a file');
  // Read through one handle opened with O_NONBLOCK on POSIX and checked again: a named pipe put in place of the checked
  // file is refused, not waited on. Node.js on Windows has no such flag (it is 0 there), so there the check on the
  // opened handle is all that refuses what is not a file.
  const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  let text;
  try {
    if (!(await handle.stat()).isFile()) refuse('bad-input', 'the run\'s capture.json is not a file');
    text = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
  try {
    return readCapture(text);
  } catch (error) {
    if (error instanceof ConvertRefusal) refuse(error.code, `the run's capture.json was refused (${error.code})`);
    throw error;
  }
}

/**
 * Check a run's traces (DRS-REQ-024). Returns the `drs-trace-check@1` result:
 * { schema, verdict, inputs, utcOffset, capture, dett, ioTrace, findings }. A folder that is not an LBA run, or whose
 * capture.json is missing or refused, is refused with a ConvertRefusal whose message names no path or content.
 *
 * @param {object} options
 * @param {string} options.runDir the LBA run folder, named run-<uuid>
 * @param {number} [options.expectUtcOffset] expected UTC offset, in minutes east of UTC
 * @param {Function} [options.dett] the DETT source, as convertRun's
 * @param {object} [options.dettLimits] { dettMaxMib, dettMaxRecords } for the default DETT source and a text-only
 *   DETT export's record limit; checked and copied (dettOptions) before anything is read, also when `dett` is given,
 *   so an invalid limit is refused with a RangeError and opens nothing. The check takes no source digest and has no
 *   opaque-reader guard: those are convertRun's (ADR-0023 decision 1).
 * @param {Function} [options.visa] the NI I/O Trace source, as convertRun's
 */
export async function checkTraces(options) {
  return (await traceCheckDetails(options)).check;
}

/**
 * checkTraces' result as `check`, with `instants`: for `dett` and `ioTrace`, { firstNs, lastNs } as exact Unix ns of
 * the stamps behind firstS and lastS, each null when the trace source does not keep that end exactly (DRS-REQ-027
 * matches a step marker only at an exact instant), or null for a trace without stamps. The instants are not part of
 * drs-trace-check@1.
 */
export async function traceCheckDetails({ runDir, expectUtcOffset, dett, dettLimits = {}, visa }) {
  const dettOpts = dettOptions(dettLimits);
  if (expectUtcOffset !== undefined) checkUtcOffset(expectUtcOffset, 'expectUtcOffset');
  const runPath = resolve(runDir);
  if (!RUN_DIRECTORY.test(basename(runPath))) refuse('bad-run-folder', 'the folder is not an LBA run folder (run-<uuid>)');
  if (!(await stat(runPath).catch(() => null))?.isDirectory()) refuse('bad-run-folder', 'the run folder is not a folder');
  const capture = await readCaptureOf(runPath);
  const t0Ns = unixMsToNs(capture.capture.startMs);
  const durationMs = capture.capture.durationMs;
  const spanS = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs / 1000 : null;

  const progress = {};
  let traces = null;
  let refusal = null;
  try {
    traces = await inspectTraces({
      runPath, t0Ns, dett, dettLimits: dettOpts, ...(visa ? { visa } : {}),
      captureUtcOffset: capture.meta.utcOffsetMinutes, stopUtcOffset: capture.meta.stopUtcOffsetMinutes, progress,
    });
  } catch (error) {
    if (typeof error?.code !== 'string') throw error;
    refusal = { stage: progress.stage, error };
  }

  const files = progress.nitraceFiles ?? [];
  const has = (...kinds) => files.some((name) => kinds.includes(traceKindOf(name)));
  const inputs = {
    dettDet: 'dettSource' in progress
      ? progress.dettSource !== null && progress.dettSource.trace?.sourceFormat !== 'text-only'
      : has('.det'),
    dettTxt: has('.txt'),
    ioTraceCapture: has('.nitrace'),
    ioTraceExport: 'visaSource' in progress ? progress.visaSource !== null : has('.xml', '.csv'),
  };
  const pairOffset = typeof progress.pairOffset === 'number' ? progress.pairOffset : null;
  const utcOffset = typeof capture.meta.utcOffsetMinutes === 'number'
    ? { minutes: capture.meta.utcOffsetMinutes, source: 'capture' }
    : pairOffset !== null ? { minutes: pairOffset, source: 'dett-pair' }
      : expectUtcOffset !== undefined ? { minutes: expectUtcOffset, source: 'expected' }
        : { minutes: null, source: 'none' };

  const findings = [];
  if (refusal !== null) findings.push(refusalFinding(refusal.stage, refusal.error, {
    pairOffset, captureUtcOffset: capture.meta.utcOffsetMinutes,
  }));
  const relativeExport = refusal?.error.code === 'dett-text-relative-ambiguous';
  if (capture.meta.utcOffsetMinutes !== undefined && expectUtcOffset !== undefined
    && capture.meta.utcOffsetMinutes !== expectUtcOffset) {
    findings.push({
      id: 'utc-offset-expected', level: 'fail', reason: 'utc-offset-mismatch',
      message: `The capture UTC offset ${formatUtcOffset(capture.meta.utcOffsetMinutes)} differs from the expected ${formatUtcOffset(expectUtcOffset)}.`,
      fix: 'Check the expected offset against the capture-time metadata, not the review machine\'s current time zone.',
    });
  } else if (pairOffset !== null && expectUtcOffset !== undefined && !relativeExport
    && ((((pairOffset - expectUtcOffset) % 1440) + 1440) % 1440 !== 0)) {
    findings.push({
      id: 'utc-offset-expected', level: 'fail', reason: 'utc-offset-mismatch',
      message: `The DETT pair gives the UTC offset ${formatUtcOffset(pairOffset)}, not the expected ${formatUtcOffset(expectUtcOffset)}, so the .txt was exported in another time zone or setting.`,
      fix: 'On the capture\'s host, with its time zone unchanged, use File » Export (Ctrl+E) in DETT to write the .txt again into the same NITraces folder, with an absolute time of day.',
    });
  }

  const dettTrace = (traces?.dettSource ?? progress.dettSource)?.trace;
  const dettTiming = dettTrace ? timing(dettTrace.events, t0Ns) : timing(null, t0Ns);
  const visaSource = traces?.visaSource ?? progress.visaSource;
  const visaTiming = traces?.visaSource ? timing(traces.visaSource.calls, t0Ns) : { ...timing(null, t0Ns), count: Array.isArray(visaSource?.calls) ? visaSource.calls.length : null };
  findings.push(...timingFindings(DETT, dettTiming, spanS), ...timingFindings(IOTRACE, visaTiming, spanS));
  if (visaTiming.count === IOTRACE_DEFAULT_HISTORY_DEPTH && visaTiming.firstS !== null && visaTiming.firstS > TRACE_CHECK_TOLERANCE_S) {
    findings.push({
      id: 'iotrace-history-depth', level: 'warn', reason: null,
      message: `The NI I/O Trace export holds exactly ${IOTRACE_DEFAULT_HISTORY_DEPTH} calls, NI I/O Trace's default Call history depth, and starts ${rounded(visaTiming.firstS)} s after the capture start, so the calls before its first one were probably dropped.`,
      fix: 'Before the next capture, with NI I/O Trace capture stopped, raise Call history depth in Tools » Options above the number of calls you expect, or turn on file logging, then capture again.',
    });
  }
  if (spanS === null && (dettTiming.firstS !== null || visaTiming.firstS !== null)) {
    findings.push({
      id: 'capture-span', level: 'warn', reason: null,
      message: 'The run\'s capture.json gives no capture duration, so the traces\' timing against the capture was not checked.',
      fix: 'Select a run that LBA finished recording, or check the trace timing in the review.',
    });
  }
  if (traces !== null) {
    const limit = await traceUniformLimit({ runPath, capture, traces });
    if (limit !== null) {
      findings.push({
        id: 'trace-span-limit', level: 'fail', reason: limit.code,
        message: `The traces span so long a time around the capture that the converter refuses the run's Uniform group (${limit.reason}).`,
        fix: 'Replace the traces with ones recorded only around this capture, or remove them from NITraces.',
      });
    }
  }
  if (dettTrace && !inputs.dettTxt && refusal?.error.code !== 'no-utc-offset') {
    findings.push({
      id: 'dett-txt-missing', level: 'warn', reason: null,
      message: 'The DETT .det has no .txt export, so its events have no VI or event names and the run has no UTC offset from the DETT pair.',
      fix: DETT_EXPORT_FIX,
    });
  }
  if (inputs.ioTraceCapture && !inputs.ioTraceExport) {
    findings.push({
      id: 'iotrace-export-missing', level: 'warn', reason: null,
      message: 'The NI I/O Trace .nitrace has no .xml or .csv export, and the converter reads only an export, so the review has no I/O Trace calls.',
      fix: IOTRACE_EXPORT_FIX,
    });
  }
  // LBA records the capture origin in both fields; missing or conflicting evidence keeps the warning.
  const linuxCapture = capture.capture.plane === 'LINUX' && capture.meta.plane === 'LINUX';
  if (!linuxCapture && progress.nitraceFiles !== undefined && !Object.values(inputs).some(Boolean) && !findings.some((f) => f.level === 'fail')) {
    findings.push({
      id: 'no-traces', level: 'warn', reason: null,
      message: 'The run has no DETT or NI I/O Trace files, so the review has no trace channels.',
      fix: 'Continue without traces, or record DETT and NI I/O Trace around the next capture and save them into its NITraces folder (ADR-0014).',
    });
  }

  const verdict = FINDING_LEVELS.find((level) => findings.some((f) => f.level === level)) ?? 'pass';
  const check = {
    schema: TRACE_CHECK_SCHEMA,
    verdict,
    inputs,
    utcOffset,
    capture: { spanS },
    dett: { events: dettTiming.count, firstS: dettTiming.firstS, lastS: dettTiming.lastS },
    ioTrace: { calls: visaTiming.count, firstS: visaTiming.firstS, lastS: visaTiming.lastS },
    findings,
  };
  const instants = {
    dett: dettTrace ? exactExtent(dettTrace.events) : null,
    ioTrace: traces?.visaSource ? exactExtent(traces.visaSource.calls) : null,
  };
  return { check, instants };
}

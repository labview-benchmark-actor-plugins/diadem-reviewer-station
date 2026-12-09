import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import draftSchema from './drs-findings-draft.schema.json' with { type: 'json' };
import {
  ConvertRefusal, RUN_DIRECTORY, RUN_FILE, RUN_SCHEMA, SOURCE_DIGEST_MAX_MIB, STATION_MARKER_KIND, checkStationRoot,
  onDiskName, parseStationMarkers, readCapture, runSourceDigest, sourceDigestBudget,
} from './convert.mjs';
import { assertSupportedSchema, validateSchema } from './json-schema.mjs';
import { parseUtcOffset } from './text-exports.mjs';
import { tdmsTimeToUnixNs, readTdms } from './tdms-reader.mjs';
import { traceCheckDetails } from './trace-check.mjs';
import { unixMsToNs } from './tdms-writer.mjs';

export const FINDING_DRAFT_SCHEMA = 'drs-findings-draft@1';
const LBA_TARGET = 'svelderrainruiz/labview-benchmark-actor';
const IE_TARGET = 'labview-benchmark-actor-plugins/labview-icon-editor';
const AF_TARGET = 'labview-benchmark-actor-plugins/actor-framework';
const refusal = 'The converted run artifacts are missing or inconsistent. Convert the run under this station root, then retry; nothing was written.';
const outOfContract = 'A finding draft did not conform to drs-findings-draft@1, so no drafts were returned. Report this station defect with the station release; nothing was written.';
const LABVIEW_MAX_LENGTH = draftSchema.properties.environment.properties.labview.maxLength;
assertSupportedSchema(draftSchema);

export function findingFingerprint(runId, kind, locator) {
  const input = `drs-finding/v1|${runId}|${kind}|${locator}`;
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16);
}

export function appendDrafts(target, additions) {
  for (const draft of additions) target.push(draft);
}

function safeRunTarget(capture, meta) {
  const subject = String(capture.subject ?? meta.subject ?? '').trim().toLowerCase();
  if (['ie', 'icon-editor', 'labview-icon-editor', IE_TARGET].includes(subject)) return IE_TARGET;
  if (['af', 'actor-framework', AF_TARGET].includes(subject)) return AF_TARGET;
  return LBA_TARGET;
}

function safeEnvironment(capture, meta) {
  const rawLabview = capture.labview ?? capture.labviewVersion ?? meta.labview ?? meta.labviewVersion ?? '';
  // Runs of whitespace become one space, so padding cannot carry a recognized version past the schema's limit.
  const normalizedLabview = typeof rawLabview === 'string' ? rawLabview.replace(/\s+/g, ' ').trim() : '';
  const labview = normalizedLabview.length <= LABVIEW_MAX_LENGTH
    && /^(?:LabVIEW(?: Community Edition)?(?: Version)? )?\d{4}(?: Q[1-4])?(?: 64-bit| \(64-bit\))?(?: [0-9]{1,6}(?:\.[0-9]{1,6}){1,2}[a-z]?[0-9]{0,6})?$/.test(normalizedLabview)
    ? normalizedLabview : '';
  const planes = [capture.plane, meta.plane].filter((value) => value === 'WIN' || value === 'LINUX');
  const plane = planes.length > 0 && planes.every((value) => value === planes[0]) ? planes[0] : '';
  const rawOs = capture.os ?? meta.os;
  const os = plane === 'WIN' ? 'Windows' : plane === 'LINUX' ? 'Linux'
    : planes.length === 0 && (rawOs === 'Windows' || rawOs === 'Linux') ? rawOs : '';
  const rawCommit = capture.commit ?? meta.commit ?? meta.gitCommit ?? '';
  const commit = typeof rawCommit === 'string' && /^[0-9a-f]{7,64}$/i.test(rawCommit) ? rawCommit : '';
  return { labview, os, commit };
}

function unixNsToIso(ns) {
  const wholeMs = ns >= 0n ? ns / 1_000_000n : (ns - 999_999n) / 1_000_000n;
  const remainderNs = ns - wholeMs * 1_000_000n;
  const date = new Date(Number(wholeMs));
  if (!Number.isFinite(date.getTime())) throw new RangeError('timestamp is outside the supported range');
  const iso = date.toISOString();
  const msWithinSecond = ((wholeMs % 1000n) + 1000n) % 1000n;
  const fraction = `${msWithinSecond.toString().padStart(3, '0')}${remainderNs.toString().padStart(6, '0')}`;
  return `${iso.slice(0, -5)}.${fraction}Z`;
}

function makeDraft({ runId, kind, locator, title, body, target, preselected, evidence, environment, verdict }) {
  return {
    schema: FINDING_DRAFT_SCHEMA,
    run_id: runId,
    kind,
    ...(verdict === undefined ? {} : { verdict }),
    title,
    body_markdown: body,
    proposed_target: target,
    preselected,
    locator,
    fingerprint: findingFingerprint(runId, kind, locator),
    evidence,
    environment,
  };
}

const STEP_LABEL = /^(ie|af)\/(\d+)\/(\d+)\/(\d+)\s+(?:pass|fail|blocked|done)$/i;

/**
 * capture.json's recognized step markers by their exact Unix ns, built once per request so that each lookup is one
 * map access: at an instant with several, the first in capture order wins; other markers are skipped.
 */
function stepMarkerIndex(capture, t0Ns) {
  const steps = new Map();
  if (!Array.isArray(capture.markers)) return steps;
  for (const marker of capture.markers) {
    if (marker === null || typeof marker !== 'object' || !Number.isFinite(marker.instantMs)
      || typeof marker.label !== 'string') continue;
    const match = STEP_LABEL.exec(marker.label);
    if (match === null) continue;
    const scaled = marker.instantMs * 1e6;
    if (!Number.isFinite(scaled)) continue;
    const markerNs = t0Ns + BigInt(Math.round(scaled));
    if (steps.has(markerNs)) continue;
    steps.set(markerNs, {
      step_id: `${match[1].toLowerCase()}/${match[2]}/${match[3]}/${match[4]}`,
      ni_test_id: match[2],
    });
  }
  return steps;
}

function stepEvidence(steps, instantNs) {
  const step = steps.get(instantNs);
  return step === undefined ? {} : { ...step };
}

function markerRows(tdms) {
  const group = tdms.groups.get('Markers');
  if (!group) throw new Error('marker group missing');
  const required = ['Time_s', 'Time', 'Id', 'Kind', 'Label'].map((name) => group.channels.get(name));
  if (required.some((channel) => !channel) || required[0].type !== 'float64' || required[1].type !== 'timestamp'
    || required.slice(2).some((channel) => channel.type !== 'string')) throw new Error('marker channels invalid');
  const length = required[0].values.length;
  if (required.some((channel) => channel.values.length !== length)) throw new Error('marker channel lengths differ');
  return Array.from({ length }, (_, index) => ({
    timeS: required[0].values[index],
    timeNs: tdmsTimeToUnixNs(required[1].values[index]),
    id: required[2].values[index],
    kind: required[3].values[index],
    label: required[4].values[index],
  }));
}

function assertMarkersConsistent(markers, rows, t0Ns) {
  const converted = rows.filter((row) => row.kind === STATION_MARKER_KIND);
  if (converted.length !== markers.length) throw new Error('marker count differs');
  const counts = new Map();
  const keyOf = (id, label, timeNs) => JSON.stringify([id, label, timeNs.toString()]);
  for (const row of converted) {
    const key = keyOf(row.id, row.label, row.timeNs);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const marker of markers) {
    const id = marker.id ?? '';
    const timeNs = t0Ns + BigInt(Math.round(marker.instantMs * 1e6));
    const key = keyOf(id, marker.label, timeNs);
    const count = counts.get(key) ?? 0;
    if (count === 0) throw new Error('sidecar marker differs from converted marker');
    if (count === 1) counts.delete(key);
    else counts.set(key, count - 1);
  }
}

function validateTimedGroups(tdms, t0Ns) {
  const groups = [...tdms.groups.entries()];
  const timedGroups = [];
  for (let groupOrdinal = 0; groupOrdinal < groups.length; groupOrdinal += 1) {
    const [name, group] = groups[groupOrdinal];
    if (name === 'Uniform') continue;
    const timeS = group.channels.get('Time_s');
    const time = group.channels.get('Time');
    if (!timeS || !time || timeS.type !== 'float64' || time.type !== 'timestamp'
      || timeS.values.length !== time.values.length) throw new Error('timing channels invalid');
    const length = timeS.values.length;
    for (const channel of group.channels.values()) {
      if (channel.values.length !== length) throw new Error('sample channel lengths differ');
    }
    const timesNs = time.values.map(tdmsTimeToUnixNs);
    for (let sample = 0; sample < length; sample += 1) {
      const expected = Number(timesNs[sample] - t0Ns) / 1e9;
      if (!Number.isFinite(timeS.values[sample]) || Math.abs(timeS.values[sample] - expected) > 1e-9) {
        throw new Error('time channels disagree');
      }
      if (sample > 0 && timesNs[sample] < timesNs[sample - 1]) throw new Error('sample times go backwards');
    }
    timedGroups.push({ name, groupOrdinal, group, timesNs });
  }
  return timedGroups;
}

function medianTwice(intervals) {
  const sorted = [...intervals].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle] * 2n
    : sorted[middle - 1] + sorted[middle];
}

function timingDrafts({ runId, groups, target, environment, t0Ns, steps }) {
  const drafts = [];
  for (const { groupOrdinal, group, timesNs } of groups) {
    for (const [channelOrdinal, [channelName, channel]] of [...group.channels.entries()].entries()) {
      if (channelName === 'Time_s' || channelName === 'Time') continue;
      const samples = channel.values.flatMap((value, index) => (
        (typeof value === 'number' && !Number.isNaN(value)) || typeof value === 'bigint'
          ? [{ index, timeNs: timesNs[index] }]
          : []
      ));
      if (samples.length < 2) continue;
      const intervals = samples.slice(1).map((sample, index) => ({
        earlierSample: samples[index].index,
        durationNs: sample.timeNs - samples[index].timeNs,
      }));
      const threshold = medianTwice(intervals.map(({ durationNs }) => durationNs));
      for (const { earlierSample, durationNs } of intervals) {
        if (durationNs <= threshold) continue;
        const startNs = timesNs[earlierSample];
        const locator = `group:${groupOrdinal}|channel:${channelOrdinal}|sample:${earlierSample}`;
        const evidence = [{
          kind: 'timing-gap',
          relative_time_s: Number(startNs - t0Ns) / 1e9,
          absolute_time: unixNsToIso(startNs),
          duration_s: Number(durationNs) / 1e9,
          ...stepEvidence(steps, startNs),
        }];
        drafts.push(makeDraft({
          runId, kind: 'timing-gap', locator,
          title: `Timing gap in group ${groupOrdinal}, channel ${channelOrdinal}`,
          body: 'A sampled interval exceeded twice the median interval for this channel.',
          target, preselected: true, evidence, environment,
        }));
      }
    }
  }
  return drafts;
}

const OFFSET_HINT = 'Use a capture whose capture.json records meta.utcOffsetMinutes and meta.stopUtcOffsetMinutes, or convert the run with --utc-offset.';
const DETT_ABSOLUTE_HINT = 'In DETT, choose an absolute time of day on the General page of the Options dialog box, then write the .txt again into NITraces with File » Export (Ctrl+E).';
const DETT_EVENTS_HINT = 'Before the next capture, lower Maximum Events on the Data tab in DETT so the trace stays within the converter\'s limits, then save it into NITraces with File » Save (Ctrl+S).';
const DETT_SHORTER_HINT = 'Record a shorter DETT trace around the capture, then save its .det and .txt into NITraces.';
const IOTRACE_CSV_HINT = 'In NI I/O Trace, open the .nitrace with File » Open and use File » Export, Comma Delimited, to write a .csv into NITraces in place of the refused export.';
const DETT_EDGE_HINT = 'Continue if those events are not needed; next time, start and stop DETT within the trace-check tolerance of the capture.';
const IOTRACE_EDGE_HINT = 'Continue if those calls are not needed; next time, start and stop NI I/O Trace within the trace-check tolerance of the capture.';

/**
 * The fixed text of a trace-check draft (DRS-REQ-027): [rule ID, reason code or null, reason, corrective hint], keyed
 * by the trace check's closed rule set (TRACE_CHECK_RULES of src/trace-check.mjs). Each sentence is a constant: none
 * holds anything read from the run or from the check's own message and fix, which can name files, counts and times.
 */
export const TRACE_FINDING_TEXT = Object.freeze([
  ['nitraces', 'two-traces', 'NITraces holds two files of one trace kind, so conversion refuses the run.',
    'Keep one file of each trace kind (.det, .txt, .nitrace, .csv) and one complete NI I/O Trace XML split set in NITraces.'],
  ['dett-det', 'limit-input', 'The DETT .det trace is larger than the converter reads, so conversion refuses the run.', DETT_EVENTS_HINT],
  ['dett-det', 'limit-records', 'The DETT .det trace has more records than the converter reads, so conversion refuses the run.', DETT_EVENTS_HINT],
  ['dett-txt', 'no-utc-offset',
    'The DETT text export holds local times of day and the run has no capture UTC offset, so its events cannot be dated and conversion refuses the run.',
    OFFSET_HINT],
  ['dett-txt', 'dett-text-relative-ambiguous',
    'The text-only DETT export starts at midnight, as an export in relative time does, so no UTC offset can date it and conversion refuses the run.',
    'Supply the matching .det with its absolute-time .txt export, or record and export the trace again with an absolute time of day.'],
  ['dett-txt', 'relative-time', 'The DETT .txt export has relative times, not absolute times of day, so conversion refuses the run.', DETT_ABSOLUTE_HINT],
  ['dett-txt', 'dett-pair', 'The DETT .txt export does not match its .det event by event, so conversion refuses the run.',
    'In DETT, open the trace saved as the .det and write its .txt again into NITraces with File » Export (Ctrl+E), with the default columns and an absolute time of day.'],
  ['dett-txt', 'utc-offset-changes',
    'The UTC offset of the DETT .txt export changes between events, as across a change of daylight saving time, so conversion refuses the run.',
    'Record DETT again over a stretch with one UTC offset, then save its .det and .txt into NITraces.'],
  ['dett-txt', 'time-span',
    'The times of day of the DETT trace span more than 12 hours or step back in time, so their dates are ambiguous and conversion refuses the run.',
    'Record DETT again for less than 12 hours around the capture, then save its .det and .txt into NITraces.'],
  ['dett-txt', 'bad-export', 'The DETT .txt export is not in the format the converter reads, so conversion refuses the run.',
    'In DETT, write the .txt again into NITraces with File » Export (Ctrl+E), tab-separated with the default columns and an absolute time of day.'],
  ['dett-txt', 'limit-input', 'The DETT .txt export is larger than the converter reads, so conversion refuses the run.', DETT_SHORTER_HINT],
  ['dett-txt', 'limit-records', 'The DETT .txt export has more records than the converter reads, so conversion refuses the run.', DETT_SHORTER_HINT],
  ['utc-offset', 'dett-text-relative-ambiguous',
    'The DETT .txt export starts at midnight, as an export in relative time does, so the UTC offset of the DETT pair is not trusted and conversion refuses the run.',
    DETT_ABSOLUTE_HINT],
  ['utc-offset', 'utc-offset-ambiguous',
    'The DETT pair gives two UTC offsets a whole day apart and the run records none to choose between them, so conversion refuses the run.',
    'Convert the run with --utc-offset to give its offset, then open the converted run directly, because the review entry of LBA cannot open it.'],
  ['utc-offset', 'utc-offset-changes',
    'The capture UTC offset changes between capture start and stop, so local trace times of day cannot be dated and conversion refuses the run.',
    'Record the capture and its traces over a stretch with one UTC offset.'],
  ['utc-offset', 'utc-offset-mismatch',
    'The UTC offset in capture.json does not agree with another offset for the run, such as the one the DETT pair gives, so conversion refuses the run.',
    'Write the DETT .txt again on the capture\'s host, with its time zone unchanged and an absolute time of day, and check that capture.json records the capture-time UTC offset.'],
  ['iotrace-export', 'no-utc-offset',
    'The NI I/O Trace export holds local times of day and the run has no capture UTC offset, so its calls cannot be dated and conversion refuses the run.',
    OFFSET_HINT],
  ['iotrace-export', 'split-traces', 'The NI I/O Trace XML split set is incomplete or inconsistent, so conversion refuses the run.',
    'Keep one base XML file and its contiguous numbered parts together in NITraces, or export one unsplit XML file.'],
  ['iotrace-export', 'bad-export', 'The NI I/O Trace export is not in a format the converter reads, so conversion refuses the run.', IOTRACE_CSV_HINT],
  ['iotrace-export', 'time-span',
    'The NI I/O Trace export spans more than 12 hours or steps back in time, so its calls cannot be dated and conversion refuses the run.',
    'Record NI I/O Trace again for less than 12 hours around the capture, and export it into NITraces.'],
  ['iotrace-export', 'limit-input', 'The NI I/O Trace export is larger than the converter reads, so conversion refuses the run.',
    'Record NI I/O Trace for a shorter time around the capture, and export it into NITraces.'],
  ['utc-offset-expected', 'utc-offset-mismatch',
    'The UTC offset of the run, from capture.json or the DETT pair, differs from the offset the check expected.',
    'Check the expected offset against the capture-time metadata, not the review machine\'s time zone, and write a disagreeing DETT .txt again on the capture\'s host.'],
  ['trace-span-limit', 'uniform-limit',
    'The traces span so long a time around the capture that the converter refuses the Uniform group of the run.',
    'Replace the traces with ones recorded only around this capture, or remove them from NITraces.'],
  ['dett-no-events', null, 'The DETT trace has no events, so it cannot be reviewed.',
    'Record DETT during the capture and save its .det and .txt into NITraces, or remove the empty trace.'],
  ['dett-no-overlap', null, 'The DETT trace does not overlap the capture, so it belongs to another run.',
    'Replace the DETT .det and .txt with the ones recorded during this capture, or remove them from NITraces.'],
  ['dett-before-start', null,
    'The DETT trace starts before the capture start by more than the trace-check tolerance, so its events there cannot be matched to frames.',
    DETT_EDGE_HINT],
  ['dett-after-stop', null,
    'The DETT trace stops after the capture stop by more than the trace-check tolerance, so its events there cannot be matched to frames.',
    DETT_EDGE_HINT],
  ['iotrace-no-calls', null, 'The NI I/O Trace export has no calls, so it cannot be reviewed.',
    'Record NI I/O Trace during the capture and export it into NITraces, or remove the empty export.'],
  ['iotrace-no-overlap', null, 'The NI I/O Trace export does not overlap the capture, so it belongs to another run.',
    'Replace the NI I/O Trace files with the ones recorded during this capture, or remove them from NITraces.'],
  ['iotrace-before-start', null,
    'The NI I/O Trace export starts before the capture start by more than the trace-check tolerance, so its calls there cannot be matched to frames.',
    IOTRACE_EDGE_HINT],
  ['iotrace-after-stop', null,
    'The NI I/O Trace export stops after the capture stop by more than the trace-check tolerance, so its calls there cannot be matched to frames.',
    IOTRACE_EDGE_HINT],
  ['iotrace-history-depth', null,
    'The NI I/O Trace export holds exactly as many calls as the default Call history depth of NI I/O Trace and starts after the capture start, so its earlier calls were probably dropped.',
    'Before the next capture, raise Call history depth in Tools » Options of NI I/O Trace above the number of calls you expect, or turn on file logging, then capture again.'],
  ['capture-span', null,
    'The capture.json of the run gives no capture duration, so the timing of the traces against the capture was not checked.',
    'Select a run that LBA finished recording, or check the trace timing in the review.'],
  ['dett-txt-missing', null,
    'The DETT .det has no .txt export, so its events have no VI or event names and the run has no UTC offset from the DETT pair.',
    'In DETT, use File » Export (Ctrl+E) to write the .txt into the same NITraces folder, with an absolute time of day.'],
  ['iotrace-export-missing', null,
    'The NI I/O Trace .nitrace has no .xml or .csv export, and the converter reads only an export, so the review has no I/O Trace calls.',
    'In NI I/O Trace, open the .nitrace with File » Open and use File » Export, Comma Delimited, to write a .csv into the same NITraces folder.'],
  ['no-traces', null, 'The run has no DETT or NI I/O Trace files, so the review has no trace channels.',
    'Continue without traces, or record DETT and NI I/O Trace around the next capture and save them into its NITraces folder.'],
].map((row) => Object.freeze(row)));

/** The one sentence of a trace-check draft whose rule ID or reason code has no fixed text. */
export const TRACE_FINDING_FALLBACK = 'This draft has no fixed text for the rule and its reason, so read the reason and the corrective step in the trace-check report of the station for this run.';

const TRACE_FINDING_INDEX = new Map();
for (const [id, reason, text, hint] of TRACE_FINDING_TEXT) {
  if (!TRACE_FINDING_INDEX.has(id)) TRACE_FINDING_INDEX.set(id, new Map());
  TRACE_FINDING_INDEX.get(id).set(reason, `Reason: ${text}\n\nCorrective hint: ${hint}`);
}

/**
 * A trace-check draft's body: the rule and level, then the fixed reason and corrective hint for its rule ID and reason
 * code, or TRACE_FINDING_FALLBACK for a pair without them. The rule ID matched /^[a-z0-9-]+$/ and the level is fail or
 * warn; nothing else of the finding is written, and its reason is only a key.
 */
function traceBody(finding, verdict) {
  const reason = typeof finding.reason === 'string' ? finding.reason : null;
  const text = TRACE_FINDING_INDEX.get(finding.id)?.get(reason) ?? TRACE_FINDING_FALLBACK;
  return `Trace-check rule \`${finding.id}\` reported \`${verdict}\`.\n\n${text}`;
}

function traceSubject(finding, check) {
  if (finding.id === 'utc-offset') {
    if (check.inputs.dettTxt || check.inputs.dettDet) return 'dett';
    if (check.inputs.ioTraceExport || check.inputs.ioTraceCapture) return 'iotrace';
    return 'run';
  }
  if (finding.id === 'utc-offset-expected') return check.utcOffset.source === 'dett-pair' ? 'dett' : 'run';
  if (finding.id.startsWith('dett')) return 'dett';
  if (finding.id.startsWith('iotrace')) return 'iotrace';
  return 'run';
}

function traceEvidence(finding, check, instants, t0Ns, steps) {
  const trace = finding.id.startsWith('dett') ? 'dett' : finding.id.startsWith('iotrace') ? 'ioTrace' : null;
  const summary = trace === null ? null : check[trace];
  if (!summary) return [];
  const atLast = finding.id.endsWith('after-stop');
  const relative = atLast ? summary.lastS : summary.firstS;
  if (typeof relative !== 'number' || !Number.isFinite(relative)) return [];
  // Step IDs need the instant exactly: the summary's seconds come from whole microseconds, so an end that the trace
  // does not keep exactly gets none.
  const extent = instants?.[trace] ?? null;
  const exactNs = extent === null ? null : atLast ? extent.lastNs : extent.firstNs;
  const instantNs = exactNs ?? t0Ns + BigInt(Math.round(relative * 1e9));
  return [{
    kind: 'trace-check',
    relative_time_s: exactNs === null ? relative : Number(exactNs - t0Ns) / 1e9,
    absolute_time: unixNsToIso(instantNs),
    duration_s: 0,
    ...(exactNs === null ? {} : stepEvidence(steps, exactNs)),
  }];
}

function traceDrafts({ runId, check, instants, target, environment, t0Ns, steps }) {
  if (check.verdict === 'pass') return [];
  return check.findings
    .filter((finding) => finding.level === 'fail' || finding.level === 'warn')
    .map((finding) => {
      if (typeof finding.id !== 'string' || !/^[a-z0-9-]+$/.test(finding.id)) throw new Error('trace rule id invalid');
      const subject = traceSubject(finding, check);
      const locator = `${finding.id}|${subject}`;
      const verdict = finding.level;
      return makeDraft({
        runId,
        kind: 'trace-check',
        locator,
        title: `Trace check ${verdict}: ${finding.id}`,
        body: traceBody(finding, verdict),
        target: LBA_TARGET,
        preselected: true,
        evidence: traceEvidence(finding, check, instants, t0Ns, steps),
        environment,
        verdict,
      });
    });
}

async function regularFile(path) {
  const info = await lstat(path).catch(() => null);
  return info !== null && info.isFile() && !info.isSymbolicLink();
}

// O_NONBLOCK on POSIX, so a named pipe put in place of a checked file is opened without waiting for a writer and then
// refused by the check on the opened handle; O_NOFOLLOW too for the station artifacts, never links. Node.js on Windows
// has neither flag (each is 0 there), so there is no non-blocking or no-follow open on Windows: there the regular-file
// check on the same opened handle is what refuses anything else.
const RUN_INPUT_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
const STATION_OPEN_FLAGS = RUN_INPUT_OPEN_FLAGS | (fsConstants.O_NOFOLLOW ?? 0);

/** The bytes of `path`, read through one handle opened with `flags` that must be a regular file (ADR-0023 decision 1). */
async function readOpenedFile(path, flags) {
  const handle = await open(path, flags);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('not a regular file');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** A station artifact's bytes, or null when it is absent; anything but a regular file (or a link) is refused. */
async function readStationFile(path) {
  const info = await lstat(path).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (info === null) return null;
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('station artifact is not a regular file');
  return readOpenedFile(path, STATION_OPEN_FLAGS);
}

const digestOf = (bytes) => (bytes === null ? 'absent' : createHash('sha256').update(bytes).digest('hex'));

/**
 * Whether the station artifact at `path` still holds `bytes` with SHA-256 `digest`, or is still absent when `bytes`
 * is null. Its length is checked first and its hash is then streamed, reading at most one byte more than `bytes`, so
 * the artifact is not read into a second whole buffer (ADR-0023 decision 1).
 */
async function stationFileUnchanged(path, bytes, digest) {
  const info = await lstat(path).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (info === null || bytes === null) return info === null && bytes === null;
  if (!info.isFile() || info.isSymbolicLink() || info.size !== bytes.length) return false;
  const handle = await open(path, STATION_OPEN_FLAGS);
  try {
    if (!(await handle.stat()).isFile()) return false;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(1 << 20, bytes.length + 1));
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, bytes.length + 1 - size), null);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > bytes.length) return false;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return size === bytes.length && hash.digest('hex') === digest;
  } finally {
    await handle.close();
  }
}

/**
 * Draft findings for an already-converted run (DRS-REQ-027): { code: 0, drafts } or { code, message }. `digestMaxMib`
 * is the verification budget of each of the two source-digest passes (default SOURCE_DIGEST_MAX_MIB); a run whose
 * files to hash hold more is refused with code 5, never compared by part of its digest (ADR-0023 decision 1).
 */
export async function draftFindings({ runFolder, stationRoot, expectUtcOffset, digestMaxMib = SOURCE_DIGEST_MAX_MIB } = {}) {
  const digestMaxBytes = sourceDigestBudget(digestMaxMib);
  const overBudget = `The run's files exceed the ${digestMaxMib} MiB the station verifies in one pass, so no drafts were made. Draft findings only for a run within that budget; nothing was written.`;
  const runPath = typeof runFolder === 'string' ? resolve(runFolder) : '';
  const rootPath = typeof stationRoot === 'string' ? resolve(stationRoot) : '';
  if (typeof runFolder !== 'string' || !isAbsolute(runFolder) || /^[\\/]{2}/.test(runFolder)
    || typeof stationRoot !== 'string' || !isAbsolute(stationRoot) || /^[\\/]{2}/.test(stationRoot)) {
    return { code: 2, message: 'Give -RunFolder and -StationRoot as absolute local paths. Nothing was checked or written.' };
  }
  if (!RUN_DIRECTORY.test(basename(runPath))) {
    return { code: 4, message: 'The run folder is not named run-<uuid>. Select a finished LBA run and retry; nothing was written.' };
  }
  let expectedOffset;
  if (expectUtcOffset !== undefined && expectUtcOffset !== null) {
    try {
      expectedOffset = parseUtcOffset(expectUtcOffset);
    } catch {
      return { code: 2, message: 'Give -ExpectUtcOffset as +hh:mm or -hh:mm, from -12:00 to +14:00. Nothing was checked or written.' };
    }
  }
  if (!(await stat(runPath).catch(() => null))?.isDirectory()) {
    return { code: 2, message: 'The run folder is not a folder. Select a finished LBA run and retry; nothing was written.' };
  }
  try {
    await checkStationRoot(rootPath, runPath);
  } catch {
    return { code: 3, message: 'Station root refused. Choose the station root used for this run, outside every LBA run folder; nothing was written.' };
  }
  if (!(await stat(rootPath).catch(() => null))?.isDirectory()) {
    return { code: 3, message: 'Station root refused because it is not an existing folder. Choose the station root used for this run; nothing was written.' };
  }
  // The name the file system lists, as the converter records it, so another case of a Windows path is the same run.
  const runId = await onDiskName(runPath);
  const stationRunDir = join(rootPath, runId);
  const tdmsPath = join(stationRunDir, RUN_FILE);
  const sidecarPath = join(stationRunDir, 'markers.station.json');
  const outputDir = await lstat(stationRunDir).catch(() => null);
  if (!outputDir?.isDirectory() || outputDir.isSymbolicLink() || !(await regularFile(tdmsPath))) {
    return { code: 4, message: refusal };
  }

  let drafts;
  try {
    // The run's inputs must be those the conversion read (ADR-0023 decision 1): taken before anything is read and
    // again after the trace check, so a change on either side of the drafting refuses too. It is compared before
    // capture.json is read, so an input that is no longer a regular file is refused without being opened.
    const sourceDigest = await runSourceDigest(runPath, {}, { maxBytes: digestMaxBytes });
    // The station artifacts are taken once and checked again before the drafts are returned (ADR-0023 decision 1):
    // a run.tdms or markers sidecar replaced while drafting, by a reconversion or a marker edit, refuses too.
    const tdmsBytes = await readStationFile(tdmsPath);
    if (tdmsBytes === null) throw new Error('run.tdms missing');
    const tdmsDigest = digestOf(tdmsBytes);
    const sidecarBytes = await readStationFile(sidecarPath);
    const sidecarDigest = digestOf(sidecarBytes);
    const tdms = readTdms(tdmsBytes);
    if (tdms.properties.drs_schema !== RUN_SCHEMA || tdms.properties.lba_run !== runId
      || typeof tdms.properties.source_digest !== 'string' || tdms.properties.source_digest !== sourceDigest) {
      throw new Error('TDMS root metadata differs');
    }
    const { capture, meta } = readCapture((await readOpenedFile(join(runPath, 'capture.json'), RUN_INPUT_OPEN_FLAGS)).toString('utf8'));
    if (tdms.properties.t0_unix_ms !== capture.startMs) throw new Error('TDMS root metadata differs');
    const t0Ns = unixMsToNs(capture.startMs);
    const steps = stepMarkerIndex(capture, t0Ns);
    // From the bytes hashed above, as run.tdms is, so the locators address the markers that the final check covers.
    const sidecarMarkers = sidecarBytes === null ? null : parseStationMarkers(sidecarBytes.toString('utf8'), sidecarPath);
    const rows = markerRows(tdms);
    if (sidecarMarkers === null) {
      if (rows.some((row) => row.kind === STATION_MARKER_KIND)) throw new Error('station marker sidecar missing');
    } else {
      assertMarkersConsistent(sidecarMarkers, rows, t0Ns);
    }
    const markers = sidecarMarkers ?? [];
    const groups = validateTimedGroups(tdms, t0Ns);
    const target = safeRunTarget(capture, meta);
    const environment = safeEnvironment(capture, meta);
    drafts = [];

    for (let index = 0; index < markers.length; index += 1) {
      const marker = markers[index];
      const instantNs = t0Ns + BigInt(Math.round(marker.instantMs * 1e6));
      const locator = `station-marker:${index}`;
      drafts.push(makeDraft({
        runId,
        kind: 'marker',
        locator,
        title: `Station marker ${index}`,
        body: 'A station marker was recorded for this run.',
        target,
        preselected: false,
        evidence: [{
          kind: 'marker',
          relative_time_s: Number(instantNs - t0Ns) / 1e9,
          absolute_time: unixNsToIso(instantNs),
          duration_s: 0,
          ...stepEvidence(steps, instantNs),
        }],
        environment,
      }));
    }

    appendDrafts(drafts, timingDrafts({ runId, groups, target, environment, t0Ns, steps }));
    const { check, instants } = await traceCheckDetails({ runDir: runPath, expectUtcOffset: expectedOffset });
    appendDrafts(drafts, traceDrafts({ runId, check, instants, target, environment, t0Ns, steps }));
    if (await runSourceDigest(runPath, {}, { maxBytes: digestMaxBytes }) !== sourceDigest) throw new Error('run changed while drafting');
    if (!(await stationFileUnchanged(tdmsPath, tdmsBytes, tdmsDigest))
      || !(await stationFileUnchanged(sidecarPath, sidecarBytes, sidecarDigest))) {
      throw new Error('station artifacts changed while drafting');
    }
  } catch (error) {
    if (error instanceof ConvertRefusal && error.code === 'limit-digest') return { code: 5, message: overBudget };
    return { code: 4, message: refusal };
  }
  if (!draftsConform(drafts)) return { code: 4, message: outOfContract };
  return { code: 0, drafts };
}

/** Whether every draft validates against the committed drs-findings-draft@1 schema; none is returned otherwise. */
function draftsConform(drafts) {
  return drafts.every((draft) => validateSchema(draft, draftSchema) === null);
}

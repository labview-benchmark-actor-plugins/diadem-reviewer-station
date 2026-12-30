// The station converter (ADR-0002, ADR-0004, ADR-0009, ADR-0014): one LBA run folder and its traces become one
// `<stationRoot>/run-<uuid>/run.tdms` in the layout `diadem-reviewer-station/run@1`.
//
// It reads the run folder and never writes to it (DRS-REQ-014). It refuses a station root inside a `captures/run-*`
// folder or inside the run folder before it reads any input, and refuses a schema string it does not know.
//
// The station's own markers live in `<stationRoot>/run-<uuid>/markers.station.json` (ADR-0008): addStationMarker
// writes one there, and every conversion merges the file into `Markers` without changing it.
// The `Uniform` group, the 0.1 s curves and 1 ms event-rate bins of ADR-0010, comes from src/uniform.mjs.
//
// The DETT trace and the NI I/O Trace calls come from pluggable sources:
//   - dett: async ({ runDir, nitracesDir, nitraceFiles }) => ({ trace, file } | null), where trace is what
//     readDettTrace gives ({ isOverflowed, startIndex, messageCount, events: [{ index, eventType, evtSubType,
//     threadID, callChainID, epochUs }] }). The default, detFileDettSource(), reads the one `.det` in `NITraces`.
//   - visa: async (same context) => ({ calls, file, format? } | null), each call { epochUs, durationS, statusCode,
//     processId, threadId, call, type, statusName }; with timesOfDay: true, each call has timeOfDayNs (local time of
//     day) in place of epochUs, and endTimeOfDayNs when supplied; otherwise, finite nonnegative durationS gives its end.
//     The default, ioTraceExportSource(), reads the `.xml` export, else the `.csv`.
//   A source may declare `readLimits`, the most bytes it reads of each kind ({ det } for dett; { xml, csv } for
//   visa, the XML exports together), each a whole number of bytes, and must then refuse a file over them; the source
//   digest reads no further. A source that declares none is held to the default source's limits: a file over them
//   refuses the conversion with limit-input before any input is read, and one that grows past them while the digest
//   reads it refuses before any source runs (ADR-0023 decision 1).
//
// `NITraces` follows ADR-0014: at most one file of each kind (.det, .txt, .nitrace, .csv), plus one NI I/O Trace XML
// base file and its contiguous numbered split parts. A DETT `.txt` may stand alone; otherwise it is joined to the
// `.det` row by row. Local times use the DETT pair's offset, LBA's capture-time offset, or utcOffset (ADR-0005).
// inspectTraces holds these rules for conversion and the trace check (src/trace-check.mjs, DRS-REQ-024).

import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { mibAsBytes, wholeBytes } from './bounded-read.mjs';
import { dettLimits as resolveDettLimits, dettOptions, readDettFile } from './dett.mjs';
import { correlate } from './correlate.mjs';
import { ConvertRefusal, refuse } from './refusal.mjs';
import { encodeTdms, unixMsToNs } from './tdms-writer.mjs';
import { MIB, UNIFORM_DEFAULT_MAX_MIB, UniformLimitError, uniformGrid, uniformGroup } from './uniform.mjs';
import { AMBIGUOUS_UTC_OFFSET_MINUTES, UTC_OFFSET_RANGE_MINUTES, checkUtcOffset, dateTimesOfDay, dettFirstAtMidnight, formatUtcOffset, ioTraceExportSource, joinDettText, readDettText, TEXT_EXPORT_MAX_MIB } from './text-exports.mjs';

export { ConvertRefusal };

export const RUN_SCHEMA = 'diadem-reviewer-station/run@1';
export const RUN_FILE = 'run.tdms';
export const NITRACES_DIR = 'NITraces';
export const LBA_SCHEMAS = Object.freeze({
  capture: 'labview-benchmark-actor/launch-capture@1',
  ring: 'labview-benchmark-actor/capture-ring@1',
  gpu: 'labview-benchmark-actor/gpu-series@v1',
});
export const FRAME_CLOCKS = Object.freeze(['recorder', 'arrival', 'recording']);
/** LBA's run folder name (ext-v2.0.1:src/captureMarkers.ts:17). */
export const RUN_DIRECTORY = /^run-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** GPU utilization lag per capture plane, in seconds (ext-v2.0.1:src/gpuSamples.ts:69-76). */
export const GPU_UTILIZATION_LAG_S = Object.freeze({ WIN: { min: 0.45, max: 0.45 }, LINUX: { min: 0.18, max: 0.38 } });
/** The names absent_inputs uses, in its order. */
export const INPUT_NAMES = Object.freeze(['frames.jsonl', 'resources.jsonl', 'gpu.jsonl', 'dett-det', 'dett-txt', 'iotrace-export']);
export const GROUP_NAMES = Object.freeze(['Frames', 'Resources', 'Gpu', 'DettEvents', 'VisaCalls', 'Markers', 'Uniform']);
const GPU_FIELDS = Object.freeze([
  ['utilizationPct', 'UtilizationPct', '%'],
  ['memoryUsedMb', 'MemoryUsedMb', 'MiB'],
  ['powerW', 'PowerW', 'W'],
  ['temperatureC', 'TemperatureC', '°C'],
  ['memoryTotalMb', 'MemoryTotalMb', 'MiB'],
]);

/** The trace kinds of `NITraces`; XML is a base file plus optional numbered split parts (ADR-0014). */
export const TRACE_KINDS = Object.freeze(['.det', '.txt', '.nitrace', '.xml', '.csv']);

/** The kind of TRACE_KINDS that a file name of `NITraces` has, or null for a file of no trace kind. */
export const traceKindOf = (name) => TRACE_KINDS.find((kind) => name.toLowerCase().endsWith(kind)) ?? null;

/** Refuse `NITraces` holding two files of one kind, naming them (ADR-0014, DRS-REQ-009). */
function checkTraceKinds(nitracesDir, nitraceFiles) {
  for (const kind of TRACE_KINDS.filter((item) => item !== '.xml')) {
    const files = nitraceFiles.filter((name) => traceKindOf(name) === kind);
    if (files.length > 1) refuse('two-traces', `${nitracesDir} holds two ${kind} files: ${files.join(', ')} (ADR-0014)`);
  }
}

/**
 * The default DETT source: the one `.det` in the run's `NITraces` folder, read with the reader limits of ADR-0003.
 * The limits are checked and copied here (dettOptions), so the source reads with the limits it declares as
 * `readLimits.det` (ADR-0023 decision 1), whatever the caller's object gives later.
 */
export function detFileDettSource(limits = {}) {
  const options = dettOptions(limits);
  const { maxInputBytes } = resolveDettLimits(options);
  const source = async ({ nitracesDir, nitraceFiles }) => {
    const dets = nitraceFiles.filter((name) => /\.det$/i.test(name));
    if (dets.length === 0) return null;
    if (dets.length > 1) refuse('two-traces', `${nitracesDir} holds two .det files: ${dets.join(', ')} (ADR-0014)`);
    return { trace: await readDettFile(join(nitracesDir, dets[0]), options), file: dets[0] };
  };
  source.readLimits = Object.freeze({ det: maxInputBytes });
  return source;
}

/** A DETT source that gives an already decoded trace, or none when `trace` is null. */
export function injectedDettSource(trace, file = 'injected') {
  return async () => (trace ? { trace, file } : null);
}

/** A NI I/O Trace source that gives none. */
export const noVisaSource = async () => null;

/** A NI I/O Trace source that gives already parsed calls, or none when `calls` is null. */
export function injectedVisaSource(calls, file = 'injected') {
  return async () => (calls ? { calls, file } : null);
}

/**
 * The file-system calls one decision makes, and the platform the delete-pending rule applies on, looked up at call
 * time (node:fs/promises and node:os) so that tests can replace them.
 */
const RAW_CALLS = {
  lstat: (path) => lstat(path),
  realpath: (path) => realpath(path),
  readlink: (path) => readlink(path),
  readdir: (path) => readdir(path),
  platform: () => platform(),
};

/** An error that only says the path, or a folder on it, is not there; any other error leaves the path unverified. */
const isAbsent = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

/**
 * The code of a realpath whose result Windows gives under `<volume>\$Extend\$Deleted` (isDeletePending): an
 * uncertainty, never evidence that the name resolved is absent (#109).
 */
export const DELETE_PENDING = 'DELETE-PENDING';

/**
 * True, on Windows only, for a real path directly under `$Extend\$Deleted` at the root of the path returned: NTFS moves
 * a file deleted with POSIX semantics, as Node deletes, there until its last handle closes. That says the file realpath
 * opened is being deleted, not that the name resolved is gone, so the path stays unverified (#109).
 */
const isDeletePending = (real) => RAW_CALLS.platform() === 'win32' && typeof real === 'string'
  && /^\$Extend\\\$Deleted\\/i.test(real.slice(parse(real).root.length));

/**
 * realpath of `path`, rejected with DELETE_PENDING (isDeletePending) rather than resolved to a path under `$Extend`,
 * which is never inspected or returned, nor taken for absence (#109).
 */
async function checkedRealpath(path) {
  const real = await RAW_CALLS.realpath(path);
  if (!isDeletePending(real)) return real;
  throw Object.assign(new Error(`realpath ${path}: Windows gives its real path in $Extend\\$Deleted, a file being deleted, so DRS cannot verify it (${DELETE_PENDING})`), {
    code: DELETE_PENDING, syscall: 'realpath', path,
  });
}

/**
 * The file-system call `op` (lstat, realpath, readlink or readdir) on the exact spelling `path`: within the decision
 * `pass`, made once, its result or error shared by every check of that decision (the resolution walk, the marker and
 * inbox lookups and the typing of a file leaf), and an error other than isAbsent recorded in `pass.uncertain` as
 * `{ op, path, code }`, DELETE_PENDING included; without a pass, made directly. realpath is checkedRealpath (#109).
 */
function raw(pass, op, path) {
  const call = op === 'realpath' ? checkedRealpath : RAW_CALLS[op];
  if (!pass) return call(path);
  return once(pass, op, path, () => call(path).catch((error) => {
    if (!isAbsent(error)) pass.uncertain.push({ op, path, code: error?.code ?? String(error) });
    throw error;
  }));
}

async function resolveExistingPath(path, prefixes, pass) {
  const absolute = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  let head = parse(absolute).root;
  const parts = absolute.slice(head.length).split(sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean);
  let traversedLinks = 0;
  prefixes?.add(head);
  while (parts.length > 0) {
    const part = parts.shift();
    if (part === '.' || part === '') continue;
    if (part === '..') {
      head = dirname(head);
      prefixes?.add(head);
      continue;
    }
    const next = join(head, part);
    if (prefixes) {
      // Expand links manually so realpath cannot erase a protected intermediate target prefix.
      prefixes.add(next);
      let info;
      try {
        info = await raw(pass, 'lstat', next);
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        head = next;
        prefixes.add(head);
        continue;
      }
      if (!info.isSymbolicLink()) {
        try {
          head = await raw(pass, 'realpath', next);
        } catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
          head = next;
        }
        prefixes.add(head);
        continue;
      }
      traversedLinks += 1;
      if (traversedLinks > 40) {
        const cycle = new Error(`symbolic link cycle at ${next}`);
        cycle.code = 'ELOOP';
        pass?.uncertain.push({ op: 'resolve', path: next, code: 'ELOOP' });
        throw cycle;
      }
      const target = await raw(pass, 'readlink', next);
      if (isAbsolute(target)) {
        head = parse(target).root;
        prefixes.add(head);
        parts.unshift(...target.slice(head.length).split(sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean));
      } else {
        parts.unshift(...target.split(sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean));
      }
      continue;
    }
    try {
      head = await raw(undefined, 'realpath', next);
      continue;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      head = next;
      continue;
    }
    if (!info.isSymbolicLink()) {
      head = next;
      continue;
    }
    traversedLinks += 1;
    if (traversedLinks > 40) {
      const cycle = new Error(`symbolic link cycle at ${next}`);
      cycle.code = 'ELOOP';
      throw cycle;
    }
    const target = await readlink(next);
    if (isAbsolute(target)) {
      head = parse(target).root;
      parts.unshift(...target.slice(head.length).split(sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean));
    } else {
      parts.unshift(...target.split(sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean));
    }
  }
  return head;
}

export async function realpathOfExisting(path) {
  return resolveExistingPath(path);
}

/** True when `path` has a `captures/run-*` folder on it (ADR-0002), where LBA keeps its runs. */
export function insideCapturesRun(path) {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i + 1 < parts.length; i += 1) {
    if (/^captures$/i.test(parts[i]) && /^run-/i.test(parts[i + 1])) return true;
  }
  return false;
}

/** The `captures/run-*` folder at or above `path` (insideCapturesRun), or null. */
function capturesRunAbove(path) {
  if (!insideCapturesRun(path)) return null;
  for (let dir = path; dirname(dir) !== dir; dir = dirname(dir)) {
    if (/^run-/i.test(basename(dir)) && /^captures$/i.test(basename(dirname(dir)))) return dir;
  }
  return path;
}

export const isWithin = (child, parent) => {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** The files of a capture that LBA writes into a run folder; a folder holding any of them is a run, whatever its name or place. */
export const OPERATOR_TRIGGERS_FILE = 'operator-triggers.jsonl';
export const OPERATOR_TRIGGER_KIND = 'operator-trigger';
const OPERATOR_TRIGGER_SCHEMAS = new Set(['mprr/operator-trigger@1', 'labview-benchmark-actor/operator-trigger@1']);
export const CAPTURE_MARKERS = Object.freeze(['capture.json', 'ring.json', 'frames.jsonl', 'resources.jsonl', 'gpu.jsonl', 'gpu.json', OPERATOR_TRIGGERS_FILE]);
/**
 * What LBA writes into a run folder. `NITraces` alone marks a run only in a folder named `run-<uuid>`: the trace
 * inbox `%USERPROFILE%\NITraces` does not make the profile a run (#108; LBA ADR-0102).
 */
export const RUN_MARKERS = Object.freeze([...CAPTURE_MARKERS, NITRACES_DIR]);

/**
 * The one rule for a `NITraces` name, for a folder on a path and for an entry found by listing a folder: letter case
 * ignored, which for this ASCII name is what NTFS does too, and nothing else (#109).
 */
export const isNitracesName = (name) => name.toLowerCase() === NITRACES_DIR.toLowerCase();

const isNitracesDir = (dir) => isNitracesName(basename(dir));

/**
 * One guard decision (#109): `seen` holds each raw file-system observation (raw) and each finding derived from them,
 * so the decision makes each call on each exact path spelling once; `uncertain` lists every call that failed other
 * than isAbsent, and every link cycle, in that decision. Nothing carries over to another decision, so a recheck
 * observes afresh.
 */
const newPass = () => ({ seen: new Map(), uncertain: [] });

/** `observe()` for `dir`, once per kind of observation within `pass`. */
function once(pass, kind, dir, observe) {
  const key = `${kind}\0${dir}`;
  let value = pass.seen.get(key);
  if (value === undefined) {
    value = observe();
    pass.seen.set(key, value);
  }
  return value;
}

/**
 * The entries of `dir` that isNitracesName accepts, as a case-sensitive filesystem may hold several: `{ names }`, with
 * none when `dir` does not exist, or `{ unlisted: code }` when it cannot be listed. Checking only the exact name then
 * would not show that no other spelling is there, so callers fail closed.
 */
function nitracesEntries(dir, pass) {
  return once(pass, 'entries', dir, () => raw(pass, 'readdir', dir).then(
    (names) => ({ names: names.filter(isNitracesName) }),
    (error) => (isAbsent(error) ? { names: [] } : { unlisted: error.code ?? String(error) }),
  ));
}

/**
 * The run marker observed in `dir`: the name of a capture marker it holds, or of the `NITraces` entry of a `run-<uuid>`
 * folder; null when none is there; or `{ unverified: code, reason }` when DRS could not look for one, since an error
 * inspecting a marker is no evidence that the marker is there (#109). An observed marker wins over that uncertainty.
 */
function lbaRunMarker(dir, pass) {
  return once(pass, 'marker', dir, async () => {
    let unverified = null;
    for (const name of CAPTURE_MARKERS) {
      try {
        await raw(pass, 'lstat', join(dir, name));
        return name;
      } catch (error) {
        if (!isAbsent(error)) {
          unverified ??= { unverified: error.code ?? String(error), reason: `DRS cannot tell whether it holds ${name}: ${error.code ?? error}` };
        }
      }
    }
    if (RUN_DIRECTORY.test(basename(dir))) {
      const entries = await nitracesEntries(dir, pass);
      if (entries.names?.length > 0) return entries.names[0];
      unverified ??= entries.unlisted
        ? { unverified: entries.unlisted, reason: `a run-<uuid> folder that cannot be listed to find ${NITRACES_DIR} in any letter case: ${entries.unlisted}` }
        : null;
    }
    return unverified;
  });
}

/**
 * Where each `NITraces` entry of `dir`, in any letter case, that is a link or junction leads, canonical; for a folder
 * that cannot be listed, an entry that refuses every path.
 */
function redirectedInboxes(dir, pass) {
  return once(pass, 'inboxes', dir, async () => {
    const entries = await nitracesEntries(dir, pass);
    if (entries.unlisted) return [{ entry: join(dir, NITRACES_DIR), unlisted: entries.unlisted }];
    const inboxes = [];
    for (const name of entries.names) {
      const inbox = await redirectedInbox(dir, join(dir, name), pass);
      if (inbox !== null) inboxes.push(inbox);
    }
    return inboxes;
  });
}

/**
 * Where the entry `entry` of `dir`, if it is a link or junction, leads, canonical, or null when it is none; observed
 * within the decision `pass`, as the resolution walk observes a path through that link.
 */
async function redirectedInbox(dir, entry, pass) {
  try {
    if (!(await raw(pass, 'lstat', entry)).isSymbolicLink()) return null;
    try {
      return { entry, target: await raw(pass, 'realpath', entry) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Resolve the full dangling-link chain, including links inside its target.
      const target = await raw(pass, 'readlink', entry);
      return { entry, target: await resolveExistingPath(isAbsolute(target) ? target : `${dir}${sep}${target}`, new Set(), pass) };
    }
  } catch (error) {
    if (isAbsent(error)) return null;
    return { entry, unreadable: error.code };
  }
}

/**
 * The first finding that shows LBA owns the path (an observed marker, `NITraces` folder or inbox link target), else the
 * first that only an error inspecting a folder or link gave (`unverified`, its error code, so a refusal can say DRS
 * could not verify the path rather than that LBA owns it), else null.
 */
function definiteFirst(findings) {
  let unverified = null;
  for (const finding of findings) {
    if (finding !== null && !finding.unverified) return finding;
    unverified ??= finding;
  }
  return unverified;
}

function insideRedirectedInboxes(path, inboxes) {
  return definiteFirst(inboxes.map((inbox) => insideRedirectedInbox(path, inbox)));
}

function insideRedirectedInbox(path, inbox) {
  if (inbox.unlisted) {
    return {
      dir: dirname(inbox.entry),
      marker: null,
      reason: `it cannot be listed to find a ${NITRACES_DIR} link in any letter case: ${inbox.unlisted}`,
      unverified: inbox.unlisted,
    };
  }
  // A link that cannot be resolved leads nowhere DRS knows: the path may be in its target, which is unverified.
  if (inbox.unreadable) {
    return { dir: dirname(inbox.entry), marker: null, reason: `its ${NITRACES_DIR} link cannot be resolved: ${inbox.unreadable}`, unverified: inbox.unreadable };
  }
  if (isWithin(path, inbox.target)) return { dir: inbox.target, marker: null, reason: `the target of the trace inbox link ${inbox.entry}` };
  return null;
}

/**
 * The nearest folder at or above `path` that LBA owns, or null: a `NITraces` folder (a run's traces or the trace
 * inbox), a folder holding a capture marker (CAPTURE_MARKERS), or a `run-<uuid>` folder holding `NITraces`. A folder
 * holding only `NITraces` under another name, such as the profile that holds the inbox, is not a run. A `NITraces`
 * entry that is a link or junction excludes its canonical target too: in every folder at or above `path`, and, on
 * Windows, the capture account's inbox `%USERPROFILE%\NITraces` wherever it leads (LBA ADR-0102). `reason` says why.
 * Fails closed on a folder DRS cannot inspect: one it cannot list for `NITraces`, look in for a capture marker, or
 * whose `NITraces` link it cannot resolve (#109). Such a finding is no evidence of ownership: it is marked `unverified`
 * (its error code), and a finding that shows ownership is preferred to it.
 * Each call is one decision of its own (newPass): it takes the path only.
 */
export async function enclosingLbaRun(path) {
  return enclosingLbaRunIn(path, newPass());
}

/**
 * enclosingLbaRun within the decision `pass`, which observes each folder once. With `file`, `path` names a file DRS
 * writes, so its own name is no `NITraces` folder unless a folder or link is there (fileLeafIsFolder); the folders above
 * it are checked as for any path.
 */
async function enclosingLbaRunIn(path, pass, file = false) {
  let unverified = null;
  for (let dir = path; ; dir = dirname(dir)) {
    const named = isNitracesDir(dir) ? (file && dir === path ? await fileLeafIsFolder(path, pass) : true) : false;
    if (named?.unverified) {
      unverified ??= named;
    } else if (named) {
      return { dir, marker: null, reason: "a run's traces or the trace inbox" };
    }
    const marker = await lbaRunMarker(dir, pass);
    if (marker?.unverified) {
      unverified ??= { dir, marker: null, reason: marker.reason, unverified: marker.unverified };
    } else if (marker !== null) {
      return { dir, marker, reason: `it holds ${marker}` };
    }
    const redirected = insideRedirectedInboxes(path, await redirectedInboxes(dir, pass));
    if (redirected !== null && !redirected.unverified) return redirected;
    unverified ??= redirected;
    if (dirname(dir) === dir) break;
  }
  const home = process.platform === 'win32' ? insideRedirectedInboxes(path, await redirectedInboxes(homedir(), pass)) : null;
  return definiteFirst([home, unverified]);
}

/**
 * For a file path named `NITraces`: true when a folder or link is there, so it is a `NITraces` folder or inbox after
 * all; false for a regular file or nothing (a new file); or an unverified finding when DRS cannot tell (#109).
 */
function fileLeafIsFolder(path, pass) {
  return once(pass, 'leaf', path, () => raw(pass, 'lstat', path).then(
    (info) => !info.isFile(),
    (error) => (isAbsent(error) ? false : {
      dir: dirname(path),
      marker: null,
      reason: `DRS cannot tell whether ${path} is a ${NITRACES_DIR} folder: ${error.code ?? error}`,
      unverified: error.code ?? String(error),
    }),
  ));
}

/**
 * Whether `error` is one the file system reported for a call (EACCES, EPERM, EIO, ESTALE, ELOOP and the like, or
 * Windows' UNKNOWN), rather than a programming error such as a TypeError or an ERR_* code, which is rethrown (#109).
 */
export const isFsError = (error) => error instanceof Error && typeof error.code === 'string'
  && (/^E[A-Z0-9]+$/.test(error.code) || error.code === DELETE_PENDING || (error.code === 'UNKNOWN' && typeof error.syscall === 'string'));

/**
 * canonicalCandidates, and `unverified`: null, or the finding for a path whose links DRS could not inspect (any error
 * the file system reports for a prefix's lstat, realpath or readlink other than ENOENT and ENOTDIR, such as EACCES,
 * EPERM, EIO or ESTALE, or a real path Windows gives in `$Extend\$Deleted`, DELETE_PENDING) or could not resolve for a
 * link cycle (ELOOP). Its unresolved part is kept as given, so the
 * folders above it are still checked, and the other paths of the decision too (#109). One walk resolves the path:
 * after each of its components the walk's head is the real path of that prefix, so every ancestor's canonical path,
 * and every intermediate link target, is a candidate without resolving each ancestor again from the root. Within the
 * decision `pass`, each path's candidates, and each raw call, are observed once, so the paths of one decision share
 * their common prefixes.
 */
function canonicalCandidatesOf(path, pass) {
  return pass ? once(pass, 'candidates', path, () => resolveCandidates(path, pass)) : resolveCandidates(path);
}

async function resolveCandidates(path, pass) {
  const candidates = new Set([path]);
  let unverified = null;
  try {
    candidates.add(await resolveExistingPath(path, candidates, pass));
  } catch (error) {
    if (!isFsError(error)) throw error;
    const at = typeof error.path === 'string' ? error.path : path;
    const why = error.code === 'ELOOP' ? `DRS cannot resolve the links of ${at}, which form a cycle`
      : error.code === DELETE_PENDING ? `DRS cannot verify ${at}: Windows gives its real path in $Extend${'\\'}$Deleted, a file being deleted`
        : `DRS cannot inspect ${at} to resolve its links`;
    unverified = { dir: dirname(at), marker: null, reason: `${why}: ${error.code}`, unverified: error.code };
  }
  return { candidates: [...candidates], unverified };
}

/** `path`, its real path and every prefix visited while resolving it and its ancestors (LBA ADR-0102). */
export async function canonicalCandidates(path) {
  return strictCandidates(path);
}

async function strictCandidates(path, pass) {
  const { candidates, unverified } = await canonicalCandidatesOf(path, pass);
  if (unverified !== null) {
    throw Object.assign(new Error(`${unverified.reason} (${path})`), { code: unverified.unverified });
  }
  return candidates;
}

/**
 * The LBA folder that `path` is in, or null, by one rule for every path DRS writes: each of its canonical candidates is
 * checked by enclosingLbaRun and against the target of every `NITraces` link or junction found on ANY candidate's
 * ancestry (and, on Windows, `%USERPROFILE%\NITraces`), so a link found on the given path still guards the real one.
 * A candidate inside a `captures/run-*` folder (ADR-0002) is LBA's too, even when that folder holds no capture marker.
 * A finding that only a folder or link DRS could not inspect gives, a prefix it was not permitted to resolve included,
 * is marked `unverified` (enclosingLbaRun); one that shows ownership is preferred. Null means DRS may write there; any
 * other result has a `reason`. Each call is one decision of its own (newPass), observing each folder once however many
 * candidates share it: it takes the path only.
 */
export async function lbaZone(path) {
  return lbaZoneIn(path, newPass());
}

/**
 * lbaZone for a file DRS writes, such as a --result or a report PDF: a regular file named `NITraces`, or a new one, is
 * no `NITraces` folder, while the folders above it, and the target of every `NITraces` link, are checked as by lbaZone
 * (#109). It takes the path only.
 */
export async function lbaZoneOfFile(path) {
  return lbaZoneIn(path, newPass(), true);
}

/**
 * lbaZone for `folder` and lbaZoneOfFile for each of `files`, such as a reports folder and the report's files in it, as
 * one decision: one fresh pass, so the folders they share are observed once, and a call (a recheck too) observes afresh.
 * A finding that shows ownership is preferred over one DRS could not verify; null means DRS may write every path (#109).
 */
export async function lbaZoneOfFiles(folder, files) {
  const pass = newPass();
  const zones = [await lbaZoneIn(folder, pass)];
  for (const file of files) zones.push(await lbaZoneIn(file, pass, true));
  return definiteFirst(zones);
}

/**
 * One check of several paths as one decision, for a caller that checks a folder, the files it writes there and other
 * paths together, such as tools/station-marker.mjs its --result: `body` gets lbaZone, lbaZoneOfFile,
 * canonicalCandidates, candidatesOf, realpathOfExisting, realpath and lstat that share one fresh pass (newPass), so the
 * check makes each lstat, realpath, readlink and readdir on each exact path spelling once. candidatesOf gives
 * `{ candidates, unverified }` (canonicalCandidatesOf) where canonicalCandidates throws for an unverified prefix, so a
 * caller can still check the candidates it has and refuse the rest as unverified. They serve only until `body`
 * settles, so a recheck, another call, observes afresh and reuses nothing (#109).
 */
export async function oneCheck(body) {
  const pass = newPass();
  let open = true;
  const within = (call) => (...args) => {
    if (!open) throw new Error('a check serves only within its own oneCheck call (#109)');
    return call(...args);
  };
  try {
    return await body({
      lbaZone: within((path) => lbaZoneIn(path, pass)),
      lbaZoneOfFile: within((path) => lbaZoneIn(path, pass, true)),
      canonicalCandidates: within((path) => strictCandidates(path, pass)),
      candidatesOf: within((path) => canonicalCandidatesOf(path, pass)),
      realpathOfExisting: within((path) => resolveExistingPath(path, new Set(), pass)),
      realpath: within((path) => raw(pass, 'realpath', path)),
      lstat: within((path) => raw(pass, 'lstat', path)),
    });
  } finally {
    open = false;
  }
}

/**
 * lbaZone within the decision `pass`, so several paths of one decision observe each folder once; with `file`, as
 * lbaZoneOfFile.
 */
async function lbaZoneIn(path, pass, file = false) {
  const { candidates, unverified: unresolved } = await canonicalCandidatesOf(path, pass);
  const inboxes = [];
  for (const candidate of candidates) {
    for (let dir = candidate; ; dir = dirname(dir)) {
      inboxes.push(...(await redirectedInboxes(dir, pass)));
      if (dirname(dir) === dir) break;
    }
  }
  if (process.platform === 'win32') inboxes.push(...(await redirectedInboxes(homedir(), pass)));
  let unverified = unresolved;
  for (const candidate of candidates) {
    for (const found of [await enclosingLbaRunIn(candidate, pass, file), insideRedirectedInboxes(candidate, inboxes)]) {
      if (found !== null && !found.unverified) return found;
      unverified ??= found;
    }
  }
  for (const candidate of candidates) {
    const dir = capturesRunAbove(candidate);
    if (dir !== null) return { dir, marker: null, reason: `a captures${'\\'}run-* folder, where LBA keeps its runs (ADR-0002)` };
  }
  return unverified;
}

/** What enclosingLbaRun found, for a message: the folder, what it is, and why. */
export function describeLbaRun(run) {
  const what = run.marker !== null ? 'the LBA run folder' : isNitracesDir(run.dir) ? `the ${NITRACES_DIR} folder` : 'the folder';
  return `${what} ${run.dir} (${run.reason})`;
}

/**
 * Check a station root before any input is read (DRS-REQ-014). The root, and the folder the run would go to,
 * `<root>/<run folder name>`, are each checked by the path as given and by its real path (that of the nearest
 * existing ancestor while it does not exist), and so is the real path of every folder above the root (LBA ADR-0102:
 * every canonicalized intermediate prefix): refused inside a `captures/run-*` folder (ADR-0002), equal to or
 * inside the run folder, and equal to or inside any folder that enclosingLbaRun finds (a `NITraces` folder, the
 * canonical target of a `NITraces` link or junction, a folder holding a capture marker, a `run-<uuid>` folder holding
 * `NITraces`), up to the filesystem root. A station output folder (run.tdms only) holds no marker, and a profile
 * holding the `NITraces` inbox is no run. Each path in `outputs` that DRS derives under the root, such as the
 * requirements output folder or a file it writes (`run.tdms`, the station marker sidecar, its lock, a staging file),
 * is checked the same way, so a `NITraces` link that leads to it, dangling or not, is refused too.
 * Returns the absolute root.
 */
export async function checkStationRoot(stationRoot, runDir, outputs = []) {
  return (await stationRootCheck(stationRoot, runDir, outputs)).root;
}

/**
 * checkStationRoot, as `{ root, lockUnverified }`. With `lock`, one of `outputs` that names a lock DRS does not hold
 * yet, the lock path's finding is decided once every path has been checked: when it is unverified, and every call that
 * failed in the whole check (pass.uncertain: operation, path and code) is a lock-only uncertainty (lockOnly) of the
 * lock path itself (as given, or under its parent's real path) or of a path directly beneath it: an lstat, realpath,
 * readlink or readdir that gave EPERM or EBADF, or a realpath that gave DELETE_PENDING. It is not refused but returned
 * as `lockUnverified`: on Windows, another writer's lock being created or removed gives EPERM or EBADF there, and a
 * lock deleted while realpath holds it open resolves into `$Extend\$Deleted`, so the lock may be held or being
 * released (#109, #116). The caller must not create the lock until a check passes cleanly. A finding that shows
 * ownership, any other failed call (another code such as EACCES or EIO, a link cycle, or another path: deeper inside
 * the lock, an ancestor, the sidecar, DELETE_PENDING there too), and any finding for another path, is refused as by
 * checkStationRoot.
 */
async function stationRootCheck(stationRoot, runDir, outputs, lock) {
  if (typeof stationRoot !== 'string' || stationRoot === '') refuse('no-station-root', 'give a station root (--station-root)');
  const absolute = resolve(stationRoot);
  // Every canonical candidate (lbaZone), so a junction that leads into a run or an inbox target and a second one that
  // leads back out is caught (LBA ADR-0102). Each candidate keeps what it would hold, for the message.
  const targets = new Map();
  // One decision: each folder is observed once for every path, and each call (a recheck too) observes afresh (#109).
  const pass = newPass();
  // A prefix DRS may not inspect is refused below, by lbaZoneIn, for the same path.
  const addTargets = async (path, what) => {
    for (const candidate of (await canonicalCandidatesOf(path, pass)).candidates) if (!targets.has(candidate)) targets.set(candidate, what);
  };
  await addTargets(absolute, 'the run');
  const zonePaths = [{ path: absolute, what: 'the run' }];
  let runPaths = [];
  if (runDir !== undefined) {
    const runAbsolute = resolve(runDir);
    runPaths = [runAbsolute, await resolveExistingPath(runAbsolute, new Set(), pass)];
    const stationRunDir = join(absolute, basename(runAbsolute));
    // The destination's canonical candidates too, so a link through a captures\run-* folder and back out is caught.
    await addTargets(stationRunDir, 'the run');
    zonePaths.push({ path: stationRunDir, what: 'the run' });
  }
  for (const output of outputs) {
    const path = resolve(output);
    await addTargets(path, path);
    zonePaths.push({ path, what: path });
  }
  for (const [path, what] of targets) {
    if (insideCapturesRun(path)) {
      refuse('root-in-run', `the station root ${stationRoot} puts ${what} inside a captures${'\\'}run-* folder (${path}); the converter never writes there (ADR-0002)`);
    }
    if (runPaths.some((run) => isWithin(path, run))) {
      refuse('root-in-run', `the station root ${stationRoot} puts ${what} inside the run folder ${runDir}; the converter never writes there (DRS-REQ-014)`);
    }
  }
  const lockAt = lock === undefined ? undefined : resolve(lock);
  let lockFinding = null;
  for (const { path, what } of zonePaths) {
    const run = await lbaZoneIn(path, pass);
    if (path === lockAt && run?.unverified) {
      lockFinding = run;
      continue;
    }
    if (run !== null) refuseZone(stationRoot, what, run);
  }
  if (lockFinding === null) return { root: absolute, lockUnverified: null };
  const spellings = await lockSpellings(lockAt, pass);
  const other = pass.uncertain.find((call) => !lockOnly(call, spellings));
  if (pass.uncertain.length > 0 && other === undefined) return { root: absolute, lockUnverified: lockFinding };
  return refuseZone(stationRoot, lockAt, lockFinding, other);
}

/** The lock path's own calls that may give EPERM or EBADF while another writer creates or removes it (stationRootCheck). */
const LOCK_CALLS = new Set(['lstat', 'realpath', 'readlink', 'readdir']);

/** The codes LOCK_CALLS give on Windows for a lock another writer creates or removes at that moment (#109, #116). */
const LOCK_CODES = new Set(['EPERM', 'EBADF']);

/**
 * Whether the failed call `{ op, path, code }` is one a lock another writer creates or removes gives on one of the lock
 * path's `spellings`, or on a path directly beneath one, such as `<lock>\resources.jsonl` of the run-folder probe:
 * EPERM or EBADF from LOCK_CALLS, or DELETE_PENDING from realpath (stationRootCheck, #109, #116).
 */
const lockOnly = ({ op, path, code }, spellings) => (spellings.has(path) || spellings.has(dirname(path)))
  && ((LOCK_CODES.has(code) && LOCK_CALLS.has(op)) || (code === DELETE_PENDING && op === 'realpath'));

/** Refuse `what`, which the station root `stationRoot` puts in or under the finding `run`; `other`: another failed call. */
function refuseZone(stationRoot, what, run, other) {
  if (run.unverified) {
    const also = other === undefined ? '' : `; DRS could not ${other.op} ${other.path} either (${other.code})`;
    refuse('root-in-run', `the station root ${stationRoot} puts ${what} under ${describeLbaRun(run)}${also}, so DRS cannot verify that LBA owns none of it; the converter writes only where it can (DRS-REQ-014)`);
  }
  refuse('root-in-run', `the station root ${stationRoot} puts ${what} inside ${describeLbaRun(run)}; the converter never writes inside a run (DRS-REQ-014)`);
}

/** The lock path `lock` as given and by its parent's real path, as resolved within `pass` (stationRootCheck). */
async function lockSpellings(lock, pass) {
  const parent = await resolveExistingPath(dirname(lock), new Set(), pass).catch(() => null);
  return new Set(parent === null ? [lock] : [lock, join(parent, basename(lock))]);
}

async function readText(file) {
  try {
    if (!(await stat(file)).isFile()) refuse('bad-input', `${file} is not a regular file`);
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** The run folder's files that convertRun reads, besides every regular file directly in `NITraces`. */
export const SOURCE_INPUTS = Object.freeze(['capture.json', 'ring.json', 'frames.jsonl', 'resources.jsonl', 'gpu.json', 'gpu.jsonl']);
/**
 * The verification budget (ADR-0023 decision 1): the most MiB of a run's files that one source-digest pass reads, for
 * the converter and the findings command alike. A pass whose files to hash hold more is refused with limit-digest.
 */
export const SOURCE_DIGEST_MAX_MIB = 1024;
const SOURCE_DIGEST_VERSION = 'drs-source/v1';
// O_NONBLOCK on POSIX, so a named pipe put in place of a checked file is not waited on either. Node.js on Windows has
// no such flag (it is 0 there): there the kind check on the opened handle is all that refuses what is not a file.
const SOURCE_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
const SOURCE_CHUNK_BYTES = 1 << 20;

/**
 * A verification budget in MiB as a whole number of bytes, rounded down once here (mibAsBytes). A budget that does
 * not give a positive safe integer of bytes (zero or less, NaN, Infinity, less than one byte, too many to count
 * exactly) is refused before anything is read.
 */
export function sourceDigestBudget(maxMib = SOURCE_DIGEST_MAX_MIB) {
  return mibAsBytes(maxMib, 'digestMaxMib');
}

const statOrAbsent = (path) => stat(path, { bigint: true })
  .catch((error) => (['ENOENT', 'ENOTDIR'].includes(error.code) ? null : Promise.reject(error)));

/**
 * The most bytes the converter reads of each file of `NITraces` (`traces`, each { file, info }), as its readers bound
 * them; a file without an entry is read whole or not at all. `limits` gives the bounds in bytes: `det` for the `.det`,
 * `txt` for the DETT text export, `xml` for the NI I/O Trace XML exports together and `csv` for the CSV one, which is
 * read only when there is no XML. The XML files are bounded by what remains of the combined limit after the others'
 * sizes.
 */
function traceReadBounds(traces, limits) {
  const bounds = new Map();
  const xml = traces.filter(({ file }) => traceKindOf(file) === '.xml');
  for (const { file } of traces) {
    const kind = traceKindOf(file);
    if (kind === '.det' && limits.det !== undefined) bounds.set(file, limits.det);
    if (kind === '.txt' && limits.txt !== undefined) bounds.set(file, limits.txt);
    if (kind === '.csv' && limits.csv !== undefined && xml.length === 0) bounds.set(file, limits.csv);
  }
  if (xml.length > 0 && limits.xml !== undefined) {
    const sizeOf = ({ info }) => (info?.isFile() ? Number(info.size) : 0);
    const total = xml.reduce((sum, trace) => sum + sizeOf(trace), 0);
    for (const trace of xml) bounds.set(trace.file, total > limits.xml ? -1 : limits.xml - (total - sizeOf(trace)));
  }
  return bounds;
}

/**
 * The run's inputs, listed and stat'ed without opening any: SOURCE_INPUTS, the `NITraces` folder and each regular
 * file directly in it, each { name, path, info, bound, xml } with its read bound in bytes (Infinity when none) and,
 * for an NI I/O Trace XML export under an XML limit, xml: true, as the exports share that limit.
 */
async function listSourceInputs(runPath, readLimits) {
  const inputs = [];
  for (const name of SOURCE_INPUTS) {
    const path = join(runPath, name);
    inputs.push({ name, path, info: await statOrAbsent(path), bound: Infinity, xml: false });
  }
  const opTrigPath = join(runPath, OPERATOR_TRIGGERS_FILE);
  const opTrigInfo = await statOrAbsent(opTrigPath);
  if (opTrigInfo !== null) {
    inputs.push({ name: OPERATOR_TRIGGERS_FILE, path: opTrigPath, info: opTrigInfo, bound: TEXT_EXPORT_MAX_MIB * MIB, xml: false });
  }
  const nitracesDir = join(runPath, NITRACES_DIR);
  const folder = await statOrAbsent(nitracesDir);
  const traces = [];
  if (folder?.isDirectory()) {
    for (const entry of await readdir(nitracesDir, { withFileTypes: true })) {
      if (entry.isFile()) traces.push({ file: entry.name, info: await statOrAbsent(join(nitracesDir, entry.name)) });
    }
  }
  const bounds = traceReadBounds(traces, readLimits);
  for (const { file, info } of traces) {
    inputs.push({
      name: `${NITRACES_DIR}/${file}`,
      path: join(nitracesDir, file),
      info,
      bound: bounds.get(file) ?? Infinity,
      xml: readLimits.xml !== undefined && traceKindOf(file) === '.xml',
    });
  }
  return { inputs, folder };
}

/** The kind, size, inode and modification and change times of each input, compared between passes; nothing is opened. */
function statSignature({ inputs, folder }) {
  const stamp = (info) => (info === null ? 'absent'
    : [info.isFile() ? 'file' : info.isDirectory() ? 'folder' : 'other', info.size, info.mtimeNs, info.ctimeNs, info.ino, info.dev].join(':'));
  return JSON.stringify([stamp(folder), ...inputs.map(({ name, info }) => [name, stamp(info)]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
}

const overBudget = (runDir, detail, maxBytes) => refuse(
  'limit-digest',
  `${runDir}: the files the source digest covers ${detail}; the station verifies at most ${maxBytes} bytes of a run's files in one pass, so the run is not converted or drafted (ADR-0023)`,
);

/**
 * One digest line of a regular file within its bound, read at most `remaining` bytes of the pass's budget: { line,
 * bytes }, with overLimit when it is now over its bound and overBudget when over the budget. It reads at most one
 * probe byte past the lesser of the two, to see whether the file grew past it, and stops there. The kind is checked
 * again on the open handle, so a named pipe or device that replaced the file is not read.
 */
async function hashSourceFile({ name, path, bound }, remaining) {
  let handle;
  try {
    handle = await open(path, SOURCE_OPEN_FLAGS);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { line: `${name}\0-\0absent\n`, bytes: 0 };
    if (error.code === 'EISDIR') return { line: `${name}\0-\0not-a-file\n`, bytes: 0 };
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) return { line: `${name}\0-\0not-a-file\n`, bytes: 0 };
    const cap = Math.min(bound, remaining);
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(SOURCE_CHUNK_BYTES);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, cap + 1 - size), null);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > cap) {
        return size > bound ? { line: `${name}\0-\0over-limit\n`, bytes: size, overLimit: true } : { bytes: size, overBudget: true };
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { line: `${name}\0${size}\0${hash.digest('hex')}\n`, bytes: size };
  } finally {
    await handle.close();
  }
}

/**
 * One source-digest pass (runSourceDigest): { digest, overLimit, signature, bytesRead }, where overLimit names the
 * inputs listed over their read bound, left unread, and signature is statSignature's of the inputs as listed. Every
 * input is listed and stat'ed first, so a named pipe or device is never opened (POSIX blocks opening a pipe for
 * reading). When the regular files within their bounds hold more than `maxBytes` together, the pass refuses with
 * limit-digest before any is opened. While it reads them, the bytes each gives are debited from the budget and, for
 * the NI I/O Trace XML exports, from one allowance of their shared limit, so the exports are never hashed past it
 * together, whatever their lengths at the listing. A file that gives more than its bound or the XML allowance left
 * refuses the pass with limit-input at once, before any reader runs, and one that gives more than the budget left
 * with limit-digest: a digest of part of the files is never given. A pass therefore reads at most `maxBytes` bytes
 * and the XML exports at most their limit, plus one probe byte of the file that it refuses for having grown.
 * `beforeRead(overLimit)` runs once the inputs are listed, before any is opened.
 */
async function sourceDigestPass(runDir, readLimits, maxBytes, beforeRead = () => {}) {
  const listing = await listSourceInputs(resolve(runDir), readLimits);
  const lines = [];
  const overLimit = [];
  const toRead = [];
  for (const input of listing.inputs) {
    const { name, info, bound } = input;
    if (info === null) lines.push([name, `${name}\0-\0absent\n`]);
    else if (!info.isFile()) lines.push([name, `${name}\0-\0not-a-file\n`]);
    else if (Number(info.size) > bound) {
      overLimit.push(name);
      lines.push([name, `${name}\0-\0over-limit\n`]);
    } else toRead.push(input);
  }
  beforeRead(overLimit);
  const total = toRead.reduce((sum, { info }) => sum + Number(info.size), 0);
  if (total > maxBytes) overBudget(runDir, `hold ${total} bytes`, maxBytes);
  let remaining = maxBytes;
  let xmlLeft = readLimits.xml ?? Infinity;
  for (const input of toRead) {
    const read = await hashSourceFile(input.xml ? { ...input, bound: Math.min(input.bound, xmlLeft) } : input, remaining);
    remaining -= read.bytes;
    if (input.xml) xmlLeft -= read.bytes;
    if (read.overLimit) {
      refuse('limit-input', `${runDir}: ${input.name} grew past what the converter reads of ${input.xml ? 'the NI I/O Trace XML exports together' : 'it'} while the source digest read it, so the run is not converted; convert it once LBA has finished writing it (ADR-0023)`);
    }
    if (read.overBudget) overBudget(runDir, 'grew while they were read', maxBytes);
    lines.push([input.name, read.line]);
  }
  const folderName = `${NITRACES_DIR}/`;
  const { folder } = listing;
  lines.push([folderName, `${folderName}\0-\0${folder === null ? 'absent' : folder.isDirectory() ? 'folder' : 'not-a-file'}\n`]);
  lines.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const hash = createHash('sha256').update(`${SOURCE_DIGEST_VERSION}\n`, 'utf8');
  for (const [, line] of lines) hash.update(line, 'utf8');
  return { digest: hash.digest('hex'), overLimit, signature: statSignature(listing), bytesRead: maxBytes - remaining };
}

/**
 * The run's source digest (root property `source_digest`, DRS-REQ-027, ADR-0023): lowercase SHA-256 hex over UTF-8
 * `drs-source/v1\n` and then one line per input of the conversion, in ordinal name order. A regular file gives
 * `<name>\0<bytes>\0<SHA-256 hex>\n`, a missing one `<name>\0-\0absent\n`, anything else `<name>\0-\0not-a-file\n`.
 * The inputs are SOURCE_INPUTS, `NITraces/` (the folder itself: `-\0folder`, absent or not-a-file) and
 * `NITraces/<name>` for each regular file directly in it, as inspectTraces lists them. It only reads, and opens
 * no file that is not a regular file.
 *
 * `readLimits` ({ det, txt, xml, csv } in bytes, as traceReadBounds takes them) is the converter's: a trace file over
 * what its reader reads is then not read, and gives `<name>\0-\0over-limit\n`, so the reader refuses it unread; one
 * that grows past it while it is read refuses with limit-input. `maxBytes` is the verification budget (default
 * SOURCE_DIGEST_MAX_MIB): files to hash that hold more refuse with limit-digest, before any is opened when their sizes
 * show it. Both are whole numbers of bytes (a per-kind limit may be 0, the budget may not), checked before anything
 * is listed or read (RangeError). Each is read once, into a frozen copy that the pass uses alone, so a getter or a
 * change to the caller's objects after the call cannot change the limits it applies.
 */
export async function runSourceDigest(runDir, readLimits = {}, options = {}) {
  if (options === null || typeof options !== 'object') throw new RangeError('the source-digest options must be an object { maxBytes }');
  const { maxBytes = SOURCE_DIGEST_MAX_MIB * MIB } = options;
  const budget = wholeBytes(maxBytes, 'maxBytes', 1);
  if (readLimits === null || typeof readLimits !== 'object') throw new RangeError('readLimits must be an object of byte limits');
  const limits = {};
  for (const kind of ['det', 'txt', 'xml', 'csv']) {
    const value = readLimits[kind];
    if (value !== undefined) limits[kind] = wholeBytes(value, `readLimits.${kind}`);
  }
  return (await sourceDigestPass(runDir, Object.freeze(limits), budget)).digest;
}

/**
 * A source's declared `readLimits` of these kinds, in bytes, or null when it declares none (ADR-0023 decision 1). A
 * declaration that is not an object of whole numbers of bytes is refused before any input is read.
 */
function declaredReadLimits(source, kinds, option) {
  const declared = source?.readLimits;
  if (declared === undefined) return null;
  if (declared === null || typeof declared !== 'object') throw new RangeError(`${option}.readLimits must be an object of byte limits`);
  const limits = {};
  for (const kind of kinds) {
    const value = declared[kind];
    if (value === undefined) continue;
    limits[kind] = wholeBytes(value, `${option}.readLimits.${kind}`);
  }
  return Object.freeze(limits);
}

/**
 * The converter's read bounds for the source digest, from the DETT and NI I/O Trace sources: each kind's declared
 * limit, else the default source's (the `.det` by dettLimits, the exports by the text-export limit), with `opaque`
 * naming the kinds whose source declared none. The DETT text export is always read by the converter itself.
 */
function converterReadLimits(dettSource, visaSource, dettLimits) {
  const textLimit = TEXT_EXPORT_MAX_MIB * MIB;
  const dett = declaredReadLimits(dettSource, ['det'], 'dett') ?? {};
  const visa = declaredReadLimits(visaSource, ['xml', 'csv'], 'visa') ?? {};
  return {
    limits: Object.freeze({
      txt: textLimit,
      det: dett.det ?? resolveDettLimits(dettLimits).maxInputBytes,
      xml: visa.xml ?? textLimit,
      csv: visa.csv ?? textLimit,
    }),
    opaque: new Set([
      ...(dett.det === undefined ? ['.det'] : []),
      ...(visa.xml === undefined ? ['.xml'] : []),
      ...(visa.csv === undefined ? ['.csv'] : []),
    ]),
  };
}

/**
 * The name the file system lists for `path`'s last component: the given basename when its parent lists it exactly,
 * else the one entry that differs from it only in case and is the same file (dev and ino), as when a Windows folder
 * is named in other case. Distinct entries of a case-sensitive file system are never merged.
 */
export async function onDiskName(path) {
  const absolute = resolve(path);
  const name = basename(absolute);
  const parent = dirname(absolute);
  let entries;
  try {
    entries = await readdir(parent);
  } catch {
    return name;
  }
  if (entries.includes(name)) return name;
  const lower = name.toLowerCase();
  const candidates = entries.filter((entry) => entry.toLowerCase() === lower);
  if (candidates.length !== 1) return name;
  const [given, listed] = await Promise.all([
    stat(absolute, { bigint: true }).catch(() => null),
    stat(join(parent, candidates[0]), { bigint: true }).catch(() => null),
  ]);
  return given !== null && listed !== null && given.ino !== 0n && given.dev === listed.dev && given.ino === listed.ino
    ? candidates[0] : name;
}

function parseJson(textValue, name) {
  try {
    return JSON.parse(textValue);
  } catch (error) {
    return refuse('bad-json', `${name} is not JSON: ${error.message}`);
  }
}

/**
 * The records of a JSON-lines file. Only an unterminated final line (a capture cut off mid-write) is skipped and
 * counted; a malformed line that ends with a newline is refused.
 */
function parseJsonLines(textValue, name) {
  const records = [];
  let partialLines = 0;
  // Scanned line by line rather than split, so a file of many line ends cannot exhaust the heap.
  for (let i = 0, from = 0; ; i += 1) {
    const nl = textValue.indexOf('\n', from);
    const line = textValue.slice(from, nl === -1 ? textValue.length : nl).trim();
    if (line !== '') {
      try {
        records.push({ line: i + 1, value: JSON.parse(line) });
      } catch {
        if (nl !== -1) refuse('bad-json', `${name} line ${i + 1} is not JSON`);
        partialLines += 1;
      }
    }
    if (nl === -1) break;
    from = nl + 1;
  }
  return { records, partialLines };
}

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const numberOrNaN = (value) => (finite(value) ? value : Number.NaN);
const fileName = (value) => (typeof value === 'string' ? value.split(/[\\/]/).pop() : '');

/** Stable sort by a numeric or BigInt key: equal keys keep their source order (ADR-0002). */
export function stableByTime(rows, key) {
  return rows
    .map((row, position) => ({ row, position }))
    .sort((a, b) => {
      const x = key(a.row);
      const y = key(b.row);
      return x < y ? -1 : x > y ? 1 : a.position - b.position;
    })
    .map(({ row }) => row);
}

const timeSeconds = (timeNs, t0Ns) => Number(timeNs - t0Ns) / 1e9;

function msInstant(ms, startMs) {
  const timeNs = unixMsToNs(ms);
  return { timeS: timeSeconds(timeNs, unixMsToNs(startMs)), timeNs, key: timeNs };
}

function usInstant(epochUs, t0Ns) {
  if (typeof epochUs !== 'bigint') refuse('bad-input', 'a trace instant must be a BigInt of Unix microseconds');
  const timeNs = epochUs * 1000n;
  return { timeS: timeSeconds(timeNs, t0Ns), timeNs, key: epochUs };
}

const channel = (name, type, values, properties) => ({ name, type, values, ...(properties ? { properties } : {}) });

/** A group with Time_s, Time and its value channels, all as long as its rows, and its span (DRS-REQ-013). */
function timedGroup(name, rows, columns, properties = {}) {
  const span = rows.length > 0 ? { first: rows[0].timeS, last: rows[rows.length - 1].timeS } : { first: Number.NaN, last: Number.NaN };
  return {
    name,
    properties: { ...properties, span_first_s: span.first, span_last_s: span.last },
    channels: [
      channel('Time_s', 'float64', rows.map((r) => r.timeS), { unit_string: 's', description: 'seconds after t0_utc (ADR-0004)' }),
      channel('Time', 'timestamp', rows.map((r) => r.timeNs), { description: 'the same instant in UTC' }),
      ...columns.map((c) => channel(c.name, c.type, rows.map(c.get), c.properties)),
    ],
  };
}

export function readCapture(textValue) {
  const capture = parseJson(textValue, 'capture.json');
  if (capture === null || typeof capture !== 'object') refuse('bad-input', 'capture.json is not a JSON object');
  if (capture.schema !== LBA_SCHEMAS.capture) {
    refuse('unknown-schema', `capture.json has schema ${JSON.stringify(capture.schema)}; the converter knows ${LBA_SCHEMAS.capture}`);
  }
  if (!finite(capture.startMs)) refuse('bad-input', 'capture.json has no finite startMs');
  const meta = capture.meta && typeof capture.meta === 'object' ? capture.meta : {};
  for (const field of ['utcOffsetMinutes', 'stopUtcOffsetMinutes']) {
    if (meta[field] !== undefined) {
      try {
        checkUtcOffset(meta[field], `capture.json meta.${field}`);
      } catch {
        const { min, max } = UTC_OFFSET_RANGE_MINUTES;
        refuse('bad-input', `capture.json meta.${field} must be an integer number of minutes east of UTC, from ${min} to ${max} (not a string)`);
      }
    }
  }
  if ((meta.stopUtcOffsetMinutes === undefined) !== (meta.utcOffsetMinutes === undefined)) {
    refuse('bad-input', 'capture.json must provide both meta.utcOffsetMinutes and meta.stopUtcOffsetMinutes, or neither');
  }
  if (meta.frameClock !== undefined && !FRAME_CLOCKS.includes(meta.frameClock)) {
    refuse('unknown-schema', `capture.json meta.frameClock ${JSON.stringify(meta.frameClock)} is not one of ${FRAME_CLOCKS.join(', ')}`);
  }
  if (capture.gpu && typeof capture.gpu === 'object' && capture.gpu.schema !== undefined && capture.gpu.schema !== LBA_SCHEMAS.gpu) {
    refuse('unknown-schema', `capture.json gpu has schema ${JSON.stringify(capture.gpu.schema)}; the converter knows ${LBA_SCHEMAS.gpu}`);
  }
  return { capture, meta };
}

/** ArrivalTimed by capture.json meta (ADR-0004): 1 or 0 per frame, NaN when the capture names no frame clock. */
function arrivalTimed(meta) {
  if (meta.frameClock === 'arrival') {
    const from = meta.frameClockFallbackFrame;
    return finite(from) ? (frameIndex) => (frameIndex >= from ? 1 : 0) : () => 1;
  }
  if (meta.frameClock === 'recorder' || meta.frameClock === 'recording') return () => 0;
  return () => Number.NaN;
}

function framesGroup(textValue, startMs, meta) {
  const streams = [];
  const rows = [];
  let partialLines = 0;
  if (textValue !== null) {
    const parsed = parseJsonLines(textValue, 'frames.jsonl');
    partialLines = parsed.partialLines;
    for (const { line, value } of parsed.records) {
      if (value === null || typeof value !== 'object') refuse('bad-input', `frames.jsonl line ${line} is not an object`);
      if (value.record !== undefined) {
        if (value.record !== 'stream') refuse('unknown-schema', `frames.jsonl line ${line} has record ${JSON.stringify(value.record)}; the converter knows "stream"`);
        streams.push(value);
        continue;
      }
      if (!Number.isSafeInteger(value.frameIndex) || !finite(value.epochMs)) {
        refuse('bad-input', `frames.jsonl line ${line} is neither a stream header nor a frame packet with frameIndex and epochMs`);
      }
      rows.push({
        ...msInstant(value.epochMs, startMs),
        frameIndex: value.frameIndex,
        stream: Number.isSafeInteger(value.stream) ? value.stream : -1,
        written: value.written === true,
        image: value.written === true ? fileName(value.file) : '',
      });
    }
  }
  const sorted = stableByTime(rows, (r) => r.key);
  let previousWritten = null;
  for (const row of sorted) {
    row.intervalS = previousWritten === null ? Number.NaN : row.timeS - previousWritten;
    if (row.written) previousWritten = row.timeS;
  }
  const arrival = arrivalTimed(meta);
  const properties = {
    frame_count: { type: 'int32', value: sorted.length },
    written_count: { type: 'int32', value: sorted.filter((r) => r.written).length },
    stream_count: { type: 'int32', value: streams.length },
    partial_lines: { type: 'int32', value: partialLines },
  };
  for (const s of streams) {
    properties[`stream_${s.stream}_format`] = `${s.width}x${s.height}, bit depth ${s.bitDepth}, colour type ${s.colourType}, interlace ${s.interlace}`;
  }
  return timedGroup('Frames', sorted, [
    { name: 'FrameIndex', type: 'int32', get: (r) => r.frameIndex },
    { name: 'Stream', type: 'int32', get: (r) => r.stream },
    { name: 'Written', type: 'int32', get: (r) => (r.written ? 1 : 0) },
    { name: 'ArrivalTimed', type: 'float64', get: (r) => arrival(r.frameIndex) },
    { name: 'Interval_s', type: 'float64', get: (r) => r.intervalS, properties: { unit_string: 's' } },
    { name: 'Image', type: 'string', get: (r) => r.image },
  ], properties);
}

function resourcesGroup(textValue, startMs) {
  const rows = [];
  let partialLines = 0;
  if (textValue !== null) {
    const parsed = parseJsonLines(textValue, 'resources.jsonl');
    partialLines = parsed.partialLines;
    for (const { line, value } of parsed.records) {
      let ms = value?.ms;
      if (!finite(ms)) refuse('bad-input', `resources.jsonl line ${line} has no finite ms`);
      // LBA reads a stamp of 1e15 or more as nanoseconds (ext-v2.0.1:src/captureAssemble.ts:24-28).
      if (ms >= 1e15) ms = Math.round(ms / 1e6);
      rows.push({ ...msInstant(ms, startMs), sample: value });
    }
  }
  const sorted = stableByTime(rows, (r) => r.key);
  const diskNames = [...new Set(sorted.flatMap((r) => (Array.isArray(r.sample.disks) ? r.sample.disks.filter((d) => d && d.name != null).map((d) => String(d.name)) : [])))].sort();
  const counterKeys = [...new Set(sorted.flatMap((r) => (r.sample.counters && typeof r.sample.counters === 'object' ? Object.keys(r.sample.counters) : [])))].sort();
  const disk = (r, name) => (Array.isArray(r.sample.disks) ? r.sample.disks.find((d) => d && String(d.name) === name) : undefined);
  const columns = [
    { name: 'CpuPct', type: 'float64', get: (r) => numberOrNaN(r.sample.cpuPct), properties: { unit_string: '%' } },
    { name: 'RamMb', type: 'float64', get: (r) => numberOrNaN(r.sample.ramMb), properties: { unit_string: 'MB' } },
    { name: 'DiskPct', type: 'float64', get: (r) => numberOrNaN(r.sample.diskPct), properties: { unit_string: '%' } },
  ];
  diskNames.forEach((name, n) => {
    columns.push(
      { name: `Disk${n}WriteMBs`, type: 'float64', get: (r) => numberOrNaN(disk(r, name)?.writeMBs), properties: { unit_string: 'MB/s', disk_name: name } },
      { name: `Disk${n}ReadMBs`, type: 'float64', get: (r) => numberOrNaN(disk(r, name)?.readMBs), properties: { unit_string: 'MB/s', disk_name: name } },
    );
  });
  for (const key of counterKeys) {
    columns.push({ name: `Counter_${key}`, type: 'float64', get: (r) => numberOrNaN(r.sample.counters?.[key]), properties: { counter_key: key } });
  }
  return timedGroup('Resources', sorted, columns, {
    sample_count: { type: 'int32', value: sorted.length },
    partial_lines: { type: 'int32', value: partialLines },
  });
}

function gpuGroup(headerText, samplesText, startMs, plane) {
  let header = null;
  if (headerText !== null) {
    header = parseJson(headerText, 'gpu.json');
    if (header?.schema !== LBA_SCHEMAS.gpu) refuse('unknown-schema', `gpu.json has schema ${JSON.stringify(header?.schema)}; the converter knows ${LBA_SCHEMAS.gpu}`);
  }
  const available = header === null ? samplesText !== null : header.available === true;
  const rows = [];
  let partialLines = 0;
  if (available && samplesText !== null) {
    const parsed = parseJsonLines(samplesText, 'gpu.jsonl');
    partialLines = parsed.partialLines;
    for (const { line, value } of parsed.records) {
      if (!finite(value?.ms) || !Array.isArray(value.gpus)) refuse('bad-input', `gpu.jsonl line ${line} has no finite ms and gpus`);
      rows.push({ ...msInstant(value.ms, startMs), gpus: value.gpus });
    }
  }
  const sorted = stableByTime(rows, (r) => r.key);
  const names = new Map((Array.isArray(header?.gpus) ? header.gpus : []).map((g) => [g.index, String(g.name ?? '')]));
  const indices = [...new Set(sorted.flatMap((r) => r.gpus.map((g) => g?.index).filter(Number.isSafeInteger)))].sort((a, b) => a - b);
  const columns = [];
  for (const index of indices) {
    const reading = (r) => r.gpus.find((g) => g?.index === index);
    for (const [field, suffix, unit] of GPU_FIELDS) {
      if (!sorted.some((r) => reading(r) && field in reading(r))) continue;
      columns.push({
        name: `Gpu${index}${suffix}`,
        type: 'float64',
        get: (r) => numberOrNaN(reading(r)?.[field]),
        properties: { unit_string: unit, gpu_index: { type: 'int32', value: index }, gpu_name: names.get(index) ?? '' },
      });
    }
  }
  const lag = GPU_UTILIZATION_LAG_S[plane];
  const group = timedGroup('Gpu', sorted, columns, {
    sample_count: { type: 'int32', value: sorted.length },
    partial_lines: { type: 'int32', value: partialLines },
    gpu_available: available,
    utilization_lag_s: lag ? lag.max : Number.NaN,
    utilization_lag_min_s: lag ? lag.min : Number.NaN,
    utilization_lag_max_s: lag ? lag.max : Number.NaN,
  });
  return { group, present: available && samplesText !== null };
}

function lateStart(rows, firstFrameS) {
  return rows.length > 0 && rows[0].timeS > firstFrameS;
}

function dettGroup(source, t0Ns, firstFrameS) {
  const trace = source?.trace;
  const events = Array.isArray(trace?.events) ? trace.events : [];
  const rows = stableByTime(events.map((e) => ({ ...usInstant(e.epochUs, t0Ns), event: e })), (r) => r.key);
  const properties = {
    event_count: { type: 'int32', value: rows.length },
    late_start: lateStart(rows, firstFrameS),
  };
  if (trace?.sourceFormat === 'text-only') {
    properties.source_format = 'text-only';
    properties.overflow_status = 'unknown';
  }
  if (typeof trace?.isOverflowed === 'boolean') properties.isOverflowed = trace.isOverflowed;
  if (Number.isSafeInteger(trace?.startIndex)) properties.startIndex = { type: 'int32', value: trace.startIndex };
  if (Number.isSafeInteger(trace?.messageCount)) properties.messageCount = { type: 'int32', value: trace.messageCount };
  return timedGroup('DettEvents', rows, [
    { name: 'Index', type: 'int32', get: (r) => r.event.index },
    { name: 'EventType', type: 'int32', get: (r) => r.event.eventType },
    { name: 'EvtSubType', type: 'int32', get: (r) => r.event.evtSubType },
    { name: 'ThreadID', type: 'int64', get: (r) => r.event.threadID },
    { name: 'CallChainID', type: 'int64', get: (r) => r.event.callChainID },
    { name: 'CpuId', type: 'int32', get: (r) => (Number.isSafeInteger(r.event.cpuId) ? r.event.cpuId : -1), properties: { description: 'the CPU of the event; -1 = unknown, when the trace does not give it' } },
    { name: 'VI', type: 'string', get: (r) => (typeof r.event.vi === 'string' ? r.event.vi : '') },
    { name: 'Event', type: 'string', get: (r) => (typeof r.event.event === 'string' ? r.event.event : '') },
    { name: 'Details', type: 'string', get: (r) => (typeof r.event.details === 'string' ? r.event.details : '') },
  ], properties);
}

function visaGroup(source, t0Ns, firstFrameS) {
  const calls = Array.isArray(source?.calls) ? source.calls : [];
  const rows = stableByTime(calls.map((c) => ({ ...usInstant(c.epochUs, t0Ns), call: c })), (r) => r.key);
  const str = (value) => (typeof value === 'string' ? value : '');
  const int = (value) => (Number.isSafeInteger(value) ? value : 0);
  return timedGroup('VisaCalls', rows, [
    { name: 'Duration_s', type: 'float64', get: (r) => numberOrNaN(r.call.durationS), properties: { unit_string: 's' } },
    { name: 'StatusCode', type: 'int64', get: (r) => int(r.call.statusCode) },
    { name: 'ProcessId', type: 'int64', get: (r) => int(r.call.processId) },
    { name: 'ThreadId', type: 'int64', get: (r) => int(r.call.threadId) },
    { name: 'Call', type: 'string', get: (r) => str(r.call.call) },
    { name: 'Type', type: 'string', get: (r) => str(r.call.type) },
    { name: 'StatusName', type: 'string', get: (r) => str(r.call.statusName) },
  ], {
    call_count: { type: 'int32', value: rows.length },
    clock_assumed: 'host-local',
    export_format: typeof source?.format === 'string' ? source.format : '',
    late_start: lateStart(rows, firstFrameS),
  });
}

/** The kind of a marker set in DIAdem, and of one made from a DETT User Defined event (ADR-0008). */
export const STATION_MARKER_KIND = 'station-marker';
export const DETT_USER_EVENT_KIND = 'dett-user-event';
/** The station's own markers, in the station's run folder beside run.tdms (ADR-0008, decision 3). */
export const STATION_MARKERS_FILE = 'markers.station.json';
export const STATION_MARKERS_SCHEMA = 'diadem-reviewer-station/markers@1';
export const MARKER_LABEL_MAX = 80;
/**
 * Why a new station marker's label is refused with code label-unreadable: DIAdem 2026 does not read back a text value
 * with a character outside the Basic Multilingual Plane (#55). Every route that adds a station marker gives this reason.
 */
export const UNREADABLE_LABEL = 'a station marker label must be plain text that DIAdem 2026 can read, without a character such as an emoji';
/** DETT's name for the event of Generate User-Defined Trace Event, as its Event column shows it. */
export const DETT_USER_DEFINED_EVENT = 'User Defined';
const ISO_8601 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** An ISO 8601 date and time whose every field is in range; Date.parse alone rolls 2031-02-30 over to March. */
function isIsoDateTime(value) {
  const m = typeof value === 'string' ? ISO_8601.exec(value) : null;
  if (m === null) return false;
  const [year, month, day, hour, minute, second = 0, offsetHour = 0, offsetMinute = 0] = m.slice(1).map((f) => (f === undefined ? undefined : Number(f)));
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return daysInMonth !== undefined && day >= 1 && day <= daysInMonth && hour <= 23 && minute <= 59 && second <= 59
    && offsetHour <= 23 && offsetMinute <= 59 && Number.isFinite(Date.parse(value));
}

/** Refuse a station marker that breaks ADR-0008's rules; `where` names it in the refusal. */
function checkStationMarker(m, where) {
  if (m === null || typeof m !== 'object' || Array.isArray(m)) refuse('bad-input', `${where} is not an object`);
  if (m.kind !== STATION_MARKER_KIND) refuse('bad-input', `${where} has kind ${JSON.stringify(m.kind)}; a station marker has kind ${STATION_MARKER_KIND}`);
  if (!finite(m.instantMs)) refuse('bad-input', `${where} has no finite instantMs`);
  if (typeof m.label !== 'string' || [...m.label].length > MARKER_LABEL_MAX) {
    refuse('bad-input', `${where} needs a label of at most ${MARKER_LABEL_MAX} characters`);
  }
  if (!isIsoDateTime(m.createdAt)) {
    refuse('bad-input', `${where} needs createdAt as an ISO 8601 date and time`);
  }
  if (m.id !== undefined && typeof m.id !== 'string') refuse('bad-input', `${where} has an id that is not a string`);
}

/**
 * The station markers of `<stationRunDir>/markers.station.json`, or null when there is no such file. A file that
 * is not JSON, has another schema or holds a marker that breaks ADR-0008's rules is refused.
 */
export async function readStationMarkers(stationRunDir) {
  const path = join(stationRunDir, STATION_MARKERS_FILE);
  const textValue = await readText(path);
  return textValue === null ? null : parseStationMarkers(textValue, path);
}

/** The station markers of a `markers.station.json` text read from `path`, refused as readStationMarkers refuses them. */
export function parseStationMarkers(textValue, path) {
  const sidecar = parseJson(textValue, path);
  if (sidecar === null || typeof sidecar !== 'object' || sidecar.schema !== STATION_MARKERS_SCHEMA) {
    refuse('unknown-schema', `${path} has schema ${JSON.stringify(sidecar?.schema)}; the converter knows ${STATION_MARKERS_SCHEMA}`);
  }
  if (!Array.isArray(sidecar.markers)) refuse('bad-input', `${path} has no markers array`);
  sidecar.markers.forEach((m, i) => checkStationMarker(m, `${path} markers[${i}]`));
  return sidecar.markers;
}

const isDettUserEvent = (e) => typeof e?.event === 'string' && e.event.trim().toLowerCase() === DETT_USER_DEFINED_EVENT.toLowerCase();

/**
 * The Markers group (ADR-0008): capture.json markers[], the DETT User Defined events and the station markers, one
 * row each, in time order; equal times keep that source order. A field a marker lacks is empty or NaN.
 */
export function parseOperatorTriggersText(textValue, path) {
  if (textValue === null) return [];
  const endsWithLf = textValue.endsWith('\n');
  const lines = textValue.split('\n');
  const out = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '') continue;
    const where = `${path}:${i + 1}`;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      if (!endsWithLf && i === lines.length - 1) continue;
      refuse('bad-input', `${where} is not valid JSON`);
    }
    if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) refuse('bad-input', `${where} is not an object`);
    if (typeof rec.schema !== 'string' || !OPERATOR_TRIGGER_SCHEMAS.has(rec.schema)) {
      refuse('unknown-schema', `${where} has schema ${JSON.stringify(rec.schema)}`);
    }
    if (rec.kind !== OPERATOR_TRIGGER_KIND) refuse('bad-input', `${where} has kind ${JSON.stringify(rec.kind)}; expected ${OPERATOR_TRIGGER_KIND}`);
    if (typeof rec.id !== 'string' || rec.id.trim() === '' || rec.id.length > 80) {
      refuse('bad-input', `${where} needs a non-empty string id of at most 80 characters`);
    }
    if (!finite(rec.epochMs)) refuse('bad-input', `${where} has no finite epochMs`);
    if (typeof rec.label !== 'string' || [...rec.label].length > MARKER_LABEL_MAX) {
      refuse('bad-input', `${where} needs a label of at most ${MARKER_LABEL_MAX} characters`);
    }
    if (/[\uD800-\uDFFF]/.test(rec.label)) refuse('label-unreadable', UNREADABLE_LABEL);
    if (!isIsoDateTime(rec.emittedAtUtc)) refuse('bad-input', `${where} needs emittedAtUtc as an ISO 8601 date and time`);
    if (!seen.has(rec.id)) {
      seen.add(rec.id);
      out.push(rec);
    }
  }
  return out;
}

function markersGroup(capture, t0Ns, dettSource, stationMarkers, operatorTriggers = []) {
  const markers = Array.isArray(capture.markers) ? capture.markers : [];
  const lacking = { frameIndex: Number.NaN, grabDeltaMs: Number.NaN, grabAdmitted: Number.NaN, sourceKind: '', sourceSampleMs: Number.NaN };
  const onLbaAxis = (instantMs) => {
    const timeNs = t0Ns + BigInt(Math.round(instantMs * 1e6));
    return { timeS: timeSeconds(timeNs, t0Ns), timeNs };
  };
  const seenIds = new Set();
  const rows = markers.map((m, i) => {
    if (m === null || typeof m !== 'object' || !finite(m.instantMs)) refuse('bad-input', `capture.json markers[${i}] has no finite instantMs`);
    const grab = m.imageGrab && typeof m.imageGrab === 'object' ? m.imageGrab : {};
    const source = m.source && typeof m.source === 'object' ? m.source : {};
    const id = typeof m.id === 'string' ? m.id : '';
    if (id !== '') seenIds.add(id);
    return {
      ...onLbaAxis(m.instantMs),
      id,
      kind: typeof m.kind === 'string' ? m.kind : '',
      label: typeof m.label === 'string' ? m.label : '',
      frameIndex: numberOrNaN(m.frameIndex),
      grabDeltaMs: numberOrNaN(grab.deltaMs),
      grabAdmitted: typeof grab.admitted === 'boolean' ? (grab.admitted ? 1 : 0) : Number.NaN,
      sourceKind: typeof source.kind === 'string' ? source.kind : '',
      sourceSampleMs: numberOrNaN(source.sampleMs),
    };
  });
  for (const t of operatorTriggers) {
    if (seenIds.has(t.id)) continue;
    seenIds.add(t.id);
    rows.push({
      ...onLbaAxis(t.epochMs - capture.startMs),
      id: t.id,
      kind: OPERATOR_TRIGGER_KIND,
      label: t.label,
      frameIndex: Number.NaN,
      grabDeltaMs: Number.NaN,
      grabAdmitted: Number.NaN,
      sourceKind: typeof t.sourceKind === 'string' ? t.sourceKind : '',
      sourceSampleMs: t.epochMs,
    });
  }
  const events = Array.isArray(dettSource?.trace?.events) ? dettSource.trace.events : [];
  for (const e of events.filter(isDettUserEvent)) {
    const { timeS, timeNs } = usInstant(e.epochUs, t0Ns);
    rows.push({ timeS, timeNs, id: '', kind: DETT_USER_EVENT_KIND, label: typeof e.details === 'string' ? e.details : '', ...lacking });
  }
  for (const m of stationMarkers ?? []) {
    rows.push({ ...onLbaAxis(m.instantMs), id: m.id ?? '', kind: STATION_MARKER_KIND, label: m.label, ...lacking });
  }
  const sorted = stableByTime(rows, (r) => r.timeNs);
  return timedGroup('Markers', sorted, [
    { name: 'Id', type: 'string', get: (r) => r.id },
    { name: 'Kind', type: 'string', get: (r) => r.kind },
    { name: 'Label', type: 'string', get: (r) => r.label },
    { name: 'FrameIndex', type: 'float64', get: (r) => r.frameIndex },
    { name: 'GrabDeltaMs', type: 'float64', get: (r) => r.grabDeltaMs, properties: { unit_string: 'ms' } },
    { name: 'GrabAdmitted', type: 'float64', get: (r) => r.grabAdmitted },
    { name: 'SourceKind', type: 'string', get: (r) => r.sourceKind },
    { name: 'SourceSampleMs', type: 'float64', get: (r) => r.sourceSampleMs, properties: { unit_string: 'ms' } },
  ], { marker_count: { type: 'int32', value: sorted.length } });
}

// Windows refuses a rename onto a file that another rename is replacing at that moment; that is transient.
// `check` runs right before each attempt, so the station root is checked again after every wait; every caller gives one.
async function renameReplacing(from, to, renameFile, check) {
  for (let attempt = 0; ; attempt += 1) {
    await check();
    try {
      return await renameFile(from, to);
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await new Promise((done) => setTimeout(done, 10 + attempt * 10));
    }
  }
}

/**
 * The run's UTC offset (ADR-0005): an explicit or capture-time offset when given, which must agree with
 * the DETT pair modulo 24 hours; else the pair's, refused when it is ambiguous or its first row is at 00:00:00;
 * otherwise none.
 */
function utcOffsetOf(pairOffset, utcOffset, pair, source = 'operator') {
  if (pairOffset !== null) {
    if (utcOffset === undefined && pair.firstAtMidnight) {
      refuse(
        'dett-text-relative-ambiguous',
        `the first row of ${pair.txtFile} is at 00:00:00, as an export in relative time is, so the DETT pair's offset ` +
          `(${formatUtcOffset(pairOffset)}) may be only the time of the first event; export it again with DETT's absolute time format, ` +
          'or confirm the run\'s offset with --utc-offset (ADR-0005)',
      );
    }
    if (utcOffset !== undefined) {
      if ((((utcOffset - pairOffset) % 1440) + 1440) % 1440 !== 0) {
        const label = source === 'operator' ? '--utc-offset' : 'capture.json meta.utcOffsetMinutes';
        refuse('utc-offset-mismatch', `${label} ${formatUtcOffset(utcOffset)} does not agree with the DETT pair, which gives ${formatUtcOffset(pairOffset)} (ADR-0005)`);
      }
      return { minutes: utcOffset, source };
    }
    if (pairOffset > AMBIGUOUS_UTC_OFFSET_MINUTES.min) {
      const other = pairOffset - 1440;
      refuse(
        'utc-offset-ambiguous',
        `the DETT pair gives the UTC offset ${formatUtcOffset(pairOffset)} or ${formatUtcOffset(other)}, a whole day apart, and cannot tell which; ` +
          `give the run's offset with --utc-offset=${formatUtcOffset(pairOffset)} or --utc-offset=${formatUtcOffset(other)} (ADR-0005)`,
      );
    }
    return { minutes: pairOffset, source: 'dett-pair' };
  }
  if (utcOffset !== undefined) return { minutes: utcOffset, source };
  return { minutes: Number.NaN, source: 'none' };
}

/**
 * The trace part of a conversion (ADR-0014, ADR-0005): the files of `NITraces`, the DETT trace joined to its `.txt`,
 * the run's UTC offset and the NI I/O Trace calls dated with it. convertRun and the trace check (src/trace-check.mjs,
 * DRS-REQ-024) both call it, so a run's traces are refused alike by both, with the same codes, in the same order.
 *
 * Returns { nitracesDir, nitraceFiles, dettSource, visaSource, offset, absent }: dettSource with the `.txt` joined,
 * visaSource with its calls in epochUs, offset as utcOffsetOf gives it, and absent the trace inputs of INPUT_NAMES
 * the run lacks. `progress`, when given, is filled as the inspection goes, so a caller can see how far a refused one
 * got: stage (the step running: nitraces, dett-det, dett-txt, utc-offset or iotrace-export), nitraceFiles, dettSource
 * as its source gave it, pairOffset (the DETT pair's offset in minutes), offset, and visaSource as its source gave it.
 *
 * @param {object} options
 * @param {string} options.runPath the resolved LBA run folder
 * @param {bigint} options.t0Ns T0 in Unix nanoseconds, which dates the I/O Trace times of day
 * @param {Function} [options.dett] the DETT source (default detFileDettSource(dettLimits))
 * @param {object} [options.dettLimits] { dettMaxMib, dettMaxRecords }: the default DETT source's limits and, for a
 *   text-only DETT export, its record limit; checked and copied (dettOptions) before anything is read, also when
 *   `dett` is given. A direct call takes no source digest and has no opaque-reader guard: those are convertRun's.
 * @param {Function} [options.visa] the NI I/O Trace source (default ioTraceExportSource())
 * @param {number} [options.utcOffset] the operator's UTC offset in minutes east of UTC
 * @param {number} [options.captureUtcOffset] LBA's UTC offset at capture start, in minutes east of UTC
 * @param {number} [options.stopUtcOffset] LBA's UTC offset at capture stop, in minutes east of UTC
 * @param {object} [options.progress] filled as the inspection goes
 */
export async function inspectTraces({
  runPath, t0Ns, dett, dettLimits = {}, visa = ioTraceExportSource(), utcOffset,
  captureUtcOffset, stopUtcOffset, progress = {},
}) {
  const dettOpts = dettOptions(dettLimits);
  const { maxRecords } = resolveDettLimits(dettOpts);
  const dettReader = dett ?? detFileDettSource(dettOpts);
  const textEvent = (row, epochUs, epochNs) => ({
    index: row.number,
    eventType: -1,
    evtSubType: -1,
    threadID: row.threadID ?? -1,
    callChainID: -1,
    cpuId: row.cpuId ?? -1,
    ...(epochUs === undefined ? {} : { epochUs }),
    ...(epochNs === undefined ? {} : { epochNs }),
    vi: row.vi,
    event: row.event,
    details: row.details,
  });
  progress.stage = 'nitraces';
  const nitracesDir = join(runPath, NITRACES_DIR);
  const nitraceFiles = existsSync(nitracesDir) ? (await readdir(nitracesDir, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name) : [];
  progress.nitraceFiles = nitraceFiles;
  const context = { runDir: runPath, nitracesDir, nitraceFiles };
  const absent = [];
  checkTraceKinds(nitracesDir, nitraceFiles);
  progress.stage = 'dett-det';
  let dettSource = await dettReader(context);
  progress.dettSource = dettSource;
  let textOnlyRows = null;
  if (dettSource === null) absent.push('dett-det');
  const txtFile = nitraceFiles.find((name) => traceKindOf(name) === '.txt');
  let pairOffset = null;
  let pair = null;
  if (txtFile === undefined) {
    absent.push('dett-txt');
  } else {
    progress.stage = 'dett-txt';
    if (dettSource === null) {
      const parsed = await readDettText(nitracesDir, txtFile, { maxRows: maxRecords });
      for (let i = 0; i < parsed.rows.length; i += 1) {
        if (parsed.rows[i].number !== i) {
          refuse('bad-export', `${txtFile} row ${i} is numbered ${parsed.rows[i].number}; a text-only DETT export must number each row with its position`);
        }
      }
      if (parsed.pending !== null) throw parsed.pending.refusal;
      if (parsed.rowCount > maxRecords) {
        refuse('limit-records', `${txtFile}: the DETT text export has ${parsed.rowCount} rows; the limit is ${maxRecords} records`);
      }
      textOnlyRows = parsed.rows;
      dettSource = { trace: { events: textOnlyRows.map((row) => textEvent(row)), sourceFormat: 'text-only' }, file: txtFile };
      progress.dettSource = dettSource;
    } else {
      const joined = joinDettText(dettSource.trace, await readDettText(nitracesDir, txtFile, { maxRows: (dettSource.trace?.events?.length ?? 0) + 1 }), { detFile: dettSource.file, txtFile });
      dettSource = { ...dettSource, trace: { ...dettSource.trace, events: joined.events } };
      pairOffset = joined.offsetMinutes;
      progress.pairOffset = pairOffset;
      pair = { txtFile, firstAtMidnight: joined.firstAtMidnight };
    }
  }
  progress.stage = 'utc-offset';
  const hasLocalTimes = txtFile !== undefined || nitraceFiles.some((name) => ['.xml', '.csv'].includes(traceKindOf(name)));
  if (utcOffset !== undefined && captureUtcOffset !== undefined && utcOffset !== captureUtcOffset) {
    refuse(
      'utc-offset-mismatch',
      `--utc-offset ${formatUtcOffset(utcOffset)} does not agree with capture.json meta.utcOffsetMinutes ${formatUtcOffset(captureUtcOffset)}`,
    );
  }
  const selectedOffset = utcOffset ?? captureUtcOffset;
  const selectedSource = utcOffset !== undefined ? 'operator' : captureUtcOffset !== undefined ? 'capture' : 'operator';
  const offset = utcOffsetOf(pairOffset, selectedOffset, pair, selectedSource);
  progress.offset = offset;
  if (hasLocalTimes && stopUtcOffset !== undefined && captureUtcOffset !== stopUtcOffset) {
    refuse(
      'utc-offset-changes',
      `the capture UTC offset changes from ${formatUtcOffset(captureUtcOffset)} at start to ${formatUtcOffset(stopUtcOffset)} at stop; local trace times of day cannot be dated across that change (ADR-0005)`,
    );
  }
  if (textOnlyRows !== null) {
    progress.stage = 'dett-txt';
    if (dettFirstAtMidnight(textOnlyRows)) {
      refuse(
        'dett-text-relative-ambiguous',
        `the first row of the text-only DETT export ${txtFile} is within 1 µs of 00:00:00, as an export in relative time is; ` +
          'a capture or explicit UTC offset does not establish an absolute time origin: supply the matching .det and absolute-time .txt pair, ' +
          'or record and export again with an unambiguous absolute start time (ADR-0005, ADR-0024)',
      );
    }
    if (offset.source === 'none') {
      refuse('no-utc-offset', `${txtFile} holds local times of day and the run has no UTC offset (the capture UTC offset is missing): use a capture that recorded both meta.utcOffsetMinutes (start) and meta.stopUtcOffsetMinutes (stop) in capture.json as integer minutes east of UTC, or pass --utc-offset <+hh:mm> (ADR-0005)`);
    }
    const datedRows = textOnlyRows.length === 0 ? [] : dateTimesOfDay(
      textOnlyRows.map((row) => ({ ...row, durationS: 0 })),
      { t0Ns, offsetMinutes: offset.minutes, file: txtFile },
    );
    dettSource = {
      ...dettSource,
      trace: {
        ...dettSource.trace,
        events: datedRows.map((row) => textEvent(row, row.epochUs, row.epochNs)),
      },
    };
    progress.dettSource = dettSource;
  }
  progress.stage = 'iotrace-export';
  let visaSource = await visa(context);
  progress.visaSource = visaSource;
  if (visaSource === null) absent.push('iotrace-export');
  else if (visaSource.timesOfDay === true) {
    if (offset.source === 'none') {
      refuse('no-utc-offset', `${visaSource.file} holds local times of day and the run has no UTC offset (the capture UTC offset is missing): use a capture that recorded both meta.utcOffsetMinutes (start) and meta.stopUtcOffsetMinutes (stop) in capture.json as integer minutes east of UTC, or pass --utc-offset <+hh:mm> (ADR-0005)`);
    }
    visaSource = { ...visaSource, calls: dateTimesOfDay(visaSource.calls, { t0Ns, offsetMinutes: offset.minutes, file: visaSource.file }) };
  }
  return { nitracesDir, nitraceFiles, dettSource, visaSource, offset, absent };
}

/**
 * For the trace check (DRS-REQ-024): the UniformLimitError that convertRun would raise because of the run's traces,
 * or null. The Uniform grid (ADR-0010) is checked, not built, with resources.jsonl and the GPU samples read as
 * convertRun reads them. A refusal that the grid without the traces would raise too is not the traces', so it gives
 * null, as does a run whose resources or GPU samples convertRun refuses before it reaches the traces.
 *
 * @param {object} options
 * @param {string} options.runPath the resolved LBA run folder
 * @param {object} options.capture capture.json as readCapture gives it, with its meta
 * @param {object} options.traces what inspectTraces returned for the run
 * @param {number} [options.uniformMaxMib] the most channel data of the Uniform group, in MiB (default 512), rounded
 *   down to whole bytes and checked (mibAsBytes) before anything is read
 */
export async function traceUniformLimit({ runPath, capture: { capture, meta }, traces, uniformMaxMib = UNIFORM_DEFAULT_MAX_MIB }) {
  const uniformMaxBytes = mibAsBytes(uniformMaxMib, '--uniform-max-mib');
  const startMs = capture.startMs;
  const t0Ns = unixMsToNs(startMs);
  let resources = null;
  let gpu = null;
  try {
    const resourcesText = await readText(join(runPath, 'resources.jsonl'));
    if (resourcesText !== null) resources = resourcesGroup(resourcesText, startMs);
    const plane = typeof capture.plane === 'string' ? capture.plane : meta.plane;
    const samples = gpuGroup(await readText(join(runPath, 'gpu.json')), await readText(join(runPath, 'gpu.jsonl')), startMs, plane);
    if (samples.present) gpu = samples.group;
  } catch (error) {
    if (error instanceof ConvertRefusal || typeof error?.code === 'string') return null;
    throw error;
  }
  const grid = (withTraces) => uniformGrid({
    t0Ns,
    resources,
    gpu,
    dett: withTraces && traces.dettSource !== null ? dettGroup(traces.dettSource, t0Ns, 0) : null,
    visa: withTraces && traces.visaSource !== null ? visaGroup(traces.visaSource, t0Ns, 0) : null,
    maxBytes: uniformMaxBytes,
    limitMib: uniformMaxMib,
  });
  try {
    grid(true);
    return null;
  } catch (error) {
    if (!(error instanceof UniformLimitError)) throw error;
    try {
      grid(false);
    } catch (without) {
      if (without instanceof UniformLimitError) return null;
      throw without;
    }
    return error;
  }
}

/**
 * Convert one run folder. Returns { stationRunDir, tdmsPath, file } where file is what was encoded.
 *
 * @param {object} options
 * @param {string} options.runDir the LBA run folder, named run-<uuid>
 * @param {string} options.stationRoot the station root; the run goes to <stationRoot>/<run folder name>/run.tdms
 * @param {Function} [options.dett] the DETT source (default detFileDettSource(dettLimits))
 * @param {object} [options.dettLimits] { dettMaxMib, dettMaxRecords } for the default DETT source
 * @param {Function} [options.visa] the NI I/O Trace source (default ioTraceExportSource())
 * @param {number} [options.utcOffset] the operator's UTC offset in minutes east of UTC (--utc-offset, ADR-0005)
 * @param {number} [options.uniformMaxMib] the most channel data of the Uniform group, in MiB (default 512)
 * @param {number} [options.digestMaxMib] the verification budget of one source-digest pass, in MiB (default
 *   SOURCE_DIGEST_MAX_MIB, ADR-0023 decision 1)
 * @param {object} [options.fs] replaces node:fs/promises' open and rename (and optionally rm) for the output in tests
 * @param {string} [options.stagingName] the staging file's name in the station run folder, for tests (default random)
 */
export async function convertRun({ runDir, stationRoot, dett, dettLimits = {}, visa, utcOffset, uniformMaxMib = UNIFORM_DEFAULT_MAX_MIB, digestMaxMib = SOURCE_DIGEST_MAX_MIB, fs = { open, rename }, stagingName }) {
  // Every reader option is checked, and copied once, before any input is read or hashed (ADR-0023 decision 1).
  const uniformMaxBytes = mibAsBytes(uniformMaxMib, '--uniform-max-mib');
  const dettOpts = dettOptions(dettLimits);
  const digestMaxBytes = sourceDigestBudget(digestMaxMib);
  const dettReader = dett ?? detFileDettSource(dettOpts);
  const visaReader = visa ?? ioTraceExportSource();
  const sourceReadLimits = converterReadLimits(dettReader, visaReader, dettOpts);
  if (utcOffset !== undefined) checkUtcOffset(utcOffset);
  if (stagingName !== undefined && (typeof stagingName !== 'string' || basename(stagingName) !== stagingName || stagingName === RUN_FILE || /^\.*$/.test(stagingName))) {
    throw new RangeError('stagingName must be a plain file name other than run.tdms');
  }
  const root = await checkStationRoot(stationRoot, runDir);
  const runPath = resolve(runDir);
  if (!RUN_DIRECTORY.test(basename(runPath))) refuse('bad-run-folder', `${runDir} is not an LBA run folder (run-<uuid>)`);
  const info = await stat(runPath).catch(() => null);
  if (!info?.isDirectory()) refuse('bad-run-folder', `${runDir} is not a folder`);
  // The run's identity is the name the file system lists, so another case of a Windows path names the same run.
  const lbaRun = await onDiskName(runPath);
  // Taken before the inputs are read, and again right before run.tdms is replaced: a run whose inputs changed
  // meanwhile is refused, so the published digest is that of the bytes this conversion read (ADR-0023 decision 1).
  // Trace files are read no further than their readers read them, so one listed over its limit is refused by its
  // reader without having been read for the digest; a source that declares no limits cannot be relied on to refuse
  // one, so such a file is refused here, before any input is opened. A file that grows past its limit while the pass
  // reads it refuses the pass itself, whatever its source, so no reader runs on a run known to be over a limit. Each
  // pass reads at most the verification budget, plus one probe byte of a file it refuses for having grown.
  const sourcePass = await sourceDigestPass(runDir, sourceReadLimits.limits, digestMaxBytes, (overLimit) => {
    const overOpaque = overLimit.filter((name) => sourceReadLimits.opaque.has(traceKindOf(name)));
    if (overOpaque.length > 0) {
      refuse('limit-input', `${runDir}: ${overOpaque.join(', ')} is over what the converter reads of it for a DETT or NI I/O Trace source that declares no readLimits (ADR-0023)`);
    }
  });
  const sourceDigest = sourcePass.digest;
  const changed = () => refuse('source-changed', `${runDir} changed while it was converted, so ${RUN_FILE} was not replaced; convert it again once LBA has finished writing the run (ADR-0023)`);
  // The second whole pass comes before the first rename attempt; before each retry the inputs are compared by kind,
  // size, inode and modification and change times with that pass's, opening none, so a conversion reads at most
  // twice the budget of them however often the rename is retried.
  let recheck = null;
  const checkSource = async () => {
    if (sourcePass.overLimit.length > 0) {
      refuse('limit-input', `${runDir}: ${sourcePass.overLimit.join(', ')} is over the readLimits its source declares, and the source did not refuse it, so ${RUN_FILE} was not replaced (ADR-0023)`);
    }
    if (recheck === null) {
      recheck = await sourceDigestPass(runDir, sourceReadLimits.limits, digestMaxBytes);
      if (recheck.digest !== sourceDigest) changed();
    } else if (statSignature(await listSourceInputs(runPath, sourceReadLimits.limits)) !== recheck.signature) {
      changed();
    }
  };

  const captureText = await readText(join(runPath, 'capture.json'));
  if (captureText === null) refuse('bad-run-folder', `${runDir} has no capture.json`);
  const { capture, meta } = readCapture(captureText);
  const ringText = await readText(join(runPath, 'ring.json'));
  if (ringText !== null) {
    const ring = parseJson(ringText, 'ring.json');
    if (ring?.schema !== LBA_SCHEMAS.ring) refuse('unknown-schema', `ring.json has schema ${JSON.stringify(ring?.schema)}; the converter knows ${LBA_SCHEMAS.ring}`);
  }
  const startMs = capture.startMs;
  const t0Ns = unixMsToNs(startMs);
  const absent = new Set();

  const framesText = await readText(join(runPath, 'frames.jsonl'));
  if (framesText === null) absent.add('frames.jsonl');
  const frames = framesGroup(framesText, startMs, meta);
  const resourcesText = await readText(join(runPath, 'resources.jsonl'));
  if (resourcesText === null) absent.add('resources.jsonl');
  const resources = resourcesGroup(resourcesText, startMs);
  const plane = typeof capture.plane === 'string' ? capture.plane : meta.plane;
  const gpu = gpuGroup(await readText(join(runPath, 'gpu.json')), await readText(join(runPath, 'gpu.jsonl')), startMs, plane);
  if (!gpu.present) absent.add('gpu.jsonl');

  const traces = await inspectTraces({
    runPath, t0Ns, dett: dettReader, dettLimits: dettOpts, visa: visaReader, utcOffset, captureUtcOffset: meta.utcOffsetMinutes,
    stopUtcOffset: meta.stopUtcOffsetMinutes,
  });
  for (const name of traces.absent) absent.add(name);
  const { dettSource, visaSource, offset } = traces;

  const firstFrameS = frames.channels[0].values.length > 0 ? frames.channels[0].values[0] : 0;
  const dettEvents = dettGroup(dettSource, t0Ns, firstFrameS);
  const visaCalls = visaGroup(visaSource, t0Ns, firstFrameS);
  const opTriggersText = await readText(join(runPath, OPERATOR_TRIGGERS_FILE));
  const opTriggers = parseOperatorTriggersText(opTriggersText, OPERATOR_TRIGGERS_FILE);
  const markers = markersGroup(capture, t0Ns, dettSource, await readStationMarkers(join(root, lbaRun)), opTriggers);
  const values = (group, name) => group.channels.find((c) => c.name === name).values;
  const correlation = correlate(
    values(frames, 'Time').map((timeNs, i) => ({
      timeNs, written: values(frames, 'Written')[i], intervalS: values(frames, 'Interval_s')[i],
    })),
    values(dettEvents, 'Time'), values(visaCalls, 'Time'), values(markers, 'Time'),
  );
  const { interval_median_s, ...correlationChannels } = correlation;
  frames.properties.interval_median_s = { type: 'float64', value: interval_median_s };
  for (const [name, data] of Object.entries(correlationChannels)) frames.channels.push(channel(name, 'int32', data));
  let uniform;
  try {
    uniform = uniformGroup({
      t0Ns,
      resources: resourcesText === null ? null : resources,
      gpu: gpu.present ? gpu.group : null,
      dett: dettSource === null ? null : dettEvents,
      visa: visaSource === null ? null : visaCalls,
      maxBytes: uniformMaxBytes,
      limitMib: uniformMaxMib,
    });
  } catch (error) {
    if (error instanceof UniformLimitError) {
      const refusal = new ConvertRefusal(error.code, `${runDir}: ${error.message}`);
      refusal.reason = error.reason;
      throw refusal;
    }
    throw error;
  }
  const groups = [frames, resources, gpu.group, dettEvents, visaCalls, markers, uniform];

  const frameSpan = frames.properties.span_last_s - frames.properties.span_first_s;
  const count = (group) => ({ type: 'int32', value: group.channels[0].values.length });
  const file = {
    properties: {
      name: lbaRun,
      drs_schema: RUN_SCHEMA,
      lba_run: lbaRun,
      lba_run_dir: runPath,
      source_digest: sourceDigest,
      t0_utc: { type: 'timestamp', value: t0Ns },
      t0_unix_ms: startMs,
      utc_offset_minutes: offset.minutes,
      utc_offset_source: offset.source,
      reference_clock: 'DETT',
      frame_clock: typeof meta.frameClock === 'string' ? meta.frameClock : '',
      absent_inputs: INPUT_NAMES.filter((n) => absent.has(n)).join(', '),
      duration_s: Number.isFinite(frameSpan) ? frameSpan : finite(capture.durationMs) ? capture.durationMs / 1000 : Number.NaN,
      frame_count: count(frames),
      dett_event_count: count(dettEvents),
      visa_call_count: count(visaCalls),
      marker_count: count(markers),
      workload: typeof capture.workload === 'string' ? capture.workload : '',
      plane: typeof plane === 'string' ? plane : '',
      source: typeof capture.source === 'string' ? capture.source : '',
    },
    groups,
  };
  const bytes = encodeTdms(file);

  const stationRunDir = join(root, lbaRun);
  const tdmsPath = join(stationRunDir, RUN_FILE);
  // An unguessable name, so a file of a run folder is never taken for it if the root is redirected (defence in depth).
  const stagingBase = stagingName ?? `.${RUN_FILE}.${randomBytes(8).toString('hex')}.staging`;
  const staging = join(stationRunDir, stagingBase);
  // The files written are checked by the rule of the root too, so a NITraces link that leads to one of them, dangling
  // or not, is refused before it is made (#109).
  const check = () => checkStationRoot(stationRoot, runDir, [tdmsPath, staging]);
  // The station root may have become a link into a run while the inputs were read: check before creating anything,
  // and again once the destination exists.
  await check();
  await mkdir(stationRunDir, { recursive: true });
  await check();
  // The staging file is known by the identity of the file this call created (dev and ino from its handle), not by its
  // path: a root swapped before the write puts it inside a run, and one swapped after makes the path name another file.
  let created = false;
  let identity = null;
  try {
    const handle = await fs.open(staging, 'wx');
    created = true;
    try {
      const stats = await handle.stat({ bigint: true });
      if (stats.ino !== 0n) identity = { dev: stats.dev, ino: stats.ino };
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    // The write is a wait too: check the run's inputs and then the station root again right before the rename, and
    // after each retry's wait. The root is checked last, so nothing that is awaited lies between it and the rename.
    await renameReplacing(staging, tdmsPath, fs.rename, async () => {
      await checkSource();
      await check();
    });
  } catch (error) {
    // EEXIST from the exclusive create means the file is someone else's. Otherwise remove the staging file only if
    // the path still names the very file this call created; else leave it and say where it may be. A root swapped
    // between the identity check and the removal cannot cost a run file: the random staging name means the only file
    // with that name in a run is this call's own (handle-relative removal, closing that window too, is DRS#22).
    if (created && !(await removeIfOurs(staging, identity, fs.rm ?? rm, check))) {
      error.abandonedStaging = staging;
      error.message += `. The staged run.tdms may be left: it was written as ${staging}, which may now resolve into the moved station folder or into an LBA run folder; if it is there, remove it`;
    } else if (created && error.syscall === 'rename' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code)
      && (await lstat(tdmsPath).catch(() => null))?.isFile()) {
      // Windows refuses to replace a file another program holds open after every retry: DIAdem holds the run.tdms of a
      // review it has loaded. The station's copy is in use; it was left as it was.
      error.runFileInUse = tdmsPath;
    }
    throw error;
  }
  return { stationRunDir, tdmsPath, bytes: bytes.length, file };
}

/**
 * Remove `path` if it is a regular file with this dev and ino; true only when it was removed and the station root
 * still checks out afterwards, so a root swapped meanwhile is reported rather than taken for a clean removal.
 */
async function removeIfOurs(path, identity, remove, check) {
  if (identity === null) return false;
  const stats = await lstat(path, { bigint: true }).catch(() => null);
  if (stats === null || !stats.isFile() || stats.ino === 0n || stats.dev !== identity.dev || stats.ino !== identity.ino) return false;
  try {
    await remove(path);
    await check();
  } catch {
    return false;
  }
  return true;
}

/**
 * Add one station marker (ADR-0008, decision 3) to `<stationRoot>/<run folder name>/markers.station.json`, the
 * station's run folder, never the LBA run folder (DRS-REQ-014), which is not read. The marker has kind
 * station-marker, `instantMs` in ms after the run's first frame (LBA's axis), a label of at most 80 characters
 * and `createdAt`; an `id`, when given, is kept. A label with a character outside the Basic Multilingual Plane is
 * refused with code label-unreadable (UNREADABLE_LABEL); a sidecar that already holds one is still read. Earlier entries are kept in their order; a sidecar that is not
 * valid is refused, not replaced. Returns { path, marker, markers }, and `after` when `whileLocked` is given.
 *
 * The read, append and write run under an exclusive lock, `markers.station.json.lock` beside the sidecar, created
 * with `wx` and holding the writer's pid, time and token, so two writers never lose each other's marker. A lock
 * held by another writer is retried for `lockTimeoutMs`, then refused with code `busy`; it is never removed here,
 * even when stale (the README says how to clear one by hand). So is a lock path DRS may not inspect for EPERM or EBADF
 * alone, on the lock or directly beneath it, or whose real path Windows gives in `$Extend\$Deleted` (DELETE_PENDING):
 * another writer's lock being created or removed, on Windows. No lock is made until a check passes cleanly (#109,
 * #116).
 *
 * `whileLocked({ path, marker, markers })`, when given, runs once the sidecar is saved and before the lock is released,
 * so work that must see this marker set and no later one, such as converting the run again and publishing run.tdms
 * (tools/station-marker.mjs), cannot be overtaken by another writer. Its result is returned as `after`; when it
 * throws, the error is rethrown once the lock is released, and the sidecar stays saved.
 *
 * @param {object} options
 * @param {string} options.runDir the LBA run folder (named run-<uuid>) the marker belongs to
 * @param {string} options.stationRoot the station root, as given to convertRun
 * @param {number} options.instantMs the marker's instant on LBA's axis
 * @param {string} [options.label] at most 80 characters (default empty)
 * @param {string} [options.createdAt] ISO 8601 (default now)
 * @param {string} [options.id] an optional id, kept as the marker's Id
 * @param {number} [options.lockTimeoutMs] how long to wait for another writer's lock (default 2000)
 * @param {object} [options.fs] replaces node:fs/promises' open (for the lock and the staging file) and rename in tests
 * @param {Function} [options.whileLocked] runs after the sidecar is saved, under its lock; see above
 */
export async function addStationMarker({ runDir, stationRoot, instantMs, label = '', createdAt = new Date().toISOString(), id, lockTimeoutMs = STATION_MARKERS_LOCK_TIMEOUT_MS, fs = { writeFile, rename }, whileLocked }) {
  if (typeof label === 'string' && /[\uD800-\uDFFF]/.test(label)) refuse('label-unreadable', UNREADABLE_LABEL);
  const marker = { ...(id !== undefined ? { id } : {}), kind: STATION_MARKER_KIND, instantMs, label, createdAt };
  checkStationMarker(marker, 'the new station marker');
  return editStationMarkers({ runDir, stationRoot, lockTimeoutMs, fs, whileLocked }, (markers) => ({
    marker, markers: [...markers, marker],
  }));
}

/** Remove exactly one station-owned id under the same lock, boundary checks and `whileLocked` as addition. */
export async function removeStationMarker({ runDir, stationRoot, id, lockTimeoutMs = STATION_MARKERS_LOCK_TIMEOUT_MS, fs = { open, rename }, whileLocked }) {
  if (typeof id !== 'string' || id === '') refuse('bad-input', 'give a nonempty station marker id');
  return editStationMarkers({ runDir, stationRoot, lockTimeoutMs, fs, whileLocked }, (markers) => {
    const found = markers.filter((marker) => marker.id === id);
    if (found.length !== 1) refuse('station-marker-not-found', 'the id must identify exactly one station marker');
    return { marker: found[0], markers: markers.filter((marker) => marker.id !== id) };
  });
}

async function editStationMarkers({ runDir, stationRoot, lockTimeoutMs, fs, whileLocked }, edit) {
  if (typeof runDir !== 'string' || runDir === '') refuse('bad-run-folder', 'give the LBA run folder the marker belongs to');
  if (whileLocked !== undefined && typeof whileLocked !== 'function') refuse('bad-input', 'whileLocked must be a function');
  if (typeof lockTimeoutMs !== 'number' || !Number.isFinite(lockTimeoutMs) || lockTimeoutMs < 0) {
    refuse('bad-input', `lockTimeoutMs must be a finite number of ms, 0 or more; got ${String(lockTimeoutMs)}`);
  }
  const root = await checkStationRoot(stationRoot, runDir);
  const lbaRun = basename(resolve(runDir));
  if (!RUN_DIRECTORY.test(lbaRun)) refuse('bad-run-folder', `${runDir} is not an LBA run folder (run-<uuid>)`);
  const stationRunDir = join(root, lbaRun);
  const path = join(stationRunDir, STATION_MARKERS_FILE);
  const lockPath = `${path}${LOCK_SUFFIX}`;
  // The station root is checked again before each lock attempt, once the lock is held and before the rename: the
  // wait can take seconds, and a folder swapped for a link into a run meanwhile must not get the lock or the sidecar.
  // The sidecar, its lock and its staging file (`files`) are checked by the rule of the root too, so a NITraces link
  // that leads to one of them, dangling or not, is refused before it is made (#109).
  const recheck = (...files) => checkStationRoot(stationRoot, runDir, [path, lockPath, ...files]);
  // Before the lock is held, a check in which the only calls that failed are EPERM or EBADF on the lock path itself or
  // directly beneath it, or DELETE_PENDING from a realpath there, refuses nothing: another writer's lock may be being
  // created or removed (Windows).
  // acquireLock then waits and checks again, and creates the lock only after a clean check (#109, #116); any other
  // finding is refused as by recheck.
  const lockCheck = async () => (await stationRootCheck(stationRoot, runDir, [path, lockPath], lockPath)).lockUnverified;
  await lockCheck();
  await mkdir(stationRunDir, { recursive: true });
  await lockCheck();
  const lock = await acquireLock(lockPath, lockTimeoutMs, lockCheck, fs.open ?? open);
  try {
    await recheck();
    const { marker, markers } = edit((await readStationMarkers(stationRunDir)) ?? []);
    const bytes = Buffer.from(`${JSON.stringify({ schema: STATION_MARKERS_SCHEMA, markers }, null, 2)}\n`, 'utf8');
    await writeStagedOwned(path, bytes, fs.open ?? open, fs.rename ?? rename, recheck);
    if (!whileLocked) return { path, marker, markers };
    return { path, marker, markers, after: await whileLocked({ path, marker, markers }) };
  } finally {
    await releaseLock(lock);
  }
}

export const STATION_MARKERS_LOCK_TIMEOUT_MS = 2000;
const LOCK_SUFFIX = '.lock';

/**
 * Create `lockPath` exclusively, retrying while another writer holds it; refuse with `busy` after `timeoutMs`.
 * `check` runs before each attempt; when it returns a finding (`unverified`: its error code) that DRS could not inspect
 * the lock path itself, another writer's lock may be held or being released there, so no lock is attempted: it waits
 * and runs `check` again, a full check of its own, and at the deadline refuses `busy` without opening, reading,
 * removing or replacing anything (#109). An open that gives EEXIST, or EPERM (a lock being deleted, on Windows), is
 * retried until the deadline and then refused `busy`; when the open gave EPERM and no lock can be read, the refusal
 * names both causes it may have: another writer releasing the lock, or a folder that denies writes (#116). The lock is
 * created with an exclusive handle and its
 * body written through it; when that write or the close fails, the lock is removed only while it is provably ours
 * (isOurLock), and the error is rethrown; a lock not provably ours, an empty one included, is left. `openFile`
 * replaces node:fs/promises' open in tests.
 */
export async function acquireLock(lockPath, timeoutMs, check, openFile) {
  const token = randomBytes(16).toString('hex');
  const body = `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), token })}\n`;
  const deadline = Date.now() + timeoutMs;
  const wait = (attempt) => new Promise((done) => setTimeout(done, Math.min(20 + attempt * 10, 100)));
  for (let attempt = 0; ; attempt += 1) {
    const uninspected = await check();
    if (uninspected?.unverified) {
      // Nothing is opened, read, removed or replaced while the lock path cannot be inspected.
      if (Date.now() >= deadline) {
        refuse('busy', `DRS could not inspect the lock ${lockPath} (${uninspected.unverified}): another writer may be holding or releasing it; try again`);
      }
      await wait(attempt);
      continue;
    }
    let handle;
    try {
      handle = await openFile(lockPath, 'wx');
    } catch (error) {
      // On Windows a lock being deleted at that moment gives EPERM; that is transient too.
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error;
      if (Date.now() >= deadline) {
        const holder = (await readText(lockPath).catch(() => null))?.trim();
        // EPERM with no lock to read is either a lock still being deleted or a folder that denies writes; DRS cannot
        // tell which, so it refuses busy and names both (#116).
        if (holder === undefined && error.code === 'EPERM') {
          refuse('busy', `DRS could not create the lock ${lockPath} (EPERM) nor read it: another writer may be releasing it, or the folder ${dirname(lockPath)} may deny writes; try again, and if it persists, check that DRS may write there`);
        }
        // Only this refusal saw a lock there (EEXIST, or a body read): `lockHeld` lets a caller say so (#116).
        refuse('busy', `${lockPath} is held by another writer (${holder ?? 'unreadable'}); try again. If no writer is running, the lock is stale: delete ${lockPath} by hand`, { lockHeld: true });
      }
      await wait(attempt);
      continue;
    }
    let identity = null;
    try {
      identity = typeof handle.stat === 'function' ? await handle.stat({ bigint: true }) : null;
      await handle.writeFile(body);
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => {});
      if (await isOurLock(lockPath, identity, body)) await rm(lockPath, { force: true });
      throw error;
    }
    return { lockPath, body };
  }
}

/** Whether two bigint stats name the same file; an unknown identity (null, or an ino of 0) never does. */
export const sameFile = (a, b) => a !== null && b !== null && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;

/**
 * Whether `lockPath` is still the lock this writer created: the same file (dev and ino) as its handle, AND a body
 * that is a non-empty prefix of ours (which holds our random token). Dev and ino alone survive an in-place body
 * replacement and inode reuse. When the identity is unknown, nothing is proven ours, so the lock is left in place.
 */
async function isOurLock(lockPath, identity, body) {
  if (identity === null || identity.ino === 0n) return false;
  if (!sameFile(identity, await lstat(lockPath, { bigint: true }).catch(() => null))) return false;
  const text = await readText(lockPath).catch(() => null);
  return typeof text === 'string' && text !== '' && body.startsWith(text);
}

/** Remove a lock only while it still holds what this writer wrote. */
export async function releaseLock({ lockPath, body }) {
  if ((await readText(lockPath).catch(() => null)) === body) await rm(lockPath, { force: true });
}

/**
 * The staged write-and-rename of a station marker: `check(staging)`, given the staging file's path, runs right before
 * the staging file is created and again before each rename attempt. The staging file is created with an exclusive handle and its identity kept; on any failure, a refusal
 * included, it is removed only while the path still names that same file, else it is left and the error names it.
 * A swap between the check and the create is the known limit of ADR-0008 (DRS#22).
 */
async function writeStagedOwned(path, bytes, openFile, renameFile, check) {
  const staging = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  await check(staging);
  // EEXIST from the exclusive create means the file is someone else's: nothing of ours to remove.
  const handle = await openFile(staging, 'wx');
  let identity = null;
  try {
    identity = typeof handle.stat === 'function' ? await handle.stat({ bigint: true }) : null;
    await handle.writeFile(bytes);
    await handle.close();
    // The check runs again right before each rename attempt, a retry after a transient refusal included.
    await renameReplacing(staging, path, renameFile, () => check(staging));
  } catch (error) {
    await handle.close().catch(() => {});
    if (sameFile(identity, await lstat(staging, { bigint: true }).catch(() => null))) {
      await rm(staging, { force: true });
    } else if (error instanceof Error) {
      error.message += `; the staging file ${staging} may be left: it cannot be proven to be this writer's, so delete it by hand once no writer is running`;
      error.stagingLeft = staging;
    }
    throw error;
  }
}

// The station marker step of the DRS Review (P4, ADR-0008 decision 3): diadem/review.vbs runs it after closing the
// review, then opens the run again. It adds or removes one station marker in the station's sidecar and converts the
// run again, so run.tdms shows the change. The LBA run folder is only read (DRS-REQ-014).
//
//   node tools/station-marker.mjs add --instant-ns=<ns> --label-hex=<hex> [--utc-offset=<+hh:mm>] --run-folder <dir> --station-root <dir> --result <file>
//   node tools/station-marker.mjs remove --id-hex=<hex> [--utc-offset=<+hh:mm>] --run-folder <dir> --station-root <dir> --result <file>
//   node tools/station-marker.mjs check-result --run-folder <dir> --station-root <dir> --result <file>
//
// check-result only checks --result, as below, and that a file can be written beside it, then exits 0 without leaving
// one: the review runs it before it closes, to choose where the step's result goes (ADR-0008 decision 3).
//
// --instant-ns is the cursor in whole nanoseconds after the run's first frame. Text arrives as UTF-16 code units of
// four hex digits each, so neither quoting nor a code page applies on the command line. The result file is UTF-16
// text with a byte order mark: the status (ok, refused, in-use, not-converted or failed), the marker id and a
// message, one per line. Only ok exits 0. refused saved nothing; in-use and not-converted saved the change in the
// sidecar, but run.tdms was not replaced. A label that DIAdem 2026 cannot read, such as one with an emoji, is refused by
// addStationMarker with its reason.
//
// --utc-offset is the operator's UTC offset that the run's conversion used (run.tdms's utc_offset_source is operator,
// ADR-0005): the review passes it so the run is converted again as before, and a run whose offset came from its DETT
// pair, or that has none, gets none. It is checked (-12:00 to +14:00; a negative one is written --utc-offset=-05:00)
// before any edit. A conversion that is still refused leaves the edit in the sidecar, which every conversion merges
// (ADR-0008 decision 3), and run.tdms as it was: the step reports not-converted and says so.
//
// The sidecar's lock is held through the conversion and the publishing of run.tdms, so a step that started later
// waits (up to TOOL_LOCK_TIMEOUT_MS) and its marker set is the one published. --result is checked before any edit or
// lock, again once the step has run, and once more after it is staged beside its name, immediately before it is
// renamed there: outside the run folder, outside any other LBA run (a captures\run-* folder, or a folder at or above it
// that LBA owns, as checkStationRoot finds one: a NITraces folder or the target of a NITraces link, a folder holding a
// capture marker or a run-<uuid> folder holding NITraces) and outside the station root, which holds each run's station
// markers, both as given and once links on its path are resolved; and not itself a link or anything but a file. The
// staged file, and check-result's probe, are checked as files of their own too, each check as one decision (oneCheck),
// which observes each folder once. It is written as a new file renamed over that name, so a link put there meanwhile is
// replaced, never followed, and only while the staged file is still the one written: another file put under its name,
// in a folder swapped meanwhile, is neither published nor removed. These are checks of path names, not
// locks: a folder swapped between the last check and the rename is not seen (#109). A refused --result writes nothing
// and exits with its reason's code in RESULT_EXIT, the reason also on stderr: DIAdem runs the step without a console,
// so the review names the reason from the code. A path the check cannot inspect (EIO, ESTALE, DELETE-PENDING and the
// like) is refused too, with the reason of the check it leaves unverified, never failing with exit 1 (#109).

import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { validInstant } from '../src/agent-contract.mjs';
import {
  addStationMarker, ConvertRefusal, convertRun, describeLbaRun, insideCapturesRun, isFsError, isWithin, oneCheck, removeStationMarker, sameFile,
} from '../src/convert.mjs';
import { parseUtcOffset } from '../src/text-exports.mjs';

const OPTIONS = {
  'instant-ns': { type: 'string' },
  'label-hex': { type: 'string' },
  'id-hex': { type: 'string' },
  'utc-offset': { type: 'string' },
  'run-folder': { type: 'string' },
  'station-root': { type: 'string' },
  result: { type: 'string' },
};
const REOPEN = 'Close DIAdem without saving and open the run again with tools\\open-review.ps1';
// A second step on the same run waits this long for the first, which keeps the lock while it converts the run.
export const TOOL_LOCK_TIMEOUT_MS = 30000;
// The exit code of each refused --result, which diadem/review.vbs names (DrsResultReason); changed is a result that the
// step, having run, did not write because --result changed meanwhile, so the step's change may be saved. They are 64
// to 71, outside the codes Node.js itself exits with (1 to 14, and 128 plus a signal), so a Node.js failure after an
// edit, such as 5 for a fatal V8 error, is never taken for a refusal that saved nothing (#78).
export const RESULT_EXIT = Object.freeze({
  missing: 64, 'run-folder': 65, 'lba-run': 66, 'station-root': 67, 'no-folder': 68, 'not-file': 69, 'not-writable': 70, changed: 71,
});

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const clause = (text) => oneLine(text).replace(/[\s.]+$/, '');

class Refusal extends Error {}

function decodeHex(value, name) {
  if (typeof value !== 'string' || !/^(?:[0-9A-Fa-f]{4})*$/.test(value)) {
    throw new Refusal(`--${name} must be UTF-16 code units of four hex digits each`);
  }
  return String.fromCharCode(...(value.match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)));
}

function request(args) {
  const { values, positionals } = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  const [action, ...rest] = positionals;
  if (!['add', 'remove'].includes(action) || rest.length) throw new Refusal('give the action add or remove');
  for (const name of ['run-folder', 'station-root', 'result']) {
    if (!values[name]) throw new Refusal(`give --${name}`);
  }
  let utcOffset;
  if (values['utc-offset'] !== undefined) {
    try {
      utcOffset = parseUtcOffset(values['utc-offset']);
    } catch (error) {
      throw new Refusal(error.message);
    }
  }
  const base = { action, runDir: values['run-folder'], stationRoot: values['station-root'], utcOffset };
  if (action === 'remove') {
    const id = decodeHex(values['id-hex'], 'id-hex');
    if (id === '') throw new Refusal('give the id of the station marker to remove');
    return { ...base, id };
  }
  const ns = values['instant-ns'];
  if (typeof ns !== 'string' || !/^-?\d{1,15}$/.test(ns)) throw new Refusal('give --instant-ns as whole nanoseconds');
  const instantMs = Number(ns) / 1e6;
  if (!validInstant(instantMs / 1000)) throw new Refusal('a station marker must be within a day of the run\'s first frame');
  return { ...base, instantMs, label: decodeHex(values['label-hex'] ?? '', 'label-hex') };
}

/**
 * The review's line for a ConvertRefusal. A `busy` that saw the lock held (lockHeld) says another station step holds
 * it; any other `busy`, a lock DRS could not inspect or an EPERM create with no lock to read, keeps convert's message,
 * which names the lock, the folder and what to check, and claims no holder (#116).
 */
function refusalMessage(error) {
  if (error.code === 'station-marker-not-found') return 'That station marker is no longer in the station\'s markers; nothing was removed.';
  if (error.code === 'busy' && error.lockHeld === true) return 'Another station step holds the station markers lock. Retry in a moment; nothing was saved.';
  return `The station marker was refused: ${clause(error.message)}. Nothing was saved.`;
}

/**
 * One add or remove, the run converted again and run.tdms published under the sidecar's lock; resolves to
 * [status, id, message]. `convertFs` replaces convertRun's open and rename and `markerFs` the sidecar's, in tests.
 */
export async function stationMarkerStep(args, { convertFs, markerFs, lockTimeoutMs = TOOL_LOCK_TIMEOUT_MS } = {}) {
  let marker;
  let saved = false;
  try {
    const wanted = request(args);
    const { runDir, stationRoot, utcOffset } = wanted;
    const common = {
      runDir, stationRoot, lockTimeoutMs, ...(markerFs ? { fs: markerFs } : {}),
      whileLocked: async (edited) => {
        ({ marker } = edited);
        saved = true;
        await convertRun({ runDir, stationRoot, utcOffset, ...(convertFs ? { fs: convertFs } : {}) });
      },
    };
    if (wanted.action === 'add') {
      await addStationMarker({ ...common, instantMs: wanted.instantMs, label: wanted.label, id: `s-${randomUUID()}` });
    } else {
      await removeStationMarker({ ...common, id: wanted.id });
    }
    return ['ok', marker.id, ''];
  } catch (error) {
    if (!saved) {
      if (error instanceof Refusal) return ['refused', '', `The station marker was refused: ${clause(error.message)}. Nothing was saved.`];
      if (error instanceof ConvertRefusal) return ['refused', '', refusalMessage(error)];
      if (error?.code?.startsWith?.('ERR_PARSE_ARGS')) return ['refused', '', `The station marker step was given ${clause(error.message)}. Nothing was saved.`];
      return ['failed', '', `The station marker step failed: ${clause(error?.message)}. Nothing was saved.`];
    }
    if (error?.runFileInUse) {
      return ['in-use', marker.id, `The station marker change was saved, but DIAdem still holds this run's run.tdms, so the review does not show it yet. ${REOPEN}.`];
    }
    return ['not-converted', marker.id, `The station marker change was saved in the station's markers, but run.tdms was not updated: ` +
      `${clause(error?.message)}. The change is kept for the run's next conversion. ${REOPEN}.`];
  }
}

const refuse = (reason, refusal) => ({ reason, refusal });

/**
 * Where the result is written, checked before any edit: { path, folder } with the folder's links resolved, or
 * { reason, refusal } when --result is missing, in the run folder (as given, once links are resolved, or through any
 * canonical prefix of its folder), in any other LBA run or in the station root (each as given or once links are
 * resolved), in a folder that does not exist, or names a link or anything but a regular file, or is itself the target
 * of a `NITraces` link (lbaZoneOfFile of the result path, so a regular or new file named `NITraces` is no `NITraces`
 * folder). Each name in `siblings`, a file written beside the result (the writability probe, the result's staging
 * file), is checked as a file of its own by that rule too, so a `NITraces` link that leads to it is refused (#109).
 * A path one of these checks depends on that DRS cannot inspect (an error the file system gives other than ENOENT, such
 * as EIO, ESTALE, EPERM or DELETE-PENDING, isFsError) is refused with that check's reason, as not verified: a prefix of
 * the result's folder, or a file's or folder's LBA zone, lba-run; the run folder run-folder; the station root
 * station-root; the result itself not-file. The checks keep their order, so a refusal an earlier one gives for certain
 * wins; any other error, a programming error, is thrown (#109).
 * The reason is a key of RESULT_EXIT.
 */
export async function resultTarget(args, siblings = []) {
  const { values } = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: false });
  if (typeof values.result !== 'string' || values.result === '') return refuse('missing', 'Give --result');
  const given = resolve(values.result);
  const runFolder = typeof values['run-folder'] === 'string' && values['run-folder'] !== '' ? resolve(values['run-folder']) : null;
  const inRun = refuse('run-folder', 'Give --result outside the LBA run folder');
  if (runFolder !== null && isWithin(given, runFolder)) return inRun;
  // One check (oneCheck) for the folder, the result, the files beside it, the run folder and the station root, so the
  // folders they share are observed once, and each call, a recheck too, observes afresh (#109).
  return oneCheck(async (check) => {
    let folder;
    try {
      folder = await check.realpath(dirname(given));
    } catch (error) {
      if (!isFsError(error)) throw error;
      return refuse('no-folder', 'Give --result in a folder that exists');
    }
    const path = join(folder, basename(given));
    // The candidates DRS could resolve are checked as below; a prefix it could not is an LBA run it cannot rule out.
    const resolved = await check.candidatesOf(dirname(given));
    const candidates = new Set([given, path, ...resolved.candidates]);
    // Every canonical prefix against the run folder as given and as resolved, so a link into the run folder and a second
    // one that leads back out of it is refused too.
    const runReal = runFolder === null ? null : await settle(() => check.realpathOfExisting(runFolder));
    const runPaths = runFolder === null ? [] : [runFolder, ...(runReal.error ? [] : [runReal.value])];
    for (const candidate of candidates) {
      if (runPaths.some((run) => isWithin(candidate, run))) return inRun;
    }
    if (runReal?.error) {
      return refuse('run-folder', `Give --result where DRS can resolve the run folder: it could not be verified outside the LBA run folder (${unverifiable(runReal.error, runFolder)})`);
    }
    // Any other run is LBA's too: found as checkStationRoot finds one, failing closed on a folder it cannot read.
    for (const candidate of candidates) {
      if (insideCapturesRun(candidate)) return refuse('lba-run', `Give --result outside any LBA run folder (${candidate} is in a captures\\run-* folder)`);
    }
    // The rule of checkStationRoot (lbaZone): every canonical prefix, and every inbox link found on any of them.
    const run = await settle(() => check.lbaZone(dirname(given)));
    if (run.error) return unverifiedRun(unverifiable(run.error, dirname(given)));
    if ((run.value ?? resolved.unverified) !== null) return lbaRunRefusal(run.value ?? resolved.unverified);
    const stationRoot = typeof values['station-root'] === 'string' && values['station-root'] !== '' ? resolve(values['station-root']) : null;
    if (stationRoot !== null) {
      const real = await settle(() => check.realpathOfExisting(stationRoot));
      const roots = [stationRoot, ...(real.error ? [] : [real.value])];
      if ([given, path].some((candidate) => roots.some((root) => isWithin(candidate, root)))) {
        return refuse('station-root', 'Give --result outside the station root, which holds the station markers of each run');
      }
      if (real.error) {
        return refuse('station-root', `Give --result where DRS can resolve the station root: it could not be verified outside the station root (${unverifiable(real.error, stationRoot)})`);
      }
    }
    const leaf = await settle(() => check.lstat(path));
    if (leaf.error && leaf.error.code !== 'ENOENT') {
      return refuse('not-file', `Give --result as a new or regular file: DRS could not tell what is there (${unverifiable(leaf.error, path)})`);
    }
    if (!leaf.error && !leaf.value.isFile()) return refuse('not-file', 'Give --result as a new or regular file, not a link or a folder');
    // The result file itself too, so a NITraces link that leads to it, dangling or not, is refused, while its own name is
    // no NITraces folder (#109); and each file written beside it.
    for (const file of [given, ...siblings.map((name) => join(dirname(given), name))]) {
      const zone = await settle(() => check.lbaZoneOfFile(file));
      if (zone.error) return unverifiedRun(unverifiable(zone.error, file));
      if (zone.value !== null) return lbaRunRefusal(zone.value);
    }
    return { path, folder };
  });
}

/**
 * `{ value }` of `call()`, or `{ error }` when it fails with an error the file system gave (isFsError: EIO, ESTALE,
 * EPERM, DELETE-PENDING and the like, a link cycle too), which leaves the check it serves unverified; any other error, a
 * programming error, is thrown (#109).
 */
async function settle(call) {
  try {
    return { value: await call() };
  } catch (error) {
    if (!isFsError(error)) throw error;
    return { error };
  }
}

/** What DRS could not verify, for a refusal: the path and the error's code. */
const unverifiable = (error, path) => `DRS cannot inspect ${typeof error.path === 'string' ? error.path : path}: ${error.code}`;

const unverifiedRun = (why) => refuse('lba-run', `Give --result in a folder DRS can inspect: it could not be verified outside any LBA run folder (${why})`);

/** The refusal for what lbaZone or lbaZoneOfFile found: an LBA run, or a path that DRS could not verify is outside one. */
function lbaRunRefusal(zone) {
  const why = zone.marker !== null ? `${zone.dir} holds ${zone.marker}` : describeLbaRun(zone);
  return zone.unverified ? unverifiedRun(why) : refuse('lba-run', `Give --result outside any LBA run folder (${why})`);
}

/** The name of a new file beside the --result in `args`, such as the writability probe or the result's staging file. */
function besideName(args) {
  const { values } = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: false });
  return `.${basename(resolve(String(values.result ?? '')))}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

// check-result: a new file can be written at `probe`, beside the result; it is removed again.
async function writable(probe) {
  try {
    await writeFile(probe, '', { flag: 'wx' });
  } catch {
    return false;
  }
  await rm(probe, { force: true });
  return true;
}

/**
 * A new file `temp` beside the result, renamed over its name: a link at that name is replaced, never followed.
 * `recheck` checks the result again once that file is written, immediately before the rename, and the file at `temp`
 * must still be the one written here (sameFile), not another put under that name in a folder swapped meanwhile. When
 * either fails, or the result moved, nothing is published, and the file is removed only while it is provably the one
 * written here, so another file is left as it is. Resolves to whether the result was published (#109).
 */
async function writeResult({ path }, temp, text, recheck) {
  let identity = null;
  let published = false;
  try {
    const handle = await open(temp, 'wx');
    try {
      identity = await handle.stat({ bigint: true }).catch(() => null);
      await handle.writeFile(text, { encoding: 'utf16le' });
    } finally {
      await handle.close();
    }
    const now = await recheck();
    if (now.refusal || now.path !== path) return false;
    if (!sameFile(identity, await lstat(temp, { bigint: true }).catch(() => null))) return false;
    await rename(temp, path);
    published = true;
    return true;
  } finally {
    if (!published && identity !== null && sameFile(identity, await lstat(temp, { bigint: true }).catch(() => null))) {
      await rm(temp, { force: true });
    }
  }
}

async function main(args) {
  // The file written beside the result, named once, is checked with it each time: as the writability probe of
  // check-result, or as the step's staging file (#109).
  const beside = besideName(args);
  const target = await resultTarget(args, [beside]);
  if (target.refusal) {
    process.stderr.write(`${target.refusal}; nothing was saved.\n`);
    return RESULT_EXIT[target.reason];
  }
  if (parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: false }).positionals[0] === 'check-result') {
    if (await writable(join(target.folder, beside))) return 0;
    process.stderr.write('Give --result in a folder where a file can be written; nothing was saved.\n');
    return RESULT_EXIT['not-writable'];
  }
  const [status, id, message] = await stationMarkerStep(args);
  const changed = () => {
    process.stderr.write(`The station marker step ended with ${status}, but --result changed during it, so no result was written.\n`);
    return RESULT_EXIT.changed;
  };
  // The result's folder is checked again: one swapped for a link during the step gets no result, and so is one
  // swapped while the result is staged, immediately before the rename.
  const again = await resultTarget(args, [beside]);
  if (again.refusal || again.path !== target.path) return changed();
  const text = `\uFEFF${status}\r\n${oneLine(id)}\r\n${oneLine(message)}\r\n`;
  if (!(await writeResult(target, join(target.folder, beside), text, () => resultTarget(args, [beside])))) return changed();
  return status === 'ok' ? 0 : 1;
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) process.exitCode = await main(process.argv.slice(2));

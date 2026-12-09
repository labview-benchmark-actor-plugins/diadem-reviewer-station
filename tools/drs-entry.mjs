// The Node.js step of the station's LBA entries (tools/drs-entry.ps1, DRS-REQ-018). It reads one JSON request on
// stdin and writes one JSON result on stdout, {"code":0,...} or {"code":<n>,"message":"<cause>. <fix hint>"}, and
// exits with that code. The codes are those of tools/drs-entry.ps1.
//
//   {"action":"detect"}                                                          the supported DIAdem only (DRS-REQ-019)
//   {"action":"review","runFolder":<dir>,"stationRoot":<dir>}                     the station root, the supported
//                                                                                 DIAdem, then the run converted
//                                                                                 under the root (DRS-REQ-014)
//   {"action":"compare","runFolder":<dir>,"compareRunFolder":<dir>,              as review for run A, then run B,
//    "stationRoot":<dir>,"anchorMarker":<text>?,"anchorRunClose":<n>?}            then both anchors (E4, src/
//                                                                                 compare.mjs): {"code":0,"tdms",
//                                                                                 "compareTdms","anchor","anchorA",
//                                                                                 "anchorB"}, the instants as text
//   {"action":"requirements","snapshotPath":<file>,"stationRoot":<dir>}           the station root, supported
//                                                                                 DIAdem, then the snapshot
//                                                                                 converted under the root
//   {"action":"check-traces","runFolder":<dir>,"expectUtcOffset":"+hh:mm"?}       the run's traces checked as
//                                                                                 conversion reads them
//                                                                                 (DRS-REQ-024): {"code":0,"check":
//                                                                                 {...}}; nothing is written and
//                                                                                 DIAdem is not detected
//   {"action":"draft-findings","runFolder":<dir>,"stationRoot":<dir>,             reads the already-converted
//    "expectUtcOffset":"+hh:mm"?}                                                 run and prints
//                                                                                 drs-findings-draft@1 objects
//                                                                                 (DRS-REQ-027); no writes,
//                                                                                 GitHub or DIAdem
//
// Nothing is written before the station root and the DIAdem release are accepted. The DIAdem check reads the 64-bit
// registration only; it never starts DIAdem or inspects its license. DRS_DIADEM_STUB (tests only) names a folder
// whose registration.json replaces that registration.

const CODE = Object.freeze({ station: 1, arguments: 2, stationRoot: 3, conversion: 4, unsupported: 5, unregistered: 6, session: 7 });
const MINIMUM_NODE = 24;

const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const clause = (text) => oneLine(text).replace(/[\s.]+$/, '');
const failure = (code, message) => ({ code, message: oneLine(message) });

function registrationCause(error) {
  const stderr = oneLine(error?.stderr);
  if (stderr.startsWith('Cannot read DIAdem registration metadata')) return stderr;
  const message = oneLine(error?.message);
  if (/^(Invalid|Cannot read) DIAdem registration metadata/.test(message)) return message;
  return 'Cannot read the DIAdem registration. Repair the 64-bit DIAdem installation and retry.';
}

async function readRequest() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}

async function checkDIAdem() {
  const [{ readFile, stat }, { detectDIAdem, registrationScript, validateDIAdemSupport }] = await Promise.all([
    import('node:fs/promises'), import('../src/diadem-support.mjs'),
  ]);
  const { default: support } = await import('../diadem-support.json', { with: { type: 'json' } });
  try {
    validateDIAdemSupport(support);
  } catch (error) {
    return failure(CODE.station, error.message);
  }
  // A missing probe is a broken station, not a broken DIAdem; detection would report it as unregistered (code 6).
  if (!(await stat(registrationScript).catch(() => null))?.isFile()) {
    return failure(CODE.station, 'The station is incomplete: tools/diadem-registration.ps1 is missing. Reinstall the pinned station release.');
  }
  const stub = process.env.DRS_DIADEM_STUB;
  const options = { support };
  if (stub) {
    const { join } = await import('node:path');
    options.platform = 'win32';
    options.readRegistration = async () => JSON.parse(await readFile(join(stub, 'registration.json'), 'utf8'));
  }
  let detection;
  try {
    detection = await detectDIAdem(options);
  } catch (error) {
    return failure(CODE.unregistered, registrationCause(error));
  }
  return detection.available ? null : failure(CODE.unsupported, detection.cause);
}

// The checks of a review before anything is written or DIAdem is contacted: null when they pass, else the refusal.
// `flag` names the run folder's parameter in the messages (-CompareRunFolder for E4's run B).
async function checkReview({ runFolder, stationRoot }, flag = '-RunFolder') {
  const [{ stat }, { isAbsolute, resolve }, { checkStationRoot }] = await Promise.all([
    import('node:fs/promises'), import('node:path'), import('../src/convert.mjs'),
  ]);
  // diadem/review.vbs opens frames only from a drive-letter capture folder, which convertRun records as the resolved
  // run folder; refuse UNC (\\server\share) and device (\\?\, \\.\) paths here, before anything is converted or
  // DIAdem is started. C:/runs/run resolves to C:\runs\run and is accepted.
  if (typeof runFolder === 'string' && (/^[\\/]{2}/.test(runFolder)
    || (process.platform === 'win32' && isAbsolute(runFolder) && !/^[A-Za-z]:\\/.test(resolve(runFolder))))) {
    return failure(CODE.arguments, `The run folder ${runFolder} is not on a local drive. Give ${flag} as a drive-letter path on this laptop; nothing was written and DIAdem was not contacted.`);
  }
  if (typeof runFolder !== 'string' || !isAbsolute(runFolder) || typeof stationRoot !== 'string' || !isAbsolute(stationRoot)) {
    return failure(CODE.arguments, `Give ${flag} and -StationRoot as absolute paths. Nothing was written and DIAdem was not contacted.`);
  }
  if (!(await stat(runFolder).catch(() => null))?.isDirectory()) {
    return failure(CODE.arguments, `The run folder ${runFolder} is not a folder. Select a finished LBA run folder; nothing was written.`);
  }
  try {
    await checkStationRoot(stationRoot, runFolder);
    const root = await stat(stationRoot).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (root !== null && !root.isDirectory()) {
      return failure(CODE.stationRoot, `Station root refused: ${stationRoot} is not a folder. Choose a folder outside every LBA run folder; nothing was written.`);
    }
  } catch (error) {
    return failure(CODE.stationRoot, `Station root refused: ${clause(error.message)}. Choose a station root outside every LBA run folder; nothing was written.`);
  }
  return null;
}

// The run converted under the station root, after checkReview and checkDIAdem passed.
async function convertReview({ runFolder, stationRoot }) {
  const { convertRun } = await import('../src/convert.mjs');
  try {
    const { tdmsPath } = await convertRun({ runDir: runFolder, stationRoot });
    return { code: 0, tdms: tdmsPath };
  } catch (error) {
    if (error.runFileInUse) {
      return failure(CODE.session, `The station's copy of this run is in use, most likely by its DRS Review open in DIAdem: ${error.runFileInUse} could not be replaced. Use that review, or close DIAdem without saving and retry; the copy was left as it was and DIAdem was not contacted.`);
    }
    return failure(CODE.conversion, `The run was not converted: ${clause(error.message)}. Select a finished LBA run folder and check the station root; DIAdem was not contacted.`);
  }
}

async function review(request) {
  const refusal = (await checkReview(request)) ?? (await checkDIAdem());
  return refusal ?? convertReview(request);
}

// E4: both runs checked, then the supported DIAdem, then both converted under one station root, then the anchor found
// in each; a run without it is refused (code 4) before DIAdem is contacted. The instants go to PowerShell as text,
// which it parses with the invariant culture.
async function compare({ runFolder, compareRunFolder, stationRoot, anchorMarker, anchorRunClose }) {
  const [{ lstat, realpath }, { basename, join, resolve }, { anchorSpec, compareRuns, CompareRefusal }] = await Promise.all([
    import('node:fs/promises'), import('node:path'), import('../src/compare.mjs'),
  ]);
  let spec;
  try {
    spec = anchorSpec({ anchorMarker, anchorRunClose });
  } catch (error) {
    if (!(error instanceof CompareRefusal)) throw error;
    return failure(CODE.arguments, `Choose one anchor: ${clause(error.message)}. Nothing was written and DIAdem was not contacted.`);
  }
  if (typeof compareRunFolder !== 'string' || typeof runFolder !== 'string') {
    return failure(CODE.arguments, 'Give -CompareRunFolder as a second, different finished LBA run folder. Nothing was written and DIAdem was not contacted.');
  }
  const checked = (await checkReview({ runFolder, stationRoot }))
    ?? (await checkReview({ runFolder: compareRunFolder, stationRoot }, '-CompareRunFolder'));
  if (checked !== null) return checked;
  const same = (x, y) => (process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y);
  // Both folders exist now; their canonical paths see through junctions and symbolic links.
  const canonical = (path) => realpath(path).catch(() => resolve(path));
  if (same(await canonical(runFolder), await canonical(compareRunFolder))) {
    return failure(CODE.arguments, '-CompareRunFolder is the same folder as -RunFolder, directly or through a junction or link. Give a second, different finished LBA run folder; nothing was written and DIAdem was not contacted.');
  }
  // convertRun writes each run to <stationRoot>\<its folder name>, so two runs of one name would share one station copy.
  if (same(basename(resolve(runFolder)), basename(resolve(compareRunFolder)))) {
    return failure(CODE.arguments, `Both run folders are named ${basename(resolve(runFolder))}, so they would share one station copy. Give -CompareRunFolder as a run with a different folder name; nothing was written and DIAdem was not contacted.`);
  }
  const copyOf = (run) => join(resolve(stationRoot), basename(resolve(run)));
  // A link whose target is missing would be followed once run A's conversion creates that target.
  for (const [name, run] of [['run A', runFolder], ['run B', compareRunFolder]]) {
    const present = await lstat(copyOf(run)).then(() => true, () => false);
    if (present && !(await realpath(copyOf(run)).then(() => true, () => false))) {
      return failure(CODE.arguments, `The station copy of ${name} is a junction or link to a folder that does not exist. Remove that link or choose another station root; nothing was written and DIAdem was not contacted.`);
    }
  }
  const stationCopy = (run) => canonical(copyOf(run));
  if (same(await stationCopy(runFolder), await stationCopy(compareRunFolder))) {
    return failure(CODE.arguments, 'The two runs would share one station copy through a junction or link under the station root. Remove that link or choose another station root; nothing was written and DIAdem was not contacted.');
  }
  const refusal = await checkDIAdem();
  if (refusal !== null) return refusal;
  const a = await convertReview({ runFolder, stationRoot });
  if (a.code !== 0) return a;
  const b = await convertReview({ runFolder: compareRunFolder, stationRoot });
  if (b.code !== 0) return b;
  try {
    const result = await compareRuns({ tdmsA: a.tdms, tdmsB: b.tdms, spec });
    return {
      code: 0, tdms: a.tdms, compareTdms: b.tdms, anchor: result.label,
      anchorA: String(result.anchorA), anchorB: String(result.anchorB),
    };
  } catch (error) {
    if (!(error instanceof CompareRefusal)) throw error;
    return failure(CODE.conversion, `The runs cannot be compared: ${clause(error.message)}. Choose an anchor both runs hold; DIAdem was not contacted.`);
  }
}

async function requirements({ snapshotPath, stationRoot }) {
  const [{ stat }, path, { checkStationRoot }, { convertRequirements }] = await Promise.all([
    import('node:fs/promises'), import('node:path'), import('../src/convert.mjs'), import('../src/requirements.mjs'),
  ]);
  const { isAbsolute, resolve } = path;
  const isLocalAbsolute = (value) => typeof value === 'string'
    && isAbsolute(value)
    && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(value));
  if (!isLocalAbsolute(snapshotPath) || !isLocalAbsolute(stationRoot)) {
    return failure(CODE.arguments, 'Give -Snapshot and -StationRoot as absolute local paths. Nothing was written and DIAdem was not contacted.');
  }
  try {
    await checkStationRoot(stationRoot);
    const root = await stat(stationRoot).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (root !== null && !root.isDirectory()) {
      return failure(CODE.stationRoot, `Station root refused: ${stationRoot} is not a folder. Choose a folder outside every LBA run folder; nothing was written.`);
    }
  } catch (error) {
    return failure(CODE.stationRoot, `Station root refused: ${clause(error.message)}. Choose a station root outside every LBA run folder; nothing was written.`);
  }
  const refusal = await checkDIAdem();
  if (refusal !== null) return refusal;
  try {
    const result = await convertRequirements({ snapshotPath: resolve(snapshotPath), stationRoot: resolve(stationRoot) });
    return { code: 0, tdms: result.tdmsPath };
  } catch (error) {
    return failure(CODE.conversion, `The snapshot was not converted: ${clause(error.message)}. Select a valid ecosystem-requirements@1 snapshot and check the station root; DIAdem was not contacted.`);
  }
}

// The trace check (DRS-REQ-024) reads the run folder only: no station root, and no DIAdem detection or contact.
async function checkTracesAction({ runFolder, expectUtcOffset }) {
  const [{ stat }, { isAbsolute, resolve }, { ConvertRefusal }, { parseUtcOffset }, { checkTraces }] = await Promise.all([
    import('node:fs/promises'), import('node:path'), import('../src/refusal.mjs'), import('../src/text-exports.mjs'), import('../src/trace-check.mjs'),
  ]);
  if (typeof runFolder === 'string' && (/^[\\/]{2}/.test(runFolder)
    || (process.platform === 'win32' && isAbsolute(runFolder) && !/^[A-Za-z]:\\/.test(resolve(runFolder))))) {
    return failure(CODE.arguments, `The run folder ${runFolder} is not on a local drive. Give -RunFolder as a drive-letter path on this laptop; nothing was checked or written.`);
  }
  if (typeof runFolder !== 'string' || !isAbsolute(runFolder)) {
    return failure(CODE.arguments, 'Give -RunFolder as an absolute path. Nothing was checked or written.');
  }
  let expected;
  if (expectUtcOffset !== undefined && expectUtcOffset !== null) {
    try {
      expected = parseUtcOffset(expectUtcOffset);
    } catch {
      return failure(CODE.arguments, 'Give -ExpectUtcOffset as +hh:mm or -hh:mm, from -12:00 to +14:00. Nothing was checked or written.');
    }
  }
  if (!(await stat(runFolder).catch(() => null))?.isDirectory()) {
    return failure(CODE.arguments, `The run folder ${runFolder} is not a folder. Select a finished LBA run folder; nothing was checked or written.`);
  }
  try {
    return { code: 0, check: await checkTraces({ runDir: runFolder, expectUtcOffset: expected }) };
  } catch (error) {
    if (error instanceof ConvertRefusal || (typeof error?.code === 'string' && typeof error?.syscall === 'string')) {
      const cause = error instanceof ConvertRefusal ? error.message : `the run folder could not be read (${error.code})`;
      return failure(CODE.conversion, `The traces were not checked: ${clause(cause)}. Select a finished LBA run folder; nothing was written and DIAdem was not contacted.`);
    }
    throw error;
  }
}

async function draftFindingsAction(request) {
  let draftFindings;
  try {
    ({ draftFindings } = await import('../src/draft-findings.mjs'));
  } catch {
    return failure(
      CODE.station,
      'The station is incomplete: the findings module could not be loaded. Reinstall the pinned station release and retry.',
    );
  }
  // Only the operator's fields: the verification budget is the station's (ADR-0023 decision 1), not the request's.
  const { runFolder, stationRoot, expectUtcOffset } = request;
  return draftFindings({ runFolder, stationRoot, expectUtcOffset });
}

async function main() {
  const version = process.versions.node;
  if (!(Number(version.split('.')[0]) >= MINIMUM_NODE)) {
    return failure(CODE.station, `Node.js ${version} is too old for the station. Install Node.js ${MINIMUM_NODE} or later and retry.`);
  }
  let request;
  try {
    request = await readRequest();
  } catch {
    return failure(CODE.station, 'The station entry received no request. Run tools/open-review.ps1 rather than this file.');
  }
  try {
    if (request?.action === 'detect') return (await checkDIAdem()) ?? { code: 0 };
    if (request?.action === 'review') return await review(request);
    if (request?.action === 'compare') return await compare(request);
    if (request?.action === 'requirements') return await requirements(request);
    if (request?.action === 'check-traces') return await checkTracesAction(request);
    if (request?.action === 'draft-findings') return await draftFindingsAction(request);
    return failure(CODE.station, 'The station entry received an unknown request. Run a tools/open-*.ps1 entry rather than this file.');
  } catch (error) {
    return failure(CODE.station, `The station failed unexpectedly: ${clause(error?.message)}. Reinstall the pinned station release and retry.`);
  }
}

const result = await main();
const line = JSON.stringify(result);
// The check's line is ASCII only, so it reads the same in any console code page; JSON readers decode the \u escapes.
const ascii = (text) => text.replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
process.stdout.write(`${result.check || result.drafts ? ascii(line) : line}\n`);
process.exitCode = result.code;

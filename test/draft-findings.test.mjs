import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fsp, { chmod, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  appendDrafts, draftFindings, findingFingerprint, TRACE_FINDING_FALLBACK, TRACE_FINDING_TEXT,
} from '../src/draft-findings.mjs';
import { encodeTdms, unixMsToNs } from '../src/tdms-writer.mjs';
import { readTdms } from '../src/tdms-reader.mjs';
import { validateSchema, assertSupportedSchema } from '../src/json-schema.mjs';
import { convertRun, detFileDettSource, inspectTraces, RUN_SCHEMA, runSourceDigest, STATION_MARKERS_SCHEMA } from '../src/convert.mjs';
import { dettTextExport, ioTraceXmlExport, syntheticDettTrace, syntheticVisaCalls, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { checkTraces, TRACE_CHECK_RULES } from '../src/trace-check.mjs';
import { ioTraceExportSource } from '../src/text-exports.mjs';
import {
  treeDigest, readCalls, runEntry, skipWithoutPowerShell, stationWithout, writeStub,
} from './helpers/open-review.mjs';
import { workDir } from './helpers/work-dir.mjs';
import { expectedSourceDigest } from './helpers/source-digest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'tools', 'draft-findings.ps1');
const schema = JSON.parse(await readFile(join(here, '..', 'src', 'drs-findings-draft.schema.json'), 'utf8'));
const vectors = JSON.parse(await readFile(join(here, 'fixtures', 'finding-fingerprint-vectors.json'), 'utf8'));
const START_MS = Date.UTC(2031, 0, 1);
const RUN_ID = ['run', '11111111', '1111', '4111', '8111', '111111111111'].join('-');

let work;
before(() => { work = workDir('draft-findings'); });
after(() => work.remove());

function stepMarker(instantMs, label = 'ie/1692477/2/3 fail') {
  return { instantMs, label };
}

function makeMarkers(specs = [
  { instantMs: 1000, label: 'private label one' },
  { instantMs: 2000, id: 'legacy/id-with-arbitrary-value', label: 'private label two' },
  { instantMs: 3000, id: 'legacy/id-with-arbitrary-value', label: 'private label three' },
]) {
  return specs.map((marker) => ({
    kind: 'station-marker',
    instantMs: marker.instantMs,
    label: marker.label,
    createdAt: '2031-01-01T00:00:00.000Z',
    ...(marker.id === undefined ? {} : { id: marker.id }),
  }));
}

async function fixture(t, {
  timesS = [0, 0.00001, 0.00002, 0.00005, 0.00006, 0.00007, 0.0001, 0.00011, 0.00012],
  markers = makeMarkers(),
  subject = 'IE',
  plane = 'WIN',
  expectedOffset,
  runId = RUN_ID,
  captureMarkers = [stepMarker(2000)],
  iotraceOffsetsUs,
  unsampledChannel = false,
  partiallySampledChannel = false,
  integerSignal = false,
  tdmsRunId = runId,
  lbaRunDir = 'C:\\Users\\PrivateUser\\captures\\untrusted-source',
  markerMismatch = false,
  missingArtifacts = false,
  maliciousMetadata = false,
  labview,
  prefixGroup = false,
  ioTraceXml,
  sourceDigest,
  traceFiles = {},
} = {}) {
  const parent = join(work.dir, `UserNameSentinel-${Math.random().toString(16).slice(2)}`);
  const runDir = join(parent, 'captures', runId);
  const stationRoot = join(parent, 'station');
  const stationRunDir = join(stationRoot, runId);
  await mkdir(join(runDir, 'NITraces'), { recursive: true });
  await mkdir(stationRunDir, { recursive: true });
  const meta = {
    subject,
    plane,
    labview: labview ?? (maliciousMetadata ? 'C:\\Users\\Sensitive\\LabVIEW 2026 64-bit' : 'LabVIEW 2026 64-bit'),
    os: 'Windows',
    commit: '0123456789abcdef0123456789abcdef01234567',
    ...(expectedOffset === undefined ? {} : { utcOffsetMinutes: 60, stopUtcOffsetMinutes: 60 }),
  };
  const capture = {
    schema: 'labview-benchmark-actor/launch-capture@1',
    startMs: START_MS,
    durationMs: 10,
    plane,
    markers: captureMarkers,
    meta,
  };
  await writeFile(join(runDir, 'capture.json'), `${JSON.stringify(capture)}\n`);
  if (iotraceOffsetsUs !== undefined) {
    const calls = syntheticVisaCalls(BigInt(START_MS) * 1000n, { offsetsUs: iotraceOffsetsUs });
    const xml = ioTraceXmlExport(calls, { offsetMinutes: 60 });
    await writeFile(join(runDir, 'NITraces', 'invented-capture.xml'), ioTraceXml === undefined ? xml : ioTraceXml(xml));
  }
  for (const [name, content] of Object.entries(traceFiles)) await writeFile(join(runDir, 'NITraces', name), content);
  const convertedMarkers = markerMismatch
    ? markers.map((marker, index) => index === 1 ? { ...marker, label: 'changed after conversion' } : marker)
    : markers;
  await writeFile(join(stationRunDir, 'markers.station.json'), `${JSON.stringify({ schema: STATION_MARKERS_SCHEMA, markers })}\n`);
  if (!missingArtifacts) {
    const t0Ns = unixMsToNs(START_MS);
    const timesNs = timesS.map((seconds) => t0Ns + BigInt(Math.round(seconds * 1e9)));
    const markerTimesNs = convertedMarkers.map((marker) => t0Ns + BigInt(Math.round(marker.instantMs * 1e6)));
    const groups = [
      ...(prefixGroup ? [{
        name: 'PrivatePrelude',
        channels: [
          { name: 'Time_s', type: 'float64', values: [0] },
          { name: 'Time', type: 'timestamp', values: [t0Ns] },
          { name: 'PrivateSignal', type: 'float64', values: [1] },
        ],
      }] : []),
      {
        name: 'Resources',
        channels: [
          { name: 'Time_s', type: 'float64', values: timesNs.map((time) => Number(time - t0Ns) / 1e9) },
          { name: 'Time', type: 'timestamp', values: timesNs },
          {
            name: 'Signal',
            type: 'float64',
            values: partiallySampledChannel
              ? [10, 11, 12, Number.NaN, Number.NaN, 15, 16, 17]
              : timesNs.map((_, index) => index),
          },
          ...(unsampledChannel ? [{ name: 'Never sampled', type: 'float64', values: timesNs.map(() => Number.NaN) }] : []),
          ...(integerSignal ? [{
            name: 'Integer signal',
            type: 'int64',
            values: timesNs.map((_, index) => BigInt(index)),
          }] : []),
        ],
      },
      {
        name: 'Markers',
        channels: [
          { name: 'Time_s', type: 'float64', values: markerTimesNs.map((time) => Number(time - t0Ns) / 1e9) },
          { name: 'Time', type: 'timestamp', values: markerTimesNs },
          { name: 'Id', type: 'string', values: convertedMarkers.map((marker) => marker.id ?? '') },
          { name: 'Kind', type: 'string', values: convertedMarkers.map((marker) => marker.kind) },
          { name: 'Label', type: 'string', values: convertedMarkers.map((marker) => marker.label) },
        ],
      },
      { name: 'Uniform', channels: [{ name: 'Signal', type: 'float64', values: [1, 2, 3] }] },
    ];
    const rootProperties = {
      drs_schema: RUN_SCHEMA,
      lba_run: tdmsRunId,
      lba_run_dir: lbaRunDir,
      ...(sourceDigest === null ? {} : { source_digest: sourceDigest ?? await expectedSourceDigest(runDir) }),
      t0_unix_ms: START_MS,
    };
    await writeFile(join(stationRunDir, 'run.tdms'), encodeTdms({ properties: rootProperties, groups }));
  }
  const stub = join(parent, 'diadem-stub');
  await writeStub(stub, { registration: undefined });
  return { parent, runDir, stationRoot, stationRunDir, stub, capture, markers, expectedOffset };
}

function getObjects(value) {
  if (value === null || typeof value !== 'object') return [String(value)];
  return Object.values(value).flatMap(getObjects);
}

function checkDrafts(drafts) {
  assertSupportedSchema(schema);
  for (const draft of drafts) {
    assert.equal(validateSchema(draft, schema), null, JSON.stringify(draft));
    const serialized = JSON.stringify(draft);
    assert.doesNotMatch(serialized, /UserNameSentinel|PrivateUser|Sensitive|run\.tdms|markers\.station\.json|[A-Za-z]:\\\\|\\\\\\\\/);
  }
}

async function invoke(f, extra = []) {
  return runEntry([
    '-RunFolder', f.runDir,
    '-StationRoot', f.stationRoot,
    ...extra,
  ], { stub: f.stub, script });
}

function parsedSuccess(result) {
  assert.equal(result.status, 0, `status=${result.status} stderr=${result.stderr}`);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^[\x20-\x7e]+\r?\n?$/);
  assert.equal((result.stdout.match(/\r?\n/g) ?? []).length, 1);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(output), ['code', 'drafts']);
  assert.equal(output.code, 0);
  checkDrafts(output.drafts);
  return output.drafts;
}

function refused(result, code) {
  assert.equal(result.status, code, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^[^\r\n]+\r?\n?$/);
  assert.match(result.stderr.trim(), /\S\. \S.*\.$/);
  assert.doesNotMatch(result.stderr, /UserNameSentinel|PrivateUser|Sensitive|[A-Za-z]:\\\\|\\\\\\\\/);
}

const REFUSAL = 'The converted run artifacts are missing or inconsistent. Convert the run under this station root, then retry; nothing was written.';

/**
 * A synthetic run with resources and an NI I/O Trace XML, dated by LBA's capture-time UTC offset, converted by
 * convertRun under `<parent>/station`.
 */
async function convertedRun(name, { parent = join(work.dir, `${name}-${randomUUID().slice(0, 8)}`), ...options } = {}) {
  const run = await writeSyntheticRun(parent, {
    dett: false,
    gpu: false,
    markers: [],
    resources: { atMs: [0, 1, 2, 5, 6, 7], disks: [], counters: [] },
    iotrace: { format: 'xml', offsetMinutes: 60 },
    ...options,
  });
  const capturePath = join(run.runDir, 'capture.json');
  const capture = JSON.parse(await readFile(capturePath, 'utf8'));
  Object.assign(capture.meta, { utcOffsetMinutes: 60, stopUtcOffsetMinutes: 60 });
  await writeFile(capturePath, `${JSON.stringify(capture, null, 2)}\n`);
  const stationRoot = join(parent, 'station');
  const { tdmsPath } = await convertRun({ runDir: run.runDir, stationRoot });
  return { parent, run, stationRoot, tdmsPath, nitraces: join(run.runDir, 'NITraces') };
}

const guardHook = pathToFileURL(join(here, 'helpers', 'side-effect-guard.mjs')).href;
const negativeControl = join(here, 'helpers', 'side-effect-negative-control.mjs');
const drsEntry = join(here, '..', 'tools', 'drs-entry.mjs');

/**
 * Runs Node.js with `args` and `input` on stdin; resolves { status, stdout, stderr, timedOut }. With `timeoutMs`, a
 * child still running then is killed, so a step that never returns fails the test instead of hanging the suite.
 */
function runNode(args, { env = {}, input = '', timeoutMs } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = timeoutMs === undefined ? null : setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => {
      if (timer !== null) clearTimeout(timer);
      done({ status, stdout, stderr, timedOut });
    });
    child.stdin.end(input);
  });
}

/** A loopback HTTP server that counts the requests it receives. */
async function loopbackServer() {
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    response.end('reached');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    requests: () => requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

const guardLogPath = () => join(work.dir, `side-effect-${randomUUID()}.json`);

test('DRS-REQ-027 fingerprint vectors are exact and preserve the distinct sub-millisecond pair', () => {
  for (const vector of vectors.vectors) {
    assert.equal(vector.input, `drs-finding/v1|${vector.run_id}|${vector.kind}|${vector.locator}`);
    assert.equal(findingFingerprint(vector.run_id, vector.kind, vector.locator), vector.fingerprint);
  }
  const subMs = vectors.vectors.filter((vector) => vector.locator.endsWith('sample:2') || vector.locator.endsWith('sample:5'));
  assert.equal(subMs.length, 2);
  assert.notEqual(subMs[0].locator, subMs[1].locator);
  assert.notEqual(subMs[0].fingerprint, subMs[1].fingerprint);
});

test('draft batches larger than the function argument limit append safely', () => {
  const additions = Array.from({ length: 200_000 }, (_, index) => index);
  const drafts = [];
  appendDrafts(drafts, additions);
  assert.equal(drafts.length, additions.length);
  assert.equal(drafts[0], 0);
  assert.equal(drafts.at(-1), additions.at(-1));
});

test('DRS-REQ-027 emits sidecar-index markers, per-channel timing gaps and one trace draft per check finding', { skip: skipWithoutPowerShell }, async (t) => {
  const f = await fixture(t);
  const before = await treeDigest(f.parent);
  const drafts = parsedSuccess(await invoke(f));
  assert.equal(await treeDigest(f.parent), before);
  assert.deepEqual(await readCalls(f.stub), []);
  const markerDrafts = drafts.filter((draft) => draft.kind === 'marker');
  const timingDrafts = drafts.filter((draft) => draft.kind === 'timing-gap');
  const traceDrafts = drafts.filter((draft) => draft.kind === 'trace-check');
  assert.deepEqual(markerDrafts.map((draft) => draft.locator), ['station-marker:0', 'station-marker:1', 'station-marker:2']);
  assert.ok(markerDrafts.every((draft) => draft.preselected === false));
  assert.deepEqual(timingDrafts.map((draft) => draft.locator), [
    'group:0|channel:2|sample:2',
    'group:0|channel:2|sample:5',
  ]);
  assert.ok(timingDrafts.every((draft) => draft.preselected === true));
  assert.deepEqual(traceDrafts.map(({ locator, verdict, proposed_target, preselected }) => ({
    locator, verdict, proposed_target, preselected,
  })), [{
    locator: 'no-traces|run',
    verdict: 'warn',
    proposed_target: 'svelderrainruiz/labview-benchmark-actor',
    preselected: true,
  }]);
  assert.equal(markerDrafts[1].evidence[0].step_id, 'ie/1692477/2/3');
  assert.equal(markerDrafts[1].evidence[0].ni_test_id, '1692477');
  assert.equal(markerDrafts[0].evidence[0].step_id, undefined);
  assert.equal(markerDrafts[2].evidence[0].step_id, undefined);
  assert.equal(markerDrafts[0].fingerprint, findingFingerprint(RUN_ID, 'marker', 'station-marker:0'));
  assert.notEqual(timingDrafts[0].fingerprint, timingDrafts[1].fingerprint);
  assert.ok(drafts.every((draft) => draft.proposed_target === 'labview-benchmark-actor-plugins/labview-icon-editor'
    || draft.kind === 'trace-check'));
});

test('DRS-REQ-027 applies the strict greater-than-two-times-median boundary', { skip: skipWithoutPowerShell }, async (t) => {
  const exact = await fixture(t, { timesS: [0, 0.00001, 0.00002, 0.00004, 0.00005, 0.00006] });
  const exactBefore = await treeDigest(exact.parent);
  const exactDrafts = parsedSuccess(await invoke(exact));
  assert.equal(exactDrafts.filter((draft) => draft.kind === 'timing-gap').length, 0);
  assert.equal(await treeDigest(exact.parent), exactBefore);
  assert.deepEqual(await readCalls(exact.stub), []);
  const above = await fixture(t, { timesS: [0, 0.00001, 0.00002, 0.0000401, 0.0000501, 0.0000601] });
  const aboveBefore = await treeDigest(above.parent);
  const aboveDrafts = parsedSuccess(await invoke(above));
  assert.deepEqual(aboveDrafts.filter((draft) => draft.kind === 'timing-gap').map((draft) => draft.locator),
    ['group:0|channel:2|sample:2']);
  assert.equal(await treeDigest(above.parent), aboveBefore);
  assert.deepEqual(await readCalls(above.stub), []);
});

test('DRS-REQ-027 skips timing drafts for wholly unsampled numeric channels', async (t) => {
  const f = await fixture(t, {
    timesS: [0, 1, 2, 5, 6, 7],
    unsampledChannel: true,
  });
  const result = await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot });
  assert.equal(result.code, 0, result.message);
  assert.deepEqual(result.drafts.filter((draft) => draft.kind === 'timing-gap').map((draft) => draft.locator), [
    'group:0|channel:2|sample:2',
  ]);
});

test('DRS-REQ-027 finds gaps between sampled values and keeps the earlier row index', async (t) => {
  const f = await fixture(t, {
    timesS: [0, 1, 2, 3, 4, 5, 6, 7],
    partiallySampledChannel: true,
  });
  const result = await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot });
  assert.equal(result.code, 0, result.message);
  assert.deepEqual(result.drafts.filter((draft) => draft.kind === 'timing-gap').map((draft) => draft.locator), [
    'group:0|channel:2|sample:2',
  ]);
});

test('DRS-REQ-027 finds timing gaps in int64 channels decoded as BigInt', async (t) => {
  const f = await fixture(t, {
    timesS: [0, 1, 2, 5, 6, 7],
    integerSignal: true,
  });
  const result = await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot });
  assert.equal(result.code, 0, result.message);
  assert.deepEqual(result.drafts.filter((draft) => draft.kind === 'timing-gap').map((draft) => draft.locator), [
    'group:0|channel:2|sample:2',
    'group:0|channel:3|sample:2',
  ]);
});

test('DRS-REQ-027 returns a fixed path-free refusal when an imported module is missing', { skip: skipWithoutPowerShell }, async (t) => {
  const f = await fixture(t);
  const script = await stationWithout(join(f.parent, 'incomplete-station'), 'src/tdms-reader.mjs', 'draft-findings.ps1');
  const before = await treeDigest(f.runDir);
  const result = await runEntry([
    '-RunFolder', f.runDir,
    '-StationRoot', f.stationRoot,
  ], { stub: f.stub, script });
  refused(result, 1);
  assert.equal(result.stderr.trim(),
    'The station is incomplete: the findings module could not be loaded. Reinstall the pinned station release and retry.');
  assert.equal(await treeDigest(f.runDir), before);
  assert.deepEqual(await readCalls(f.stub), []);
});

test('DRS-REQ-027 timing locators use serialized group and channel ordinals, not display names', { skip: skipWithoutPowerShell }, async (t) => {
  const f = await fixture(t, { prefixGroup: true });
  const before = await treeDigest(f.parent);
  const drafts = parsedSuccess(await invoke(f));
  assert.equal(await treeDigest(f.parent), before);
  assert.deepEqual(await readCalls(f.stub), []);
  const timingDrafts = drafts.filter((draft) => draft.kind === 'timing-gap');
  assert.deepEqual(timingDrafts.map((draft) => draft.locator), [
    'group:1|channel:2|sample:2',
    'group:1|channel:2|sample:5',
  ]);
  assert.doesNotMatch(JSON.stringify(drafts), /PrivatePrelude|PrivateSignal|Resources|Signal/);
});

test('DRS-REQ-027 converts a trace-check fail into one preselected LBA draft', { skip: skipWithoutPowerShell }, async (t) => {
  const f = await fixture(t, { expectedOffset: 0 });
  const before = await treeDigest(f.parent);
  const drafts = parsedSuccess(await invoke(f, ['-ExpectUtcOffset', '-05:00']));
  assert.equal(await treeDigest(f.parent), before);
  assert.deepEqual(await readCalls(f.stub), []);
  const findings = drafts.filter((draft) => draft.kind === 'trace-check');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].locator, 'utc-offset-expected|run');
  assert.equal(findings[0].verdict, 'fail');
  assert.equal(findings[0].proposed_target, 'svelderrainruiz/labview-benchmark-actor');
  assert.equal(findings[0].preselected, true);
});

const LOCAL_TIME_IOTRACE_BODY = [
  'Trace-check rule `iotrace-export` reported `fail`.',
  'Reason: The NI I/O Trace export holds local times of day and the run has no capture UTC offset, so its calls cannot be dated and conversion refuses the run.',
  'Corrective hint: Use a capture whose capture.json records meta.utcOffsetMinutes and meta.stopUtcOffsetMinutes, or convert the run with --utc-offset.',
].join('\n\n');

test('DRS-REQ-027 the fixed trace-check text covers every rule ID and reason code of the trace check once, in constant sentences', () => {
  const keys = TRACE_FINDING_TEXT.map(([id, reason]) => `${id}|${reason}`);
  assert.equal(new Set(keys).size, keys.length, 'no rule ID and reason code twice');
  const rules = Object.entries(TRACE_CHECK_RULES).flatMap(([id, reasons]) => reasons.map((reason) => `${id}|${reason}`));
  assert.deepEqual([...keys].sort(), rules.sort());
  assert.equal(keys.length, 36);
  const bodyMax = schema.properties.body_markdown.maxLength;
  for (const [id, reason, text, hint] of TRACE_FINDING_TEXT) {
    for (const sentence of [text, hint]) {
      assert.match(sentence, /^[A-Z][^\n`]*\.$/, `${id}|${reason}: one line, no code span`);
      assert.equal(sentence.match(/\.\s/g), null, `${id}|${reason}: one sentence`);
    }
    const body = `Trace-check rule \`${id}\` reported \`fail\`.\n\nReason: ${text}\n\nCorrective hint: ${hint}`;
    assert.ok(body.length <= bodyMax, `${id}|${reason}: ${body.length} characters`);
  }
  assert.match(TRACE_FINDING_FALLBACK, /^[A-Z][^\n`]*trace-check report[^\n`]*\.$/);
});

test('DRS-REQ-027 a trace-check draft gives its rule\'s fixed reason and corrective hint: a local-time NI I/O Trace export without a capture UTC offset', async (t) => {
  const f = await fixture(t, { iotraceOffsetsUs: [2_000_000n] });
  const result = await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot });
  assert.equal(result.code, 0, result.message);
  checkDrafts(result.drafts);
  const trace = result.drafts.filter((draft) => draft.kind === 'trace-check');
  assert.deepEqual(trace.map(({ locator, verdict }) => [locator, verdict]), [['iotrace-export|iotrace', 'fail']]);
  assert.equal(trace[0].body_markdown, LOCAL_TIME_IOTRACE_BODY);
  assert.equal(trace[0].title, 'Trace check fail: iotrace-export');
  assert.equal(trace[0].fingerprint, findingFingerprint(RUN_ID, 'trace-check', 'iotrace-export|iotrace'));
});

test('DRS-REQ-027 a trace-check draft body holds no trace file name and nothing of its finding\'s message, fix or reason', async (t) => {
  const sentinel = `TraceSentinel${randomUUID().replaceAll('-', '')}`;
  const calls = syntheticVisaCalls(BigInt(START_MS) * 1000n, { offsetsUs: [2_000_000n] });
  const f = await fixture(t, {
    traceFiles: {
      [`${sentinel}File.xml`]: ioTraceXmlExport(calls, { offsetMinutes: 60 }),
      [`${sentinel}File.nitrace`]: 'invented capture',
    },
  });
  const seeded = (id, level, reason) => ({ id, level, reason, message: `Seeded ${sentinel}Message.`, fix: `Seeded ${sentinel}Fix.` });
  const hooked = (action) => runNode(['--import', pathToFileURL(join(here, 'helpers', 'trace-check-sentinel-hook.mjs')).href, drsEntry], {
    env: {
      DRS_TEST_TRACE_SENTINELS: JSON.stringify({
        message: ` ${sentinel}Message.`,
        fix: ` ${sentinel}Fix.`,
        findings: [
          seeded('dett-txt', 'fail', `${sentinel}Reason`),
          seeded('dett-no-events', 'warn', 'constructor'),
          seeded('constructor', 'warn', null),
        ],
      }),
    },
    input: JSON.stringify({ action, runFolder: f.runDir, stationRoot: f.stationRoot }),
  });
  // The positive control: the check that the drafts read holds every sentinel.
  const checked = await hooked('check-traces');
  assert.equal(checked.status, 0, checked.stderr);
  const { inputs, findings } = JSON.parse(checked.stdout).check;
  assert.equal(inputs.ioTraceExport && inputs.ioTraceCapture, true, 'the check read the files named with the sentinel');
  assert.deepEqual(findings.map(({ id, reason }) => [id, reason]), [
    ['iotrace-export', 'no-utc-offset'], ['dett-txt', `${sentinel}Reason`], ['dett-no-events', 'constructor'], ['constructor', null],
  ]);
  assert.ok(findings.every(({ message, fix }) => message.includes(`${sentinel}Message`) && fix.includes(`${sentinel}Fix`)));
  const result = await hooked('draft-findings');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(sentinel), 'no sentinel in the output');
  const { drafts } = JSON.parse(result.stdout);
  checkDrafts(drafts);
  const fallback = (id, verdict) => `Trace-check rule \`${id}\` reported \`${verdict}\`.\n\n${TRACE_FINDING_FALLBACK}`;
  assert.deepEqual(drafts.filter((draft) => draft.kind === 'trace-check').map(({ locator, body_markdown }) => [locator, body_markdown]), [
    ['iotrace-export|iotrace', LOCAL_TIME_IOTRACE_BODY],
    ['dett-txt|dett', fallback('dett-txt', 'fail')],
    ['dett-no-events|dett', fallback('dett-no-events', 'warn')],
    ['constructor|run', fallback('constructor', 'warn')],
  ]);
});

test('DRS-REQ-027 drafts a fresh conversion without a station-marker sidecar', async (t) => {
  const parent = join(work.dir, 'fresh-conversion');
  const run = await writeSyntheticRun(parent, {
    dett: false,
    gpu: false,
    markers: [],
    resources: { atMs: [0, 1, 2, 5, 6, 7], disks: [], counters: [] },
    visa: false,
  });
  const stationRoot = join(parent, 'station');
  const converted = await convertRun({ runDir: run.runDir, stationRoot });
  const sidecar = join(converted.stationRunDir, 'markers.station.json');
  await assert.rejects(readFile(sidecar), { code: 'ENOENT' });

  const result = await draftFindings({ runFolder: run.runDir, stationRoot });
  assert.equal(result.code, 0, result.message);
  assert.ok(result.drafts.some((draft) => draft.kind === 'timing-gap'));
  assert.ok(result.drafts.some((draft) => draft.kind === 'trace-check' && draft.locator === 'no-traces|run'));
  await assert.rejects(readFile(sidecar), { code: 'ENOENT' });
});

test('DRS-REQ-027 validates large duplicate marker sets without quadratic matching', async (t) => {
  const markerSpecs = Array.from({ length: 10_000 }, () => ({ instantMs: 2000, label: 'duplicate marker' }));
  const f = await fixture(t, { markers: makeMarkers(markerSpecs) });
  const before = await treeDigest(f.parent);
  const result = await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot });
  assert.equal(result.code, 0, result.message);
  assert.equal(result.drafts.filter((draft) => draft.kind === 'marker').length, markerSpecs.length);
  assert.equal(await treeDigest(f.parent), before);
});

test('DRS-REQ-027 attaches exact step evidence to trace findings and preserves uppercase run IDs', { skip: skipWithoutPowerShell }, async (t) => {
  const uppercaseRunId = ['run', 'AAAAAAAA', 'AAAA', '4AAA', '8AAA', 'AAAAAAAAAAAA'].join('-');
  const matching = await fixture(t, {
    runId: uppercaseRunId, expectedOffset: 0, iotraceOffsetsUs: [2_000_000n],
  });
  const matchingDrafts = parsedSuccess(await invoke(matching, ['-ExpectUtcOffset', '-05:00']));
  const matchingTrace = matchingDrafts.find((draft) => draft.locator === 'iotrace-no-overlap|iotrace');
  assert.ok(matchingTrace, JSON.stringify(matchingDrafts.map(({ locator }) => locator)));
  assert.equal(matchingTrace.run_id, uppercaseRunId);
  assert.equal(matchingTrace.evidence[0].step_id, 'ie/1692477/2/3');
  assert.equal(matchingTrace.evidence[0].ni_test_id, '1692477');
  assert.equal(matchingTrace.fingerprint, findingFingerprint(uppercaseRunId, 'trace-check', matchingTrace.locator));
  assert.notEqual(matchingTrace.fingerprint, findingFingerprint(uppercaseRunId.toLowerCase(), 'trace-check', matchingTrace.locator));

  const unmatched = await fixture(t, {
    expectedOffset: 0,
    // 1 ns after the I/O Trace call: the step marker is not at the finding's instant.
    captureMarkers: [stepMarker(2000.000001)],
    iotraceOffsetsUs: [2_000_000n],
  });
  const unmatchedDrafts = parsedSuccess(await invoke(unmatched, ['-ExpectUtcOffset', '-05:00']));
  const unmatchedTrace = unmatchedDrafts.find((draft) => draft.locator === 'iotrace-no-overlap|iotrace');
  assert.ok(unmatchedTrace, JSON.stringify(unmatchedDrafts.map(({ locator }) => locator)));
  assert.equal(unmatchedTrace.evidence[0].step_id, undefined);
  assert.equal(unmatchedTrace.evidence[0].ni_test_id, undefined);
});

test('DRS-REQ-027 refuses unconverted, stale and marker-inconsistent artifacts without exposing paths', { skip: skipWithoutPowerShell }, async (t) => {
  const cases = [
    await fixture(t, { missingArtifacts: true }),
    await fixture(t, { tdmsRunId: RUN_ID.replace('11111111', '22222222') }),
    await fixture(t, { markerMismatch: true }),
    await fixture(t, { sourceDigest: null }),
  ];
  for (const f of cases) {
    const before = await treeDigest(f.parent);
    refused(await invoke(f), 4);
    assert.equal(await treeDigest(f.parent), before);
    assert.deepEqual(await readCalls(f.stub), []);
  }
});

test('DRS-REQ-027 validates required arguments and UTC offset as one-line refusals', { skip: skipWithoutPowerShell }, async (t) => {
  const f = await fixture(t);
  const before = await treeDigest(f.parent);
  refused(await runEntry(['-RunFolder', f.runDir], { stub: f.stub, script }), 2);
  refused(await runEntry(['-StationRoot', f.stationRoot], { stub: f.stub, script }), 2);
  refused(await invoke(f, ['-ExpectUtcOffset', '+15:00']), 2);
  const positional = await runEntry(['C:\\Users\\PrivateUser\\capture'], { stub: f.stub, script });
  refused(positional, 2);
  assert.equal(await treeDigest(f.parent), before);
  assert.deepEqual(await readCalls(f.stub), []);
});

test('DRS-REQ-027 applies the station-root safety guard without writing', { skip: skipWithoutPowerShell }, async (t) => {
  const f = await fixture(t);
  const before = await treeDigest(f.parent);
  refused(await invoke({ ...f, stationRoot: join(f.runDir, 'station') }), 3);
  assert.equal(await treeDigest(f.parent), before);
  assert.deepEqual(await readCalls(f.stub), []);
});

test('DRS-REQ-027 treats clean Linux traces as pass and preserves privacy for untrusted metadata', { skip: skipWithoutPowerShell }, async (t) => {
  const f = await fixture(t, { plane: 'LINUX', subject: 'unknown', maliciousMetadata: true });
  const before = await treeDigest(f.parent);
  const drafts = parsedSuccess(await invoke(f));
  assert.equal(await treeDigest(f.parent), before);
  assert.deepEqual(await readCalls(f.stub), []);
  assert.equal(drafts.filter((draft) => draft.kind === 'trace-check').length, 0);
  assert.ok(drafts.every((draft) => draft.proposed_target === 'svelderrainruiz/labview-benchmark-actor'));
  assert.ok(drafts.every((draft) => draft.environment.labview === ''));
  assert.ok(drafts.every((draft) => draft.environment.os === 'Linux'));
  assert.ok(getObjects(drafts).every((item) => !/Sensitive|PrivateUser|UserNameSentinel|C:\\Users/.test(item)));
});

test('DRS-REQ-027 refuses a missing or invalid markers sidecar', { skip: skipWithoutPowerShell }, async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.stationRunDir, 'markers.station.json'), '{"schema":"wrong","markers":[]}');
  const before = await treeDigest(f.parent);
  refused(await invoke(f), 4);
  assert.equal(await treeDigest(f.parent), before);
});

test('DRS-REQ-027 refuses drafts when a converter input changed after conversion (source_digest)', async () => {
  const fresh = await convertedRun('fresh-digest');
  assert.equal(readTdms(await readFile(fresh.tdmsPath)).properties.source_digest, await expectedSourceDigest(fresh.run.runDir));
  const unchanged = await draftFindings({ runFolder: fresh.run.runDir, stationRoot: fresh.stationRoot });
  assert.equal(unchanged.code, 0, unchanged.message);
  assert.ok(unchanged.drafts.some((draft) => draft.kind === 'timing-gap'));

  const xmlName = 'invented-capture.xml';
  const edits = {
    'a changed resources sample': async ({ run }) => {
      const path = join(run.runDir, 'resources.jsonl');
      const text = await readFile(path, 'utf8');
      assert.match(text, /"cpuPct":11,/);
      await writeFile(path, text.replace('"cpuPct":11,', '"cpuPct":12,'));
    },
    'a changed capture.json': async ({ run }) => {
      const path = join(run.runDir, 'capture.json');
      const capture = JSON.parse(await readFile(path, 'utf8'));
      capture.meta.labview = 'LabVIEW 2025 64-bit';
      await writeFile(path, `${JSON.stringify(capture, null, 2)}\n`);
    },
    'a trace call moved by 1 ns': async ({ nitraces }) => {
      const path = join(nitraces, xmlName);
      const text = await readFile(path, 'utf8');
      const changed = text.replace(/(<input time="\d\d:\d\d:\d\d\.\d{4})"/, (_, head) => `${head}00001"`);
      assert.notEqual(changed, text);
      await writeFile(path, changed);
    },
    'an added NITraces file': ({ nitraces }) => writeFile(join(nitraces, 'operator-notes.log'), 'added after conversion\n'),
    'a removed trace file': ({ nitraces }) => rm(join(nitraces, xmlName)),
  };
  for (const [name, edit] of Object.entries(edits)) {
    const s = await convertedRun('stale');
    await edit(s);
    const before = await treeDigest(s.parent);
    assert.deepEqual(await draftFindings({ runFolder: s.run.runDir, stationRoot: s.stationRoot }), { code: 4, message: REFUSAL }, name);
    assert.equal(await treeDigest(s.parent), before, name);
  }
});

test('DRS-REQ-027 refuses a run.tdms without source_digest or with a digest of other inputs', async (t) => {
  for (const sourceDigest of [null, '0'.repeat(64)]) {
    const f = await fixture(t, { sourceDigest });
    const before = await treeDigest(f.parent);
    assert.deepEqual(await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot }), { code: 4, message: REFUSAL }, String(sourceDigest));
    assert.equal(await treeDigest(f.parent), before);
  }
});

test('DRS-REQ-027 names the run as its folder is listed when a Windows path gives it in other case', {
  skip: process.platform === 'win32' ? false : 'only Windows names one folder in several cases',
}, async () => {
  const s = await convertedRun('case-alias');
  const alias = join(dirname(s.run.runDir), s.run.runName.toUpperCase());
  assert.notEqual(alias, s.run.runDir);
  const viaAlias = await draftFindings({ runFolder: alias, stationRoot: s.stationRoot });
  assert.equal(viaAlias.code, 0, viaAlias.message);
  assert.ok(viaAlias.drafts.length > 0);
  assert.ok(viaAlias.drafts.every((draft) => draft.run_id === s.run.runName));
  checkDrafts(viaAlias.drafts);
  // The converter given the alias records the listed name too, so the run keeps one run_id and one fingerprint.
  await convertRun({ runDir: alias, stationRoot: s.stationRoot });
  assert.equal(readTdms(await readFile(s.tdmsPath)).properties.lba_run, s.run.runName);
  const direct = await draftFindings({ runFolder: s.run.runDir, stationRoot: s.stationRoot });
  assert.equal(direct.code, 0, direct.message);
  assert.deepEqual(direct.drafts.map((draft) => draft.fingerprint), viaAlias.drafts.map((draft) => draft.fingerprint));
});

test('DRS-REQ-027 keeps runs whose names differ only in case apart on a case-sensitive file system', async (t) => {
  const parent = join(work.dir, `case-sensitive-${randomUUID().slice(0, 8)}`);
  await mkdir(parent, { recursive: true });
  await writeFile(join(parent, 'case-probe'), '');
  if (await stat(join(parent, 'CASE-PROBE')).then(() => true, () => false)) {
    t.skip('this file system ignores case');
    return;
  }
  const id = ['abcdef01', 'abcd', '4bcd', '8bcd', 'abcdef012345'].join('-');
  const lower = await convertedRun('lower', { parent, runId: id });
  const upper = await convertedRun('upper', { parent, runId: id.toUpperCase() });
  const drafted = [];
  for (const s of [lower, upper]) {
    const result = await draftFindings({ runFolder: s.run.runDir, stationRoot: s.stationRoot });
    assert.equal(result.code, 0, result.message);
    assert.ok(result.drafts.every((draft) => draft.run_id === s.run.runName));
    drafted.push(result.drafts[0].fingerprint);
  }
  assert.notEqual(drafted[0], drafted[1]);
});

test('DRS-REQ-027 attaches step IDs only when the trace event is at the step marker to the nanosecond', async (t) => {
  // +2 s is 01:00:02 at the fixture's +01:00; the event, not the marker, moves 1 ns later.
  const displaced = (xml) => {
    const changed = xml.replace('<input time="01:00:02.0000"', '<input time="01:00:02.000000001"');
    assert.notEqual(changed, xml);
    return changed;
  };
  const evidenceOf = async (options) => {
    const f = await fixture(t, { expectedOffset: 0, iotraceOffsetsUs: [2_000_000n], ...options });
    const result = await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot });
    assert.equal(result.code, 0, result.message);
    checkDrafts(result.drafts);
    const draft = result.drafts.find((item) => item.locator === 'iotrace-no-overlap|iotrace');
    assert.ok(draft, JSON.stringify(result.drafts.map(({ locator }) => locator)));
    return draft.evidence[0];
  };
  const exact = await evidenceOf({});
  assert.deepEqual([exact.step_id, exact.ni_test_id, exact.absolute_time], ['ie/1692477/2/3', '1692477', '2031-01-01T00:00:02.000000000Z']);
  const late = await evidenceOf({ ioTraceXml: displaced });
  assert.deepEqual([late.step_id, late.ni_test_id, late.absolute_time], [undefined, undefined, '2031-01-01T00:00:02.000000001Z']);
  const both = await evidenceOf({ ioTraceXml: displaced, captureMarkers: [stepMarker(2000.000001)] });
  assert.deepEqual([both.step_id, both.ni_test_id, both.absolute_time], ['ie/1692477/2/3', '1692477', '2031-01-01T00:00:02.000000001Z']);
});

test('DRS-REQ-027 normalizes or omits LabVIEW metadata outside drs-findings-draft@1 before success', async (t) => {
  const cases = [
    [`2026${' '.repeat(109)}(64-bit)`, '2026 (64-bit)'],
    ['2026 (64-bit)', '2026 (64-bit)'],
    [`LabVIEW 2026 64-bit ${'9'.repeat(200)}.1`, ''],
  ];
  for (const [labview, expected] of cases) {
    const f = await fixture(t, { labview });
    const result = await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot });
    assert.equal(result.code, 0, result.message);
    assert.ok(result.drafts.length > 0);
    checkDrafts(result.drafts);
    assert.ok(result.drafts.every((draft) => draft.environment.labview === expected), `${labview.length} characters`);
  }
});

test('DRS-REQ-027 drafts from the explicit run folder and station root, whatever lba_run_dir names', async (t) => {
  const decoy = await fixture(t, { labview: 'LabVIEW 2025 64-bit' });
  const f = await fixture(t, { lbaRunDir: decoy.runDir });
  const result = await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot });
  assert.equal(result.code, 0, result.message);
  assert.ok(result.drafts.length > 0);
  assert.ok(result.drafts.every((draft) => draft.run_id === RUN_ID && draft.environment.labview === 'LabVIEW 2026 64-bit'));
});

test('DRS-REQ-027 returns the fixed path-free refusal when tools/drs-entry.mjs is missing', { skip: skipWithoutPowerShell }, async (t) => {
  const f = await fixture(t);
  const script = await stationWithout(join(f.parent, 'incomplete-station'), 'tools/drs-entry.mjs', 'draft-findings.ps1');
  const before = await treeDigest(f.runDir);
  // A request larger than the pipe's buffer is still being written when Node.js exits without reading it.
  const unread = join(f.runDir, 'x'.repeat(process.platform === 'win32' ? 20_000 : 120_000));
  for (const runFolder of [f.runDir, unread]) {
    const result = await runEntry(['-RunFolder', runFolder, '-StationRoot', f.stationRoot], { stub: f.stub, script });
    refused(result, 1);
    assert.equal(result.stderr.trim(),
      'The station is incomplete: the findings module could not be loaded. Reinstall the pinned station release and retry.',
      `a ${runFolder.length}-character run folder`);
  }
  assert.equal(await treeDigest(f.runDir), before);
  assert.deepEqual(await readCalls(f.stub), []);
});

test('DRS-REQ-027 side-effect guard: a transient write, a permission change through a read-only handle and loopback requests that a tree digest misses are caught', async () => {
  const dir = join(work.dir, `negative-control-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  const kept = join(dir, 'kept.txt');
  await writeFile(kept, 'kept');
  const writable = async () => ((await stat(kept)).mode & 0o222) !== 0;
  const server = await loopbackServer();
  try {
    const env = { DRS_NEGATIVE_CONTROL_DIR: dir, DRS_NEGATIVE_CONTROL_URL: server.url };
    const before = await treeDigest(dir);
    const unguarded = await runNode([negativeControl], { env });
    assert.equal(unguarded.status, 0, unguarded.stderr);
    assert.equal(await writable(), false, 'the read-only handle made the file read-only');
    assert.equal(await treeDigest(dir), before, 'a final tree digest cannot see the transient file or the permission change');
    assert.equal(server.requests(), 2, 'both loopback requests went out unnoticed');
    await chmod(kept, 0o666);

    const log = guardLogPath();
    const guarded = await runNode(['--import', guardHook, negativeControl], { env: { ...env, DRS_SIDE_EFFECT_LOG: log } });
    assert.equal(guarded.status, 0, guarded.stderr);
    const { pid, violations } = JSON.parse(await readFile(log, 'utf8'));
    assert.notEqual(pid, process.pid);
    assert.deepEqual(violations, ['fs.promises.writeFile', 'FileHandle.chmod', 'http.get', 'fetch']);
    assert.equal(server.requests(), 2, 'the guard denied both requests');
    assert.equal(await writable(), true, 'the guard denied the permission change');
    await assert.rejects(stat(join(dir, 'transient.txt')), { code: 'ENOENT' });
  } finally {
    await server.close();
  }
});

test('DRS-REQ-027 drafting makes no file-system write or network use, directly and through PowerShell', async (t) => {
  const f = await fixture(t, { expectedOffset: 0, iotraceOffsetsUs: [2_000_000n] });
  const stale = await fixture(t, { sourceDigest: null });
  const before = await treeDigest(f.parent);
  const runs = [[f, 0], [stale, 4]];
  for (const [run, code] of runs) {
    const log = guardLogPath();
    const request = JSON.stringify({ action: 'draft-findings', runFolder: run.runDir, stationRoot: run.stationRoot });
    const result = await runNode(['--import', guardHook, drsEntry], { env: { DRS_SIDE_EFFECT_LOG: log }, input: request });
    assert.equal(result.status, code, result.stderr);
    assert.equal(JSON.parse(result.stdout).code, code);
    assert.deepEqual(JSON.parse(await readFile(log, 'utf8')).violations, []);
  }
  if (skipWithoutPowerShell) {
    t.diagnostic(skipWithoutPowerShell);
  } else {
    const log = guardLogPath();
    const result = await runEntry(['-RunFolder', f.runDir, '-StationRoot', f.stationRoot], {
      stub: f.stub, script, env: { NODE_OPTIONS: `--import=${guardHook}`, DRS_SIDE_EFFECT_LOG: log },
    });
    assert.ok(parsedSuccess(result).length > 0);
    const { pid, violations } = JSON.parse(await readFile(log, 'utf8'));
    assert.notEqual(pid, process.pid);
    assert.deepEqual(violations, []);
    assert.deepEqual(await readCalls(f.stub), []);
  }
  assert.equal(await treeDigest(f.parent), before);
});

const fifoSkip = process.platform === 'win32'
  ? 'named pipes in a folder are POSIX FIFOs'
  : spawnSync('mkfifo', ['--help']).error ? 'mkfifo is not available' : false;
const moduleUrl = (name) => JSON.stringify(pathToFileURL(join(here, '..', 'src', name)).href);

test('DRS-REQ-027 a named pipe in place of an input is fingerprinted, converted and drafted without being opened', { skip: fifoSkip }, async () => {
  const s = await convertedRun('fifo');
  const pipe = join(s.run.runDir, 'resources.jsonl');
  await rm(pipe);
  execFileSync('mkfifo', [pipe]);
  // In a child bounded by a timeout: POSIX blocks opening a pipe for reading until a writer comes, which none does.
  const steps = `
    const { convertRun, runSourceDigest } = await import(${moduleUrl('convert.mjs')});
    const { draftFindings } = await import(${moduleUrl('draft-findings.mjs')});
    const { DRS_RUN: runDir, DRS_ROOT: stationRoot } = process.env;
    const digest = await runSourceDigest(runDir);
    const drafted = (await draftFindings({ runFolder: runDir, stationRoot })).code;
    const converted = await convertRun({ runDir, stationRoot }).then(() => 'converted', (error) => error.code);
    process.stdout.write(JSON.stringify({ digest, drafted, converted }));
  `;
  const result = await runNode(['--input-type=module', '-e', steps], {
    env: { DRS_RUN: s.run.runDir, DRS_ROOT: s.stationRoot }, timeoutMs: 60_000,
  });
  assert.equal(result.timedOut, false, 'a step waited on the named pipe');
  assert.equal(result.status, 0, result.stderr);
  const { digest, drafted, converted } = JSON.parse(result.stdout);
  assert.equal(digest, await expectedSourceDigest(s.run.runDir), 'the pipe is fingerprinted as not-a-file');
  assert.equal(drafted, 4);
  assert.equal(converted, 'bad-input');
});

test('DRS-REQ-027 a named pipe swapped in for run.tdms, the markers sidecar or capture.json after its type check is refused, not waited on', { skip: fifoSkip }, async () => {
  // In a bounded child: right after the watched fs/promises call returns, the file it checked becomes a named pipe
  // with no writer, so a reader that opens it by path without O_NONBLOCK never returns.
  const steps = `
    const fsp = (await import('node:fs/promises')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const { rmSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const { resolve } = await import('node:path');
    const { DRS_RUN: runDir, DRS_ROOT: stationRoot, DRS_WATCH: watch, DRS_METHOD: method, DRS_NTH: nth, DRS_SWAP: swap } = process.env;
    const original = fsp[method];
    let calls = 0;
    let swapped = false;
    fsp[method] = async (path, ...rest) => {
      const hit = typeof path === 'string' && resolve(path) === watch && ++calls === Number(nth);
      try {
        return await original(path, ...rest);
      } finally {
        if (hit) {
          rmSync(swap, { force: true });
          execFileSync('mkfifo', [swap]);
          swapped = true;
        }
      }
    };
    syncBuiltinESMExports();
    const { draftFindings } = await import(${moduleUrl('draft-findings.mjs')});
    const { checkTraces } = await import(${moduleUrl('trace-check.mjs')});
    const outcome = process.env.DRS_CALL === 'draft'
      ? (await draftFindings({ runFolder: runDir, stationRoot })).code
      : await checkTraces({ runDir }).then(() => 'checked', (error) => error.code);
    process.stdout.write(JSON.stringify({ swapped, outcome }));
  `;
  // The lstat calls on run.tdms are the presence check, then readStationFile's; the markers sidecar's first is
  // readStationFile's, which comes after run.tdms is read and before the drafter reads capture.json.
  const cases = {
    'run.tdms after its lstat': (f) => ({ call: 'draft', method: 'lstat', nth: 2, watch: f.tdms, swap: f.tdms, expected: 4 }),
    'the markers sidecar after its lstat': (f) => ({ call: 'draft', method: 'lstat', nth: 1, watch: f.sidecar, swap: f.sidecar, expected: 4 }),
    "the drafter's capture.json after the source digest": (f) => ({ call: 'draft', method: 'lstat', nth: 1, watch: f.sidecar, swap: f.capture, expected: 4 }),
    "the trace check's capture.json after its stat": (f) => ({ call: 'check', method: 'stat', nth: 1, watch: f.capture, swap: f.capture, expected: 'bad-input' }),
  };
  for (const [name, plan] of Object.entries(cases)) {
    const s = await convertedRun('fifo-swap');
    const files = { tdms: s.tdmsPath, sidecar: join(dirname(s.tdmsPath), 'markers.station.json'), capture: join(s.run.runDir, 'capture.json') };
    await writeFile(files.sidecar, `${JSON.stringify({ schema: STATION_MARKERS_SCHEMA, markers: makeMarkers() })}\n`);
    await convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot });
    assert.equal((await draftFindings({ runFolder: s.run.runDir, stationRoot: s.stationRoot })).code, 0, `${name}: the unswapped run drafts`);
    const { call, method, nth, watch, swap, expected } = plan(files);
    const result = await runNode(['--input-type=module', '-e', steps], {
      env: {
        DRS_RUN: s.run.runDir, DRS_ROOT: s.stationRoot, DRS_CALL: call, DRS_METHOD: method, DRS_NTH: String(nth),
        DRS_WATCH: resolve(watch), DRS_SWAP: swap,
      },
      timeoutMs: 30_000,
    });
    assert.equal(result.timedOut, false, `${name}: a read waited on the named pipe`);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), { swapped: true, outcome: expected }, name);
  }
});

/** Calls `step` while `trigger` runs once, synchronously, when the trace check first looks for the run's NITraces. */
async function duringTraceCheck(runDir, trigger, step) {
  const nitraces = resolve(runDir, 'NITraces');
  const { existsSync } = fsSync;
  let fired = false;
  fsSync.existsSync = (path) => {
    if (!fired && typeof path === 'string' && resolve(path) === nitraces) {
      fired = true;
      trigger();
    }
    return existsSync(path);
  };
  syncBuiltinESMExports();
  try {
    return { result: await step(), fired };
  } finally {
    fsSync.existsSync = existsSync;
    syncBuiltinESMExports();
  }
}

test('DRS-REQ-027 refuses drafts when run.tdms or the markers sidecar is replaced while drafting', async () => {
  const markers = makeMarkers([{ instantMs: 1000, label: 'kept' }, { instantMs: 3000, label: 'removed meanwhile' }]);
  const cases = {
    'a marker removed and the run converted again': (before, after) => after,
    'the markers sidecar alone': (before, after) => ({ sidecar: after.sidecar }),
    'run.tdms alone': (before, after) => ({ tdms: after.tdms }),
    'both written again with the same bytes': (before) => before,
  };
  for (const [name, replacement] of Object.entries(cases)) {
    const s = await convertedRun('replaced-while-drafting');
    const sidecarPath = join(dirname(s.tdmsPath), 'markers.station.json');
    const artifacts = async (kept) => {
      await writeFile(sidecarPath, `${JSON.stringify({ schema: STATION_MARKERS_SCHEMA, markers: kept })}\n`);
      await convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot });
      return { sidecar: await readFile(sidecarPath), tdms: await readFile(s.tdmsPath) };
    };
    const after = await artifacts(markers.slice(0, 1));
    const before = await artifacts(markers);
    const { sidecar, tdms } = replacement(before, after);
    const { result, fired } = await duringTraceCheck(s.run.runDir, () => {
      if (sidecar) fsSync.writeFileSync(sidecarPath, sidecar);
      if (tdms) fsSync.writeFileSync(s.tdmsPath, tdms);
    }, () => draftFindings({ runFolder: s.run.runDir, stationRoot: s.stationRoot }));
    assert.ok(fired, `${name}: replaced during the trace check`);
    if (replacement(before, after) === before) {
      assert.equal(result.code, 0, `${name}: ${result.message}`);
      assert.equal(result.drafts.filter((draft) => draft.kind === 'marker').length, 2, name);
    } else {
      assert.deepEqual(result, { code: 4, message: REFUSAL }, name);
    }
  }
});

test('DRS-REQ-027 looks capture step markers up in one index per request, not once per draft', async (t) => {
  const captureMarkers = [
    { instantMs: 2000, label: 'not a step' },
    stepMarker(2000, 'af/1/2/3 pass'),
    stepMarker(2000, 'ie/9/9/9 fail'),
    ...Array.from({ length: 397 }, (_, index) => stepMarker(5000 + index)),
  ];
  // Intervals of 1, 1 and 10 µs, repeated: each 10 µs one is a timing gap.
  const timesWithGaps = (gaps) => Array.from({ length: 3 * gaps + 1 }, (_, index) => (
    Math.floor(index / 3) * 12 + [0, 1, 2][index % 3]) / 1e6);
  const drafted = async (gaps) => {
    const f = await fixture(t, { captureMarkers, timesS: timesWithGaps(gaps) });
    let visits = 0;
    const parse = JSON.parse;
    JSON.parse = function (...args) {
      const value = parse.apply(this, args);
      if (value?.schema === 'labview-benchmark-actor/launch-capture@1' && Array.isArray(value.markers)) {
        value.markers = value.markers.map((marker) => new Proxy(marker, {
          get(target, key, receiver) {
            if (key === 'instantMs') visits += 1;
            return Reflect.get(target, key, receiver);
          },
        }));
      }
      return value;
    };
    let result;
    try {
      result = await draftFindings({ runFolder: f.runDir, stationRoot: f.stationRoot });
    } finally {
      JSON.parse = parse;
    }
    assert.equal(result.code, 0, result.message);
    assert.equal(result.drafts.filter((draft) => draft.kind === 'timing-gap').length, gaps);
    return { visits, drafts: result.drafts };
  };
  const few = await drafted(1);
  const many = await drafted(800);
  assert.ok(few.visits > 0, 'the capture markers were read');
  assert.equal(many.visits, few.visits, 'the markers are read as often whatever the number of drafts that look them up');
  assert.ok(many.visits <= 3 * captureMarkers.length, `${many.visits} reads of ${captureMarkers.length} markers`);
  // At one instant, the first recognized step marker wins.
  const atTwo = many.drafts.find((draft) => draft.kind === 'marker' && draft.evidence[0].relative_time_s === 2);
  assert.deepEqual([atTwo.evidence[0].step_id, atTwo.evidence[0].ni_test_id], ['af/1/2/3', '1']);
});

test('DRS-REQ-027 keeps the step IDs of an exact trace end when another stamp of the trace is not whole nanoseconds', async (t) => {
  const f = await fixture(t, { traceFiles: { 'invented-trace.det': '' } });
  const t0Ns = unixMsToNs(START_MS);
  const event = (index, offsetNs, extra = '') => {
    const labviewNs = t0Ns + offsetNs + 2_082_844_800n * 1_000_000_000n;
    return {
      index, eventType: 25, evtSubType: 0, threadID: 1, callChainID: 1,
      timeStamp: `${labviewNs / 1_000_000_000n}.${(labviewNs % 1_000_000_000n).toString().padStart(9, '0')}${extra}`,
      epochUs: ((t0Ns + offsetNs) / 1000n).toString(),
    };
  };
  // +2 s, +3.0000000001 s (not a whole number of ns) and +4 s.
  const events = [event(0, 2_000_000_000n), event(1, 3_000_000_000n, '1'), event(2, 4_000_000_000n)];
  const result = await runNode(['--import', pathToFileURL(join(here, 'helpers', 'dett-events-hook.mjs')).href, drsEntry], {
    env: { DRS_TEST_DETT_EVENTS: JSON.stringify(events) },
    input: JSON.stringify({ action: 'draft-findings', runFolder: f.runDir, stationRoot: f.stationRoot }),
  });
  assert.equal(result.status, 0, result.stderr);
  const { drafts } = JSON.parse(result.stdout);
  checkDrafts(drafts);
  const draft = drafts.find((item) => item.locator === 'dett-no-overlap|dett');
  assert.ok(draft, JSON.stringify(drafts.map(({ locator }) => locator)));
  const [evidence] = draft.evidence;
  assert.deepEqual([evidence.step_id, evidence.ni_test_id, evidence.absolute_time], ['ie/1692477/2/3', '1692477', '2031-01-01T00:00:02.000000000Z']);
});

test('DRS-REQ-027 conversion refuses, keeping the previous run.tdms and no staging file, when an input changes before run.tdms is replaced', async () => {
  const s = await convertedRun('changed-while-converted');
  const previous = await readFile(s.tdmsPath);
  const resources = join(s.run.runDir, 'resources.jsonl');
  const text = await readFile(resources, 'utf8');
  assert.match(text, /"cpuPct":11,/);
  let staged = 0;
  // The output seam: the change lands after the inputs were read, once the staging file is open.
  const changeWhenStaged = {
    rename,
    open: async (...args) => {
      const handle = await open(...args);
      staged += 1;
      await writeFile(resources, text.replace('"cpuPct":11,', '"cpuPct":12,'));
      return handle;
    },
  };
  await assert.rejects(convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot, fs: changeWhenStaged }), (error) => {
    assert.equal(error.code, 'source-changed', String(error));
    return true;
  });
  assert.equal(staged, 1);
  assert.ok((await readFile(s.tdmsPath)).equals(previous), 'the previous run.tdms is kept byte for byte');
  assert.deepEqual(await readdir(dirname(s.tdmsPath)), ['run.tdms']);
  // Converted again with nothing changing meanwhile, the run is published and drafts.
  await convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot });
  assert.ok(!(await readFile(s.tdmsPath)).equals(previous), 'the refused conversion would have replaced run.tdms');
  const drafted = await draftFindings({ runFolder: s.run.runDir, stationRoot: s.stationRoot });
  assert.equal(drafted.code, 0, drafted.message);
});

test('DRS-REQ-027 conversion refuses a .det over --dett-max-mib without reading it for the source digest', async () => {
  const parent = join(work.dir, `over-limit-${randomUUID().slice(0, 8)}`);
  const run = await writeSyntheticRun(parent, {
    dett: false,
    gpu: false,
    markers: [],
    resources: { atMs: [0, 1, 2, 5, 6, 7], disks: [], counters: [] },
    visa: false,
    nitraceFiles: { 'invented-trace.det': Buffer.alloc(4096, 1) },
  });
  const stationRoot = join(parent, 'station');
  const converted = async (dettMaxMib) => {
    let reads = 0;
    const { open: realOpen, readFile: realReadFile } = fsp;
    const counted = (real) => function (path, ...rest) {
      if (/\.det$/i.test(String(path))) reads += 1;
      return real.call(this, path, ...rest);
    };
    fsp.open = counted(realOpen);
    fsp.readFile = counted(realReadFile);
    syncBuiltinESMExports();
    try {
      await convertRun({ runDir: run.runDir, stationRoot, dettLimits: { dettMaxMib } });
      return { reads, error: null };
    } catch (error) {
      return { reads, error };
    } finally {
      fsp.open = realOpen;
      fsp.readFile = realReadFile;
      syncBuiltinESMExports();
    }
  };
  // 4096 bytes over a limit of 1024: refused by its size, never opened.
  const over = await converted(1 / 1024);
  assert.equal(over.error?.code, 'limit-input', String(over.error));
  assert.equal(over.reads, 0, 'the over-limit .det was opened');
  // Within the limit the same file is read, so the count sees reads.
  const within = await converted(1);
  assert.ok(within.reads > 0, 'a .det within the limit is read');
  assert.notEqual(within.error?.code, 'limit-input');
});

test('DRS-REQ-027 conversion checks the station root after the inputs, right before run.tdms is replaced', async () => {
  const s = await convertedRun('root-after-inputs');
  const previous = await readFile(s.tdmsPath);
  const stationRunDir = dirname(s.tdmsPath);
  const capture = resolve(s.run.runDir, 'capture.json');
  let staged = false;
  let fired = false;
  const { stat: realStat } = fsp;
  // Once the staging file is open, the station's run folder gains an LBA run marker while the inputs are hashed again.
  fsp.stat = function (path, ...rest) {
    if (staged && !fired && resolve(String(path)) === capture) {
      fired = true;
      fsSync.writeFileSync(join(stationRunDir, 'capture.json'), '{}\n');
    }
    return realStat.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  const stagedOpen = {
    rename,
    open: async (...args) => {
      const handle = await open(...args);
      staged = true;
      return handle;
    },
  };
  try {
    await assert.rejects(convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot, fs: stagedOpen }), (error) => {
      assert.equal(error.code, 'root-in-run', String(error));
      return true;
    });
  } finally {
    fsp.stat = realStat;
    syncBuiltinESMExports();
  }
  assert.ok(fired, 'the run marker appeared while the inputs were hashed again');
  assert.ok((await readFile(s.tdmsPath)).equals(previous), 'run.tdms is not replaced in a folder that became an LBA run');
  assert.deepEqual((await readdir(stationRunDir)).sort(), ['capture.json', 'run.tdms']);
});

test('DRS-REQ-027 drafts station markers from the sidecar bytes it checks, not from a later read', async () => {
  const s = await convertedRun('sidecar-snapshot');
  const sidecarPath = join(dirname(s.tdmsPath), 'markers.station.json');
  const markers = makeMarkers([{ instantMs: 1000, label: 'A' }, { instantMs: 3000, label: 'B' }]);
  const sidecarText = (kept) => `${JSON.stringify({ schema: STATION_MARKERS_SCHEMA, markers: kept })}\n`;
  await writeFile(sidecarPath, sidecarText(markers));
  await convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot });
  // Once the command has read the sidecar and closed it, it is reordered to [B, A], and restored when the trace check
  // starts: the final check then finds the bytes first read.
  let reordered = false;
  const { open: realOpen } = fsp;
  fsp.open = async function (path, ...rest) {
    const handle = await realOpen.call(this, path, ...rest);
    if (!reordered && resolve(String(path)) === resolve(sidecarPath)) {
      const { close } = handle;
      handle.close = async function (...args) {
        await close.apply(this, args);
        if (!reordered) {
          reordered = true;
          fsSync.writeFileSync(sidecarPath, sidecarText([...markers].reverse()));
        }
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  let outcome;
  try {
    outcome = await duringTraceCheck(s.run.runDir, () => fsSync.writeFileSync(sidecarPath, sidecarText(markers)),
      () => draftFindings({ runFolder: s.run.runDir, stationRoot: s.stationRoot }));
  } finally {
    fsp.open = realOpen;
    syncBuiltinESMExports();
  }
  const { result, fired } = outcome;
  assert.ok(reordered && fired, 'the sidecar was reordered after the command read it, and restored');
  assert.equal(result.code, 0, result.message);
  const located = result.drafts.filter((draft) => draft.kind === 'marker')
    .map((draft) => [draft.locator, draft.evidence[0].relative_time_s]);
  assert.deepEqual(located, [['station-marker:0', 1], ['station-marker:1', 3]]);
});

const MIB = 1024 * 1024;

/**
 * Counts what node:fs/promises reads of each file whose path `match` accepts, until stop(): its opens and the bytes
 * read through their handles, and its whole-file reads (readFile, of the path or of an opened handle) and the bytes
 * they returned. `beforeOpen(path)` runs before each open of such a file.
 */
function spyReads(match, { beforeOpen } = {}) {
  const files = new Map();
  const counts = (path) => {
    const key = resolve(String(path));
    if (!files.has(key)) files.set(key, { opens: 0, readFiles: 0, bytes: 0 });
    return files.get(key);
  };
  const { open: realOpen, readFile: realReadFile } = fsp;
  fsp.open = async function (path, ...rest) {
    if (!match(String(path))) return realOpen.call(this, path, ...rest);
    beforeOpen?.(String(path));
    const handle = await realOpen.call(this, path, ...rest);
    const entry = counts(path);
    entry.opens += 1;
    const { read, readFile: readWhole } = handle;
    handle.read = async function (...args) {
      const result = await read.apply(this, args);
      entry.bytes += result.bytesRead;
      return result;
    };
    handle.readFile = async function (...args) {
      const value = await readWhole.apply(this, args);
      entry.readFiles += 1;
      entry.bytes += typeof value === 'string' ? Buffer.byteLength(value) : value.length;
      return value;
    };
    return handle;
  };
  fsp.readFile = async function (path, ...rest) {
    const value = await realReadFile.call(this, path, ...rest);
    if (typeof path === 'string' && match(path)) {
      const entry = counts(path);
      entry.readFiles += 1;
      entry.bytes += typeof value === 'string' ? Buffer.byteLength(value) : value.length;
    }
    return value;
  };
  syncBuiltinESMExports();
  return {
    of: (path) => ({ opens: 0, readFiles: 0, bytes: 0, ...files.get(resolve(path)) }),
    total: () => [...files.values()].reduce((sum, entry) => sum + entry.opens + entry.readFiles + entry.bytes, 0),
    stop() {
      fsp.open = realOpen;
      fsp.readFile = realReadFile;
      syncBuiltinESMExports();
    },
  };
}

/** Runs `step` with `spy` counting, and stops it however the step ends: { value } or { error }. */
async function spied(spy, step) {
  try {
    return { value: await step() };
  } catch (error) {
    return { error };
  } finally {
    spy.stop();
  }
}

test('DRS-REQ-027 conversion holds the source digest to a configured NI I/O Trace reader\'s byte limit', async () => {
  const s = await convertedRun('xml-reader-limit');
  const [xmlName] = (await readdir(s.nitraces)).filter((name) => /\.xml$/i.test(name));
  const xmlPath = join(s.nitraces, xmlName);
  const { size } = await stat(xmlPath);
  assert.ok(size > 32, `the XML export holds ${size} bytes`);
  const previous = await readFile(s.tdmsPath);
  const isXml = (path) => /\.xml$/i.test(path);
  // 32 bytes: the reader refuses the export, and the digest reads none of it first.
  let spy = spyReads(isXml);
  const over = await spied(spy, () => convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot, visa: ioTraceExportSource({ maxBytes: 32 }) }));
  assert.equal(over.error?.code, 'limit-input', String(over.error));
  assert.deepEqual(spy.of(xmlPath), { opens: 0, readFiles: 0, bytes: 0 }, 'the over-limit XML was read for the digest');
  // A source that declares readLimits and does not refuse a stable file listed over them: its reader runs once and one
  // staging file is written, but run.tdms is not replaced (no rename) and the staging file is removed.
  let readerCalls = 0;
  const lying = Object.assign(async () => { readerCalls += 1; return null; }, { readLimits: { xml: 32, csv: 32 } });
  const writes = { opens: 0, renames: 0 };
  const countingFs = {
    open: (...args) => { writes.opens += 1; return open(...args); },
    rename: (...args) => { writes.renames += 1; return rename(...args); },
  };
  spy = spyReads(isXml);
  const unrefused = await spied(spy, () => convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot, visa: lying, fs: countingFs }));
  assert.equal(unrefused.error?.code, 'limit-input', String(unrefused.error));
  assert.equal(spy.of(xmlPath).bytes, 0);
  assert.equal(readerCalls, 1);
  assert.deepEqual(writes, { opens: 1, renames: 0 });
  assert.ok((await readFile(s.tdmsPath)).equals(previous), 'the previous run.tdms is kept byte for byte');
  assert.deepEqual(await readdir(dirname(s.tdmsPath)), ['run.tdms']);
  // Control: within its limit the export is hashed and read, and the count sees it.
  spy = spyReads(isXml);
  const within = await spied(spy, () => convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot, visa: ioTraceExportSource({ maxBytes: size }) }));
  assert.equal(within.error, undefined, String(within.error));
  assert.ok(spy.of(xmlPath).bytes >= 2 * size, JSON.stringify(spy.of(xmlPath)));
});

test('DRS-REQ-027 conversion refuses invalid reader options, and a source without readLimits over the default limit, before hashing', async () => {
  const parent = join(work.dir, `reader-options-${randomUUID().slice(0, 8)}`);
  const run = await writeSyntheticRun(parent, {
    dett: false,
    gpu: false,
    markers: [],
    resources: { atMs: [0, 1, 2, 5, 6, 7], disks: [], counters: [] },
    iotrace: { format: 'xml', offsetMinutes: 60 },
    nitraceFiles: { 'invented-trace.det': Buffer.alloc(64, 1) },
  });
  const stationRoot = join(parent, 'station');
  const isTrace = (path) => /\.(det|xml)$/i.test(path);
  const opaque = async () => null;
  const cases = {
    'an invalid DETT record limit': [{ dettLimits: { dettMaxRecords: 0 } }, RangeError],
    'an invalid verification budget': [{ digestMaxMib: 0 }, RangeError],
    'readLimits that are not byte counts': [{ visa: Object.assign(async () => null, { readLimits: { xml: -1 } }) }, RangeError],
    // A DETT source that declares no readLimits is held to --dett-max-mib: 64 bytes over 32 refuse, unread.
    'a .det over the default limit for a source without readLimits': [{ dett: opaque, dettLimits: { dettMaxMib: 32 / MIB } }, 'limit-input'],
  };
  for (const [name, [options, expected]] of Object.entries(cases)) {
    const spy = spyReads(isTrace);
    const { error } = await spied(spy, () => convertRun({ runDir: run.runDir, stationRoot, ...options }));
    if (expected === RangeError) assert.ok(error instanceof RangeError, `${name}: ${error}`);
    else assert.equal(error?.code, expected, `${name}: ${error}`);
    assert.equal(spy.total(), 0, `${name}: a trace file was opened or read`);
  }
  assert.throws(() => ioTraceExportSource({ maxBytes: -1 }), RangeError);
  // Control: the same source within the limit is hashed, and the count sees the .det opened.
  const spy = spyReads(isTrace);
  await spied(spy, () => convertRun({ runDir: run.runDir, stationRoot, dett: opaque, dettLimits: { dettMaxMib: 1 } }));
  assert.ok(spy.of(join(run.runDir, 'NITraces', 'invented-trace.det')).bytes > 0);
});

/** A converted run whose NITraces also holds a 64 KiB CSV, shadowed by the XML, and a 64 KiB notes file. */
async function unrelatedFilesRun(name) {
  const s = await convertedRun(name, {
    nitraceFiles: { 'shadowed.csv': Buffer.alloc(65536, 0x41), 'notes.md': Buffer.alloc(65536, 0x42) },
  });
  const unrelated = [join(s.nitraces, 'shadowed.csv'), join(s.nitraces, 'notes.md')];
  return { ...s, unrelated, isUnrelated: (path) => unrelated.includes(resolve(path)) };
}

test('DRS-REQ-027 conversion reads each file at most twice for the source digest, however often the rename is retried, and refuses over the budget', async () => {
  const s = await unrelatedFilesRun('digest-budget-convert');
  const previous = await readFile(s.tdmsPath);
  // Three EPERM failures of the rename: the retries compare the inputs' stat, not their bytes.
  let failures = 0;
  const held = {
    open,
    rename: async (from, to) => {
      if (failures < 3) {
        failures += 1;
        throw Object.assign(new Error('held'), { code: 'EPERM', syscall: 'rename' });
      }
      return rename(from, to);
    },
  };
  let spy = spyReads(s.isUnrelated);
  const converted = await spied(spy, () => convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot, fs: held }));
  assert.equal(converted.error, undefined, String(converted.error));
  assert.equal(failures, 3);
  for (const path of s.unrelated) assert.deepEqual(spy.of(path), { opens: 2, readFiles: 0, bytes: 2 * 65536 }, path);
  // A budget of 64 KiB is less than the files to hash: refused before any is opened, with run.tdms kept.
  spy = spyReads(s.isUnrelated);
  const over = await spied(spy, () => convertRun({ runDir: s.run.runDir, stationRoot: s.stationRoot, digestMaxMib: 65536 / MIB }));
  assert.equal(over.error?.code, 'limit-digest', String(over.error));
  assert.equal(spy.total(), 0, 'a file was read over the budget');
  assert.ok((await readFile(s.tdmsPath)).equals(previous), 'the previous run.tdms is kept byte for byte');
  assert.deepEqual(await readdir(dirname(s.tdmsPath)), ['run.tdms']);
});

test('DRS-REQ-027 drafting has its own verification budget, refuses with code 5 over it, and never compares part of a digest', async () => {
  const s = await unrelatedFilesRun('digest-budget-draft');
  const request = { runFolder: s.run.runDir, stationRoot: s.stationRoot };
  // Control: within the default budget each file is read once per pass, twice in all.
  let spy = spyReads(s.isUnrelated);
  const drafted = await spied(spy, () => draftFindings(request));
  assert.equal(drafted.value?.code, 0, drafted.value?.message ?? String(drafted.error));
  for (const path of s.unrelated) assert.deepEqual(spy.of(path), { opens: 2, readFiles: 0, bytes: 2 * 65536 }, path);
  // 64 KiB: refused with code 5 before any of the run's or the station's files is read.
  const everything = (path) => resolve(path).startsWith(resolve(s.parent));
  spy = spyReads(everything);
  const over = await spied(spy, () => draftFindings({ ...request, digestMaxMib: 65536 / MIB }));
  assert.equal(over.value?.code, 5, over.value?.message ?? String(over.error));
  assert.match(over.value.message, /^The run's files exceed the [^\\/]* MiB the station verifies in one pass, so no drafts were made\. .*nothing was written\.$/);
  assert.equal(spy.total(), 0, 'a file was read over the budget');
  // The entry takes the budget from the station, not from the request.
  const entry = await runNode([drsEntry], { input: JSON.stringify({ action: 'draft-findings', ...request, digestMaxMib: 65536 / MIB }) });
  assert.equal(entry.status, 0, entry.stderr);
  // A budget of exactly the files' bytes, and a file that grows by one byte once it is opened: refused with code 5,
  // as over the budget, not compared by the part of it read.
  let hashed = 0;
  for (const name of ['capture.json', 'ring.json', 'frames.jsonl', 'resources.jsonl', 'gpu.json', 'gpu.jsonl']) {
    hashed += (await stat(join(s.run.runDir, name)).catch(() => ({ size: 0 }))).size;
  }
  for (const name of await readdir(s.nitraces)) hashed += (await stat(join(s.nitraces, name))).size;
  let grown = false;
  spy = spyReads(s.isUnrelated, {
    beforeOpen: (path) => {
      if (!grown && /notes\.md$/.test(path)) {
        grown = true;
        fsSync.appendFileSync(path, 'B');
      }
    },
  });
  const grew = await spied(spy, () => draftFindings({ ...request, digestMaxMib: hashed / MIB }));
  assert.ok(grown);
  assert.equal(grew.value?.code, 5, grew.value?.message ?? String(grew.error));
});

test('DRS-REQ-027 drafting reads run.tdms into one buffer, checking its length and streaming its hash at the end', async () => {
  const s = await convertedRun('tdms-one-buffer');
  const { size } = await stat(s.tdmsPath);
  const isTdms = (path) => resolve(path) === resolve(s.tdmsPath);
  let spy = spyReads(isTdms);
  const drafted = await spied(spy, () => draftFindings({ runFolder: s.run.runDir, stationRoot: s.stationRoot }));
  assert.equal(drafted.value?.code, 0, drafted.value?.message ?? String(drafted.error));
  // One open and whole-file read of it at the start, and one open whose hash is streamed at the end.
  assert.deepEqual(spy.of(s.tdmsPath), { opens: 2, readFiles: 1, bytes: 2 * size });
  // run.tdms one byte longer once the trace check starts: refused by its length, without opening it again.
  const previous = await readFile(s.tdmsPath);
  spy = spyReads(isTdms);
  const replaced = await spied(spy, async () => (await duringTraceCheck(
    s.run.runDir,
    () => fsSync.writeFileSync(s.tdmsPath, Buffer.concat([previous, Buffer.from([0])])),
    () => draftFindings({ runFolder: s.run.runDir, stationRoot: s.stationRoot }),
  )));
  assert.ok(replaced.value?.fired, String(replaced.error));
  assert.deepEqual(replaced.value.result, { code: 4, message: REFUSAL });
  assert.deepEqual(spy.of(s.tdmsPath), { opens: 1, readFiles: 1, bytes: size });
});

test('DRS-REQ-027 conversion debits the NI I/O Trace XML exports\' actual bytes from one shared limit while hashing them', async () => {
  const s = await convertedRun('xml-family-limit');
  const base = join(s.nitraces, 'invented-capture.xml');
  const part = join(s.nitraces, 'invented-capture.000001.xml');
  await writeFile(part, ioTraceXmlExport(s.run.visaCalls.slice(-1), { offsetMinutes: 60 }));
  const sizes = [(await stat(base)).size, (await stat(part)).size];
  // The family limit leaves 16 bytes to spare at the listing, so each export alone may grow by 16 and stay within
  // what is left of it for the other's listed size, while both together then exceed it.
  const limit = sizes[0] + sizes[1] + 16;
  const isXml = (path) => /\.xml$/i.test(path);
  const options = { runDir: s.run.runDir, stationRoot: s.stationRoot, visa: ioTraceExportSource({ maxBytes: limit }) };
  // Control: within the limit the split export is hashed and converted.
  await convertRun(options);
  const previous = await readFile(s.tdmsPath);
  // Both exports grow by 16 bytes after the listing, as the first of them is opened.
  let grown = false;
  const spy = spyReads(isXml, {
    beforeOpen: () => {
      if (grown) return;
      grown = true;
      for (const path of [base, part]) fsSync.appendFileSync(path, ' '.repeat(16));
    },
  });
  const over = await spied(spy, () => convertRun(options));
  assert.ok(grown);
  assert.equal(over.error?.code, 'limit-input', String(over.error));
  const xmlBytes = spy.of(base).bytes + spy.of(part).bytes;
  assert.ok(xmlBytes <= limit + 1, `the digest read ${xmlBytes} bytes of XML exports limited to ${limit} together`);
  assert.ok((await readFile(s.tdmsPath)).equals(previous), 'the previous run.tdms is kept byte for byte');
  assert.deepEqual(await readdir(dirname(s.tdmsPath)), ['run.tdms']);
});

test('DRS-REQ-027 conversion refuses a trace that grows past its limit during the first digest pass before any reader runs', async () => {
  const parent = join(work.dir, `grown-opaque-${randomUUID().slice(0, 8)}`);
  const run = await writeSyntheticRun(parent, {
    dett: false,
    gpu: false,
    markers: [],
    resources: { atMs: [0, 1, 2, 5, 6, 7], disks: [], counters: [] },
    visa: false,
    nitraceFiles: { 'invented-trace.det': Buffer.alloc(64, 1) },
  });
  const det = join(run.runDir, 'NITraces', 'invented-trace.det');
  // A DETT source that declares no readLimits, held to --dett-max-mib: 64 bytes.
  let invocations = 0;
  const opaque = async () => {
    invocations += 1;
    return null;
  };
  let staged = 0;
  const fs = {
    rename,
    open: async (...args) => {
      staged += 1;
      return open(...args);
    },
  };
  const options = { runDir: run.runDir, stationRoot: join(parent, 'station'), dett: opaque, dettLimits: { dettMaxMib: 64 / MIB }, fs };
  // Control: at its limit the .det is hashed, the source runs once and run.tdms is staged and published.
  const { tdmsPath } = await convertRun(options);
  assert.deepEqual([invocations, staged], [1, 1]);
  const previous = await readFile(tdmsPath);
  // One byte more once the listing has found it within the limit: the pass itself refuses.
  [invocations, staged] = [0, 0];
  let grown = false;
  const spy = spyReads((path) => resolve(path) === resolve(det), {
    beforeOpen: (path) => {
      if (grown) return;
      grown = true;
      fsSync.appendFileSync(path, Buffer.from([1]));
    },
  });
  const over = await spied(spy, () => convertRun(options));
  assert.ok(grown);
  assert.equal(over.error?.code, 'limit-input', String(over.error));
  assert.equal(invocations, 0, 'the DETT source ran on a .det the digest had found over its limit');
  assert.equal(staged, 0, 'a staging file was written');
  assert.deepEqual(spy.of(det), { opens: 1, readFiles: 0, bytes: 65 });
  assert.ok((await readFile(tdmsPath)).equals(previous), 'the previous run.tdms is kept byte for byte');
  assert.deepEqual(await readdir(dirname(tdmsPath)), ['run.tdms']);
});

const limitInventory = join(here, 'helpers', 'limit-inventory.mjs');

test('DRS-REQ-027 every exported byte, budget, record, row and MiB limit is checked at entry, before any file-system call', async (t) => {
  const s = await convertedRun('limit-inventory');
  const [xmlName] = (await readdir(s.nitraces)).filter((name) => /\.xml$/i.test(name));
  const xml = join(s.nitraces, xmlName);
  const files = join(s.parent, 'files');
  await mkdir(files);
  await writeFile(join(files, 'empty.bin'), Buffer.alloc(0));
  await writeFile(join(files, 'invented-trace.det'), Buffer.alloc(64, 1));
  await writeFile(join(files, 'invented-trace.txt'), dettTextExport(syntheticDettTrace(s.run.t0Us, { offsetsUs: [0, 1000] })));
  // A second run, not converted, whose NITraces holds a 64-byte .det that is not a trace and a two-row DETT text
  // export, for the outcomes of a limit given to the trace inspection, the trace check and the converter.
  const junkParent = join(s.parent, 'junk');
  const junkT0Us = BigInt(s.run.startMs * 1000);
  const junk = await writeSyntheticRun(junkParent, {
    dett: false,
    gpu: false,
    markers: [],
    resources: { atMs: [0, 1, 2, 5, 6, 7], disks: [], counters: [] },
    iotrace: { format: 'xml', offsetMinutes: 60 },
    startMs: s.run.startMs,
    nitraceFiles: {
      'invented-trace.det': Buffer.alloc(64, 1),
      'invented-trace.txt': dettTextExport(syntheticDettTrace(junkT0Us, { offsetsUs: [0, 1000] }), { offsetMinutes: 60 }),
    },
  });
  const junkCapturePath = join(junk.runDir, 'capture.json');
  const junkCapture = JSON.parse(await readFile(junkCapturePath, 'utf8'));
  Object.assign(junkCapture.meta, { utcOffsetMinutes: 60, stopUtcOffsetMinutes: 60 });
  await writeFile(junkCapturePath, `${JSON.stringify(junkCapture, null, 2)}\n`);
  const env = {
    DRS_RUN: s.run.runDir, DRS_ROOT: s.stationRoot, DRS_FILES: files, DRS_XML: xml,
    DRS_XML_BYTES: String((await stat(xml)).size), DRS_START_MS: String(s.run.startMs), DRS_T0_NS: String(unixMsToNs(s.run.startMs)),
    DRS_JUNK_RUN: junk.runDir, DRS_JUNK_ROOT: join(junkParent, 'station'), DRS_JUNK_T0_NS: String(junkT0Us * 1000n),
  };
  // In a child (test/helpers/limit-inventory.mjs): a fractional read length reaching node:fs aborts Node.js, so a
  // case that does is recorded and the rest run in a new child.
  const results = new Map();
  let total = null;
  let measured = null;
  for (let children = 1; ; children += 1) {
    const { status, stdout, stderr, timedOut } = await runNode([limitInventory], {
      env: { ...env, DRS_SKIP: JSON.stringify([...results.keys()]) }, timeoutMs: 300_000,
    });
    let running = null;
    for (const text of stdout.split('\n').filter((part) => part.trim() !== '')) {
      const entry = JSON.parse(text);
      if ('total' in entry) ({ total, measured } = entry);
      else if ('start' in entry) running = entry;
      else {
        results.set(entry.name, entry);
        running = null;
      }
    }
    if (running === null) {
      assert.equal(status, 0, stderr.slice(0, 2000));
      break;
    }
    const { start: name, ...expected } = running;
    results.set(name, { name, ...expected, outcome: timedOut ? 'timed out' : `aborted the process (exit ${status})`, fsCalls: null, called: [], gets: null });
    assert.ok(children < total, 'every case aborted the process');
  }
  assert.equal(results.size, total);

  // What the counter measured: every function of node:fs and node:fs/promises, and a FileHandle's methods (its
  // prototype's and its own close); see the helper's header.
  const handle = await open(fileURLToPath(import.meta.url), 'r');
  const handlePrototype = Object.getPrototypeOf(handle);
  const functionsOf = (target, prefix, keys) => keys
    .filter((key) => key !== 'constructor' && !(typeof key === 'string' && /^[A-Z]/.test(key)))
    .filter((key) => typeof Object.getOwnPropertyDescriptor(target, key)?.value === 'function')
    .map((key) => (typeof key === 'string' ? `${prefix}.${key}` : `${prefix}[${key.description}]`));
  const surface = [
    ...functionsOf(fsSync, 'fs', Object.getOwnPropertyNames(fsSync)),
    ...functionsOf(fsp, 'fs/promises', Object.getOwnPropertyNames(fsp)),
    ...functionsOf(handlePrototype, 'FileHandle', [...Object.getOwnPropertyNames(handlePrototype), Symbol.asyncDispose]),
    ...functionsOf(handle, 'FileHandle', Object.getOwnPropertyNames(handle)),
  ];
  await handle.close();
  assert.deepEqual(surface.filter((name) => !measured.includes(name)), [], 'a file-system function the counter does not measure');
  for (const name of [
    'fs.readlink', 'fs.readlinkSync', 'fs.realpathSync.native', 'fs.unlinkSync', 'fs.writeFileSync', 'fs.createReadStream',
    'fs/promises.readlink', 'fs/promises.writeFile', 'fs/promises.rm', 'FileHandle.read', 'FileHandle.chmod', 'FileHandle.close',
  ]) assert.ok(measured.includes(name), `${name} is not measured`);

  const wrong = [];
  for (const { name, expect, valid, io, fsNames, expectGets, outcome, fsCalls, called, gets } of results.values()) {
    const faults = [];
    if (outcome !== expect) faults.push(`gave ${outcome}, not ${expect}`);
    if (!valid || !io) {
      if (fsCalls !== 0) faults.push(`made ${fsCalls} file-system calls (${called.join(', ')}), not 0`);
    } else if (!(fsCalls > 0)) faults.push('made no file-system call');
    if (fsNames !== undefined && called.join() !== fsNames.join()) faults.push(`called ${called.join(', ') || 'nothing'}, not ${fsNames.join(', ')}`);
    if (expectGets !== undefined && gets !== expectGets) faults.push(`read the getter ${gets} times, not ${expectGets}`);
    if (faults.length > 0) wrong.push(`${name}: ${faults.join('; ')}`);
  }
  assert.deepEqual(wrong, []);
  const all = [...results.values()];
  const exports = new Set(all.map(({ exportName }) => exportName.split(' ').slice(0, 2).join(' ')));
  const validCount = all.filter(({ valid }) => valid).length;
  t.diagnostic(`limit inventory: ${exports.size} exports, ${all.length} cases, ${all.length - validCount} invalid, ${validCount} valid; ${measured.length} file-system functions measured`);
  assert.ok(total > 500, `${total} cases`);
});

test('DRS-REQ-027 limits are read once at entry: a getter or a later change to the caller\'s object changes nothing read', async () => {
  const s = await convertedRun('limit-snapshot');
  const [xmlName] = (await readdir(s.nitraces)).filter((name) => /\.xml$/i.test(name));
  const xmlPath = join(s.nitraces, xmlName);
  const isXml = (path) => /\.xml$/i.test(path);
  const none = { opens: 0, readFiles: 0, bytes: 0 };
  // An XML cap of 0 lists the export over its limit, unread.
  const capped = await runSourceDigest(s.run.runDir, { xml: 0 });
  const later = { xml: 0 };
  let spy = spyReads(isXml);
  const changed = await spied(spy, () => {
    const pending = runSourceDigest(s.run.runDir, later);
    later.xml = Number.MAX_SAFE_INTEGER;
    return pending;
  });
  assert.equal(changed.value, capped, String(changed.error));
  assert.deepEqual(spy.of(xmlPath), none, 'the XML export was hashed under the limit set after the call');
  let gets = 0;
  const getter = {
    get xml() {
      gets += 1;
      return gets === 1 ? 0 : Number.MAX_SAFE_INTEGER;
    },
  };
  spy = spyReads(isXml);
  const got = await spied(spy, () => runSourceDigest(s.run.runDir, getter));
  assert.equal(got.value, capped, String(got.error));
  assert.deepEqual(spy.of(xmlPath), none, 'the XML export was hashed under a later value of the getter');
  assert.equal(gets, 1, 'the limit is read once');
  // Control: the count sees the export hashed within a limit that holds it.
  spy = spyReads(isXml);
  await spied(spy, () => runSourceDigest(s.run.runDir, { xml: Number.MAX_SAFE_INTEGER }));
  assert.ok(spy.of(xmlPath).bytes > 0);

  // The DETT limits: a 64-byte .det within 1 MiB is decoded (and refused, bad-header); over a limit of 1 byte it
  // would be refused unread (limit-input). Each entry applies the limit it was given, whatever is set after.
  const parent = join(work.dir, `limit-snapshot-det-${randomUUID().slice(0, 8)}`);
  const run = await writeSyntheticRun(parent, {
    dett: false,
    gpu: false,
    markers: [],
    resources: { atMs: [0, 1, 2, 5, 6, 7], disks: [], counters: [] },
    iotrace: { format: 'xml', offsetMinutes: 60 },
    nitraceFiles: { 'invented-trace.det': Buffer.alloc(64, 1) },
  });
  const stationRoot = join(parent, 'station');
  const outcome = (promise) => promise.then(() => 'resolved', (error) => error?.code ?? String(error));
  const lowered = (call) => {
    const limits = { dettMaxMib: 1 };
    const pending = outcome(call(limits));
    limits.dettMaxMib = 1 / MIB;
    return pending;
  };
  assert.equal(await outcome(convertRun({ runDir: run.runDir, stationRoot, dettLimits: { dettMaxMib: 1 } })), 'bad-header');
  assert.equal(await lowered((dettLimits) => convertRun({ runDir: run.runDir, stationRoot, dettLimits })), 'bad-header', 'convertRun');
  let dettGets = 0;
  const dettGetter = {
    get dettMaxMib() {
      dettGets += 1;
      return dettGets === 1 ? 1 : 1 / MIB;
    },
  };
  assert.equal(await outcome(convertRun({ runDir: run.runDir, stationRoot, dettLimits: dettGetter })), 'bad-header', 'convertRun with a getter');
  assert.equal(dettGets, 1, 'convertRun reads the DETT limit once');
  const t0Ns = unixMsToNs(run.startMs);
  assert.equal(await lowered((dettLimits) => inspectTraces({ runPath: run.runDir, t0Ns, dettLimits })), 'bad-header', 'inspectTraces');
  const sourceLimits = { dettMaxMib: 1 };
  const source = detFileDettSource(sourceLimits);
  sourceLimits.dettMaxMib = 1 / MIB;
  const nitracesDir = join(run.runDir, 'NITraces');
  assert.equal(await outcome(source({ nitracesDir, nitraceFiles: ['invented-trace.det'] })), 'bad-header', 'detFileDettSource');
  const check = await checkTraces({ runDir: run.runDir, dettLimits: { dettMaxMib: 1 } });
  assert.equal(check.findings.some(({ reason }) => reason === 'limit-input'), false, JSON.stringify(check.findings));
  const checkLimits = { dettMaxMib: 1 };
  const pendingCheck = checkTraces({ runDir: run.runDir, dettLimits: checkLimits });
  checkLimits.dettMaxMib = 1 / MIB;
  assert.deepEqual(await pendingCheck, check, 'checkTraces');
});

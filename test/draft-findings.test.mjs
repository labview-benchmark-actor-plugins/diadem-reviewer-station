import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendDrafts, draftFindings, findingFingerprint } from '../src/draft-findings.mjs';
import { encodeTdms, unixMsToNs } from '../src/tdms-writer.mjs';
import { validateSchema, assertSupportedSchema } from '../src/json-schema.mjs';
import { convertRun, RUN_SCHEMA, STATION_MARKERS_SCHEMA } from '../src/convert.mjs';
import { ioTraceXmlExport, syntheticVisaCalls, writeSyntheticRun } from '../src/synthetic-run.mjs';
import {
  treeDigest, readCalls, runEntry, skipWithoutPowerShell, stationWithout, writeStub,
} from './helpers/open-review.mjs';
import { workDir } from './helpers/work-dir.mjs';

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
  markerMismatch = false,
  missingArtifacts = false,
  maliciousMetadata = false,
  prefixGroup = false,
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
    labview: maliciousMetadata ? 'C:\\Users\\Sensitive\\LabVIEW 2026 64-bit' : 'LabVIEW 2026 64-bit',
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
    await writeFile(join(runDir, 'NITraces', 'invented-capture.xml'), ioTraceXmlExport(calls, { offsetMinutes: 60 }));
  }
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
      lba_run_dir: 'C:\\Users\\PrivateUser\\captures\\untrusted-source',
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
    captureMarkers: [stepMarker(2001)],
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

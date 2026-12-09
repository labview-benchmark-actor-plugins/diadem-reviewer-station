// T-024 (DRS-REQ-024): the trace check of src/trace-check.mjs on synthetic runs. Each trace refusal of convertRun
// is a fail finding with its code, each run convertRun accepts with sane trace timing passes or warns, each timing
// finding has its case, and the run folder is only read.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { convertRun, ConvertRefusal, injectedDettSource, injectedVisaSource, TRACE_KINDS } from '../src/convert.mjs';
import { dettTextExport, ioTraceXmlExport, syntheticVisaCalls, timeOfDayText, writeSyntheticRun } from '../src/synthetic-run.mjs';
import {
  checkTraces, traceCheckDetails, TRACE_CHECK_RULES, TRACE_CHECK_SCHEMA, TRACE_CHECK_TOLERANCE_S, TRACE_REFUSAL_STAGES,
} from '../src/trace-check.mjs';
import { readTdms } from '../src/tdms-reader.mjs';
import { treeDigest } from './helpers/open-review.mjs';
import { workDir } from './helpers/work-dir.mjs';

const HOUR_US = 3_600_000_000;
const MIB = 1024 * 1024;

let work;
before(() => {
  work = workDir('trace-check');
});
after(() => work.remove());

let counter = 0;
const nextDir = () => {
  counter += 1;
  return join(work.dir, `case-${counter}`);
};

/** A synthetic run; `edit` changes its folder before the case reads it. */
async function syntheticRun(options = {}, edit) {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent, options);
  const nitraces = join(run.runDir, 'NITraces');
  if (edit) await edit({ run, nitraces });
  return { run, parent, station: join(parent, 'station'), nitraces };
}

const pairWith = (trace) => ({ dett: injectedDettSource(trace) });
const ids = (check) => check.findings.map((f) => `${f.id}:${f.level}`);

/** The check's result holds no path, file name, run name or trace text: the synthetic names all say "invented". */
function assertAggregatesOnly(check, s) {
  const text = JSON.stringify(check);
  assert.doesNotMatch(text, /invented|run-[0-9a-f]{8}-/i, 'no file, VI, event or run name');
  assert.ok(!text.includes(s.parent) && !text.includes(s.run.runDir.split(/[\\/]/).pop()), 'no path');
  for (const finding of check.findings) {
    assert.deepEqual(Object.keys(finding), ['id', 'level', 'reason', 'message', 'fix']);
    assert.match(finding.message, /^[A-Z].*\.$/, 'one sentence of message');
    assert.match(finding.fix, /^[A-Z][^]*\.$/, 'one sentence of fix');
    assert.equal(finding.fix.match(/\. [A-Z]/g), null, 'the fix is a single sentence');
    // DRS-REQ-027 keys a draft's fixed text by these: a reason outside them is one a refusal stage words by default.
    assert.ok(Object.hasOwn(TRACE_CHECK_RULES, finding.id), `${finding.id} is a rule of TRACE_CHECK_RULES`);
    assert.ok(TRACE_CHECK_RULES[finding.id].includes(finding.reason)
      || (TRACE_REFUSAL_STAGES.includes(finding.id) && finding.message.includes(`(${finding.reason})`)),
    `${finding.id} gives a reason of TRACE_CHECK_RULES, not ${finding.reason}`);
  }
}

/** Runs the check on `s` and asserts its shape; the run folder is byte for byte as it was. */
async function check(s, options = {}) {
  const runBefore = await treeDigest(s.run.runDir);
  const entries = await readdir(s.parent);
  const result = await checkTraces({ runDir: s.run.runDir, ...options });
  assert.equal(await treeDigest(s.run.runDir), runBefore, 'the run folder is unchanged');
  assert.deepEqual(await readdir(s.parent), entries, 'nothing was written beside the run');
  assert.deepEqual(Object.keys(result), ['schema', 'verdict', 'inputs', 'utcOffset', 'capture', 'dett', 'ioTrace', 'findings']);
  assert.equal(result.schema, TRACE_CHECK_SCHEMA);
  const worst = result.findings.some((f) => f.level === 'fail') ? 'fail' : result.findings.some((f) => f.level === 'warn') ? 'warn' : 'pass';
  assert.equal(result.verdict, worst, 'the verdict is the worst finding');
  assertAggregatesOnly(result, s);
  return result;
}

async function refusedCode(promise) {
  let code;
  await assert.rejects(promise, (error) => {
    assert.equal(typeof error.code, 'string', String(error));
    code = error.code;
    return true;
  });
  return code;
}

// Each trace refusal of convertRun, on the fixtures of T-008 and T-009: [name, run, options, code, finding id].
const REFUSALS = [
  ...TRACE_KINDS.filter((kind) => kind !== '.xml').map((kind) => [`two ${kind} files`, () => syntheticRun({ nitraceFiles: { [`a${kind}`]: 'x', [`B${kind.toUpperCase()}`]: 'y' } }), () => ({}), 'two-traces', 'nitraces']),
  ['two independent XML files', () => syntheticRun({ iotrace: false, nitraceFiles: { 'first.xml': 'x', 'second.xml': 'y' } }), () => ({}), 'split-traces', 'iotrace-export'],
  ['NITraces that is not a folder', () => syntheticRun({}, ({ nitraces }) => writeFile(nitraces, 'not a folder')), () => ({}), 'ENOTDIR', 'nitraces'],
  ['a .det that is not a trace', () => syntheticRun({ detBytes: Buffer.from([0x00, 0x01]) }), () => ({}), undefined, 'dett-det'],
  ['a .det over the input limit', () => syntheticRun({ detBytes: Buffer.alloc(100) }), () => ({ dettLimits: { dettMaxMib: 10 / MIB } }), 'limit-input', 'dett-det'],
  ['a text-only .txt without an offset', () => syntheticRun({ nitraceFiles: { 'invented-trace.txt': '0\t09:26:52.5005000\tInvented VI 0.vi\tInvented Event 25\t7001\t0\t\r\n' } }), () => ({}), 'no-utc-offset', 'dett-txt'],
  ['a renumbered row', () => syntheticRun({ dettText: { offsetMinutes: 60 } }, ({ run, nitraces }) => writeFile(join(nitraces, 'invented-trace.txt'), dettTextExport(run.dettTrace, { offsetMinutes: 60, rows: (rows) => rows.map((f, i) => (i === 2 ? ['5', ...f.slice(1)] : f)) }))), (s) => pairWith(s.run.dettTrace), 'dett-pair', 'dett-txt'],
  ['a row 2 µs late', () => syntheticRun({ dettText: { offsetMinutes: 60 } }, ({ run, nitraces }) => writeFile(join(nitraces, 'invented-trace.txt'), dettTextExport(run.dettTrace, { offsetMinutes: 60, rows: (rows) => rows.map((f, i) => (i === 5 ? [f[0], timeOfDayText(run.dettTrace.events[i].epochUs * 1000n + 2000n, 60, 7), ...f.slice(2)] : f)) }))), (s) => pairWith(s.run.dettTrace), 'dett-pair', 'dett-txt'],
  ['a time that is not a time of day', () => syntheticRun({ dettText: { offsetMinutes: 60 } }, ({ run, nitraces }) => writeFile(join(nitraces, 'invented-trace.txt'), dettTextExport(run.dettTrace, { offsetMinutes: 60, rows: (rows) => rows.map((f, i) => (i === 1 ? [f[0], '25:00:00', ...f.slice(2)] : f)) }))), (s) => pairWith(s.run.dettTrace), 'relative-time', 'dett-txt'],
  ['a malformed .txt row', () => syntheticRun({ dettText: { offsetMinutes: 60 } }, ({ run, nitraces }) => writeFile(join(nitraces, 'invented-trace.txt'), `${dettTextExport(run.dettTrace, { offsetMinutes: 60 }).split('\r\n')[0]}\r\n\r\n`)), (s) => pairWith(s.run.dettTrace), 'bad-export', 'dett-txt'],
  ['a pair whose offset changes', () => syntheticRun({ dettText: { offsetMinutes: 120 } }, ({ run, nitraces }) => writeFile(join(nitraces, 'invented-trace.txt'), dettTextExport(run.dettTrace, { offsetMinutes: 120, rows: (rows) => rows.map((f, i) => (i < 4 ? f : [f[0], timeOfDayText(run.dettTrace.events[i].epochUs * 1000n, 180, 7), ...f.slice(2)])) }))), (s) => pairWith(s.run.dettTrace), 'utc-offset-changes', 'dett-txt'],
  ['a pair over 12 hours', () => syntheticRun({ dett: { offsetsUs: [0, 12 * HOUR_US + 1] }, dettText: { offsetMinutes: 0 } }), (s) => pairWith(s.run.dettTrace), 'time-span', 'dett-txt'],
  ['an ambiguous pair offset', () => syntheticRun({ dettText: { offsetMinutes: 780 } }), (s) => pairWith(s.run.dettTrace), 'utc-offset-ambiguous', 'utc-offset'],
  ['a pair export that starts at 00:00:00', () => syntheticRun({ startMs: Date.UTC(2031, 2, 14, 12, 0, 0), dett: { offsetsUs: [0, 1, 125_000, 1_000_000] }, dettText: { offsetMinutes: 0 } }, ({ run, nitraces }) => {
    const first = run.dettTrace.events[0].epochUs;
    return writeFile(join(nitraces, 'invented-trace.txt'), dettTextExport(run.dettTrace, { rows: (rows) => rows.map((f, k) => [f[0], timeOfDayText((run.dettTrace.events[k].epochUs - first) * 1000n, 0, 7), ...f.slice(2)]) }));
  }), (s) => pairWith(s.run.dettTrace), 'dett-text-relative-ambiguous', 'utc-offset'],
  ...['xml', 'csv'].map((format) => [`an I/O Trace ${format} with no UTC offset`, () => syntheticRun({ dett: false, iotrace: { format, offsetMinutes: -300 } }), () => ({}), 'no-utc-offset', 'iotrace-export']),
  ['an I/O Trace XML that is not XML', () => syntheticRun({ dett: false, nitraceFiles: { 'invented-capture.xml': 'not xml' } }), () => ({}), 'bad-export', 'iotrace-export'],
  ['an I/O Trace XML that mixes decimal separators', () => syntheticRun({ dettText: { offsetMinutes: 60 }, iotrace: false }, ({ run, nitraces }) => writeFile(join(nitraces, 'invented-capture.xml'), ioTraceXmlExport(run.visaCalls, { offsetMinutes: 60, decimalSeparator: ',' }).replace(/(<output time="\d\d:\d\d:\d\d),/, '$1.'))), (s) => pairWith(s.run.dettTrace), 'bad-export', 'iotrace-export'],
  ['an I/O Trace XML split set that mixes decimal separators', () => syntheticRun({ dettText: { offsetMinutes: 60 }, iotrace: false }, async ({ run, nitraces }) => {
    await writeFile(join(nitraces, 'invented-capture.xml'), ioTraceXmlExport(run.visaCalls.slice(0, 2), { offsetMinutes: 60, decimalSeparator: ',' }));
    await writeFile(join(nitraces, 'invented-capture.000001.xml'), ioTraceXmlExport(run.visaCalls.slice(1), { offsetMinutes: 60 }));
  }), (s) => pairWith(s.run.dettTrace), 'split-traces', 'iotrace-export'],
  ['an I/O Trace XML split part that mixes decimal separators after a period base', () => syntheticRun({ dettText: { offsetMinutes: 60 }, iotrace: false }, async ({ run, nitraces }) => {
    await writeFile(join(nitraces, 'invented-capture.xml'), ioTraceXmlExport(run.visaCalls.slice(0, 2), { offsetMinutes: 60 }));
    await writeFile(join(nitraces, 'invented-capture.000001.xml'), ioTraceXmlExport(run.visaCalls.slice(1), { offsetMinutes: 60 }).replace(/(<output time="\d\d:\d\d:\d\d)\./, '$1,'));
  }), (s) => pairWith(s.run.dettTrace), 'bad-export', 'iotrace-export'],
  ['I/O Trace calls over 12 hours', () => syntheticRun({ dettText: { offsetMinutes: 0 }, visa: { offsetsUs: [-HOUR_US, 5 * HOUR_US, 11 * HOUR_US + 1_000_000] }, iotrace: { format: 'xml', offsetMinutes: 0 } }), (s) => pairWith(s.run.dettTrace), 'time-span', 'iotrace-export'],
  ['traces too long for the Uniform group', () => syntheticRun({ dett: { offsetsUs: [-5 * HOUR_US, 1, 5 * HOUR_US] } }), (s) => pairWith(s.run.dettTrace), 'uniform-limit', 'trace-span-limit'],
];

test('T-024.1: each trace refusal of convertRun is a fail finding with its reason code', { concurrency: 4 }, async (t) => {
  await Promise.all(REFUSALS.map(([name, make, options, expected, id]) => t.test(name, async () => {
    const s = await make();
    const code = await refusedCode(convertRun({ runDir: s.run.runDir, stationRoot: s.station, ...options(s) }));
    if (expected !== undefined) assert.equal(code, expected);
    const result = await check(s, options(s));
    assert.equal(result.verdict, 'fail');
    assert.ok(!ids(result).includes('no-traces:warn'), `no-traces beside a fail: ${ids(result).join()}`);
    const fail = result.findings.find((f) => f.level === 'fail');
    assert.deepEqual([fail.id, fail.reason], [id, code], fail.message);
  })));
});

// [name, run, options, warnings]: runs convertRun accepts with trace timing within the tolerance.
const ACCEPTED = [
  ['a DETT pair and an I/O Trace XML', () => syntheticRun({ dettText: { offsetMinutes: 60 }, iotrace: { format: 'xml', offsetMinutes: 60 } }), (s) => pairWith(s.run.dettTrace), []],
  ['a DETT pair and a decimal-comma I/O Trace XML', () => syntheticRun({ dettText: { offsetMinutes: 60 }, iotrace: { format: 'xml', offsetMinutes: 60, decimalSeparator: ',' } }), (s) => pairWith(s.run.dettTrace), []],
  ['a DETT pair and a decimal-comma I/O Trace XML split set', () => syntheticRun({ dettText: { offsetMinutes: 60 }, iotrace: false }, async ({ run, nitraces }) => {
    await writeFile(join(nitraces, 'invented-capture.xml'), ioTraceXmlExport(run.visaCalls.slice(0, 2), { offsetMinutes: 60, decimalSeparator: ',' }));
    await writeFile(join(nitraces, 'invented-capture.000001.xml'), ioTraceXmlExport(run.visaCalls.slice(1), { offsetMinutes: 60, decimalSeparator: ',' }));
  }), (s) => pairWith(s.run.dettTrace), []],
  ['a DETT pair and an I/O Trace CSV at -05:00', () => syntheticRun({ dettText: { offsetMinutes: -300 }, iotrace: { format: 'csv', offsetMinutes: -300 } }), (s) => pairWith(s.run.dettTrace), []],
  ['a DETT pair at +12:00', () => syntheticRun({ dettText: { offsetMinutes: 720 } }), (s) => pairWith(s.run.dettTrace), []],
  ['a DETT pair, its .nitrace and the XML', () => syntheticRun({ dettText: { offsetMinutes: 60 }, iotrace: { format: 'xml', offsetMinutes: 60 }, nitraceFiles: { 'invented-capture.nitrace': 'x' } }), (s) => pairWith(s.run.dettTrace), []],
  ['a .det without its .txt', () => syntheticRun(), (s) => pairWith(s.run.dettTrace), ['dett-txt-missing']],
  ['a .nitrace without an export', () => syntheticRun({ dett: false, nitraceFiles: { 'invented-capture.nitrace': 'x' } }), () => ({}), ['iotrace-export-missing']],
  ['no traces', () => syntheticRun({ dett: false }), () => ({}), ['no-traces']],
  ['an empty NITraces folder', () => syntheticRun({ dett: false }, ({ nitraces }) => mkdir(nitraces)), () => ({}), ['no-traces']],
  ['a Linux run without traces', () => syntheticRun({ plane: 'LINUX', dett: false }), () => ({}), []],
  ['an empty Linux NITraces folder', () => syntheticRun({ plane: 'LINUX', dett: false }, ({ nitraces }) => mkdir(nitraces)), () => ({}), []],
];

test('T-024.2: each run convertRun accepts with sane trace timing passes, or warns with the expected findings', { concurrency: 4 }, async (t) => {
  await Promise.all(ACCEPTED.map(([name, make, options, warnings]) => t.test(name, async () => {
    const s = await make();
    await convertRun({ runDir: s.run.runDir, stationRoot: s.station, ...options(s) });
    const result = await check(s, options(s));
    assert.deepEqual(ids(result), warnings.map((id) => `${id}:warn`));
    assert.equal(result.verdict, warnings.length > 0 ? 'warn' : 'pass');
  })));
});

test('T-028.1: Windows, missing, unknown or conflicting capture origins still warn without traces', async (t) => {
  for (const [plane, metaPlane] of [
    ['WIN', 'WIN'], [undefined, undefined], ['LINUX', undefined], [undefined, 'LINUX'],
    ['LINUX', 'WIN'], ['WIN', 'LINUX'], ['unknown', 'unknown'],
  ]) {
    await t.test(`${plane}/${metaPlane}`, async () => {
      const s = await syntheticRun({ dett: false }, async ({ run }) => {
        const path = join(run.runDir, 'capture.json');
        const capture = JSON.parse(await readFile(path, 'utf8'));
        capture.plane = plane;
        capture.meta.plane = metaPlane;
        capture.meta.os = 'Linux';
        await writeFile(path, JSON.stringify(capture));
      });
      assert.deepEqual(ids(await check(s)), ['no-traces:warn']);
    });
  }
});

test('T-028.2: a Linux run converts identically with foreign absolute metadata paths', async () => {
  const s = await syntheticRun({ plane: 'LINUX', dett: false }, async ({ run }) => {
    const path = join(run.runDir, 'capture.json');
    const capture = JSON.parse(await readFile(path, 'utf8'));
    Object.assign(capture.meta, { utcOffsetMinutes: -300, stopUtcOffsetMinutes: -300 });
    await writeFile(path, JSON.stringify(capture));
  });
  const { tdmsPath } = await convertRun({ runDir: s.run.runDir, stationRoot: s.station });
  const original = await readFile(tdmsPath);
  const path = join(s.run.runDir, 'capture.json');
  const capture = JSON.parse(await readFile(path, 'utf8'));
  capture.outputDir = '/home/invented-operator/foreign-captures';
  Object.assign(capture.meta, {
    labviewPath: '/opt/invented-labview/LabVIEW',
    captureRoot: 'Z:\\invented-operator\\foreign-captures',
  });
  await writeFile(path, JSON.stringify(capture));
  const before = await treeDigest(s.run.runDir);
  await convertRun({ runDir: s.run.runDir, stationRoot: s.station });
  // Only source_digest, the fingerprint of the input bytes (ADR-0023), may differ: capture.json's bytes changed.
  const converted = await readFile(tdmsPath);
  const digestOf = (bytes) => readTdms(bytes).properties.source_digest;
  assert.notEqual(digestOf(converted), digestOf(original));
  const withoutDigest = (bytes) => {
    const text = bytes.toString('latin1');
    assert.equal(text.split(digestOf(bytes)).length, 2);
    return Buffer.from(text.replace(digestOf(bytes), '0'.repeat(64)), 'latin1');
  };
  assert.deepEqual(withoutDigest(converted), withoutDigest(original));
  assert.equal(await treeDigest(s.run.runDir), before);
  const result = await check(s);
  assert.deepEqual(result.findings, []);
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(result.utcOffset, { minutes: -300, source: 'capture' });
});

test('T-028.3: Linux trace files retain their normal warnings and refusals', async () => {
  const missingExport = await syntheticRun({ plane: 'LINUX', dett: false, nitraceFiles: { 'invented-capture.nitrace': 'x' } });
  assert.deepEqual(ids(await check(missingExport)), ['iotrace-export-missing:warn']);
  const malformed = await syntheticRun({ plane: 'LINUX', dett: false, nitraceFiles: { 'invented-capture.xml': 'not XML' } });
  assert.deepEqual(ids(await check(malformed)), ['iotrace-export:fail']);
});

test('T-024.2: the result gives the inputs, the UTC offset, the capture span and each trace\'s count and extent', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 60 }, iotrace: { format: 'xml', offsetMinutes: 60 }, nitraceFiles: { 'invented-capture.nitrace': 'x' } });
  const result = await check(s, pairWith(s.run.dettTrace));
  assert.deepEqual(result, {
    schema: 'drs-trace-check@1',
    verdict: 'pass',
    inputs: { dettDet: true, dettTxt: true, ioTraceCapture: true, ioTraceExport: true },
    utcOffset: { minutes: 60, source: 'dett-pair' },
    capture: { spanS: 1.917 },
    dett: { events: 8, firstS: -0.5, lastS: 1.750001 },
    ioTrace: { calls: 3, firstS: -0.1, lastS: 1.5 },
    findings: [],
  });
  const none = await check(await syntheticRun({ dett: false }));
  assert.deepEqual([none.utcOffset, none.dett, none.ioTrace], [{ minutes: null, source: 'none' }, { events: null, firstS: null, lastS: null }, { calls: null, firstS: null, lastS: null }]);
  assert.deepEqual((await check(await syntheticRun({ dett: false }), { expectUtcOffset: -330 })).utcOffset, { minutes: -330, source: 'expected' });
  // An export refused for want of a UTC offset still has its calls counted, but not placed in time.
  const undated = await check(await syntheticRun({ dett: false, iotrace: { format: 'csv', offsetMinutes: 0 } }));
  assert.deepEqual([undated.inputs.ioTraceExport, undated.ioTrace], [true, { calls: 3, firstS: null, lastS: null }]);
});

test('T-024.3: the DETT pair\'s offset must agree with -ExpectUtcOffset modulo 24 hours', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 60 }, iotrace: { format: 'xml', offsetMinutes: 60 } });
  const options = pairWith(s.run.dettTrace);
  assert.deepEqual(ids(await check(s, { ...options, expectUtcOffset: 60 })), []);
  const other = await check(s, { ...options, expectUtcOffset: 120 });
  assert.deepEqual(ids(other), ['utc-offset-expected:fail']);
  assert.equal(other.findings[0].reason, 'utc-offset-mismatch');
  assert.match(other.findings[0].message, /\+01:00, not the expected \+02:00/);
  assert.deepEqual(other.utcOffset, { minutes: 60, source: 'dett-pair' });
  // -10:00 is +14:00 less a day: the pair's ambiguity is the refusal, and -10:00 agrees with it.
  const far = await syntheticRun({ dettText: { offsetMinutes: -600 } });
  assert.deepEqual(ids(await check(far, { ...pairWith(far.run.dettTrace), expectUtcOffset: -600 })), ['utc-offset:fail']);
  assert.deepEqual(ids(await check(far, { ...pairWith(far.run.dettTrace), expectUtcOffset: -540 })), ['utc-offset:fail', 'utc-offset-expected:fail']);
  await assert.rejects(checkTraces({ runDir: s.run.runDir, expectUtcOffset: 900 }), RangeError);
});

test('T-024.4: a trace with no events or calls, or none within the capture, fails; one beyond the tolerance warns', async () => {
  const span = 1_917_000;
  const tolerance = TRACE_CHECK_TOLERANCE_S * 1_000_000;
  const s = await syntheticRun({ dett: false });
  const t0Us = s.run.t0Us;
  const dett = (offsetsUs) => injectedDettSource({ isOverflowed: false, startIndex: 0, messageCount: offsetsUs.length, events: offsetsUs.map((us, index) => ({ index, eventType: 25, evtSubType: 0, threadID: 1, callChainID: 1, epochUs: t0Us + BigInt(us) })) });
  const visa = (offsetsUs) => injectedVisaSource(syntheticVisaCalls(t0Us, { offsetsUs }));
  const cases = [
    [{ dett: dett([]) }, ['dett-no-events:fail', 'dett-txt-missing:warn']],
    [{ visa: visa([]) }, ['iotrace-no-calls:fail']],
    [{ dett: dett([span + 1, 5_000_000]) }, ['dett-no-overlap:fail', 'dett-txt-missing:warn']],
    [{ dett: dett([-5_000_000, -1]) }, ['dett-no-overlap:fail', 'dett-txt-missing:warn']],
    [{ visa: visa([-9_000_000, -3_000_000]) }, ['iotrace-no-overlap:fail']],
    [{ dett: dett([-tolerance - 1, 0]) }, ['dett-before-start:warn', 'dett-txt-missing:warn']],
    [{ dett: dett([0, span + tolerance + 1]) }, ['dett-after-stop:warn', 'dett-txt-missing:warn']],
    [{ visa: visa([-tolerance - 1, span + tolerance + 1]) }, ['iotrace-before-start:warn', 'iotrace-after-stop:warn']],
    // Exactly at the tolerance, and an instant at each end of the capture, is within it.
    [{ dett: dett([-tolerance, span + tolerance]), visa: visa([0, span]) }, ['dett-txt-missing:warn']],
  ];
  for (const [options, expected] of cases) {
    const result = await check(s, options);
    assert.deepEqual(ids(result), expected, JSON.stringify(result.findings));
    // Conversion accepts each of them: the check is stricter for traces it cannot review.
    await convertRun({ runDir: s.run.runDir, stationRoot: s.station, ...options });
  }
  const late = await check(s, { dett: dett([-3_250_000, 1]) });
  assert.match(late.findings[0].message, /starts 3\.25 s before the capture start, more than the 2 s tolerance/);
  assert.deepEqual(late.dett, { events: 2, firstS: -3.25, lastS: 0.000001 });
});

test('T-027: each end of a trace keeps its exact instant when only a stamp elsewhere is not whole nanoseconds', async () => {
  const s = await syntheticRun({ dett: false });
  const t0Ns = s.run.t0Us * 1000n;
  // A .det time stamp: decimal seconds since 1904; `extra` digits beyond the ninth make it inexact.
  const stamp = (offsetNs, extra = '') => {
    const ns = t0Ns + offsetNs;
    const labviewNs = ns + 2_082_844_800n * 1_000_000_000n;
    const timeStamp = `${labviewNs / 1_000_000_000n}.${(labviewNs % 1_000_000_000n).toString().padStart(9, '0')}${extra}`;
    return { timeStamp, epochUs: ns / 1000n };
  };
  const instants = async (stamps) => (await traceCheckDetails({
    runDir: s.run.runDir,
    ...pairWith({
      isOverflowed: false, startIndex: 0, messageCount: stamps.length,
      events: stamps.map((item, index) => ({ index, eventType: 25, evtSubType: 0, threadID: 1, callChainID: 1, ...item })),
    }),
  })).instants.dett;
  const [at2, at4] = [t0Ns + 2_000_000_000n, t0Ns + 4_000_000_000n];
  // +3.0000000001 s lies between the ends, so neither end is in doubt.
  assert.deepEqual(await instants([stamp(2_000_000_000n), stamp(3_000_000_000n, '1'), stamp(4_000_000_000n)]), { firstNs: at2, lastNs: at4 });
  // An inexact stamp in an end's own microsecond may be that end, so that end alone is unknown.
  assert.deepEqual(await instants([stamp(2_000_000_000n), stamp(2_000_000_000n, '1'), stamp(4_000_000_000n)]), { firstNs: null, lastNs: at4 });
  assert.deepEqual(await instants([stamp(2_000_000_000n), stamp(4_000_000_000n), stamp(4_000_000_000n, '1')]), { firstNs: at2, lastNs: null });
  assert.deepEqual(await instants([stamp(2_000_000_000n, '1')]), { firstNs: null, lastNs: null });
});

test('T-024.4: an export of exactly 1000 calls that starts after the tolerance warns that earlier calls were dropped', async () => {
  const s = await syntheticRun({ dett: false }, async ({ run }) => {
    const capture = JSON.parse(await readFile(join(run.runDir, 'capture.json'), 'utf8'));
    capture.durationMs = 60_000;
    await writeFile(join(run.runDir, 'capture.json'), JSON.stringify(capture));
  });
  const tolerance = TRACE_CHECK_TOLERANCE_S * 1_000_000;
  const visa = (count, firstUs) => ({ visa: injectedVisaSource(syntheticVisaCalls(s.run.t0Us, { offsetsUs: Array.from({ length: count }, (_, i) => firstUs + i * 10_000) })) });
  const full = await check(s, visa(1000, tolerance + 1));
  assert.deepEqual(ids(full), ['iotrace-history-depth:warn']);
  assert.equal(full.findings[0].reason, null);
  assert.match(full.findings[0].message, /exactly 1000 calls/);
  assert.match(full.findings[0].fix, /Call history depth/);
  assert.equal(full.ioTrace.calls, 1000);
  // Another count, or a first call within the tolerance, is no sign of a full history.
  for (const [count, firstUs] of [[999, tolerance + 1], [1001, tolerance + 1], [1000, tolerance], [1000, 0]]) {
    assert.deepEqual(ids(await check(s, visa(count, firstUs))), [], `${count} calls from ${firstUs} µs`);
  }
});

test('T-024.4: a capture.json without a duration warns that the timing was not checked', async () => {
  const s = await syntheticRun({}, async ({ run }) => {
    const capture = JSON.parse(await readFile(join(run.runDir, 'capture.json'), 'utf8'));
    delete capture.durationMs;
    await writeFile(join(run.runDir, 'capture.json'), JSON.stringify(capture));
  });
  const result = await check(s, { dett: injectedDettSource({ ...s.run.dettTrace, events: s.run.dettTrace.events.map((e, i) => ({ ...e, epochUs: e.epochUs + BigInt(i === 0 ? -3_000_000 : 0) })) }) });
  assert.equal(result.capture.spanS, null);
  assert.ok(ids(result).includes('capture-span:warn'), ids(result).join());
  assert.ok(!ids(result).some((id) => /before-start|after-stop|overlap/.test(id)), 'no timing finding without a span');
});

test('T-024.1: a Uniform group refused for the run\'s own samples is not a trace finding', async () => {
  const s = await syntheticRun({ resources: { atMs: [-30 * 86_400_000, 0, 30 * 86_400_000] } });
  assert.equal(await refusedCode(convertRun({ runDir: s.run.runDir, stationRoot: s.station, ...pairWith(s.run.dettTrace) })), 'uniform-limit');
  assert.deepEqual(ids(await check(s, pairWith(s.run.dettTrace))), ['dett-txt-missing:warn']);
});

test('T-024: a folder that is not a finished LBA run is refused without naming its path or content', async () => {
  const s = await syntheticRun();
  const refused = async (runDir, code, pattern) => {
    await assert.rejects(checkTraces({ runDir }), (error) => {
      assert.ok(error instanceof ConvertRefusal, String(error));
      assert.equal(error.code, code);
      assert.match(error.message, pattern);
      assert.ok(!error.message.includes(work.dir), 'no path');
      return true;
    });
  };
  const notRun = join(s.parent, 'captures', 'not-a-run');
  await mkdir(notRun);
  await refused(notRun, 'bad-run-folder', /^the folder is not an LBA run folder \(run-<uuid>\)$/);
  await refused(join(s.parent, 'captures', `run-${randomUUID()}`), 'bad-run-folder', /^the run folder is not a folder$/);
  const capture = join(s.run.runDir, 'capture.json');
  const text = await readFile(capture, 'utf8');
  await rm(capture);
  await refused(s.run.runDir, 'bad-run-folder', /^the run folder has no capture\.json$/);
  await writeFile(capture, '{"invented": ');
  await refused(s.run.runDir, 'bad-json', /^the run's capture\.json was refused \(bad-json\)$/);
  await writeFile(capture, text);
});

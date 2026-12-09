// The child of the DRS-REQ-027 limit-inventory test (test/draft-findings.test.mjs). It calls every exported entry
// point that takes a byte limit, verification budget, record or row limit, MiB value or reader options with each
// value that is not a valid limit, and with the valid edges, counting the node:fs calls each makes. It writes one
// NDJSON line before and one after each case, synchronously, so a case that aborts the process (a fractional read
// length reaching node:fs aborts Node.js) is seen as the last one started. Cases named in DRS_SKIP are left out.

import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
// Namespaces, so an export that a module lacks fails its own cases (TypeError), not the whole run.
import * as cliModule from '../../bin/drs-convert.mjs';
import * as boundedRead from '../../src/bounded-read.mjs';
import * as convertModule from '../../src/convert.mjs';
import * as dett from '../../src/dett.mjs';
import * as drafts from '../../src/draft-findings.mjs';
import * as textExports from '../../src/text-exports.mjs';
import * as traceCheck from '../../src/trace-check.mjs';
import * as uniform from '../../src/uniform.mjs';

const { main: drsConvert } = cliModule;
const { mibAsBytes, readBounded, wholeBytes } = boundedRead;
const {
  convertRun, detFileDettSource, injectedDettSource, inspectTraces, runSourceDigest, sourceDigestBudget, traceUniformLimit,
} = convertModule;
const { dettLimits, dettOptions, readDett, readDettFile } = dett;
const { draftFindings } = drafts;
const { ioTraceExportSource, parseDettText, readDettText, readTextExport } = textExports;
const { checkTraces, traceCheckDetails } = traceCheck;
const { uniformGrid, uniformGroup } = uniform;
const { writeSync } = fsSync;
let calls = 0;
const count = (target, names) => {
  for (const name of names) {
    const real = target[name];
    if (typeof real !== 'function') continue;
    target[name] = Object.assign(function counted(...args) {
      calls += 1;
      return real.apply(this, args);
    }, real);
  }
};
count(fsp, ['open', 'readFile', 'stat', 'lstat', 'readdir', 'realpath', 'opendir', 'access']);
count(fsSync, [
  'existsSync', 'statSync', 'lstatSync', 'readdirSync', 'openSync', 'readFileSync', 'realpathSync', 'opendirSync', 'accessSync',
  'open', 'stat', 'lstat', 'readdir', 'readFile',
]);
syncBuiltinESMExports();

const MIB = 1024 * 1024;
const { DRS_RUN: runDir, DRS_ROOT: stationRoot, DRS_FILES: files, DRS_XML: xml } = process.env;
const xmlBytes = Number(process.env.DRS_XML_BYTES);
const startMs = Number(process.env.DRS_START_MS);
const skip = new Set(JSON.parse(process.env.DRS_SKIP ?? '[]'));
const t0Ns = BigInt(process.env.DRS_T0_NS);
const det = join(files, 'invented-trace.det');
const txt = 'invented-trace.txt';

// The values that are not limits. A byte cap or row limit may be 0; a budget, a MiB value and a record limit may not.
const BYTES = [['fractional', 1.5], ['NaN', Number.NaN], ['Infinity', Infinity], ['negative', -1]];
const POSITIVE_BYTES = [...BYTES, ['zero', 0]];
const ROWS = BYTES;
const RECORDS = [...BYTES, ['zero', 0]];
const MIBS = [
  ['under one byte', 0.5 / MIB], ['NaN', Number.NaN], ['Infinity', Infinity], ['negative', -1], ['zero', 0], ['too many bytes', 1e308],
];
const CLI_MIBS = [
  ['under one byte', '0.0000001'], ['NaN', 'NaN'], ['Infinity', 'Infinity'], ['negative', '-1'], ['zero', '0'],
  ['too many bytes', `1${'0'.repeat(20)}`],
];
const CLI_RECORDS = [['fractional', '1.5'], ['NaN', 'NaN'], ['Infinity', 'Infinity'], ['negative', '-1'], ['zero', '0']];

const cases = [];
/** One export's parameter: each value of `values` must be refused (`refusal`); each of `valid` must not be. */
function entry(exportName, param, values, call, valid = [], refusal = 'RangeError') {
  for (const [label, value] of values) cases.push({ name: `${exportName} ${param}: ${label}`, expect: refusal, run: () => call(value) });
  for (const [label, run, io = false] of valid) cases.push({ name: `${exportName} ${param}: ${label}`, expect: 'valid', io, run });
}
function dettEntry(exportName, call, valid = []) {
  entry(exportName, 'dettMaxMib', MIBS, (value) => call({ dettMaxMib: value }), valid);
  entry(exportName, 'dettMaxRecords', RECORDS, (value) => call({ dettMaxRecords: value }));
}

const tooLarge = () => new Error('over the limit');
const sink = { write: () => true };
const cli = (args) => drsConvert(args, { stdout: sink, stderr: sink }).then((exit) => ({ exit }));
const convert = (options) => convertRun({ runDir, stationRoot, ...options });
const declared = (readLimits) => Object.assign(async () => null, { readLimits });
const noDett = injectedDettSource(null);
const traceInputs = { runPath: runDir, t0Ns, captureUtcOffset: 60, stopUtcOffset: 60 };
const grid = (maxBytes) => ({ t0Ns, resources: null, gpu: null, dett: null, visa: null, maxBytes });
const uniformInputs = (uniformMaxMib) => ({
  runPath: runDir, capture: { capture: { startMs }, meta: {} }, traces: { dettSource: null, visaSource: null }, uniformMaxMib,
});

entry('bounded-read wholeBytes', 'value', BYTES, (value) => wholeBytes(value, 'value'), [['0', () => wholeBytes(0, 'value')]]);
entry('bounded-read wholeBytes', 'value with min 1', [['zero', 0]], (value) => wholeBytes(value, 'value', 1));
entry('bounded-read mibAsBytes', 'value', MIBS, (value) => mibAsBytes(value, 'value'), [['one byte', () => mibAsBytes(1 / MIB, 'value')]]);
entry('bounded-read readBounded', 'maxBytes', BYTES, (value) => readBounded(xml, value, { tooLarge }), [
  ['0 for an empty file', () => readBounded(join(files, 'empty.bin'), 0, { tooLarge }), true],
  ['the exact size', () => readBounded(xml, xmlBytes, { tooLarge }), true],
]);
entry('text-exports readTextExport', 'maxBytes', BYTES, (value) => readTextExport(xml, { maxBytes: value }), [
  ['the exact size', () => readTextExport(xml, { maxBytes: xmlBytes }), true],
]);
entry('text-exports readDettText', 'maxBytes', BYTES, (value) => readDettText(files, txt, { maxBytes: value }));
entry('text-exports readDettText', 'maxRows', ROWS, (value) => readDettText(files, txt, { maxRows: value }), [
  ['0', () => readDettText(files, txt, { maxRows: 0 }), true],
]);
entry('text-exports parseDettText', 'maxRows', ROWS, (value) => parseDettText('', txt, { maxRows: value }), [
  ['0', () => parseDettText('', txt, { maxRows: 0 })],
]);
entry('text-exports ioTraceExportSource', 'maxBytes', BYTES, (value) => ioTraceExportSource({ maxBytes: value }), [
  ['0', () => ioTraceExportSource({ maxBytes: 0 })],
]);
dettEntry('dett dettLimits', (limits) => dettLimits(limits), [['one byte', () => dettLimits({ dettMaxMib: 1 / MIB })]]);
dettEntry('dett dettOptions', (limits) => dettOptions(limits), [['one byte', () => dettOptions({ dettMaxMib: 1 / MIB })]]);
dettEntry('dett readDett', (limits) => readDett(Buffer.alloc(64, 1), limits));
dettEntry('dett readDettFile', (limits) => readDettFile(det, limits), [['the exact size', () => readDettFile(det, { dettMaxMib: 64 / MIB }), true]]);
dettEntry('convert detFileDettSource', (limits) => detFileDettSource(limits), [['one byte', () => detFileDettSource({ dettMaxMib: 1 / MIB })]]);
entry('convert sourceDigestBudget', 'maxMib', MIBS, (value) => sourceDigestBudget(value), [['one byte', () => sourceDigestBudget(1 / MIB)]]);
for (const kind of ['det', 'txt', 'xml', 'csv']) {
  entry('convert runSourceDigest', `readLimits.${kind}`, BYTES, (value) => runSourceDigest(runDir, { [kind]: value }), [
    ['a cap of 0', () => runSourceDigest(runDir, { [kind]: 0 }), true],
  ]);
}
entry('convert runSourceDigest', 'maxBytes', POSITIVE_BYTES, (value) => runSourceDigest(runDir, {}, { maxBytes: value }), [
  ['16 MiB', () => runSourceDigest(runDir, {}, { maxBytes: 16 * MIB }), true],
]);
dettEntry('convert inspectTraces', (limits) => inspectTraces({ ...traceInputs, dettLimits: limits }), [
  ['1 MiB', () => inspectTraces({ ...traceInputs, dettLimits: { dettMaxMib: 1 } }), true],
]);
dettEntry('convert inspectTraces with an injected DETT source', (limits) => inspectTraces({ ...traceInputs, dett: noDett, dettLimits: limits }));
entry('convert traceUniformLimit', 'uniformMaxMib', MIBS, (value) => traceUniformLimit(uniformInputs(value)), [
  ['one byte', () => traceUniformLimit(uniformInputs(1 / MIB)), true],
]);
dettEntry('convert convertRun dettLimits', (limits) => convert({ dettLimits: limits }));
dettEntry('convert convertRun dettLimits with an injected DETT source', (limits) => convert({ dett: noDett, dettLimits: limits }));
entry('convert convertRun', 'uniformMaxMib', MIBS, (value) => convert({ uniformMaxMib: value }));
entry('convert convertRun', 'digestMaxMib', MIBS, (value) => convert({ digestMaxMib: value }));
entry('convert convertRun', 'dett.readLimits.det', BYTES, (value) => convert({ dett: declared({ det: value }) }));
entry('convert convertRun', 'visa.readLimits.xml', BYTES, (value) => convert({ visa: declared({ xml: value }) }), [
  ['a cap of 0', () => convert({ visa: declared({ xml: 0, csv: 0 }) }), true],
]);
entry('convert convertRun', 'visa.readLimits.csv', BYTES, (value) => convert({ visa: declared({ csv: value }) }));
entry('uniform uniformGrid', 'maxBytes', POSITIVE_BYTES, (value) => uniformGrid(grid(value)), [['1', () => uniformGrid(grid(1))]]);
entry('uniform uniformGroup', 'maxBytes', POSITIVE_BYTES, (value) => uniformGroup(grid(value)), [['1', () => uniformGroup(grid(1))]]);
dettEntry('trace-check checkTraces', (limits) => checkTraces({ runDir, dettLimits: limits }), [
  ['1 MiB', () => checkTraces({ runDir, dettLimits: { dettMaxMib: 1 } }), true],
]);
dettEntry('trace-check checkTraces with an injected DETT source', (limits) => checkTraces({ runDir, dett: noDett, dettLimits: limits }));
dettEntry('trace-check traceCheckDetails', (limits) => traceCheckDetails({ runDir, dettLimits: limits }));
dettEntry('trace-check traceCheckDetails with an injected DETT source', (limits) => traceCheckDetails({ runDir, dett: noDett, dettLimits: limits }));
entry('draft-findings draftFindings', 'digestMaxMib', MIBS, (value) => draftFindings({ runFolder: runDir, stationRoot, digestMaxMib: value }), [
  ['one byte', () => draftFindings({ runFolder: runDir, stationRoot, digestMaxMib: 1 / MIB }), true],
]);
const runArgs = [runDir, '--station-root', stationRoot];
entry('bin/drs-convert main', '--dett-max-mib', CLI_MIBS, (value) => cli([...runArgs, `--dett-max-mib=${value}`]), [], 'exit 2');
entry('bin/drs-convert main', '--dett-max-records', CLI_RECORDS, (value) => cli([...runArgs, `--dett-max-records=${value}`]), [], 'exit 2');
entry('bin/drs-convert main', '--uniform-max-mib', CLI_MIBS, (value) => cli([...runArgs, `--uniform-max-mib=${value}`]), [], 'exit 2');
entry('bin/drs-convert main --read-det', '--dett-max-mib', CLI_MIBS, (value) => cli(['--read-det', det, `--dett-max-mib=${value}`]), [
  ['one byte', () => cli(['--read-det', det, '--dett-max-mib=0.00000095367431640625']), true],
], 'exit 2');
entry('bin/drs-convert main --read-det', '--dett-max-records', CLI_RECORDS, (value) => cli(['--read-det', det, `--dett-max-records=${value}`]), [], 'exit 2');

const line = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
const outcomeOf = (value) => (value !== null && typeof value === 'object' && 'exit' in value ? `exit ${value.exit}` : 'resolved');
const failureOf = (error) => (error instanceof RangeError ? 'RangeError' : `${error?.name ?? 'thrown'} ${error?.code ?? ''}`.trim());
line({ total: cases.length });
for (const { name, expect, io = false, run } of cases) {
  if (skip.has(name)) continue;
  line({ start: name, expect, io });
  calls = 0;
  let outcome;
  try {
    outcome = outcomeOf(await run());
  } catch (error) {
    outcome = failureOf(error);
  }
  line({ name, expect, io, outcome, fsCalls: calls });
}

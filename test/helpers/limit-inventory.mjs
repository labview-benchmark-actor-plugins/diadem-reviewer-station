// The child of the DRS-REQ-027 limit-inventory test (test/draft-findings.test.mjs). It calls every exported entry
// point that takes a byte limit, verification budget, record or row limit, MiB value or reader options with each
// value that is not a valid limit, and with valid edges whose exact outcome it states: a result of a given shape, a
// given refusal (error name and code) or a given exit code of drs-convert. A limit held by an options object is also
// given in each other form a property can take: a getter on a class prototype, a property inherited from a plain
// object, a non-enumerable own property, and an own getter that gives a valid value once and an invalid one
// afterwards; the getters' reads are counted, and each must be read once.
//
// What is counted as a file-system call, per case: a call of any function that is a data property of the node:fs
// module object (its synchronous, callback and stream functions, and functions hung on them such as
// realpathSync.native), of the node:fs/promises object (which is fs.promises) or of a FileHandle (each method of its
// prototype with a string key, Symbol.asyncDispose, and its own close, wrapped on each handle that a counted function
// resolves to). Each is replaced by a counting wrapper before any case runs,
// and syncBuiltinESMExports() gives the wrappers to the modules' named imports. Class constructors (Stats, Dirent,
// Dir, ReadStream, WriteStream and the like) and accessors are not wrapped, and calls Node.js makes below these
// functions are not counted. The first line lists every wrapped name. It writes one NDJSON line before and one after
// each case, synchronously, so a case that aborts the process (a fractional read length reaching node:fs aborts
// Node.js) is seen as the last one started. Cases named in DRS_SKIP are left out.

import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
const { readFileSync, writeSync } = fsSync;

const MIB = 1024 * 1024;
const { DRS_RUN: runDir, DRS_ROOT: stationRoot, DRS_FILES: files, DRS_XML: xml, DRS_JUNK_RUN: junkDir, DRS_JUNK_ROOT: junkRoot } = process.env;
const xmlBytes = Number(process.env.DRS_XML_BYTES);
const startMs = Number(process.env.DRS_START_MS);
const skip = new Set(JSON.parse(process.env.DRS_SKIP ?? '[]'));
const t0Ns = BigInt(process.env.DRS_T0_NS);
const junkT0Ns = BigInt(process.env.DRS_JUNK_T0_NS);
const det = join(files, 'invented-trace.det');
const txt = 'invented-trace.txt';
const junkBytes = Buffer.alloc(64, 1);

// Read before anything is counted: what the valid edges' outcomes are compared with.
const xmlChars = readFileSync(xml, 'utf8').replace(/^\uFEFF/, '').length;
const txtText = readFileSync(join(files, txt), 'utf8');
const knownDigests = [];
for (const [label, limits] of [['default', {}], ['det 0', { det: 0 }], ['txt 0', { txt: 0 }], ['xml 0', { xml: 0 }], ['csv 0', { csv: 0 }]]) {
  knownDigests.push([`run ${label}`, await runSourceDigest(runDir, limits)], [`junk ${label}`, await runSourceDigest(junkDir, limits)]);
}
/** A source digest as the names of the known digests it equals, so a cap applied or lost shows. */
const digestNamed = (digest) => `resolved digest ${knownDigests.filter(([, known]) => known === digest).map(([label]) => label).sort().join(', ') || 'unknown'}`;

// The counter (see the header). The FileHandle prototype is taken from a handle opened and closed before it.
let calls = 0;
let called = new Set();
const measured = [];
const isClass = (key) => /^[A-Z]/.test(key);
function counting(label, real, listed = true) {
  const counted = function counted(...args) {
    calls += 1;
    called.add(label);
    const result = real.apply(this, args);
    return result instanceof Promise ? result.then(handleCounted) : result;
  };
  for (const key of Reflect.ownKeys(real)) {
    if (['length', 'name', 'prototype'].includes(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(real, key);
    if (typeof key === 'string' && !isClass(key) && typeof descriptor.value === 'function') {
      descriptor.value = counting(`${label}.${key}`, descriptor.value);
    }
    Object.defineProperty(counted, key, descriptor);
  }
  if (listed) measured.push(label);
  return counted;
}
function countAll(target, prefix, keys) {
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (descriptor === undefined || typeof descriptor.value !== 'function' || (typeof key === 'string' && isClass(key)) || key === 'constructor') continue;
    const label = typeof key === 'string' ? `${prefix}.${key}` : `${prefix}[${key.description}]`;
    Object.defineProperty(target, key, { ...descriptor, value: counting(label, descriptor.value) });
  }
}
const probe = await fsp.open(fileURLToPath(import.meta.url), 'r');
const fileHandlePrototype = Object.getPrototypeOf(probe);
// A FileHandle's close is its own property, not the prototype's: each handle node:fs/promises gives has it counted.
const handleOwn = Reflect.ownKeys(probe).filter((key) => typeof key === 'string' && !isClass(key) && typeof probe[key] === 'function');
await probe.close();
function handleCounted(value) {
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === fileHandlePrototype) {
    for (const key of handleOwn) value[key] = counting(`FileHandle.${key}`, value[key], false);
  }
  return value;
}
countAll(fsSync, 'fs', Object.getOwnPropertyNames(fsSync));
countAll(fsp, 'fs/promises', Object.getOwnPropertyNames(fsp));
countAll(fileHandlePrototype, 'FileHandle', [...Object.getOwnPropertyNames(fileHandlePrototype), Symbol.asyncDispose]);
measured.push(...handleOwn.map((key) => `FileHandle.${key}`));
syncBuiltinESMExports();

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
// A record count is decimal digits with at most a fraction of zeros; a fraction that rounding would drop is refused.
const CLI_RECORDS = [
  ['fractional', '1.5'], ['NaN', 'NaN'], ['Infinity', 'Infinity'], ['negative', '-1'], ['zero', '0'],
  ['a fraction a number would round away', '1.0000000000000001'], ['a fraction past the largest safe integer', '9007199254740991.1'],
  ['past the largest safe integer', '9007199254740992'], ['zero with a fraction of zeros', '0.0'], ['a bare point', '1.'],
  ['an exponent', '1e3'], ['a sign', '+1'], ['hexadecimal', '0x10'],
];

const cases = [];
/**
 * One export's parameter: each value of `values` must be refused (`refusal`) with no file-system call. Each valid
 * edge [label, run, expect, io, fsNames] must give exactly `expect`, with a file-system call when `io` (else none) and,
 * when `fsNames` is given, exactly those functions called.
 */
function entry(exportName, param, values, call, valid = [], refusal = 'RangeError') {
  for (const [label, value] of values) cases.push({ exportName, name: `${exportName} ${param}: ${label}`, expect: refusal, run: () => call(value) });
  for (const [label, run, expect, io = false, fsNames] of valid) {
    cases.push({ exportName, name: `${exportName} ${param}: ${label}`, valid: true, expect, io, fsNames, run });
  }
}

let gets = 0;
// The forms a limit can take in an options object besides an own enumerable data property; each getter read counts.
const FORMS = [
  ['as a class getter', (key, value) => {
    class Options {
      get [key]() {
        gets += 1;
        return value;
      }
    }
    return new Options();
  }, 1],
  ['inherited', (key, value) => Object.create({ [key]: value }), 0],
  ['non-enumerable', (key, value) => Object.defineProperty({}, key, { value, enumerable: false, writable: true, configurable: true }), 0],
];
function changing(key, first, then) {
  let reads = 0;
  return Object.defineProperty({}, key, {
    enumerable: true,
    configurable: true,
    get() {
      gets += 1;
      reads += 1;
      return reads === 1 ? first : then;
    },
  });
}
/**
 * The limit `key` of an options object in each form: `call(holder)` passes the object that holds it. Each value of
 * `values` is refused as by `entry`; the valid value { label, value, expect, io, fsNames } gives exactly `expect`;
 * and a getter that gives the valid value and then NaN gives the valid value's outcome. Getters are read once.
 */
function forms(exportName, key, values, call, valid, refusal = 'RangeError') {
  for (const [form, make, expectGets] of FORMS) {
    for (const [label, value] of values) {
      cases.push({ exportName, name: `${exportName} ${key} ${form}: ${label}`, expect: refusal, expectGets, run: () => call(make(key, value)) });
    }
    cases.push({
      exportName, name: `${exportName} ${key} ${form}: ${valid.label}`, valid: true, expect: valid.expect, io: valid.io ?? false,
      fsNames: valid.fsNames, expectGets, run: () => call(make(key, valid.value)),
    });
  }
  cases.push({
    exportName, name: `${exportName} ${key} as a getter that gives ${valid.label}, then NaN`, valid: true, expect: valid.expect,
    io: valid.io ?? false, fsNames: valid.fsNames, expectGets: 1, run: () => call(changing(key, valid.value, Number.NaN)),
  });
}
function dettEntry(exportName, call, valid = []) {
  entry(exportName, 'dettMaxMib', MIBS, (value) => call({ dettMaxMib: value }), valid);
  entry(exportName, 'dettMaxRecords', RECORDS, (value) => call({ dettMaxRecords: value }));
}
/** The DETT options as forms: `mib` and `records` are the valid values' { label, value, expect, io, fsNames }. */
function dettForms(exportName, call, mib, records) {
  forms(exportName, 'dettMaxMib', MIBS, call, { label: 'one byte', value: 1 / MIB, ...mib });
  forms(exportName, 'dettMaxRecords', RECORDS, call, { label: '7', value: 7, ...records });
}

const tooLarge = () => new Error('over the limit');
const sink = { write: () => true };
/** drs-convert's exit code and, for a refusal, the refusal code its message gives, the fixtures' paths left out. */
const fixtures = dirname(files);
async function cli(args) {
  let errors = '';
  const exit = await drsConvert(args, { stdout: sink, stderr: { write: (text) => { errors += text; return true; } } });
  const message = errors.split(fixtures).join('');
  return { exit, detail: exit === 1 ? (/\b(?:limit|bad)-[a-z]+\b/.exec(message)?.[0] ?? 'no code') : '' };
}
const convert = (options) => convertRun({ runDir, stationRoot, ...options });
const declared = (readLimits) => Object.assign(async () => null, { readLimits });
const noDett = injectedDettSource(null);
const traceInputs = { runPath: runDir, t0Ns, captureUtcOffset: 60, stopUtcOffset: 60 };
const junkTraceInputs = { runPath: junkDir, t0Ns: junkT0Ns, captureUtcOffset: 60, stopUtcOffset: 60 };
const gridBase = { t0Ns, resources: null, gpu: null, dett: null, visa: null };
const grid = (maxBytes) => ({ ...gridBase, maxBytes });
const uniformBase = { runPath: runDir, capture: { capture: { startMs }, meta: {} }, traces: { dettSource: null, visaSource: null } };
const uniformInputs = (uniformMaxMib) => ({ ...uniformBase, uniformMaxMib });
/** An injected DETT decoder that gives back what it was given: whether its limits are frozen, and their values. */
const report = (bytes, limits) => ({ frozen: Object.isFrozen(limits), maxInputBytes: limits.maxInputBytes, maxRecords: limits.maxRecords });
const statOnly = ['fs/promises.stat'];
const defaultDett = `"maxInputBytes":${256 * MIB}`;

// ---- bounded-read ----
entry('bounded-read wholeBytes', 'value', BYTES, (value) => wholeBytes(value, 'value'), [['0', () => wholeBytes(0, 'value'), 'resolved 0']]);
entry('bounded-read wholeBytes', 'value with min 1', [['zero', 0]], (value) => wholeBytes(value, 'value', 1), [
  ['1', () => wholeBytes(1, 'value', 1), 'resolved 1'],
]);
// Only the minimums 0 and 1 exist; any other is refused before the value is looked at, valid or not.
const MINS = [['-1', -1], ['2', 2], ['fractional', 0.5], ['NaN', Number.NaN], ['Infinity', Infinity], ['a string', '1']];
entry('bounded-read wholeBytes', 'min with the value -1', MINS, (min) => wholeBytes(-1, 'value', min));
entry('bounded-read wholeBytes', 'min with the value 8', MINS, (min) => wholeBytes(8, 'value', min));
entry('bounded-read mibAsBytes', 'value', MIBS, (value) => mibAsBytes(value, 'value'), [['one byte', () => mibAsBytes(1 / MIB, 'value'), 'resolved 1']]);
entry('bounded-read readBounded', 'maxBytes', BYTES, (value) => readBounded(xml, value, { tooLarge }), [
  ['0 for an empty file', () => readBounded(join(files, 'empty.bin'), 0, { tooLarge }), 'resolved bytes(0)', true],
  ['the exact size', () => readBounded(xml, xmlBytes, { tooLarge }), `resolved bytes(${xmlBytes})`, true],
  ['one byte under the size', () => readBounded(xml, xmlBytes - 1, { tooLarge }), 'Error', true, statOnly],
]);

// ---- text-exports ----
entry('text-exports readTextExport', 'maxBytes', BYTES, (value) => readTextExport(xml, { maxBytes: value }), [
  ['the exact size', () => readTextExport(xml, { maxBytes: xmlBytes }), `resolved string(${xmlChars})`, true],
]);
forms('text-exports readTextExport', 'maxBytes', BYTES, (holder) => readTextExport(xml, holder), {
  label: 'one byte under the size', value: xmlBytes - 1, expect: 'ConvertRefusal limit-input', io: true, fsNames: statOnly,
});
entry('text-exports readDettText', 'maxBytes', BYTES, (value) => readDettText(files, txt, { maxBytes: value }));
forms('text-exports readDettText', 'maxBytes', BYTES, (holder) => readDettText(files, txt, holder), {
  label: '1', value: 1, expect: 'ConvertRefusal limit-input', io: true, fsNames: statOnly,
});
entry('text-exports readDettText', 'maxRows', ROWS, (value) => readDettText(files, txt, { maxRows: value }), [
  ['0', () => readDettText(files, txt, { maxRows: 0 }), 'resolved rows 0 of 2', true],
]);
forms('text-exports readDettText', 'maxRows', ROWS, (holder) => readDettText(files, txt, holder), {
  label: '1', value: 1, expect: 'resolved rows 1 of 2', io: true,
});
entry('text-exports parseDettText', 'maxRows', ROWS, (value) => parseDettText('', txt, { maxRows: value }), [
  ['0', () => parseDettText('', txt, { maxRows: 0 }), 'resolved rows 0 of 0'],
]);
forms('text-exports parseDettText', 'maxRows', ROWS, (holder) => parseDettText(txtText, txt, holder), {
  label: '1', value: 1, expect: 'resolved rows 1 of 2',
});
entry('text-exports ioTraceExportSource', 'maxBytes', BYTES, (value) => ioTraceExportSource({ maxBytes: value }), [
  ['0', () => ioTraceExportSource({ maxBytes: 0 }), 'resolved function, readLimits frozen {"xml":0,"csv":0}'],
]);
forms('text-exports ioTraceExportSource', 'maxBytes', BYTES, (holder) => ioTraceExportSource(holder), {
  label: '5', value: 5, expect: 'resolved function, readLimits frozen {"xml":5,"csv":5}',
});

// ---- dett ----
dettEntry('dett dettLimits', (limits) => dettLimits(limits), [
  ['one byte', () => dettLimits({ dettMaxMib: 1 / MIB }), 'resolved frozen {"maxInputBytes":1,"maxRecords":8000000}'],
]);
dettForms('dett dettLimits', (holder) => dettLimits(holder),
  { expect: 'resolved frozen {"maxInputBytes":1,"maxRecords":8000000}' }, { expect: `resolved frozen {${defaultDett},"maxRecords":7}` });
dettEntry('dett dettOptions', (limits) => dettOptions(limits), [
  ['one byte', () => dettOptions({ dettMaxMib: 1 / MIB }), 'resolved frozen {"dettMaxMib":9.5367431640625e-7}'],
]);
dettForms('dett dettOptions', (holder) => dettOptions(holder),
  { expect: 'resolved frozen {"dettMaxMib":9.5367431640625e-7}' }, { expect: 'resolved frozen {"dettMaxRecords":7}' });
dettEntry('dett readDett', (limits) => readDett(junkBytes, limits), [
  ['one byte', () => readDett(junkBytes, { dettMaxMib: 1 / MIB }), 'DettLimitError limit-input'],
  ['one byte, to an injected decoder', () => readDett(junkBytes, { dettMaxMib: 1 / MIB, reader: report }),
    'resolved {"frozen":true,"maxInputBytes":1,"maxRecords":8000000}'],
]);
dettForms('dett readDett', (holder) => readDett(junkBytes, Object.assign(holder, { reader: report })),
  { expect: 'resolved {"frozen":true,"maxInputBytes":1,"maxRecords":8000000}' },
  { expect: `resolved {"frozen":true,${defaultDett},"maxRecords":7}` });
dettEntry('dett readDettFile', (limits) => readDettFile(det, limits), [
  ['the exact size', () => readDettFile(det, { dettMaxMib: 64 / MIB }), 'NrbfError bad-header', true],
  ['one byte under the size', () => readDettFile(det, { dettMaxMib: 63 / MIB }), 'DettLimitError limit-input', true, statOnly],
]);
// The reviewer's cases: a 1-byte limit from a class getter is read once and refuses the 64-byte file before it is
// opened; NaN from it is refused with no file-system call.
dettForms('dett readDettFile', (holder) => readDettFile(det, Object.assign(holder, { reader: report })),
  { expect: 'DettLimitError limit-input', io: true, fsNames: statOnly },
  { expect: `resolved {"frozen":true,${defaultDett},"maxRecords":7}`, io: true });
dettEntry('convert detFileDettSource', (limits) => detFileDettSource(limits), [
  ['one byte', () => detFileDettSource({ dettMaxMib: 1 / MIB }), 'resolved function, readLimits frozen {"det":1}'],
]);
dettForms('convert detFileDettSource', (holder) => detFileDettSource(holder),
  { expect: 'resolved function, readLimits frozen {"det":1}' }, { expect: `resolved function, readLimits frozen {"det":${256 * MIB}}` });

// ---- convert: the source digest ----
entry('convert sourceDigestBudget', 'maxMib', MIBS, (value) => sourceDigestBudget(value), [['one byte', () => sourceDigestBudget(1 / MIB), 'resolved 1']]);
const junkDigest = (holder) => runSourceDigest(junkDir, holder).then(digestNamed);
for (const kind of ['det', 'txt', 'xml', 'csv']) {
  entry('convert runSourceDigest', `readLimits.${kind}`, BYTES, (value) => runSourceDigest(runDir, { [kind]: value }), [
    ['a cap of 0', () => runSourceDigest(junkDir, { [kind]: 0 }).then(digestNamed), `resolved digest junk ${kind} 0${kind === 'csv' ? ', junk default' : ''}`, true],
  ]);
  forms('convert runSourceDigest readLimits', kind, BYTES, junkDigest, {
    label: 'a cap of 0', value: 0, expect: `resolved digest junk ${kind} 0${kind === 'csv' ? ', junk default' : ''}`, io: true,
  });
}
entry('convert runSourceDigest', 'maxBytes', POSITIVE_BYTES, (value) => runSourceDigest(runDir, {}, { maxBytes: value }), [
  ['16 MiB', () => runSourceDigest(runDir, {}, { maxBytes: 16 * MIB }).then(digestNamed), 'resolved digest run csv 0, run default, run det 0, run txt 0', true],
]);
forms('convert runSourceDigest options', 'maxBytes', POSITIVE_BYTES, (holder) => runSourceDigest(junkDir, {}, holder).then(digestNamed), {
  label: '1', value: 1, expect: 'ConvertRefusal limit-digest', io: true,
});

// ---- convert: trace inspection, the uniform limit and conversion ----
dettEntry('convert inspectTraces', (limits) => inspectTraces({ ...traceInputs, dettLimits: limits }), [
  ['1 MiB', () => inspectTraces({ ...traceInputs, dettLimits: { dettMaxMib: 1 } }), 'resolved traces, absent dett-det, dett-txt', true],
]);
dettForms('convert inspectTraces dettLimits', (holder) => inspectTraces({ ...junkTraceInputs, dettLimits: holder }),
  { expect: 'DettLimitError limit-input', io: true }, { expect: 'NrbfError bad-header', io: true });
dettEntry('convert inspectTraces with an injected DETT source', (limits) => inspectTraces({ ...traceInputs, dett: noDett, dettLimits: limits }));
// With no .det source, the junk run's two-row DETT text export is read alone, under the record limit.
dettForms('convert inspectTraces dettLimits with an injected DETT source', (holder) => inspectTraces({ ...junkTraceInputs, dett: noDett, dettLimits: holder }),
  { expect: 'resolved traces, absent dett-det', io: true }, { expect: 'resolved traces, absent dett-det', io: true });
forms('convert inspectTraces dettLimits with an injected DETT source, one record', 'dettMaxRecords', RECORDS,
  (holder) => inspectTraces({ ...junkTraceInputs, dett: noDett, dettLimits: holder }),
  { label: '1', value: 1, expect: 'ConvertRefusal limit-records', io: true });
entry('convert traceUniformLimit', 'uniformMaxMib', MIBS, (value) => traceUniformLimit(uniformInputs(value)), [
  ['one byte', () => traceUniformLimit(uniformInputs(1 / MIB)), 'resolved null', true],
]);
forms('convert traceUniformLimit', 'uniformMaxMib', MIBS, (holder) => traceUniformLimit(Object.assign(holder, uniformBase)), {
  label: 'one byte', value: 1 / MIB, expect: 'resolved null', io: true,
});
dettEntry('convert convertRun dettLimits', (limits) => convert({ dettLimits: limits }));
const junkConvert = (options) => convertRun({ runDir: junkDir, stationRoot: junkRoot, ...options });
dettForms('convert convertRun dettLimits', (holder) => junkConvert({ dettLimits: holder }),
  { expect: 'DettLimitError limit-input', io: true }, { expect: 'NrbfError bad-header', io: true });
dettEntry('convert convertRun dettLimits with an injected DETT source', (limits) => convert({ dett: noDett, dettLimits: limits }));
// A DETT source that declares no readLimits: the 64-byte .det over a 1-byte limit is refused before any reader runs;
// the text export is then read alone, under the record limit.
dettForms('convert convertRun dettLimits with an injected DETT source', (holder) => junkConvert({ dett: noDett, dettLimits: holder }),
  { expect: 'ConvertRefusal limit-input', io: true }, { expect: 'resolved converted', io: true });
forms('convert convertRun dettLimits with an injected DETT source, one record', 'dettMaxRecords', RECORDS,
  (holder) => junkConvert({ dett: noDett, dettLimits: holder }),
  { label: '1', value: 1, expect: 'ConvertRefusal limit-records', io: true });
entry('convert convertRun', 'uniformMaxMib', MIBS, (value) => convert({ uniformMaxMib: value }));
forms('convert convertRun', 'uniformMaxMib', MIBS, (holder) => convertRun(Object.assign(holder, { runDir, stationRoot })), {
  label: 'one byte', value: 1 / MIB, expect: 'ConvertRefusal uniform-limit', io: true,
});
entry('convert convertRun', 'digestMaxMib', MIBS, (value) => convert({ digestMaxMib: value }));
forms('convert convertRun', 'digestMaxMib', MIBS, (holder) => convertRun(Object.assign(holder, { runDir, stationRoot })), {
  label: 'one byte', value: 1 / MIB, expect: 'ConvertRefusal limit-digest', io: true,
});
entry('convert convertRun', 'dett.readLimits.det', BYTES, (value) => convert({ dett: declared({ det: value }) }));
forms('convert convertRun dett.readLimits', 'det', BYTES, (holder) => junkConvert({ dett: declared(holder) }), {
  label: 'a cap of 0', value: 0, expect: 'ConvertRefusal limit-input', io: true,
});
entry('convert convertRun', 'visa.readLimits.xml', BYTES, (value) => convert({ visa: declared({ xml: value }) }), [
  ['a cap of 0', () => convert({ visa: declared({ xml: 0, csv: 0 }) }), 'ConvertRefusal limit-input', true],
]);
forms('convert convertRun visa.readLimits', 'xml', BYTES, (holder) => convert({ visa: declared(holder) }), {
  label: 'a cap of 0', value: 0, expect: 'ConvertRefusal limit-input', io: true,
});
entry('convert convertRun', 'visa.readLimits.csv', BYTES, (value) => convert({ visa: declared({ csv: value }) }));
forms('convert convertRun visa.readLimits', 'csv', BYTES, (holder) => convert({ visa: declared(holder) }), {
  label: 'a cap of 0, with no CSV export', value: 0, expect: 'resolved converted', io: true,
});

// ---- uniform ----
entry('uniform uniformGrid', 'maxBytes', POSITIVE_BYTES, (value) => uniformGrid(grid(value)), [['1', () => uniformGrid(grid(1)), 'resolved null']]);
forms('uniform uniformGrid', 'maxBytes', POSITIVE_BYTES, (holder) => uniformGrid(Object.assign(holder, gridBase)), {
  label: '1', value: 1, expect: 'resolved null',
});
entry('uniform uniformGroup', 'maxBytes', POSITIVE_BYTES, (value) => uniformGroup(grid(value)), [
  ['1', () => uniformGroup(grid(1)), 'resolved group Uniform, 0 channels'],
]);
forms('uniform uniformGroup', 'maxBytes', POSITIVE_BYTES, (holder) => uniformGroup(Object.assign(holder, gridBase)), {
  label: '1', value: 1, expect: 'resolved group Uniform, 0 channels',
});

// ---- trace-check ----
dettEntry('trace-check checkTraces', (limits) => checkTraces({ runDir, dettLimits: limits }), [
  ['1 MiB', () => checkTraces({ runDir, dettLimits: { dettMaxMib: 1 } }), 'resolved verdict pass, reasons none', true],
]);
dettForms('trace-check checkTraces dettLimits', (holder) => checkTraces({ runDir: junkDir, dettLimits: holder }),
  { expect: 'resolved verdict fail, reasons limit-input', io: true }, { expect: 'resolved verdict fail, reasons bad-header', io: true });
dettEntry('trace-check checkTraces with an injected DETT source', (limits) => checkTraces({ runDir, dett: noDett, dettLimits: limits }));
dettForms('trace-check checkTraces dettLimits with an injected DETT source', (holder) => checkTraces({ runDir: junkDir, dett: noDett, dettLimits: holder }),
  { expect: 'resolved verdict pass, reasons none', io: true }, { expect: 'resolved verdict pass, reasons none', io: true });
dettEntry('trace-check traceCheckDetails', (limits) => traceCheckDetails({ runDir, dettLimits: limits }));
dettForms('trace-check traceCheckDetails dettLimits', (holder) => traceCheckDetails({ runDir: junkDir, dettLimits: holder }),
  { expect: 'resolved verdict fail, reasons limit-input', io: true }, { expect: 'resolved verdict fail, reasons bad-header', io: true });
dettEntry('trace-check traceCheckDetails with an injected DETT source', (limits) => traceCheckDetails({ runDir, dett: noDett, dettLimits: limits }));
forms('trace-check traceCheckDetails dettLimits with an injected DETT source, one record', 'dettMaxRecords', RECORDS,
  (holder) => traceCheckDetails({ runDir: junkDir, dett: noDett, dettLimits: holder }),
  { label: '1', value: 1, expect: 'resolved verdict fail, reasons limit-records', io: true });

// ---- draft-findings ----
entry('draft-findings draftFindings', 'digestMaxMib', MIBS, (value) => draftFindings({ runFolder: runDir, stationRoot, digestMaxMib: value }), [
  ['one byte', () => draftFindings({ runFolder: runDir, stationRoot, digestMaxMib: 1 / MIB }), 'resolved code 5', true],
]);
forms('draft-findings draftFindings', 'digestMaxMib', MIBS, (holder) => draftFindings(Object.assign(holder, { runFolder: runDir, stationRoot })), {
  label: 'one byte', value: 1 / MIB, expect: 'resolved code 5', io: true,
});

// ---- bin/drs-convert ----
const runArgs = [runDir, '--station-root', stationRoot];
entry('bin/drs-convert main', '--dett-max-mib', CLI_MIBS, (value) => cli([...runArgs, `--dett-max-mib=${value}`]), [], 'exit 2');
entry('bin/drs-convert main', '--dett-max-records', CLI_RECORDS, (value) => cli([...runArgs, `--dett-max-records=${value}`]), [
  ['the largest safe integer', () => cli([...runArgs, '--dett-max-records=9007199254740991']), 'exit 0', true],
], 'exit 2');
entry('bin/drs-convert main', '--uniform-max-mib', CLI_MIBS, (value) => cli([...runArgs, `--uniform-max-mib=${value}`]), [], 'exit 2');
entry('bin/drs-convert main --read-det', '--dett-max-mib', CLI_MIBS, (value) => cli(['--read-det', det, `--dett-max-mib=${value}`]), [
  ['one byte', () => cli(['--read-det', det, '--dett-max-mib=0.00000095367431640625']), 'exit 1 limit-input', true],
], 'exit 2');
// Each accepted record count reaches the reader, which refuses the 64-byte file's header.
entry('bin/drs-convert main --read-det', '--dett-max-records', CLI_RECORDS, (value) => cli(['--read-det', det, `--dett-max-records=${value}`]), [
  ['1', () => cli(['--read-det', det, '--dett-max-records=1']), 'exit 1 bad-header', true],
  ['1.0', () => cli(['--read-det', det, '--dett-max-records=1.0']), 'exit 1 bad-header', true],
  ['the largest safe integer', () => cli(['--read-det', det, '--dett-max-records=9007199254740991']), 'exit 1 bad-header', true],
  ['the largest safe integer with a fraction of zeros', () => cli(['--read-det', det, '--dett-max-records=9007199254740991.000']), 'exit 1 bad-header', true],
], 'exit 2');

const line = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
/** A result's shape, for comparing a valid edge's outcome exactly. */
function describe(value) {
  if (value === null || ['undefined', 'number', 'bigint', 'boolean'].includes(typeof value)) return `resolved ${String(value)}`;
  if (typeof value === 'string') return value.startsWith('resolved ') ? value : `resolved string(${value.length})`;
  if (Buffer.isBuffer(value)) return `resolved bytes(${value.length})`;
  if (typeof value === 'function') {
    const { readLimits } = value;
    return `resolved function, readLimits ${Object.isFrozen(readLimits) ? 'frozen ' : ''}${JSON.stringify(readLimits)}`;
  }
  if ('exit' in value) return `exit ${value.exit}${value.detail ? ` ${value.detail}` : ''}`;
  if ('rowCount' in value) return `resolved rows ${value.rows.length} of ${value.rowCount}`;
  const check = 'check' in value ? value.check : value;
  if ('verdict' in check) {
    const reasons = [...new Set(check.findings.map(({ reason }) => reason).filter(Boolean))].sort();
    return `resolved verdict ${check.verdict}, reasons ${reasons.join(', ') || 'none'}`;
  }
  if ('absent' in value && 'dettSource' in value) return `resolved traces, absent ${value.absent.join(', ') || 'none'}`;
  if ('tdmsPath' in value) return 'resolved converted';
  if ('code' in value) return `resolved code ${value.code}`;
  if ('channels' in value) return `resolved group ${value.name}, ${value.channels.length} channels`;
  return `resolved ${Object.isFrozen(value) ? 'frozen ' : ''}${JSON.stringify(value)}`;
}
const failureOf = (error) => (error instanceof RangeError ? 'RangeError' : `${error?.name ?? 'thrown'} ${error?.code ?? ''}`.trim());
line({ total: cases.length, measured });
for (const { exportName, name, expect, valid = false, io = false, fsNames, expectGets, run } of cases) {
  if (skip.has(name)) continue;
  line({ start: name, exportName, expect, valid, io, fsNames, expectGets });
  calls = 0;
  called = new Set();
  gets = 0;
  let outcome;
  try {
    outcome = describe(await run());
  } catch (error) {
    outcome = failureOf(error);
  }
  line({ name, exportName, expect, valid, io, fsNames, expectGets, outcome, fsCalls: calls, called: [...called].sort(), gets });
}

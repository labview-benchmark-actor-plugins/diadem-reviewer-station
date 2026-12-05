// T-009 (DRS-REQ-009): the trace files of NITraces and the DETT pair (ADR-0014), and the NI I/O Trace exports, on
// synthetic runs. Criterion 5, the DETT reader limits, is in dett-limits.test.mjs.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { convertRun, ConvertRefusal, injectedDettSource, TRACE_KINDS } from '../src/convert.mjs';
import { dettTextExport, ioTraceCsvExport, ioTraceXmlExport, timeOfDayText, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { ioTraceExportSource, joinDettText, parseDettText, parseIoTraceCsv, parseIoTraceXml, readTextExport } from '../src/text-exports.mjs';
import { readTdms } from './helpers/tdms-read.mjs';
import { workDir } from './helpers/work-dir.mjs';

let work;
before(() => {
  work = workDir('nitraces');
});
after(() => work.remove());

let counter = 0;
const nextDir = () => {
  counter += 1;
  return join(work.dir, `case-${counter}`);
};

async function refusal(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ConvertRefusal, String(error));
    assert.equal(error.code, code, error.message);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

async function syntheticRun(options = {}) {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent, options);
  return { run, station: join(parent, 'station'), nitraces: join(run.runDir, 'NITraces') };
}

const convert = ({ run, station }, extra = {}) =>
  convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), ...extra });
const read = (result) => readTdms(readFileSync(result.tdmsPath));
const values = (tdms, group, channel) => tdms.groups.get(group).channels.get(channel).values;

test('T-009.1: two files of one trace kind are refused, naming them', async () => {
  for (const kind of TRACE_KINDS) {
    const s = await syntheticRun({ nitraceFiles: { [`a${kind}`]: 'x', [`B${kind.toUpperCase()}`]: 'y' } });
    await refusal(convertRun({ runDir: s.run.runDir, stationRoot: s.station }), 'two-traces', new RegExp(`two \\${kind} files: .*a\\${kind}.*B\\${kind.toUpperCase()}|two \\${kind} files: .*B\\${kind.toUpperCase()}.*a\\${kind}`));
  }
});

test('T-009.1: a .txt without its .det is refused, naming it', async () => {
  const s = await syntheticRun({ nitraceFiles: { 'invented-trace.txt': '0\t09:26:52.5005000\tInvented VI 0.vi\tInvented Event 25\t7001\t0\t\r\n' } });
  await refusal(convertRun({ runDir: s.run.runDir, stationRoot: s.station }), 'txt-without-det', /invented-trace\.txt without its \.det/);
});

test('T-009.2: a pair is refused, naming the first bad row, for a missing, renumbered, extra or 2 µs late row', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 60 } });
  const trace = s.run.dettTrace;
  const late = (k, ns) => (rows) => rows.map((f, i) => (i === k ? [f[0], timeOfDayText(trace.events[i].epochUs * 1000n + ns, 60, 7), ...f.slice(2)] : f));
  const cases = [
    [(rows) => rows.filter((_, i) => i !== 3), /row 3 \(line 4\) is numbered 4/],
    [(rows) => rows.map((f, i) => (i === 2 ? ['5', ...f.slice(1)] : f)), /row 2 \(line 3\) is numbered 5/],
    [(rows) => rows.slice(0, -1), /row 7 \(line 8\) is missing: invented-trace\.txt has 7 rows and injected 8 events/],
    [(rows) => [...rows, [String(rows.length), ...rows[rows.length - 1].slice(1)]], /row 8 \(line 9\) has no event/],
    [late(5, 2000n), /row 5 \(line 6\) has the time \S+, 2 µs from event 5 of injected/],
    [late(6, -2000n), /row 6 \(line 7\) has the time \S+, -2 µs from event 6/],
  ];
  for (const [rows, pattern] of cases) {
    await writeFile(join(s.nitraces, 'invented-trace.txt'), dettTextExport(trace, { offsetMinutes: 60, rows }));
    await refusal(convert(s), 'dett-pair', pattern);
  }
  await writeFile(join(s.nitraces, 'invented-trace.txt'), dettTextExport(trace, { offsetMinutes: 60, rows: late(5, 1000n) }));
  await convert(s);
});

test('T-009.2: the first bad row is refused whether it fails to parse or to pair', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 60 } });
  const write = (edit) => writeFile(join(s.nitraces, 'invented-trace.txt'), dettTextExport(s.run.dettTrace, { offsetMinutes: 60, rows: (rows) => rows.map((f, i) => edit[i]?.(f) ?? f) }));
  const renumber = (f) => ['7', ...f.slice(1)];
  const badTime = (f) => [f[0], '25:00:00', ...f.slice(2)];
  // A bad pairing at row 1 before a bad time at row 2.
  await write({ 1: renumber, 2: badTime });
  await refusal(convert(s), 'dett-pair', /row 1 \(line 2\) is numbered 7/);
  // A bad time at row 1 before a bad pairing at row 2.
  await write({ 1: badTime, 2: renumber });
  await refusal(convert(s), 'relative-time', /row 1 \(line 2\) has the time "25:00:00"/);
  // A bad row after the last event is refused as itself, not as an extra row.
  await writeFile(join(s.nitraces, 'invented-trace.txt'), `${dettTextExport(s.run.dettTrace, { offsetMinutes: 60 })}8\t25:00:00\tvi\tevent\t1\t0\t\r\n`);
  await refusal(convert(s), 'relative-time', /row 8 \(line 9\) has the time "25:00:00"/);
});

test('T-009.2: parsing stops at the first malformed row: 100,000 blank rows are refused at row 1 with one pending refusal', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 60 } });
  const [first] = dettTextExport(s.run.dettTrace, { offsetMinutes: 60 }).split('\r\n');
  const text = `${first}\r\n${'\r\n'.repeat(100_000)}`;
  const parsed = parseDettText(text, 'invented-trace.txt');
  assert.deepEqual([parsed.rows.length, parsed.pending.index, parsed.pending.refusal.code, parsed.rowCount], [1, 1, 'bad-export', 100_001], 'row 0 and the pending refusal of row 1, no more');
  await writeFile(join(s.nitraces, 'invented-trace.txt'), text);
  await refusal(convert(s), 'bad-export', /invented-trace\.txt row 1 \(line 2\) has 1 tab-separated fields/);
  // A renumbered row before them still wins.
  await writeFile(join(s.nitraces, 'invented-trace.txt'), `${first.replace(/^0\t/, '3\t')}\r\n${'\r\n'.repeat(100_000)}`);
  await refusal(convert(s), 'dett-pair', /row 0 \(line 1\) is numbered 3/);
  // An extra malformed row after a full export still counts every row.
  await writeFile(join(s.nitraces, 'invented-trace.txt'), `${dettTextExport(s.run.dettTrace, { offsetMinutes: 60 })}8\t${first.split('\t')[1]}\tvi\tevent\t1\t0\t\r\nbad\r\nbad\r\n`);
  await refusal(convert(s), 'dett-pair', /row 8 \(line 9\) has no event: invented-trace\.txt has 11 rows/);
  // Valid rows past the .det's events are counted, not kept: the converter asks for one more row than the events.
  const many = parseDettText(`${dettTextExport(s.run.dettTrace, { offsetMinutes: 60 })}${`${first}\r\n`.repeat(100_000)}`, 'invented-trace.txt', { maxRows: 9 });
  assert.deepEqual([many.rows.length, many.pending, many.rowCount], [9, null, 100_008]);
});

// The sizes reviewers found to abort V8 before the parsers scanned their text without splitting it or building every
// record first: they run in about a second and need no larger heap.
test('the text parsers refuse the first bad record of a huge export without building them all', async () => {
  const csvLines = 'a\n'.repeat(20_000_000);
  assert.throws(() => parseIoTraceCsv(csvLines, 'invented-capture.csv'), (e) => e instanceof ConvertRefusal && e.code === 'bad-export' && /invented-capture\.csv line 1: call 0 has 1 fields/.test(e.message));
  const newlines = '\n'.repeat(130_000_000);
  const parsed = parseDettText(newlines, 'invented-trace.txt');
  assert.deepEqual([parsed.rows.length, parsed.pending.index, parsed.rowCount], [0, 0, 130_000_000]);
  assert.throws(() => joinDettText({ events: [{ epochUs: 0n }] }, parsed, { detFile: 'injected', txtFile: 'invented-trace.txt' }), (e) => e.code === 'bad-export' && /invented-trace\.txt row 0 \(line 1\) has 1 tab-separated fields/.test(e.message));
  // One 256 MiB row of tabs, and one 256 MiB record of commas: only the first fields are taken.
  const badExport = (pattern) => (e) => e instanceof ConvertRefusal && e.code === 'bad-export' && pattern.test(e.message);
  const tabs = parseDettText('\t'.repeat(256 * 2 ** 20), 'invented-trace.txt', { maxRows: 1 });
  assert.equal(tabs.pending.refusal.code, 'bad-export');
  assert.match(tabs.pending.refusal.message, /invented-trace\.txt row 0 \(line 1\) has the number "", not a row number/);
  assert.throws(() => parseIoTraceCsv(','.repeat(256 * 2 ** 20), 'invented-capture.csv'), badExport(/invented-capture\.csv line 1: call 0 has more than 5 fields/));
});

test('a DETT row keeps every tab after its sixth in Details; a CSV record of more than 5 fields is refused', async () => {
  const row = parseDettText('0\t09:00:00.0000000\tvi\tevent\t1\t2\ta\tb\t\tc\t\r\n', 'invented-trace.txt');
  assert.deepEqual([row.pending, row.rows[0].vi, row.rows[0].event, row.rows[0].cpuId, row.rows[0].details], [null, 'vi', 'event', 2, 'a\tb\t\tc\t']);
  const s = await syntheticRun({ dett: false, iotrace: { format: 'csv', offsetMinutes: 0 } });
  const [first, second] = ioTraceCsvExport(s.run.visaCalls.slice(0, 2)).split('\r\n');
  assert.equal(parseIoTraceCsv(`${first}\r\n${second}\r\n`, 'invented-capture.csv').length, 2);
  assert.throws(() => parseIoTraceCsv(`${first}\r\n${second},\r\n`, 'invented-capture.csv'), (e) => e instanceof ConvertRefusal && e.code === 'bad-export' && /invented-capture\.csv line 2: call 1 has more than 5 fields/.test(e.message));
});

test('T-009.3: a matching pair fills VI, Event and Details of DettEvents row for row', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 60 } });
  const tdms = read(await convert(s));
  const index = values(tdms, 'DettEvents', 'Index');
  assert.deepEqual(index, s.run.dettTrace.events.map((e) => e.index));
  assert.deepEqual(values(tdms, 'DettEvents', 'VI'), index.map((k) => `Invented VI ${k % 3}.vi`));
  assert.deepEqual(values(tdms, 'DettEvents', 'Event'), index.map((k) => `Invented Event ${s.run.dettTrace.events[k].eventType}`));
  assert.deepEqual(values(tdms, 'DettEvents', 'Details'), index.map((k) => (k % 2 === 0 ? `invented detail ${k}` : '')));
  assert.deepEqual(values(tdms, 'DettEvents', 'CpuId'), index.map((k) => k % 4));
  assert.equal(tdms.properties.absent_inputs, 'iotrace-export');
});

test('T-009.4: a .det alone is converted with empty text channels, and absent_inputs names the .txt', async () => {
  const s = await syntheticRun();
  const tdms = read(await convert(s));
  assert.equal(tdms.properties.absent_inputs, 'dett-txt, iotrace-export');
  for (const channel of ['VI', 'Event', 'Details']) assert.ok(values(tdms, 'DettEvents', channel).every((v) => v === ''), channel);
  assert.ok(values(tdms, 'DettEvents', 'CpuId').every((v) => v === -1));
});

test('the NI I/O Trace XML and CSV exports fill VisaCalls; the CSV has no Type, and is used only without an XML', async () => {
  const xml = await syntheticRun({ dett: false, iotrace: { format: 'xml', offsetMinutes: 60 } });
  const csv = await syntheticRun({ dett: false, iotrace: { format: 'csv', offsetMinutes: 60 } });
  for (const [s, format] of [[xml, 'xml'], [csv, 'csv']]) {
    const tdms = read(await convert(s, { utcOffset: 60 }));
    const calls = s.run.visaCalls;
    assert.equal(tdms.groups.get('VisaCalls').properties.export_format, format);
    assert.deepEqual(values(tdms, 'VisaCalls', 'Call'), calls.map((c) => c.call), format);
    assert.deepEqual(values(tdms, 'VisaCalls', 'Type'), calls.map((c) => (format === 'xml' ? c.type : '')), format);
    for (const channel of ['StatusCode', 'ProcessId', 'ThreadId', 'StatusName']) {
      const key = channel[0].toLowerCase() + channel.slice(1);
      assert.deepEqual(values(tdms, 'VisaCalls', channel).map(String), calls.map((c) => String(c[key])), `${format} ${channel}`);
    }
    values(tdms, 'VisaCalls', 'Duration_s').forEach((d, k) => assert.ok(Math.abs(d - calls[k].durationS) < 1e-12, `${format} duration ${k}`));
    assert.deepEqual(values(tdms, 'VisaCalls', 'Time_s'), s.run.expected.VisaCalls, format);
  }
  await writeFile(join(xml.nitraces, 'invented-capture.csv'), ioTraceCsvExport(xml.run.visaCalls.slice(0, 1), { offsetMinutes: 60 }));
  const both = read(await convert(xml, { utcOffset: 60 }));
  assert.deepEqual([both.groups.get('VisaCalls').properties.export_format, values(both, 'VisaCalls', 'Call').length], ['xml', 3]);
});

test('a negative VISA status reads as a signed 32-bit code from the XML\'s hexadecimal and the CSV\'s decimal', async () => {
  for (const format of ['xml', 'csv']) {
    const s = await syntheticRun({ dett: false, iotrace: { format, offsetMinutes: 0 } });
    const failed = s.run.visaCalls.map((c) => ({ ...c, statusCode: -1073807339, statusName: 'VI_ERROR_TMO' }));
    await writeFile(join(s.nitraces, `invented-capture.${format}`), format === 'xml' ? ioTraceXmlExport(failed) : ioTraceCsvExport(failed));
    const tdms = read(await convert(s, { utcOffset: 0 }));
    assert.deepEqual(values(tdms, 'VisaCalls', 'StatusCode').map(Number), [-1073807339, -1073807339, -1073807339], format);
    assert.deepEqual(values(tdms, 'VisaCalls', 'StatusName'), ['VI_ERROR_TMO', 'VI_ERROR_TMO', 'VI_ERROR_TMO'], format);
  }
});

test('the XML parser refuses an element it does not know, a DTD, stray text and a missing attribute', async () => {
  const s = await syntheticRun({ dett: false, iotrace: { format: 'xml', offsetMinutes: 0 } });
  const good = ioTraceXmlExport(s.run.visaCalls);
  const cases = [
    [good.replace('</input>', '<invented-element />\r\n\t\t</input>'), /line 8: an element <invented-element> that the converter does not know/],
    [good.replace('<iotracelog>', '<!DOCTYPE iotracelog [<!ENTITY e "x">]>\r\n<iotracelog>'), /a DOCTYPE/],
    [good.replace('<iotracelog> ', '<iotracelog> stray'), /line 2: text in <iotracelog>/],
    [good.replace(' thread="', ' threads="'), /<call> without its thread attribute/],
    [good.replace('<parameter name="&amp;param0">', '<parameter name="&bogus;">'), /an entity the converter does not know/],
    [good.replace('</iotracelog>', ''), /<iotracelog> does not end/],
  ];
  for (const [text, pattern] of cases) {
    await writeFile(join(s.nitraces, 'invented-capture.xml'), text);
    await refusal(convert(s, { utcOffset: 0 }), 'bad-export', pattern);
  }
  await writeFile(join(s.nitraces, 'invented-capture.xml'), good.replace('<iotracelog> ', '<iotracelog> <!-- invented comment -->'));
  await convert(s, { utcOffset: 0 });
});

test('the XML parser refuses character references and literal characters outside XML 1.0\'s Char production', async () => {
  const s = await syntheticRun({ dett: false, iotrace: { format: 'xml', offsetMinutes: 0 } });
  const good = ioTraceXmlExport(s.run.visaCalls);
  const inParameter = (text) => good.replace('<parameter name="&amp;param0">', `<parameter name="&amp;param0">${text}`);
  for (const reference of ['&#xD800;', '&#xDFFF;', '&#xFFFE;', '&#xFFFF;', '&#1;', '&#x1F;', '&#x110000;']) {
    await writeFile(join(s.nitraces, 'invented-capture.xml'), inParameter(reference));
    await refusal(convert(s, { utcOffset: 0 }), 'bad-export', /line 6: an entity the converter does not know, or a reference to a character XML 1\.0 does not allow/);
  }
  await writeFile(join(s.nitraces, 'invented-capture.xml'), inParameter('valid\n&bad;'));
  await refusal(convert(s, { utcOffset: 0 }), 'bad-export', /line 7: an entity the converter does not know, or a reference to a character XML 1\.0 does not allow/);
  for (const [literal, code] of [['\u0001', 'U+0001'], ['\uffff', 'U+FFFF'], ['\u001f', 'U+001F']]) {
    await writeFile(join(s.nitraces, 'invented-capture.xml'), inParameter(literal));
    await refusal(convert(s, { utcOffset: 0 }), 'bad-export', new RegExp(`line 6: a character ${code.replace('+', '\\+')} that XML 1\\.0 does not allow`));
  }
  await writeFile(join(s.nitraces, 'invented-capture.xml'), inParameter('&#x9;&#xA;&#xD;&#x20;&#xD7FF;&#xE000;&#xFFFD;&#x10000;&#x10FFFF;\t\u{10FFFF}'));
  const tdms = readTdms(readFileSync((await convert(s, { utcOffset: 0 })).tdmsPath));
  assert.ok(tdms.groups.get('VisaCalls').channels.get('Call').values[0].includes('\t\n\r \ud7ff\ue000\ufffd\u{10000}\u{10ffff}\t\u{10ffff}'));
  // Leading zeros are allowed in any number; past them, a value over 0x10FFFF and &#0000; are refused.
  for (const reference of ['&#0000;', '&#x0000;', '&#00001114112;', '&#x0000110000;', '&#x00000000000001000000;']) {
    await writeFile(join(s.nitraces, 'invented-capture.xml'), inParameter(reference));
    await refusal(convert(s, { utcOffset: 0 }), 'bad-export', /line 6: an entity the converter does not know, or a reference to a character XML 1\.0 does not allow/);
  }
  await writeFile(join(s.nitraces, 'invented-capture.xml'), inParameter(`&#00000065;&#x0000041;&#${'0'.repeat(40)}1114111;&#x${'0'.repeat(40)}10FFFF;`));
  const padded = readTdms(readFileSync((await convert(s, { utcOffset: 0 })).tdmsPath));
  assert.ok(padded.groups.get('VisaCalls').channels.get('Call').values[0].includes('AA\u{10ffff}\u{10ffff}'));
});

test('the XML parser refuses a literal ]]>, a malformed comment and a malformed or misplaced XML declaration', async () => {
  const s = await syntheticRun({ dett: false, iotrace: { format: 'xml', offsetMinutes: 0 } });
  const good = ioTraceXmlExport(s.run.visaCalls);
  const declaration = '<?xml version="1.0" encoding="utf-8" standalone="yes"?>';
  const inParameter = (text) => good.replace('<parameter name="&amp;param0">', `<parameter name="&amp;param0">${text}`);
  const withDeclaration = (text) => good.replace(declaration, text);
  const refused = [
    [inParameter('a]]>b'), /line 6: a literal \]\]> outside a CDATA section/],
    [good.replace('<parameter name="&amp;param0">', '<parameter name="a]]>b">'), /line 6: a literal \]\]> outside a CDATA section/],
    [good.replace('<iotracelog> ', '<iotracelog> <!-- a -- b -->'), /line 2: a comment holding -- or ending in -/],
    [good.replace('<iotracelog> ', '<iotracelog> <!-- x --->'), /line 2: a comment holding -- or ending in -/],
    [withDeclaration('<?xml broken?>'), /line 1: a malformed XML declaration/],
    [withDeclaration('<?xml?>'), /line 1: a malformed XML declaration/],
    [withDeclaration('<?xml version="2.0"?>'), /line 1: a malformed XML declaration/],
    [withDeclaration('<?xml version="1.0" standalone="yes" encoding="utf-8"?>'), /line 1: a malformed XML declaration/],
    [withDeclaration('<?xml version="1.0" standalone="maybe"?>'), /line 1: a malformed XML declaration/],
    [withDeclaration('<?xml version="1.0" encoding="windows-1252"?>'), /line 1: an XML declaration naming the encoding windows-1252; the converter reads UTF-8 only/],
    [withDeclaration(` ${declaration}`), /line 1: a processing instruction other than the XML declaration at the start of the file/],
    [withDeclaration(`<!-- first -->${declaration}`), /line 1: a processing instruction other than the XML declaration/],
    [withDeclaration('<?xml-stylesheet href="x"?>'), /line 1: a processing instruction other than the XML declaration/],
    [good.replace('<iotracelog> ', `<iotracelog> ${declaration}`), /line 2: a processing instruction other than the XML declaration/],
  ];
  for (const [text, pattern] of refused) {
    await writeFile(join(s.nitraces, 'invented-capture.xml'), text);
    await refusal(convert(s, { utcOffset: 0 }), 'bad-export', pattern);
  }
  const accepted = [
    [inParameter('a]]&gt;b<![CDATA[c]]d]]>'), 'a]]>bc]]d'],
    [good.replace('<iotracelog> ', '<iotracelog> <!--> x - y --><!---->'), null],
    [withDeclaration("<?xml version='1.1' encoding='UTF-8' standalone='no' ?>"), null],
    [withDeclaration('<?xml version="1.0"?>'), null],
    [`\ufeff${good}`, null],
    [good.replace(`${declaration}\r\n`, ''), null],
  ];
  for (const [text, call] of accepted) {
    await writeFile(join(s.nitraces, 'invented-capture.xml'), text);
    const tdms = readTdms(readFileSync((await convert(s, { utcOffset: 0 })).tdmsPath));
    if (call !== null) assert.ok(values(tdms, 'VisaCalls', 'Call')[0].includes(call));
  }
});

test('the XML parser reads S, line ends and attribute values as XML 1.0 does, and refuses text or CDATA outside the root', async () => {
  const s = await syntheticRun({ dett: false, iotrace: { format: 'xml', offsetMinutes: 0 } });
  const good = ioTraceXmlExport(s.run.visaCalls);
  const parse = (text) => parseIoTraceXml(text, 'invented-capture.xml');
  const calls = parse(good);
  assert.equal(calls.length, s.run.visaCalls.length);
  assert.deepEqual(calls.map((c) => c.call), s.run.visaCalls.map((c) => c.call), 'the real-shaped export yields the same calls');
  assert.deepEqual(parse(good.replace(/\r\n/g, '\n')), calls, 'LF line ends yield identical calls');
  assert.deepEqual(parse(good.replace(/\r\n/g, '\r')), calls, 'lone CR line ends yield identical calls');

  const inParameter = (value) => good.replace('<parameter name="&amp;param0">', `<parameter name="&amp;param0">${value}`);
  assert.ok(parse(inParameter('a\r\nb\rc'))[0].call.includes('a\nb\nc'), 'CRLF and a lone CR become LF');
  assert.ok(parse(inParameter('<![CDATA[d\r\ne\rf]]>'))[0].call.includes('d\ne\nf'), 'in CDATA too');
  assert.ok(parse(inParameter('x&#13;y&#xD;z'))[0].call.includes('x\ry\rz'), 'a CR from a reference stays a CR');

  const viWrite = (description) => good.replace('description="viWrite"', `description="${description}"`);
  assert.ok(good.includes('description="viWrite"'));
  const written = (text) => parse(text).map((c) => c.call).find((c) => /^vi\sWrite/.test(c));
  assert.match(written(viWrite('vi\tWrite')), /^vi Write \(/, 'a literal tab in an attribute value is a space');
  assert.match(written(viWrite('vi\r\nWrite')), /^vi Write \(/, 'a literal CRLF in an attribute value is one space');
  assert.match(written(viWrite('vi&#9;Write')), /^vi\tWrite \(/, 'a tab from a reference stays a tab');
  assert.match(written(viWrite('vi&#10;Write')), /^vi\nWrite \(/, 'a line feed from a reference stays a line feed');

  const refused = [
    [good.replace('<iotracelog> ', '<iotracelog\u00a0>'), /line 2: a malformed <iotracelog> tag/],
    [good.replace('</iotracelog>', '<iotracelog\u00a0/>'), /a malformed <iotracelog> tag/],
    [good.replace(' thread="', '\u00a0thread="'), /a malformed <call> tag/],
    [good.replace('</input>', '</input\u00a0>'), /a malformed end tag/],
    [good.replace('</iotracelog>', '</iotracelog>\u00a0'), /text outside <iotracelog>/],
    [good.replace('<iotracelog> ', '&#32;<iotracelog> '), /line 2: text outside <iotracelog>/],
    [good.replace('</iotracelog>', '</iotracelog>&#x9;'), /text outside <iotracelog>/],
    [good.replace('<iotracelog> ', '<![CDATA[]]><iotracelog> '), /line 2: a CDATA section outside <iotracelog>/],
    [good.replace('<iotracelog> ', '<![CDATA[ ]]><iotracelog> '), /line 2: a CDATA section outside <iotracelog>/],
    [good.replace('</iotracelog>', '</iotracelog><![CDATA[x]]>'), /a CDATA section outside <iotracelog>/],
  ];
  for (const [text, pattern] of refused) assert.throws(() => parse(text), (error) => error instanceof ConvertRefusal && error.code === 'bad-export' && pattern.test(error.message), pattern.source);

  // Line numbers count CRLF, LF and a lone CR as one line end each.
  const unknown = good.replace('</input>', '<invented-element />\r\n\t\t</input>');
  for (const text of [unknown, unknown.replace(/\r\n/g, '\n'), unknown.replace(/\r\n/g, '\r')]) {
    assert.throws(() => parse(text), /invented-capture\.xml line 8: an element <invented-element>/);
  }
  await writeFile(join(s.nitraces, 'invented-capture.xml'), inParameter('a\r\nb'));
  assert.ok(values(read(await convert(s, { utcOffset: 0 })), 'VisaCalls', 'Call').some((c) => c.includes('a\nb')));
});

test('duplicate XML call children are refused before a malformed call can retain them all', () => {
  const module = JSON.stringify(new URL('../src/text-exports.mjs', import.meta.url).href);
  const script = `
    const { parseIoTraceXml } = await import(${module});
    const duplicate = '<status code="0x0" name="s"/>';
    const source = '<iotracelog><call type="t" description="d" process="0x1" thread="0x2">' +
      duplicate.repeat(300_000) + '</call></iotracelog>';
    try {
      parseIoTraceXml(source, 'x.xml');
      throw new Error('accepted duplicate status elements');
    } catch (error) {
      if (!/call 0 has 2 <status> elements; it needs one/.test(error.message)) throw error;
      console.log(error.message);
    }
  `;
  const child = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /call 0 has 2 <status> elements; it needs one/);
});

test('XML input parameters are accumulated in bounded blocks instead of retained as nodes', () => {
  const module = JSON.stringify(new URL('../src/text-exports.mjs', import.meta.url).href);
  const script = `
    const { parseIoTraceXml } = await import(${module});
    const count = 300_000;
    const parameter = '<parameter name="p"></parameter>';
    const source = '<iotracelog><call type="t" description="d" process="0x1" thread="0x2">' +
      '<status code="0x0" name="s"/><input time="12:00:00.0000">' +
      parameter.repeat(count) + '</input><output time="12:00:00.0001"/></call></iotracelog>';
    console.log(parseIoTraceXml(source, 'x.xml')[0].call.length);
  `;
  const child = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(Number(child.stdout), 2 * 300_000 + 2);
});

test('malformed field diagnostics stay bounded for large values', () => {
  const controlField = '\u0001'.repeat(90 * 2 ** 20);
  const dett = parseDettText(`${controlField}\t09:00:00.0000000\tvi\tevent\t1\t0\t`, 'invented-trace.txt');
  assert.equal(dett.pending.refusal.code, 'bad-export');
  assert.ok(dett.pending.refusal.message.length < 512);
  assert.ok(dett.pending.refusal.message.includes(`(${controlField.length} characters total)`));

  const field = 'x'.repeat(1_000_000);
  const xml = '<iotracelog><call type="t" description="d" process="0x1" thread="0x2">' +
    `<status code="${field}" name="s"/><input time="12:00:00.0000"></input><output time="12:00:00.0001"/>` +
    '</call></iotracelog>';
  assert.throws(() => parseIoTraceXml(xml, 'invented-capture.xml'), (error) => error instanceof ConvertRefusal && error.message.length < 512);
  const csv = `"call",Process ID: 0x00000001 Thread ID: 0x00000002,Start Time: 12:00:00.0000 Call Duration 00:00:00.0001,Status: ${field}\r\n`;
  assert.throws(() => parseIoTraceCsv(csv, 'invented-capture.csv'), (error) => error instanceof ConvertRefusal && error.message.length < 512);
});

test('a text export over the read limit is refused from its size with limit-input, naming it', async () => {
  const s = await syntheticRun({ dett: false, iotrace: { format: 'csv', offsetMinutes: 0 } });
  const path = join(s.nitraces, 'invented-capture.csv');
  let opened = false;
  const fs = { stat: async () => ({ size: 101 }), open: async () => { opened = true; throw new Error('opened'); } };
  await refusal(readTextExport(path, { maxBytes: 100, fs }), 'limit-input', /invented-capture\.csv: the text export is 101 bytes; the converter reads text exports of at most 100 bytes/);
  assert.equal(opened, false);
  assert.match(await readTextExport(path, { maxBytes: 100_000 }), /^"viOpen/);
});

test('a CSV status of about 1 MB that would make the status pattern backtrack is refused in well under a second', async () => {
  const s = await syntheticRun({ dett: false, nitraceFiles: {} });
  for (const status of [`Status: x${' '.repeat(1_000_000)}y`, `Status: ${'('.repeat(1_000_000)} z`]) {
    await writeFile(join(s.nitraces, 'invented-capture.csv'), `a,b,c,${status}\r\n`);
    const started = performance.now();
    await assert.rejects(ioTraceExportSource()({ nitracesDir: s.nitraces, nitraceFiles: ['invented-capture.csv'] }), (e) => e instanceof ConvertRefusal && e.code === 'bad-export' && /invented-capture\.csv line 1: call 0 is not in the layout/.test(e.message));
    assert.ok(performance.now() - started < 1000, `${status.slice(0, 12)}... took ${performance.now() - started} ms`);
  }
});

test('64 MiB CSV and XML exports of "", references, line ends, attributes, CDATA, comments or buffers are each read within a small heap', () => {
  // Each in a child with a small heap: decoding them a piece at a time built a chain of strings that ran out of it,
  // every buffer, though discarded, was kept until the end of its call, and so was every run of text that a CDATA
  // section or comment ends. The comments' runs ran out of 128 MiB, not 256 MiB.
  const N = 64 * 2 ** 20;
  const module = JSON.stringify(new URL('../src/text-exports.mjs', import.meta.url).href);
  const xml = (input, description = "'d'") => `parseIoTraceXml('<iotracelog><call type="t" description="' + ${description} + '" process="0x1" thread="0x2"><status code="0x0" name="s"/><input time="12:00:00.0000">' + ${input} + '</input><output time="12:00:00.0001"/></call></iotracelog>', 'x.xml')`;
  const parameter = (text, count) => xml(`'<parameter name="p">' + '${text}'.repeat(${count}) + '</parameter>'`);
  const buffer = '<buffer name="b" size="4">x</buffer>';
  for (const [parse, length, heapMiB = 256] of [
    [`parseIoTraceCsv('"' + '""'.repeat(${N / 2}) + '",Process ID: 0x00000001 Thread ID: 0x00000002,Start Time: 12:00:00.0000 Call Duration 00:00:00.0001,Status: 0 (ok),\\r\\n', 'x.csv')`, N / 2],
    [parameter('&amp;', Math.floor(N / 5)), Math.floor(N / 5) + 4],
    [parameter('&#65;', Math.floor(N / 5)), Math.floor(N / 5) + 4],
    [parameter('a\\r\\n', Math.floor(N / 3)), 2 * Math.floor(N / 3) + 4],
    [xml(`'${buffer}'.repeat(${Math.floor(N / buffer.length)})`), 4],
    [parameter('<![CDATA[a\\r\\n]]>', Math.floor(N / 15)), 2 * Math.floor(N / 15) + 4],
    [parameter('a<!---->', N / 8), N / 8 + 4, 128],
    [xml("''", `'x' + '\\t'.repeat(${N - 1})`), N + 3],
  ]) {
    const script = `const { parseIoTraceCsv, parseIoTraceXml } = await import(${module}); console.log(${parse}[0].call.length);`;
    const child = spawnSync(process.execPath, [`--max-old-space-size=${heapMiB}`, '--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(child.status, 0, `${parse.slice(0, 220)}...: ${child.stderr.slice(0, 300)}`);
    assert.equal(Number(child.stdout), length, parse.slice(0, 220));
  }
});

test('a quoted CSV field of "" pairs longer than a decoding block is decoded without splitting a pair', () => {
  const field = 'x' + '""'.repeat(40000);
  const [call] = parseIoTraceCsv(`"${field}",Process ID: 0x00000001 Thread ID: 0x00000002,Start Time: 12:00:00.0000 Call Duration 00:00:00.0001,Status: 0 (ok),\r\n`, 'x.csv');
  assert.equal(call.call, 'x' + '"'.repeat(40000));
});

test('a text export with two BOMs is refused as DETT .txt, CSV and XML; one BOM is accepted', async () => {
  const BOM = '\ufeff';
  const dett = await syntheticRun({ dettText: { offsetMinutes: 60 } });
  const txt = dettTextExport(dett.run.dettTrace, { offsetMinutes: 60 });
  await writeFile(join(dett.nitraces, 'invented-trace.txt'), BOM + txt);
  await convert(dett);
  await writeFile(join(dett.nitraces, 'invented-trace.txt'), BOM + BOM + txt);
  await refusal(convert(dett), 'bad-export', /invented-trace\.txt row 0 \(line 1\) has the number "\ufeff0", not a row number/);
  for (const format of ['csv', 'xml']) {
    const s = await syntheticRun({ dett: false, iotrace: { format, offsetMinutes: 0 } });
    const name = `invented-capture.${format}`;
    const text = format === 'xml' ? ioTraceXmlExport(s.run.visaCalls) : ioTraceCsvExport(s.run.visaCalls);
    await writeFile(join(s.nitraces, name), BOM + text);
    assert.equal(read(await convert(s, { utcOffset: 0 })).groups.get('VisaCalls').channels.get('Call').values.length, 3, format);
    await writeFile(join(s.nitraces, name), BOM + BOM + text);
    await refusal(convert(s, { utcOffset: 0 }), 'bad-export', new RegExp(`${name.replace('.', '\\.')} line 1`));
  }
});

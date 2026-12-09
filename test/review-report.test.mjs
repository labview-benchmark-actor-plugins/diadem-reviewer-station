import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { StubDriver } from '../src/agent-stub.mjs';
import { convertRun, RUN_FILE } from '../src/convert.mjs';
import { placeholderPng, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { readTdms } from '../src/tdms-reader.mjs';
import { agentFixture, treeDigest } from './helpers/agent-fixture.mjs';

// E5 and P7 (diadem/report.vbs) host-free: the REPORT pages DIAdem would export, read back from test/review-report.wsf's
// stand-in, against the agent stub's state on the same run (T-023).
const SCRIPT = fileURLToPath(new URL('./review-report.wsf', import.meta.url));
const hex = (text) => Array.from({ length: text.length },
  (_, i) => text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')).join('');
const unhex = (text) => String.fromCharCode(...(text.match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)));

// The exact double, so VBScript holds the value the converter wrote: (high * 2^26 + low) * 2^exponent.
function token(value) {
  if (value === null) return 'N';
  if (typeof value === 'string') return `S${hex(value)}`;
  if (typeof value === 'bigint') return token(Number(value));
  if (Number.isNaN(value)) return 'M';
  if (value === 0) return 'D+0_0_0';
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const high = view.getUint32(0);
  const biased = (high >>> 20) & 0x7ff;
  let mantissa = (BigInt(high & 0xfffff) << 32n) + BigInt(view.getUint32(4));
  let exponent = -1074;
  if (biased) {
    mantissa += 1n << 52n;
    exponent = biased - 1075;
  }
  while (!(mantissa & 1n)) {
    mantissa >>= 1n;
    exponent += 1;
  }
  return `D${high >>> 31 ? '-' : '+'}${mantissa >> 26n}_${mantissa & 0x3ffffffn}_${exponent}`;
}

function runScript(lines, env = process.env) {
  const child = spawnSync('cscript.exe', ['//nologo', SCRIPT], {
    env,
    input: `${lines.map((line) => line.join('\t')).join('\r\n')}\r\n`, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  const output = child.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'));
  assert.deepEqual(output[0], ['U', 'ok'], 'VBScript unit checks');
  return output.slice(1).map(([kind, sequence, status, value, sheets, log]) => {
    assert.equal(kind, 'R', `${kind} ${sequence}`);
    return { status, value: unhex(value), sheets: unhex(sheets), log: unhex(log) };
  });
}

// The stand-in writes a page as PAGE and its ratio of height to width, then a T line per text and an I line per image,
// in the order they were added.
async function readPages(file) {
  const pages = [];
  for (const line of (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean)) {
    const fields = line.split('\t');
    if (fields[0] === 'PAGE') pages.push({ ratio: Number(fields[1]), texts: [], images: [] });
    else if (fields[0] === 'T') {
      const [, name, x, y, anchor, size, text, font] = fields;
      pages.at(-1).texts.push({ name, x: Number(x), y: Number(y), anchor: Number(anchor), size: Number(size), text: unhex(text), font: unhex(font) });
    } else if (fields[0] === 'I') {
      const [, name, x1, x2, y1, y2, file] = fields;
      pages.at(-1).images.push({ name, box: [x1, x2, y1, y2].map(Number), file: unhex(file) });
    } else assert.fail(`unexpected line ${line}`);
  }
  return pages;
}

// DIAdem shows one @ for three in a REPORT text, so the page's text as a reader sees it.
const shown = (text) => text.replaceAll('@@@', '@');

// The width of a text in em, in Courier New (ADR-0019 decision 6): 0.6 em a character, and 1.2 em for an East Asian
// wide or fullwidth character or each half of a surrogate pair.
const WIDE = [[0x1100, 0x115f], [0x2e80, 0xa4cf], [0xac00, 0xd7a3], [0xd800, 0xdfff], [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6]];
const ems = (text) => Array.from({ length: text.length }, (_, i) => text.charCodeAt(i))
  .reduce((sum, code) => sum + (WIDE.some(([low, high]) => code >= low && code <= high) ? 1.2 : 0.6), 0);
// The letter landscape page of the stand-in: 8.5 / 11 of the width is the page height.
const LETTER_LANDSCAPE = 8.5 / 11;

// A page's lines, a long line put back together from the lines it goes on in (indented by four spaces). Every line
// is in Courier New, landscape, and stays on the page, off the picture and clear of the next column: an em is its size
// times the page's height-to-width ratio in percent of the page width.
function pageLines(page) {
  const lines = [];
  assert.ok(Math.abs(page.ratio - LETTER_LANDSCAPE) < 1e-9, `a landscape page: ${page.ratio}`);
  assert.equal(page.texts[0].font, '', 'the title keeps REPORT\'s font');
  const halves = page.texts.some((text) => text.x === 72.5);
  for (const text of page.texts.slice(1)) {
    assert.equal(text.font, 'Courier New', text.text);
    const width = ems(shown(text.text)) * text.size * page.ratio;
    // Columns: below the picture 3 to 45, beside it 48 to 96, or in two halves 48 to 71.5 and 72.5 to 96.
    const right = text.x === 3 ? 45 : text.x === 48 && halves ? 71.5 : 96;
    assert.ok(text.size >= 1 && text.x + width <= right + 0.0001 && text.y >= 3 - 0.0001, `off its column: ${text.size} ${text.x} ${text.y} ${text.text}`);
    assert.ok(text.x >= 45 || text.y <= 27.0001, `on the picture: ${text.text}`);
    assert.ok(!page.texts.some((other) => other.x > text.x && other.x < text.x + width && Math.abs(other.y - text.y) < 0.0001),
      `runs into the next column: ${text.text}`);
    if (text.text.startsWith('    ')) lines[lines.length - 1] += ` ${text.text.slice(4)}`;
    else lines.push(text.text);
  }
  return lines.map(shown);
}

// E1 of one frame row, from run.tdms's columns as the converter wrote them: its interval, the window to the next
// written frame, and that window's DETT events, I/O Trace calls and markers.
function traceOf(column, row) {
  const at = (group, name, r) => column(group, name)[r - 1];
  const finite = (value) => (Number.isFinite(value) ? value : null);
  const list = (group, countName, firstName, build) => Array.from({ length: at('Frames', countName, row) }, (_, k) => {
    const r = at('Frames', firstName, row) + k;
    return { instantS: at(group, 'Time_s', r), ...build(r) };
  });
  const next = at('Frames', 'NextWrittenRow', row);
  const dett = list('DettEvents', 'DettCount', 'FirstDettRow', (r) => ({
    eventType: at('DettEvents', 'EventType', r), vi: at('DettEvents', 'VI', r), event: at('DettEvents', 'Event', r) }));
  const visa = list('VisaCalls', 'VisaCount', 'FirstVisaRow', (r) => ({
    call: at('VisaCalls', 'Call', r), durationS: finite(at('VisaCalls', 'Duration_s', r)), statusCode: Number(at('VisaCalls', 'StatusCode', r)) }));
  const markers = list('Markers', 'MarkerCount', 'FirstMarkerRow', (r) => ({ kind: at('Markers', 'Kind', r), label: at('Markers', 'Label', r) }));
  return { intervalS: finite(at('Frames', 'Interval_s', row)), untilS: next ? at('Frames', 'Time_s', next) : null,
    dettCount: dett.length, visaCount: visa.length, markerCount: markers.length, dett, visa, markers };
}

const near = (text, value, where) => assert.ok(Math.abs(Number.parseFloat(text) - value) < 0.0006, `${where}: ${text} is not ${value}`);

test('T-029: text-only DETT stays visible in the review caption and report', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-text-only-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const run = await writeSyntheticRun(parent, { dettText: { offsetMinutes: 60 } });
  const stationRoot = join(parent, 'station');
  const converted = await convertRun({ runDir: run.runDir, stationRoot, utcOffset: 60 });
  const file = readTdms(await readFile(converted.tdmsPath));
  const lines = [];
  for (const [name, value] of Object.entries(file.properties)) {
    if (typeof value === 'string' || typeof value === 'number') lines.push(['P', hex(name), token(value)]);
  }
  for (const group of ['Frames', 'DettEvents', 'VisaCalls', 'Markers', 'Resources', 'Gpu']) {
    for (const [name, channel] of file.groups.get(group).channels) {
      if (channel.type !== 'timestamp') lines.push(['C', group, name, ...channel.values.map(token)]);
    }
  }
  lines.push(['G', 'DettEvents', 'source_format', token('text-only')],
    ['REVIEW', hex(converted.tdmsPath)], ['X', 'set', token(0.1)], ['X', 'cursor']);
  const before = await treeDigest(run.runDir);
  const result = runScript(lines).at(-1);
  assert.equal(result.status, 'ok', result.value);
  const text = (await readPages(result.value.split('|')[0])).flatMap(pageLines).join('\n');
  assert.doesNotMatch(text, /DETT not in this run/);
  assert.match(text, /DETT events in this window:/);
  assert.match(text, /Invented VI/);
  assert.deepEqual(await treeDigest(run.runDir), before);
  const driver = new StubDriver();
  await driver.open({}, { runDir: run.runDir, stationRoot, stationRunDir: converted.stationRunDir });
  // Dense text-only rows must count toward the same report limit in the stub.
  driver.file.groups.get('DettEvents').channels.get('VI').values.fill('x\n'.repeat(80));
  assert.throws(() => driver.checkPageLines(1, 1, 0.1, []), (error) => error.code === 'report-too-dense');
});

// What one page holds, against the stub's state at the page's instant and the page's own frame row.
function checkPage(page, { title, number, count, frameRow, x, state, column, runDir, nanCurve, expectTrace, where }) {
  assert.equal(page.texts[0].name, 'Title', where);
  assert.equal(shown(page.texts[0].text), title[0], where);
  for (const text of page.texts) {
    assert.equal(text.anchor, 0, where);
    assert.ok(text.x >= 0 && text.x <= 100 && text.y >= 0 && text.y <= 100, where);
  }
  const lines = pageLines(page);
  let i = 0;
  const next = () => lines[i++];
  for (const heading of title.slice(1)) assert.equal(next(), heading, where);
  const instant = /^Instant: (-?[\d.]+) s \(page (\d+) of (\d+)\)$/.exec(next());
  near(instant[1], x, where);
  assert.deepEqual([Number(instant[2]), Number(instant[3])], [number, count], where);
  const row = frameRow ?? state.ShownRow;
  if (!row) {
    assert.equal(next(), 'Frame: none. No written frame is at or before this instant, so there is no picture.', where);
    assert.deepEqual(page.images, [], where);
  } else {
    const image = column('Frames', 'Image')[row - 1];
    const frame = /^Frame (\d+) at (-?[\d.]+) s; (-?[\d.]+) ms before the instant; arrival-timed: unknown$/.exec(next());
    assert.equal(Number(frame[1]), column('Frames', 'FrameIndex')[row - 1], where);
    near(frame[2], column('Frames', 'Time_s')[row - 1], where);
    near(frame[3], (x - column('Frames', 'Time_s')[row - 1]) * 1000, where);
    if (image === 'invented-3.png') {
      assert.equal(next(), 'Picture: missing. invented-3.png is not in the original capture folder.', where);
      assert.deepEqual(page.images, [], where);
    } else {
      assert.equal(next(), `Picture: ${image}`, where);
      assert.equal(page.images.length, 1, where);
      assert.equal(page.images[0].file, join(runDir, image), where);
    }
  }
  assert.equal(next(), 'Curves at this instant:', where);
  const resourceTimes = column('Resources', 'Time_s');
  for (const curve of state.curves) {
    const text = next();
    const prefix = `  ${curve.group}/${curve.channel}: `;
    assert.ok(text.startsWith(prefix), `${where}: ${text}`);
    const value = text.slice(prefix.length);
    if (curve.sampleInstantS === null) assert.equal(value, 'not sampled (before the first sample)', where);
    else if (x > resourceTimes.at(-1)) assert.equal(value, `not sampled (after the last sample at ${resourceTimes.at(-1)} s)`, where);
    else if (nanCurve && curve.channel === nanCurve.channel && curve.sampleInstantS === nanCurve.instantS) {
      assert.equal(value, `not sampled (no value at ${curve.sampleInstantS} s)`, where);
    } else {
      assert.equal(curve.availability, 'sampled', where);
      assert.equal(value, `${curve.value} ${curve.unit} (sample at ${curve.sampleInstantS} s)`, where);
    }
  }
  // The trace is the page's own frame row's; at the shown frame it agrees with the stub's E1.
  if (!row) {
    assert.equal(state.ShownRow, 0, where);
    assert.equal(next(), 'Trace: none before the first written frame.', where);
  } else {
    const E1 = traceOf(column, row);
    if (row === state.ShownRow) {
      const pick = ({ intervalS }, e1) => ({ intervalS, untilS: e1.untilS, dettCount: e1.dettCount, visaCount: e1.visaCount,
        markerCount: e1.markerCount, dett: e1.dett.map(({ instantS, eventType, vi, event }) => ({ instantS, eventType, vi, event })),
        visa: e1.visa.map(({ instantS, call, durationS, statusCode }) => ({ instantS, call, durationS, statusCode })),
        markers: e1.markers.map(({ instantS, kind, label }) => ({ instantS, kind, label })) });
      assert.deepEqual(pick(E1, E1), pick(state.frame, state.E1), `${where}: run.tdms and the stub agree`);
    }
    if (expectTrace) expectTrace(row, E1);
    const interval = /^Interval: (none|-?[\d.]+ ms)/.exec(next());
    if (E1.intervalS === null) assert.equal(interval[1], 'none', where);
    else near(interval[1], E1.intervalS * 1000, where);
    assert.equal(next(), `${E1.untilS === null ? 'Trace from this frame to the end of the run: '
      : `Trace from this frame to the next written frame at ${E1.untilS} s: `}${E1.dettCount} DETT events, ${E1.visaCount} I/O Trace calls, ${E1.markerCount} markers`, where);
    if (E1.dett.length) assert.equal(next(), `First VI: ${E1.dett[0].vi} (${E1.dett[0].event})`, where);
    if (E1.visa.length) assert.equal(next(), `First call: ${E1.visa[0].call}`, where);
    const list = (what, rows, describe) => {
      if (!rows.length) {
        assert.equal(next(), `${what} in this window: none.`, where);
        return;
      }
      assert.equal(next(), `${what} in this window:`, where);
      for (const item of rows) assert.equal(next(), `  ${item.instantS} s: ${describe(item)}`, where);
    };
    list('DETT events', E1.dett, (e) => `type ${e.eventType}, ${e.vi}, ${e.event}`);
    list('I/O Trace calls', E1.visa, (c) => `${c.call}, ${Math.round(c.durationS * 1e6) / 1000} ms, status ${c.statusCode}`);
    list('Markers', E1.markers, (m) => `${m.kind} '${m.label}'`);
  }
  assert.equal(i, lines.length, `${where}: no further lines`);
}

test('T-023 E5, P7: REPORT pages at the cursor and between two markers agree with the agent stub, and never touch the run', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-report-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // Markers: 0.1 s and 0.2 s (capture), 0.6 s and 0.65 s (station), 0.7 s (capture). A label with @@ is text, not an
  // expression for DIAdem.
  const { run, args } = await agentFixture(parent, {
    stationMarkers: [
      { instantMs: 600, label: 'at @@Now@@', id: 's-at' },
      { instantMs: 650, label: 'late', id: 's-late' },
    ],
  });
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const tdms = join(stationRunDir, RUN_FILE);
  const tdmsBytes = await readFile(tdms);
  const file = readTdms(tdmsBytes);
  const column = (group, name) => file.groups.get(group).channels.get(name).values;
  // invented-3.png, the frame shown at 0.2 s, is missing from the capture folder.
  for (const image of column('Frames', 'Image')) {
    if (image && image !== 'invented-3.png') await writeFile(join(run.runDir, image), placeholderPng(4, 4));
  }
  const before = await treeDigest(run.runDir);
  const reports = join(stationRunDir, 'reports');

  const load = [];
  for (const [name, value] of Object.entries(file.properties)) {
    if (typeof value === 'string' || typeof value === 'number') load.push(['P', hex(name), token(value)]);
  }
  for (const group of ['Frames', 'DettEvents', 'VisaCalls', 'Markers', 'Resources', 'Gpu']) {
    for (const [name, channel] of file.groups.get(group).channels) {
      if (channel.type === 'timestamp') continue;
      load.push(['C', group, name, ...channel.values.map(token)]);
      if (channel.properties.unit_string) load.push(['U', group, name, hex(channel.properties.unit_string)]);
    }
  }
  // A NaN sample: CpuPct at 0.1995 s.
  const nanCurve = { channel: 'CpuPct', instantS: column('Resources', 'Time_s')[1] };
  load.push(['O', 'Resources', 'CpuPct', '2', 'M']);
  load.push(['O', 'Markers', 'Id', '5', token('')]);
  // Marker 1's Id is "2", which is also a row; markers 2 and 4 share the Id fixture-middle, so it names neither.
  load.push(['O', 'Markers', 'Id', '1', token('2')], ['O', 'Markers', 'Id', '4', token('fixture-middle')]);

  const driver = new StubDriver();
  await driver.open({}, { ...args, stationRunDir, matches: (value, selector) => value === selector });
  const stateAt = (x) => driver.stateAt(x, { includeMarkers: false });
  const markerTimes = column('Markers', 'Time_s');
  assert.deepEqual(markerTimes, [0.1, 0.2, 0.6, 0.65, 0.7]);
  const select = (tag, answers = []) => ['X', 'select', hex(`drs-review/${tag}`), answers.join(',')];

  // Each operation and what it gives: a report's name and pages, or a refusal's code.
  const ops = [
    [['X', 'set', token(0.2)]],
    [['X', 'cursor'], { report: 'cursor-at-+0.200000s.pdf', pages: [[undefined, 0.2]] }],
    [['X', 'set', token(-0.1)]],
    [['X', 'cursor'], { report: 'cursor-at--0.100000s.pdf', pages: [[undefined, -0.1]] }],
    [['X', 'set', token(0.65)]],
    [['X', 'cursor'], { report: 'cursor-at-+0.650000s.pdf', pages: [[undefined, 0.65]] }],
    [['X', 'set', token(0.2)]],
    [['X', 'cursor'], { report: 'cursor-at-+0.200000s-2.pdf', pages: [[undefined, 0.2]] }],
    // P7: every written frame from the first marker to the second, both included; tied frames each get a page.
    [['X', 'clip', token(1), token(5)], { report: 'clip-+0.100000s-to-+0.700000s.pdf', pages: [[2, 0.1], [3, 0.2], [4, 0.2], [6, 0.6]],
      title: ['Clip from marker 1 at 0.1 s to marker 5 at 0.7 s', 'From: marker 1, user-marker \'invented clip start\'', 'To: marker 5, user-marker \'invented clip end\''] }],
    [['X', 'clip', token(2), token(3)], { report: 'clip-+0.200000s-to-+0.600000s.pdf', pages: [[3, 0.2], [4, 0.2], [6, 0.6]],
      title: ['Clip from marker 2 at 0.2 s to marker 3 at 0.6 s', 'From: marker 2, user-marker \'invented middle marker\'', 'To: marker 3, station-marker \'at @@Now@@\''] }],
    [['X', 'clipids', token('2'), token('s-at')], { report: 'clip-+0.100000s-to-+0.600000s.pdf', pages: [[2, 0.1], [3, 0.2], [4, 0.2], [6, 0.6]],
      title: ['Clip from marker 1 at 0.1 s to marker 3 at 0.6 s', 'From: marker 1, user-marker \'invented clip start\'', 'To: marker 3, station-marker \'at @@Now@@\''] }],
    [['X', 'clip', token(3), token(2)], { code: 'clip-order' }],
    [['X', 'clip', token(2), token(2)], { code: 'clip-same-marker' }],
    [['X', 'clip', token(4), token(5)], { code: 'empty-clip' }],
    [['X', 'clip', token(0), token(2)], { code: 'marker-not-found' }],
    [['X', 'clip', token(1), token(6)], { code: 'marker-not-found' }],
    [['X', 'clip', token(1.5), token(2)], { code: 'marker-not-found' }],
    [['X', 'clipids', token('2'), token('nope')], { code: 'marker-not-found', match: /No marker of this run has that Id/ }],
    // An Id two markers have names neither of them.
    [['X', 'clipids', token('fixture-middle'), token('s-at')], { code: 'marker-not-found', match: /2 markers of this run have that Id, so the Id is ambiguous/ }],
    // Marker 5's Id is empty, as convertRun writes for an LBA marker without one: an empty Id names no marker.
    [['X', 'clipids', token('2'), token('')], { code: 'marker-not-found' }],
    [select('report-clip', [hex('#2|')]), { log: () => `defaults:${hex('#2|#3')};message:${hex('[DRS-REPORT:marker-not-found] Give a marker Id that is not empty; nothing was saved.')}` }],
    // A DRS Report sheet left in REPORT is not the operator's to lose.
    [['X', 'busy', 'on'], { sheets: 'Operator sheet|Operator sheet|DRS Report' }],
    [['X', 'cursor'], { code: 'report-busy', sheets: 'Operator sheet|Operator sheet|DRS Report' }],
    [['X', 'busy', 'off']],
    // A failed export leaves no file and no sheet.
    [['X', 'exportfail', '2']],
    [['X', 'clip', token(2), token(3)], { code: 'report-failed' }],
    [['X', 'exportfail', '0']],
    // The context menu: a saved report's path, or the refusal; a cancelled prompt does nothing.
    [select('report-cursor'), { log: (dir) => `message:${hex(`Report saved: ${join(dir, 'cursor-at-+0.200000s-3.pdf')} (1 page).`)}` }],
    [select('report-clip', [hex('#2|s-at')]), { log: (dir) => `defaults:${hex('#2|#3')};message:${hex(`Report saved: ${join(dir, 'clip-+0.200000s-to-+0.600000s-2.pdf')} (3 pages).`)}` }],
    [select('report-clip', ['N']), { log: () => `defaults:${hex('#2|#3')}` }],
    [select('report-clip', [hex('#3|#2')]), { log: () => `defaults:${hex('#2|#3')};message:${hex('[DRS-REPORT:clip-order] The first marker is after the second; give the earlier marker first. Nothing was saved.')}` }],
    // In the menu a row is # and digits, nothing else: "2" is marker 1's Id, "#2" is row 2, and " #2" is an Id no marker has.
    [select('report-clip', [hex('2|#3')]), { log: (dir) => `defaults:${hex('#2|#3')};message:${hex(`Report saved: ${join(dir, 'clip-+0.100000s-to-+0.600000s-2.pdf')} (4 pages).`)}` }],
    [select('report-clip', [hex('#2|#3')]), { log: (dir) => `defaults:${hex('#2|#3')};message:${hex(`Report saved: ${join(dir, 'clip-+0.200000s-to-+0.600000s-3.pdf')} (3 pages).`)}` }],
    [select('report-clip', [hex(' #2|#3')]), { log: () => `defaults:${hex('#2|#3')};message:${hex('[DRS-REPORT:marker-not-found] No marker of this run has that Id; nothing was saved.')}` }],
    [select('report-clip', [hex('fixture-middle|#3')]), { log: () => `defaults:${hex('#2|#3')};message:${hex('[DRS-REPORT:marker-not-found] 2 markers of this run have that Id, so the Id is ambiguous: choose the marker by its row (#row in the menu) instead. Nothing was saved.')}` }],
    [['X', 'othersheet']],
    [['X', 'cursor'], { error: 'Activate the DRS Review sheet first.' }],
  ];
  const results = runScript([...load, ['REVIEW', hex(tdms)], ...ops.map(([line]) => line)]);
  assert.equal(results.length, ops.length);
  const made = [];
  const traces = new Map();
  for (const [i, [line, expected = {}]] of ops.entries()) {
    const result = results[i];
    const where = `operation ${i + 1}: ${line.slice(1).join(' ')}`;
    assert.equal(result.sheets, expected.sheets ?? 'Operator sheet|Operator sheet', `${where}: the operator's REPORT sheets are as they were`);
    if (expected.code) {
      assert.equal(result.status, 'error', where);
      assert.match(result.value, new RegExp(`^\\[DRS-REPORT:${expected.code}\\] .*Nothing was saved\\.$`, 'i'), where);
    } else if (expected.error) {
      assert.equal(result.status, 'error', where);
      assert.equal(result.value, expected.error, where);
    } else {
      assert.equal(result.status, 'ok', `${where}: ${result.value}`);
    }
    if (expected.log) assert.equal(result.log, expected.log(reports), where);
    if (expected.match) assert.match(result.value, expected.match, where);
    if (!expected.report) continue;
    const [path, pages, elapsed] = result.value.split('|');
    assert.equal(path, join(reports, expected.report), where);
    assert.equal(Number(pages), expected.pages.length, where);
    assert.match(elapsed, /^\d+$/, where);
    made.push(expected.report);
    const read = await readPages(path);
    assert.equal(read.length, expected.pages.length, where);
    for (const [p, [frameRow, x]] of expected.pages.entries()) {
      checkPage(read[p], {
        title: expected.title ?? ['Report at the cursor'], number: p + 1, count: expected.pages.length, frameRow, x, state: stateAt(x),
        column, runDir: file.properties.lba_run_dir, nanCurve, expectTrace: (row, E1) => traces.set(row, E1), where: `${where}, page ${p + 1}`,
      });
    }
  }
  // Frames 3 and 4 are both written at 0.2 s; each page has its own frame's interval and window, not frame 4's.
  assert.equal(column('Frames', 'Time_s')[2], column('Frames', 'Time_s')[3]);
  assert.notDeepEqual(traces.get(3), traces.get(4));
  assert.notEqual(traces.get(3).intervalS, traces.get(4).intervalS);
  assert.notEqual(traces.get(3).dettCount, traces.get(4).dettCount);
  made.push('cursor-at-+0.200000s-3.pdf', 'clip-+0.200000s-to-+0.600000s-2.pdf', 'clip-+0.100000s-to-+0.600000s-2.pdf', 'clip-+0.200000s-to-+0.600000s-3.pdf');
  assert.deepEqual((await readdir(reports)).sort(), made.sort(), 'only the reports made, and no partial file');
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');
  assert.deepEqual(await readFile(tdms), tdmsBytes, 'run.tdms is never written');
});

test('T-023 E5, P7: a text value DIAdem cannot read counts as its one-line fallback on the page, as in the agent stub', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-report-fallback-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // The agent stub's case (test/agent.test.mjs): two station markers at 0.6 s with 79 and 80 lines overflow the page,
  // unless the first label holds a surrogate and reads as "label not readable in DIAdem".
  const outcome = async (first) => {
    const { run, args } = await agentFixture(join(parent, first === 'x' ? 'readable' : 'unreadable'), { stationMarkers: [
      { id: 'invented-first', instantMs: 600, label: `${first}${'\n'.repeat(78)}` },
      { id: 'invented-second', instantMs: 600, label: `i${'\n'.repeat(79)}` },
    ] });
    const tdms = join(args.stationRoot, basename(run.runDir), RUN_FILE);
    const file = readTdms(await readFile(tdms));
    const load = [];
    for (const [name, value] of Object.entries(file.properties)) {
      if (typeof value === 'string' || typeof value === 'number') load.push(['P', hex(name), token(value)]);
    }
    for (const group of ['Frames', 'DettEvents', 'VisaCalls', 'Markers', 'Resources', 'Gpu']) {
      for (const [name, channel] of file.groups.get(group).channels) {
        if (channel.type === 'timestamp') continue;
        load.push(['C', group, name, ...channel.values.map(token)]);
        if (channel.properties.unit_string) load.push(['U', group, name, hex(channel.properties.unit_string)]);
      }
    }
    const results = runScript([...load, ['REVIEW', hex(tdms)], ['X', 'set', token(0.6)], ['X', 'cursor'],
      ['X', 'clipids', token('invented-first'), token('fixture-end')]]);
    return results.slice(-2).map((result) => (result.status === 'ok' ? Number(result.value.split('|')[1])
      : /^\[DRS-REPORT:([a-z-]+)\]/.exec(result.value)?.[1] ?? result.value));
  };
  assert.deepEqual(await outcome('\u{1F600}'), [1, 1]);
  assert.deepEqual(await outcome('x'), ['report-too-dense', 'report-too-dense']);
});

test('T-023 E5, P7: a report never replaces a file, nor writes outside the station run folder for its run', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-report-target-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const tdms = join(stationRunDir, RUN_FILE);
  const file = readTdms(await readFile(tdms));
  const runName = basename(run.runDir);
  // An LBA run folder outside any captures\run-* folder, so the check for being inside it is the one that refuses.
  const lbaRun = join(parent, 'lba', runName);
  await mkdir(lbaRun, { recursive: true });
  const load = [];
  for (const [name, value] of Object.entries(file.properties)) {
    if (typeof value === 'string' || typeof value === 'number') load.push(['P', hex(name), token(name === 'lba_run_dir' ? lbaRun : value)]);
  }
  for (const group of ['Frames', 'DettEvents', 'VisaCalls', 'Markers']) {
    for (const [name, channel] of file.groups.get(group).channels) {
      if (channel.type !== 'timestamp') load.push(['C', group, name, ...channel.values.map(token)]);
    }
  }
  const before = await treeDigest(run.runDir);
  const lbaBefore = await treeDigest(lbaRun);

  // Every name from base.pdf to base-99.pdf is taken, one of them by a folder.
  const reports = join(stationRunDir, 'reports');
  await mkdir(reports);
  const taken = ['cursor-at-+0.300000s.pdf', ...Array.from({ length: 98 }, (_, i) => `cursor-at-+0.300000s-${i + 2}.pdf`)];
  for (const name of taken.slice(1)) await writeFile(join(reports, name), name);
  await mkdir(join(reports, taken[0]));
  const takenBefore = await treeDigest(reports);

  // Places a review's run.tdms can claim to be in, each refused before anything is written.
  const otherRun = join(parent, 'other-run');
  await mkdir(join(otherRun, runName), { recursive: true });
  await writeFile(join(otherRun, 'capture.json'), '{}');
  const capturesRun = join(parent, 'captures', 'run-other', runName);
  const linked = join(parent, 'linked');
  await symlink(args.stationRoot, linked, 'junction');
  const places = [
    [join(lbaRun, runName, RUN_FILE), 'is inside the LBA run folder'],
    [join(otherRun, runName, RUN_FILE), 'holds capture.json, so it is an LBA run folder'],
    [join(capturesRun, RUN_FILE), 'is inside a captures\\run-* folder'],
    [join(linked, runName, RUN_FILE), 'is a link or junction'],
    [join(parent, 'elsewhere', 'run-not-this-one', RUN_FILE), 'is not in the station\'s folder for its run'],
  ];
  const lines = [...load, ['REVIEW', 'E'], ['X', 'cursor']];
  for (const [place] of places) lines.push(['REVIEW', hex(place)], ['X', 'cursor']);
  lines.push(['REVIEW', hex(tdms)], ['X', 'set', token(0.3)], ['X', 'cursor']);
  const results = runScript(lines);
  assert.deepEqual(results.map((result) => result.status), Array(places.length + 3).fill('error').fill('ok', places.length + 1, places.length + 2));
  assert.match(results[0].value, /^\[DRS-REPORT:not-drs-review\] This review was not opened by DRS\./);
  for (const [i, [, reason]] of places.entries()) {
    assert.match(results[i + 1].value, /^\[DRS-REPORT:report-target\] /, reason);
    assert.ok(results[i + 1].value.includes(reason), `${reason}: ${results[i + 1].value}`);
  }
  assert.match(results.at(-1).value, /^\[DRS-REPORT:report-exists\] cursor-at-\+0\.300000s\.pdf and .*-99\.pdf exist in /);
  assert.deepEqual(await treeDigest(reports), takenBefore, 'no report replaced, and no partial file left');
  assert.deepEqual(await readdir(otherRun), ['capture.json', runName]);
  assert.deepEqual(await readdir(join(otherRun, runName)), []);
  assert.deepEqual(await treeDigest(lbaRun), lbaBefore);
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');
});

// The 8.3 short form of an existing path, or the path itself when the volume keeps no short names.
function shortPath(path) {
  const child = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${path}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true });
  return child.status === 0 && child.stdout.trim() ? child.stdout.trim() : path;
}

test('T-023 E5, P7: the reports folder follows the NITraces inbox rule of DRS-REQ-014, long and short names and redirected inboxes (#108), and a folder that cannot be listed leaves it unverified (#109)', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'drs-review-report-inbox-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const file = readTdms(await readFile(join(args.stationRoot, basename(run.runDir), RUN_FILE)));
  const runName = basename(run.runDir);
  const lbaRun = join(parent, 'lba', runName);
  await mkdir(lbaRun, { recursive: true });
  const load = [];
  for (const [name, value] of Object.entries(file.properties)) {
    if (typeof value === 'string' || typeof value === 'number') load.push(['P', hex(name), token(name === 'lba_run_dir' ? lbaRun : value)]);
  }
  for (const group of ['Frames', 'DettEvents', 'VisaCalls', 'Markers']) {
    for (const [name, channel] of file.groups.get(group).channels) {
      if (channel.type !== 'timestamp') load.push(['C', group, name, ...channel.values.map(token)]);
    }
  }
  // A station folder for the run under `root`, made, so every folder above the reports folder exists.
  const stationRun = async (root) => {
    await mkdir(join(root, runName), { recursive: true });
    return join(root, runName, RUN_FILE);
  };

  const profile = join(parent, 'Users', 'operator');
  await mkdir(join(profile, 'NITraces'), { recursive: true });
  const beside = await stationRun(join(profile, 'Documents', 'drs-station'));
  const inInbox = await stationRun(join(profile, 'NITraces', 'station'));
  // Built at run time so that this file holds no run folder name with a UUID (DRS-REQ-016).
  const tracesOnly = join(parent, 'elsewhere', ['run', '00000000-0000-4000-8000-0000000000e1'].join('-'));
  await mkdir(join(tracesOnly, 'NITraces'), { recursive: true });
  const inTracesOnly = await stationRun(join(tracesOnly, 'station'));
  const shortTracesOnly = shortPath(tracesOnly);
  const redirected = join(parent, 'Users', 'redirected');
  await mkdir(join(redirected, 'trace-store'), { recursive: true });
  await symlink(join(redirected, 'trace-store'), join(redirected, 'NITraces'), 'junction');
  const inRedirected = await stationRun(join(redirected, 'trace-store', 'station'));
  const account = join(parent, 'Users', 'account');
  await mkdir(join(parent, 'D', 'trace-store'), { recursive: true });
  await mkdir(account, { recursive: true });
  await symlink(join(parent, 'D', 'trace-store'), join(account, 'NITraces'), 'junction');
  const inAccountTarget = await stationRun(join(parent, 'D', 'trace-store', 'station'));
  const chainedRoot = join(parent, 'Users', 'chained');
  const chainedStationRun = join(chainedRoot, 'station', runName);
  await mkdir(chainedStationRun, { recursive: true });
  const chainedReports = join(chainedStationRun, 'reports');
  const alias = join(chainedRoot, 'alias');
  await symlink(chainedReports, alias, 'junction');
  await symlink(alias, join(chainedRoot, 'NITraces'), 'junction');
  const literalTarget = join(parent, '%USERNAME%', 'trace-store');
  await mkdir(literalTarget, { recursive: true });
  const literalAccount = join(parent, 'Users', 'literal-target');
  await mkdir(literalAccount, { recursive: true });
  await symlink(literalTarget, join(literalAccount, 'NITraces'), 'junction');
  const inLiteralTarget = await stationRun(join(literalTarget, 'station'));
  await mkdir(join(parent, 'expanded', 'trace-store'), { recursive: true });

  const places = [
    [beside, null],
    [inInbox, `${join(profile, 'NITraces')}: it is a NITraces folder, a run's traces or the trace inbox`],
    [inTracesOnly, `${tracesOnly}: it holds NITraces, so it is an LBA run folder`],
    [inRedirected, 'the target of a NITraces inbox link'],
    [inAccountTarget, 'the target of a NITraces inbox link'],
  ];
  if (shortTracesOnly !== tracesOnly) {
    places.push([join(shortTracesOnly, 'station', runName, RUN_FILE), `${shortTracesOnly}: it holds NITraces, so it is an LBA run folder`]);
  } else {
    t.diagnostic('8.3 short names are disabled on this volume; the short-name case is not run');
  }
  const lines = [...load];
  for (const [place] of places) lines.push(['REVIEW', hex(place)], ['X', 'cursor']);
  const results = runScript(lines, { ...process.env, USERPROFILE: account });
  for (const [i, [place, reason]] of places.entries()) {
    if (reason === null) {
      assert.equal(results[i].status, 'ok', `${place}: ${results[i].value}`);
      assert.equal((await readdir(join(place, '..', 'reports'))).length, 1, 'the report is saved beside the inbox');
    } else {
      assert.equal(results[i].status, 'error', place);
      assert.match(results[i].value, /^\[DRS-REPORT:report-target\] DRS will not write the report under /, place);
      assert.ok(results[i].value.includes(reason), `${reason}: ${results[i].value}`);
      assert.deepEqual(await readdir(join(place, '..')), [], `${place}: no reports folder`);
    }
  }
  assert.deepEqual(await readdir(join(profile, 'NITraces')), ['station']);
  assert.deepEqual(await readdir(join(redirected, 'trace-store')), ['station']);

  const chainedResult = runScript([...load, ['REVIEW', hex(join(chainedStationRun, RUN_FILE))], ['X', 'cursor']],
    { ...process.env, USERPROFILE: account })[0];
  assert.equal(chainedResult.status, 'error');
  assert.match(chainedResult.value, /^\[DRS-REPORT:report-target\] DRS will not write the report under /);
  assert.ok(chainedResult.value.includes('the target of a NITraces inbox link'), chainedResult.value);
  assert.deepEqual(await readdir(chainedStationRun), [], 'a dangling inbox-link chain is refused before reports is created');

  const nodeBin = join(parent, 'node-bin');
  const nodeCalls = join(parent, 'node-calls.txt');
  await mkdir(nodeBin);
  await writeFile(join(nodeBin, 'node.cmd'),
    `@echo off\r\n>>"${nodeCalls}" echo call\r\n"${process.execPath}" %*\r\nexit /b %errorlevel%\r\n`);
  const counted = runScript([...load, ['REVIEW', hex(inAccountTarget)], ['X', 'cursor']],
    { ...process.env, PATH: `${nodeBin}${delimiter}${process.env.PATH}`, USERPROFILE: account });
  assert.equal(counted[0].status, 'error');
  assert.equal((await readFile(nodeCalls, 'utf8')).trim().split(/\r?\n/).length, 1,
    'one Node process checks all report-path boundaries per validation');

  const literalResult = runScript([...load, ['REVIEW', hex(inLiteralTarget)], ['X', 'cursor']],
    { ...process.env, USERPROFILE: literalAccount, USERNAME: 'expanded' })[0];
  assert.equal(literalResult.status, 'error');
  assert.match(literalResult.value, /^\[DRS-REPORT:report-target\] DRS will not write the report under /);
  assert.deepEqual(await readdir(join(literalTarget, 'station', runName)), [],
    'a %USERNAME% path is passed literally to the inbox-link check; no report folder is created');

  // A folder on the path that DRS cannot list leaves the path unverified, which is not the same as LBA-owned (#109).
  const locked = join(parent, 'locked');
  const inLocked = await stationRun(join(locked, 'station'));
  const user = spawnSync('whoami', { encoding: 'utf8' }).stdout.trim();
  const acl = (...args) => assert.equal(spawnSync('icacls', [locked, ...args], { encoding: 'utf8' }).status, 0, `icacls ${args.join(' ')}`);
  acl('/deny', `${user}:(RD)`);
  let lockedResult;
  try {
    lockedResult = runScript([...load, ['REVIEW', hex(inLocked)], ['X', 'cursor']], { ...process.env, USERPROFILE: account })[0];
  } finally {
    acl('/remove:d', user);
  }
  assert.equal(lockedResult.status, 'error');
  assert.match(lockedResult.value, /^\[DRS-REPORT:report-target\] DRS will not write the report under /);
  assert.ok(lockedResult.value.includes('DRS could not list, look inside or resolve a folder on that path to verify that it is not '
    + 'LBA-owned; choose a station root whose folders DRS can list and open (DRS-REQ-014)'), lockedResult.value);
  assert.ok(!lockedResult.value.includes('LBA-owned folder or the target'), lockedResult.value);
  assert.deepEqual(await readdir(join(locked, 'station', runName)), [], 'an unverified path gets no reports folder');
});

test('T-023 E5, P7: a dangling NITraces link that leads to the report PDF is refused before any page is exported, and nothing is written there (#109)', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'drs-review-report-file-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const file = readTdms(await readFile(join(args.stationRoot, basename(run.runDir), RUN_FILE)));
  const runName = basename(run.runDir);
  const lbaRun = join(parent, 'lba', runName);
  await mkdir(lbaRun, { recursive: true });
  const load = [];
  for (const [name, value] of Object.entries(file.properties)) {
    if (typeof value === 'string' || typeof value === 'number') load.push(['P', hex(name), token(name === 'lba_run_dir' ? lbaRun : value)]);
  }
  for (const group of ['Frames', 'DettEvents', 'VisaCalls', 'Markers']) {
    for (const [name, channel] of file.groups.get(group).channels) {
      if (channel.type !== 'timestamp') load.push(['C', group, name, ...channel.values.map(token)]);
    }
  }
  const pdf = 'cursor-at-+0.300000s.pdf';
  const stationRun = async (profile) => {
    await mkdir(join(profile, 'Documents', 'station', runName), { recursive: true });
    return join(profile, 'Documents', 'station', runName);
  };
  // The inbox link leads to the report's file, not to its folder, and its target does not exist yet.
  const profile = join(parent, 'Users', 'operator');
  const linked = await stationRun(profile);
  await symlink(join(linked, 'reports', pdf), join(profile, 'NITraces'), 'junction');
  const plain = await stationRun(join(parent, 'Users', 'plain'));
  const account = join(parent, 'Users', 'account');
  await mkdir(account, { recursive: true });
  const lines = [...load];
  for (const place of [linked, plain]) lines.push(['REVIEW', hex(join(place, RUN_FILE))], ['X', 'set', token(0.3)], ['X', 'cursor']);
  // Each X line gives a result: the set, then the report.
  const [, refused, , control] = runScript(lines, { ...process.env, USERPROFILE: account });
  assert.equal(refused.status, 'error', refused.value);
  assert.match(refused.value, /^\[DRS-REPORT:report-target\] DRS will not write the report under /);
  assert.ok(refused.value.includes('the target of a NITraces inbox link'), refused.value);
  assert.deepEqual(await readdir(join(linked, 'reports')), [], 'no PDF and no partial file at or beside the inbox target');
  assert.equal(control.status, 'ok', control.value);
  assert.deepEqual(await readdir(join(plain, 'reports')), [pdf], 'without the link, the same report is saved');
});

test('P7: a clip has at most 200 pages, and one of more is refused before any page is made', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-report-limit-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const runName = `run-${randomUUID()}`;
  const stationRunDir = join(parent, 'station', runName);
  await mkdir(stationRunDir, { recursive: true });
  // 201 written frames 10 ms apart, without pictures, curves or trace.
  const n = 201;
  const rows = Array.from({ length: n }, (_, i) => i);
  const frames = {
    Time_s: rows.map((i) => i / 100), Written: rows.map(() => 1), ShownRow: rows.map((i) => i + 1),
    PrevWrittenRow: rows.map((i) => i), NextWrittenRow: rows.map((i) => (i + 2 > n ? 0 : i + 2)), FrameIndex: rows,
    Image: rows.map(() => ''), ArrivalTimed: rows.map(() => Number.NaN), Interval_s: rows.map(() => Number.NaN), Gap: rows.map(() => 0),
    DettCount: rows.map(() => 0), VisaCount: rows.map(() => 0), MarkerCount: rows.map(() => 0),
    FirstDettRow: rows.map(() => 0), FirstVisaRow: rows.map(() => 0), FirstMarkerRow: rows.map(() => 0),
  };
  const lines = [['P', hex('lba_run_dir'), token(join(parent, 'captures', runName))], ['P', hex('absent_inputs'), token('dett-det, iotrace-export')]];
  for (const [name, values] of Object.entries(frames)) lines.push(['C', 'Frames', name, ...values.map(token)]);
  const markers = { Time_s: [0, 1.99, 2], Id: ['a', 'b', 'c'], Kind: ['user-marker', 'user-marker', 'user-marker'], Label: ['a', 'b', 'c'] };
  for (const [name, values] of Object.entries(markers)) lines.push(['C', 'Markers', name, ...values.map(token)]);
  lines.push(['REVIEW', hex(join(stationRunDir, RUN_FILE))], ['X', 'clip', token(1), token(3)], ['X', 'clip', token(1), token(2)]);
  const [over, at] = runScript(lines);
  assert.equal(over.status, 'error');
  assert.equal(over.value, '[DRS-REPORT:clip-too-long] More than 200 written frames are between these markers; a clip has at most 200 pages. '
    + 'Choose markers closer together. Nothing was saved.');
  assert.equal(at.status, 'ok', at.value);
  const [path, pages] = at.value.split('|');
  assert.equal(path, join(stationRunDir, 'reports', 'clip-+0.000000s-to-+1.990000s.pdf'));
  assert.equal(Number(pages), 200);
  const read = await readPages(path);
  assert.equal(read.length, 200);
  const page = pageLines(read[199]);
  assert.deepEqual(page.slice(3, 5), ['Frame 199 at 1.99 s; 0 ms before the instant; arrival-timed: unknown',
    'Picture: not shown. The frame\'s file name is not a PNG name in the capture folder.']);
  assert.ok(page.includes('  none: this run has no resource or GPU curves.'));
  assert.ok(page.some((text) => text.endsWith('DETT not in this run, I/O Trace not in this run, 0 markers')), page.join('\n'));
  assert.ok(read[199].texts.some((text) => text.text.startsWith('    ')), 'a long line goes on in the next');
  assert.ok(page.includes('Markers in this window: none.'));
  assert.deepEqual(await readdir(join(stationRunDir, 'reports')), ['clip-+0.000000s-to-+1.990000s.pdf']);
  // A run without markers has no clip.
  const none = lines.filter((line) => line[1] !== 'Markers' && line[0] !== 'X' && line[0] !== 'REVIEW');
  for (const name of Object.keys(markers)) none.push(['C', 'Markers', name]);
  none.push(['REVIEW', hex(join(stationRunDir, RUN_FILE))], ['X', 'clip', token(1), token(2)], ['X', 'clipids', token('a'), token('b')]);
  const [empty, emptyIds] = runScript(none);
  assert.equal(empty.status, 'error');
  assert.match(empty.value, /^\[DRS-REPORT:no-markers\] /);
  assert.equal(emptyIds.status, 'error');
  assert.match(emptyIds.value, /^\[DRS-REPORT:no-markers\] /, 'by Id too');
  assert.deepEqual(await readdir(join(stationRunDir, 'reports')), ['clip-+0.000000s-to-+1.990000s.pdf']);
});

test('E5, P7: a dense page shows every curve value and every trace row in smaller text, or is refused with nothing saved', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-report-dense-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const runName = `run-${randomUUID()}`;
  const stationRunDir = join(parent, 'station', runName);
  const reports = join(stationRunDir, 'reports');
  await mkdir(reports, { recursive: true });
  // A ~partial file left by a report that stopped is never appended to, nor removed.
  const stale = join(reports, '~partial-cursor-at-+0.050000s.pdf');
  await writeFile(stale, 'left by a report that stopped\r\n');
  // Three written frames; the first one's window holds 8 DETT events and 8 I/O Trace calls with long names.
  const rows = [0, 1, 2];
  const frames = {
    Time_s: [0, 0.1, 0.2], Written: [1, 1, 1], ShownRow: [1, 2, 3], PrevWrittenRow: [0, 1, 2], NextWrittenRow: [2, 3, 0],
    FrameIndex: rows, Image: rows.map(() => ''), ArrivalTimed: rows.map(() => 1), Interval_s: [Number.NaN, 0.1, 0.1], Gap: rows.map(() => 0),
    DettCount: [8, 0, 0], VisaCount: [8, 0, 0], MarkerCount: [0, 0, 0], FirstDettRow: [1, 0, 0], FirstVisaRow: [1, 0, 0], FirstMarkerRow: [0, 0, 0],
  };
  const long = (what, i, repeat = 6) => `${what} ${i} ${'with a long name that goes on and on '.repeat(repeat)}end ${i}`;
  const events = Array.from({ length: 8 }, (_, i) => i);
  const markers = { Time_s: [0, 0.2], Id: ['a', 'b'], Kind: ['user-marker', 'user-marker'], Label: ['a', 'b'] };
  const withCurves = (count, repeat = 6) => {
    const dett = { Time_s: events.map((i) => i / 100), EventType: events.map(() => 1), VI: events.map((i) => long('VI', i, repeat)),
      Event: events.map((i) => long('event', i, repeat)) };
    const visa = { Time_s: events.map((i) => i / 100), Call: events.map((i) => long('viWrite', i, repeat)), Duration_s: events.map(() => 0.002),
      StatusCode: events.map(() => '0') };
    const lines = [['P', hex('lba_run_dir'), token(join(parent, 'captures', runName))], ['P', hex('absent_inputs'), token('')]];
    for (const [group, columns] of Object.entries({ Frames: frames, DettEvents: dett, VisaCalls: visa, Markers: markers })) {
      for (const [name, values] of Object.entries(columns)) lines.push(['C', group, name, ...values.map(token)]);
    }
    lines.push(['C', 'Resources', 'Time_s', token(0), token(1)]);
    for (let i = 0; i < count; i += 1) {
      lines.push(['C', 'Resources', `Disk${i}ReadMBs`, token(i + 0.5), token(0)], ['U', 'Resources', `Disk${i}ReadMBs`, hex('MB/s')]);
    }
    return [...lines, ['REVIEW', hex(join(stationRunDir, RUN_FILE))], ['X', 'set', token(0.05)]];
  };

  // 40 curves and 16 trace rows of about 110 characters wrap in smaller text; 100 curves and trace rows of about 500 fit only with each long line cut to one.
  for (const [count, name, cut, repeat] of [[40, 'cursor-at-+0.050000s.pdf', false, 1], [100, 'cursor-at-+0.050000s-2.pdf', true, 6]]) {
    const [, made] = runScript([...withCurves(count, repeat), ['X', 'cursor']]);
    assert.equal(made.status, 'ok', made.value);
    assert.equal(made.value.split('|')[0], join(reports, name));
    const [page] = await readPages(join(reports, name));
    assert.ok(page.texts.slice(1).every((text) => text.size < 1.5), `${count}: smaller text`);
    assert.equal(page.texts.some((text) => text.text.startsWith('    ')), !cut, `${count}: long lines go on in the next`);
    assert.equal(page.texts.some((text) => text.text.endsWith('...')), cut, `${count}: long lines cut to one`);
    const lines = pageLines(page);
    const shows = (expected) => assert.ok(lines.some((line) => line === expected
      || (cut && line.endsWith('...') && line.length > 40 && expected.startsWith(line.slice(0, -3)))), `${count}: ${expected} is on the page`);
    for (let i = 0; i < count; i += 1) shows(`  Resources/Disk${i}ReadMBs: ${i + 0.5} MB/s (sample at 0 s)`);
    shows('Trace from this frame to the next written frame at 0.1 s: 8 DETT events, 8 I/O Trace calls, 0 markers');
    shows(`First VI: ${long('VI', 0, repeat)} (${long('event', 0, repeat)})`);
    shows(`First call: ${long('viWrite', 0, repeat)}`);
    for (const i of events) {
      shows(`  ${i / 100} s: type 1, ${long('VI', i, repeat)}, ${long('event', i, repeat)}`);
      shows(`  ${i / 100} s: ${long('viWrite', i, repeat)}, 2 ms, status 0`);
    }
    shows('Markers in this window: none.');
    assert.ok(!lines.some((line) => /more lines|more not listed/.test(line)), `${count}: nothing left out`);
  }
  assert.equal(await readFile(stale, 'utf8'), 'left by a report that stopped\r\n');
  // An 80-character CJK marker label goes on in the next lines of its column, all of it on the page.
  const label = '\u6f22'.repeat(80);
  const labelled = withCurves(0, 1).map((line) => (line[0] === 'C' && line[2] === 'Label' ? ['C', 'Markers', 'Label', token(label), token('b')] : line));
  const [, labelClip] = runScript([...labelled, ['X', 'clip', token(1), token(2)]]);
  assert.equal(labelClip.status, 'ok', labelClip.value);
  for (const page of await readPages(labelClip.value.split('|')[0])) {
    pageLines(page);
    const from = page.texts.slice(1).map((text) => text.text);
    assert.ok(from.join('').replaceAll('    ', '').includes(`'${label}'`), 'the whole label is on the page');
    assert.ok(from.filter((text) => text.includes('\u6f22')).length > 1, 'the label goes on in the next lines');
  }
  // 150 curves do not fit at the smallest size: refused for the cursor and for a clip, with no file left behind.
  const [, cursor, clip] = runScript([...withCurves(150), ['X', 'cursor'], ['X', 'clip', token(1), token(2)]]);
  for (const result of [cursor, clip]) {
    assert.equal(result.status, 'error');
    assert.match(result.value, /^\[DRS-REPORT:report-too-dense\] Page 1 has \d+ lines \(the frame, every curve's value and the trace at [\d.]+ s\), more than fit on one page at the smallest text size DRS writes \(1 % of the page height\)\. Nothing was saved\.$/);
  }
  assert.deepEqual((await readdir(reports)).sort(), ['clip-+0.000000s-to-+0.200000s.pdf', 'cursor-at-+0.050000s-2.pdf', 'cursor-at-+0.050000s.pdf', '~partial-cursor-at-+0.050000s.pdf']);
});

test('E5, P7: a line never passes its column, also in wide letters or CJK characters', {
  skip: process.platform !== 'win32',
}, () => {
  const W = (n) => 'W'.repeat(n);
  const K = (n) => '\u6f22'.repeat(n);
  const layout = (lines) => {
    const [result] = runScript([['X', 'layout', token(8.5 / 11), hex(lines.join('\n'))]]);
    assert.equal(result.status, 'ok', result.value);
    if (result.value === 'none') return null;
    const [size, ...placed] = result.value.split('\n');
    return { size: Number(size), placed: placed.map((line) => { const [x, y, text] = line.split('\t'); return { x: Number(x), y: Number(y), text }; }) };
  };
  // Worked by hand for a letter landscape page (height / width = 8.5 / 11). Courier New is 0.6 em a character and a
  // CJK character is counted as 1.2 em; an em at size s is s * 8.5 / 11 percent of the page width.
  // Beside the picture at 1.5: 48 / (1.5 * 8.5 / 11) = 41.41 em, so 69 W (41.4 em; 70 would be 42.0) or 34 CJK
  // (40.8; 35 would be 42.0). A line that goes on starts with four spaces (2.4 em): 65 W (39.0) or 32 CJK (38.4).
  const beside = layout([W(150), K(80)]);
  assert.equal(beside.size, 1.5);
  assert.deepEqual(beside.placed.map((line) => [line.x, line.text]), [
    [48, W(69)], [48, `    ${W(65)}`], [48, `    ${W(16)}`],
    [48, K(34)], [48, `    ${K(32)}`], [48, `    ${K(14)}`],
  ]);
  // A half column at the smallest size, 1: 23.5 / (8.5 / 11) = 30.41 em, so 50 W (30.0) or 25 CJK (30.0); going on,
  // 46 W (2.4 + 27.6) or 23 CJK (2.4 + 27.6). 100 more short lines make the beside and below columns too short:
  // wrapped at size 1 beside (62.12 em: 103 W, 51 CJK) the page needs 104 lines, and beside and below hold 63 + 18.
  const half = layout([W(150), K(80), ...Array(100).fill('x')]);
  assert.equal(half.size, 1);
  assert.deepEqual(half.placed.slice(0, 8).map((line) => [line.x, line.text]), [
    [48, W(50)], [48, `    ${W(46)}`], [48, `    ${W(46)}`], [48, `    ${W(8)}`],
    [48, K(25)], [48, `    ${K(23)}`], [48, `    ${K(23)}`], [48, `    ${K(9)}`],
  ]);
  assert.ok(half.placed.some((line) => line.x === 72.5), 'the second half column is used');
  // With 141 short lines the wrapped page needs 149 lines and two halves and below hold 63 + 63 + 18 = 144, so each
  // line is cut to one: "..." is 1.8 em, leaving 28.61 em, 47 W (28.2) or 23 CJK (27.6).
  const cut = layout([W(150), K(80), ...Array(141).fill('x')]);
  assert.equal(cut.size, 1);
  assert.deepEqual(cut.placed.slice(0, 2).map((line) => [line.x, line.text]), [[48, `${W(47)}...`], [48, `${K(23)}...`]]);
  assert.equal(cut.placed.length, 143);

  // Every UTF-16 code unit from U+1100 up counts 1.2 em (vertical forms, Hangul Jamo Extended-A, U+2026, CJK and both
  // surrogate halves included); below it, 0.6 em.
  const units = ['FE10', 'FE19', 'A960', 'A97C', '2026', '6F22', 'D83D', 'DE00', '1100', '0416', '00E9', '10FF', '0057'];
  const ems = runScript(units.map((unit) => ['X', 'em', unit])).map((result) => Number(result.value));
  assert.deepEqual(Object.fromEntries(units.map((unit, i) => [unit, ems[i]])), {
    FE10: 1.2, FE19: 1.2, A960: 1.2, A97C: 1.2, 2026: 1.2, '6F22': 1.2, D83D: 1.2, DE00: 1.2, 1100: 1.2,
    '0416': 0.6, '00E9': 0.6, '10FF': 0.6, '0057': 0.6,
  });
});

test('E5, P7: a 32,768-character line is cut to one, with or without spaces', {
  skip: process.platform !== 'win32',
}, () => {
  // A wrapped line of 32,768 characters needs hundreds of rows, more than any column; the wrap stops at the column's
  // rows, and the cut pass places it as one line. Beside at 1.5 is 41.41 em: 69 - 3 characters and "...".
  const spaced = 'abcdefg '.repeat(4096);
  const solid = 'x'.repeat(32768);
  for (const [name, label, first] of [['spaced', spaced, `${'abcdefg '.repeat(8)}ab`], ['solid', solid, 'x'.repeat(66)]]) {
    const started = Date.now();
    const [result] = runScript([['X', 'layout', token(8.5 / 11), hex([label, 'short one', 'short two'].join('\n'))]]);
    assert.equal(result.status, 'ok', result.value);
    const [size, ...placed] = result.value.split('\n').map((line, i) => (i === 0 ? line : line.split('\t')[2]));
    assert.equal(Number(size), 1.5, name);
    assert.deepEqual(placed, [`${first}...`, 'short one', 'short two'], name);
    console.log(`32,768-character ${name} line: ${Date.now() - started} ms`);
  }
});

test('T-023 E5, P7: the reports folder is checked again before each export, the publish and the removal (T-014.1)', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-report-swap-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const runName = `run-${randomUUID()}`;
  // The LBA run folder (it holds capture.json) and another LBA run folder holding a decoy.
  const lbaRun = join(parent, 'lba', runName);
  await mkdir(lbaRun, { recursive: true });
  await writeFile(join(lbaRun, 'capture.json'), '{}');
  const lbaBefore = await treeDigest(lbaRun);
  const decoyRun = join(parent, 'lba-other', 'run-other');
  await mkdir(decoyRun, { recursive: true });
  await writeFile(join(decoyRun, 'capture.json'), '{}');
  // Three written frames without pictures, curves or trace; markers at the first and the last.
  const rows = [0, 1, 2];
  const frames = {
    Time_s: [0, 0.1, 0.2], Written: [1, 1, 1], ShownRow: [1, 2, 3], PrevWrittenRow: [0, 1, 2], NextWrittenRow: [2, 3, 0],
    FrameIndex: rows, Image: rows.map(() => ''), ArrivalTimed: rows.map(() => 1), Interval_s: [Number.NaN, 0.1, 0.1], Gap: rows.map(() => 0),
    DettCount: rows.map(() => 0), VisaCount: rows.map(() => 0), MarkerCount: rows.map(() => 0),
    FirstDettRow: rows.map(() => 0), FirstVisaRow: rows.map(() => 0), FirstMarkerRow: rows.map(() => 0),
  };
  const load = [['P', hex('lba_run_dir'), token(lbaRun)], ['P', hex('absent_inputs'), token('dett-det, iotrace-export')]];
  for (const [name, values] of Object.entries(frames)) load.push(['C', 'Frames', name, ...values.map(token)]);
  const markers = { Time_s: [0, 0.2], Id: ['a', 'b'], Kind: ['user-marker', 'user-marker'], Label: ['a', 'b'] };
  for (const [name, values] of Object.entries(markers)) load.push(['C', 'Markers', name, ...values.map(token)]);
  const clipName = 'clip-+0.000000s-to-+0.200000s.pdf';
  const partialName = /^~partial-clip-\+0\.000000s-to-\+0\.200000s-[0-9a-f]{12}\.pdf$/;

  let k = 0;
  const clipWith = async (swap) => {
    k += 1;
    const stationRunDir = join(parent, `station-${k}`, runName);
    await mkdir(stationRunDir, { recursive: true });
    const reports = join(stationRunDir, 'reports');
    const [, made] = runScript([...load, ['REVIEW', hex(join(stationRunDir, RUN_FILE))], ['X', 'swap', ...swap], ['X', 'clip', token(1), token(2)]]);
    return { made, reports, away: `${reports}-away` };
  };
  // The partial file the message names, left in the folder renamed away, holding the pages exported before the swap.
  const leftIn = async (label, made, reports, away, pages) => {
    const named = made.value.match(/^.* The unfinished report (.+) was left in place\.$/);
    assert.ok(named, `${label}: ${made.value}`);
    assert.equal(join(named[1], '..'), reports);
    const name = basename(named[1]);
    assert.match(name, partialName);
    assert.deepEqual(await readdir(away), [name], `${label}: nothing published, and the partial file is the one named`);
    assert.equal((await readPages(join(away, name))).length, pages, label);
    assert.deepEqual(await treeDigest(lbaRun), lbaBefore, `${label}: nothing written in the LBA run folder`);
    return name;
  };

  // (i) After page 1, reports becomes a junction into the LBA run folder: page 2 is never exported.
  {
    const { made, reports, away } = await clipWith(['1', 'junction', hex(lbaRun), 'ok']);
    assert.equal(made.status, 'error');
    assert.match(made.value, /^\[DRS-REPORT:report-target\] DRS will not write the report under .*reports: it is a link or junction/, '(i)');
    await leftIn('(i)', made, reports, away, 1);
  }
  // (ii) After the last page: the partial file is not moved through the junction.
  {
    const { made, reports, away } = await clipWith(['3', 'junction', hex(lbaRun), 'ok']);
    assert.equal(made.status, 'error');
    assert.match(made.value, /^\[DRS-REPORT:report-target\] DRS will not write the report under .*reports: it is a link or junction/, '(ii)');
    await leftIn('(ii)', made, reports, away, 3);
  }
  // (v) After page 1, reports becomes an ordinary empty folder, which passes the folder's check: the partial file is
  // no longer there, so page 2 is not exported into a new file and pages 2 to 3 are never published.
  {
    const { made, reports, away } = await clipWith(['1', 'folder', hex(lbaRun), 'ok']);
    assert.equal(made.status, 'error', `(v): ${made.value}`);
    assert.match(made.value, /^\[DRS-REPORT:report-target\] The unfinished report .*reports\\~partial-[^ ]+ changed or disappeared before page 2; nothing was saved\./, '(v)');
    await leftIn('(v)', made, reports, away, 1);
    assert.deepEqual(await readdir(reports), [], '(v): the new folder gets no file');
    assert.ok(!(await readdir(away)).includes(clipName), '(v): nothing published');
  }
  assert.deepEqual(await treeDigest(lbaRun), lbaBefore, 'nothing written in the LBA run folder');
  // (vi) A file named reports where the folder would be made: refused as a DRS refusal, not a raw error.
  {
    const stationRunDir = join(parent, 'station-file', runName);
    await mkdir(stationRunDir, { recursive: true });
    await writeFile(join(stationRunDir, 'reports'), 'not a folder');
    const results = runScript([...load, ['REVIEW', hex(join(stationRunDir, RUN_FILE))], ['X', 'set', token(0.1)], ['X', 'cursor'], ['X', 'errnum']]);
    assert.equal(results[1].status, 'error');
    assert.match(results[1].value, /^\[DRS-REPORT:report-target\] The reports folder .*reports could not be created \(.+\)\. Nothing was saved\.$/, '(vi)');
    assert.equal(results[2].value, '1516', '(vi): Err.Number is vbObjectError + 1516');
    assert.equal(await readFile(join(stationRunDir, 'reports'), 'utf8'), 'not a folder');
    assert.deepEqual(await readdir(stationRunDir), ['reports'], '(vi): nothing else is created');
  }
  // (iii) Page 2's export fails just after the swap, so the removal follows: a file of the partial's name behind the
  // junction, or in a plain folder put in place of reports, is not this report's and stays.
  for (const [mode, where] of [['junction-decoy', decoyRun], ['folder-decoy', null]]) {
    const { made, reports, away } = await clipWith(['2', mode, hex(decoyRun), 'fail']);
    assert.equal(made.status, 'error');
    assert.match(made.value, /^\[DRS-REPORT:report-failed\] DIAdem REPORT could not make the report: Export failed \(test\)/, mode);
    const name = await leftIn(`(iii) ${mode}`, made, reports, away, 2);
    assert.equal(await readFile(join(where ?? reports, name), 'utf8'), 'decoy', `${mode}: the decoy stays`);
  }
  assert.deepEqual((await readdir(decoyRun)).filter((name) => !partialName.test(name)), ['capture.json']);
  // (iv) Without a swap, the reports are published and no partial file is left.
  {
    const stationRunDir = join(parent, 'station-plain', runName);
    await mkdir(stationRunDir, { recursive: true });
    const results = runScript([...load, ['REVIEW', hex(join(stationRunDir, RUN_FILE))], ['X', 'set', token(0.1)], ['X', 'cursor'],
      ['X', 'clip', token(1), token(2)]]);
    assert.deepEqual(results.map((result) => result.status), ['ok', 'ok', 'ok'], results.map((result) => result.value).join('\n'));
    assert.deepEqual((await readdir(join(stationRunDir, 'reports'))).sort(), [clipName, 'cursor-at-+0.100000s.pdf']);
  }
  assert.deepEqual(await treeDigest(lbaRun), lbaBefore, 'nothing written in the LBA run folder');
});
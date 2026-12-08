import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { A6_SCHEMA, Refusal, main as evidenceMain } from '../tools/native-evidence.mjs';
import {
  A5_OUTPUTS, A6_OUTPUTS, STATE_SCHEMA, canonicalJson, checkNames, defaultGit, finalize, main, parseState, preflight, writeOutput,
} from '../tools/native-evidence-produce.mjs';
import { encodeRgba, makeRgba } from './helpers/png.mjs';

// DRS-REQ-025 / ADR-0022 decision 6 (#49): the A5/A6 received-file producer, host-free. diadem/evidence.vbs runs
// against test/review-evidence.wsf's stand-ins (Windows only, as the other WSF tests); the Node.js side runs everywhere.
const WSF = fileURLToPath(new URL('./review-evidence.wsf', import.meta.url));
const PS1 = fileURLToPath(new URL('../tools/native-evidence-produce.ps1', import.meta.url));
const windowsOnly = { skip: process.platform !== 'win32' };
const hex = (text) => Array.from({ length: text.length },
  (_, i) => text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')).join('');
const unhex = (text) => String.fromCharCode(...(text.match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

// Evidence lives outside every repository, so these tests work in the system temp folder.
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'drs-evidence-produce-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(root, ...args) {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function checkout(t) {
  const root = join(scratch(t), 'repo');
  mkdirSync(root);
  git(root, 'init', '-q');
  writeFileSync(join(root, '.gitignore'), 'ignored/\n');
  git(root, 'add', '.gitignore');
  git(root, 'commit', '-q', '-m', 'init');
  return { root, head: git(root, 'rev-parse', 'HEAD'), git: defaultGit(root) };
}

function dirs(t, base = scratch(t)) {
  const a5 = join(base, 'a5-received');
  const a6 = join(base, 'a6-received');
  mkdirSync(a5);
  mkdirSync(a6);
  return { a5, a6 };
}

function output() {
  const chunks = [];
  return { write: (text) => chunks.push(text), text: () => chunks.join('') };
}

// --- diadem/evidence.vbs against the stand-ins ---------------------------------------------------------------------

const FRAME_CHANNELS = ['FrameIndex', 'ArrivalTimed', 'Interval_s', 'Gap', 'DettCount', 'FirstDettRow', 'VisaCount', 'FirstVisaRow',
  'MarkerCount', 'FirstMarkerRow', 'NextWrittenRow'];

/** A run and its review as stdin lines: frames at 1.0 s steps of 0.5 s, the given Written flags, earlier trace groups. */
function scenario({ written = [0, 1, 1, 0, 1], first = { Resources: 0.75, Gpu: 0.5, DettEvents: 0.9, VisaCalls: 1.2 }, extra = [] } = {}) {
  const times = written.map((_, i) => 1 + i / 2);
  const lines = [
    ['C', 'Frames', 'Time_s', ...times],
    ['C', 'Frames', 'Written', ...written],
    ['C', 'Frames', 'Image', ...written.map((_, i) => `S${hex(`frame-${String(i + 1).padStart(4, '0')}.png`)}`)],
    ...FRAME_CHANNELS.map((name, k) => ['C', 'Frames', name, ...written.map((_, i) => i + k)]),
    ...Object.entries(first).map(([group, time]) => ['C', group, 'Time_s', time, time + 1]),
    ['C', 'Markers', 'Time_s'],
    ['SHEET', hex('Operator VIEW sheet'), ''],
    ['AREA', hex('Notes'), 'TextBox', 0, 0, 0, 0, hex('operator note')],
    ['SHEET', hex('DRS Review'), hex('drs-review/run@1')],
    ['AREA', hex('Frames'), 'CurveChart2D', 0, 0, 50, 60],
    ['CURVE', hex('[1]/Time_s'), hex('[1]/Written'), 'Line'],
    ['CURVE', hex('[3]/Time_s'), hex('[3]/Level'), 'Spike'],
    ['RANGE', 0.25, 3.5],
    ['AREA', hex('Frame'), 'Picture', 0, 50, 0, 40],
    ['AREA', hex('Frame details'), 'TextBox', 60, 50, 0, 0, hex('Frame 2 at 2 s\r\nNearest packet: 3')],
    ['AREA', hex('Trace'), 'ChannelTable', 40, 0, 50, 0],
    ['COLUMN', hex('[4]/Time_s')],
    ['COLUMN', hex('[4]/Text')],
    ['AREA', hex('Resources'), 'CurveChart2D', 50, 0, 0, 0],
    ['CURVE', hex('[2]/Time_s'), hex('[2]/Cpu'), 'Line'],
    ['RANGE', 0.25, 3.5],
    ['OPEN'],
    ...extra,
  ];
  return lines;
}

// DIAdem returns DrsEvidenceOut as one value; the WSF echoes it inside a tab-separated line, so it is read back here.
function runEvidence(t, lines, { folder } = {}) {
  const staging = folder ?? join(scratch(t), 'staging');
  if (!folder) mkdirSync(staging);
  const input = [...lines, ['RUN', hex(staging)]].map((line) => line.join('\t')).join('\r\n');
  const child = spawnSync('cscript.exe', ['//nologo', WSF], { input: `${input}\r\n`, encoding: 'utf8' });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  const line = child.stdout.split(/\r?\n/).find((text) => text.startsWith('R\t'));
  assert.ok(line, child.stdout);
  const fields = line.split('\t');
  // R, then DrsEvidenceOut ("ok" or error TAB code TAB hex), then log, sheets, settings, cursor.
  const ok = fields[1] === 'ok';
  const out = ok ? { status: 'ok' } : { status: fields[1], code: fields[2], message: unhex(fields[3]) };
  const rest = fields.slice(ok ? 2 : 4);
  return {
    ...out, staging, log: unhex(rest[0]).split(';'), sheets: unhex(rest[1]), settings: rest[2], cursor: Number(rest[3]),
    files: existsSync(staging) ? readdirSync(staging).sort() : [],
    state: (position) => parseState(readFileSync(join(staging, `state-${position}.txt`), 'utf16le')),
    image: (name) => readFileSync(join(staging, name), 'utf8').split(/\r?\n/).filter(Boolean).map((text) => text.split('\t')),
  };
}

test('evidence.vbs visits open (the earliest sample) and mid (the ceil(W/2)-th written frame), images only at mid', windowsOnly, (t) => {
  const odd = runEvidence(t, scenario());
  assert.equal(odd.status, 'ok', odd.message);
  // Gpu starts first (0.5 s); of the 3 written frames (rows 2, 3, 5) the 2nd is row 3 at 2 s.
  assert.deepEqual(odd.log, ['cursor:0.5', 'page:0.5', 'cursor:2', 'page:2', 'export:DRS Report', 'export:DRS Evidence view']);
  assert.deepEqual(odd.files, ['report-e5.png', 'state-mid.txt', 'state-open.txt', 'view.png']);
  assert.equal(odd.state('open').position, 'open');
  assert.equal(odd.state('open').view.cursor.x1, 0.5);
  assert.equal(odd.state('open').frame.row, 0);
  const mid = odd.state('mid');
  assert.equal(mid.position, 'mid');
  assert.equal(mid.schema, STATE_SCHEMA);
  assert.deepEqual([mid.view.cursor.x1, mid.view.shownRow, mid.frame.row, mid.frame.time], [2, 3, 3, 2]);
  assert.equal(mid.frame.e1.FrameIndex, 2);
  assert.equal(mid.frame.e1.NextWrittenRow, 2 + 10);
  // Of 4 written frames the 2nd: an even W takes the earlier middle frame.
  const even = runEvidence(t, scenario({ written: [1, 1, 1, 1, 0], first: { Resources: 3, Gpu: 4, DettEvents: 4, VisaCalls: 4 } }));
  assert.equal(even.status, 'ok', even.message);
  assert.deepEqual(even.log.filter((entry) => entry.startsWith('cursor:')), ['cursor:1', 'cursor:1.5']);
});

test('evidence.vbs records the VIEW, Data Portal, E1 and E5 state with file names only', windowsOnly, (t) => {
  const run = runEvidence(t, scenario());
  assert.equal(run.status, 'ok', run.message);
  const mid = run.state('mid');
  assert.equal(mid.view.activeSheet, 'DRS Review');
  assert.deepEqual(mid.view.sheets.map((sheet) => sheet.name), ['Operator VIEW sheet', 'DRS Review']);
  const [chart, picture, details, table] = mid.view.sheets[1].areas;
  assert.deepEqual(chart, {
    name: 'Frames', type: 'CurveChart2D', margins: { top: 0, left: 0, right: 50, bottom: 60 }, xBegin: 0.25, xEnd: 3.5,
    curves: [{ x: '[1]/Time_s', y: '[1]/Written', type: 'Line' }, { x: '[3]/Time_s', y: '[3]/Level', type: 'Spike' }],
  });
  assert.equal(picture.picture, 'frame-0003.png');
  assert.equal(details.text, 'Frame 2 at 2 s\r\nNearest packet: 3');
  assert.deepEqual(table.columns, ['[4]/Time_s', '[4]/Text']);
  assert.equal(mid.view.sheets[0].areas[0].xBegin, undefined);
  assert.deepEqual(mid.portal.groups.map((group) => group.name), ['Frames', 'Resources', 'Gpu', 'DettEvents', 'VisaCalls', 'Markers']);
  assert.deepEqual(mid.portal.groups[5].channels, [{ name: 'Time_s', size: 0, dataType: 3 }]);
  assert.equal(mid.frame.image, 'frame-0003.png');
  assert.equal(mid.report.sheet, 'DRS Report');
  assert.deepEqual(mid.report.objects.map((item) => item.name), ['Title', 'Frame', 'Line 1']);
  assert.equal(mid.report.objects[1].picture, 'frame-0003.png');
  assert.equal(mid.report.objects[2].text, 'Instant: 2 s (page 1 of 1)');
  assert.doesNotMatch(JSON.stringify([mid, run.state('open')]), /[A-Za-z]:\\\\/);
});

test('evidence.vbs exports at a fixed PNG size and draws the review with its X range and cursor', windowsOnly, (t) => {
  const run = runEvidence(t, scenario());
  assert.equal(run.status, 'ok', run.message);
  const report = run.image('report-e5.png');
  const view = run.image('view.png');
  // ExportToImage(file, eImageExportTypePNG), 24 bits per pixel, UseRatio False, 1684 x 1191, the sheet's own landscape.
  assert.deepEqual(report[0], ['PNG', '2', '24', 'False', '1684', '1191', 'True', '1']);
  assert.deepEqual(view[0], ['PNG', '2', '24', 'False', '1684', '1191', 'True', '1']);
  assert.deepEqual(view.filter((row) => row[0] === 'A'), [['A', 'Chart 1', '0', '0.25', '3.5'], ['A', 'Chart 5', '0', '0.25', '3.5']]);
  // REPORT names are unique on a sheet, so each chart's curves carry the area's number.
  assert.deepEqual(view.filter((row) => row[0] === 'C'), [
    ['C', 'Curve 1_1', '1', '[1]/Time_s', '[1]/Written', ''],
    ['C', 'Curve 1_2', '4', '[3]/Time_s', '[3]/Level', ''],
    ['C', 'Cursor 1', '9', '', '', '2'],
    ['C', 'Curve 5_1', '1', '[2]/Time_s', '[2]/Cpu', ''],
    ['C', 'Cursor 5', '9', '', '', '2'],
  ]);
  assert.deepEqual(view.filter((row) => row[0] === 'I'), [['I', 'Picture 2', 'C:\\runs\\run-x\\frame-0003.png']]);
  assert.ok(view.some((row) => row[0] === 'T' && row[2] === 'Nearest packet: 3'));
  // The export settings, REPORT's sheets and its active sheet are as before.
  assert.equal(run.settings, '8|True|640|480');
  assert.equal(run.sheets, 'Operator sheet|Operator sheet|Second sheet');
});

test('evidence.vbs keeps every text of the drawn review inside its area: wrapped in the rows it has, else cut', windowsOnly, (t) => {
  const caption = 'Trace from this frame to the next written frame at 12.345678 s: 3 I/O Trace calls, 2 DETT events, 1 marker';
  assert.ok(caption.length > 100);
  const columns = Array.from({ length: 20 }, (_, i) => `[4]/Channel_${i}`);
  const longName = `Operator area ${'with a very long name '.repeat(6)}`.trim();
  assert.ok(longName.length >= 120);
  // Margins top, left, right, bottom in percent: the right 34 % for the caption, a one-row table, a one-row text box,
  // a narrow area with a long name.
  const areas = { 6: [50, 66, 0, 0], 7: [85, 66, 0, 10], 8: [80, 0, 70, 15], 9: [30, 0, 85, 40] };
  const run = runEvidence(t, scenario({ extra: [
    ['AREA', hex('Frame caption'), 'TextBox', ...areas[6], hex(`${caption}\r\nNearest packet: 3`)],
    ['AREA', hex('Long table'), 'ChannelTable', ...areas[7]], ...columns.map((name) => ['COLUMN', hex(name)]),
    ['AREA', hex('Short notes'), 'TextBox', ...areas[8], hex('first\r\nsecond\r\nthird')],
    ['AREA', hex(longName), 'TextBox', ...areas[9], hex('note')],
  ] }));
  assert.equal(run.status, 'ok', run.message);
  const texts = run.image('view.png').filter((row) => row[0] === 'T')
    .map(([, name, text, size, x, y, ratio, font]) => ({ name, text, size: Number(size), x: Number(x), y: Number(y), ratio: Number(ratio), font }));
  // The em widths below hold for report.vbs's DrsReportFont only.
  assert.deepEqual(texts.filter((item) => item.font !== 'Courier New').map((item) => item.name), []);
  const geometry = { 1: [0, 0, 50, 60], 4: [40, 0, 50, 0], 5: [50, 0, 0, 0], 2: [0, 50, 0, 40], 3: [60, 50, 0, 0], ...areas };
  // DIAdem draws a text to the right of and above its position (eRelativePositionRightTop): it covers [Y, Y + size].
  for (const { name, text, size, x, y, ratio } of texts) {
    const [top, left, right, bottom] = geometry[/ (\d+)/.exec(name)[1]];
    const ems = [...text].reduce((sum, c) => sum + (c.charCodeAt(0) >= 0x1100 ? 1.2 : 0.6), 0);
    assert.ok(x >= left && x + ems * size * ratio <= 100 - right - 0.5 + 1e-9, `${name} is wider than its area`);
    assert.ok(y >= bottom - 1e-9 && y + size <= 100 - top + 1e-9, `${name} is outside its area's height`);
  }
  const names = new Map(texts.filter((item) => item.name.startsWith('Area ')).map((item) => [item.name.slice(5), item]));
  for (const { name, size, y } of texts.filter((item) => /^(Text|Columns) /.test(item.name))) {
    const label = names.get(/ (\d+)/.exec(name)[1]);
    assert.ok(label && y + size <= label.y + 1e-9, `${name} overlaps its area's name`);
  }
  // An area at the very top of the sheet: its name ends at or below the page's top.
  assert.equal(geometry[1][0], 0);
  assert.ok(names.get('1').y + names.get('1').size <= 100 + 1e-9, 'the top area\'s name passes the page top');
  // A long name in a narrow area is one row, cut with "...".
  const cut = texts.filter((item) => item.name === 'Area 9');
  assert.equal(cut.length, 1);
  assert.ok(cut[0].text.endsWith('...') && longName.startsWith(cut[0].text.slice(0, -3)), cut[0].text);
  const shown = (prefix) => texts.filter((row) => row.name.startsWith(prefix)).map((row) => row.text);
  const lines = shown('Text 6_');
  assert.ok(lines.length > 2 && lines.slice(1, -1).every((line) => line.startsWith('    ')), lines.join('|'));
  assert.equal(lines.slice(0, -1).map((line) => line.trim()).join(' '), caption);
  assert.equal(lines.at(-1), 'Nearest packet: 3');
  const [table] = shown('Columns 7_');
  assert.equal(shown('Columns 7_').length, 1);
  assert.ok(table.endsWith('...') && columns.join(', ').startsWith(table.slice(0, -3)), table);
  assert.deepEqual(shown('Text 8_'), ['first...']);
  // The state records the areas' text and columns whole: only the drawing is fitted.
  const area = run.state('mid').view.sheets[1].areas;
  assert.equal(area[5].text, `${caption}\r\nNearest packet: 3`);
  assert.deepEqual(area[6].columns, columns);
});

test('evidence.vbs restores REPORT after a failed export', windowsOnly, (t) => {
  for (const failAt of [1, 2]) {
    const run = runEvidence(t, scenario({ extra: [['EXPORTFAIL', failAt]] }));
    assert.equal(run.status, 'error', `export ${failAt}`);
    assert.equal(run.code, 'diadem-failed');
    assert.match(run.message, /Export failed/);
    assert.equal(run.settings, '8|True|640|480');
    assert.equal(run.sheets, 'Operator sheet|Operator sheet|Second sheet');
    assert.ok(!run.files.includes('state-mid.txt'), 'no state of a position whose export failed');
  }
});

test('evidence.vbs refuses what it cannot take, and writes nothing', windowsOnly, (t) => {
  const cases = [
    ['no-review', scenario().filter((line) => line[0] !== 'OPEN')],
    ['not-review-layout', scenario({ extra: [['ACTIVE', hex('Operator VIEW sheet')]] })],
    ['report-busy', scenario({ extra: [['BUSY', hex('DRS Evidence view')]] })],
    ['report-busy', scenario({ extra: [['BUSY', hex('DRS Report')]] })],
    ['no-written-frame', scenario({ written: [0, 0, 0] })],
  ];
  for (const [code, lines] of cases) {
    const run = runEvidence(t, lines);
    assert.equal(`${run.status} ${run.code}`, `error ${code}`, run.message);
    assert.deepEqual(run.files, [], code);
    assert.equal(run.settings, '8|True|640|480', code);
    if (code !== 'report-busy') assert.equal(run.sheets, 'Operator sheet|Operator sheet|Second sheet', code);
  }
  const base = scratch(t);
  const full = join(base, 'full');
  mkdirSync(full);
  writeFileSync(join(full, 'left.txt'), 'x');
  const notEmpty = runEvidence(t, scenario(), { folder: full });
  assert.equal(`${notEmpty.status} ${notEmpty.code}`, 'error staging');
  assert.deepEqual(notEmpty.files, ['left.txt']);
  const missing = runEvidence(t, scenario(), { folder: join(base, 'missing') });
  assert.equal(`${missing.status} ${missing.code}`, 'error staging');
  // DIAdem's image export writes nothing below a folder whose name starts with a dot.
  const dotted = join(base, '.station', 'staging');
  mkdirSync(dotted, { recursive: true });
  const hidden = runEvidence(t, scenario(), { folder: dotted });
  assert.equal(`${hidden.status} ${hidden.code}`, 'error staging');
  assert.match(hidden.message, /starts with a dot/);
  assert.deepEqual(hidden.files, []);
});

// --- tools/native-evidence-produce.mjs -----------------------------------------------------------------------------

/** A state file as diadem/evidence.vbs writes it: UTF-16LE with a BOM, one path TAB kind TAB value per line. */
function stateText(position, extra = []) {
  const lines = [
    ['schema', 's', hex(STATE_SCHEMA)], ['position', 's', hex(position)],
    ['view.sheets[0].name', 's', hex('DRS Review')], ['view.sheets[0].areas[0].margins.top', 'n', '0.5'],
    ['view.sheets[0].areas[1].picture', 's', hex('frame-0003.png')], ['view.cursor.x1', 'n', position === 'open' ? '0.5' : '2'],
    ['view.shownRow', 'n', '3'], ['frame.e1.Gap', 'z', ''], ['report.objects[0].text', 's', hex('Instant: 2 s')],
    ['report.ratio', 'n', '1.414214'], ['flag', 'b', 'True'], ...extra,
  ];
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lines.map((line) => `${line.join('\t')}\n`).join(''), 'utf16le')]);
}

function staging(t, { base = scratch(t), extra = [], seed = 0 } = {}) {
  const dir = join(base, 'staging');
  mkdirSync(dir);
  for (const position of Object.values(A5_OUTPUTS)) writeFileSync(join(dir, `state-${position}.txt`), stateText(position, extra));
  for (const file of Object.values(A6_OUTPUTS)) {
    writeFileSync(join(dir, file), encodeRgba(6, 4, makeRgba(6, 4, (x, y) => [x * 40 + seed, y * 60, 128, 255])));
  }
  return dir;
}

test('the state becomes canonical JSON: sorted keys, two-space indent, LF, the same bytes for the same state', () => {
  const state = parseState(stateText('mid').toString('utf16le'));
  assert.deepEqual(state.view.sheets[0], { name: 'DRS Review', areas: [{ margins: { top: 0.5 } }, { picture: 'frame-0003.png' }] });
  assert.equal(state.frame.e1.Gap, null);
  assert.equal(state.flag, true);
  const json = canonicalJson(state);
  const reversed = (item) => (Array.isArray(item) ? item.map(reversed) : item !== null && typeof item === 'object'
    ? Object.fromEntries(Object.keys(item).reverse().map((key) => [key, reversed(item[key])])) : item);
  assert.equal(json, canonicalJson(reversed(state)));
  assert.match(json, /^\{\n {2}"flag": true,\n {2}"frame": \{/);
  assert.ok(json.endsWith('}\n'));
  assert.doesNotMatch(json, /\r/);
  assert.equal(canonicalJson({ b: [{ d: 1, c: 2 }], a: null }), '{\n  "a": null,\n  "b": [\n    {\n      "c": 2,\n      "d": 1\n    }\n  ]\n}\n');
});

test('the state refuses local paths and lines it cannot read', () => {
  const bad = (extra, localPaths) => () => parseState(stateText('mid', extra).toString('utf16le'), localPaths);
  assert.throws(bad([['view.sheets[0].areas[2].picture', 's', hex('C:\\runs\\a.png')]]), /not a bare file name/);
  assert.throws(bad([['frame.image', 's', hex('runs/a.png')]]), /not a bare file name/);
  assert.throws(bad([['view.sheets[0].areas[2].text', 's', hex('D:\\captures\\run')]]), /holds a local path/);
  assert.throws(bad([['view.sheets[0].areas[2].text', 's', hex('see \\\\server\\share')]], ['\\\\server\\share']), /holds a local path/);
  assert.throws(bad([['view.sheets[0].areas[2].text', 's', hex('at c:/Stations/One/x')]], ['C:\\stations\\one']), /holds a local path/);
  assert.throws(bad([['view.sheets[0].areas[2].text', 's', hex('First VI: C:\\x\\y.vi')]]), /holds a local path/);
  assert.throws(bad([['view.sheets[0].areas[2].text', 's', hex('First VI: d:/x/y.vi')]]), /holds a local path/);
  assert.throws(bad([['view.sheets[0].areas[2].text', 's', hex('First VI: \\\\server\\share\\y.vi')]]), /holds a local path/);
  assert.throws(bad([['view.sheets[0].areas[2].text', 's', hex('opened (C:/x)')]]), /holds a local path/);
  assert.throws(bad([['view.sheets[0].areas[2].text', 's', hex('file:///C:/x')]]), /holds a local path/);
  assert.doesNotThrow(bad([['view.sheets[0].areas[2].text', 's', hex('First VI: Lib.lvlib:Foo.vi')]]));
  assert.doesNotThrow(bad([['view.sheets[0].areas[2].text', 's', hex('see https://example.invalid/task/1')]]));
  for (const text of ['First VI: //private-server/captures/Example.vi', 'see \\/server\\share', 'see /\\server/share',
    'see \\\\server/share', '(//server/x)', 'file://server/share/x.vi', 'FILE://server/share', 'see https:\\\\server\\share',
    'https:///server/share', 'xhttps://server/share']) {
    assert.throws(bad([['view.sheets[0].areas[2].text', 's', hex(text)]]), /holds a local path/, text);
  }
  for (const text of ['see https://example.invalid/task/1', 'http://example.invalid/x', 'HTTPS://Example.invalid/a//b',
    'wss://example.invalid/s', 'First VI: Lib.lvlib:Foo.vi', '3 I/O Trace calls', 'and/or']) {
    assert.doesNotThrow(bad([['view.sheets[0].areas[2].text', 's', hex(text)]]), text);
  }
  assert.throws(bad([['view.cursor.x1', 'n', '1,5']]), /is not a number/);
  assert.throws(bad([['x', 'b', 'yes']]), /is not True or False/);
  assert.throws(bad([['x', 'q', '']]), /unknown kind/);
  assert.throws(bad([['view.shownRow', 'n', '4']]), /given twice/);
  assert.throws(bad([['view.sheets[2].name', 's', '']]), /skips an index/);
  assert.throws(() => parseState('schema\ts\t0041\n'), /is not diadem-reviewer-station\/a5-state@1/);
  assert.doesNotThrow(bad([['view.sheets[0].areas[2].text', 's', hex('Frame 2 at 2 s; arrival-timed: yes')]]));
});

test('finalize writes the four received files, and the same staging gives the same bytes', (t) => {
  const { root, head, git: run } = checkout(t);
  const base = scratch(t);
  const source = staging(t, { base });
  const first = dirs(t, mkdtempSync(join(base, 'one-')));
  const second = dirs(t, mkdtempSync(join(base, 'two-')));
  for (const target of [first, second]) {
    const result = finalize({ git: run, root, staging: source, ...target, commit: head });
    assert.equal(result.head, head);
    assert.equal(result.files.length, 4);
  }
  assert.deepEqual(readdirSync(first.a5).sort(), ['diadem-mid.received.json', 'diadem-open.received.json']);
  assert.deepEqual(readdirSync(first.a6).sort(), ['report-e5.received.png', 'view.received.png']);
  for (const [dir, other] of [[first.a5, second.a5], [first.a6, second.a6]]) {
    for (const name of readdirSync(dir)) assert.ok(readFileSync(join(dir, name)).equals(readFileSync(join(other, name))), name);
  }
  assert.equal(JSON.parse(readFileSync(join(first.a5, 'diadem-open.received.json'), 'utf8')).position, 'open');
  assert.ok(readFileSync(join(first.a6, 'view.received.png')).equals(readFileSync(join(source, 'view.png'))));
});

test('a write that fails after earlier outputs were written removes them, and says nothing was kept', (t) => {
  const { root, head, git: run } = checkout(t);
  const source = staging(t);
  const target = dirs(t);
  const attempted = [];
  const write = (item) => {
    attempted.push(item.target);
    if (attempted.length === 4) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    writeOutput(item);
  };
  assert.throws(() => finalize({ git: run, root, staging: source, ...target, commit: head, write }),
    (error) => error instanceof Refusal && /^a received file could not be written \(ENOSPC\); nothing was kept$/.test(error.message));
  assert.equal(attempted.length, 4);
  assert.deepEqual([...readdirSync(target.a5), ...readdirSync(target.a6)], []);
});

test('a write that leaves a partial file is removed with the rest; a file another writer put first is kept', (t) => {
  const { root, head, git: run } = checkout(t);
  const source = staging(t);
  const nothingKept = (error) => error instanceof Refusal && /; nothing was kept$/.test(error.message);
  const partial = dirs(t);
  let count = 0;
  const torn = (item) => {
    if (++count === 3) {
      writeFileSync(item.target, 'half');
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }
    writeOutput(item);
  };
  assert.throws(() => finalize({ git: run, root, staging: source, ...partial, commit: head, write: torn }), nothingKept);
  assert.deepEqual([...readdirSync(partial.a5), ...readdirSync(partial.a6)], []);
  const raced = dirs(t);
  let foreign = null;
  count = 0;
  const race = (item) => {
    if (++count === 3) {
      foreign = item.target;
      writeFileSync(foreign, 'not ours');
    }
    writeOutput(item);
  };
  assert.throws(() => finalize({ git: run, root, staging: source, ...raced, commit: head, write: race }),
    (error) => nothingKept(error) && /\(EEXIST\)/.test(error.message));
  assert.equal(readFileSync(foreign, 'utf8'), 'not ours');
  assert.deepEqual([...readdirSync(raced.a5), ...readdirSync(raced.a6)], [basename(foreign)]);
});

test('preflight and finalize refuse, writing nothing, as tools/native-evidence.mjs refuses', (t) => {
  const { root, head, git: run } = checkout(t);
  const empty = (target) => [...readdirSync(target.a5), ...readdirSync(target.a6)];
  assert.throws(() => checkNames(['view', '-view']), /breaks the name rule/);
  assert.throws(() => checkNames(['report e5']), /breaks the name rule/);
  const target = dirs(t);
  assert.throws(() => preflight({ git: run, root, ...target, a6Names: ['view', 'report.e5'] }), /breaks the name rule/);
  const inside = join(root, 'ignored', 'a5');
  mkdirSync(inside, { recursive: true });
  assert.throws(() => preflight({ git: run, root, a5: inside, a6: target.a6 }), Refusal);
  const nested = join(scratch(t), 'other');
  mkdirSync(nested);
  git(nested, 'init', '-q');
  assert.throws(() => preflight({ git: run, root, a5: nested, a6: target.a6 }), /git working tree/);
  writeFileSync(join(target.a6, 'view.received.png'), 'old');
  assert.throws(() => preflight({ git: run, root, ...target }), /already holds received files/);
  rmSync(join(target.a6, 'view.received.png'));
  // finalize checks again, so a file left in the checkout after DIAdem ran is still refused.
  const source = staging(t);
  writeFileSync(join(root, 'stray.txt'), 'x');
  assert.throws(() => finalize({ git: run, root, staging: source, ...target, commit: head }), /changes or untracked files|untracked/);
  rmSync(join(root, 'stray.txt'));
  assert.throws(() => finalize({ git: run, root, staging: source, ...target, commit: '0'.repeat(40) }), Refusal);
  rmSync(join(source, 'view.png'));
  assert.throws(() => finalize({ git: run, root, staging: source, ...target, commit: head }), /DIAdem did not write view\.png/);
  writeFileSync(join(source, 'view.png'), 'not a png');
  assert.throws(() => finalize({ git: run, root, staging: source, ...target, commit: head }), /view\.png is not a PNG/);
  const leaky = staging(t, { extra: [['frame.image', 's', hex('C:\\runs\\a.png')]] });
  assert.throws(() => finalize({ git: run, root, staging: leaky, ...target, commit: head }), /not a bare file name/);
  assert.deepEqual(empty(target), []);
  // The command line: one line, nothing written.
  const stdout = output();
  writeFileSync(join(root, 'stray.txt'), 'x');
  assert.equal(main(['preflight', '--a5-received', target.a5, '--a6-received', target.a6], { stdout, root, git: run }), 1);
  assert.match(stdout.text(), /^REFUSED: .*; nothing was written\.\n$/);
  const stderr = output();
  assert.equal(main(['finalize', '--commit', 'abc', '--staging', source, '--a5-received', target.a5, '--a6-received', target.a6], { stderr, root, git: run }), 2);
  assert.match(stderr.text(), /^Usage:/);
  assert.equal(main(['preflight', '--a5-received', target.a5], { stderr: output(), root, git: run }), 2);
  assert.deepEqual(empty(target), []);
});

test('the received files pass tools/native-evidence.mjs --dry-run against a self-approved set', async (t) => {
  const { root, head, git: run } = checkout(t);
  const base = scratch(t);
  const target = dirs(t, base);
  const source = staging(t, { base: mkdtempSync(join(base, 's-')), seed: 3 });
  const stdout = output();
  assert.equal(main(['finalize', '--commit', head, '--staging', source, '--a5-received', target.a5, '--a6-received', target.a6], { stdout, root, git: run }), 0);
  assert.equal(stdout.text(), `wrote 4 received files on ${head}\n`);
  const approved = { a5: join(base, 'a5-approved'), a6: join(base, 'a6-approved') };
  mkdirSync(approved.a5);
  mkdirSync(approved.a6);
  for (const name of Object.keys(A5_OUTPUTS)) copyFileSync(join(target.a5, `${name}.received.json`), join(approved.a5, `${name}.approved.json`));
  const images = {};
  for (const name of Object.keys(A6_OUTPUTS)) {
    copyFileSync(join(target.a6, `${name}.received.png`), join(approved.a6, `${name}.approved.png`));
    images[name] = { sha256: sha256(readFileSync(join(approved.a6, `${name}.approved.png`))), maxDifferentPixels: 0 };
  }
  writeFileSync(join(approved.a6, 'a6-approval.json'), JSON.stringify({
    schema: A6_SCHEMA, approvedBy: 'dry-run-only', approvedAt: '2026-12-08T00:00:00Z', channelTolerance: 0, images,
  }));
  const posted = output();
  const fetch = async () => assert.fail('a dry run posts nothing');
  assert.equal(await evidenceMain(['--commit', head, '--dry-run', '--repo', 'o/n', '--a5-approved', approved.a5, '--a5-received', target.a5,
    '--a6-approved', approved.a6, '--a6-received', target.a6], { env: {}, fetch, stdout: posted, root, token: 't' }), 0);
  assert.match(posted.text(), /"context":"drs\/A5","state":"success","description":"pass: 2 of 2 state files equal"/);
  assert.match(posted.text(), /"context":"drs\/A6","state":"success","description":"pass: 2 of 2 images match; same size; 0 px differ, max 0\.0000%"/);
});

test('evidence.vbs output through finalize gives byte-identical A5 files on two runs', windowsOnly, (t) => {
  const { root, head, git: run } = checkout(t);
  const outputs = [];
  for (const name of ['one', 'two']) {
    const result = runEvidence(t, scenario());
    assert.equal(result.status, 'ok', result.message);
    for (const file of Object.values(A6_OUTPUTS)) writeFileSync(join(result.staging, file), encodeRgba(2, 2, makeRgba(2, 2, () => [1, 2, 3, 255])));
    const target = dirs(t, mkdtempSync(join(scratch(t), `${name}-`)));
    finalize({ git: run, root, staging: result.staging, ...target, commit: head, localPaths: [result.staging] });
    outputs.push(target.a5);
  }
  for (const name of readdirSync(outputs[0])) {
    assert.ok(readFileSync(join(outputs[0], name)).equals(readFileSync(join(outputs[1], name))), name);
  }
});

test('the PowerShell entry refuses bad arguments and received directories inside git before DIAdem', windowsOnly, (t) => {
  const target = dirs(t);
  const run = (...args) => spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS1, ...args],
    { encoding: 'utf8', env: { ...process.env, DRS_DIADEM_STUB: '' } });
  const usage = run('-RunFolder', 'x', '-StationRoot', 'y', '-A5Received', target.a5);
  assert.equal(usage.status, 2, usage.stderr);
  assert.equal(usage.stdout, '');
  assert.match(usage.stderr.trim(), /^-A6Received is required\. Use: native-evidence-produce\.ps1/);
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const inside = run('-RunFolder', 'x', '-StationRoot', 'y', '-A5Received', repo, '-A6Received', target.a6);
  assert.equal(inside.status, 1, inside.stderr);
  assert.equal(inside.stdout, '');
  assert.match(inside.stderr.trim(), /^REFUSED: .*; nothing was written\.$/);
  assert.deepEqual([...readdirSync(target.a5), ...readdirSync(target.a6)], []);
});


// Runs PowerShell with tools/drs-entry.ps1 and the named functions of the producer, taken from its syntax tree so the
// entry's body (which needs DIAdem) does not run. Returns stdout's lines.
function runEntryFunctions(names, body) {
  const entry = fileURLToPath(new URL('../tools/drs-entry.ps1', import.meta.url));
  const script = [
    `. '${entry}'`,
    `$ast = [Management.Automation.Language.Parser]::ParseFile('${PS1}', [ref] $null, [ref] $null)`,
    ...names.map((name) => `. ([scriptblock]::Create($ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq '${name}' }, $true).Extent.Text))`),
    ...body,
  ].join('\n');
  const child = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim().split(/\r?\n/);
}

// The outer finally needs a DIAdem that does not close, so its message is tested through the function it throws.
test('a failed step whose DIAdem did not close keeps its cause and exit code and says to close DIAdem without saving', windowsOnly, () => {
  const [known, unknown] = runEntryFunctions(['Get-DrsNotClosedFailure'], [
    "try { Stop-DrsEntry $DrsExit.NotConfirmed 'DIAdem refused ScriptStart of DrsEvidenceRun. See the DIAdem window; no received file was written.' } catch { $known = $_.Exception }",
    '$a = Get-DrsNotClosedFailure $known',
    "$b = Get-DrsNotClosedFailure ([IO.IOException]::new('pipe broken'))",
    "foreach ($e in $a, $b) { [Console]::Out.WriteLine(('{0}|{1}' -f $e.Data['DrsExitCode'], $e.Message)) }",
  ]);
  assert.equal(known, '8|DIAdem refused ScriptStart of DrsEvidenceRun. See the DIAdem window; no received file was written. '
    + 'DIAdem did not close either: close it without saving.');
  assert.match(unknown, /^1\|The station failed unexpectedly: pipe broken\. .* DIAdem did not close either: close it without saving\.$/);
});

test('only the one DIAdem started after the launch is the producer\'s to close; a foreign or ambiguous one never is', windowsOnly, () => {
  const lines = runEntryFunctions(['Select-DrsOwnedDIAdem'], [
    '$launch = [DateTime]::new(2026, 12, 8, 3, 0, 0)',
    '$cases = [ordered]@{',
    "  'one owned' = @([pscustomobject]@{ Id = 11; StartTime = $launch.AddSeconds(2) })",
    "  'one foreign' = @([pscustomobject]@{ Id = 12; StartTime = $launch.AddSeconds(-1) })",
    "  'foreign and owned' = @([pscustomobject]@{ Id = 12; StartTime = $launch.AddSeconds(-1) }, [pscustomobject]@{ Id = 13; StartTime = $launch })",
    "  'two after' = @([pscustomobject]@{ Id = 14; StartTime = $launch.AddSeconds(1) }, [pscustomobject]@{ Id = 15; StartTime = $launch.AddSeconds(3) })",
    "  'none' = @()",
    '}',
    'foreach ($name in $cases.Keys) {',
    '  $script:instances = $cases[$name]',
    '  function Get-DrsDIAdemInstances { return $script:instances }',
    '  try {',
    '    $owned = Select-DrsOwnedDIAdem $launch',
    "    [Console]::Out.WriteLine(('{0}|{1}' -f $name, $(if ($null -eq $owned) { 'none' } else { $owned.Id })))",
    '  } catch {',
    "    [Console]::Out.WriteLine(('{0}|stop {1}|{2}' -f $name, $_.Exception.Data['DrsExitCode'], $_.Exception.Message))",
    '  }',
    '}',
  ]);
  assert.deepEqual(lines, ['one owned|11', 'one foreign|none', 'foreign and owned|13', 'two after|stop 7|2 DIAdem processes (ids 14, 15) '
    + 'started while the review opened, so this tool closes none. Close each without saving; no received file was written.', 'none|none']);
});

test('a received directory in the run folder or station root, also through a junction, is refused, writing nothing', (t) => {
  const { root, head, git: run } = checkout(t);
  const base = scratch(t);
  const runFolder = join(base, 'run');
  const stationRoot = join(base, 'station');
  const outside = dirs(t, mkdtempSync(join(base, 'out-')));
  const inRun = join(runFolder, 'evidence', 'a5');
  mkdirSync(inRun, { recursive: true });
  mkdirSync(join(stationRoot, 'a6'), { recursive: true });
  const link = join(base, 'link');
  symlinkSync(join(runFolder, 'evidence'), link, 'junction');
  const inputs = [runFolder, stationRoot];
  const inside = /received directory is the run folder or station root or inside one/;
  assert.throws(() => preflight({ git: run, root, a5: inRun, a6: outside.a6, inputs }), inside);
  assert.throws(() => preflight({ git: run, root, a5: outside.a5, a6: runFolder, inputs }), inside);
  assert.throws(() => preflight({ git: run, root, a5: outside.a5, a6: join(stationRoot, 'a6'), inputs }), inside);
  assert.throws(() => preflight({ git: run, root, a5: join(link, 'a5'), a6: outside.a6, inputs }), inside);
  for (const dotted of [join(runFolder, '..received', 'a5'), join(stationRoot, '..received')]) {
    mkdirSync(dotted, { recursive: true });
    assert.throws(() => preflight({ git: run, root, a5: dotted, a6: outside.a6, inputs }), inside);
  }
  const sibling = join(runFolder, '..', 'other');
  mkdirSync(sibling);
  assert.doesNotThrow(() => preflight({ git: run, root, a5: sibling, a6: outside.a6, inputs }));
  assert.doesNotThrow(() => preflight({ git: run, root, ...outside, inputs }));
  const source = staging(t);
  assert.throws(() => finalize({ git: run, root, staging: source, a5: join(link, 'a5'), a6: outside.a6, commit: head, localPaths: inputs }), inside);
  const stdout = output();
  assert.equal(main(['preflight', '--a5-received', join(link, 'a5'), '--a6-received', outside.a6, '--forbid', runFolder, '--forbid', stationRoot],
    { stdout, root, git: run }), 1);
  assert.match(stdout.text(), /^REFUSED: the A5 received directory is the run folder or station root or inside one/);
  assert.deepEqual([...readdirSync(inRun), ...readdirSync(outside.a5), ...readdirSync(outside.a6)], []);
});

test('a staging file older than the checkout is refused before any output is written', (t) => {
  const { root, head, git: run } = checkout(t);
  const source = staging(t);
  const target = dirs(t);
  const old = new Date(Date.now() - 3600 * 1000);
  utimesSync(join(source, 'report-e5.png'), old, old);
  assert.throws(() => finalize({ git: run, root, staging: source, ...target, commit: head }),
    /a staging file is older than the checkout of this commit/);
  assert.deepEqual([...readdirSync(target.a5), ...readdirSync(target.a6)], []);
});

test('a refusal of open-review on stderr is its own line with exit 8 and still closes the DIAdem it started', windowsOnly, (t) => {
  const stub = join(scratch(t), 'open-review.ps1');
  writeFileSync(stub, "[Console]::Error.WriteLine('The run folder holds no finished run. Choose a finished run.')\r\nexit 4\r\n");
  const lines = runEntryFunctions(['Invoke-DrsChild', 'Select-DrsOwnedDIAdem', 'Get-DrsNotClosedFailure', 'Invoke-DrsEvidenceSession'], [
    'function Get-DrsDIAdemInstances { return @([pscustomobject]@{ Id = 4242; StartTime = [DateTime]::Now }) }',
    'function Close-DrsDIAdem([int] $Id) { [Console]::Out.WriteLine("close $Id"); return $true }',
    `try { $null = Invoke-DrsEvidenceSession 'run' 'station' '${stub}' } catch { [Console]::Out.WriteLine(('{0}|{1}' -f $_.Exception.Data['DrsExitCode'], $_.Exception.Message)) }`,
  ]);
  assert.deepEqual(lines, ['close 4242', '8|tools/open-review.ps1 did not open the run (exit 4): The run folder holds no finished run. Choose a finished run.']);
});

test('a refusal of the Node.js step is its own line with exit 1, also after a stderr warning', windowsOnly, (t) => {
  const stub = join(scratch(t), 'node-refusal.mjs');
  writeFileSync(stub, "process.stderr.write('(node:1) Warning: a warning\\n');\nprocess.stdout.write('REFUSED: the checkout is dirty; nothing was written.\\n');\nprocess.exitCode = 1;\n");
  const lines = runEntryFunctions(['Invoke-DrsChild', 'Invoke-DrsEvidenceNode'], [
    `$DrsEvidenceNode = '${stub}'`,
    "try { $null = Invoke-DrsEvidenceNode @('preflight') } catch { [Console]::Out.WriteLine(('{0}|{1}' -f $_.Exception.Data['DrsExitCode'], $_.Exception.Message)) }",
  ]);
  assert.deepEqual(lines, ['1|REFUSED: the checkout is dirty; nothing was written.']);
});
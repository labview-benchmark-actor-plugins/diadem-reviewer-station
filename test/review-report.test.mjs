import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { StubDriver } from '../src/agent-stub.mjs';
import { RUN_FILE } from '../src/convert.mjs';
import { placeholderPng } from '../src/synthetic-run.mjs';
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

function runScript(lines) {
  const child = spawnSync('cscript.exe', ['//nologo', SCRIPT], {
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

// The stand-in writes a page as PAGE, then a T line per text and an I line per image, in the order they were added.
async function readPages(file) {
  const pages = [];
  for (const line of (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean)) {
    const fields = line.split('\t');
    if (fields[0] === 'PAGE') pages.push({ texts: [], images: [] });
    else if (fields[0] === 'T') {
      const [, name, x, y, anchor, size, text] = fields;
      pages.at(-1).texts.push({ name, x: Number(x), y: Number(y), anchor: Number(anchor), size: Number(size), text: unhex(text) });
    } else if (fields[0] === 'I') {
      const [, name, x1, x2, y1, y2, file] = fields;
      pages.at(-1).images.push({ name, box: [x1, x2, y1, y2].map(Number), file: unhex(file) });
    } else assert.fail(`unexpected line ${line}`);
  }
  return pages;
}

// DIAdem shows one @ for three in a REPORT text, so the page's text as a reader sees it.
const shown = (text) => text.replaceAll('@@@', '@');

// A page's lines, a long line put back together from the lines it goes on in (indented by four spaces).
function pageLines(page) {
  const lines = [];
  for (const text of page.texts.slice(1)) {
    assert.ok(text.text.length <= 110, text.text);
    if (text.text.startsWith('    ')) lines[lines.length - 1] += ` ${text.text.slice(4)}`;
    else lines.push(text.text);
  }
  return lines.map(shown);
}

const near = (text, value, where) => assert.ok(Math.abs(Number.parseFloat(text) - value) < 0.0006, `${where}: ${text} is not ${value}`);

// What one page holds, against the stub's state at the page's instant and the page's own frame row.
function checkPage(page, { title, number, count, frameRow, x, state, column, runDir, nanCurve, where }) {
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
  const { E1 } = state;
  if (!state.ShownRow) {
    assert.equal(next(), 'Trace: none before the first written frame.', where);
  } else {
    const interval = /^Interval: (none|-?[\d.]+ ms)/.exec(next());
    if (state.frame.intervalS === null) assert.equal(interval[1], 'none', where);
    else near(interval[1], state.frame.intervalS * 1000, where);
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
    [['X', 'clipids', token('fixture-middle'), token('s-at')], { report: 'clip-+0.200000s-to-+0.600000s-2.pdf', pages: [[3, 0.2], [4, 0.2], [6, 0.6]],
      title: ['Clip from marker 2 at 0.2 s to marker 3 at 0.6 s', 'From: marker 2, user-marker \'invented middle marker\'', 'To: marker 3, station-marker \'at @@Now@@\''] }],
    [['X', 'clip', token(3), token(2)], { code: 'clip-order' }],
    [['X', 'clip', token(2), token(2)], { code: 'clip-same-marker' }],
    [['X', 'clip', token(4), token(5)], { code: 'empty-clip' }],
    [['X', 'clip', token(0), token(2)], { code: 'marker-not-found' }],
    [['X', 'clip', token(1), token(6)], { code: 'marker-not-found' }],
    [['X', 'clip', token(1.5), token(2)], { code: 'marker-not-found' }],
    [['X', 'clipids', token('fixture-start'), token('nope')], { code: 'marker-not-found' }],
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
    [select('report-clip', [hex('2|s-at')]), { log: (dir) => `defaults:${hex('2|3')};message:${hex(`Report saved: ${join(dir, 'clip-+0.200000s-to-+0.600000s-3.pdf')} (3 pages).`)}` }],
    [select('report-clip', ['N']), { log: () => `defaults:${hex('2|3')}` }],
    [select('report-clip', [hex('3|2')]), { log: () => `defaults:${hex('2|3')};message:${hex('[DRS-REPORT:clip-order] The first marker is after the second; give the earlier marker first. Nothing was saved.')}` }],
    [['X', 'othersheet']],
    [['X', 'cursor'], { error: 'Activate the DRS Review sheet first.' }],
  ];
  const results = runScript([...load, ['REVIEW', hex(tdms)], ...ops.map(([line]) => line)]);
  assert.equal(results.length, ops.length);
  const made = [];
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
        column, runDir: file.properties.lba_run_dir, nanCurve, where: `${where}, page ${p + 1}`,
      });
    }
  }
  made.push('cursor-at-+0.200000s-3.pdf', 'clip-+0.200000s-to-+0.600000s-3.pdf');
  assert.deepEqual((await readdir(reports)).sort(), made.sort(), 'only the reports made, and no partial file');
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');
  assert.deepEqual(await readFile(tdms), tdmsBytes, 'run.tdms is never written');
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
  none.push(['REVIEW', hex(join(stationRunDir, RUN_FILE))], ['X', 'clip', token(1), token(2)]);
  const [empty] = runScript(none);
  assert.equal(empty.status, 'error');
  assert.match(empty.value, /^\[DRS-REPORT:no-markers\] /);
  assert.deepEqual(await readdir(join(stationRunDir, 'reports')), ['clip-+0.000000s-to-+1.990000s.pdf']);
});

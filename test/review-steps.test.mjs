import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { StubDriver } from '../src/agent-stub.mjs';
import { readStationMarkers, RUN_FILE, STATION_MARKERS_FILE, UNREADABLE_LABEL } from '../src/convert.mjs';
import { placeholderPng } from '../src/synthetic-run.mjs';
import { readTdms } from '../src/tdms-reader.mjs';
import { agentFixture, treeDigest } from './helpers/agent-fixture.mjs';

const TOOL = fileURLToPath(new URL('../tools/station-marker.mjs', import.meta.url));
const TOOLS = dirname(TOOL);
const SCRIPT = fileURLToPath(new URL('./review-steps.wsf', import.meta.url));
const EMOJI = '\u{1F600}';
const exactly = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
// The converter's reason for refusing a label DIAdem 2026 cannot read, as the tool and the review give it.
const TOOL_UNREADABLE = exactly(`The station marker was refused: ${UNREADABLE_LABEL}. Nothing was saved.`);
const REVIEW_UNREADABLE = `${UNREADABLE_LABEL[0].toUpperCase()}${UNREADABLE_LABEL.slice(1)}; nothing was saved.`;
const hex = (text) => Array.from({ length: text.length },
  (_, i) => text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')).join('');
const unhex = (text) => String.fromCharCode(...(text.match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)));

function tool(args) {
  return spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
}

async function readResult(file) {
  const bytes = await readFile(file);
  assert.equal(bytes.subarray(0, 2).toString('hex'), 'fffe', 'UTF-16LE with a byte order mark');
  const [status, id, message, rest] = bytes.subarray(2).toString('utf16le').split('\r\n');
  assert.equal(rest, '');
  await rm(file);
  return { status, id, message };
}

async function tdmsMarkers(stationRunDir) {
  const { groups } = readTdms(await readFile(join(stationRunDir, RUN_FILE)));
  const values = (name) => groups.get('Markers').channels.get(name).values;
  return values('Id').map((id, i) => ({ id, kind: values('Kind')[i], label: values('Label')[i], instantS: values('Time_s')[i] }));
}

test('T-023 P4: tools/station-marker.mjs saves a station marker beside the run and converts the run again', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-station-marker-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const { run, args } = await agentFixture(parent);
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const before = await treeDigest(run.runDir);
  const result = join(parent, 'result.txt');
  const common = ['--run-folder', run.runDir, '--station-root', args.stationRoot, '--result', result];
  const label = '\u2713'.repeat(80);

  let child = tool(['add', '--instant-ns=-5000000', `--label-hex=${hex(label)}`, ...common]);
  assert.equal(child.status, 0, child.stderr);
  const added = await readResult(result);
  assert.equal(added.status, 'ok');
  assert.match(added.id, /^s-[0-9a-f-]{36}$/);
  assert.equal(added.message, '');
  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => [m.id, m.kind, m.instantMs, m.label]),
    [[added.id, 'station-marker', -5, label]]);
  assert.deepEqual((await tdmsMarkers(stationRunDir)).filter((m) => m.kind === 'station-marker'),
    [{ id: added.id, kind: 'station-marker', label, instantS: -0.005 }]);

  const sidecar = await readFile(join(stationRunDir, STATION_MARKERS_FILE));
  for (const [argv, pattern] of [
    [['add', '--instant-ns=0', `--label-hex=${hex(`x${label}`)}`], /at most 80 characters.*Nothing was saved\.$/],
    [['add', '--instant-ns=0', `--label-hex=${hex(`a${EMOJI}`)}`], TOOL_UNREADABLE],
    [['add', '--instant-ns=0', '--label-hex=D83D'], TOOL_UNREADABLE],
    [['add', '--instant-ns=0', '--label-hex=00e'], /--label-hex must be UTF-16 code units of four hex digits each\. Nothing was saved\.$/],
    [['add', '--instant-ns=86400000000001'], /within a day of the run's first frame\. Nothing was saved\.$/],
    [['add', '--instant-ns=1.5'], /give --instant-ns as whole nanoseconds\. Nothing was saved\.$/],
    [['add', '--instant-ns=0', '--bogus=1'], /was given Unknown option '--bogus'.*Nothing was saved\.$/],
    [['move', '--instant-ns=0'], /give the action add or remove\. Nothing was saved\.$/],
    [['remove', '--id-hex='], /give the id of the station marker to remove\. Nothing was saved\.$/],
    [['remove', `--id-hex=${hex('s-unknown')}`], /^That station marker is no longer in the station's markers; nothing was removed\.$/],
  ]) {
    child = tool([...argv, ...common]);
    assert.equal(child.status, 1, argv.join(' '));
    const refused = await readResult(result);
    assert.equal(refused.status, 'refused', argv.join(' '));
    assert.equal(refused.id, '');
    assert.match(refused.message, pattern);
  }
  assert.deepEqual(await readFile(join(stationRunDir, STATION_MARKERS_FILE)), sidecar, 'a refused step leaves the sidecar unchanged');

  child = tool(['remove', `--id-hex=${hex(added.id)}`, ...common]);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(await readResult(result), { status: 'ok', id: added.id, message: '' });
  assert.deepEqual(await readStationMarkers(stationRunDir), []);
  assert.deepEqual((await tdmsMarkers(stationRunDir)).map((m) => m.kind), ['user-marker', 'user-marker', 'user-marker']);

  const inRun = join(run.runDir, 'result.txt');
  for (const [argv, message] of [
    [['--result', inRun], /Give --result outside the LBA run folder; nothing was saved\./],
    [[], /Give --result; nothing was saved\./],
  ]) {
    child = tool(['add', '--instant-ns=0', '--run-folder', run.runDir, '--station-root', args.stationRoot, ...argv]);
    assert.equal(child.status, 2);
    assert.match(child.stderr, message);
  }
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');
  assert.deepEqual(await readStationMarkers(stationRunDir), []);
});

// The exact double, so VBScript holds the value the converter wrote: (high * 2^26 + low) * 2^exponent.
function token(value) {
  if (value === null) return 'N';
  if (typeof value === 'string') return `S${hex(value)}`;
  if (typeof value === 'bigint') return token(Number(value));
  if (Number.isNaN(value)) return 'M';
  assert.ok(Number.isFinite(value), `no token for ${value}`);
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

function runScript(lines, env) {
  const child = spawnSync('cscript.exe', ['//nologo', SCRIPT], {
    input: `${lines.map((line) => line.join('\t')).join('\r\n')}\r\n`, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  const output = child.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split('\t'));
  assert.deepEqual(output[0], ['U', 'ok'], 'VBScript unit checks');
  return output.slice(1);
}

const MENU = ['frame:first', 'frame:previous', 'frame:next', 'frame:last', 'marker:previous', 'marker:next',
  'gap:previous', 'gap:next', 'dett:previous', 'dett:next', 'visa:previous', 'visa:next', 'marker-add'];

test('T-023 P2, P4, P5, E1, E2, E3: the review steps, caption, timing sheet and context menu agree with the agent stub', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'drs-review-steps-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  // DIAdem cannot read a label with a character outside the Basic Multilingual Plane, so its remove entry says so. Such a
  // label is refused when added through the review, but a sidecar can already hold one.
  const stationLabel = `Estaci\u00f3n \u2713 ${EMOJI}`;
  const readableLabel = `Estaci\u00f3n \u2713`;
  const removeText = {
    'drs-review/marker-remove:s-fixture-station': 'Remove station marker (label not readable in DIAdem)',
    'drs-review/marker-remove:s-fixture-readable': `Remove station marker '${readableLabel}'`,
  };
  const { run, args } = await agentFixture(parent, {
    stationMarkers: [
      { instantMs: 250, label: stationLabel, id: 's-fixture-station' },
      { instantMs: 200, label: readableLabel, id: 's-fixture-readable' },
    ],
  });
  const stationRunDir = join(args.stationRoot, basename(run.runDir));
  const tdms = join(stationRunDir, RUN_FILE);
  const file = readTdms(await readFile(tdms));
  const column = (group, name) => file.groups.get(group).channels.get(name).values;
  for (const image of column('Frames', 'Image')) if (image) await writeFile(join(run.runDir, image), placeholderPng(4, 4));
  const before = await treeDigest(run.runDir);
  const temp = join(parent, 'temp');
  await mkdir(temp);
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const env = { ...process.env, TEMP: temp, TMP: temp, [pathKey]: `${dirname(process.execPath)}${delimiter}${process.env[pathKey]}` };

  const lines = [];
  for (const [name, value] of Object.entries(file.properties)) {
    if (typeof value === 'string' || typeof value === 'number') lines.push(['P', hex(name), token(value)]);
  }
  for (const group of ['Frames', 'DettEvents', 'VisaCalls', 'Markers']) {
    const { properties, channels } = file.groups.get(group);
    for (const [name, value] of Object.entries(properties)) if (typeof value === 'number') lines.push(['G', group, name, token(value)]);
    for (const [name, channel] of channels) if (channel.type !== 'timestamp') lines.push(['C', group, name, ...channel.values.map(token)]);
  }
  lines.push(['TIMING'], ['REVIEW', hex(tdms), hex(TOOLS)]);

  // Each operation's expected cursor, selected row and trace come from the agent stub on the same run.
  const driver = new StubDriver();
  await driver.open({}, { ...args, stationRunDir, matches: (value, selector) => value === selector });
  const ops = [];
  const at = () => ({ instantS: driver.instantS, state: driver.stateAt(driver.instantS) });
  const set = async (x) => {
    await driver.cursorSet({ instantS: x });
    ops.push({ line: ['X', 'set', token(x)], value: '', ...at() });
  };
  const step = async (line, args, { menu = false, log = '' } = {}) => {
    let row = 0;
    try {
      row = (await driver.cursorStep(args)).selection.row;
    } catch (error) {
      if (error?.code !== 'step-boundary') throw error;
    }
    ops.push({ line: ['X', ...line], value: menu ? '' : String(row), log, ...at(),
      note: row ? [`Stepped to the ${args.direction} `, `, row ${row}.`] : [`No ${args.direction} `, '; the cursor stays.'] });
    return row;
  };
  const any = (value) => value === undefined ? '*' : token(value);
  const dett = (direction, eventType, vi) => step(['dett', direction, any(eventType), any(vi)], { by: 'dett', direction, eventType, vi });
  const visa = (direction, minimumDurationS) => step(['visa', direction, token(minimumDurationS)], { by: 'visa', direction, minimumDurationS });
  const select = (tag, answers = []) => ['select', hex(`drs-review/${tag}`), answers.join(',')];
  const message = (text) => `message:${hex(text)}`;
  const defaults = (text) => `defaults:${hex(text)}`;
  // The type and VI of the first DETT event at the shown frame, or none.
  const dettDefaults = () => {
    const first = at().state.E1.dett[0];
    return defaults(first ? `${first.eventType}|${first.vi}` : '|');
  };

  await set(0);
  for (const direction of ['previous', 'next', 'next', 'next', 'next', 'previous', 'first', 'last']) {
    await step(['frame', direction], { by: 'frame', direction });
  }
  await set(-0.1);
  await step(['frame', 'previous'], { by: 'frame', direction: 'previous' });
  await step(['frame', 'next'], { by: 'frame', direction: 'next' });
  await set(-0.1);
  for (const direction of ['next', 'next', 'next', 'next', 'next', 'previous', 'previous']) {
    await step(['marker', direction], { by: 'marker', direction });
  }
  await set(-0.1);
  for (const direction of ['next', 'next', 'next', 'next', 'previous']) await step(['gap', direction], { by: 'gap', direction });
  await set(-0.1);
  for (const direction of ['next', 'next', 'next', 'previous', 'previous']) await dett(direction, 26);
  await set(0.15);
  for (const direction of ['next', 'next', 'previous']) await dett(direction, undefined, 'Invented VI 1.vi');
  await set(-1);
  for (const direction of ['next', 'next']) await dett(direction, 27, 'Invented VI 1.vi');
  await set(1);
  for (const direction of ['previous', 'previous', 'previous']) await dett(direction);
  await set(-0.1);
  for (const direction of ['next', 'next', 'next', 'previous']) await visa(direction, 0.0015);
  await set(-0.1);
  await dett('next', 26);
  await set(0.21);
  assert.equal(await dett('previous', 26), 5, 'a moved cursor starts the step from the cursor again');
  for (const x of [0.16, 0.24, 0.45, 0.62, 0.6, 0.7, 2]) await set(x);

  // The context menu: free IDs from 22000 down, and Remove for a station marker at the cursor.
  await set(0.25);
  ops.push({ line: ['X', 'menu'], menu: [...MENU, `marker-remove:s-fixture-station`], ...at() });
  await set(0.2);
  ops.push({ line: ['X', 'menu'], menu: [...MENU, 'marker-remove:s-fixture-readable'], ...at() });
  await set(0.21);
  ops.push({ line: ['X', 'menu'], menu: MENU, ...at() });
  await set(-0.1);
  await step(select('frame:next'), { by: 'frame', direction: 'next' }, { menu: true });
  await set(0.15);
  const first = at().state.E1.dett[0];
  const typeAndVi = `${first.eventType}|${first.vi}`;
  for (const direction of ['next', 'previous']) {
    await step(select(`dett:${direction}`, [hex(typeAndVi)]), { by: 'dett', direction, eventType: first.eventType, vi: first.vi },
      { menu: true, log: dettDefaults() });
  }
  await step(select('dett:next', [hex('|')]), { by: 'dett', direction: 'next' }, { menu: true, log: dettDefaults() });
  await set(-0.1);
  await step(select('visa:next', [hex('1,5')]), { by: 'visa', direction: 'next', minimumDurationS: 1.5 / 1000 },
    { menu: true, log: defaults('100') });
  for (const [line, log] of [
    [select('visa:next', ['N']), defaults('100')],
    [select('visa:next', [hex('abc')]), `${defaults('100')};${message('Give a number such as 12 or 12.5.')}`],
    [select('visa:next', ['E']), `${defaults('100')};${message('Give the VISA duration in ms, such as 12.5.')}`],
    [select('dett:next', [hex('2.5|')]), `${dettDefaults()};${message('Give a number such as 12 or 12.5.')}`],
    [select('frame:sideways'), message('Step to the first, previous, next or last written frame.')],
    [['select', hex('other/frame:next')], ''],
  ]) ops.push({ line: ['X', ...line], value: '', log, ...at() });

  // P4 through tools/station-marker.mjs: the review closes, Node.js saves and converts, the review opens again.
  await set(0.25);
  const kept = at();
  const p4 = (line, expected) => ops.push({ line: ['X', ...line], instantS: kept.instantS, value: '', log: '', ...expected });
  const reopened = 'undo;node;open';
  const addedLabel = `a\u00f1adido \u2713`;
  p4(select('marker-add', [hex(addedLabel)]), { log: `defaults:;${reopened}`, note: ['Station marker added at the cursor.'] });
  p4(['add', hex('\u2713'.repeat(80))], { value: /^s-[0-9a-f-]{36}$/, log: reopened, note: ['Station marker added at the cursor.'] });
  p4(['add', hex(`x${'\u2713'.repeat(80)}`)], { error: /^A station marker label has at most 80 characters; nothing was saved\.$/ });
  p4(['add', hex(`a${EMOJI}`)], { error: exactly(REVIEW_UNREADABLE) });
  p4(['group', 'add'], {});
  p4(['add', hex('late')], { error: /^The Data Portal changed since the review opened.*Nothing was saved\.$/ });
  p4(['group', 'remove'], {});
  p4(select('marker-remove:s-fixture-station'), { log: reopened, note: ['Station marker removed.'] });
  p4(['remove', hex('s-fixture-station')], {
    error: /^That station marker is no longer in the station's markers; nothing was removed\.$/, log: reopened });
  p4(['remove-added'], { value: 'added', log: reopened, note: ['Station marker removed.'] });
  p4(['nodefail', 'on'], {});
  p4(['add', hex('unsaved')], {
    error: /gave no result \(exit code -1\)\. Node\.js could not be started from DIAdem: Permission denied \(test\)\./, log: reopened });
  p4(['nodefail', 'off'], {});
  p4(['undofail'], {});
  p4(['add', hex('unsaved')], {
    error: /^The review could not be closed to save the station marker; nothing was saved\..*Callback restoration refused \(test\)\.$/,
    log: 'undo' });
  p4(['add', hex('unsaved')], { error: /^This review was not opened by DRS\./ });

  // The review refuses a label DIAdem 2026 cannot read before it closes: Node.js never runs and the sidecar is byte-identical.
  const sidecarPath = join(stationRunDir, STATION_MARKERS_FILE);
  const sidecar = await readFile(sidecarPath);
  const refused = runScript([...lines, ['X', 'add', hex(`a${EMOJI}`)], ['X', 'add', hex('\uD83D')]], env).slice(1);
  assert.deepEqual(refused.map(([kind, sequence, status, value, , , log]) => [kind, sequence, status, unhex(value), unhex(log)]),
    ['1', '2'].map((sequence) => ['R', sequence, 'error', REVIEW_UNREADABLE, '']));
  assert.deepEqual(await readFile(sidecarPath), sidecar, 'a refused label leaves the sidecar byte-identical');

  const output = runScript([...lines, ...ops.map((op) => op.line)], env);

  // E3: the interval histogram, independently binned from the run's Frames.
  const median = file.groups.get('Frames').properties.interval_median_s;
  const counts = Array(40).fill(0);
  let n = 0;
  let overflow = 0;
  let unwritten = 0;
  let slow = 0;
  for (const [i, written] of column('Frames', 'Written').entries()) {
    if (written !== 1) {
      unwritten += 1;
      continue;
    }
    if (column('Frames', 'Gap')[i] === 1) slow += 1;
    const interval = column('Frames', 'Interval_s')[i];
    if (!Number.isFinite(interval)) continue;
    n += 1;
    if (interval >= 0 && interval < 40 * (median / 10)) counts[Math.min(39, Math.floor(interval / (median / 10)))] += 1;
    else overflow += 1;
  }
  assert.deepEqual([n, counts.filter(Boolean).length, unwritten, slow], [3, 3, 2, 1], 'the fixture fills three classes');
  const [timing, ...results] = output;
  assert.deepEqual(timing.slice(0, 3), ['T', 'drs-review/timing@1', `${counts.join(',')},${Math.round(2 * median * 1e9)}`]);
  const summary = unhex(timing[3]);
  assert.ok(summary.startsWith(`Written-frame intervals: ${n}; median ${median * 1000} ms; a gap is above ${2 * median * 1000} ms`), summary);
  assert.ok(summary.includes(`; ${overflow} intervals at or above it.`), summary);
  assert.ok(summary.includes(`Gaps: ${unwritten} unwritten packets, ${slow} slow written frames.`), summary);

  const times = column('Frames', 'Time_s');
  const writtenRows = column('Frames', 'Written').flatMap((w, i) => w === 1 && column('Frames', 'ShownRow')[i] === i + 1 ? [i + 1] : []);
  let nearestLines = 0;
  function checkCaption(caption, { instantS: x, state }, where) {
    const shown = state.ShownRow;
    if (!shown) {
      assert.ok(caption.includes('No written frame at or before this cursor.'), where);
      assert.ok(caption.includes('\r\nTrace: none before the first written frame.'), where);
      assert.ok(!caption.includes('Interval:'), where);
    } else {
      assert.ok(caption.startsWith(`Frame ${state.frame.frameIndex} at `), where);
      const interval = /\r\nInterval: (none|-?[\d.]+ ms)/.exec(caption)?.[1];
      if (state.frame.intervalS === null) assert.equal(interval, 'none', where);
      else assert.ok(Math.abs(Number.parseFloat(interval) - state.frame.intervalS * 1000) < 0.0006, where);
      assert.equal(caption.includes(' (gap: above twice the median written interval)'), column('Frames', 'Gap')[shown - 1] === 1, where);
      const { E1 } = state;
      assert.ok(caption.includes(E1.untilS === null ? '\r\nTrace from this frame to the end of the run: '
        : `\r\nTrace from this frame to the next written frame at ${E1.untilS} s: `), where);
      assert.ok(caption.includes(`${E1.dettCount} DETT events, ${E1.visaCount} I/O Trace calls, ${E1.markerCount} markers`), where);
      assert.equal(caption.includes('\r\nFirst VI: '), E1.dett.length > 0, where);
      if (E1.dett.length) assert.ok(caption.includes(`\r\nFirst VI: ${E1.dett[0].vi} (${E1.dett[0].event})`), where);
      assert.equal(caption.includes('\r\nFirst call: '), E1.visa.length > 0, where);
      if (E1.visa.length) assert.ok(caption.includes(`\r\nFirst call: ${E1.visa[0].call}`), where);
    }
    // P5: the written frame nearest the cursor, when neither the shown frame nor the nearest packet is it.
    const before = writtenRows.filter((row) => times[row - 1] <= x).at(-1) ?? 0;
    const after = writtenRows.find((row) => times[row - 1] > x) ?? 0;
    const nearest = after && (!before || times[after - 1] - x < x - times[before - 1]) ? after : before;
    const packets = times.filter((time) => time <= x).length;
    const nearestPacket = packets < times.length && (!packets || times[packets] - x < x - times[packets - 1]) ? packets + 1 : packets;
    const line = /\r\nNearest written frame: (\d+), (-?[\d.]+) ms from cursor/.exec(caption);
    if (nearest && nearest !== before && nearest !== nearestPacket) {
      nearestLines += 1;
      assert.equal(line?.[1], String(column('Frames', 'FrameIndex')[nearest - 1]), where);
      assert.ok(Math.abs(Number(line[2]) - (times[nearest - 1] - x) * 1000) < 0.0006, where);
    } else {
      assert.equal(line, null, where);
    }
  }

  assert.equal(results.length, ops.length);
  let addedId;
  for (const [i, op] of ops.entries()) {
    const [kind, sequence, status, value, x, caption, log] = results[i];
    const where = `operation ${i + 1}: ${op.line[1]} ${op.line[2] ?? ''}`;
    assert.deepEqual([kind, sequence], ['R', String(i + 1)], where);
    const text = unhex(value);
    if (op.error) {
      assert.equal(status, 'error', where);
      assert.match(text, op.error, where);
    } else {
      assert.equal(status, 'ok', `${where}: ${text}`);
      if (op.menu) {
        const used = new Set([22000, 21998]);
        let id = 22000;
        const entries = text.split(',').filter(Boolean).map((entry) => entry.split('='));
        assert.deepEqual(entries.map(([entryId, tag]) => [Number(entryId), tag]), op.menu.map((tag) => {
          while (used.has(id)) id -= 1;
          return [id--, `drs-review/${tag}`];
        }), where);
        for (const [, tag, entryText] of entries) {
          assert.ok(unhex(entryText).length > 0, where);
          if (tag.startsWith('drs-review/marker-remove:')) assert.equal(unhex(entryText), removeText[tag], where);
        }
      } else if (op.value instanceof RegExp) {
        assert.match(text, op.value, where);
        addedId = text;
      } else {
        assert.equal(text, op.value === 'added' ? addedId : op.value, where);
      }
    }
    assert.equal(unhex(log), op.log ?? '', where);
    assert.ok(Math.abs(Number(x) - op.instantS * 1e9) <= 1, `${where}: cursor at ${x} ns, expected ${op.instantS} s`);
    const shown = unhex(caption);
    for (const part of op.note ?? []) assert.ok(shown.includes(part), `${where}: ${JSON.stringify(shown)}`);
    if (op.error && op.log === reopened) assert.ok(shown.endsWith(`\r\n${text}`), `${where}: the reopened review shows the reason`);
    if (op.state) checkCaption(shown, op, where);
  }
  assert.ok(nearestLines >= 2, 'the fixture exercises the nearest written frame line');

  assert.deepEqual((await readStationMarkers(stationRunDir)).map((m) => [m.label, m.instantMs]),
    [[readableLabel, 200], [addedLabel, 250]]);
  assert.deepEqual((await tdmsMarkers(stationRunDir)).filter((m) => m.kind === 'station-marker').map((m) => [m.label, m.instantS]),
    [[readableLabel, 0.2], [addedLabel, 0.25]]);
  assert.deepEqual(await readdir(temp), [], 'every result file is removed');
  assert.deepEqual(await treeDigest(run.runDir), before, 'the LBA run folder is never written');
});

test('E3: a run without a median written interval gets the timing sheet without a histogram', {
  skip: process.platform !== 'win32',
}, () => {
  const [timing, ...rest] = runScript([
    ['C', 'Frames', 'Written', token(1), token(0)], ['C', 'Frames', 'Interval_s', 'M', 'N'], ['C', 'Frames', 'Gap', token(0), token(1)],
    ['TIMING'],
  ], process.env);
  assert.deepEqual(rest, []);
  assert.deepEqual(timing.slice(0, 3), ['T', 'drs-review/timing@1', '']);
  assert.equal(unhex(timing[3]), 'No interval histogram: the run has no median written-frame interval; it needs two written frames.'
    + '\r\nGaps: 1 unwritten packets, 0 slow written frames. Step through them with Previous gap and Next gap in the DRS Review context menu.');
});

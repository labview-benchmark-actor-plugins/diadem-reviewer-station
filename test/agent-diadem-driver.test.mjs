// T-023 E7 native driver (FC-LAYOUT slice C, #55), host-free: src/agent-diadem-driver.mjs against a scripted fake of
// the approved automation route. The fake answers as tools/diadem-agent.ps1 and diadem/agent-bridge.vbs do, from the
// converted fixture run, and records every call; marker edits go through the station sidecar and a new conversion, as
// tools/station-marker.mjs does. No case starts PowerShell or reaches DIAdem.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Agent } from '../src/agent.mjs';
import { StubDriver } from '../src/agent-stub.mjs';
import { REPORT_CODES, validResult } from '../src/agent-contract.mjs';
import {
  bits, DEADLINES_MS, DiademAutomation, diademDriverFactory, fromBits, hex, OPEN_REVIEW_CODES, unhex,
} from '../src/agent-diadem-driver.mjs';
import { main } from '../src/agent-stdio.mjs';
import { addStationMarker, readStationMarkers, removeStationMarker, STATION_MARKERS_FILE } from '../src/convert.mjs';
import { tdmsTimeToUnixNs } from '../src/tdms-reader.mjs';
import { agentFixture, request, treeDigest } from './helpers/agent-fixture.mjs';
import { holdMutex, powershell, readCalls, skipWithoutPowerShell, supportedRegistration, writeStub } from './helpers/open-review.mjs';
import { workDir } from './helpers/work-dir.mjs';

let work;
let counter = 0;
before(() => { work = workDir('agent-diadem'); });
after(() => work.remove());

const ROW_GROUPS = ['Frames', 'Markers', 'DettEvents', 'VisaCalls'];
const AT_SHOWN = ['DettCount', 'VisaCount', 'MarkerCount', 'FirstDettRow', 'FirstVisaRow', 'FirstMarkerRow'];

// The review DIAdem would show: run.tdms as loaded (a StubDriver on the converted run, whose sidecar markers are the
// TDMS's), the cursor, and the step place that DrsStepKey/DrsStepX keep in diadem/review.vbs.
class FakeAutomation {
  constructor(f, { open = true } = {}) {
    this.f = f;
    this.calls = [];
    this.isOpen = open;
    this.x = 0;
    this.openCode = 0;
    this.answer = null;
    this.tamper = null;
    this.otherRun = false;
    this.sheet = 'review';
    this.markerIds = 0;
    this.reportRefusal = null;
    this.reportResult = null;
  }

  async review() {
    if (!this.sim) {
      this.sim = new StubDriver();
      await this.sim.open({}, { ...this.context(), matches: (value, selector) => value === selector });
      this.sim.instantS = this.x;
    }
    return this.sim;
  }

  context() {
    return { runDir: this.f.args.runDir, stationRoot: this.f.args.stationRoot, stationRunDir: this.f.converted.stationRunDir };
  }

  async readout(result = '') {
    const sim = await this.review();
    const tdms = this.otherRun ? join(this.f.args.stationRoot, 'run-other', 'run.tdms') : join(this.f.converted.stationRunDir, 'run.tdms');
    const shown = sim.stateAt(this.x).ShownRow;
    const fields = {
      tdms: hex(tdms), shownRow: shown, done: 1, image: hex(shown ? sim.values('Frames', 'Image')[shown - 1] : ''),
      ...Object.fromEntries(ROW_GROUPS.map((group) => [group, sim.values(group, 'Time_s').length])),
      ...Object.fromEntries(AT_SHOWN.map((name) => [name, shown ? sim.values('Frames', name)[shown - 1] : 0])),
    };
    this.tamper?.(fields);
    return ['ok', ...Object.values(fields), hex(String(result))].join('\t');
  }

  async edit(op, text) {
    const common = { runDir: this.f.args.runDir, stationRoot: this.f.args.stationRoot, whileLocked: () => this.f.reconvert() };
    const { marker } = op === 'marker-add'
      ? await addStationMarker({ ...common, instantMs: Math.round(this.x * 1e9) / 1e6, label: text, id: `s-invented-${++this.markerIds}` })
      : await removeStationMarker({ ...common, id: text });
    this.sim = null;
    return marker.id;
  }

  // B1's DrsReportCursor and DrsReportClip as the bridge returns them: the PDF it published under the station run's
  // reports folder, its pages and milliseconds; or a [DRS-REPORT:<code>] refusal, as error, code and hex message.
  async report(op, from, to) {
    if (this.reportRefusal) return { refusal: this.reportRefusal };
    const reports = join(this.f.converted.stationRunDir, 'reports');
    await mkdir(reports, { recursive: true });
    const path = join(reports, op === 'report-cursor' ? `cursor-at-+${this.x.toFixed(6)}s.pdf` : `clip-rows-${from}-to-${to}.pdf`);
    await writeFile(path, 'invented pdf');
    return { result: this.reportResult ? this.reportResult(path) : `${path}\t${op === 'report-cursor' ? 1 : 3}\t1406` };
  }

  async call(message, { deadline } = {}) {
    this.calls.push({ op: message.op, direction: message.direction, x: fromBits(message.x), number: fromBits(message.number),
      text: message.text === null ? null : unhex(message.text), tdms: unhex(message.tdms), deadline });
    if (this.answer) return this.answer(message);
    if (!this.isOpen) return { ok: true, status: 'absent' };
    if (this.sheet !== 'review') return { ok: true, status: 'run', out: `error\tnot-review-layout\t${hex('Activate the DRS Review sheet.')}`, x: null, x0: null };
    const x0 = this.x;
    let result = '';
    if (message.op !== 'readout' && this.otherRun) {
      return { ok: true, status: 'run', out: `error\tnot-review-layout\t${hex('another run')}`, x: null, x0: null };
    }
    const sim = await this.review();
    sim.instantS = this.x;
    if (message.op === 'set') {
      this.x = fromBits(message.x);
      sim.selection = null;
    } else if (message.op.startsWith('step-')) {
      const args = { by: message.op.slice(5), direction: message.direction };
      if (args.by === 'dett') {
        if (message.number !== null) args.eventType = fromBits(message.number);
        if (message.text !== null) args.vi = unhex(message.text);
      }
      if (args.by === 'visa') args.minimumDurationS = fromBits(message.number);
      try {
        const step = await sim.cursorStep(args);
        result = step.selection.row;
        this.x = step.selection.instantS;
      } catch (error) {
        if (error.code !== 'step-boundary') throw error;
        result = 0;
      }
    } else if (message.op === 'marker-add' || message.op === 'marker-remove') {
      result = await this.edit(message.op, unhex(message.text));
    } else if (message.op.startsWith('report-')) {
      const { refusal, result: written } = await this.report(message.op, fromBits(message.x), fromBits(message.number));
      if (refusal) return { ok: true, status: 'run', out: `error\t${refusal.code}\t${hex(refusal.message)}`, x: null, x0: null };
      result = written;
    } else if (message.op !== 'readout') {
      throw new Error(`unexpected op ${message.op}`);
    }
    if (this.moveX) this.x = this.moveX(this.x);
    return { ok: true, status: 'run', out: await this.readout(result), x: bits(this.x), x0: bits(x0) };
  }

  async openReview(places) {
    this.calls.push({ op: 'open-review', ...places });
    if (this.openCode === 0) {
      this.isOpen = true;
      this.x = 0;
      this.sim = null;
    }
    return this.openCode;
  }

  close() {
    this.closed = true;
  }
}

async function setup({ open = true, stationMarkers } = {}) {
  const f = await agentFixture(join(work.dir, String(++counter)), stationMarkers ? { stationMarkers } : {});
  const automation = new FakeAutomation(f, { open });
  const agent = new Agent({ driverFactory: diademDriverFactory({ automation }) });
  const run = async (command, args = {}) => {
    const result = await agent.execute(request(command, args));
    assert.ok(validResult(result));
    assert.equal(result.evidence, 'diadem');
    return result;
  };
  const ok = async (command, args) => {
    const result = await run(command, args);
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.cause, 'done (DIAdem driver; acceptance is separate)');
    return result.data;
  };
  const fails = async (command, args, code) => {
    const result = await run(command, args);
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.equal(result.data.code, code, JSON.stringify(result));
    return result;
  };
  return { f, automation, agent, run, ok, fails };
}

// The stub's answers for the same commands: the native driver must return the same state from DIAdem's cursor.
async function stubOk(f, command, args = {}) {
  const result = await f.agent.execute(request(command, args));
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  return result.data;
}

test('T-023 E7 native: open reads the shown review, P6 opens at an instant or a marker, state matches run.tdms', async () => {
  const { f, automation, ok } = await setup();
  const runBefore = await treeDigest(f.run.runDir);
  automation.x = 0.25;
  const opened = await ok('open', f.args);
  assert.equal(opened.state.instantS, 0, 'open without P6 sets the default instant 0');
  assert.deepEqual(opened.state, (await stubOk(f, 'open', f.args)).state);
  assert.deepEqual(automation.calls.map((call) => [call.op, call.x]), [['readout', null], ['set', 0]]);
  assert.equal(automation.calls[0].tdms, join(f.converted.stationRunDir, 'run.tdms'));

  const atInstant = await ok('open', { ...f.args, instantS: 0.2 });
  assert.deepEqual(atInstant.state, (await stubOk(f, 'open', { ...f.args, instantS: 0.2 })).state);
  assert.deepEqual(automation.calls.slice(2).map((call) => [call.op, call.x]), [['readout', null], ['set', 0.2]]);
  const atMarker = await ok('open', { ...f.args, markerId: 'fixture-end' });
  assert.equal(atMarker.state.instantS, 0.7);
  assert.deepEqual(atMarker.state, (await stubOk(f, 'open', { ...f.args, markerId: 'fixture-end' })).state);
  assert.deepEqual((await ok('state')).instantS, 0.7);
  assert.deepEqual((await ok('cursor.set', { instantS: 0.1 })).state, (await stubOk(f, 'cursor.set', { instantS: 0.1 })).state);
  assert.deepEqual((await ok('cursor.set', { markerId: 'fixture-middle' })).state.instantS, 0.2);
  assert.deepEqual(await treeDigest(f.run.runDir), runBefore);
});

test('T-023 E7 native: open without P6 sets the cursor to 0, so a tied-marker step selection does not survive it', async () => {
  const tied = [{ id: 's-invented-a', instantMs: 0, label: 'invented a' }, { id: 's-invented-b', instantMs: 0, label: 'invented b' }];
  const { f, automation, ok } = await setup({ stationMarkers: tied });
  await ok('open', { ...f.args, instantS: 0.05 });
  await stubOk(f, 'open', { ...f.args, instantS: 0.05 });
  for (const row of [2, 1]) {
    const step = await ok('cursor.step', { by: 'marker', direction: 'previous' });
    assert.deepEqual(step.selection, { by: 'marker', row, instantS: 0 });
  }
  // The review now holds the step's place on the first of the two tied markers at 0, the instant open sets.
  await ok('open', f.args);
  await stubOk(f, 'open', f.args);
  assert.deepEqual(automation.calls.slice(-2).map((call) => [call.op, call.x]), [['readout', null], ['set', 0]]);
  const next = await ok('cursor.step', { by: 'marker', direction: 'next' });
  assert.deepEqual(next, await stubOk(f, 'cursor.step', { by: 'marker', direction: 'next' }));
  assert.equal(next.selection.row, 3, 'the first marker strictly after 0, not the second tied marker');
});

test('T-023 E7 native: open without a review runs tools/open-review.ps1 and maps its exit codes', async () => {
  const { f, automation, ok, fails } = await setup({ open: false });
  for (const [code, expected] of [[5, 'diadem-unavailable'], [6, 'diadem-unavailable'], [7, 'diadem-busy'], [1, 'diadem-failed'],
    [8, 'diadem-failed'], [99, 'diadem-failed']]) {
    automation.openCode = code;
    await fails('open', f.args, expected);
    assert.equal(OPEN_REVIEW_CODES[code] ?? 'diadem-failed', expected);
  }
  automation.openCode = 0;
  automation.calls.length = 0;
  const opened = await ok('open', { ...f.args, markerId: 'fixture-start' });
  assert.equal(opened.state.instantS, 0.1);
  assert.deepEqual(automation.calls.map((call) => call.op), ['readout', 'open-review', 'readout', 'set']);
  assert.deepEqual({ runDir: automation.calls[1].runDir, stationRoot: automation.calls[1].stationRoot }, f.args);
});

test('T-023 E7 native: every step kind and direction runs the review step and returns its row, state and boundaries', async () => {
  const { f, automation, agent, ok, fails } = await setup();
  await ok('open', { ...f.args, instantS: 0 });
  await stubOk(f, 'open', { ...f.args, instantS: 0 });
  const steps = [
    { by: 'frame', direction: 'first' }, { by: 'frame', direction: 'next' }, { by: 'frame', direction: 'next' },
    { by: 'frame', direction: 'previous' }, { by: 'frame', direction: 'last' },
    { by: 'marker', direction: 'previous' }, { by: 'marker', direction: 'previous' },
    { by: 'dett', direction: 'previous', eventType: 26 }, { by: 'dett', direction: 'next', vi: 'Invented VI 1.vi' },
    { by: 'dett', direction: 'next', vi: 'Invented VI 1.vi' }, { by: 'dett', direction: 'previous', eventType: 26, vi: 'Invented VI 1.vi' },
    { by: 'visa', direction: 'previous', minimumDurationS: 0 }, { by: 'visa', direction: 'next', minimumDurationS: 0 },
    { by: 'gap', direction: 'next' }, { by: 'gap', direction: 'previous' }, { by: 'marker', direction: 'next' },
  ];
  let boundaries = 0;
  for (const step of steps) {
    const result = await agent.execute(request('cursor.step', step));
    const stub = await f.agent.execute(request('cursor.step', step));
    if (stub.exitCode === 1) {
      boundaries += 1;
      assert.equal(stub.data.code, 'step-boundary');
    }
    assert.equal(result.exitCode, stub.exitCode, JSON.stringify([step, result, stub]));
    if (result.exitCode === 0) assert.deepEqual(result.data, stub.data, JSON.stringify(step));
  }
  assert.ok(boundaries > 0 && boundaries < steps.length, 'covers moves and boundaries');
  const ops = automation.calls.map((call) => call.op);
  for (const by of ['frame', 'marker', 'dett', 'visa', 'gap']) assert.ok(ops.includes(`step-${by}`));
  const dett = automation.calls.filter((call) => call.op === 'step-dett');
  assert.deepEqual(dett.map((call) => [call.number, call.text]), [[26, null], [null, 'Invented VI 1.vi'], [null, 'Invented VI 1.vi'], [26, 'Invented VI 1.vi']]);
  assert.deepEqual(automation.calls.filter((call) => call.op === 'step-visa').map((call) => call.number), [0, 0]);

  // A VI selector that names no VI of the run is a boundary without calling DIAdem.
  const before = automation.calls.length;
  await fails('cursor.step', { by: 'dett', direction: 'next', vi: 'Invented VI 9.vi' }, 'step-boundary');
  assert.equal(automation.calls.length, before);
});

test('T-023 E7 native: marker.add and marker.remove edit only the station sidecar through the review', async () => {
  const { f, automation, ok, fails } = await setup();
  const runBefore = await treeDigest(f.run.runDir);
  await ok('open', { ...f.args, instantS: 0.25 });
  assert.equal(await readStationMarkers(f.converted.stationRunDir), null);
  const added = await ok('marker.add', { label: 'invented native note' });
  assert.match(added.marker.id, /^s-invented-1$|^h:/);
  assert.equal(added.marker.kind, 'station-marker');
  assert.equal(added.marker.instantS, 0.25);
  assert.equal(added.state.markers.length, 4);
  const sidecar = await readStationMarkers(f.converted.stationRunDir);
  assert.equal(sidecar.length, 1);
  assert.equal(sidecar[0].instantMs, 250);
  const addCall = automation.calls.find((call) => call.op === 'marker-add');
  assert.equal(addCall.text, 'invented native note');

  await fails('marker.remove', { id: 'fixture-start' }, 'station-marker-not-found');
  await fails('marker.remove', { id: 's-invented-unknown' }, 'station-marker-not-found');
  assert.equal(automation.calls.filter((call) => call.op === 'marker-remove').length, 0, 'refused before DIAdem');
  await fails('marker.add', { label: '😀' }, 'label-unreadable');
  assert.equal(automation.calls.filter((call) => call.op === 'marker-add').length, 1, 'refused before DIAdem');

  const removed = await ok('marker.remove', { id: 's-invented-1' });
  assert.equal(removed.marker.instantS, 0.25);
  assert.equal(removed.state.markers.length, 3);
  assert.deepEqual(automation.calls.filter((call) => call.op === 'marker-remove').map((call) => call.text), ['s-invented-1']);
  assert.deepEqual(await readStationMarkers(f.converted.stationRunDir), []);
  assert.deepEqual(await treeDigest(f.run.runDir), runBefore, 'the run folder is never written');
});

test('T-023 E7 native: a sidecar edited outside the open review is refused as stale', async () => {
  const { f, ok, fails } = await setup({ stationMarkers: [{ id: 's-invented-old', instantMs: 600, label: 'invented old' }] });
  await ok('open', f.args);
  await addStationMarker({ runDir: f.args.runDir, stationRoot: f.args.stationRoot, instantMs: 300, label: 'invented outside', id: 's-x' });
  for (const [command, args] of [['state', {}], ['cursor.set', { instantS: 0 }], ['marker.add', { label: 'invented' }],
    ['marker.remove', { id: 's-invented-old' }]]) await fails(command, args, 'review-stale');
  const sidecar = await readFile(join(f.converted.stationRunDir, STATION_MARKERS_FILE), 'utf8');
  assert.equal(JSON.parse(sidecar).markers.length, 2, 'refusals write nothing');
});

const EXACT_INSTANTS_MS = [600, 600.0005, 1234.5, 699.9995, 86_399_999.9995];

test('T-023 E7 native: station marker times round-trip converter, run.tdms and reader to the nanosecond', async () => {
  const stationMarkers = EXACT_INSTANTS_MS.map((instantMs, i) => ({ id: `s-invented-${i}`, instantMs, label: `invented ${i}` }));
  const f = await agentFixture(join(work.dir, String(++counter)), { stationMarkers });
  const run = new StubDriver();
  await run.open({}, { runDir: f.args.runDir, stationRoot: f.args.stationRoot, stationRunDir: f.converted.stationRunDir,
    matches: (value, selector) => value === selector });
  const ids = run.values('Markers', 'Id');
  for (const [i, instantMs] of EXACT_INSTANTS_MS.entries()) {
    const read = tdmsTimeToUnixNs(run.values('Markers', 'Time')[ids.indexOf(`s-invented-${i}`)]);
    assert.equal(read - run.t0Ns, BigInt(Math.round(instantMs * 1e6)), String(instantMs));
  }
});

test('T-023 E7 native: a station marker moved by 500 ns outside the review is stale', async () => {
  const { f, ok, fails } = await setup({ stationMarkers: [{ id: 's-invented-old', instantMs: 600, label: 'invented old' }] });
  await ok('open', f.args);
  const file = join(f.converted.stationRunDir, STATION_MARKERS_FILE);
  const sidecar = JSON.parse(await readFile(file, 'utf8'));
  sidecar.markers[0].instantMs = 600.0005;
  await writeFile(file, JSON.stringify(sidecar));
  await fails('state', {}, 'review-stale');
});

test('T-023 E7 native: two station markers at one instant swapped in the sidecar are stale; restored, fresh again', async () => {
  const tied = [{ id: 's-invented-a', instantMs: 300, label: 'invented a' }, { id: 's-invented-b', instantMs: 300, label: 'invented b' }];
  const { f, automation, ok, fails } = await setup({ stationMarkers: tied });
  await ok('open', f.args);
  const file = join(f.converted.stationRunDir, STATION_MARKERS_FILE);
  const tdms = join(f.converted.stationRunDir, 'run.tdms');
  const original = await readFile(file, 'utf8');
  const sidecar = JSON.parse(original);
  sidecar.markers.reverse();
  const swapped = JSON.stringify(sidecar);
  await writeFile(file, swapped);
  const before = { calls: automation.calls.length, tdms: await readFile(tdms) };
  await fails('cursor.set', { instantS: 0.3 }, 'review-stale');
  assert.equal(automation.calls.length, before.calls, 'no automation call');
  assert.equal(await readFile(file, 'utf8'), swapped, 'the sidecar is not written');
  assert.deepEqual(await readFile(tdms), before.tdms, 'run.tdms is not written');
  await writeFile(file, original);
  await ok('cursor.set', { instantS: 0.3 });
});

test('T-023 E7 native: a stale sidecar stops cursor.set and cursor.step before DIAdem, keeping cursor and tie place', async () => {
  const tied = [{ id: 's-invented-a', instantMs: 0, label: 'invented a' }, { id: 's-invented-b', instantMs: 0, label: 'invented b' }];
  const { f, automation, ok, fails } = await setup({ stationMarkers: tied });
  await ok('open', { ...f.args, instantS: 0.05 });
  await ok('cursor.step', { by: 'marker', direction: 'previous' });
  const place = { x: automation.x, selection: structuredClone(automation.sim.selection), calls: automation.calls.length };
  await addStationMarker({ runDir: f.args.runDir, stationRoot: f.args.stationRoot, instantMs: 300, label: 'invented outside', id: 's-x' });
  for (const [command, args] of [['cursor.set', { instantS: 0.6 }], ['cursor.set', { markerId: 'fixture-end' }],
    ['cursor.step', { by: 'marker', direction: 'previous' }], ['cursor.step', { by: 'frame', direction: 'next' }],
    ['cursor.step', { by: 'dett', direction: 'next', vi: 'Invented VI 1.vi' }]]) {
    await fails(command, args, 'review-stale');
  }
  assert.deepEqual({ x: automation.x, selection: automation.sim.selection, calls: automation.calls.length }, place);
});

test('T-023 E7 native: refusals for no DIAdem, automation failure, another layout or run, mismatch and reports', async () => {
  const { f, automation, ok, fails } = await setup();
  const runBefore = await treeDigest(f.run.runDir);
  for (const code of ['diadem-unavailable', 'diadem-busy', 'diadem-failed']) {
    automation.answer = () => { throw Object.assign(new Error('invented'), { code }); };
    await fails('open', f.args, code);
  }
  automation.answer = null;
  await ok('open', f.args);
  automation.answer = () => ({ ok: true, status: 'absent' });
  await fails('state', {}, 'not-review-layout');
  automation.answer = () => ({ ok: true, status: 'run', out: 'none' });
  await fails('cursor.set', { instantS: 0 }, 'not-review-layout');
  automation.answer = () => ({ ok: true, status: 'run', out: `error\tdiadem-failed\t${hex('invented')}`, x: null, x0: null });
  await fails('cursor.step', { by: 'frame', direction: 'next' }, 'diadem-failed');
  automation.answer = () => ({ ok: true, status: 'run', out: 'ok\tgarbled', x: bits(0), x0: bits(0) });
  await fails('state', {}, 'diadem-failed');
  automation.answer = null;
  automation.sheet = 'other';
  await fails('state', {}, 'not-review-layout');
  automation.sheet = 'review';
  automation.otherRun = true;
  await fails('state', {}, 'not-review-layout');
  await fails('open', f.args, 'not-review-layout');
  automation.otherRun = false;
  await ok('open', f.args);

  for (const tamper of [(fields) => { fields.shownRow += 1; }, (fields) => { fields.done = 0; }, (fields) => { fields.image = hex('x.png'); },
    (fields) => { fields.DettCount += 1; }, (fields) => { fields.FirstMarkerRow += 1; }]) {
    automation.tamper = tamper;
    await fails('cursor.set', { instantS: 0.2 }, 'diadem-mismatch');
  }
  automation.tamper = (fields) => { fields.Markers += 1; };
  await fails('state', {}, 'review-stale');
  automation.tamper = null;
  automation.moveX = (x) => x + 1e-9;
  await fails('cursor.set', { instantS: 0.2 }, 'diadem-mismatch');
  automation.moveX = null;
  await fails('open', { ...f.args, markerId: 'invented-unknown' }, 'marker-not-found');

  assert.deepEqual(await treeDigest(f.run.runDir), runBefore);
});

test('T-023 E7 native: report.cursor and report.clip run B1\'s report functions and return the published PDF', async () => {
  const { f, automation, agent, ok } = await setup();
  const runBefore = await treeDigest(f.run.runDir);
  await ok('open', { ...f.args, instantS: 0.2 });
  const cursor = await ok('report.cursor');
  const reports = join(f.converted.stationRunDir, 'reports');
  assert.deepEqual(cursor, {
    path: agent.store.hash(join(reports, 'cursor-at-+0.200000s.pdf')), kind: 'cursor', pageCount: 1, rendered: true,
    acceptance: false, elapsedMs: 1406,
  });
  assert.deepEqual(automation.calls.at(-1).deadline, 'call');
  assert.equal(automation.x, 0.2, 'the report leaves the cursor where it was');
  // Selectors resolve to Markers rows as the stub resolves them; a selector that names no single marker is row 0.
  for (const [fromMarkerId, toMarkerId, rows] of [
    ['fixture-start', 'fixture-end', [1, 3]], ['#1', '#2', [1, 2]], [agent.store.hash('fixture-middle'), '#3', [2, 3]],
    ['invented-unknown', 'fixture-end', [0, 3]], ['#99999999999999999', '#1', [0, 1]],
  ]) {
    automation.reportRefusal = rows.includes(0) ? { code: 'marker-not-found', message: 'invented refusal' } : null;
    const result = await agent.execute(request('report.clip', { fromMarkerId, toMarkerId }));
    const call = automation.calls.at(-1);
    assert.deepEqual([call.op, call.x, call.number, call.deadline], ['report-clip', ...rows, 'reportClip']);
    if (!rows.includes(0)) {
      assert.deepEqual(result.data, {
        path: agent.store.hash(join(reports, `clip-rows-${rows[0]}-to-${rows[1]}.pdf`)), kind: 'clip', pageCount: 3,
        rendered: true, acceptance: false, elapsedMs: 1406,
      });
    } else assert.equal(result.data.code, 'marker-not-found');
  }
  assert.deepEqual(await treeDigest(f.run.runDir), runBefore);
});

test('T-023 E7 native: every B1 report refusal keeps its code and message; anything else is refused', async () => {
  const { f, automation, agent, ok, fails } = await setup();
  await ok('open', f.args);
  for (const code of REPORT_CODES) {
    const message = `invented ${code} message`;
    automation.reportRefusal = { code, message };
    for (const [command, args] of [['report.cursor', {}], ['report.clip', { fromMarkerId: '#1', toMarkerId: '#3' }]]) {
      const result = await fails(command, args, code);
      assert.equal(result.data.detail, agent.store.hash(message), 'B1\'s message is the detail, redacted by the Agent');
    }
  }
  automation.reportRefusal = { code: 'invented-code', message: 'invented' };
  await fails('report.cursor', {}, 'diadem-failed');
  automation.reportRefusal = null;
  // A REPORT code from a command that is not a report is not B1's.
  automation.answer = () => ({ ok: true, status: 'run', out: `error\treport-failed\t${hex('invented')}`, x: null, x0: null });
  await fails('state', {}, 'diadem-failed');
  automation.answer = null;
  const reports = join(f.converted.stationRunDir, 'reports');
  for (const result of [
    (path) => `${path}\t0\t1406`, (path) => `${path}\t1`, (path) => `${path}\t1\t1406\textra`,
    () => `${join(f.converted.stationRunDir, 'outside.pdf')}\t1\t1406`, () => `${join(reports, 'absent.pdf')}\t1\t1406`,
    (path) => `${path.replace(/\.pdf$/, '.json')}\t1\t1406`,
  ]) {
    automation.reportResult = result;
    await fails('report.cursor', {}, 'diadem-mismatch');
  }
  automation.reportResult = null;
  automation.moveX = (x) => x + 0.1;
  await fails('report.cursor', {}, 'diadem-mismatch');
  automation.moveX = null;
  await ok('report.cursor');
});

// The automation transport: one child for every call, ASCII JSON lines, no fallback.
class FakeChild extends EventEmitter {
  constructor(respond) {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.lines = [];
    let buffer = '';
    this.stdin.on('data', (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        this.lines.push(JSON.parse(line));
        respond(this, JSON.parse(line));
      }
    });
  }
}

test('T-023 E7 native: DiademAutomation speaks to one tools/diadem-agent.ps1 child and refuses without DIAdem', async () => {
  await assert.rejects(new DiademAutomation({ platform: 'linux' }).call({ op: 'readout' }), { code: 'diadem-unavailable' });
  await assert.rejects(new DiademAutomation({ platform: 'darwin' }).openReview({ runDir: 'r', stationRoot: 's' }), { code: 'diadem-unavailable' });
  const spawned = [];
  const answers = [{ ok: true, status: 'absent' }, { ok: false, code: 'diadem-busy', detail: 'x' }, { ok: false, code: 'invented', detail: 'x' }];
  const automation = new DiademAutomation({
    platform: 'win32', powershell: 'ps.exe',
    spawnProcess: (file, args, options) => {
      spawned.push({ file, args, options });
      return new FakeChild((child) => setImmediate(() => child.stdout.write(`${JSON.stringify(answers.shift())}\n`)));
    },
  });
  assert.deepEqual(await automation.call({ op: 'readout', x: bits(0.5) }), { ok: true, status: 'absent' });
  await assert.rejects(automation.call({ op: 'readout' }), { code: 'diadem-busy' });
  await assert.rejects(automation.call({ op: 'readout' }), { code: 'diadem-failed' });
  assert.equal(spawned.length, 1, 'one child serves every call');
  assert.equal(spawned[0].file, 'ps.exe');
  assert.deepEqual(spawned[0].args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File']);
  assert.match(spawned[0].args.at(-1), /tools[\\/]diadem-agent\.ps1$/);
  assert.deepEqual(spawned[0].options.stdio, ['pipe', 'pipe', 'ignore']);
  const child = automation.child;
  child.emit('exit', 1);
  assert.equal(automation.child, null);

  const failing = new DiademAutomation({ platform: 'win32', spawnProcess: () => {
    const lost = new FakeChild(() => setImmediate(() => lost.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' }))));
    return lost;
  } });
  await assert.rejects(failing.call({ op: 'readout' }), { code: 'diadem-unavailable' });

  const opened = [];
  const opener = new DiademAutomation({ platform: 'win32', powershell: 'ps.exe', spawnProcess: (file, args) => {
    opened.push(args);
    const child = new EventEmitter();
    setImmediate(() => child.emit('exit', 7));
    return child;
  } });
  assert.equal(await opener.openReview({ runDir: 'invented-run', stationRoot: 'invented-root' }), 7);
  assert.match(opened[0][6], /tools[\\/]open-review\.ps1$/);
  assert.deepEqual(opened[0].slice(7), ['-RunFolder', 'invented-run', '-StationRoot', 'invented-root']);
  assert.equal(hex('é€'), '00E920AC');
  assert.equal(unhex('00E920AC'), 'é€');
  assert.equal(fromBits(bits(0.1 + 0.2)), 0.1 + 0.2);
  assert.equal(fromBits('nope'), null);
});

test('T-023 E7 native: a call past its deadline is diadem-timeout, its child is killed and the next call has a new one', async () => {
  assert.deepEqual(DEADLINES_MS, { open: 120_000, reportClip: 600_000, call: 60_000 });
  const children = [];
  const automation = new DiademAutomation({
    platform: 'win32', deadlines: { call: 30, open: 60 },
    spawnProcess: () => {
      // The first child never answers; its replacement answers every request.
      const silent = children.length === 0;
      const child = new FakeChild((self) => {
        if (!silent) setImmediate(() => self.stdout.write(`${JSON.stringify({ ok: true, status: 'absent' })}\n`));
      });
      child.kill = () => { child.killed = true; setImmediate(() => child.emit('exit', null)); return true; };
      children.push(child);
      return child;
    },
  });
  const started = Date.now();
  await assert.rejects(automation.call({ op: 'readout' }), { code: 'diadem-timeout' });
  assert.ok(Date.now() - started < 1000);
  assert.equal(children[0].killed, true);
  assert.equal(automation.child, null);
  // The next call is refused once, before any spawn or write, so DIAdem is inspected; the one after it proceeds.
  await assert.rejects(automation.call({ op: 'readout' }), { code: 'diadem-busy' });
  assert.equal(children.length, 1);
  assert.equal(children[0].lines.length, 1);
  assert.deepEqual(await automation.call({ op: 'readout' }), { ok: true, status: 'absent' });
  assert.equal(children.length, 2);
  // The killed child's late exit does not fail its replacement's calls.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await automation.call({ op: 'readout' }, { deadline: 'open' }), { ok: true, status: 'absent' });
  assert.equal(children.length, 2);
  automation.close();

  const hung = [];
  const opener = new DiademAutomation({ platform: 'win32', deadlines: { open: 30 }, spawnProcess: () => {
    const child = new EventEmitter();
    child.kill = () => { hung.push('killed'); return true; };
    return child;
  } });
  await assert.rejects(opener.openReview({ runDir: 'invented-run', stationRoot: 'invented-root' }), { code: 'diadem-timeout' });
  assert.deepEqual(hung, ['killed']);
  await assert.rejects(opener.openReview({ runDir: 'invented-run', stationRoot: 'invented-root' }), { code: 'diadem-busy' });
  assert.deepEqual(hung, ['killed'], 'the refusal spawns nothing');

  // Through the Agent, the driver's open uses the open deadline and the refusal is the documented code.
  const f = await agentFixture(join(work.dir, String(++counter)));
  const deadlines = [];
  const agent = new Agent({ driverFactory: diademDriverFactory({ automation: {
    call: async (message, { deadline }) => {
      deadlines.push(deadline);
      throw Object.assign(new Error('invented'), { code: 'diadem-timeout' });
    },
    close() {},
  } }) });
  const result = await agent.execute(request('open', f.args));
  assert.equal(result.data.code, 'diadem-timeout');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(deadlines, ['open']);
});

test('T-023 E7 native: after a stopped call the next call is refused once as diadem-busy, without spawn or write', async () => {
  const answer = (self) => setImmediate(() => self.stdout.write(`${JSON.stringify({ ok: true, status: 'absent' })}\n`));
  const counted = (behaviours) => {
    const children = [];
    const automation = new DiademAutomation({ platform: 'win32', deadlines: { call: 30, open: 30 }, spawnProcess: (file, args) => {
      // tools/open-review.ps1 never ends here; each diadem-agent.ps1 child follows its behaviour, then answers.
      const child = args.some((arg) => /open-review\.ps1$/.test(arg))
        ? new EventEmitter() : new FakeChild(behaviours[children.length] ?? answer);
      child.kill = () => true;
      children.push(child);
      return child;
    } });
    return { automation, children, writes: () => children.reduce((sum, child) => sum + (child.lines?.length ?? 0), 0) };
  };
  const silent = () => {};
  const refusedOnce = async ({ automation, children, writes }) => {
    const before = { spawns: children.length, writes: writes() };
    await assert.rejects(automation.call({ op: 'readout' }), { code: 'diadem-busy' });
    assert.deepEqual({ spawns: children.length, writes: writes() }, before, 'the refusal spawns and writes nothing');
    assert.deepEqual(await automation.call({ op: 'readout' }), { ok: true, status: 'absent' });
    assert.equal(children.length, before.spawns + 1);
  };

  // A call timeout, with a second request queued on the same child: one refusal for both.
  const timedOut = counted([silent]);
  const results = await Promise.allSettled([timedOut.automation.call({ op: 'readout' }), timedOut.automation.call({ op: 'readout' })]);
  assert.deepEqual(results.map((result) => result.reason?.code), ['diadem-timeout', 'diadem-timeout']);
  await refusedOnce(timedOut);

  // An openReview timeout.
  const opening = counted([]);
  await assert.rejects(opening.automation.openReview({ runDir: 'r', stationRoot: 's' }), { code: 'diadem-timeout' });
  await refusedOnce(opening);

  // A child that exits with an unanswered request.
  const crashed = counted([(self) => setImmediate(() => self.emit('exit', 1))]);
  await assert.rejects(crashed.automation.call({ op: 'readout' }), { code: 'diadem-failed' });
  await refusedOnce(crashed);

  // An idle child's exit, an answered error and a spawn that never started are not refused.
  const idle = counted([]);
  assert.deepEqual(await idle.automation.call({ op: 'readout' }), { ok: true, status: 'absent' });
  idle.children[0].emit('exit', 0);
  assert.deepEqual(await idle.automation.call({ op: 'readout' }), { ok: true, status: 'absent' });
  const answered = counted([(self) => setImmediate(() => self.stdout.write(`${JSON.stringify(self.lines.length === 1
    ? { ok: false, code: 'diadem-busy' } : { ok: true, status: 'absent' })}\n`))]);
  await assert.rejects(answered.automation.call({ op: 'readout' }), { code: 'diadem-busy' });
  assert.deepEqual(await answered.automation.call({ op: 'readout' }), { ok: true, status: 'absent' });
  const missing = counted([(self) => setImmediate(() => self.emit('error', Object.assign(new Error('x'), { code: 'ENOENT' })))]);
  await assert.rejects(missing.automation.call({ op: 'readout' }), { code: 'diadem-unavailable' });
  assert.deepEqual(await missing.automation.call({ op: 'readout' }), { ok: true, status: 'absent' });

  // Two review sessions from one factory share the automation, so session 2's first call is refused.
  const shared = counted([silent]);
  const factory = diademDriverFactory({ automation: shared.automation });
  const f = await agentFixture(join(work.dir, String(++counter)));
  const first = await new Agent({ driverFactory: factory }).execute(request('open', f.args));
  assert.equal(first.data.code, 'diadem-timeout');
  const before = { spawns: shared.children.length, writes: shared.writes() };
  const second = await new Agent({ driverFactory: factory }).execute(request('open', f.args));
  assert.equal(second.data.code, 'diadem-busy');
  assert.deepEqual({ spawns: shared.children.length, writes: shared.writes() }, before);
  factory.close();
});

test('T-023 E7 native: a superseded child\'s late exit or line never touches its replacement\'s call', async () => {
  const children = [];
  const automation = new DiademAutomation({ platform: 'win32', spawnProcess: () => {
    const first = children.length === 0;
    const child = new FakeChild((self) => {
      if (first) setImmediate(() => self.emit('error', new Error('invented')));
      else setTimeout(() => self.stdout.write(`${JSON.stringify({ ok: true, status: 'run', out: 'from B' })}\n`), 20);
    });
    children.push(child);
    return child;
  } });
  await assert.rejects(automation.call({ op: 'readout' }), { code: 'diadem-failed' });
  const pending = automation.call({ op: 'readout' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 2);
  children[0].emit('exit', 1);
  children[0].stdout.write(`${JSON.stringify({ ok: true, status: 'run', out: 'from A' })}\n`);
  assert.deepEqual(await pending, { ok: true, status: 'run', out: 'from B' });
  assert.equal(automation.child, children[1]);
  automation.close();
});

test('T-023 E7 native: a malformed or unsolicited automation line drops and kills its child, so no reply answers another call', async () => {
  const children = [];
  const automation = new DiademAutomation({ platform: 'win32', spawnProcess: () => {
    // The first child answers call A with a line that is not JSON; every later child answers with its own request.
    const first = children.length === 0;
    const child = new FakeChild((self, request) => setImmediate(() => self.stdout.write(first ? 'not json\n'
      : `${JSON.stringify({ ok: true, status: 'run', out: `answer to ${request.op}` })}\n`)));
    child.kill = () => { child.killed = true; return true; };
    children.push(child);
    return child;
  } });
  const writes = () => children.reduce((sum, child) => sum + child.lines.length, 0);
  await assert.rejects(automation.call({ op: 'readout' }), { code: 'diadem-failed' });
  assert.equal(children[0].killed, true, 'the out-of-step child is killed');
  assert.equal(automation.child, null);
  // A's real reply arrives late from the killed child and resolves nothing.
  children[0].stdout.write(`${JSON.stringify({ ok: true, status: 'run', out: 'answer to A' })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  // DIAdem may still run A: the marker edit is refused once, before any spawn or write.
  await assert.rejects(automation.call({ op: 'marker-add' }), { code: 'diadem-busy' });
  assert.deepEqual({ spawns: children.length, writes: writes() }, { spawns: 1, writes: 1 });
  assert.deepEqual(await automation.call({ op: 'marker-add' }), { ok: true, status: 'run', out: 'answer to marker-add' });
  assert.equal(children.length, 2, 'the call after the refusal has a new child');
  automation.close();

  // A line while nothing waits is out of step too: that child is killed, and the next call is not refused.
  const quiet = [];
  const idle = new DiademAutomation({ platform: 'win32', spawnProcess: () => {
    const child = new FakeChild((self, request) => setImmediate(() => self.stdout.write(
      `${JSON.stringify({ ok: true, status: 'run', out: `answer ${quiet.length} to ${request.op}` })}\n`)));
    child.kill = () => { child.killed = true; return true; };
    quiet.push(child);
    return child;
  } });
  assert.deepEqual(await idle.call({ op: 'readout' }), { ok: true, status: 'run', out: 'answer 1 to readout' });
  quiet[0].stdout.write(`${JSON.stringify({ ok: true, status: 'run', out: 'unsolicited' })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quiet[0].killed, true);
  assert.equal(idle.child, null);
  assert.deepEqual(await idle.call({ op: 'marker-add' }), { ok: true, status: 'run', out: 'answer 2 to marker-add' });
  assert.equal(quiet.length, 2);
  idle.close();
});

test('T-023 E7 native: hex sends UTF-16 code units, so a surrogate pair round-trips', () => {
  const path = 'C:\\invented\\\u{1F600}\\run.tdms';
  assert.match(hex(path), /D83DDE00/);
  assert.equal(hex('\u{1F600}'), 'D83DDE00');
  assert.equal(unhex(hex(path)), path);
});

test('T-023 E7 native: drs-agent selects the DIAdem driver only with --driver=diadem and never falls back', async () => {
  const f = await agentFixture(join(work.dir, String(++counter)));
  const runBefore = await treeDigest(f.run.runDir);
  const drive = async (argv, lines) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const error = new PassThrough();
    let text = '';
    output.on('data', (chunk) => { text += chunk; });
    let closed = 0;
    const diademFactory = () => {
      const factory = diademDriverFactory({ automation: new DiademAutomation({ platform: 'linux' }) });
      const close = factory.close;
      factory.close = () => { closed += 1; close(); };
      return factory;
    };
    input.end(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
    const code = await main(argv, { input, output, error, diademFactory });
    return { code, results: text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)), closed };
  };
  const native = await drive(['--driver=diadem'], [request('open', f.args), request('state')]);
  assert.equal(native.code, 1);
  assert.equal(native.closed, 1);
  assert.deepEqual(native.results.map((result) => [result.evidence, result.data.code]),
    [['diadem', 'diadem-unavailable'], ['stub', 'not-open']]);
  const stub = await drive(['--driver=stub'], [request('open', f.args)]);
  assert.equal(stub.code, 0);
  assert.equal(stub.results[0].evidence, 'stub');
  assert.equal(stub.closed, 0);
  const mcp = await drive(['--driver=diadem', '--mcp'], [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'invented', version: '1' }, capabilities: {} } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'open', arguments: f.args } },
  ]);
  assert.match(mcp.results[1].result.tools[0].description, /drives the open DIAdem DRS Review/);
  assert.equal(mcp.results[2].result.structuredContent.data.code, 'diadem-unavailable');
  for (const argv of [['--driver=diadem', '--driver=stub'], ['--driver=other'], ['--driver'], ['--mcp', '--mcp']]) {
    assert.equal((await drive(argv, [])).code, 2);
  }
  assert.deepEqual(await treeDigest(f.run.runDir), runBefore);
});

// The production tools/diadem-agent.ps1 with DIAdem replaced by test/helpers/diadem-stub.ps1 (DRS_DIADEM_STUB).
function runAgentChild(stub, requests) {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(drs_diadem_stub|path)$/i.test(name)));
    env.Path = [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter);
    env.DRS_DIADEM_STUB = stub;
    const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File',
      fileURLToPath(new URL('../tools/diadem-agent.ps1', import.meta.url))], { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(requests.map((line) => `${JSON.stringify(line)}\n`).join(''));
  });
}

function answersOf({ status, stdout, stderr }, count) {
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  assert.match(stdout, /^(\{[^\r\n]*\}\r?\n)*$/, 'nothing but JSON lines on stdout');
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, count, 'one answer line per request');
  return lines.map((line) => JSON.parse(line));
}

test('T-023 E7 native: tools/diadem-agent.ps1 answers one JSON line per request, exact doubles, absent and busy', {
  skip: process.platform !== 'win32' ? 'tools/diadem-agent.ps1 runs only in Windows PowerShell' : skipWithoutPowerShell,
}, async () => {
  const folder = join(work.dir, `ps-${++counter}`);
  const stub = await writeStub(join(folder, 'one'), { instances: 'one', scenario: 'agent' });
  const values = [0.1 + 0.2, -0, 5e-324, Number.MAX_VALUE, -123.456789012345678, 1 / 3];
  const requests = values.map((value, i) => ({ op: 'readout', tdms: hex('C:\\invented\\run.tdms'), direction: '',
    x: bits(value), number: bits(values.at(-1 - i)), text: hex(`invented é ${i}`) }));
  const answers = answersOf(await runAgentChild(join(folder, 'one'), [...requests, { op: 'readout', tdms: '', direction: '', x: 'nope', number: null, text: null }]),
    requests.length + 1);
  answers.slice(0, -1).forEach((answer, i) => {
    assert.deepEqual(answer, { ok: true, status: 'run', out: `ok\treadout\t${requests[i].text}`, x: requests[i].x, x0: requests[i].number });
    assert.ok(Object.is(fromBits(answer.x), values[i]));
  });
  assert.deepEqual([answers.at(-1).ok, answers.at(-1).code], [false, 'diadem-failed']);

  await writeStub(join(folder, 'none'), { instances: 'none', scenario: 'agent' });
  assert.deepEqual(answersOf(await runAgentChild(join(folder, 'none'), [requests[0]]), 1), [{ ok: true, status: 'absent' }]);
  for (const instances of ['two', 'other-session']) {
    await writeStub(join(folder, instances), { instances, scenario: 'agent' });
    const [answer] = answersOf(await runAgentChild(join(folder, instances), [requests[0]]), 1);
    assert.deepEqual([answer.ok, answer.code], [false, 'diadem-busy'], instances);
  }

  const release = await holdMutex(stub.mutexName, 'held');
  try {
    const [answer] = answersOf(await runAgentChild(join(folder, 'one'), [requests[0]]), 1);
    assert.deepEqual([answer.ok, answer.code], [false, 'diadem-busy']);
  } finally {
    await release();
  }
  // A child stopped at its deadline abandons the mutex; the next call is refused once so DIAdem is inspected, then
  // the following call proceeds.
  const anchor = await holdMutex(stub.mutexName, 'abandoned');
  try {
    await writeStub(join(folder, 'abandoned'), { instances: 'one', scenario: 'agent', mutexName: stub.mutexName });
    const [refused, next] = answersOf(await runAgentChild(join(folder, 'abandoned'), [requests[0], requests[1]]), 2);
    assert.deepEqual([refused.ok, refused.code], [false, 'diadem-busy']);
    assert.match(refused.detail, /stopped unexpectedly\. Inspect DIAdem before retrying; no command was sent\./);
    assert.equal(next.status, 'run');
    const contacts = async (name) => (await readCalls(join(folder, name))).filter((call) => /^(create|command|instances)/.test(call));
    await writeStub(join(folder, 'single'), { instances: 'one', scenario: 'agent' });
    answersOf(await runAgentChild(join(folder, 'single'), [requests[1]]), 1);
    assert.ok((await contacts('single')).length > 0);
    assert.deepEqual((await contacts('abandoned')).map((call) => call.replace(/ held /, ' ')),
      (await contacts('single')).map((call) => call.replace(/ held /, ' ')), 'the refused call contacts nothing');
  } finally {
    await anchor();
  }
  const calls = await readCalls(join(folder, 'one'));
  assert.ok(calls.filter((call) => call.startsWith('command ')).every((call) => call.startsWith('command held ')),
    'every DIAdem command runs under the launch mutex');

  // The support preflight of tools/open-review.ps1 refuses before any DIAdem contact.
  for (const [name, registration] of [['unregistered', null], ['unsupported', { ...supportedRegistration, productVersion: '26.3.0' }]]) {
    await writeStub(join(folder, name), { instances: 'one', scenario: 'agent', registration });
    const answers = answersOf(await runAgentChild(join(folder, name), [requests[0], requests[1]]), 2);
    for (const answer of answers) assert.deepEqual([answer.ok, answer.code], [false, 'diadem-unavailable'], name);
    assert.deepEqual((await readCalls(join(folder, name))).filter((call) => /^(create|command|instances)/.test(call)), [], name);
  }
});
test('T-023 E7 native: a call killed at its deadline is refused once next, though Windows destroyed its mutex', {
  skip: process.platform !== 'win32' ? 'tools/diadem-agent.ps1 runs only in Windows PowerShell' : skipWithoutPowerShell,
}, async () => {
  // Copilot's case on real processes: the killed child held the launch mutex's only handle, so the next child finds no
  // abandoned mutex; only the automation's own state stops the next request from reaching a DIAdem that may be busy.
  const folder = join(work.dir, `ps-${++counter}`);
  await writeStub(folder, { instances: 'one', scenario: 'agent-hang' });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(drs_diadem_stub|path)$/i.test(name)));
  env.Path = [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter);
  env.DRS_DIADEM_STUB = folder;
  const automation = new DiademAutomation({ platform: 'win32', powershell, deadlines: { call: 20_000 },
    spawnProcess: (file, args, options) => spawn(file, args, { ...options, env }) });
  const message = { op: 'readout', tdms: hex('C:\\invented\\run.tdms'), direction: '', x: bits(0.25), number: null, text: null };
  const contacts = async () => (await readCalls(folder)).filter((call) => /^(create|command|instances)/.test(call));
  try {
    await assert.rejects(automation.call(message), { code: 'diadem-timeout' });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const before = await contacts();
    assert.ok(before.length > 0, 'the stopped call reached the stand-in DIAdem');
    await assert.rejects(automation.call(message), { code: 'diadem-busy' });
    assert.deepEqual(await contacts(), before, 'the refused call contacts nothing');
    const answer = await automation.call(message);
    assert.equal(answer.status, 'run');
    assert.equal(answer.out, `ok\treadout\t`);
  } finally {
    automation.close();
  }
});
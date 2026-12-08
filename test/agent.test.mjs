import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { Agent } from '../src/agent.mjs';
import { AgentStore, LOG_FILE, REVEAL_FILE, SALT_FILE } from '../src/agent-store.mjs';
import { StubDriver } from '../src/agent-stub.mjs';
import {
  commandSchema, errorCause, inputSchema, REPORT_CODES, REPORT_DIADEM_ONLY, REPORT_MAX_PAGES, validCommand, validResult,
} from '../src/agent-contract.mjs';
import { validateSchema } from '../src/json-schema.mjs';
import { encodeTdms } from '../src/tdms-writer.mjs';
import {
  addStationMarker, convertRun, injectedDettSource, injectedVisaSource, readStationMarkers, STATION_MARKERS_FILE, UNREADABLE_LABEL,
} from '../src/convert.mjs';
import { syntheticDettTrace, syntheticVisaCalls, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { agentFixture, LABELS, request, TEST_SALT, treeDigest } from './helpers/agent-fixture.mjs';
import { workDir } from './helpers/work-dir.mjs';

let work;
let counter = 0;
before(() => { work = workDir('agent'); });
after(() => work.remove());
const fixture = () => agentFixture(join(work.dir, String(++counter)));
const logPath = (f) => join(f.converted.stationRunDir, 'agent', LOG_FILE);
const revealPath = (f) => join(f.converted.stationRunDir, 'agent', REVEAL_FILE);
const hash = (value) => `h:${createHmac('sha256', TEST_SALT).update(value).digest('hex').slice(0, 12)}`;

async function ok(agent, command, args = {}) {
  const result = await agent.execute(request(command, args));
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.evidence, 'stub');
  assert.equal(result.logged, true);
  assert.ok(validResult(result));
  assert.match(result.cause, /stub evidence only; no DIAdem acceptance/);
  return result.data;
}

test('T-023 E7: schema and shared dispatcher reject malformed commands without executing them', async () => {
  const f = await fixture();
  await ok(f.agent, 'open', f.args);
  const before = await treeDigest(f.run.runDir);
  const invalid = [
    null, [], {}, request('invented secret command'), request('state', { 'Invented VI 1.vi': true }),
    request('cursor.set', {}), request('cursor.set', { instantS: 0, markerId: 'fixture-start' }),
    request('cursor.set', { instantS: NaN }), request('cursor.set', { instantS: Infinity }),
    request('cursor.set', { instantS: -86400.000000001 }), request('cursor.set', { instantS: 86400.000000001 }),
    request('cursor.step', { by: 'dett', direction: 'next' }),
    request('cursor.step', { by: 'frame', direction: 'next', vi: 'Invented VI 1.vi' }),
    request('cursor.step', { by: 'visa', direction: 'next', minimumDurationS: -1 }),
    request('cursor.step', { by: 'gap', direction: 'last' }),
    request('marker.add', { label: '😀'.repeat(81) }),
    request('marker.remove', {}), request('report.clip', { fromMarkerId: 'fixture-start' }),
    request('open', { ...f.args, reveal: true }),
    { command: 'state', arguments: {}, reveal: true },
  ];
  for (const value of invalid) {
    assert.equal(validCommand(value), false);
    const result = await f.agent.execute(value);
    assert.equal(result.exitCode, 2);
    assert.equal(result.logged, true);
    assert.equal(result.redacted, true);
    assert.ok(validResult(result));
  }
  assert.deepEqual(await treeDigest(f.run.runDir), before);
  assert.equal((await ok(f.agent, 'state')).instantS, 0);
  for (const value of [
    request('open', f.args), request('cursor.set', { instantS: -0.1 }),
    request('cursor.step', { by: 'dett', direction: 'next', eventType: 26, vi: 'Invented VI 1.vi' }),
    request('marker.add', { label: '😀'.repeat(80) }),
  ]) {
    assert.equal(validCommand(value), true);
    assert.equal(validateSchema(value.arguments, inputSchema(value.command)), null, 'MCP uses the same argument schema');
  }
  assert.equal(validateSchema((await f.agent.execute(request('state'))), commandSchema.$defs.result, commandSchema), null);
});

test('T-023 E7: open, cursor.set, state and frame stepping preserve FC-INDEX causal/tie semantics', async () => {
  const { agent, args } = await fixture();
  let data = await ok(agent, 'open', args);
  assert.equal(data.state.ShownRow, 0);
  assert.equal(data.state.frame, null);
  assert.deepEqual([data.state.E1.dettCount, data.state.E1.visaCount, data.state.E1.markerCount], [0, 0, 0]);
  data = await ok(agent, 'cursor.set', { instantS: 0.2 });
  const state = data.state;
  assert.equal(state.ShownRow, 4, 'last written packet wins a tie');
  assert.deepEqual([state.frame.row, state.frame.frameIndex, state.frame.instantS, state.frame.ageMs], [4, 3, 0.2, 0]);
  assert.deepEqual([state.E1.fromS, state.E1.untilS], [0.2, 0.6]);
  assert.deepEqual(state.E1.dett.map((event) => event.row), [4, 5]);
  assert.deepEqual(state.E1.visa.map((call) => call.row), [3]);
  assert.deepEqual(state.E1.markers.map((marker) => marker.row), [2]);
  assert.deepEqual(state.curves.map((curve) => [curve.channel, curve.value, curve.unit]), [
    ['CpuPct', 11, '%'], ['RamMb', 8001, 'MB'], ['DiskPct', 1, '%'],
  ]);
  assert.ok(state.curves.every((curve) => curve.sampleInstantS === 0.1995));
  assert.equal(state.E1.dett[0].vi, hash('Invented VI 1.vi'));
  assert.equal(state.E1.visa[0].call, hash('viRead (INVENTED::INSTR2)'));
  data = await ok(agent, 'cursor.set', { markerId: state.markers[2].id });
  assert.equal(data.state.instantS, 0.7, 'redacted marker ids are usable selectors');
  assert.equal(data.state.ShownRow, 6);
  assert.deepEqual(data.state.E1.visa.map((call) => call.row), [4, 5], 'last frame owns the unbounded final window');
  assert.ok(data.state.curves.every((curve) => curve.value === null));
  assert.equal((await ok(agent, 'open', { ...args, markerId: 'fixture-start' })).state.instantS, 0.1);
  assert.equal((await ok(agent, 'open', { ...args, instantS: 0.25 })).state.ShownRow, 4, 'unwritten row holds the causal frame');
  for (const [direction, row, instant] of [['previous', 2, 0.1], ['next', 4, 0.2], ['last', 6, 0.6], ['first', 2, 0.1]]) {
    const stepped = await ok(agent, 'cursor.step', { by: 'frame', direction });
    assert.deepEqual([stepped.state.ShownRow, stepped.state.instantS], [row, instant]);
  }
  const boundary = await agent.execute(request('cursor.step', { by: 'frame', direction: 'previous' }));
  assert.equal(boundary.exitCode, 1);
  assert.equal(boundary.data.code, 'step-boundary');
  assert.equal((await ok(agent, 'state')).instantS, 0.1);
  await ok(agent, 'cursor.set', { instantS: -1 });
  assert.equal((await ok(agent, 'cursor.step', { by: 'frame', direction: 'next' })).state.ShownRow, 2);
});

test('T-023 E7: marker, DETT type/VI, strict slow VISA and gap steps have known answers including tied events', async () => {
  const { agent, args } = await fixture();
  await ok(agent, 'open', args);
  assert.equal((await ok(agent, 'cursor.step', { by: 'marker', direction: 'next' })).state.instantS, 0.1);
  assert.equal((await ok(agent, 'cursor.step', { by: 'marker', direction: 'next' })).state.instantS, 0.2);
  assert.equal((await ok(agent, 'cursor.step', { by: 'marker', direction: 'previous' })).state.instantS, 0.1);
  for (const filter of [{ eventType: 26 }, { vi: hash('Invented VI 1.vi') }, { eventType: 26, vi: 'Invented VI 1.vi' }]) {
    await ok(agent, 'cursor.set', { instantS: 0.1 });
    for (const [direction, row] of [['next', 4], ['next', 5], ['previous', 4]]) {
      const { selection, state } = await ok(agent, 'cursor.step', { by: 'dett', direction, ...filter });
      assert.deepEqual([selection.row, state.instantS, state.ShownRow], [row, 0.2, 4]);
    }
  }
  await ok(agent, 'cursor.set', { instantS: -0.1 });
  let data = await ok(agent, 'cursor.step', { by: 'visa', direction: 'next', minimumDurationS: 0.002 });
  assert.deepEqual([data.selection.row, data.state.instantS, data.state.ShownRow], [5, 0.7, 6]);
  data = await ok(agent, 'cursor.step', { by: 'visa', direction: 'previous', minimumDurationS: 0.001 });
  assert.deepEqual([data.selection.row, data.state.instantS], [4, 0.6]);
  await ok(agent, 'cursor.set', { instantS: -0.1 });
  for (const [instant, row, shown] of [[0, 1, 0], [0.25, 5, 4], [0.6, 6, 6]]) {
    const step = await ok(agent, 'cursor.step', { by: 'gap', direction: 'next' });
    assert.deepEqual([step.state.instantS, step.selection.row, step.state.ShownRow], [instant, row, shown]);
  }
});

test('T-023 E7: repeated filtered steps reuse their index across cursor seeks', async () => {
  const f = await fixture();
  const driver = new StubDriver();
  const agent = new Agent({ driverFactory: () => driver });
  await ok(agent, 'open', f.args);
  let comparisons = 0;
  const matches = driver.context.matches;
  driver.context.matches = (...args) => { comparisons += 1; return matches(...args); };
  const filter = { by: 'dett', vi: hash('Invented VI 1.vi') };
  for (let i = 0; i < 12; i += 1) {
    await ok(agent, 'cursor.set', { instantS: 0.1 });
    for (const [direction, row] of [['next', 4], ['next', 5], ['previous', 4]]) {
      const step = await ok(agent, 'cursor.step', { ...filter, direction });
      assert.equal(step.selection.row, row);
      assert.equal(step.state.instantS, 0.2);
    }
  }
  assert.equal(comparisons, driver.values('DettEvents', 'Time_s').length,
    'each event is filtered only once, not once per step or cursor seek');
});

test('T-023 E7: failed cursor changes leave position and tied selection available for retry', async () => {
  const f = await fixture();
  await ok(f.agent, 'open', { ...f.args, instantS: 0.1 });
  await ok(f.agent, 'marker.add', { label: 'marker sidecar for failed navigation' });
  const sidecar = join(f.converted.stationRunDir, 'markers.station.json');
  const original = await readFile(sidecar);
  const filter = { by: 'dett', direction: 'next', eventType: 26 };
  const cases = [
    ['cursor.set', { instantS: 0.6 }],
    ['cursor.set', { markerId: 'fixture-end' }],
    ['cursor.step', { by: 'frame', direction: 'next' }],
    ['cursor.step', filter],
    ['cursor.step', { by: 'visa', direction: 'next', minimumDurationS: 0.001 }],
    ['cursor.step', { by: 'gap', direction: 'next' }],
    ['cursor.step', { by: 'marker', direction: 'next' }],
  ];
  for (const [command, args] of cases) {
    await ok(f.agent, 'cursor.set', { instantS: 0.1 });
    assert.equal((await ok(f.agent, 'cursor.step', filter)).selection.row, 4);
    const before = await ok(f.agent, 'state');
    await writeFile(sidecar, 'invalid JSON');
    const failed = await f.agent.execute(request(command, args));
    assert.equal(failed.exitCode, 1, `${command} ${JSON.stringify(args)}`);
    assert.equal(failed.logged, true);
    await writeFile(sidecar, original);
    assert.deepEqual(await ok(f.agent, 'state'), before, 'failed navigation must not move the cursor');
    assert.equal((await ok(f.agent, 'cursor.step', filter)).selection.row, 5,
      'a retry must not skip the next tied event or reset its selection');
  }
});

test('T-023 E7: open sessions see each other\'s marker edits and invalidate tied selections', async () => {
  const f = await fixture();
  const other = new Agent();
  await ok(f.agent, 'open', { ...f.args, instantS: 0.2 });
  await ok(other, 'open', { ...f.args, instantS: 0.2 });
  await ok(other, 'cursor.set', { instantS: 0.1 });
  assert.equal((await ok(other, 'cursor.step', { by: 'marker', direction: 'next' })).selection.row, 2);
  const added = await ok(f.agent, 'marker.add', { label: 'shared station marker' });
  let state = await ok(other, 'state');
  assert.equal(state.E1.markerCount, 2);
  assert.equal(state.markers.find((marker) => marker.id === added.marker.id)?.instantS, 0.2);
  assert.equal((await ok(other, 'cursor.step', { by: 'marker', direction: 'next' })).state.instantS, 0.7,
    'an external edit clears the old tied-row selection before the next step');
  assert.equal((await ok(other, 'cursor.set', { markerId: added.marker.id })).state.instantS, 0.2);
  await ok(other, 'marker.remove', { id: added.marker.id });
  state = await ok(f.agent, 'state');
  assert.equal(state.E1.markerCount, 1);
  assert.equal(state.markers.some((marker) => marker.id === added.marker.id), false);
  const removed = await f.agent.execute(request('cursor.set', { markerId: added.marker.id }));
  assert.equal(removed.data.code, 'marker-not-found');
  assert.equal((await ok(f.agent, 'state')).instantS, 0.2);
  const newMarker = await ok(f.agent, 'marker.add', { label: 'clip from another session' });
  const clip = await ok(other, 'report.clip', { fromMarkerId: newMarker.marker.id, toMarkerId: 'fixture-end' });
  assert.equal(clip.pageCount, 3);
  await rm(join(f.converted.stationRunDir, 'markers.station.json'));
  assert.equal((await ok(other, 'state')).E1.markerCount, 1, 'external sidecar deletion removes station markers');
});

test('T-023 E7: concurrent first opens share one complete, stable station salt', async () => {
  const f = await fixture();
  const path = join(f.args.stationRoot, SALT_FILE);
  await rm(path);
  const agents = Array.from({ length: 8 }, () => new Agent());
  const opened = await Promise.all(agents.map((agent) => agent.execute(request('open', { ...f.args, instantS: 0.2 }))));
  assert.ok(opened.every((result) => result.exitCode === 0),
    JSON.stringify(opened.map(({ exitCode, cause }) => ({ exitCode, cause }))));
  const salts = await readFile(path);
  assert.equal(salts.length, 32);
  const vi = opened[0].data.state.E1.dett[0].vi;
  assert.ok(opened.every((result) => result.data.state.E1.dett[0].vi === vi));
  assert.equal((await ok(new Agent(), 'open', { ...f.args, instantS: 0.2 })).state.E1.dett[0].vi, vi);
  assert.deepEqual(await readFile(path), salts);
});

test('T-023 E7: station-only marker add/remove refreshes E1 and leaves capture and converted TDMS bytes unchanged', async () => {
  const f = await fixture();
  const before = await treeDigest(f.run.runDir);
  const tdms = await readFile(f.converted.tdmsPath);
  await ok(f.agent, 'open', { ...f.args, instantS: 0.2 });
  const added = await ok(f.agent, 'marker.add', { label: 'invented station label' });
  assert.equal(added.marker.id, hash('invented-station-1'));
  assert.equal(added.marker.label, hash('invented station label'));
  assert.equal(added.state.instantS, 0.2);
  assert.equal(added.state.E1.markerCount, 2);
  assert.deepEqual(added.state.E1.markers.map((marker) => marker.kind), ['user-marker', 'station-marker']);
  assert.equal((await readStationMarkers(f.converted.stationRunDir))[0].instantMs, 200);
  const nonstation = await f.agent.execute(request('marker.remove', { id: 'fixture-middle' }));
  assert.equal(nonstation.exitCode, 1);
  assert.equal(nonstation.data.code, 'station-marker-not-found');
  const removed = await ok(f.agent, 'marker.remove', { id: added.marker.id });
  const log = (await readFile(logPath(f), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(log.at(-1).arguments.id, added.marker.id, 'issued selector hashes are not hashed a second time');
  assert.equal(removed.state.instantS, 0.2);
  assert.equal(removed.state.E1.markerCount, 1);
  assert.deepEqual(await readStationMarkers(f.converted.stationRunDir), []);
  assert.equal((await f.agent.execute(request('marker.remove', { id: added.marker.id }))).exitCode, 1);
  // A label DIAdem 2026 cannot read passes the schema but is refused by the converter with its reason.
  const sidecarPath = join(f.converted.stationRunDir, STATION_MARKERS_FILE);
  const sidecar = await readFile(sidecarPath);
  for (const label of ['😀'.repeat(80), 'a\uD83D']) {
    const unreadable = await f.agent.execute(request('marker.add', { label }));
    assert.equal(unreadable.exitCode, 1);
    assert.equal(unreadable.cause, UNREADABLE_LABEL);
    assert.equal(unreadable.data.code, 'label-unreadable');
    assert.deepEqual(await readFile(sidecarPath), sidecar, 'a refused label leaves the sidecar byte-identical');
  }
  assert.equal((await ok(f.agent, 'state')).E1.markerCount, 1, 'a refused label adds no marker');
  await ok(f.agent, 'marker.add', { label: '\u2713'.repeat(80) });
  assert.equal((await ok(new Agent(), 'open', { ...f.args, instantS: 0.2 })).state.E1.markerCount, 2, 'new process remerges the station sidecar');
  assert.deepEqual(await readFile(f.converted.tdmsPath), tdms, 'stub does not pretend to reconvert/render');
  assert.deepEqual(await treeDigest(f.run.runDir), before);
});

test('T-023 E7: markers at both accepted time endpoints survive conversion and reopening', async () => {
  for (const instantS of [-86400, 86400]) {
    const f = await fixture();
    const before = await treeDigest(f.run.runDir);
    await ok(f.agent, 'open', { ...f.args, instantS });
    const added = await ok(f.agent, 'marker.add', { label: 'invented endpoint marker' });
    assert.equal(added.marker.instantS, instantS);
    assert.equal((await readStationMarkers(f.converted.stationRunDir))[0].instantMs, instantS * 1000);
    await convertRun(f.args);
    const reopened = await ok(new Agent(), 'open', { ...f.args, markerId: added.marker.id });
    assert.equal(reopened.state.instantS, instantS);
    assert.ok(reopened.state.markers.some(marker => marker.id === added.marker.id && marker.instantS === instantS));
    await addStationMarker({
      ...f.args, instantMs: instantS * 1000 + Math.sign(instantS), id: 'outside-range', label: 'invented outside-range marker',
    });
    await convertRun(f.args);
    const outside = await new Agent().execute(request('open', f.args));
    assert.equal(outside.exitCode, 1);
    assert.equal(outside.data.code, 'tdms-invalid', 'converted rows beyond the command bounds remain refused');
    assert.deepEqual(await treeDigest(f.run.runDir), before);
  }
});

test('T-023 E7: refreshed sidecar markers cannot bypass time bounds or change a failed command', async () => {
  for (const instantMs of [-86_400_001, 86_400_001, Number.MAX_VALUE]) {
    const f = await fixture();
    const before = await treeDigest(f.run.runDir);
    await ok(f.agent, 'open', { ...f.args, instantS: Math.sign(instantMs) * 86400 });
    await ok(f.agent, 'marker.add', { label: 'invented valid endpoint' });
    const state = await ok(f.agent, 'state');
    const sidecar = join(f.converted.stationRunDir, 'markers.station.json');
    const original = await readFile(sidecar);
    await addStationMarker({ ...f.args, instantMs, id: 'outside-range', label: 'invented external marker' });
    const invalid = await readFile(sidecar);
    for (const [command, args] of [
      ['cursor.set', { markerId: 'outside-range' }],
      ['cursor.step', { by: 'marker', direction: instantMs < 0 ? 'previous' : 'next' }],
      ['state', {}],
      ['marker.add', { label: 'must not be written' }],
    ]) {
      const result = await f.agent.execute(request(command, args));
      assert.equal(result.exitCode, 1, `${command} at ${instantMs} ms must refuse the sidecar`);
      assert.equal(result.data.code, 'bad-input');
      assert.equal(result.logged, true);
      assert.ok(validResult(result));
      assert.deepEqual(await readFile(sidecar), invalid, 'a refused command must not edit the sidecar');
    }
    const opened = await new Agent().execute(request('open', f.args));
    assert.equal(opened.exitCode, 1);
    assert.equal(opened.data.code, 'bad-input', 'initial sidecar loading uses the same bounds');
    await writeFile(sidecar, original);
    assert.deepEqual(await ok(f.agent, 'state'), state, 'failed refresh preserves the cursor and prior marker state');
    assert.deepEqual(await treeDigest(f.run.runDir), before);
  }
});

test('T-023 E7: reports are redacted stub JSON evidence, clip is inclusive and includes every written tie', async () => {
  const f = await fixture();
  const before = await treeDigest(f.run.runDir);
  const { state } = await ok(f.agent, 'open', { ...f.args, instantS: 0.2 });
  const cursor = await ok(f.agent, 'report.cursor');
  const clip = await ok(f.agent, 'report.clip', { fromMarkerId: 'fixture-start', toMarkerId: 'fixture-end' });
  assert.deepEqual([cursor.pageCount, cursor.rendered, cursor.acceptance], [1, false, false]);
  assert.deepEqual([clip.pageCount, clip.rendered, clip.acceptance], [4, false, false]);
  assert.match(cursor.path, /^h:[a-f0-9]{12}$/);
  const reports = join(f.converted.stationRunDir, 'reports');
  const files = await readdir(reports);
  assert.equal(files.length, 2);
  const documents = await Promise.all(files.map(async (name) => JSON.parse(await readFile(join(reports, name), 'utf8'))));
  for (const doc of documents) {
    assert.equal(doc.schema, 'diadem-reviewer-station/stub-report@2');
    assert.equal(doc.evidence, 'stub');
    assert.equal(doc.rendered, false);
    assert.equal(doc.acceptance, false);
    assert.deepEqual(doc.markers, state.markers, 'run-wide marker metadata is stored once, outside the pages');
    for (const page of doc.pages) assert.equal(Object.hasOwn(page.state, 'markers'), false);
  }
  const cursorPage = documents.find((doc) => doc.kind === 'cursor').pages[0];
  assert.deepEqual({ ...cursorPage.state, markers: state.markers }, state);
  const pages = documents.find((doc) => doc.kind === 'clip').pages;
  assert.deepEqual(pages.map((page) => page.frame.row), [2, 3, 4, 6]);
  assert.deepEqual(pages.map((page) => page.state.ShownRow), [2, 4, 4, 6], 'page identity does not change causal tie ownership');
  assert.equal((await ok(f.agent, 'state')).instantS, 0.2);
  for (const page of pages) {
    const expected = await ok(f.agent, 'cursor.set', { instantS: page.state.instantS });
    assert.deepEqual({ ...page.state, markers: state.markers }, expected.state,
      'shared metadata reconstructs the complete cursor state, including every E1 entry and curve');
  }
  const reversed = await f.agent.execute(request('report.clip', { fromMarkerId: 'fixture-end', toMarkerId: 'fixture-start' }));
  assert.equal(reversed.data.code, 'clip-order');
  const same = await f.agent.execute(request('report.clip', { fromMarkerId: 'fixture-end', toMarkerId: 'fixture-end' }));
  assert.equal(same.data.code, 'clip-same-marker');
  assert.equal((await readdir(reports)).length, 2);
  assert.deepEqual(await treeDigest(f.run.runDir), before);
});

test('T-023 E7: large clips stream every redacted page and trace within a bounded child heap', async (t) => {
  const count = 2048;
  const pages = REPORT_MAX_PAGES;
  const parent = join(work.dir, String(++counter));
  const markers = Array.from({ length: count }, (_, i) => ({
    id: `invented-scale-marker-${i}`, kind: 'user-marker', label: `invented scale label ${i}`, instantMs: i * 10,
  }));
  const run = await writeSyntheticRun(parent, {
    frames: false, gpu: false, markers, dett: false, visa: false,
    resources: { atMs: [0, (count - 1) * 10], disks: [], counters: [] },
  });
  const frames = markers.map((marker, i) => ({
    frameIndex: i, epochMs: run.startMs + marker.instantMs, written: true, file: `invented-scale-${i}.png`,
  }));
  await writeFile(join(run.runDir, 'frames.jsonl'), frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n');
  const offsetsUs = markers.map((marker) => marker.instantMs * 1000);
  const dett = syntheticDettTrace(run.t0Us, { offsetsUs });
  for (const [i, event] of dett.events.entries()) Object.assign(event, {
    vi: `Invented Scale VI ${i}.vi`, event: `Invented Scale Event ${i}`, details: `invented scale detail ${i}`,
  });
  const visa = syntheticVisaCalls(run.t0Us, { offsetsUs });
  const args = { runDir: run.runDir, stationRoot: join(parent, 'station') };
  const converted = await convertRun({ ...args, dett: injectedDettSource(dett), visa: injectedVisaSource(visa) });
  await writeFile(join(args.stationRoot, SALT_FILE), TEST_SALT);
  const before = await treeDigest(run.runDir);
  const tdms = await readFile(converted.tdmsPath);
  const script = `
    import assert from 'node:assert/strict';
    import { Agent } from ${JSON.stringify(new URL('../src/agent.mjs', import.meta.url).href)};
    import { StubDriver } from ${JSON.stringify(new URL('../src/agent-stub.mjs', import.meta.url).href)};
    const driver = new StubDriver();
    const agent = new Agent({ driverFactory: () => driver });
    assert.equal((await agent.execute({ command: 'open', arguments: ${JSON.stringify(args)} })).exitCode, 0);
    let markerCopies = 0;
    let pagesBuilt = 0;
    let protectedPages = 0;
    const markerData = driver.markerData.bind(driver);
    driver.markerData = (...args) => {
      // Stop the old amplification deterministically, before even this small child can exhaust its heap.
      if (++markerCopies > ${3 * count}) throw new Error('repeated run-wide marker allocation');
      return markerData(...args);
    };
    const stateAt = driver.stateAt.bind(driver);
    driver.stateAt = (...args) => { pagesBuilt += 1; return stateAt(...args); };
    const protect = agent.store.protect.bind(agent.store);
    agent.store.protect = (value, ...args) => {
      if (value?.state && value.frame) {
        assert.equal(pagesBuilt, ++protectedPages, 'generate only the page being protected and written');
      }
      return protect(value, ...args);
    };
    const result = await agent.execute({ command: 'report.clip', arguments: {
      fromMarkerId: ${JSON.stringify(markers[0].id)}, toMarkerId: ${JSON.stringify(markers[pages - 1].id)}
    } });
    assert.equal(result.exitCode, 0, 'report failed after ' + markerCopies + ' marker copies and ' + pagesBuilt + ' pages');
    assert.equal(protectedPages, ${pages});
    const tooLong = await agent.execute({ command: 'report.clip', arguments: {
      fromMarkerId: ${JSON.stringify(markers[0].id)}, toMarkerId: ${JSON.stringify(markers[pages].id)}
    } });
    assert.equal(tooLong.data.code, 'clip-too-long');
    assert.equal(pagesBuilt, ${pages}, 'the page cap refuses before any page is built');
    console.log(JSON.stringify({ result, markerCopies }));
  `;
  const child = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  const { result, markerCopies } = JSON.parse(child.stdout);
  assert.ok(validResult(result));
  assert.deepEqual([result.data.kind, result.data.pageCount, result.data.rendered, result.data.acceptance], ['clip', pages, false, false]);
  assert.match(result.data.path, /^h:[a-f0-9]{12}$/);
  assert.equal(result.redacted, true);
  assert.ok(markerCopies <= 3 * count, 'marker materialization grows with metadata plus actual E1 entries, not pages × markers');
  const reports = join(converted.stationRunDir, 'reports');
  const files = await readdir(reports);
  assert.equal(files.length, 1);
  const text = await readFile(join(reports, files[0]), 'utf8');
  assert.ok(text.length < count * 4096, 'this fixture needs only linear output space');
  assert.doesNotMatch(text, /invented/i);
  const doc = JSON.parse(text);
  assert.equal(doc.schema, 'diadem-reviewer-station/stub-report@2');
  assert.deepEqual([doc.evidence, doc.rendered, doc.acceptance], ['stub', false, false]);
  assert.deepEqual([doc.fromS, doc.untilS, doc.markers.length, doc.pages.length], [0, (pages - 1) / 100, count, pages]);
  for (let i = 0; i < count; i += 1) {
    assert.deepEqual(doc.markers[i], {
      row: i + 1, instantS: i / 100, id: hash(markers[i].id), kind: 'user-marker', label: hash(markers[i].label),
    });
  }
  for (let i = 0; i < pages; i += 1) {
    const { frame, state } = doc.pages[i];
    assert.deepEqual([frame.row, frame.frameIndex, frame.instantS, frame.image], [i + 1, i, i / 100, hash(frames[i].file)]);
    assert.deepEqual([state.instantS, state.ShownRow, state.frame], [i / 100, i + 1, frame]);
    assert.equal(Object.hasOwn(state, 'markers'), false);
    assert.deepEqual(state.E1, {
      fromS: i / 100, untilS: i === count - 1 ? null : (i + 1) / 100,
      dettCount: 1, visaCount: 1, markerCount: 1,
      dett: [{ row: i + 1, instantS: i / 100, eventType: dett.events[i].eventType,
        vi: hash(dett.events[i].vi), event: hash(dett.events[i].event), details: hash(dett.events[i].details) }],
      visa: [{ row: i + 1, instantS: i / 100, durationS: visa[i].durationS,
        call: hash(visa[i].call), type: hash(visa[i].type), statusCode: visa[i].statusCode }],
      markers: [doc.markers[i]],
    });
  }
  assert.deepEqual(await treeDigest(run.runDir), before);
  assert.deepEqual(await readFile(converted.tdmsPath), tdms);
  t.diagnostic(`${count} pages, ${markerCopies} marker copies, ${Buffer.byteLength(text)} output bytes; 64 MiB child old-space limit`);
});

test('T-023 E7: streamed report failures are awaited, explicit and clean up only the owned file', async (t) => {
  const renamed = (stage) => ['renamed-file', 'renamed-folder', 'folder-replaced-by-file'].includes(stage);
  const decoy = Buffer.from('invented decoy, not a folder\n');
  for (const stage of ['write', 'close', 'cleanup', 'replacement', 'renamed-file', 'renamed-folder', 'folder-replaced-by-file']) await t.test(stage, async (st) => {
    const f = await fixture();
    let pagesBuilt = 0;
    let reporting = false;
    let reportPath;
    class CountingDriver extends StubDriver {
      stateAt(...args) {
        if (reporting) pagesBuilt += 1;
        return super.stateAt(...args);
      }
    }
    class FailingReportStore extends AgentStore {
      async writeStubReport(...args) {
        try {
          return await super.writeStubReport(...args);
        } catch (error) {
          this.reportError = error;
          throw error;
        }
      }
      async guard(path) {
        if (this.failCleanup && path === reportPath) {
          throw Object.assign(new Error('invented cleanup failure'), { code: 'EACCES' });
        }
        await super.guard(path);
      }
      async checkHandle(path, handle) {
        await super.checkHandle(path, handle);
        if (!path.startsWith(join(this.stationRunDir, 'reports')) || this.reportHandle === handle) return;
        this.reportHandle = handle;
        reportPath = path;
        const write = handle.writeFile.bind(handle);
        const close = handle.close.bind(handle);
        let inFlight = false;
        const failure = () => Object.assign(new Error(`invented report failure at ${f.args.runDir}`), { code: 'ENOSPC' });
        handle.writeFile = async (...args) => {
          assert.equal(inFlight, false, 'each chunk must await the previous write');
          inFlight = true;
          try {
            const before = pagesBuilt;
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(pagesBuilt, before, 'page production must wait for I/O');
            await write(...args);
            if (renamed(stage) && !this.renamedTo && /"state"\s*:/.test(String(args[0]))) {
              // Renamed away with nothing put in its place, and every write succeeds.
              const [from, to] = stage === 'renamed-file' ? [path, `${path}.renamed`]
                : [join(this.stationRunDir, 'reports'), join(this.stationRunDir, 'reports.renamed')];
              try {
                await rename(from, to);
                this.renamedTo = stage === 'renamed-file' ? to : join(to, basename(path));
                if (stage === 'folder-replaced-by-file') await writeFile(from, decoy, { flag: 'wx' });
              } catch (error) {
                if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
                this.renameRefused = error.code;
              }
            } else if (!renamed(stage) && stage !== 'close' && /"state"\s*:/.test(String(args[0]))) {
              if (stage === 'cleanup') this.failCleanup = true;
              if (stage === 'replacement') {
                await close();
                await rename(path, `${path}.partial`);
                await writeFile(path, 'invented foreign report', { flag: 'wx' });
              }
              throw failure();
            }
          } finally {
            inFlight = false;
          }
        };
        if (stage === 'close') handle.close = async () => { await close(); throw failure(); };
      }
    }
    const agent = new Agent({ driverFactory: () => new CountingDriver(), storeFactory: (args) => new FailingReportStore(args) });
    const { state } = await ok(agent, 'open', { ...f.args, instantS: 0.2 });
    reporting = true;
    const failed = await agent.execute(request('report.clip', { fromMarkerId: 'fixture-start', toMarkerId: 'fixture-end' }));
    reporting = false;
    if (agent.store.renameRefused) {
      st.skip(`Windows refuses (${agent.store.renameRefused}) to rename a folder that holds an open file; this stage runs on Linux`);
      return;
    }
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.logged, true);
    assert.equal(failed.redacted, true);
    assert.ok(validResult(failed));
    if (renamed(stage)) {
      assert.equal(failed.data.code, 'report-target', 'a report renamed away is B1\'s report-target');
      assert.ok(!(agent.store.reportError instanceof AggregateError), 'nothing at the path is not a cleanup failure');
    } else assert.equal(failed.data.code, 'report-failed', 'a failed report write is B1\'s report-failed');
    assert.match(failed.data.detail, /^h:[a-f0-9]{12}$/);
    assert.equal(Object.hasOwn(failed.data, 'path'), false);
    assert.equal(Object.hasOwn(failed.data, 'pageCount'), false);
    assert.equal(pagesBuilt, stage === 'close' || renamed(stage) ? 4 : 1);
    if (renamed(stage)) {
      assert.equal(JSON.parse(await readFile(agent.store.renamedTo, 'utf8')).pages.length, 4, 'the renamed file is left as written');
      const reports = join(f.converted.stationRunDir, 'reports');
      if (stage === 'renamed-file') assert.deepEqual(await readdir(reports), [basename(agent.store.renamedTo)]);
      else if (stage === 'folder-replaced-by-file') assert.deepEqual(await readFile(reports), decoy, 'the file put in its place is left as it is');
      else await assert.rejects(readdir(reports), { code: 'ENOENT' });
    }
    const files = renamed(stage) ? [] : await readdir(join(f.converted.stationRunDir, 'reports'));
    if (renamed(stage)) {
      // Checked above.
    } else if (stage === 'replacement') {
      assert.equal(files.length, 2, 'do not delete a replacement file or chase the moved original');
      assert.equal(await readFile(reportPath, 'utf8'), 'invented foreign report');
    } else if (stage === 'cleanup') {
      assert.equal(files.length, 1, 'leave an unverifiable incomplete report in place');
    } else assert.deepEqual(files, []);
    if (stage === 'close' || stage === 'cleanup') {
      assert.ok(agent.store.reportError instanceof AggregateError);
      assert.equal(agent.store.reportError.cause.code, 'ENOSPC');
      assert.deepEqual(agent.store.reportError.errors.map((error) => error.code),
        ['ENOSPC', stage === 'close' ? 'ENOSPC' : 'EACCES']);
    }
    assert.equal(JSON.parse((await readFile(logPath(f), 'utf8')).trim().split('\n').at(-1)).exitCode, 1);
    assert.deepEqual(await ok(agent, 'state'), state);
  });
});

test('T-023 E7: RFC 4231 HMAC known answer and default no-name regression cover outputs, logs and error paths', async () => {
  const rfc = new AgentStore({ runDir: '.', stationRoot: '.' });
  rfc.salt = Buffer.alloc(20, 0x0b);
  assert.equal(rfc.hash('Hi There'), 'h:b0344c61d8db');
  const f = await fixture();
  const output = [];
  const call = async (command, args = {}) => { const value = await f.agent.execute(request(command, args)); output.push(value); return value; };
  await call('open', { ...f.args, instantS: 0.2 });
  await call('state');
  await call('marker.add', { label: 'invented private label' });
  await call('cursor.step', { by: 'dett', direction: 'next', vi: 'Invented VI 1.vi' });
  await call('report.cursor');
  await call('invented private label', { 'Invented VI 1.vi': f.args.runDir });
  await call('state', { secretPath: f.args.stationRoot });
  await call('open', { ...f.args, stationRoot: join(f.args.stationRoot, 'invented missing station') });
  const log = await readFile(logPath(f), 'utf8');
  const entries = log.trim().split('\n').map(JSON.parse);
  assert.equal(entries.length, 7);
  for (const entry of entries) {
    assert.ok(Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0);
    assert.equal(entry.evidence, 'stub');
    assert.equal(entry.redacted, true);
  }
  const reports = join(f.converted.stationRunDir, 'reports');
  const all = JSON.stringify(output) + log
    + (await Promise.all((await readdir(reports)).map((name) => readFile(join(reports, name), 'utf8')))).join('');
  for (const name of [...LABELS, 'Invented VI 0.vi', 'Invented VI 1.vi', 'INVENTED::INSTR',
    'Invented Event', 'invented detail', 'invented private label', f.args.runDir, f.args.stationRoot, 'invented missing station']) {
    assert.equal(all.includes(name), false, 'unrevealed name in output/log/evidence');
    assert.equal(all.includes(JSON.stringify(name).slice(1, -1)), false, 'escaped unrevealed name in output/log/evidence');
  }
  assert.equal(output.at(-1).exitCode, 1);
  assert.equal(output.at(-1).logged, true, 'failed open logs under its own safe candidate station');
  const reloaded = new Agent();
  const again = await ok(reloaded, 'open', { ...f.args, instantS: 0.2 });
  assert.equal(again.state.E1.dett[0].vi, hash('Invented VI 1.vi'), 'salt survives sessions');
});

test('T-023 E7: only operator files reveal a run, revoke immediately, and fail closed when malformed', async () => {
  const f = await fixture();
  await ok(f.agent, 'open', { ...f.args, instantS: 0.2 });
  await writeFile(revealPath(f), '{"revealNames":true}\n');
  let result = await f.agent.execute(request('state'));
  assert.equal(result.redacted, false);
  assert.equal(result.data.E1.dett[0].vi, 'Invented VI 1.vi');
  await ok(f.agent, 'marker.add', { label: 'invented operator-visible label' });
  assert.ok((await readFile(logPath(f), 'utf8')).includes('invented operator-visible label'));
  await rm(revealPath(f));
  result = await f.agent.execute(request('state'));
  assert.equal(result.redacted, true);
  assert.equal(result.data.E1.dett[0].vi, hash('Invented VI 1.vi'));
  for (const content of ['not JSON', '{"revealNames":"true"}', '{"revealNames":true,"extra":true}']) {
    await writeFile(revealPath(f), content);
    result = await f.agent.execute(request('state'));
    assert.equal(result.exitCode, 1);
    assert.equal(result.data.code, 'reveal-invalid');
    assert.equal(result.redacted, true);
    assert.equal(result.logged, true);
  }
  await writeFile(revealPath(f), '{"revealNames":true}');
  assert.equal((await f.agent.execute(request('open', { ...f.args, reveal: true }))).exitCode, 2);
  const other = await fixture();
  assert.equal((await f.agent.execute(request('open', { ...other.args, instantS: 0.2 }))).redacted, true);
});

test('T-023 E7: missing, malformed and pre-index TDMS are explicit failures; failed open keeps the old session', async () => {
  const good = await fixture();
  const bad = await fixture();
  await ok(good.agent, 'open', { ...good.args, instantS: 0.2 });
  await rm(bad.converted.tdmsPath);
  const unopened = new Agent();
  assert.equal((await unopened.execute(request('open', bad.args))).exitCode, 1);
  const noDriver = await unopened.execute(request('state'));
  assert.equal(noDriver.data.code, 'not-open');
  assert.equal(noDriver.logged, true, 'a safe failed-open destination remains available for refusal auditing');
  let result = await good.agent.execute(request('open', bad.args));
  assert.equal(result.exitCode, 1);
  assert.equal(result.data.code, 'io-failed');
  assert.equal((await ok(good.agent, 'state')).instantS, 0.2);
  for (const content of [Buffer.alloc(0), Buffer.from('TDSm'), Buffer.from('invented invalid TDMS')]) {
    await writeFile(bad.converted.tdmsPath, content);
    result = await good.agent.execute(request('open', bad.args));
    assert.equal(result.exitCode, 1);
    assert.equal(result.data.code, 'tdms-invalid');
  }
  const frames = bad.converted.file.groups.find((group) => group.name === 'Frames');
  const shown = frames.channels.find((channel) => channel.name === 'ShownRow');
  shown.type = 'float64';
  await writeFile(bad.converted.tdmsPath, encodeTdms(bad.converted.file));
  assert.equal((await good.agent.execute(request('open', bad.args))).data.code, 'tdms-invalid', 'channel types are part of the contract');
  frames.channels = frames.channels.filter((channel) => channel.name !== 'ShownRow');
  await writeFile(bad.converted.tdmsPath, encodeTdms(bad.converted.file));
  assert.equal((await good.agent.execute(request('open', bad.args))).data.code, 'tdms-invalid');
  result = await new Agent().execute(request('state'));
  assert.equal(result.exitCode, 1);
  assert.equal(result.logged, false);
  assert.match(result.cause, /no safe station context/);
});

test('T-023 E7: station roots, redirected agent/reports folders and hard-linked logs cannot write into capture', async () => {
  const f = await fixture();
  const before = await treeDigest(f.run.runDir);
  let result = await f.agent.execute(request('open', { ...f.args, stationRoot: join(f.run.runDir, 'station') }));
  assert.equal(result.data.code, 'root-in-run');
  await ok(f.agent, 'open', f.args);
  await rm(logPath(f));
  await link(join(f.run.runDir, 'capture.json'), logPath(f));
  result = await f.agent.execute(request('marker.add', { label: 'must not be added' }));
  assert.equal(result.exitCode, 1);
  assert.equal(result.logged, false);
  assert.equal(await readStationMarkers(f.converted.stationRunDir), null);
  await rm(logPath(f));
  const agentDirectory = join(f.converted.stationRunDir, 'agent');
  await rename(agentDirectory, `${agentDirectory}-saved`);
  await symlink(f.run.runDir, agentDirectory, process.platform === 'win32' ? 'junction' : 'dir');
  result = await f.agent.execute(request('state'));
  assert.equal(result.exitCode, 1);
  await rm(agentDirectory);
  await rename(`${agentDirectory}-saved`, agentDirectory);
  const reports = join(f.converted.stationRunDir, 'reports');
  await symlink(f.run.runDir, reports, process.platform === 'win32' ? 'junction' : 'dir');
  result = await f.agent.execute(request('report.cursor'));
  assert.equal(result.exitCode, 1);
  assert.equal(result.data.code, 'report-target');
  assert.equal(result.logged, true);
  await rm(reports);
  assert.deepEqual(await treeDigest(f.run.runDir), before);
});

test('T-023 E7: log/reveal/salt and driver I/O failures never become a successful command', async () => {
  const f = await fixture();
  await ok(f.agent, 'open', f.args);
  await rm(logPath(f));
  await mkdir(logPath(f));
  assert.equal((await f.agent.execute(request('cursor.set', { instantS: 0.2 }))).exitCode, 1);
  await rm(logPath(f), { recursive: true });
  assert.equal((await ok(f.agent, 'state')).instantS, 0);
  class FailingLog extends AgentStore {
    async appendLog() { throw Object.assign(new Error('invented log failure'), { code: 'ENOSPC' }); }
  }
  const noLog = new Agent({ storeFactory: (args) => new FailingLog(args) });
  const result = await noLog.execute(request('open', f.args));
  assert.equal(result.exitCode, 1);
  assert.equal(result.logged, false);
  assert.equal(result.data.code, 'log-failed');
  assert.equal(result.data.outcomeUnknown, true);
  class FailingDriver extends StubDriver {
    async reportCursor() { throw Object.assign(new Error(`Invented VI 1.vi: ${f.args.runDir}`), { code: 'EACCES' }); }
  }
  const failing = new Agent({ driverFactory: () => new FailingDriver() });
  await ok(failing, 'open', f.args);
  const failed = await failing.execute(request('report.cursor'));
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.logged, true);
  assert.equal(failed.data.code, 'io-failed');
  assert.equal(JSON.stringify(failed).includes('Invented VI'), false);
  class InvalidDriver extends StubDriver {
    async reportCursor() { return { unencodable: 1n }; }
    async cursorStep() { throw null; }
  }
  const invalid = new Agent({ driverFactory: () => new InvalidDriver() });
  await ok(invalid, 'open', f.args);
  const badData = await invalid.execute(request('report.cursor'));
  assert.equal(badData.exitCode, 1);
  assert.equal(badData.data.code, 'driver-failed');
  assert.equal((await invalid.execute(request('cursor.step', { by: 'frame', direction: 'next' }))).data.code, 'driver-failed');
  assert.equal(JSON.parse((await readFile(logPath(f), 'utf8')).trim().split('\n').at(-1)).exitCode, 1);
  await writeFile(join(f.args.stationRoot, SALT_FILE), 'bad');
  const salt = await new Agent().execute(request('open', f.args));
  assert.equal(salt.exitCode, 1);
  assert.equal(salt.data.code, 'salt-invalid');
});

// diadem/report.vbs (slice B1) is the REPORT authority: the codes it raises, read from its source, are the contract's.
test('T-023 E7: the report refusal codes are exactly those diadem/report.vbs raises, each with a cause', async () => {
  const source = await readFile(new URL('../diadem/report.vbs', import.meta.url), 'utf8');
  const raised = new Set([...source.matchAll(/"([a-z]+(?:-[a-z]+)+)"/g), ...source.matchAll(/\[DRS-REPORT:([a-z-]+)\]/g)].map((m) => m[1]));
  assert.deepEqual([...raised].sort(), [...REPORT_CODES].sort());
  for (const code of REPORT_CODES) assert.equal(errorCause({ code }).code, code, 'every report code has its own cause');
  assert.ok(REPORT_DIADEM_ONLY.every((code) => REPORT_CODES.includes(code)));
  assert.match(source, new RegExp(`Const DrsReportMaxPages = ${REPORT_MAX_PAGES}\\r?\\n`));
});

test('T-023 E7: in a stub report, a text value DIAdem cannot read counts as its one-line fallback, as in diadem/report.vbs', async () => {
  // Two station markers at 0.6 s with 79 and 80 lines: together they overflow the page's 144 lines, but DIAdem 2026
  // reads a label holding a surrogate as "label not readable in DIAdem", one line, and the page fits.
  const outcome = async (first) => {
    const f = await agentFixture(join(work.dir, String(++counter)), { stationMarkers: [
      { id: 'invented-first', instantMs: 600, label: `${first}${'\n'.repeat(78)}` },
      { id: 'invented-second', instantMs: 600, label: `i${'\n'.repeat(79)}` },
    ] });
    await ok(f.agent, 'open', { ...f.args, instantS: 0.6 });
    const codes = [];
    for (const [command, args] of [['report.cursor', {}], ['report.clip', { fromMarkerId: 'invented-first', toMarkerId: 'fixture-end' }]]) {
      const result = await f.agent.execute(request(command, args));
      codes.push(result.exitCode === 0 ? result.data.pageCount : result.data.code);
    }
    return codes;
  };
  assert.deepEqual(await outcome('\u{1F600}'), [1, 1]);
  assert.deepEqual(await outcome('x'), ['report-too-dense', 'report-too-dense']);
});

test('T-023 E7: stub reports refuse as diadem/report.vbs does and take its names, never replacing a file', async () => {
  const seen = new Set();
  const refuses = async (agent, command, args, code) => {
    const result = await agent.execute(request(command, args));
    assert.equal(result.exitCode, 1, JSON.stringify(result));
    assert.equal(result.data.code, code, JSON.stringify(result));
    seen.add(code);
  };
  // Two 80-line labels on one frame row overflow the page's 144 lines; one label alone is at most 80 characters.
  const dense = `i${'\n'.repeat(79)}`;
  const f = await agentFixture(join(work.dir, String(++counter)), { stationMarkers: [
    { id: 'invented-empty-from', instantMs: 650, label: 'invented empty from' },
    { id: 'invented-empty-to', instantMs: 680, label: 'invented empty to' },
    { id: 'invented-dense-1', instantMs: 600, label: dense }, { id: 'invented-dense-2', instantMs: 600, label: dense },
  ] });
  const reports = join(f.converted.stationRunDir, 'reports');
  await ok(f.agent, 'open', { ...f.args, instantS: 0.2 });
  for (const [from, to, code] of [
    ['fixture-start', 'invented-unknown', 'marker-not-found'],
    ['#0', '#1', 'marker-not-found'], ['#1', '#8', 'marker-not-found'], ['#99999999999999999', '#1', 'marker-not-found'],
    ['#1', 'fixture-start', 'clip-same-marker'], ['fixture-end', 'fixture-start', 'clip-order'],
    ['invented-empty-from', 'invented-empty-to', 'empty-clip'],
  ]) await refuses(f.agent, 'report.clip', { fromMarkerId: from, toMarkerId: to }, code);
  // An empty selector never reaches a driver: agent-command@1 refuses it for stub and DIAdem alike.
  assert.equal((await f.agent.execute(request('report.clip', { fromMarkerId: '', toMarkerId: 'fixture-end' }))).data.code, 'invalid-command');
  // A #N selector is a Markers row; any other selector is the one marker whose id it matches.
  assert.equal((await ok(f.agent, 'report.clip', { fromMarkerId: '#1', toMarkerId: hash('fixture-middle') })).pageCount, 3);
  await ok(f.agent, 'cursor.set', { instantS: 0.6 });
  await refuses(f.agent, 'report.cursor', {}, 'report-too-dense');
  await ok(f.agent, 'cursor.set', { instantS: 0.2 });
  const first = await ok(f.agent, 'report.cursor');
  const second = await ok(f.agent, 'report.cursor');
  assert.deepEqual([first.path, second.path], [hash(join(reports, 'stub-cursor-at-+0.200000s.json')), hash(join(reports, 'stub-cursor-at-+0.200000s-2.json'))]);
  for (let n = 3; n <= 99; n += 1) await writeFile(join(reports, `stub-cursor-at-+0.200000s-${n}.json`), 'invented foreign file');
  await refuses(f.agent, 'report.cursor', {}, 'report-exists');
  assert.equal(await readFile(join(reports, 'stub-cursor-at-+0.200000s-99.json'), 'utf8'), 'invented foreign file');
  await rm(reports, { recursive: true });
  await writeFile(reports, 'invented file where the reports folder belongs');
  await refuses(f.agent, 'report.cursor', {}, 'report-target');
  await rm(reports);

  const empty = await writeSyntheticRun(join(work.dir, String(++counter)), {
    frames: false, gpu: false, markers: [], dett: false, visa: false, resources: { atMs: [0, 100], disks: [], counters: [] },
  });
  const args = { runDir: empty.runDir, stationRoot: join(dirname(empty.runDir), 'station') };
  await convertRun(args);
  await writeFile(join(args.stationRoot, SALT_FILE), TEST_SALT);
  const agent = new Agent({ driverFactory: () => new StubDriver() });
  await ok(agent, 'open', args);
  await refuses(agent, 'report.clip', { fromMarkerId: '#1', toMarkerId: '#2' }, 'no-markers');
  // clip-too-long and report-failed are covered by the large-clip and streamed-failure tests.
  seen.add('clip-too-long').add('report-failed');
  assert.deepEqual([...seen].sort(), REPORT_CODES.filter((code) => !REPORT_DIADEM_ONLY.includes(code)).sort());
});

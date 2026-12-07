import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStationMarkers, RUN_FILE, stableByTime, STATION_MARKER_KIND } from './convert.mjs';
import { AgentError, REPORT_CODES } from './agent-contract.mjs';
import { reportMarkerRow, StubDriver } from './agent-stub.mjs';
import { tdmsTimeToUnixNs } from './tdms-reader.mjs';

const TOOLS = fileURLToPath(new URL('../tools/', import.meta.url));
const POWERSHELL_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File'];
const AUTOMATION_CODES = new Set(['diadem-unavailable', 'diadem-busy', 'diadem-failed', 'not-review-layout']);
// tools/open-review.ps1's exit codes (DRS-REQ-018) as agent error codes.
export const OPEN_REVIEW_CODES = Object.freeze({
  1: 'diadem-failed', 2: 'bad-run-folder', 3: 'root-in-run', 4: 'bad-run-folder',
  5: 'diadem-unavailable', 6: 'diadem-unavailable', 7: 'diadem-busy', 8: 'diadem-failed',
});
const READOUT = ['tdms', 'shownRow', 'captionDone', 'image', 'frameRows', 'markerRows', 'dettRows', 'visaRows',
  'dettCount', 'visaCount', 'markerCount', 'firstDettRow', 'firstVisaRow', 'firstMarkerRow'];
const STEP_GROUPS = { frame: 'Frames', gap: 'Frames', marker: 'Markers', dett: 'DettEvents', visa: 'VisaCalls' };
// Each automation call's deadline: every call of open (and tools/open-review.ps1), a clip report (200 pages measured
// at about 5 min), and every other call.
export const DEADLINES_MS = Object.freeze({ open: 120_000, reportClip: 600_000, call: 60_000 });

// Text as its UTF-16 code units, four hex digits each, so a surrogate pair crosses as the two units VBScript sees.
export function hex(text) {
  const value = String(text);
  let out = '';
  for (let i = 0; i < value.length; i += 1) out += value.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  return out;
}
export const unhex = (text) => String.fromCharCode(...(String(text).match(/[0-9A-Fa-f]{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)));
export function bits(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeDoubleBE(value);
  return buffer.toString('hex');
}
export function fromBits(text) {
  if (typeof text !== 'string' || !/^[0-9a-f]{16}$/.test(text)) return null;
  return Buffer.from(text, 'hex').readDoubleBE();
}

/**
 * The approved automation route (DRS-REQ-018) as a transport: tools/open-review.ps1 opens a run, and one long-lived
 * tools/diadem-agent.ps1 child runs diadem/agent-bridge.vbs in the open review for every other call. Off Windows, or
 * where PowerShell cannot start, every call fails with diadem-unavailable; nothing falls back to the stub. The child's
 * stderr is discarded and it is never left keeping Node.js alive while idle.
 */
export class DiademAutomation {
  constructor({ platform = process.platform, spawnProcess = spawn, powershell, deadlines = {} } = {}) {
    this.platform = platform;
    this.spawnProcess = spawnProcess;
    this.powershell = powershell ?? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    this.deadlines = { ...DEADLINES_MS, ...deadlines };
    this.child = null;
    this.waiting = null;
    this.unsettled = false;
  }

  available() {
    if (this.platform !== 'win32') throw new AgentError('diadem-unavailable');
  }

  // After a call stopped unanswered (a deadline kill, or a child that ended with a request in flight) DIAdem may
  // still run that command. The next call is refused once with diadem-busy, before anything is spawned or written,
  // so the user inspects DIAdem; the one after it proceeds. The launch mutex alone cannot say this: Windows reports
  // it abandoned only while another handle keeps it alive.
  checkpoint() {
    if (!this.unsettled) return;
    this.unsettled = false;
    throw new AgentError('diadem-busy');
  }

  // Each child has its own queue, so a child that ends late never fails the calls of its replacement.
  start() {
    const child = this.spawnProcess(this.powershell, [...POWERSHELL_ARGS, join(TOOLS, 'diadem-agent.ps1')], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
    const waiting = [];
    let spawned = false;
    child.once?.('spawn', () => { spawned = true; });
    // Only the current child may fail or answer calls; a superseded child's late exit, error or line is ignored.
    // A child that ends with requests in flight leaves DIAdem unsettled; one that never started does not.
    // With no request IDs, a line that is not JSON, or any line while nothing waits, puts the child out of step with
    // its queue: it is dropped and killed, so no later reply can answer another call. A malformed answer to a request
    // in flight is a lost command (every waiting call fails and DIAdem is unsettled); an unsolicited line is not.
    const fail = (code, inFlight = waiting.length > 0) => {
      if (this.child !== child) return;
      this.drop();
      if (inFlight) this.unsettled = true;
      for (const { reject } of waiting.splice(0)) reject(new AgentError(code));
    };
    child.on('error', (error) => fail(error?.code === 'ENOENT' ? 'diadem-unavailable' : 'diadem-failed', spawned && waiting.length > 0));
    child.on('exit', () => fail('diadem-failed'));
    child.stdin.on('error', () => fail('diadem-failed', spawned && waiting.length > 0));
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child !== child) return;
      if (!waiting.length) {
        this.drop();
        child.kill?.();
        return;
      }
      let answer;
      try {
        answer = JSON.parse(line);
      } catch {
        fail('diadem-failed', true);
        child.kill?.();
        return;
      }
      waiting.shift().resolve(answer);
      this.idle();
    });
    this.child = child;
    this.waiting = waiting;
    return child;
  }

  drop() {
    this.child = null;
    this.waiting = null;
  }

  idle() {
    if (this.waiting?.length || !this.child) return;
    this.child.unref?.();
    this.child.stdout?.unref?.();
    this.child.stdin?.unref?.();
  }

  // A call that outlives its deadline is diadem-timeout: its child is killed and the next call starts a new one.
  async call(request, { deadline = 'call' } = {}) {
    this.available();
    this.checkpoint();
    const child = this.child ?? this.start();
    const waiting = this.waiting;
    child.ref?.();
    child.stdout?.ref?.();
    child.stdin?.ref?.();
    let timer;
    const answer = await new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      timer = setTimeout(() => {
        const i = waiting.indexOf(entry);
        if (i >= 0) waiting.splice(i, 1);
        if (this.child === child) this.drop();
        this.unsettled = true;
        for (const other of waiting.splice(0)) other.reject(new AgentError('diadem-timeout'));
        child.kill?.();
        reject(new AgentError('diadem-timeout'));
      }, this.deadlines[deadline]);
      waiting.push(entry);
      child.stdin.write(`${JSON.stringify(request)}\n`);
    }).finally(() => clearTimeout(timer));
    if (!answer || answer.ok !== true) {
      throw new AgentError(AUTOMATION_CODES.has(answer?.code) ? answer.code : 'diadem-failed');
    }
    return answer;
  }

  async openReview({ runDir, stationRoot }) {
    this.available();
    this.checkpoint();
    let timer;
    return new Promise((resolve, reject) => {
      const child = this.spawnProcess(this.powershell, [...POWERSHELL_ARGS, join(TOOLS, 'open-review.ps1'),
        '-RunFolder', runDir, '-StationRoot', stationRoot], { stdio: 'ignore', windowsHide: true });
      child.on('error', (error) => reject(new AgentError(error?.code === 'ENOENT' ? 'diadem-unavailable' : 'diadem-failed')));
      child.on('exit', (code) => resolve(code));
      timer = setTimeout(() => {
        child.kill?.();
        this.unsettled = true;
        reject(new AgentError('diadem-timeout'));
      }, this.deadlines.open);
    }).finally(() => clearTimeout(timer));
  }

  close() {
    const child = this.child;
    this.drop();
    child?.stdin?.end();
    child?.unref?.();
  }
}

/** run.tdms as DIAdem loaded it: every marker of its Markers group, station markers included, never the sidecar. */
class LoadedRun extends StubDriver {
  async refreshMarkers() {
    if (this.markers) return;
    this.markers = this.values('Markers', 'Time_s').map((instantS, i) => ({
      instantS, timeNs: tdmsTimeToUnixNs(this.values('Markers', 'Time')[i]),
      id: this.values('Markers', 'Id')[i], kind: this.values('Markers', 'Kind')[i], label: this.values('Markers', 'Label')[i],
    }));
    this.markerCounts = this.values('Frames', 'MarkerCount');
    this.firstMarkers = this.values('Frames', 'FirstMarkerRow');
  }
}

/**
 * The E7 driver on the licensed DIAdem 2026 (FC-LAYOUT, #55): every command runs in the open DRS Review through the
 * review's own user commands, so the cursor, caption, picture and station markers are DIAdem's. After each command
 * the driver reads what VIEW shows and checks it against run.tdms as DIAdem loaded it: the shown frame, its picture,
 * the FC-INDEX counts and first rows at the cursor, each group's rows, and that the caption finished at the cursor.
 * Any disagreement is refused with diadem-mismatch, never repaired. The returned state is run.tdms's at DIAdem's own
 * cursor. Station markers change only through the review (DrsAddStationMarker, DrsRemoveStationMarker), which edits the
 * sidecar and converts the run again; run.tdms is then read again. A sidecar that no longer matches the open review's
 * station markers is refused with review-stale. The REPORT methods run slice B1's DrsReportCursor and DrsReportClip
 * (diadem/report.vbs) in the review: B1 renders and publishes the PDF under the station run's reports folder, and
 * each of its [DRS-REPORT:<code>] refusals is an AgentError with B1's code and message. Nothing is printed, logged or
 * written here.
 */
export class DiademDriver {
  evidence = 'diadem';

  constructor({ automation = new DiademAutomation() } = {}) {
    this.automation = automation;
  }

  async open(args, context) {
    this.context = context;
    this.tdms = resolve(join(context.stationRunDir, RUN_FILE));
    let readout = await this.bridge('readout', {}, 'open');
    if (readout.status !== 'run') {
      const code = await this.automation.openReview({ runDir: context.runDir, stationRoot: context.stationRoot });
      if (code !== 0) throw new AgentError(OPEN_REVIEW_CODES[code] ?? 'diadem-failed');
      readout = await this.bridge('readout', {}, 'open');
    }
    this.checkRun(readout);
    await this.load();
    // As the contract says, the default instant is 0, and setting the cursor clears the review's step selection.
    const target = args.markerId !== undefined ? { markerId: args.markerId } : { instantS: args.instantS ?? 0 };
    return { state: (await this.setCursor(target, 'open')).state };
  }

  async load() {
    const run = new LoadedRun();
    await run.open({}, this.context);
    this.run = run;
  }

  async bridge(op, { direction = '', x = null, number = null, text = null } = {}, deadline = 'call') {
    const answer = await this.automation.call({
      op, tdms: hex(this.tdms), direction, x: x === null ? null : bits(x), number: number === null ? null : bits(number),
      text: text === null ? null : hex(text),
    }, { deadline });
    if (answer.status === 'absent') return { status: 'absent' };
    const out = typeof answer.out === 'string' ? answer.out : '';
    if (out === 'none') return { status: 'none' };
    const fields = out.split('\t');
    if (fields[0] === 'error') {
      const known = ['not-review-layout', 'diadem-failed'].includes(fields[1])
        || (op.startsWith('report-') && REPORT_CODES.includes(fields[1]));
      throw new AgentError(known ? fields[1] : 'diadem-failed', unhex(fields[2] ?? ''));
    }
    if (fields[0] !== 'ok' || fields.length !== READOUT.length + 2) throw new AgentError('diadem-failed');
    const readout = { status: 'run', x: fromBits(answer.x), x0: fromBits(answer.x0), result: unhex(fields.at(-1)) };
    READOUT.forEach((name, i) => {
      readout[name] = ['tdms', 'image'].includes(name) ? unhex(fields[i + 1]) : Number(fields[i + 1]);
    });
    if (readout.x === null || readout.x0 === null) throw new AgentError('diadem-failed');
    return readout;
  }

  checkRun(readout) {
    if (readout.status !== 'run') throw new AgentError('not-review-layout');
    if (resolve(readout.tdms).toLowerCase() !== this.tdms.toLowerCase()) throw new AgentError('not-review-layout');
  }

  // The sidecar's station markers are the ones of the run.tdms that DIAdem shows (ADR-0008, decision 3).
  async checkFresh() {
    const sidecar = (await readStationMarkers(this.context.stationRunDir)) ?? [];
    const key = (id, label) => JSON.stringify([id, label]);
    // The station markers of run.tdms, in row order, must be the sidecar's as the converter orders them: by time,
    // ties in sidecar order (stableByTime). Tie order is part of freshness, because conversion keeps source order and
    // marker steps visit ties in row order. Converter and check share one time formula, and a TDMS timestamp
    // round-trips its nanoseconds exactly.
    const want = stableByTime(sidecar.map((marker) => ({ key: key(marker.id ?? '', marker.label),
      timeNs: this.run.t0Ns + BigInt(Math.round(marker.instantMs * 1e6)) })), (marker) => marker.timeNs);
    const have = this.run.markers.filter((marker) => marker.kind === STATION_MARKER_KIND)
      .map((marker) => ({ key: key(marker.id, marker.label), timeNs: marker.timeNs }));
    if (want.length !== have.length || want.some((marker, i) => marker.key !== have[i].key || marker.timeNs !== have[i].timeNs)) {
      throw new AgentError('review-stale');
    }
  }

  async verify(readout) {
    this.checkRun(readout);
    await this.checkFresh();
    const run = this.run;
    const rows = (group) => run.values(group, 'Time_s').length;
    if (readout.frameRows !== rows('Frames') || readout.markerRows !== rows('Markers')
        || readout.dettRows !== rows('DettEvents') || readout.visaRows !== rows('VisaCalls')) throw new AgentError('review-stale');
    const state = run.stateAt(readout.x);
    const shown = state.ShownRow;
    const at = (name) => (shown ? run.values('Frames', name)[shown - 1] : 0);
    const expected = {
      shownRow: shown, captionDone: 1, image: state.frame?.image ?? '',
      dettCount: at('DettCount'), visaCount: at('VisaCount'), markerCount: at('MarkerCount'),
      firstDettRow: at('FirstDettRow'), firstVisaRow: at('FirstVisaRow'), firstMarkerRow: at('FirstMarkerRow'),
    };
    if (Object.entries(expected).some(([name, value]) => readout[name] !== value)) throw new AgentError('diadem-mismatch');
    return state;
  }

  async cursorSet(args) {
    return this.setCursor(args, 'call');
  }

  async setCursor({ instantS, markerId }, deadline) {
    await this.checkFresh();
    const target = markerId === undefined ? instantS : this.run.marker(markerId).instantS;
    const readout = await this.bridge('set', { x: target }, deadline);
    const state = await this.verify(readout);
    if (!Object.is(readout.x, target)) throw new AgentError('diadem-mismatch');
    return { state };
  }

  async cursorStep(args) {
    const { by, direction } = args;
    await this.checkFresh();
    const run = this.run;
    const options = { direction };
    if (by === 'dett') {
      if (args.eventType !== undefined) options.number = args.eventType;
      if (args.vi !== undefined) {
        const vis = [...new Set(run.values('DettEvents', 'VI'))].filter((vi) => this.context.matches(vi, args.vi));
        if (!vis.length) throw new AgentError('step-boundary');
        options.text = vis.includes(args.vi) ? args.vi : vis[0];
      }
    }
    if (by === 'visa') options.number = args.minimumDurationS;
    const readout = await this.bridge(`step-${by}`, options);
    const state = await this.verify(readout);
    const row = Number(readout.result);
    if (!Number.isSafeInteger(row) || row < 0) throw new AgentError('diadem-mismatch');
    if (row === 0) {
      if (!Object.is(readout.x, readout.x0)) throw new AgentError('diadem-mismatch');
      throw new AgentError('step-boundary');
    }
    const group = STEP_GROUPS[by];
    const i = row - 1;
    const times = run.values(group, 'Time_s');
    const matches = by === 'frame' ? run.written.includes(row)
      : by === 'gap' ? run.values('Frames', 'Gap')[i] === 1
      : by === 'dett' ? (options.number === undefined || run.values(group, 'EventType')[i] === options.number)
        && (options.text === undefined || run.values(group, 'VI')[i] === options.text)
      : by === 'visa' ? run.values(group, 'Duration_s')[i] > options.number
      : true;
    const ordered = direction === 'next' ? readout.x >= readout.x0 : direction === 'previous' ? readout.x <= readout.x0
      : row === (direction === 'first' ? run.written[0] : run.written.at(-1));
    if (row > times.length || !Object.is(times[i], readout.x) || !matches || !ordered) throw new AgentError('diadem-mismatch');
    return { selection: { by, row, instantS: readout.x }, state };
  }

  async state() {
    return this.verify(await this.bridge('readout'));
  }

  async markerAdd({ label }) {
    if (/[\uD800-\uDFFF]/.test(label)) throw new AgentError('label-unreadable');
    await this.checkFresh();
    const readout = await this.bridge('marker-add', { text: label });
    await this.load();
    const state = await this.verify(readout);
    return { marker: this.run.markerData(this.run.marker(readout.result, true)), state };
  }

  async markerRemove({ id }) {
    await this.checkFresh();
    const removed = this.run.markerData(this.run.marker(id, true));
    const readout = await this.bridge('marker-remove', { text: removed.id });
    await this.load();
    const state = await this.verify(readout);
    if (this.run.markers.some((marker) => marker.id === removed.id && marker.kind === STATION_MARKER_KIND)) {
      throw new AgentError('diadem-mismatch');
    }
    return { marker: removed, state };
  }

  async reportCursor() {
    await this.checkFresh();
    return this.report('cursor', await this.bridge('report-cursor'));
  }

  // The selectors resolve to Markers rows here, as the stub resolves them (a #N row, else the one marker whose id the
  // selector matches, raw or hashed); one that resolves to no row is sent as row 0, so B1 decides between no-markers
  // and marker-not-found.
  async reportClip({ fromMarkerId, toMarkerId }) {
    await this.checkFresh();
    const [from, to] = [fromMarkerId, toMarkerId].map((selector) => reportMarkerRow(this.run.markers, selector, this.context.matches));
    return this.report('clip', await this.bridge('report-clip', { x: from, number: to }, 'reportClip'));
  }

  // B1 publishes into the station run's reports folder and leaves the cursor where it was.
  async report(kind, readout) {
    await this.verify(readout);
    if (!Object.is(readout.x, readout.x0)) throw new AgentError('diadem-mismatch');
    const [path, pages, ms, ...rest] = readout.result.split('\t');
    const pageCount = Number(pages);
    const elapsedMs = Number(ms);
    if (rest.length || !path || !Number.isSafeInteger(pageCount) || pageCount < 1 || !Number.isFinite(elapsedMs) || elapsedMs < 0
        || resolve(dirname(path)).toLowerCase() !== resolve(this.context.stationRunDir, 'reports').toLowerCase()
        || !/\.pdf$/i.test(basename(path))) throw new AgentError('diadem-mismatch');
    let file;
    try {
      file = await stat(path);
    } catch {
      throw new AgentError('diadem-mismatch');
    }
    if (!file.isFile()) throw new AgentError('diadem-mismatch');
    return { path, kind, pageCount, rendered: true, acceptance: false, elapsedMs };
  }
}

/**
 * One automation, shared by every driver (review session) the factory makes; close() ends its child at exit. Its
 * unsettled state after a stopped call therefore survives a new session, but not a restart of the Node.js process.
 */
export function diademDriverFactory({ automation = new DiademAutomation() } = {}) {
  const factory = () => new DiademDriver({ automation });
  factory.close = () => automation.close();
  return factory;
}

import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  addStationMarker, readStationMarkers, removeStationMarker, RUN_FILE, RUN_SCHEMA, STATION_MARKER_KIND,
} from './convert.mjs';
import { correlate } from './correlate.mjs';
import { readBounded } from './bounded-read.mjs';
import { readTdms, TdmsReadError, tdmsTimeToUnixNs } from './tdms-reader.mjs';
import { CURVE_CHANNELS, MIB } from './uniform.mjs';
import { AgentError, validInstant } from './agent-contract.mjs';

const INDEX_NAMES = ['ShownRow', 'PrevWrittenRow', 'NextWrittenRow', 'Gap',
  'DettCount', 'VisaCount', 'MarkerCount', 'FirstDettRow', 'FirstVisaRow', 'FirstMarkerRow'];
const COLUMNS = {
  Frames: ['FrameIndex', 'Written', 'Image', 'ArrivalTimed', 'Interval_s', ...INDEX_NAMES],
  Resources: [], Gpu: [],
  DettEvents: ['EventType', 'VI', 'Event', 'Details'],
  VisaCalls: ['Duration_s', 'Call', 'Type', 'StatusCode'],
  Markers: ['Id', 'Kind', 'Label'],
};
const STRING_COLUMNS = new Set(['Image', 'VI', 'Event', 'Details', 'Call', 'Type', 'Id', 'Kind', 'Label']);
const FLOAT_COLUMNS = new Set(['Time_s', 'ArrivalTimed', 'Interval_s', 'Duration_s']);
const finiteOrNull = (value) => Number.isFinite(value) ? value : null;

function upperBound(times, instantS, includeEqual = true) {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (times[mid] < instantS || (includeEqual && times[mid] === instantS)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class StubDriver {
  evidence = 'stub';

  constructor({ markerId = () => `s-${randomUUID()}` } = {}) {
    this.markerId = markerId;
  }

  values(group, name) {
    const channel = this.file.groups.get(group)?.channels.get(name);
    if (!channel) throw new AgentError('tdms-invalid');
    return channel.values;
  }

  async open(args, context) {
    this.context = context;
    const path = join(context.stationRunDir, RUN_FILE);
    if (!(await stat(path)).isFile()) throw new AgentError('tdms-invalid');
    const bytes = await readBounded(path, 256 * MIB, {
      tooLarge: () => new AgentError('tdms-invalid'),
    });
    try {
      this.file = readTdms(bytes);
    } catch (error) {
      if (!(error instanceof TdmsReadError || error instanceof TypeError || error instanceof RangeError)) throw error;
      throw new AgentError('tdms-invalid');
    }
    this.validate();
    this.baseMarkers = this.values('Markers', 'Time_s').map((instantS, i) => ({
      instantS, timeNs: tdmsTimeToUnixNs(this.values('Markers', 'Time')[i]),
      id: this.values('Markers', 'Id')[i], kind: this.values('Markers', 'Kind')[i], label: this.values('Markers', 'Label')[i],
    })).filter((marker) => marker.kind !== STATION_MARKER_KIND);
    this.written = this.values('Frames', 'Written').flatMap((written, i) =>
      written && this.values('Frames', 'ShownRow')[i] === i + 1 ? [i + 1] : []);
    this.stepIndexes = new Map();
    this.markerSignature = undefined;
    await this.refreshMarkers();
    this.instantS = 0;
    this.selection = null;
    if (args.instantS !== undefined || args.markerId !== undefined) await this.cursorSet(args);
    return { state: await this.state() };
  }

  validate() {
    if (this.file.properties.drs_schema !== RUN_SCHEMA
        || typeof this.file.properties.lba_run_dir !== 'string'
        || relative(this.context.runDir, this.file.properties.lba_run_dir) !== ''
        || typeof this.file.properties.t0_utc?.seconds !== 'bigint') throw new AgentError('tdms-invalid');
    this.t0Ns = tdmsTimeToUnixNs(this.file.properties.t0_utc);
    for (const [group, names] of Object.entries(COLUMNS)) {
      const times = this.values(group, 'Time_s');
      const instants = this.values(group, 'Time');
      for (const name of ['Time_s', 'Time', ...names]) {
        const type = name === 'Time' ? 'timestamp' : name === 'StatusCode' ? 'int64'
          : STRING_COLUMNS.has(name) ? 'string' : FLOAT_COLUMNS.has(name) ? 'float64' : 'int32';
        if (this.values(group, name).length !== times.length || this.file.groups.get(group).channels.get(name).type !== type) {
          throw new AgentError('tdms-invalid');
        }
      }
      for (let i = 0; i < times.length; i += 1) {
        if (!validInstant(times[i]) || (i && times[i] < times[i - 1])
            || typeof instants[i]?.seconds !== 'bigint'
            || times[i] !== Number(tdmsTimeToUnixNs(instants[i]) - this.t0Ns) / 1e9) throw new AgentError('tdms-invalid');
      }
    }
    if (this.values('Frames', 'Written').some((value) => value !== 0 && value !== 1)
        || this.values('VisaCalls', 'StatusCode').some((value) => !Number.isSafeInteger(Number(value)))) {
      throw new AgentError('tdms-invalid');
    }
    this.frameRows = this.values('Frames', 'Time').map((time, i) => ({
      timeNs: tdmsTimeToUnixNs(time), written: this.values('Frames', 'Written')[i],
      intervalS: this.values('Frames', 'Interval_s')[i],
    }));
    this.dettNs = this.values('DettEvents', 'Time').map(tdmsTimeToUnixNs);
    this.visaNs = this.values('VisaCalls', 'Time').map(tdmsTimeToUnixNs);
    const expected = correlate(this.frameRows, this.dettNs, this.visaNs, this.values('Markers', 'Time').map(tdmsTimeToUnixNs));
    for (const name of INDEX_NAMES) {
      if (this.values('Frames', name).some((value, i) => value !== expected[name][i])) throw new AgentError('tdms-invalid');
    }
    if (!Object.is(this.file.groups.get('Frames').properties.interval_median_s, expected.interval_median_s)) {
      throw new AgentError('tdms-invalid');
    }
  }

  async refreshMarkers() {
    const station = (await readStationMarkers(this.context.stationRunDir)) ?? [];
    const signature = JSON.stringify(station);
    if (signature === this.markerSignature) return;
    const added = station.map((marker) => {
      if (!validInstant(marker.instantMs / 1000)) throw new AgentError('bad-input');
      const timeNs = this.t0Ns + BigInt(Math.round(marker.instantMs * 1e6));
      return { timeNs, instantS: Number(timeNs - this.t0Ns) / 1e9,
        id: marker.id ?? '', kind: marker.kind, label: marker.label };
    });
    // Stable sort preserves capture, DETT, station ordering at ties, just as conversion does.
    this.markers = [...this.baseMarkers, ...added].sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0);
    const updated = correlate(this.frameRows, this.dettNs, this.visaNs, this.markers.map((marker) => marker.timeNs));
    this.markerCounts = updated.MarkerCount;
    this.firstMarkers = updated.FirstMarkerRow;
    this.markerSignature = signature;
    this.stepIndexes.delete('marker');
    if (this.selection?.by === 'marker') this.selection = null;
  }

  marker(selector, stationOnly = false) {
    const found = this.markers.filter((marker) => marker.id !== '' && this.context.matches(marker.id, selector)
      && (!stationOnly || marker.kind === STATION_MARKER_KIND));
    if (found.length !== 1) throw new AgentError(stationOnly ? 'station-marker-not-found' : 'marker-not-found');
    return found[0];
  }

  markerData(marker, i = this.markers.indexOf(marker)) {
    return { row: i + 1, instantS: marker.instantS, id: marker.id, kind: marker.kind, label: marker.label };
  }

  async cursorSet({ instantS, markerId }) {
    await this.refreshMarkers();
    const target = markerId === undefined ? instantS : this.marker(markerId).instantS;
    const state = this.stateAt(target);
    this.instantS = target;
    this.selection = null;
    return { state };
  }

  async cursorStep(args) {
    const { by, direction } = args;
    await this.refreshMarkers();
    const times = this.values('Frames', 'Time_s');
    const packet = upperBound(times, this.instantS) - 1;
    let row;
    let instantS;
    let index;
    const key = JSON.stringify([by, args.eventType ?? null, args.vi ?? null, args.minimumDurationS ?? null]);
    if (by === 'frame') {
      if (direction === 'first') row = this.written[0];
      else if (direction === 'last') row = this.written.at(-1);
      else if (packet < 0) row = direction === 'next' ? this.written[0] : 0;
      else row = this.values('Frames', direction === 'next' ? 'NextWrittenRow' : 'PrevWrittenRow')[packet];
      instantS = times[row - 1];
    } else {
      let cached = this.stepIndexes.get(by);
      if (cached?.key !== key) {
        let candidates;
        if (by === 'marker') candidates = this.markers.map((marker, i) => ({ row: i + 1, instantS: marker.instantS }));
        else {
          const group = by === 'dett' ? 'DettEvents' : by === 'visa' ? 'VisaCalls' : 'Frames';
          candidates = this.values(group, 'Time_s').flatMap((time, i) => {
            const matches = by === 'dett'
              ? (args.eventType === undefined || this.values(group, 'EventType')[i] === args.eventType)
                && (args.vi === undefined || this.context.matches(this.values(group, 'VI')[i], args.vi))
              : by === 'visa' ? this.values(group, 'Duration_s')[i] > args.minimumDurationS : this.values(group, 'Gap')[i] === 1;
            return matches ? [{ row: i + 1, instantS: time }] : [];
          });
        }
        cached = { key, candidates, times: candidates.map((candidate) => candidate.instantS) };
        this.stepIndexes.set(by, cached);
      }
      index = this.selection?.key === key ? this.selection.index + (direction === 'next' ? 1 : -1)
        : upperBound(cached.times, this.instantS, direction === 'next') - (direction === 'next' ? 0 : 1);
      const chosen = cached.candidates[index];
      row = chosen?.row;
      instantS = chosen?.instantS;
    }
    if (!row) throw new AgentError('step-boundary');
    const state = this.stateAt(instantS);
    this.instantS = instantS;
    this.selection = { key, by, index };
    return { selection: { by, row, instantS }, state };
  }

  frame(row, instantS) {
    if (!row) return null;
    const i = row - 1;
    return {
      row, frameIndex: this.values('Frames', 'FrameIndex')[i], instantS: this.values('Frames', 'Time_s')[i],
      image: this.values('Frames', 'Image')[i], ageMs: (instantS - this.values('Frames', 'Time_s')[i]) * 1000,
      intervalS: finiteOrNull(this.values('Frames', 'Interval_s')[i]),
      arrivalTimed: finiteOrNull(this.values('Frames', 'ArrivalTimed')[i]),
    };
  }

  stateAt(instantS, { includeMarkers = true } = {}) {
    const packet = upperBound(this.values('Frames', 'Time_s'), instantS) - 1;
    const shown = packet < 0 ? 0 : this.values('Frames', 'ShownRow')[packet];
    const next = shown ? this.values('Frames', 'NextWrittenRow')[shown - 1] : 0;
    const curves = [];
    for (const group of ['Resources', 'Gpu']) {
      const times = this.values(group, 'Time_s');
      const at = upperBound(times, instantS) - 1;
      for (const [name, channel] of this.file.groups.get(group).channels) {
        if (!CURVE_CHANNELS[group].test(name)) continue;
        if (channel.values.length !== times.length || channel.type !== 'float64'
            || (channel.properties.unit_string !== undefined && typeof channel.properties.unit_string !== 'string')) {
          throw new AgentError('tdms-invalid');
        }
        const value = at < 0 || instantS > times.at(-1) ? null : finiteOrNull(channel.values[at]);
        curves.push({ group, channel: name, unit: channel.properties.unit_string ?? '',
          sampleInstantS: at < 0 ? null : times[at], value, availability: value === null ? 'not-sampled' : 'sampled' });
      }
    }
    const rows = (group, countName, firstName, build) => {
      const count = shown ? this.values('Frames', countName)[shown - 1] : 0;
      const first = shown ? this.values('Frames', firstName)[shown - 1] : 0;
      return Array.from({ length: count }, (_, offset) => {
        const i = first - 1 + offset;
        return { row: i + 1, instantS: this.values(group, 'Time_s')[i], ...build(i) };
      });
    };
    const dett = rows('DettEvents', 'DettCount', 'FirstDettRow', (i) => ({
      eventType: this.values('DettEvents', 'EventType')[i], vi: this.values('DettEvents', 'VI')[i],
      event: this.values('DettEvents', 'Event')[i], details: this.values('DettEvents', 'Details')[i],
    }));
    const visa = rows('VisaCalls', 'VisaCount', 'FirstVisaRow', (i) => ({
      durationS: finiteOrNull(this.values('VisaCalls', 'Duration_s')[i]), call: this.values('VisaCalls', 'Call')[i],
      type: this.values('VisaCalls', 'Type')[i], statusCode: Number(this.values('VisaCalls', 'StatusCode')[i]),
    }));
    const count = shown ? this.markerCounts[shown - 1] : 0;
    const start = shown ? this.firstMarkers[shown - 1] - 1 : 0;
    const markers = this.markers.slice(start, start + count).map((marker, i) => this.markerData(marker, start + i));
    return {
      instantS, ShownRow: shown, frame: this.frame(shown, instantS), curves,
      E1: { fromS: shown ? this.values('Frames', 'Time_s')[shown - 1] : null,
        untilS: next ? this.values('Frames', 'Time_s')[next - 1] : null,
        dettCount: dett.length, visaCount: visa.length, markerCount: markers.length, dett, visa, markers },
      ...(includeMarkers ? { markers: this.markers.map((marker, i) => this.markerData(marker, i)) } : {}),
    };
  }

  async state() {
    await this.refreshMarkers();
    return this.stateAt(this.instantS);
  }

  async markerAdd({ label }) {
    await this.refreshMarkers();
    const { marker } = await addStationMarker({
      runDir: this.context.runDir, stationRoot: this.context.stationRoot,
      instantMs: this.instantS * 1000, label, id: this.markerId(),
    });
    await this.refreshMarkers();
    this.selection = null;
    return { marker: this.markerData(this.marker(marker.id, true)), state: await this.state() };
  }

  async markerRemove({ id }) {
    await this.refreshMarkers();
    const marker = this.marker(id, true);
    const removed = this.markerData(marker);
    await removeStationMarker({ runDir: this.context.runDir, stationRoot: this.context.stationRoot, id: marker.id });
    await this.refreshMarkers();
    this.selection = null;
    return { marker: removed, state: await this.state() };
  }

  async reportCursor() {
    const { markers, ...state } = await this.state();
    return this.context.writeStubReport('cursor', { markers, pages: [{ state }] });
  }

  async reportClip({ fromMarkerId, toMarkerId }) {
    await this.refreshMarkers();
    const from = this.marker(fromMarkerId).instantS;
    const to = this.marker(toMarkerId).instantS;
    if (to < from) throw new AgentError('clip-order');
    const times = this.values('Frames', 'Time_s');
    const written = this.values('Frames', 'Written');
    let first = upperBound(times, from, false);
    const end = upperBound(times, to);
    while (first < end && !written[first]) first += 1;
    if (first === end) throw new AgentError('empty-clip');
    function* pages(driver) {
      for (let i = first; i < end; i += 1) {
        if (written[i]) yield {
          frame: driver.frame(i + 1, times[i]), state: driver.stateAt(times[i], { includeMarkers: false }),
        };
      }
    }
    return this.context.writeStubReport('clip', {
      fromS: from, untilS: to, markers: this.markers.map((marker, i) => this.markerData(marker, i)), pages: pages(this),
    });
  }
}

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  convertRun, injectedDettSource, injectedVisaSource, STATION_MARKER_KIND, STATION_MARKERS_FILE, STATION_MARKERS_SCHEMA,
} from '../../src/convert.mjs';
import { syntheticDettTrace, syntheticVisaCalls, writeSyntheticRun } from '../../src/synthetic-run.mjs';
import { Agent } from '../../src/agent.mjs';
import { StubDriver } from '../../src/agent-stub.mjs';
import { SALT_FILE } from '../../src/agent-store.mjs';

export const TEST_SALT = Buffer.alloc(32, 0x42);
export const LABELS = ['invented clip start', 'invented middle marker', 'invented clip end'];

// stationMarkers are written as a sidecar the station already holds, so it can carry a label that adding refuses.
export async function agentFixture(parent, { stationMarkers = [] } = {}) {
  const run = await writeSyntheticRun(parent, {
    frames: false, gpu: false, resources: { atMs: [0, 200, 600], disks: [], counters: [] },
    markers: [100, 200, 700].map((instantMs, i) => ({
      id: ['fixture-start', 'fixture-middle', 'fixture-end'][i], kind: 'user-marker', label: LABELS[i], instantMs,
    })),
  });
  const packets = [[0, false], [100, true], [200, true], [200, true], [250, false], [600, true]]
    .map(([ms, written], i) => ({ frameIndex: i, epochMs: run.startMs + ms, written, file: written ? `invented-${i}.png` : null }));
  await writeFile(join(run.runDir, 'frames.jsonl'), packets.map((packet) => JSON.stringify(packet)).join('\n') + '\n');
  const dett = syntheticDettTrace(run.t0Us, { offsetsUs: [-50000, 0, 100000, 200000, 200000, 700000] });
  for (const [i, event] of dett.events.entries()) {
    Object.assign(event, { vi: `Invented VI ${i % 2}.vi`, event: `Invented Event ${event.eventType}`, details: `invented detail ${i}` });
  }
  Object.assign(dett.events[4], { eventType: 26, vi: dett.events[3].vi });
  const visa = syntheticVisaCalls(run.t0Us, { offsetsUs: [-50000, 100000, 200000, 600000, 700000] });
  const stationRoot = join(parent, 'station');
  if (stationMarkers.length) {
    const stationRunDir = join(stationRoot, basename(run.runDir));
    await mkdir(stationRunDir, { recursive: true });
    const markers = stationMarkers.map(({ id, instantMs, label }) => ({
      id, kind: STATION_MARKER_KIND, instantMs, label, createdAt: '2031-03-14T09:40:00.000Z',
    }));
    await writeFile(join(stationRunDir, STATION_MARKERS_FILE), `${JSON.stringify({ schema: STATION_MARKERS_SCHEMA, markers }, null, 2)}\n`);
  }
  // reconvert converts the run again from the same invented traces, as tools/station-marker.mjs does after an edit.
  const reconvert = () => convertRun({
    runDir: run.runDir, stationRoot, dett: injectedDettSource(dett), visa: injectedVisaSource(visa),
  });
  const converted = await reconvert();
  await writeFile(join(stationRoot, SALT_FILE), TEST_SALT);
  let marker = 0;
  const agent = new Agent({ driverFactory: () => new StubDriver({ markerId: () => `invented-station-${++marker}` }) });
  const args = { runDir: run.runDir, stationRoot };
  return { run, converted, args, agent, reconvert };
}

export async function treeDigest(directory) {
  const files = {};
  async function visit(dir, prefix = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = prefix + entry.name;
      if (entry.isDirectory()) await visit(path, `${name}/`);
      else files[name] = createHash('sha256').update(await readFile(path)).digest('hex');
    }
  }
  await visit(directory);
  return files;
}

export const request = (command, args = {}) => ({ command, arguments: args });

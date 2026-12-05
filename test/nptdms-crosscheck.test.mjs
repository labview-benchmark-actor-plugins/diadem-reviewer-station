// An optional cross-check of run.tdms with npTDMS, a TDMS reader written apart from this repository. It runs when a
// Python with nptdms is found (DRS_NPTDMS_PYTHON, else python3 or python) and is skipped otherwise; CI installs no
// Python packages for it.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { convertRun, injectedDettSource, injectedVisaSource } from '../src/convert.mjs';
import { writeSyntheticRun } from '../src/synthetic-run.mjs';
import { readTdms, tdmsTimeToUnixNs } from './helpers/tdms-read.mjs';
import { workDir } from './helpers/work-dir.mjs';

function findPython() {
  const candidates = [process.env.DRS_NPTDMS_PYTHON, 'python3', 'python'].filter(Boolean);
  for (const python of candidates) {
    const probe = spawnSync(python, ['-c', 'import nptdms'], { encoding: 'utf8' });
    if (probe.status === 0) return python;
  }
  return null;
}

const PYTHON = findPython();

// Prints each group's properties and each channel's dtype, length and values as JSON (timestamps as ISO text in µs).
const DUMP = `
import json, math, sys
import numpy as np
from nptdms import TdmsFile

def plain(v):
    if isinstance(v, np.datetime64):
        return str(np.datetime_as_string(v, unit='us'))
    if isinstance(v, (np.bool_, bool)):
        return bool(v)
    if isinstance(v, (np.integer, int)):
        return int(v)
    if isinstance(v, (np.floating, float)):
        return None if math.isnan(v) else float(v)
    return str(v)

f = TdmsFile.read(sys.argv[1])
out = {'properties': {k: plain(v) for k, v in f.properties.items()}, 'groups': {}}
for g in f.groups():
    out['groups'][g.name] = {
        'properties': {k: plain(v) for k, v in g.properties.items()},
        'channels': {c.name: {'dtype': str(c.dtype), 'values': [plain(v) for v in c[:]]} for c in g.channels()},
    }
    for c in g.channels():
        if 'wf_increment' in c.properties and len(c) > 1:
            rel = c.time_track()
            out['groups'][g.name]['channels'][c.name]['time_track'] = {
                'first': float(rel[0]), 'step': float(rel[1] - rel[0]), 'last': float(rel[-1]),
                'first_absolute': plain(c.time_track(absolute_time=True, accuracy='us')[0]),
            }
print(json.dumps(out))
`;

let work;
before(() => {
  work = workDir('nptdms');
});
after(() => work.remove());

function npTdms(path) {
  const run = spawnSync(PYTHON, ['-c', DUMP, path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

const plain = (v) => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' && Number.isNaN(v) ? null : v);
/** npTDMS's ISO text of microsecond precision as BigInt Unix microseconds. */
function isoToUs(text) {
  const match = /^(.*T\d\d:\d\d:\d\d)\.(\d{6})$/.exec(text);
  assert.ok(match, text);
  return BigInt(Date.parse(`${match[1]}Z`)) * 1000n + BigInt(match[2]);
}

function assertWithinOneUs(text, ns, where) {
  const diff = isoToUs(text) * 1000n - ns;
  assert.ok(diff <= 1000n && diff >= -1000n, `${where}: ${text} is ${diff} ns from the written instant`);
}

/** The earliest Time, in Unix ns, of the groups the Uniform group is built from. */
function earliestInputNs(tdms) {
  const firsts = ['Resources', 'Gpu', 'DettEvents', 'VisaCalls']
    .map((name) => tdms.groups.get(name)?.channels.get('Time')?.values[0])
    .filter((stamp) => stamp !== undefined)
    .map(tdmsTimeToUnixNs);
  return firsts.reduce((a, b) => (b < a ? b : a));
}

test('npTDMS reads run.tdms as the test reader does', { skip: PYTHON === null && 'no Python with nptdms (set DRS_NPTDMS_PYTHON)' }, async () => {
  let checkedWaveforms = 0;
  for (const [label, options] of [['full', {}], ['no-traces', { dett: false, visa: false, gpu: false }]]) {
    const parent = join(work.dir, label);
    const run = await writeSyntheticRun(parent, options);
    const result = await convertRun({ runDir: run.runDir, stationRoot: join(parent, 'station'), dett: injectedDettSource(run.dettTrace), visa: injectedVisaSource(run.visaCalls) });
    const ours = readTdms(readFileSync(result.tdmsPath));
    const theirs = npTdms(result.tdmsPath);

    assert.equal(theirs.properties.drs_schema, ours.properties.drs_schema);
    assertWithinOneUs(theirs.properties.t0_utc, run.t0Us * 1000n, `${label} t0_utc`);
    assert.equal(theirs.properties.absent_inputs, ours.properties.absent_inputs);
    assert.deepEqual(Object.keys(theirs.groups), [...ours.groups.keys()]);
    for (const [name, group] of ours.groups) {
      const other = theirs.groups[name];
      for (const [key, value] of Object.entries(group.properties)) assert.deepEqual(other.properties[key], plain(value), `${label} ${name}.${key}`);
      assert.deepEqual(Object.keys(other.channels), [...group.channels.keys()], `${label} ${name}`);
      for (const [channelName, channel] of group.channels) {
        const values = other.channels[channelName].values;
        const where = `${label} ${name}/${channelName}`;
        assert.equal(values.length, channel.values.length, where);
        if (channel.type === 'timestamp') {
          channel.values.forEach((stamp, i) => assertWithinOneUs(values[i], tdmsTimeToUnixNs(stamp), `${where}[${i}]`));
        } else {
          assert.deepEqual(values, channel.values.map(plain), where);
        }
        const p = channel.properties;
        if ('wf_increment' in p) {
          // npTDMS places point k at wf_start_time + wf_start_offset + k * wf_increment, as NI's waveform properties
          // define them; wf_start_offset is 0, so its absolute start is wf_start_time, the first point's instant.
          const track = other.channels[channelName].time_track;
          assert.ok(track, `${where} has a time track`);
          assert.equal(p.wf_start_offset, 0, where);
          assert.ok(Math.abs(track.first) < 1e-12, `${where} first ${track.first}`);
          assert.ok(Math.abs(track.step - p.wf_increment) < 1e-9, `${where} step ${track.step}`);
          assert.ok(Math.abs(track.last - (channel.values.length - 1) * p.wf_increment) < 1e-6, `${where} last ${track.last}`);
          // The first point is T0 + drs_t0_offset_s, a multiple of 0.1 s at or before the earliest sample, event or
          // call, and less than 0.1 s before it: npTDMS's absolute time must be that instant, with no shift.
          const firstUs = run.t0Us + BigInt(Math.round(p.drs_t0_offset_s * 1e6));
          assert.ok(Math.round(p.drs_t0_offset_s * 1e6) % 100_000 === 0, `${where} drs_t0_offset_s ${p.drs_t0_offset_s}`);
          const earliestNs = earliestInputNs(ours);
          assert.ok(firstUs * 1000n <= earliestNs && earliestNs < firstUs * 1000n + 100_000_000n, `${where} first point against the earliest input`);
          assertWithinOneUs(track.first_absolute, firstUs * 1000n, `${where} npTDMS absolute start`);
          assert.equal(tdmsTimeToUnixNs(p.wf_start_time), firstUs * 1000n, `${where} wf_start_time`);
          checkedWaveforms += 1;
        }
      }
    }
  }
  assert.ok(checkedWaveforms > 0, 'the Uniform waveforms were checked');
});

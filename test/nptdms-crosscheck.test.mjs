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
          // npTDMS builds the waveform's time track from wf_start_offset, wf_increment and wf_start_time.
          const track = other.channels[channelName].time_track;
          assert.ok(track, `${where} has a time track`);
          assert.ok(Math.abs(track.first - p.wf_start_offset) < 1e-9, `${where} first ${track.first}`);
          assert.ok(Math.abs(track.step - p.wf_increment) < 1e-9, `${where} step ${track.step}`);
          assert.ok(Math.abs(track.last - (p.wf_start_offset + (channel.values.length - 1) * p.wf_increment)) < 1e-6, `${where} last ${track.last}`);
          // npTDMS's absolute time track is wf_start_time plus the relative track. ADR-0010 and ADR-0012 make
          // wf_start_time the first point's own instant (the viewer's absolute start) and wf_start_offset its Time_s
          // (DIAdem's relative start), so npTDMS's absolute start is that instant plus wf_start_offset.
          const offsetNs = BigInt(Math.round(p.wf_start_offset * 1e9));
          assertWithinOneUs(track.first_absolute, tdmsTimeToUnixNs(p.wf_start_time) + offsetNs, `${where} absolute start`);
          assert.equal(tdmsTimeToUnixNs(p.wf_start_time), run.t0Us * 1000n + offsetNs, `${where} wf_start_time is T0 plus wf_start_offset`);
          checkedWaveforms += 1;
        }
      }
    }
  }
  assert.ok(checkedWaveforms > 0, 'the Uniform waveforms were checked');
});

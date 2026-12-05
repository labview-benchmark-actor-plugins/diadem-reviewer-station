// T-014 (DRS-REQ-014): the converter writes no file inside an LBA run folder, and refuses a station root inside a
// captures\run-* folder before it reads any input.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { checkStationRoot, convertRun, ConvertRefusal, injectedDettSource, injectedVisaSource } from '../src/convert.mjs';
import { writeSyntheticRun } from '../src/synthetic-run.mjs';
import { workDir } from './helpers/work-dir.mjs';

let work;
before(() => {
  work = workDir('run-folder');
});
after(() => work.remove());

/** Every file under `dir`: relative path, size and SHA-256. */
function listing(dir) {
  const out = new Map();
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        out.set(`${relative(dir, path)}${sep}`, 'dir');
        walk(path);
      } else {
        const bytes = readFileSync(path);
        out.set(relative(dir, path), `${bytes.length} ${createHash('sha256').update(bytes).digest('hex')}`);
      }
    }
  };
  walk(dir);
  return out;
}

function makeReadOnly(path) {
  if (statSync(path).isDirectory()) {
    for (const name of readdirSync(path)) makeReadOnly(join(path, name));
    chmodSync(path, 0o555);
  } else {
    chmodSync(path, 0o444);
  }
}

test('T-014.1 and T-014.2: a read-only run folder converts, only <stationRoot>\\run-<uuid>\\ changes, and the run listing stays', async () => {
  const parent = join(work.dir, 'readonly');
  const run = await writeSyntheticRun(parent, { nitraceFiles: { 'invented-trace.txt': 'TimeStamp\tVI\n' } });
  const station = join(parent, 'station');
  const stationRun = join(station, run.runName);
  mkdirSync(stationRun, { recursive: true });
  // The marker merge of markers.station.json comes with #13; here it only has to leave the run folder alone.
  writeFileSync(join(stationRun, 'markers.station.json'), `${JSON.stringify({ schema: 'diadem-reviewer-station/markers@1', markers: [] })}\n`);
  makeReadOnly(run.runDir);
  assert.throws(() => writeFileSync(join(run.runDir, 'capture.json'), '{}'), 'the run folder is read-only');

  const runBefore = listing(run.runDir);
  const allBefore = listing(parent);
  const result = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), visa: injectedVisaSource(run.visaCalls) });
  assert.equal(result.tdmsPath, join(stationRun, 'run.tdms'));

  assert.deepEqual(listing(run.runDir), runBefore, 'every run-folder file keeps its name, size and SHA-256');
  const allAfter = listing(parent);
  const changed = [...new Set([...allBefore.keys(), ...allAfter.keys()])].filter((path) => allBefore.get(path) !== allAfter.get(path));
  assert.deepEqual(changed, [relative(parent, result.tdmsPath)], 'the conversion wrote run.tdms and nothing else');
  assert.ok(existsSync(join(stationRun, 'markers.station.json')));
  assert.deepEqual(readdirSync(stationRun).sort(), ['markers.station.json', 'run.tdms'], 'no staging file is left');
});

test('T-014.3: a station root inside a captures\\run-* folder is refused before any input is read', async () => {
  const parent = join(work.dir, 'refused');
  const runDir = join(parent, 'captures', 'run-00000000-0000-4000-8000-00000000000a');
  const roots = [
    join(runDir, 'station'),
    join(parent, 'captures', 'run-other', 'deeper', 'station'),
    join(parent, 'Captures', 'RUN-mixed-case'),
    `${parent}/captures/run-forward-slashes/out`,
    runDir,
  ];
  let read = 0;
  const spy = async () => {
    read += 1;
    return null;
  };
  for (const root of roots) {
    await assert.rejects(convertRun({ runDir, stationRoot: root, dett: spy, visa: spy }), (error) => {
      assert.ok(error instanceof ConvertRefusal, String(error));
      assert.equal(error.code, 'root-in-run');
      return true;
    }, root);
    assert.equal(existsSync(root), false, `${root} is not made`);
  }
  assert.equal(read, 0, 'no input source was called');
  assert.equal(existsSync(runDir), false, 'the run folder, which does not exist, was never looked at');

  const target = join(parent, 'captures', 'run-linked');
  mkdirSync(target, { recursive: true });
  const link = join(parent, 'linked');
  symlinkSync(target, link, 'junction');
  await assert.rejects(checkStationRoot(join(link, 'station')), (error) => error.code === 'root-in-run', 'a link into captures\\run-* is followed');

  await assert.rejects(checkStationRoot(join(parent, 'other-run-folder'), join(parent, 'other-run-folder')), ConvertRefusal);
  assert.equal(await checkStationRoot(join(parent, 'captures-archive', 'run-x-station')), join(parent, 'captures-archive', 'run-x-station'));
  assert.equal(await checkStationRoot(join(parent, 'captures')), join(parent, 'captures'), 'the captures folder itself is not a run folder');
});

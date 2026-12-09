// T-014 (DRS-REQ-014): the converter writes no file inside an LBA run folder, and refuses a station root inside a
// captures\run-* folder before it reads any input.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import fsPromises, { open as openAsync, rename as renameAsync, rm as rmAsync } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  addStationMarker, checkStationRoot, convertRun, ConvertRefusal, enclosingLbaRun, injectedDettSource, isNitracesName, isWithin, lbaZone, lbaZoneOfFiles, realpathOfExisting,
} from '../src/convert.mjs';
import { writeSyntheticRun } from '../src/synthetic-run.mjs';
import { eachCase, PENDING_PRELOAD, withDeletePending } from './helpers/delete-pending.mjs';
import { workDir } from './helpers/work-dir.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'drs-convert.mjs');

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
  const run = await writeSyntheticRun(parent, { dettText: { offsetMinutes: 120 }, iotrace: { format: 'xml', offsetMinutes: 120 } });
  const station = join(parent, 'station');
  const stationRun = join(station, run.runName);
  mkdirSync(stationRun, { recursive: true });
  // The conversion merges the station's markers (ADR-0008); it only reads the sidecar and leaves the run folder alone.
  await addStationMarker({ runDir: run.runDir, stationRoot: station, instantMs: 250, label: 'invented station marker', createdAt: '2031-03-14T09:40:00.000Z' });
  makeReadOnly(run.runDir);
  assert.throws(() => writeFileSync(join(run.runDir, 'capture.json'), '{}'), 'the run folder is read-only');

  const runBefore = listing(run.runDir);
  const allBefore = listing(parent);
  // The DETT text export and the I/O Trace XML export are read from the run folder too.
  const result = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace) });
  assert.equal(result.tdmsPath, join(stationRun, 'run.tdms'));
  assert.ok(result.file.groups.find((g) => g.name === 'Markers').channels.find((c) => c.name === 'Kind').values.includes('station-marker'), 'the sidecar was merged');
  assert.equal(result.file.properties.absent_inputs, '');

  assert.deepEqual(listing(run.runDir), runBefore, 'every run-folder file keeps its name, size and SHA-256');
  const allAfter = listing(parent);
  const changed = [...new Set([...allBefore.keys(), ...allAfter.keys()])].filter((path) => allBefore.get(path) !== allAfter.get(path));
  assert.deepEqual(changed, [relative(parent, result.tdmsPath)], 'the conversion wrote run.tdms and nothing else');
  assert.ok(existsSync(join(stationRun, 'markers.station.json')));
  assert.deepEqual(readdirSync(stationRun).sort(), ['markers.station.json', 'run.tdms'], 'no staging file is left');
});

function tryLink(target, path) {
  try {
    symlinkSync(target, path, 'junction');
    return true;
  } catch {
    return false;
  }
}

/** An `open` for convertRun's `fs` that calls `after(path)` once the staged file is written and closed. */
function openThen(after) {
  return async (path, flags) => {
    const handle = await openAsync(path, flags);
    return {
      stat: (options) => handle.stat(options),
      writeFile: (data) => handle.writeFile(data),
      close: async () => {
        await handle.close();
        after(path);
      },
    };
  };
}

test('T-014.1: a station root swapped for a link into the run while the inputs are read is refused before anything is created', async (t) => {
  const parent = join(work.dir, 'swapped-root');
  const run = await writeSyntheticRun(parent);
  const before = listing(run.runDir);
  const station = join(parent, 'station');
  let linked = false;
  const swappingDett = async (context) => {
    linked = tryLink(run.runDir, station);
    return injectedDettSource(run.dettTrace)(context);
  };
  const outcome = await convertRun({ runDir: run.runDir, stationRoot: station, dett: swappingDett }).catch((error) => error);
  if (!linked) {
    t.skip('links cannot be made here');
    return;
  }
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', String(outcome));
  assert.deepEqual(listing(run.runDir), before, 'no folder, run.tdms or staging file was created in the run folder');
  assert.equal(existsSync(join(run.runDir, run.runName)), false, 'no station run folder was created inside the run');
});

test('T-014.1: a station root swapped for a link into the run after run.tdms is staged is refused before the rename', async (t) => {
  const parent = join(work.dir, 'swapped-after-write');
  const run = await writeSyntheticRun(parent);
  const before = listing(run.runDir);
  const station = join(parent, 'station');
  let linked = false;
  let renamed = false;
  const fs = {
    open: openThen(() => {
      renameSync(station, join(parent, 'station-moved'));
      linked = tryLink(dirname(run.runDir), station);
    }),
    rename: async (...args) => {
      renamed = true;
      return renameAsync(...args);
    },
  };
  const outcome = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs }).catch((error) => error);
  if (!linked) {
    t.skip('links cannot be made here');
    return;
  }
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', String(outcome));
  assert.equal(renamed, false, 'no rename was tried');
  assert.deepEqual(listing(run.runDir), before, 'no run.tdms or staging file in the run folder');
});

test('T-014.1: after a root swapped into a run is refused, nothing is removed through it; the staged file is reported', async (t) => {
  const parent = join(work.dir, 'swapped-decoy');
  const run = await writeSyntheticRun(parent);
  const station = join(parent, 'station');
  const moved = join(parent, 'station-moved');
  const stagingName = '.run.tdms.0123456789abcdef.staging';
  // A run file with the staging file's name: through the swapped root, the staging path names it.
  writeFileSync(join(run.runDir, stagingName), 'decoy, part of the run');
  const before = listing(run.runDir);
  let linked = false;
  const decoys = [join(run.runDir, stagingName)];
  const fs = {
    open: openThen((path) => {
      // Whatever name was used, a run file has it too.
      const decoy = join(run.runDir, basename(path));
      if (!existsSync(decoy)) {
        writeFileSync(decoy, 'decoy, part of the run');
        decoys.push(decoy);
      }
      renameSync(station, moved);
      linked = tryLink(dirname(run.runDir), station);
    }),
    rename: renameAsync,
  };
  const outcome = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs, stagingName }).catch((error) => error);
  if (!linked) {
    t.skip('links cannot be made here');
    return;
  }
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', String(outcome));
  for (const decoy of decoys) assert.equal(existsSync(decoy) && readFileSync(decoy, 'utf8'), 'decoy, part of the run', `${basename(decoy)} survives`);
  assert.deepEqual(decoys.length, 1, 'the injected staging name was used');
  assert.deepEqual(listing(run.runDir), before, 'the run folder is unchanged');
  assert.equal(outcome.abandonedStaging, join(station, run.runName, stagingName));
  assert.ok(outcome.message.includes(outcome.abandonedStaging), outcome.message);
  assert.ok(existsSync(join(moved, run.runName, stagingName)), 'the staged file is left in the moved station folder');
});

test('T-014.1: a station root swapped for a link into the run before run.tdms is staged leaves no staging file in the run', async (t) => {
  const parent = join(work.dir, 'swapped-before-write');
  const run = await writeSyntheticRun(parent);
  const before = listing(run.runDir);
  const station = join(parent, 'station');
  let linked = false;
  const fs = {
    open: async (path, flags) => {
      renameSync(station, join(parent, 'station-moved'));
      linked = tryLink(dirname(run.runDir), station);
      return openAsync(path, flags);
    },
    rename: renameAsync,
  };
  const outcome = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs }).catch((error) => error);
  if (!linked) {
    t.skip('links cannot be made here');
    return;
  }
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', String(outcome));
  assert.equal(outcome.abandonedStaging, join(station, run.runName, basename(outcome.abandonedStaging ?? '')), 'the root still fails its check after the removal, so the path is reported');
  assert.deepEqual(listing(run.runDir), before, 'no run.tdms or staging file is left in the run folder');
});

test('a staged file whose identity is unknown is never removed by its path; it is reported', async () => {
  const parent = join(work.dir, 'staging-identity');
  const run = await writeSyntheticRun(parent);
  const station = join(parent, 'station');
  const exdev = async () => {
    throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
  };
  const withStat = (stat) => async (path, flags) => {
    const handle = await openAsync(path, flags);
    return { stat: (options) => stat(handle, options), writeFile: (data) => handle.writeFile(data), close: () => handle.close() };
  };
  const cases = {
    'a handle without stat': withStat(async () => {
      throw Object.assign(new Error('ENOSYS'), { code: 'ENOSYS' });
    }),
    'a file system without inode numbers': withStat(async (handle, options) => Object.assign(await handle.stat(options), { ino: 0n })),
  };
  for (const [label, open] of Object.entries(cases)) {
    const stagingName = `.run.tdms.${label.length.toString(16).padStart(16, '0')}.staging`;
    const outcome = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs: { open, rename: exdev }, stagingName }).catch((error) => error);
    const staged = join(station, run.runName, stagingName);
    assert.ok(outcome instanceof Error, label);
    assert.equal(outcome.abandonedStaging, staged, label);
    assert.ok(outcome.message.includes(staged), label);
    assert.ok(existsSync(staged), `${label}: the staged file is left`);
  }
});

test('T-014.1: a station root swapped while the staged file is removed is reported, and no run file is touched', async (t) => {
  const exdev = async () => {
    throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
  };
  const cases = { 'before the removal': 'before', 'after the removal': 'after', 'and back around the removal': 'around' };
  for (const [label, when] of Object.entries(cases)) {
    const parent = join(work.dir, `swapped-during-removal-${when}`);
    const run = await writeSyntheticRun(parent);
    writeFileSync(join(run.runDir, 'decoy.txt'), 'decoy, part of the run');
    const before = listing(run.runDir);
    const station = join(parent, 'station');
    const moved = join(parent, 'station-moved');
    const stagingName = '.run.tdms.00000000000000ff.staging';
    let linked = false;
    let restored = false;
    const swap = () => {
      renameSync(station, moved);
      linked = tryLink(dirname(run.runDir), station);
    };
    const remove = async (path) => {
      if (when !== 'after') swap();
      try {
        await rmAsync(path);
      } finally {
        if (when === 'after') swap();
        if (when === 'around' && linked) {
          // rmSync removes the link itself on both systems; rmdirSync refuses a symlink on Linux (ENOTDIR).
          rmSync(station);
          renameSync(moved, station);
          restored = true;
        }
      }
    };
    const fs = { open: openAsync, rename: exdev, rm: remove };
    const outcome = await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs, stagingName }).catch((error) => error);
    if (!linked) {
      t.skip('links cannot be made here');
      return;
    }
    assert.equal(outcome.code, 'EXDEV', label);
    assert.equal(outcome.abandonedStaging, join(station, run.runName, stagingName), label);
    assert.deepEqual(listing(run.runDir), before, `${label}: the run folder is unchanged`);
    assert.equal(readFileSync(join(run.runDir, 'decoy.txt'), 'utf8'), 'decoy, part of the run', label);
    assert.equal(restored, when === 'around', `${label}: the root was swapped back as the test meant`);
    const left = when === 'around' ? join(station, run.runName, stagingName) : join(moved, run.runName, stagingName);
    assert.equal(existsSync(left), when !== 'after', `${label}: the staged file is where it was left`);
  }
});

test('the staging file has an unguessable name, and an injected one must be a plain file name', async () => {
  const parent = join(work.dir, 'staging-name');
  const run = await writeSyntheticRun(parent);
  const station = join(parent, 'station');
  const names = [];
  const fs = { open: async (path, flags) => { names.push(basename(path)); return openAsync(path, flags); }, rename: renameAsync };
  await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs });
  await convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), fs });
  assert.match(names[0], /^\.run\.tdms\.[0-9a-f]{16}\.staging$/);
  assert.notEqual(names[0], names[1]);
  for (const stagingName of ['run.tdms', join('..', 'x.staging'), '..', '']) {
    await assert.rejects(convertRun({ runDir: run.runDir, stationRoot: join(parent, 'station-2'), dett: injectedDettSource(run.dettTrace), stagingName }), RangeError, stagingName);
  }
  assert.equal(existsSync(join(parent, 'station-2')), false, 'refused before anything is created');
});

test('T-014.1: a destination <root>/<run folder name> that is a link into a run is refused, and the run folder stays', async (t) => {
  const parent = join(work.dir, 'linked-destination');
  const run = await writeSyntheticRun(parent);
  const other = await writeSyntheticRun(parent);
  const before = listing(run.runDir);
  const otherBefore = listing(other.runDir);
  for (const [n, [label, target]] of [['the run folder itself', run.runDir], ['another captures\\run-* folder', other.runDir]].entries()) {
    const station = join(parent, `station-${n}`);
    mkdirSync(station, { recursive: true });
    if (!tryLink(target, join(station, run.runName))) {
      t.skip('links cannot be made here');
      return;
    }
    await assert.rejects(
      convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace) }),
      (error) => error instanceof ConvertRefusal && error.code === 'root-in-run',
      label,
    );
  }
  assert.deepEqual(listing(run.runDir), before, 'no run.tdms or staging file in the run folder');
  assert.deepEqual(listing(other.runDir), otherBefore);
});

test('T-014.1: a station root that is the run folder\'s parent (captures) is refused, through the API and the CLI, and the run folder stays', async () => {
  const parent = join(work.dir, 'parent-root');
  const run = await writeSyntheticRun(parent);
  const captures = dirname(run.runDir);
  const before = listing(run.runDir);
  let read = 0;
  const spy = async () => {
    read += 1;
    return null;
  };
  await assert.rejects(convertRun({ runDir: run.runDir, stationRoot: captures, dett: spy, visa: spy }), (error) => {
    assert.ok(error instanceof ConvertRefusal, String(error));
    assert.equal(error.code, 'root-in-run');
    return true;
  });
  assert.equal(read, 0, 'refused before any input is read');
  const cli = spawnSync(process.execPath, [CLI, run.runDir, '--station-root', captures], { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stderr, /root-in-run|captures\\run-\* folder|inside the run folder/);
  assert.deepEqual(listing(run.runDir), before, 'no run.tdms or staging file in the run folder');
});

test('T-014.1: a run folder outside captures: a root inside it named ..out is refused, a sibling ..out is not', async () => {
  const parent = join(work.dir, 'dotdot');
  const generated = await writeSyntheticRun(parent);
  const runDir = join(parent, 'runs', generated.runName);
  mkdirSync(dirname(runDir), { recursive: true });
  renameSync(generated.runDir, runDir);
  const before = listing(runDir);
  await assert.rejects(
    convertRun({ runDir, stationRoot: `${runDir}${sep}..out`, dett: injectedDettSource(null) }),
    (error) => error instanceof ConvertRefusal && error.code === 'root-in-run',
  );
  assert.deepEqual(listing(runDir), before);
  const sibling = `${dirname(runDir)}${sep}..out`;
  const result = await convertRun({ runDir, stationRoot: sibling, dett: injectedDettSource(null) });
  assert.equal(result.tdmsPath, join(sibling, generated.runName, 'run.tdms'));
  assert.deepEqual(listing(runDir), before);
});

async function runsOutsideCaptures(label, count) {
  const parent = join(work.dir, label);
  const runs = [];
  for (let i = 0; i < count; i += 1) {
    const generated = await writeSyntheticRun(parent);
    const runDir = join(parent, 'runs', generated.runName);
    mkdirSync(dirname(runDir), { recursive: true });
    await renameRetrying(generated.runDir, runDir);
    runs.push({ ...generated, runDir });
  }
  return { parent, runs };
}

/** renameSync, retried for a short while on EPERM, EACCES or EBUSY: Windows may still hold the just-written folder open (#116). */
async function renameRetrying(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return renameSync(from, to);
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await new Promise((done) => setTimeout(done, 10 + attempt * 10));
    }
  }
}

test('T-014.4: a station root that is, or is inside, another LBA run folder (outside captures) is refused, and that run stays', async () => {
  const { runs: [first, second] } = await runsOutsideCaptures('other-run', 2);
  mkdirSync(join(second.runDir, 'NITraces', 'sub'), { recursive: true });
  const secondBefore = listing(second.runDir);
  for (const stationRoot of [second.runDir, join(second.runDir, 'station'), join(second.runDir, 'NITraces', 'sub'), join(second.runDir, 'a', 'b')]) {
    await assert.rejects(
      convertRun({ runDir: first.runDir, stationRoot, dett: injectedDettSource(first.dettTrace) }),
      (error) => error instanceof ConvertRefusal && error.code === 'root-in-run' && error.message.includes(second.runDir),
      stationRoot,
    );
  }
  assert.deepEqual(listing(second.runDir), secondBefore, 'no run.tdms or staging file in the other run');
  assert.equal(existsSync(join(second.runDir, first.runName)), false);
  assert.equal(existsSync(join(second.runDir, 'station')), false);
  assert.equal(existsSync(join(second.runDir, 'a')), false);
  const cli = spawnSync(process.execPath, [CLI, first.runDir, '--station-root', second.runDir], { encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stderr);
  assert.deepEqual(listing(second.runDir), secondBefore);
});

test('T-014.4: a station root that already holds earlier run-<uuid>/run.tdms outputs is not a run and is accepted', async () => {
  const { parent, runs: [first, second] } = await runsOutsideCaptures('earlier-outputs', 2);
  const station = join(parent, 'station');
  const earlier = await convertRun({ runDir: first.runDir, stationRoot: station, dett: injectedDettSource(first.dettTrace) });
  const again = await convertRun({ runDir: first.runDir, stationRoot: station, dett: injectedDettSource(first.dettTrace) });
  assert.equal(again.tdmsPath, earlier.tdmsPath);
  const next = await convertRun({ runDir: second.runDir, stationRoot: station, dett: injectedDettSource(second.dettTrace) });
  assert.deepEqual(readdirSync(station).sort(), [first.runName, second.runName].sort());
  assert.deepEqual(readdirSync(next.stationRunDir), ['run.tdms']);
});

/** A synthetic tree under the system temporary folder, by its real path, removed after the test. */
function tempTree(t, label) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `drs-${label}-`)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A junction (a directory link elsewhere) at `path` to `target`; on Windows a link that cannot be made fails the test. */
function mustLink(target, path) {
  mkdirSync(dirname(path), { recursive: true });
  const made = tryLink(target, path);
  if (process.platform === 'win32') assert.ok(made, `the junction ${path} could not be made`);
  return made;
}

async function refusedRoot(stationRoot, run, includes, label) {
  await assert.rejects(checkStationRoot(stationRoot, run), (error) => {
    assert.ok(error instanceof ConvertRefusal, String(error));
    assert.equal(error.code, 'root-in-run');
    assert.ok(error.message.includes(includes), `${label}: ${error.message}`);
    return true;
  }, label);
}

test('T-014.5: a profile holding the NITraces inbox is no run; the inbox, a run-<uuid> with NITraces, and NITraces beside a capture marker are (#108)', async (t) => {
  const base = tempTree(t, 'inbox');
  const profile = join(base, 'Users', 'operator');
  const inbox = join(profile, 'NITraces');
  mkdirSync(inbox, { recursive: true });
  // Built at run time so that this file holds no run folder name with a UUID (DRS-REQ-016).
  const runName = ['run', '00000000-0000-4000-8000-00000000000b'].join('-');
  const run = join(base, 'elsewhere', runName);
  mkdirSync(run, { recursive: true });
  const refused = (stationRoot, includes, label) => refusedRoot(stationRoot, run, includes, label);

  const station = join(profile, 'Documents', 'drs-station');
  assert.equal(await checkStationRoot(station, run), station, 'a station root under a profile holding the inbox is accepted');
  assert.equal(await checkStationRoot(profile, run), profile, 'the profile itself is no run');

  await refused(inbox, `the NITraces folder ${inbox} (a run's traces or the trace inbox)`, 'the inbox');
  await refused(join(inbox, 'station'), `the NITraces folder ${inbox}`, 'inside the inbox');
  await refused(join(profile, 'nitraces', 'station'), `the NITraces folder ${join(profile, 'nitraces')}`, 'a NITraces folder in another case');

  const link = join(profile, 'Documents', 'inbox-link');
  if (mustLink(inbox, link)) {
    await refused(join(link, 'station'), `the NITraces folder ${inbox}`, 'reached through a junction into the inbox');
    await refused(link, `the NITraces folder ${inbox}`, 'the junction into the inbox itself');
  }

  const tracesOnly = join(base, 'captures-elsewhere', runName);
  mkdirSync(join(tracesOnly, 'NITraces'), { recursive: true });
  await refused(join(tracesOnly, 'station'), `the LBA run folder ${tracesOnly} (it holds NITraces)`, 'a run-<uuid> holding only NITraces');
  await refused(tracesOnly, `the LBA run folder ${tracesOnly} (it holds NITraces)`, 'the run-<uuid> itself');

  const withCapture = join(base, 'any-name');
  mkdirSync(join(withCapture, 'NITraces'), { recursive: true });
  writeFileSync(join(withCapture, 'capture.json'), '{}');
  await refused(join(withCapture, 'station'), `the LBA run folder ${withCapture} (it holds capture.json)`, 'NITraces beside capture.json');
});

test('T-014.5: a junction in the middle of the path into a run or a NITraces folder and back out is refused, through an ordinary folder accepted (#108)', async (t) => {
  const base = tempTree(t, 'mid-path');
  const runName = ['run', '00000000-0000-4000-8000-00000000000d'].join('-');
  const run = join(base, 'elsewhere', runName);
  mkdirSync(run, { recursive: true });
  // Neither the given path nor the final real path names the run or NITraces; only a canonical prefix does (LBA ADR-0102).
  const out = join(base, 'Else', 'out');
  mkdirSync(out, { recursive: true });
  const via = (target, alias, exit) => mustLink(target, join(base, 'X', alias)) && mustLink(out, join(target, exit));

  await t.test('into a run-<uuid> holding only NITraces and back out', async () => {
    const tracesOnly = join(base, 'caps', runName);
    mkdirSync(join(tracesOnly, 'NITraces'), { recursive: true });
    if (via(tracesOnly, 'runalias', 'exit')) {
      await refusedRoot(join(base, 'X', 'runalias', 'exit', 'station'), run, `the LBA run folder ${tracesOnly} (it holds NITraces)`, 'into a run and back out');
    }
  });
  const historical = join(base, 'historical', 'NITraces');
  await t.test('into a NITraces folder and back out', async () => {
    if (via(historical, 'inboxalias', 'outbound')) {
      await refusedRoot(join(base, 'X', 'inboxalias', 'outbound', 'station'), run, `the NITraces folder ${historical}`, 'into a NITraces folder and back out');
    }
  });
  await t.test('below a NITraces folder and back out', async () => {
    const below = join(historical, 'day', 'sub');
    if (via(below, 'belowalias', 'outbound')) {
      await refusedRoot(join(base, 'X', 'belowalias', 'outbound', 'station'), run, `the NITraces folder ${historical}`, 'below a NITraces folder and back out');
    }
  });
  await t.test('through an ordinary folder and back out (control)', async () => {
    const plain = join(base, 'plain');
    if (via(plain, 'alias', 'exit')) {
      const station = join(base, 'X', 'alias', 'exit', 'station');
      assert.equal(await checkStationRoot(station, run), station, 'through an ordinary folder and back out is accepted');
    }
  });
});

test('T-014.3: a destination <root>/<run folder name> linked through a captures\\run-* folder without capture markers and back out is refused, also as a report target (#109)', async (t) => {
  const base = tempTree(t, 'dest-hop');
  const runName = ['run', '00000000-0000-4000-8000-00000000000e'].join('-');
  const run = join(base, 'elsewhere', runName);
  mkdirSync(run, { recursive: true });
  const outside = join(base, 'outside');
  mkdirSync(outside, { recursive: true });
  // Neither the given destination nor its final real path names captures\run-*; only the intermediate link does.
  const through = (parent, label) => {
    const outbound = join(parent, 'outbound');
    mkdirSync(parent, { recursive: true });
    const station = join(base, label);
    mkdirSync(station, { recursive: true });
    return mustLink(outside, outbound) && mustLink(outbound, join(station, runName)) ? station : null;
  };
  const incomplete = join(base, 'captures', 'run-incomplete');
  const station = through(incomplete, 'station');
  if (station === null) return;
  await refusedRoot(station, run, incomplete, 'a destination through an unmarked captures\\run-* folder');
  assert.deepEqual(readdirSync(outside), [], 'nothing is written through the link');
  const zone = await lbaZone(join(station, runName, 'reports'));
  assert.equal(zone?.dir, incomplete, 'lbaZone, the report target rule, finds the captures\\run-* folder');
  const hex = (path) => Array.from({ length: path.length }, (_, i) => path.charCodeAt(i).toString(16).padStart(4, '0')).join('');
  const tool = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'check-report-target.mjs');
  assert.equal(spawnSync(process.execPath, [tool, hex(join(station, runName, 'reports'))]).status, 3, 'check-report-target refuses it');

  const control = through(join(base, 'staging', 'run-incomplete'), 'station-control');
  assert.equal(await checkStationRoot(control, run), control, 'the same links through a folder outside captures are accepted');
  assert.equal(await lbaZone(join(control, runName, 'reports')), null);
  assert.equal(spawnSync(process.execPath, [tool, hex(join(control, runName, 'reports'))]).status, 0, 'check-report-target accepts it');
});

test('T-014.5: a NITraces inbox that is a junction excludes its target, also through another junction or before the target exists (#108)', async (t) => {
  const base = tempTree(t, 'redirected-inbox');
  const runName = ['run', '00000000-0000-4000-8000-00000000000c'].join('-');
  const run = join(base, 'elsewhere', runName);
  mkdirSync(run, { recursive: true });
  const profile = join(base, 'Users', 'operator');
  const store = join(profile, 'trace-store');
  mkdirSync(store, { recursive: true });
  const inbox = join(profile, 'NITraces');
  if (!mustLink(store, inbox)) return;
  const why = `the folder ${store} (the target of the trace inbox link ${inbox})`;

  assert.equal(await checkStationRoot(join(profile, 'Documents', 'drs-station'), run), join(profile, 'Documents', 'drs-station'));
  await refusedRoot(join(store, 'station'), run, why, 'inside the inbox target');
  await refusedRoot(store, run, why, 'the inbox target itself');
  const alias = join(profile, 'Documents', 'store-alias');
  mustLink(store, alias);
  await refusedRoot(join(alias, 'station'), run, why, 'the inbox target through another junction');
  // The inbox link is on the given ancestry only; the real path Q\store\station never walks the profile.
  const q = join(base, 'Q', 'store');
  mkdirSync(q, { recursive: true });
  const p = join(base, 'P');
  if (mustLink(q, join(p, 'NITraces')) && mustLink(q, join(p, 'Documents', 'alias'))) {
    await refusedRoot(join(p, 'Documents', 'alias', 'station'), run, `the target of the trace inbox link ${join(p, 'NITraces')}`, 'an inbox target reached from beside the inbox');
    assert.equal(await checkStationRoot(join(p, 'Documents', 'drs-station'), run), join(p, 'Documents', 'drs-station'), 'beside a junction inbox is accepted');
  }

  const later = join(base, 'Users', 'later');
  mkdirSync(later, { recursive: true });
  if (mustLink(join(later, 'trace-store'), join(later, 'NITraces'))) {
    await refusedRoot(join(later, 'trace-store', 'station'), run, `the trace inbox link ${join(later, 'NITraces')}`, 'a dangling inbox junction');
  }
});

test('T-014.5: one NITraces name rule, ignoring ASCII letter case, serves the path check and the listing discovery (#109)', () => {
  for (const name of ['NITraces', 'nitraces', 'NITRACES', 'NiTrAcEs']) assert.equal(isNitracesName(name), true, name);
  // Not NITraces to NTFS either: look-alike letters (dotless i, long s, dotted capital I) and other names.
  for (const name of ['NITraces2', 'NI Traces', 'NITrace', 'xNITraces', '', 'n\u0131traces', 'NITRACE\u017f', 'N\u0130Traces']) {
    assert.equal(isNitracesName(name), false, JSON.stringify(name));
  }
});

test('T-014.5: a NITraces inbox link or run traces folder in another letter case is found, also on a case-sensitive filesystem (#109)', async (t) => {
  const base = tempTree(t, 'inbox-case');
  const runName = ['run', '00000000-0000-4000-8000-00000000000e'].join('-');
  const run = join(base, 'elsewhere', runName);
  mkdirSync(run, { recursive: true });
  const profile = join(base, 'P');
  const store = join(profile, 'trace-store');
  mkdirSync(store, { recursive: true });
  if (mustLink(store, join(profile, 'nitraces')) && mustLink(store, join(profile, 'Documents', 'alias'))) {
    const why = `the target of the trace inbox link ${join(profile, 'nitraces')}`;
    assert.ok((await lbaZone(join(profile, 'Documents', 'alias', 'station')))?.reason.includes(why), 'lbaZone finds the case-varied inbox link');
    await refusedRoot(join(profile, 'Documents', 'alias', 'station'), run, why, 'an inbox target reached through a case-varied inbox link');
    assert.equal(await checkStationRoot(join(profile, 'Documents', 'drs-station'), run), join(profile, 'Documents', 'drs-station'), 'beside it is accepted');
  }
  const other = join(base, 'captures-elsewhere', ['run', '00000000-0000-4000-8000-00000000000f'].join('-'));
  mkdirSync(join(other, 'nitraces'), { recursive: true });
  await refusedRoot(join(other, 'station'), run, `the LBA run folder ${other} (it holds nitraces)`, 'a run-<uuid> folder holding case-varied NITraces');
});

/**
 * Runs `body` while each fs/promises call named in `spies` (readdir, lstat, as the converter imports them) first calls
 * its spy with the path, which may throw.
 */
async function withFsSpies(spies, body) {
  const originals = Object.fromEntries(Object.keys(spies).map((name) => [name, fsPromises[name]]));
  for (const [name, spy] of Object.entries(spies)) {
    fsPromises[name] = async (path, ...rest) => {
      spy(String(path));
      return originals[name](path, ...rest);
    };
  }
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    Object.assign(fsPromises, originals);
    syncBuiltinESMExports();
  }
}

test('T-014.5: one station-root check observes each folder once, and a folder it cannot list is refused rather than checked for one spelling (#109)', async (t) => {
  const base = tempTree(t, 'listing');
  const run = join(base, 'elsewhere', ['run', '00000000-0000-4000-8000-000000000010'].join('-'));
  mkdirSync(run, { recursive: true });
  const ancestor = join(base, 'ancestor');
  const station = join(ancestor, 'station');
  mkdirSync(ancestor, { recursive: true });
  const uuidRun = join(base, 'other', ['run', '00000000-0000-4000-8000-000000000011'].join('-'));
  mkdirSync(uuidRun, { recursive: true });

  for (const label of ['a check', 'a recheck, which observes afresh']) {
    const listed = new Map();
    const markerChecks = new Map();
    const tally = (counts) => (path) => counts.set(path, (counts.get(path) ?? 0) + 1);
    const countMarker = (path) => basename(path) === 'capture.json' && tally(markerChecks)(dirname(path));
    assert.equal(await withFsSpies({ readdir: tally(listed), lstat: countMarker }, () => checkStationRoot(station, run)), station, label);
    assert.equal(listed.get(ancestor), 1, `${label}: the ancestor is listed once`);
    assert.equal(markerChecks.get(ancestor), 1, `${label}: the ancestor is checked for a capture marker once`);
    const repeated = (counts) => [...counts].filter(([, times]) => times > 1);
    assert.deepEqual(repeated(listed), [], `${label}: no folder is listed twice`);
    assert.deepEqual(repeated(markerChecks), [], `${label}: no folder is checked for a capture marker twice`);
  }
  assert.equal(await checkStationRoot(join(uuidRun, 'station'), run), join(uuidRun, 'station'), 'a listable run-<uuid> folder without NITraces is no run');

  for (const [label, unlistable, stationRoot] of [
    ['an ancestor of the station root', ancestor, station],
    ['a run-<uuid> folder holding no capture marker', uuidRun, join(uuidRun, 'station')],
  ]) {
    const deny = (dir) => {
      if (relative(dir, unlistable) === '') throw Object.assign(new Error(`listing ${dir} denied`), { code: 'EACCES' });
    };
    await withFsSpies({ readdir: deny }, () => refusedRoot(stationRoot, run, `${unlistable} (`, label));
    await withFsSpies({ readdir: deny }, () => refusedRoot(stationRoot, run, 'in any letter case: EACCES)', label));
  }
});

test('T-014.5: lbaZone and enclosingLbaRun take the path only, so no observation carries over from another decision (#109)', async (t) => {
  const base = tempTree(t, 'fresh-pass');
  const folder = join(base, 'later-run');
  const path = join(folder, 'station', 'reports');
  mkdirSync(folder, { recursive: true });
  const pass = new Map();
  assert.equal(await lbaZone(path, pass), null);
  assert.equal(await enclosingLbaRun(path, pass), null);
  // The folder becomes an LBA run folder: a cache kept from the first decision would still say it holds no marker.
  writeFileSync(join(folder, 'capture.json'), '{}');
  for (const [name, check] of [['lbaZone', lbaZone], ['enclosingLbaRun', enclosingLbaRun]]) {
    const found = await check(path, pass);
    assert.equal(found?.dir, folder, `${name} observes afresh: ${JSON.stringify(found)}`);
    assert.equal(found?.marker, 'capture.json', name);
  }
  assert.equal(pass.size, 0, 'a second argument is ignored');
});

// The fs/promises calls that fail (#109): each rule [name, where, folder, code] denies `name` ('readdir', 'lstat' or
// 'realpath') on the folder itself ('at') or on a path inside it ('in'), as a folder without permissions does, with
// `code` (EACCES by default); deniedBy gives that code, or null for a call no rule denies.
function deniedBy(rules, name, path) {
  const rule = rules.find(([fn, where, dir]) => {
    if (fn !== name) return false;
    const rel = relative(dir, path);
    return where === 'at' ? rel === '' : rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  });
  return rule === undefined ? null : rule[3] ?? 'EACCES';
}

const DENIED_CALLS = ['readdir', 'lstat', 'realpath'];

/** withFsSpies spies that deny as `rules` say (deniedBy). */
const denySpies = (rules) => Object.fromEntries(DENIED_CALLS.map((name) => [name, (path) => {
  const code = deniedBy(rules, name, path);
  if (code !== null) throw Object.assign(new Error(`${name} ${path} denied`), { code, syscall: name, path });
}]));

// Preloaded into tools/check-report-target.mjs: the calls that DRS_TEST_DENY, JSON rules (deniedBy), deny fail.
const DENY = `data:text/javascript,${encodeURIComponent(`
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, relative, sep } from 'node:path';
const deniedBy = ${deniedBy};
const rules = JSON.parse(process.env.DRS_TEST_DENY);
for (const name of ${JSON.stringify(DENIED_CALLS)}) {
  const original = fsPromises[name];
  fsPromises[name] = async (path, ...rest) => {
    const code = deniedBy(rules, name, String(path));
    if (code !== null) throw Object.assign(new Error(name + ' ' + path + ' denied'), { code, syscall: name, path: String(path) });
    return original(path, ...rest);
  };
}
syncBuiltinESMExports();
`)}`;

const REPORT_TARGET = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'check-report-target.mjs');

// Preloaded into tools/check-report-target.mjs: how often each fs/promises observation is made, by call and path,
// written as JSON to the file DRS_TEST_COUNT names when the helper exits.
const COUNT = `data:text/javascript,${encodeURIComponent(`
import fsPromises from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const counts = {};
for (const name of ['readdir', 'lstat', 'realpath', 'readlink']) {
  const original = fsPromises[name];
  fsPromises[name] = async (path, ...rest) => {
    const key = name + ' ' + String(path);
    counts[key] = (counts[key] ?? 0) + 1;
    return original(path, ...rest);
  };
}
syncBuiltinESMExports();
process.on('exit', () => writeFileSync(process.env.DRS_TEST_COUNT, JSON.stringify(counts)));
`)}`;

const utf16Hex = (path) => Array.from({ length: path.length }, (_, i) => path.charCodeAt(i).toString(16).padStart(4, '0')).join('');

/** tools/check-report-target.mjs for a reports folder and the report's files in it. */
const checkReport = (...paths) => spawnSync(process.execPath, [REPORT_TARGET, ...paths.map(utf16Hex)], { encoding: 'utf8' });

/** tools/check-report-target.mjs for `paths` (a reports folder, then the report's files), with the calls that `rules` deny failing (deniedBy). */
function reportTarget(paths, rules = []) {
  const hex = (path) => Array.from({ length: path.length }, (_, i) => path.charCodeAt(i).toString(16).padStart(4, '0')).join('');
  return spawnSync(process.execPath, [...(rules.length > 0 ? ['--import', DENY] : []), REPORT_TARGET, ...[paths].flat().map(hex)],
    { encoding: 'utf8', env: { ...process.env, DRS_TEST_DENY: JSON.stringify(rules) } });
}

test('T-014.3: a report target under a folder that cannot be listed is refused as unverified (exit 4), one in an LBA run as LBA-owned (exit 3) (#109)', async (t) => {
  const base = tempTree(t, 'report-unlisted');
  const unlistable = join(base, 'ordinary');
  const reports = join(unlistable, 'station', 'run', 'reports');
  mkdirSync(reports, { recursive: true });
  const marked = join(base, 'marked');
  const inMarked = join(marked, 'ordinary', 'station', 'run', 'reports');
  mkdirSync(inMarked, { recursive: true });
  writeFileSync(join(marked, 'capture.json'), '{}');
  const unlisted = (dir) => [['readdir', 'at', dir]];

  const unverified = await withFsSpies(denySpies(unlisted(unlistable)), () => lbaZone(reports));
  assert.equal(unverified?.unverified, 'EACCES', JSON.stringify(unverified));
  assert.ok(unverified.reason.includes('cannot be listed'), unverified.reason);
  // A definite finding is preferred to one only an unlisted folder gives, wherever that folder is.
  const owned = await withFsSpies(denySpies(unlisted(join(marked, 'ordinary'))), () => lbaZone(inMarked));
  assert.equal(owned?.marker, 'capture.json', JSON.stringify(owned));
  assert.equal(owned.unverified, undefined);

  const refused = reportTarget(reports, unlisted(unlistable));
  assert.equal(refused.status, 4, `an unlisted folder leaves the path unverified: ${refused.stderr}`);
  assert.match(refused.stderr, /cannot be listed .*EACCES/);
  assert.equal(reportTarget(inMarked, unlisted(join(marked, 'ordinary'))).status, 3, 'inside an LBA run, however an ancestor lists');
  assert.equal(reportTarget(reports, unlisted(join(base, 'elsewhere'))).status, 0, 'the same path is accepted when every folder lists');
});

test('T-014.3: an error looking for a marker or resolving a prefix leaves a report target unverified (exit 4), not LBA-owned, and a station root there is still refused (#109)', async (t) => {
  const base = tempTree(t, 'report-uninspected');
  const run = join(base, 'elsewhere', 'run');
  mkdirSync(run, { recursive: true });

  // An ordinary folder in which DRS cannot look for capture.json: an error is no evidence that the marker is there.
  const plain = join(base, 'plain');
  const reports = join(plain, 'station', 'run', 'reports');
  mkdirSync(reports, { recursive: true });
  const markerDenied = [['lstat', 'at', join(plain, 'capture.json')]];
  const zone = await withFsSpies(denySpies(markerDenied), () => lbaZone(reports));
  assert.equal(zone?.unverified, 'EACCES', JSON.stringify(zone));
  assert.equal(zone.dir, plain);
  assert.ok(zone.reason.includes('cannot tell whether it holds capture.json: EACCES'), zone.reason);
  const markerRefused = reportTarget(reports, markerDenied);
  assert.equal(markerRefused.status, 4, `a marker DRS cannot look for leaves the path unverified: ${markerRefused.stderr}`);
  await withFsSpies(denySpies(markerDenied),
    () => refusedRoot(join(plain, 'station'), run, 'cannot tell whether it holds capture.json: EACCES', 'a folder DRS cannot look in for a marker'));
  // A marker DRS does see still shows that LBA owns the folder.
  writeFileSync(join(plain, 'ring.json'), '{}');
  const owned = await withFsSpies(denySpies(markerDenied), () => lbaZone(reports));
  assert.equal(owned?.marker, 'ring.json', JSON.stringify(owned));
  assert.equal(reportTarget(reports, markerDenied).status, 3, 'an observed marker is LBA-owned');
  rmSync(join(plain, 'ring.json'));

  // A folder without permissions: listing it, or the lstat, realpath or listing of anything in it, fails.
  const locked = join(base, 'locked');
  const child = join(locked, 'child');
  mkdirSync(locked);
  const lockedRules = [['readdir', 'at', locked], ...DENIED_CALLS.map((name) => [name, 'in', locked])];
  const childZone = await withFsSpies(denySpies(lockedRules), () => lbaZone(child));
  assert.equal(childZone?.unverified, 'EACCES', JSON.stringify(childZone));
  const childRefused = reportTarget(child, lockedRules);
  assert.equal(childRefused.status, 4, `a child of a folder DRS cannot inspect is unverified: ${childRefused.stderr}`);
  assert.equal(reportTarget(locked, lockedRules).status, 4, 'and so is that folder');
  await withFsSpies(denySpies(lockedRules),
    () => refusedRoot(join(child, 'station'), run, 'so DRS cannot verify that LBA owns none of it', 'a station root in a folder DRS cannot inspect'));
});

test('T-014.3: on Linux, a folder without permissions leaves a report target unverified (exit 4); a marker DRS can see is LBA-owned (exit 3) (#109)', {
  skip: (process.platform === 'win32' && 'POSIX permissions') || (process.getuid?.() === 0 && 'permissions do not bind root'),
}, async (t) => {
  const base = tempTree(t, 'report-permissions');
  const empty = join(base, 'empty');
  const marked = join(base, 'marked');
  // Built at run time so that this file holds no run folder name with a UUID (DRS-REQ-016).
  const uuidRun = join(base, ['run', '00000000-0000-4000-8000-000000000012'].join('-'));
  const run = join(base, 'elsewhere', 'run');
  mkdirSync(empty);
  mkdirSync(marked);
  writeFileSync(join(marked, 'capture.json'), '{}');
  mkdirSync(join(uuidRun, 'NITraces'), { recursive: true });
  mkdirSync(run, { recursive: true });
  const status = (path) => reportTarget(path).status;
  const withMode = async (dir, mode, body) => {
    chmodSync(dir, mode);
    try {
      return await body();
    } finally {
      chmodSync(dir, 0o755);
    }
  };

  assert.equal(status(empty), 0, 'an empty folder');
  assert.equal(await withMode(empty, 0o100, () => status(empty)), 4, 'traversal only: DRS cannot list it');
  assert.equal(await withMode(empty, 0o000, () => status(empty)), 4, 'no permissions: DRS cannot look in it for a marker either');
  assert.equal(status(empty), 0, 'permissions restored');
  assert.equal(await withMode(empty, 0o000, () => status(join(empty, 'child'))), 4, 'a child of a folder without permissions');
  await withMode(empty, 0o000, () => refusedRoot(join(empty, 'child', 'station'), run, 'so DRS cannot verify that LBA owns none of it', 'a station root there'));
  assert.equal(await withMode(marked, 0o100, () => status(marked)), 3, 'a capture marker DRS sees under traversal only');
  assert.equal(status(uuidRun), 3, 'a run-<uuid> folder that lists NITraces');
  assert.equal(await withMode(uuidRun, 0o400, () => status(uuidRun)), 3, 'listing only: NITraces is seen');
  assert.equal(await withMode(uuidRun, 0o100, () => status(uuidRun)), 4, 'traversal only: DRS cannot list it for NITraces');
});

test('T-014.3: EIO or ESTALE resolving a prefix (its lstat or realpath) leaves a report target unverified (exit 4), not an uncaught error (1); a later marked path is LBA-owned (exit 3) (#109)', async (t) => {
  const base = tempTree(t, 'report-eio');
  const run = join(base, 'elsewhere', 'run');
  mkdirSync(run, { recursive: true });
  const plain = join(base, 'plain');
  const reports = join(plain, 'station', 'run', 'reports');
  mkdirSync(reports, { recursive: true });
  const marked = join(base, 'marked');
  mkdirSync(marked);
  writeFileSync(join(marked, 'capture.json'), '{}');
  for (const code of ['EIO', 'ESTALE']) {
    for (const call of ['lstat', 'realpath']) {
      const label = `${code} on the ${call} of a prefix`;
      const rules = [[call, 'at', plain, code]];
      const zone = await withFsSpies(denySpies(rules), () => lbaZone(reports));
      assert.equal(zone?.unverified, code, `${label}: ${JSON.stringify(zone)}`);
      const alone = reportTarget(reports, rules);
      assert.equal(alone.status, 4, `${label}: ${alone.stderr}`);
      assert.match(alone.stderr, new RegExp(`cannot inspect .*: ${code}$`, 'm'), label);
      const withMarked = reportTarget([reports, join(marked, 'report.pdf')], rules);
      assert.equal(withMarked.status, 3, `${label}, with a later path in an LBA run: ${withMarked.stderr}`);
      await withFsSpies(denySpies(rules), () => refusedRoot(join(plain, 'station'), run, `to resolve its links: ${code}`, label));
      // The strict resolver, which resolves each prefix by its realpath, still reports the error itself.
      if (call === 'realpath') await assert.rejects(withFsSpies(denySpies(rules), () => realpathOfExisting(reports)), { code }, `${label}: realpathOfExisting`);
    }
  }
  // A programming error is no file-system finding: it is thrown, not taken for an unverified path.
  const broken = new TypeError('not a file-system error');
  await assert.rejects(withFsSpies({ lstat: (path) => { if (path === plain) throw broken; } }, () => lbaZone(reports)), broken);
});

test('T-014.1 (e): DELETE-PENDING (a real path Windows gives in $Extend\\$Deleted) on run.tdms, its staging file, the station root or an ancestor folder is unverified and refused root-in-run, not taken for absence; nothing is published there (#109)', async (t) => {
  const base = tempTree(t, 'pending-convert');
  // The station root's ancestor is no ancestor of the run folder, which the converter resolves strictly.
  const run = await writeSyntheticRun(join(base, 'lba'));
  const parent = join(base, 'ordinary');
  const station = join(parent, 'station');
  const stationRun = join(station, run.runName);
  const renamed = [];
  const fs = { open: openAsync, rename: async (from, to) => { renamed.push(String(to)); return renameAsync(from, to); } };
  const convert = () => convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), stagingName: 'stage.tmp', fs });
  await convert();
  const before = readFileSync(join(stationRun, 'run.tdms'));
  await eachCase([
    ['run.tdms', join(stationRun, 'run.tdms')],
    ['its staging file', join(stationRun, 'stage.tmp')],
    ['the station root', station],
    ['an ancestor folder', parent],
  ], async (label, path) => {
    renamed.length = 0;
    const { outcome, inspected } = await withDeletePending({ pending: (at) => at === path }, convert);
    assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'root-in-run', `${label}: expected root-in-run, got ${outcome}`);
    assert.ok(outcome.message.includes('DELETE-PENDING'), `${label}: ${outcome.message}`);
    assert.deepEqual(renamed, [], `${label}: nothing is published`);
    assert.deepEqual(inspected, [], `${label}: nothing under $Extend is inspected`);
    assert.deepEqual(readFileSync(join(stationRun, 'run.tdms')), before, `${label}: run.tdms stays`);
    rmSync(join(stationRun, 'stage.tmp'), { force: true });
  });
});

test('T-014.5 (e): DELETE-PENDING on --result or the file beside it is unverified: tools/station-marker.mjs refuses it as for an LBA run it cannot verify (#109)', async (t) => {
  const base = tempTree(t, 'pending-result');
  const documents = join(base, 'operator', 'Documents');
  const run = join(base, 'elsewhere', ['run', '00000000-0000-4000-8000-000000000012'].join('-'));
  const station = join(base, 'station');
  for (const dir of [documents, run, station]) mkdirSync(dir, { recursive: true });
  const { resultTarget, RESULT_EXIT } = await import('../tools/station-marker.mjs');
  const result = join(documents, 'result.txt');
  const beside = '.result.txt.1.0123456789ab.tmp';
  writeFileSync(result, '');
  writeFileSync(join(documents, beside), '');
  const args = ['--run-folder', run, '--station-root', station, `--result=${result}`];
  await eachCase([['--result', result], ['the file beside it', join(documents, beside)]], async (label, path) => {
    const { outcome, inspected } = await withDeletePending({ pending: (at) => at === path }, () => resultTarget(args, [beside]));
    assert.equal(outcome?.reason, 'lba-run', `${label}: ${JSON.stringify(outcome)}`);
    assert.equal(RESULT_EXIT[outcome.reason], 66);
    assert.match(JSON.stringify(outcome), /DELETE-PENDING/, label);
    assert.deepEqual(inspected, [], `${label}: nothing under $Extend is inspected`);
  });
  assert.equal((await resultTarget(args, [beside])).reason, undefined, 'accepted once nothing is delete-pending');
});

const STATION_MARKER = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'station-marker.mjs');

test('T-014.5: a path tools/station-marker.mjs cannot verify for --result (a prefix, the run folder, the station root, the leaf) is a refusal with that check\'s exit code, never exit 1; a definite earlier refusal wins and a programming error is thrown (#109)', async (t) => {
  const base = tempTree(t, 'result-unverified');
  const operator = join(base, 'operator');
  const documents = join(operator, 'Documents');
  const elsewhere = join(base, 'elsewhere');
  const run = join(elsewhere, ['run', '00000000-0000-4000-8000-000000000013'].join('-'));
  const station = join(base, 'station');
  const marked = join(base, 'marked');
  for (const dir of [documents, run, station, marked]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(marked, 'capture.json'), '{}');
  const { resultTarget, RESULT_EXIT } = await import('../tools/station-marker.mjs');
  const result = join(documents, 'result.txt');
  const beside = '.result.txt.1.0123456789ab.tmp';
  const argsFor = (path) => ['--run-folder', run, '--station-root', station, `--result=${path}`];
  const checkResult = (path, rules) => spawnSync(process.execPath, ['--import', DENY, STATION_MARKER, 'check-result', ...argsFor(path)],
    { encoding: 'utf8', env: { ...process.env, DRS_TEST_DENY: JSON.stringify(rules) } });

  await eachCase([
    ...['EIO', 'ESTALE'].map((code) => [`${code} on the lstat of a prefix`, result, [['lstat', 'at', operator, code]], 'lba-run', code]),
    ['EIO resolving the run folder', result, [['lstat', 'at', elsewhere, 'EIO']], 'run-folder', 'EIO'],
    ['ESTALE resolving the station root', result, [['lstat', 'at', station, 'ESTALE']], 'station-root', 'ESTALE'],
    ['EIO on the lstat of the result itself', result, [['lstat', 'at', result, 'EIO']], 'not-file', 'EIO'],
    // The checks keep their order: a refusal an earlier check gives for certain wins over a later one's uncertainty.
    ['an LBA run before an unverified station root', join(marked, 'result.txt'), [['lstat', 'at', station, 'EIO']], 'lba-run', 'capture.json'],
    ['the station root before an unverified result', join(station, 'result.txt'), [['lstat', 'at', join(station, 'result.txt'), 'EIO']], 'station-root', null],
  ], async (label, path, rules, reason, names) => {
    const target = await withFsSpies(denySpies(rules), () => resultTarget(argsFor(path), [beside]));
    assert.equal(target?.reason, reason, `${label}: ${JSON.stringify(target)}`);
    if (names !== null) assert.ok(target.refusal.includes(names), `${label}: ${target.refusal}`);
    const child = checkResult(path, rules);
    assert.equal(child.status, RESULT_EXIT[reason], `${label}: check-result exits ${child.status}: ${child.stderr}`);
    assert.match(child.stderr, /; nothing was saved\.$/m, label);
  });
  assert.match((await withFsSpies(denySpies([['lstat', 'at', operator, 'EIO']]), () => resultTarget(argsFor(result), [beside]))).refusal,
    /could not be verified outside any LBA run folder/);

  const { outcome, inspected } = await withDeletePending({ pending: (at) => at === operator }, () => resultTarget(argsFor(result), [beside]));
  assert.equal(outcome?.reason, 'lba-run', `DELETE-PENDING on a prefix: ${outcome}`);
  assert.match(outcome.refusal, /DELETE-PENDING/);
  assert.deepEqual(inspected, [], 'nothing under $Extend is inspected');

  const broken = new TypeError('not a file-system error');
  for (const at of [operator, station, result]) {
    await assert.rejects(withFsSpies({ lstat: (path) => { if (path === at) throw broken; } }, () => resultTarget(argsFor(result), [beside])), broken,
      `a programming error on the lstat of ${at} is thrown`);
  }
  assert.equal((await resultTarget(argsFor(result), [beside])).reason, undefined, 'accepted when every path can be inspected');
});

test('T-014.3 (e): DELETE-PENDING on the reports folder, the report PDF or its partial file leaves the report target unverified (exit 4), with a later LBA-owned path LBA-owned (exit 3) (#109)', async (t) => {
  const base = tempTree(t, 'pending-report');
  const reports = join(base, 'plain', 'station', 'run', 'reports');
  mkdirSync(reports, { recursive: true });
  const pdf = join(reports, 'report.pdf');
  const partial = join(reports, 'report.pdf.partial');
  writeFileSync(pdf, '');
  writeFileSync(partial, '');
  const marked = join(base, 'marked');
  mkdirSync(marked);
  writeFileSync(join(marked, 'capture.json'), '{}');
  const hex = (paths) => paths.map(utf16Hex);
  const pendingReport = (pending, paths) => spawnSync(process.execPath, ['--import', PENDING_PRELOAD, REPORT_TARGET, ...hex(paths)],
    { encoding: 'utf8', env: { ...process.env, DRS_TEST_PENDING: JSON.stringify(pending) } });
  assert.equal(pendingReport([], [reports, pdf, partial]).status, 0, 'accepted while nothing is delete-pending');
  await eachCase([['the reports folder', reports], ['the report PDF', pdf], ['its partial file', partial]], async (label, path) => {
    const alone = pendingReport([path], [reports, pdf, partial]);
    assert.equal(alone.status, 4, `${label}: ${alone.stderr}`);
    assert.match(alone.stderr, /DELETE-PENDING/, label);
    const withMarked = pendingReport([path], [reports, pdf, partial, join(marked, 'report.pdf')]);
    assert.equal(withMarked.status, 3, `${label}, with a later path in an LBA run: ${withMarked.stderr}`);
  });
});

test('T-014.5 (f) and (g): realpathOfExisting rejects a path whose real path is delete-pending with DELETE-PENDING, never returning or inspecting a path under $Extend, and lbaZone leaves it unverified (#109)', async (t) => {
  const base = tempTree(t, 'pending-strict');
  const folder = join(base, 'folder');
  const file = join(folder, 'file.txt');
  mkdirSync(folder);
  writeFileSync(file, '');
  await eachCase([
    ['a file', file, file],
    ['a path in a folder', folder, join(folder, 'child')],
  ], async (label, pending, path) => {
    const strict = await withDeletePending({ pending: (at) => at === pending }, () => realpathOfExisting(path));
    assert.ok(strict.outcome instanceof Error, `${label}: rejected, not resolved to ${strict.outcome}`);
    assert.equal(strict.outcome.code, 'DELETE-PENDING', `${label}: ${strict.outcome}`);
    assert.deepEqual(strict.inspected, [], `${label}: nothing under $Extend is inspected`);
    const zone = await withDeletePending({ pending: (at) => at === pending }, () => lbaZone(path));
    assert.equal(zone.outcome?.unverified, 'DELETE-PENDING', `${label}: ${JSON.stringify(zone.outcome)}`);
    assert.deepEqual(zone.inspected, [], `${label}: nothing under $Extend is inspected by lbaZone`);
  });
  assert.equal(await realpathOfExisting(file), file, 'resolved once nothing is delete-pending');
});

test('T-014.5: a two-hop dangling NITraces junction is refused before creating its target (#108)', async (t) => {
  const base = tempTree(t, 'dangling-inbox-chain');
  const run = await writeSyntheticRun(base);
  const profile = join(base, 'Users', 'operator');
  const inbox = join(profile, 'NITraces');
  const alias = join(profile, 'trace-alias');
  const target = join(profile, 'trace-store');
  const stationRoot = join(target, 'station');
  mkdirSync(profile, { recursive: true });

  if (!mustLink(target, alias) || !mustLink(alias, inbox)) return;
  assert.equal(existsSync(target), false);
  await assert.rejects(convertRun({ runDir: run.runDir, stationRoot }), (error) => {
    assert.ok(error instanceof ConvertRefusal, String(error));
    assert.equal(error.code, 'root-in-run');
    assert.ok(error.message.includes(inbox), error.message);
    return true;
  });
  assert.equal(existsSync(target), false, 'the dangling inbox target was not created');
  assert.equal(existsSync(stationRoot), false, 'the station root was not created');
});

test('T-014.5: a dangling NITraces link that leads to a file DRS writes (run.tdms, its staging file, the station marker sidecar or its lock) is refused before that file is made (#109)', async (t) => {
  const base = tempTree(t, 'inbox-file');
  const run = await writeSyntheticRun(base);
  const convert = (stationRoot) => convertRun({ runDir: run.runDir, stationRoot, stagingName: 'stage.tmp' });
  const mark = (stationRoot) => addStationMarker({ runDir: run.runDir, stationRoot, instantMs: 0 });
  const cases = [['run.tdms', convert], ['stage.tmp', convert], ['markers.station.json', mark], ['markers.station.json.lock', mark]];
  for (const [i, [name, write]] of cases.entries()) {
    const profile = join(base, `operator-${i}`);
    const inbox = join(profile, 'NITraces');
    const stationRoot = join(profile, 'Documents', 'station');
    const target = join(stationRoot, run.runName, name);
    mkdirSync(join(profile, 'Documents'), { recursive: true });
    if (!mustLink(target, inbox)) return;
    await assert.rejects(write(stationRoot), (error) => {
      assert.ok(error instanceof ConvertRefusal, `${name}: ${error}`);
      assert.equal(error.code, 'root-in-run', error.message);
      assert.ok(error.message.includes(`the target of the trace inbox link ${inbox}`), `${name}: ${error.message}`);
      return true;
    }, name);
    assert.equal(existsSync(target), false, `${name}: the dangling inbox target was not created`);
    assert.equal(existsSync(stationRoot), false, `${name}: the station root was not created`);
  }
});

test('T-014.3: check-report-target checks the report\'s files with the reports folder, so a dangling NITraces link to the PDF is refused (exit 3) (#109)', (t) => {
  const base = tempTree(t, 'report-file');
  const profile = join(base, 'Users', 'operator');
  const reports = join(profile, 'Documents', 'station', 'reports');
  mkdirSync(reports, { recursive: true });
  const pdf = join(reports, 'cursor.pdf');
  if (!mustLink(pdf, join(profile, 'NITraces'))) return;
  const check = checkReport;
  assert.equal(check(reports).status, 0, 'the folder alone is allowed');
  const refused = check(reports, join(reports, 'other.pdf'), pdf);
  assert.equal(refused.status, 3, refused.stderr);
  assert.match(refused.stderr, /the target of the trace inbox link/);
  assert.equal(check(reports, join(reports, 'other.pdf')).status, 0, 'another file beside it is allowed');
  assert.equal(existsSync(pdf), false, 'the inbox target stays absent');
});

test('T-014.3: check-report-target takes a report file named NITraces, new or an existing regular file, for no NITraces folder, while a reports folder of that name or a file in one exits 3 (#109)', (t) => {
  const base = tempTree(t, 'report-file-name');
  const reports = join(base, 'station', 'reports');
  mkdirSync(reports, { recursive: true });
  const fresh = checkReport(reports, join(reports, 'NITraces'));
  assert.equal(fresh.status, 0, `a new file: ${fresh.stderr}`);
  writeFileSync(join(reports, 'nitraces'), 'earlier report');
  const existing = checkReport(reports, join(reports, 'nitraces'));
  assert.equal(existing.status, 0, `an existing regular file: ${existing.stderr}`);
  const traces = join(base, 'station', 'NITraces');
  assert.equal(checkReport(traces).status, 3, 'a reports folder named NITraces');
  assert.equal(checkReport(reports, join(traces, 'report.pdf')).status, 3, 'a file in a NITraces folder');
});

test('T-014.3: a link cycle on a report path gives exit 4 (unverified), not an uncaught error (1), a later LBA-owned path still 3, and a station root there is refused (#109)', async (t) => {
  const base = tempTree(t, 'report-cycle');
  const first = join(base, 'first');
  const second = join(base, 'second');
  if (!mustLink(second, first) || !mustLink(first, second)) return;
  const owned = join(base, 'capture');
  mkdirSync(owned, { recursive: true });
  writeFileSync(join(owned, 'capture.json'), '{}');
  const cyclic = join(first, 'reports');
  const alone = checkReport(cyclic);
  assert.equal(alone.status, 4, alone.stderr);
  assert.match(alone.stderr, /which form a cycle: ELOOP/);
  const both = checkReport(cyclic, join(owned, 'report.pdf'));
  assert.equal(both.status, 3, both.stderr);
  assert.match(both.stderr, /holds capture\.json/);
  assert.equal((await lbaZone(cyclic))?.unverified, 'ELOOP');
  await refusedRoot(join(first, 'station'), undefined, 'which form a cycle', 'a station root through a link cycle');
});

/** The observations in `counts` (call and path, as tallied) made more than once on a path within `base`. */
const repeatedWithin = (counts, base) => [...counts].filter(([key, times]) => times > 1 && isWithin(key.slice(key.indexOf(' ') + 1), base));

test('T-014.5: one decision resolves each prefix of its paths once, rather than every ancestor again from the root, and still checks the folders a link on them leads to (#109)', async (t) => {
  const base = tempTree(t, 'resolve-once');
  const owner = join(base, 'owner');
  const target = join(owner, 'target');
  mkdirSync(join(target, 'b', 'c', 'd', 'e'), { recursive: true });
  const link = join(base, 'a', 'link');
  if (!mustLink(target, link)) return;
  const station = join(link, 'b', 'c', 'd', 'e', 'f', 'station');
  const reports = join(station, 'reports');
  const counts = new Map();
  const tally = (name) => (path) => counts.set(`${name} ${path}`, (counts.get(`${name} ${path}`) ?? 0) + 1);
  const spies = { lstat: tally('lstat'), realpath: tally('realpath'), readlink: tally('readlink') };
  for (const [label, decide, expected] of [
    ['lbaZone', () => lbaZone(reports), null],
    ['checkStationRoot with its outputs', () => checkStationRoot(station, undefined, [reports, join(station, 'run.tdms')]), station],
  ]) {
    counts.clear();
    assert.equal(await withFsSpies(spies, decide), expected, label);
    assert.equal(counts.get(`lstat ${join(base, 'a')}`), 1, `${label}: a shared prefix is observed`);
    assert.equal(counts.get(`readlink ${link}`), 1, `${label}: the link is read`);
    assert.deepEqual(repeatedWithin(counts, base), [], `${label}: no prefix is observed twice`);
  }
  // Above the link's target, so only the real path's ancestry shows it.
  writeFileSync(join(owner, 'capture.json'), '{}');
  assert.equal((await lbaZone(reports))?.dir, owner, 'a folder above the target of a link on the path is still checked');
  await refusedRoot(station, undefined, `${owner} (it holds capture.json)`, 'a station root through the link');
});

test('T-014.3: check-report-target checks the reports folder, the PDF and its partial file as one decision, observing each folder they share once (#109)', (t) => {
  const base = tempTree(t, 'report-once');
  const reports = join(base, 'operator', 'Documents', 'station', 'reports');
  mkdirSync(reports, { recursive: true });
  const counted = join(base, 'counts.json');
  const paths = [reports, join(reports, 'cursor.pdf'), join(reports, '~partial-cursor-0123abcd')];
  const run = spawnSync(process.execPath, ['--import', COUNT, REPORT_TARGET, ...paths.map(utf16Hex)],
    { encoding: 'utf8', env: { ...process.env, DRS_TEST_COUNT: counted } });
  assert.equal(run.status, 0, run.stderr);
  const counts = new Map(Object.entries(JSON.parse(readFileSync(counted, 'utf8'))));
  assert.equal(counts.get(`readdir ${reports}`), 1, 'the reports folder is listed');
  assert.equal(counts.get(`lstat ${join(reports, 'capture.json')}`), 1, 'the reports folder is checked for a capture marker');
  assert.deepEqual(repeatedWithin(counts, base), [], 'no folder is listed, and no path observed, twice');
});

test('T-014.5: one decision makes each lstat, realpath, readlink and readdir on each exact path once, for a leaf named NITraces (a regular file or absent) and an ordinary one; the next decision makes them afresh (#109)', async (t) => {
  const base = tempTree(t, 'leaf-once');
  const reports = join(base, 'station', 'reports');
  const empty = join(base, 'station', 'empty');
  mkdirSync(reports, { recursive: true });
  mkdirSync(empty);
  writeFileSync(join(reports, 'NITraces'), 'an earlier report');
  for (const [label, folder, leaf] of [
    ['an existing regular file named NITraces', reports, join(reports, 'NITraces')],
    ['an absent leaf named NITraces', empty, join(empty, 'NITraces')],
    ['an ordinary leaf', reports, join(reports, 'report.pdf')],
  ]) {
    const counts = new Map();
    const spies = Object.fromEntries(['lstat', 'realpath', 'readlink', 'readdir'].map((name) => [name, (path) => {
      counts.set(`${name} ${path}`, (counts.get(`${name} ${path}`) ?? 0) + 1);
    }]));
    for (const decisions of [1, 2]) {
      assert.equal(await withFsSpies(spies, () => lbaZoneOfFiles(folder, [leaf])), null, `${label}: allowed`);
      assert.deepEqual([...counts].filter(([, times]) => times !== decisions), [],
        `${label}: after ${decisions} decision(s), each call on each exact path was made ${decisions} time(s)`);
    }
    assert.equal(counts.get(`lstat ${leaf}`), 2, `${label}: the leaf is observed once in each decision`);
  }
});

test('T-014.5: tools/station-marker.mjs checks --result, its folder, the file beside it, the run folder and the station root as one decision, making each lstat, realpath, readlink and readdir on each exact path once; a recheck makes them afresh (#109)', async (t) => {
  const base = tempTree(t, 'result-once');
  const documents = join(base, 'operator', 'Documents');
  const run = join(base, 'elsewhere', ['run', '00000000-0000-4000-8000-000000000012'].join('-'));
  const station = join(base, 'station');
  for (const dir of [documents, run, station]) mkdirSync(dir, { recursive: true });
  const { resultTarget } = await import('../tools/station-marker.mjs');
  const args = ['--run-folder', run, '--station-root', station, `--result=${join(documents, 'result.txt')}`];
  const counts = new Map();
  const spies = Object.fromEntries(['lstat', 'realpath', 'readlink', 'readdir'].map((name) => [name, (path) => {
    counts.set(`${name} ${path}`, (counts.get(`${name} ${path}`) ?? 0) + 1);
  }]));
  for (const checks of [1, 2]) {
    const target = await withFsSpies(spies, () => resultTarget(args, ['.result.txt.1.0123456789ab.tmp']));
    assert.equal(target.refusal, undefined, JSON.stringify(target));
    assert.deepEqual([...counts].filter(([, times]) => times !== checks), [],
      `after ${checks} check(s), each call on each exact path was made ${checks} time(s)`);
  }
  assert.equal(counts.get(`readdir ${documents}`), 2, 'the result folder is listed once in each check');
  assert.equal(counts.get(`lstat ${join(documents, 'capture.json')}`), 2, 'and looked in for a capture marker once');
  const { oneCheck } = await import('../src/convert.mjs');
  let kept;
  await oneCheck(async (check) => {
    kept = check;
  });
  assert.throws(() => kept.lbaZone(documents), /only within its own oneCheck call/, 'a check is not reused once it has settled');
});

test('T-014.5: a dangling NITraces link cycle fails closed (#108)', async (t) => {
  const base = tempTree(t, 'cyclic-inbox');
  const first = join(base, 'first');
  const second = join(base, 'second');
  if (!mustLink(second, first) || !mustLink(first, second)) return;
  await assert.rejects(realpathOfExisting(first), (error) => error.code === 'ELOOP');
});

test('T-014.5: on Windows, the capture account inbox %USERPROFILE%\\NITraces excludes its target outside the profile (#108)', {
  skip: process.platform !== 'win32' && 'the capture account inbox is a Windows rule (LBA ADR-0102)',
}, async (t) => {
  const base = tempTree(t, 'account-inbox');
  const runName = ['run', '00000000-0000-4000-8000-00000000000d'].join('-');
  const run = join(base, 'elsewhere', runName);
  mkdirSync(run, { recursive: true });
  const profile = join(base, 'Users', 'operator');
  const store = join(base, 'D', 'trace-store');
  mkdirSync(store, { recursive: true });
  mustLink(store, join(profile, 'NITraces'));
  const saved = process.env.USERPROFILE;
  t.after(() => {
    process.env.USERPROFILE = saved;
  });
  // os.homedir() reads USERPROFILE on Windows, so the synthetic profile stands in for the capture account's.
  process.env.USERPROFILE = profile;
  assert.equal(homedir(), profile);
  await refusedRoot(join(store, 'station'), run, `the folder ${store} (the target of the trace inbox link ${join(profile, 'NITraces')})`, 'the account inbox target');
  assert.equal(await checkStationRoot(join(base, 'D', 'station'), run), join(base, 'D', 'station'), 'a sibling of the target is accepted');
  process.env.USERPROFILE = saved;
  assert.equal(await checkStationRoot(join(store, 'station'), run), join(store, 'station'), 'for another account the folder is no inbox');
});
test('T-014.3: a station root inside a captures\\run-* folder is refused before any input is read', async () => {
  const parent = join(work.dir, 'refused');
  // Built at run time so that this file holds no run folder name with a UUID (DRS-REQ-016).
  const runDir = join(parent, 'captures', ['run', '00000000-0000-4000-8000-00000000000a'].join('-'));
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
  if (tryLink(target, link)) {
    await assert.rejects(checkStationRoot(join(link, 'station')), (error) => error.code === 'root-in-run', 'a link into captures\\run-* is followed');
  }

  await assert.rejects(checkStationRoot(join(parent, 'other-run-folder'), join(parent, 'other-run-folder')), ConvertRefusal);
  assert.equal(await checkStationRoot(join(parent, 'captures-archive', 'run-x-station')), join(parent, 'captures-archive', 'run-x-station'));
  assert.equal(await checkStationRoot(join(parent, 'captures')), join(parent, 'captures'), 'the captures folder itself is not a run folder');
});

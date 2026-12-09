import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { open, rename, rm, stat, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { REQUIREMENTS_SNAPSHOT_MAX_BYTES, convertRequirements } from '../src/requirements.mjs';
import { ConvertRefusal } from '../src/refusal.mjs';
import { writeSyntheticRun } from '../src/synthetic-run.mjs';
import { verifyApproval } from './helpers/approvals.mjs';
import { readTdms } from './helpers/tdms-read.mjs';
import { workDir } from './helpers/work-dir.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures', 'requirements');
const CLI = join(HERE, '..', 'bin', 'drs-requirements.mjs');
const NP_TDMS_SCRIPT = `
import json, sys
from nptdms import TdmsFile

def plain(value):
    return value.item() if hasattr(value, "item") else value

f = TdmsFile.read(sys.argv[1])
print(json.dumps({
    "properties": {key: plain(value) for key, value in f.properties.items()},
    "groups": {
        group.name: {
            "properties": {key: plain(value) for key, value in group.properties.items()},
            "channels": {channel.name: [plain(value) for value in channel[:]] for channel in group.channels()},
        }
        for group in f.groups()
    },
}))
`;
function findNptdmsPython() {
  for (const python of [process.env.DRS_NPTDMS_PYTHON, 'python3', 'python'].filter(Boolean)) {
    if (spawnSync(python, ['-c', 'import nptdms'], { encoding: 'utf8' }).status === 0) return python;
  }
  return null;
}
const NP_TDMS_PYTHON = findNptdmsPython();
let work;
before(() => { work = workDir('requirements'); });
after(() => work.remove());

function fixture(name) {
  return join(FIXTURES, name);
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

function assertOneLine(text) {
  assert.match(text, /^[^\r\n]+\n$/);
}

function assertSnapshotReadBack(snapshot, tdms, sourceBytes) {
  assert.deepEqual(tdms.properties, {
    schema: snapshot.schema,
    scope: snapshot.scope,
    built_at: snapshot.builtAt,
    builder_repository: snapshot.builder.repository,
    builder_commit: snapshot.builder.commit,
    snapshot_sha256: createHash('sha256').update(sourceBytes).digest('hex'),
  });
  assert.deepEqual([...tdms.groups.keys()], snapshot.members.map((member) => member.repository));
  for (const member of snapshot.members) {
    const group = tdms.groups.get(member.repository);
    assert.deepEqual(group.properties, {
      repository: member.repository,
      visibility: member.visibility,
      commit: member.commit ?? '',
      state: member.state,
      state_reason: member.stateReason ?? '',
      ci_state: member.ci.state,
      ci_check_runs: member.ci.checkRuns,
      level: member.level,
      label: member.label,
      level_reason: member.levelReason ?? '',
      count_L0: member.distribution.L0,
      count_L1: member.distribution.L1,
      count_L2: member.distribution.L2,
      count_L3: member.distribution.L3,
      count_L4: member.distribution.L4,
      alw_conclusion: member.alw.conclusion,
    });
    const channelValues = Object.fromEntries([...group.channels].map(([name, channel]) => [name, channel.values]));
    assert.deepEqual(channelValues, {
      ReqID: member.rows.map((row) => row.id),
      Status: member.rows.map((row) => row.status),
      Normalized: member.rows.map((row) => row.normalized),
      TestIDs: member.rows.map((row) => row.testIds.join(';')),
      ApiID: member.api.map((element) => element.id),
      Kind: member.api.map((element) => element.kind),
      Name: member.api.map((element) => element.name ?? ''),
      Level: member.api.map((element) => element.level),
      Label: member.api.map((element) => element.level === 'L4' ? 'audited' : 'heuristic'),
    });
    for (const channelName of ['Level']) {
      for (let i = 0; i < member.api.length; i += 1) {
        const element = member.api[i];
        assert.equal(channelValues[channelName][i], element.level);
        assert.equal(channelValues.Label[i], element.level === 'L4' ? 'audited' : 'heuristic');
      }
    }
    if (member.level === 'UNKNOWN') assert.equal(group.properties.level_reason, member.levelReason);
    else if (member.level !== 'L4') assert.equal(group.properties.label, 'heuristic');
  }
}

for (const name of ['public.json', 'local-private-unread.json']) {
  test(`T-020: ${name} converts and every TDMS property and channel reads back`, async (t) => {
    const snapshotPath = fixture(name);
    const sourceBytes = readFileSync(snapshotPath);
    const snapshot = JSON.parse(sourceBytes);
    const stationRoot = join(work.dir, `station-${name}`);
    const result = await convertRequirements({ snapshotPath, stationRoot });
    const sha = createHash('sha256').update(sourceBytes).digest('hex');
    const expectedDir = `requirements-20261205T130000Z-${sha.slice(0, 8)}`;
    assert.equal(result.tdmsPath, join(stationRoot, expectedDir, 'requirements.tdms'));
    assert.equal(result.bytes, readFileSync(result.tdmsPath).length);
    assert.equal(result.groups, snapshot.members.length);
    const tdms = readTdms(readFileSync(result.tdmsPath));
    assertSnapshotReadBack(snapshot, tdms, sourceBytes);
    assert.deepEqual(readFileSync(snapshotPath), sourceBytes);

    const originalOutput = readFileSync(result.tdmsPath);
    writeFileSync(result.tdmsPath, 'sentinel');
    const again = await convertRequirements({ snapshotPath, stationRoot });
    assert.equal(again.tdmsPath, result.tdmsPath);
    assert.deepEqual(readFileSync(again.tdmsPath), originalOutput);
    assert.deepEqual(readFileSync(snapshotPath), sourceBytes);
    await verifyApproval(t, `requirements-${name.slice(0, -'.json'.length)}`, tdms);
  });
}

test('refuses a requirements station root inside an LBA run before writing', async () => {
  const { runDir } = await writeSyntheticRun(join(work.dir, 'requirements-root-in-run'));
  const stationRoot = join(runDir, 'station');
  const before = readdirSync(runDir).sort();
  await assert.rejects(convertRequirements({ snapshotPath: fixture('public.json'), stationRoot }),
    (error) => error instanceof ConvertRefusal && error.code === 'root-in-run');
  assert.deepEqual(readdirSync(runDir).sort(), before);
  assert.equal(existsSync(stationRoot), false);
});

for (const [label, change, path] of [
  ['high surrogate', (snapshot) => { snapshot.members[0].rows[0].status = 'Rea\ud800dy'; }, '$.members[0].rows[0].status'],
  ['low surrogate', (snapshot) => { snapshot.members[0].api[0].name = 'name\udc00'; }, '$.members[0].api[0].name'],
]) {
  test(`refuses a lone ${label} without creating a station directory`, async () => {
    const snapshot = JSON.parse(readFileSync(fixture('public.json'), 'utf8'));
    change(snapshot);
    const bytes = Buffer.from(JSON.stringify(snapshot));
    const snapshotPath = join(work.dir, `${label.replaceAll(' ', '-')}.json`);
    const stationRoot = join(work.dir, `${label.replaceAll(' ', '-')}-station`);
    writeFileSync(snapshotPath, bytes);
    await assert.rejects(convertRequirements({ snapshotPath, stationRoot }),
      (error) => error instanceof ConvertRefusal
        && error.code === 'invalid-snapshot'
        && error.message === `${path}: not well-formed Unicode`);
    assert.deepEqual(readFileSync(snapshotPath), bytes);
    assert.equal(existsSync(stationRoot), false);
  });
}

test('preserves astral characters and large counts in TDMS', async () => {
  const snapshot = JSON.parse(readFileSync(fixture('public.json'), 'utf8'));
  snapshot.members[0].api[0].name = 'face \u{1f600}';
  snapshot.members[0].distribution.L0 = 2 ** 32;
  snapshot.members[1].distribution.L0 = 1e20;
  snapshot.members[0].ci.checkRuns = 2 ** 31;
  const bytes = Buffer.from(JSON.stringify(snapshot));
  const snapshotPath = join(work.dir, 'unicode-large-counts.json');
  const stationRoot = join(work.dir, 'unicode-large-counts-station');
  writeFileSync(snapshotPath, bytes);
  const result = await convertRequirements({ snapshotPath, stationRoot });
  assertSnapshotReadBack(snapshot, readTdms(readFileSync(result.tdmsPath)), bytes);
  assert.deepEqual(readFileSync(snapshotPath), bytes);
});

test('converts an unknown-member zero distribution with a raw negative-zero token', async () => {
  const source = readFileSync(fixture('local-private-unread.json'), 'utf8');
  const text = source.replace(
    '"distribution": { "L0": 0, "L1": 0, "L2": 0, "L3": 0, "L4": 0 }',
    '"distribution": { "L0": -0, "L1": 0, "L2": 0, "L3": 0, "L4": 0 }',
  );
  assert.notEqual(text, source);
  const snapshotPath = join(work.dir, 'negative-zero-distribution.json');
  const stationRoot = join(work.dir, 'negative-zero-distribution-station');
  writeFileSync(snapshotPath, text);
  const result = await convertRequirements({ snapshotPath, stationRoot });
  const snapshot = JSON.parse(text);
  const tdms = readTdms(readFileSync(result.tdmsPath));
  assert.ok(tdms.groups.get(snapshot.members[1].repository).properties.count_L0 === 0);
  assert.equal(readFileSync(snapshotPath, 'utf8'), text);
});

for (const [label, token] of [
  ...['9007199254740993', '9007199254740993.0', '90071992547409930e-1', '1e-400', '1e-1000000000'].map((token) => [token, token]),
  ['long fractional tail', `1.${'0'.repeat(100_000)}1`],
]) {
  test(`refuses inexact JSON integer token ${label}`, async () => {
    const original = readFileSync(fixture('public.json'), 'utf8');
    const source = original.replace('"L0": 1,', `"L0": ${token},`);
    assert.notEqual(source, original);
    const snapshotPath = join(work.dir, `inexact-${label}.json`);
    const stationRoot = join(work.dir, `inexact-${label}-station`);
    writeFileSync(snapshotPath, source);
    await assert.rejects(convertRequirements({ snapshotPath, stationRoot }),
      (error) => error instanceof ConvertRefusal
        && error.code === 'invalid-snapshot'
        && error.message === `$.members[0].distribution.L0: ${token} is not exactly representable`);
    assert.equal(readFileSync(snapshotPath, 'utf8'), source);
    assert.equal(existsSync(stationRoot), false);
  });
}

for (const [token, expected] of [
  ['9007199254740992', 9007199254740992],
  ['1e20', 1e20],
  ['100000000000000000000', 1e20],
  ['0e-5', 0],
]) {
  test(`preserves exact JSON integer token ${token}`, async () => {
    const original = readFileSync(fixture('public.json'), 'utf8');
    const source = original.replace('"L0": 1,', `"L0": ${token},`);
    assert.notEqual(source, original);
    const snapshotPath = join(work.dir, `exact-${token}.json`);
    const stationRoot = join(work.dir, `exact-${token}-station`);
    writeFileSync(snapshotPath, source);
    const result = await convertRequirements({ snapshotPath, stationRoot });
    const tdms = readTdms(readFileSync(result.tdmsPath));
    const snapshot = JSON.parse(source);
    assert.equal(tdms.groups.get(snapshot.members[0].repository).properties.count_L0, expected);
    assertSnapshotReadBack(snapshot, tdms, Buffer.from(source));
    assert.equal(readFileSync(snapshotPath, 'utf8'), source);
  });
}

test('refuses an unrepresentable JSON integer with a named code', async () => {
  const source = readFileSync(fixture('public.json'), 'utf8').replace('"L0": 1,', '"L0": 1e400,');
  const snapshotPath = join(work.dir, 'unrepresentable-integer.json');
  const stationRoot = join(work.dir, 'unrepresentable-integer-station');
  writeFileSync(snapshotPath, source);
  await assert.rejects(convertRequirements({ snapshotPath, stationRoot }),
    (error) => error instanceof ConvertRefusal
      && error.code === 'invalid-snapshot'
      && error.message === '$.members[0].distribution.L0: does not match ecosystem-requirements@1');
  assert.equal(readFileSync(snapshotPath, 'utf8'), source);
  assert.equal(existsSync(stationRoot), false);
});

test('refuses when the snapshot path is the derived output path', async () => {
  const sourceBytes = readFileSync(fixture('public.json'));
  const sha = createHash('sha256').update(sourceBytes).digest('hex');
  const stationRoot = join(work.dir, 'snapshot-output-station');
  const snapshotPath = join(stationRoot, `requirements-20261205T130000Z-${sha.slice(0, 8)}`, 'requirements.tdms');
  mkdirSync(dirname(snapshotPath), { recursive: true });
  writeFileSync(snapshotPath, sourceBytes);
  await assert.rejects(convertRequirements({ snapshotPath, stationRoot }),
    (error) => error instanceof ConvertRefusal && error.code === 'snapshot-is-output');
  assert.deepEqual(readFileSync(snapshotPath), sourceBytes);
});

test('refuses when a snapshot symlink points to the derived output path', async (t) => {
  const sourceBytes = readFileSync(fixture('public.json'));
  const sha = createHash('sha256').update(sourceBytes).digest('hex');
  const stationRoot = join(work.dir, 'snapshot-symlink-station');
  const outputPath = join(stationRoot, `requirements-20261205T130000Z-${sha.slice(0, 8)}`, 'requirements.tdms');
  const snapshotPath = join(work.dir, 'snapshot-symlink.json');
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, sourceBytes);
  try {
    symlinkSync(outputPath, snapshotPath, 'file');
  } catch {
    t.skip('symbolic links cannot be made here');
    return;
  }
  await assert.rejects(convertRequirements({ snapshotPath, stationRoot }),
    (error) => error instanceof ConvertRefusal && error.code === 'snapshot-is-output');
  assert.deepEqual(readFileSync(outputPath), sourceBytes);
  assert.deepEqual(readFileSync(snapshotPath), sourceBytes);
});

test('refuses when the snapshot and derived output are hard links', async (t) => {
  const sourceBytes = readFileSync(fixture('public.json'));
  const sha = createHash('sha256').update(sourceBytes).digest('hex');
  const stationRoot = join(work.dir, 'snapshot-hardlink-station');
  const outputPath = join(stationRoot, `requirements-20261205T130000Z-${sha.slice(0, 8)}`, 'requirements.tdms');
  const snapshotPath = join(work.dir, 'snapshot-hardlink.json');
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(snapshotPath, sourceBytes);
  try {
    linkSync(snapshotPath, outputPath);
  } catch {
    t.skip('hard links cannot be made here');
    return;
  }
  await assert.rejects(convertRequirements({ snapshotPath, stationRoot }),
    (error) => error instanceof ConvertRefusal && error.code === 'snapshot-is-output');
  assert.deepEqual(readFileSync(snapshotPath), sourceBytes);
  assert.deepEqual(readFileSync(outputPath), sourceBytes);
});

test('rejects deeply nested malformed TestIDs without throwing a stack overflow', async () => {
  const source = readFileSync(fixture('public.json'), 'utf8');
  const nested = `${'['.repeat(100_000)}"T-001"${']'.repeat(100_000)}`;
  const bytes = Buffer.from(source.replace('"testIds": ["T-001"]', `"testIds": [${nested}]`), 'utf8');
  const snapshotPath = join(work.dir, 'deep-test-id.json');
  const stationRoot = join(work.dir, 'deep-test-id-station');
  writeFileSync(snapshotPath, bytes);
  await assert.rejects(convertRequirements({ snapshotPath, stationRoot }),
    (error) => error instanceof ConvertRefusal
      && error.code === 'invalid-snapshot'
      && error.message === '$.members[0].rows[0].testIds[0]: does not match ecosystem-requirements@1');
  assert.deepEqual(readFileSync(snapshotPath), bytes);
  assert.equal(existsSync(stationRoot), false);
});

test('conversion reads only the snapshot and writes only below station root', async () => {
  const snapshotPath = fixture('public.json');
  const sourceBytes = readFileSync(snapshotPath);
  const stationRoot = join(work.dir, 'boundary-station');
  const reads = [];
  const writes = [];
  const readFs = {
    stat: async (path) => { reads.push(['stat', path]); return stat(path); },
    open: async (path, flags) => { reads.push(['open', path, flags]); return open(path, flags); },
  };
  const writeFs = {
    mkdir: async (path, options) => { writes.push(['mkdir', path]); return mkdir(path, options); },
    open: async (path, flags) => { writes.push(['open', path]); return open(path, flags); },
    rename: async (from, to) => { writes.push(['rename', from, to]); return rename(from, to); },
    rm: async (path, options) => { writes.push(['rm', path]); return rm(path, options); },
  };
  const result = await convertRequirements({ snapshotPath, stationRoot, readFs, writeFs });
  assert.deepEqual(reads.map(([, path]) => path), [snapshotPath, snapshotPath]);
  assert.ok(reads.some(([operation, , flags]) => operation === 'open' && flags === 'r'));
  assert.ok(writes.length >= 3);
  for (const path of writes.flatMap((entry) => entry.slice(1))) {
    const fromRoot = relative(resolve(stationRoot), resolve(path));
    assert.ok(fromRoot === '' || (fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`)), path);
  }
  assert.deepEqual(readFileSync(snapshotPath), sourceBytes);
  assert.ok(existsSync(result.tdmsPath));
});

test('a junction output folder outside the station root is refused without writing outside', async (t) => {
  const snapshotPath = fixture('public.json');
  const sha = createHash('sha256').update(readFileSync(snapshotPath)).digest('hex');
  const stationRoot = join(work.dir, 'junction-station');
  const outside = join(work.dir, 'junction-outside');
  const directory = join(stationRoot, `requirements-20261205T130000Z-${sha.slice(0, 8)}`);
  mkdirSync(stationRoot);
  mkdirSync(outside);
  try {
    symlinkSync(outside, directory, 'junction');
  } catch {
    t.skip('junctions cannot be made here');
    return;
  }
  await assert.rejects(convertRequirements({ snapshotPath, stationRoot }),
    (error) => error instanceof ConvertRefusal && error.code === 'output-outside-root');
  assert.deepEqual(readdirSync(outside), []);
});

test('a NITraces link in the station root that leads to the output folder is refused before anything is written there, the target existing or not (#109)', async (t) => {
  const snapshotPath = fixture('public.json');
  const sha = createHash('sha256').update(readFileSync(snapshotPath)).digest('hex');
  for (const exists of [true, false]) {
    const label = exists ? 'an existing inbox target' : 'a dangling inbox link';
    const stationRoot = join(work.dir, `inbox-output-${exists ? 'existing' : 'dangling'}`);
    const directory = join(stationRoot, `requirements-20261205T130000Z-${sha.slice(0, 8)}`);
    const inbox = join(stationRoot, 'NITraces');
    mkdirSync(stationRoot);
    if (exists) mkdirSync(directory);
    try {
      symlinkSync(directory, inbox, 'junction');
    } catch {
      t.skip('junctions cannot be made here');
      return;
    }
    await assert.rejects(convertRequirements({ snapshotPath, stationRoot }), (error) => {
      assert.ok(error instanceof ConvertRefusal, String(error));
      assert.equal(error.code, 'root-in-run', error.message);
      assert.ok(error.message.includes(`the target of the trace inbox link ${inbox}`), error.message);
      return true;
    }, label);
    assert.deepEqual(exists ? readdirSync(directory) : existsSync(directory), exists ? [] : false, `${label}: nothing is written there`);
  }
});

test('a dangling NITraces link in the station root that leads to requirements.tdms or its staging file is refused before anything is written (#109)', async (t) => {
  const snapshotPath = fixture('public.json');
  const sha = createHash('sha256').update(readFileSync(snapshotPath)).digest('hex');
  for (const name of ['requirements.tdms', 'stage.tmp']) {
    const stationRoot = join(work.dir, `inbox-file-${name}`);
    const directory = join(stationRoot, `requirements-20261205T130000Z-${sha.slice(0, 8)}`);
    const inbox = join(stationRoot, 'NITraces');
    mkdirSync(stationRoot);
    try {
      symlinkSync(join(directory, name), inbox, 'junction');
    } catch {
      t.skip('junctions cannot be made here');
      return;
    }
    await assert.rejects(convertRequirements({ snapshotPath, stationRoot, stagingName: 'stage.tmp' }), (error) => {
      assert.ok(error instanceof ConvertRefusal, String(error));
      assert.equal(error.code, 'root-in-run', error.message);
      assert.ok(error.message.includes(`the target of the trace inbox link ${inbox}`), error.message);
      return true;
    }, name);
    assert.equal(existsSync(directory), false, `${name}: nothing is written there`);
  }
});

test('an output directory swapped before rename is refused without writing outside', async (t) => {
  const snapshotPath = fixture('public.json');
  const stationRoot = join(work.dir, 'swap-station');
  const outside = join(work.dir, 'swap-outside');
  mkdirSync(outside);
  let linked = false;
  const writeFs = {
    mkdir, rename, rm,
    async open(path, flags) {
      const handle = await open(path, flags);
      return {
        stat: (...args) => handle.stat(...args),
        writeFile: (...args) => handle.writeFile(...args),
        async close() {
          await handle.close();
          const directory = dirname(path);
          renameSync(directory, `${directory}-moved`);
          try {
            symlinkSync(outside, directory, 'junction');
            linked = true;
          } catch {}
        },
      };
    },
  };
  const outcome = await convertRequirements({ snapshotPath, stationRoot, writeFs }).then(() => null, (error) => error);
  if (!linked) {
    t.skip('junctions cannot be made here');
    return;
  }
  assert.ok(outcome instanceof ConvertRefusal && outcome.code === 'output-outside-root', String(outcome));
  assert.deepEqual(readdirSync(outside), []);
});

test('a replaced output directory inside the station root is refused before rename', async () => {
  const stationRoot = join(work.dir, 'replacement-station');
  const writeFs = {
    mkdir, rename, rm,
    async open(path, flags) {
      const handle = await open(path, flags);
      return {
        stat: (...args) => handle.stat(...args),
        writeFile: (...args) => handle.writeFile(...args),
        async close() {
          await handle.close();
          const directory = dirname(path);
          renameSync(directory, `${directory}-moved`);
          mkdirSync(directory);
        },
      };
    },
  };
  await assert.rejects(convertRequirements({ snapshotPath: fixture('public.json'), stationRoot, writeFs }),
    (error) => error instanceof ConvertRefusal && error.code === 'output-directory-changed');
});

test('a replaced staging file is refused and left untouched', async () => {
  const stationRoot = join(work.dir, 'replacement-staging');
  let staging;
  const writeFs = {
    mkdir, rename, rm,
    async open(path, flags) {
      staging = path;
      const handle = await open(path, flags);
      return {
        stat: (...args) => handle.stat(...args),
        writeFile: (...args) => handle.writeFile(...args),
        async close() {
          await handle.close();
          renameSync(path, `${path}-moved`);
          writeFileSync(path, 'foreign');
        },
      };
    },
  };
  await assert.rejects(convertRequirements({ snapshotPath: fixture('public.json'), stationRoot, writeFs }),
    (error) => error instanceof ConvertRefusal && error.code === 'staging-file-changed');
  assert.equal(readFileSync(staging, 'utf8'), 'foreign');
});

const refusalCases = [
  ['missing snapshot', (dir) => ['does-not-exist.json', '--station-root', join(dir, 'station')], 'does-not-exist.json: no such file'],
  ['oversized snapshot', (dir) => {
    const path = join(dir, 'large.json');
    writeFileSync(path, '');
    truncateSync(path, REQUIREMENTS_SNAPSHOT_MAX_BYTES + 1);
    return [path, '--station-root', join(dir, 'station')];
  }, 'snapshot exceeds'],
  ['invalid JSON', (dir) => {
    const path = join(dir, 'bad.json');
    writeFileSync(path, '{');
    return [path, '--station-root', join(dir, 'station')];
  }, 'snapshot is not valid JSON'],
  ['unknown schema', (dir) => {
    const path = join(dir, 'unknown.json');
    writeFileSync(path, JSON.stringify({ schema: 'ecosystem-requirements@2' }));
    return [path, '--station-root', join(dir, 'station')];
  }, '$.schema: expected ecosystem-requirements@1'],
  ['invalid snapshot', (dir) => {
    const path = join(dir, 'invalid.json');
    const snapshot = JSON.parse(readFileSync(fixture('public.json'), 'utf8'));
    snapshot.members[0].level = 'L9';
    writeFileSync(path, JSON.stringify(snapshot));
    return [path, '--station-root', join(dir, 'station')];
  }, '$.members[0].level: does not match ecosystem-requirements@1'],
];

for (const [label, argsFor, message] of refusalCases) {
  test(`refuses ${label} with one line and creates nothing under the station root`, () => {
    const dir = join(work.dir, `refusal-${label.replaceAll(' ', '-')}`);
    mkdirSync(dir, { recursive: true });
    const args = argsFor(dir);
    const stationRoot = args.at(-1);
    const result = runCli(args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assertOneLine(result.stderr);
    assert.match(result.stderr, new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(existsSync(stationRoot), false);
  });
}

test('missing --station-root is a one-line usage error with exit 2', () => {
  const result = runCli([fixture('public.json')]);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assertOneLine(result.stderr);
  assert.match(result.stderr, /usage: drs-requirements/);
});

test('npTDMS reads requirements.tdms as the test reader does', { skip: NP_TDMS_PYTHON === null && 'no Python with nptdms' }, async () => {
  for (const name of ['public.json', 'local-private-unread.json']) {
    const result = await convertRequirements({
      snapshotPath: fixture(name),
      stationRoot: join(work.dir, `nptdms-${name}`),
    });
    const other = spawnSync(NP_TDMS_PYTHON, ['-c', NP_TDMS_SCRIPT, result.tdmsPath], { encoding: 'utf8' });
    assert.equal(other.status, 0, other.stderr);
    const ours = readTdms(readFileSync(result.tdmsPath));
    const theirs = JSON.parse(other.stdout);
    assert.deepEqual(theirs.properties, ours.properties);
    assert.deepEqual(Object.keys(theirs.groups), [...ours.groups.keys()]);
    for (const [name, group] of ours.groups) {
      assert.deepEqual(theirs.groups[name].properties, group.properties, name);
      assert.deepEqual(theirs.groups[name].channels, Object.fromEntries([...group.channels].map(([key, channel]) => [key, channel.values])), name);
    }
  }
});

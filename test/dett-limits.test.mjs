// DRS-REQ-009.5 (part of T-009): the converter's DETT reader limits and their refusals (ADR-0003, decision 5).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NrbfError } from '../vendor/lba-dett/nrbf.mjs';
import { open, stat } from 'node:fs/promises';
import { DettLimitError, readDett, readDettFile } from '../src/dett.mjs';
import { TRACE_NAME, verifiedPublicTrace } from './lba-public-trace.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'bin', 'drs-convert.mjs');
const WORK = join(here, '.work');

after(() => rmSync(WORK, { recursive: true, force: true }));

function spy() {
  const calls = [];
  const reader = (bytes, limits) => {
    calls.push(limits);
    return { events: [] };
  };
  return { calls, reader };
}

function refusal(fn) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof DettLimitError, String(error));
    return error;
  }
  assert.fail('the reader did not refuse the trace');
}

function assertBothRemedies(message, option) {
  assert.match(message, /record the trace again with Maximum Events at most 1,000,000 \(ADR-0014\)/);
  assert.match(message, new RegExp(`pass ${option} with a higher limit`));
}

test('the reader gets maxInputBytes 256 MiB and maxRecords 8,000,000 by default', () => {
  const { calls, reader } = spy();
  readDett(Buffer.alloc(0), { reader });
  assert.deepEqual(calls, [{ maxInputBytes: 256 * 1024 * 1024, maxRecords: 8_000_000 }]);
});

test('--dett-max-mib and --dett-max-records set the two limits', () => {
  const { calls, reader } = spy();
  readDett(Buffer.alloc(0), { reader, dettMaxMib: 512, dettMaxRecords: 500 });
  assert.deepEqual(calls, [{ maxInputBytes: 512 * 1024 * 1024, maxRecords: 500 }]);
  assert.throws(() => readDett(Buffer.alloc(0), { reader, dettMaxRecords: 0 }), RangeError);
  assert.throws(() => readDett(Buffer.alloc(0), { reader, dettMaxMib: -1 }), RangeError);
});

test('--dett-max-records 500 refuses the public trace, naming the file, limit-records, the limit and both remedies', async () => {
  const { trace } = await verifiedPublicTrace();
  const error = refusal(() => readDett(trace, { file: TRACE_NAME, dettMaxRecords: 500 }));
  assert.equal(error.code, 'limit-records');
  assert.equal(error.limit, 500);
  assert.match(error.message, /^dett-1\.6\.7\.det: /);
  assert.match(error.message, /limit-records/);
  assert.match(error.message, /the limit is 500 records/);
  assertBothRemedies(error.message, '--dett-max-records');
});

test('a --dett-max-mib under the trace size refuses it with limit-input', async () => {
  const { trace } = await verifiedPublicTrace();
  const error = refusal(() => readDett(trace, { file: TRACE_NAME, dettMaxMib: 0.01 }));
  assert.equal(error.code, 'limit-input');
  assert.match(error.message, /^dett-1\.6\.7\.det: .*limit-input.*the limit is 0\.01 MiB/);
  assertBothRemedies(error.message, '--dett-max-mib');
});

test('other reader refusals pass through unchanged', () => {
  assert.throws(() => readDett(Buffer.from([0x00, 0x01]), { file: TRACE_NAME }), (error) => error instanceof NrbfError);
});

test('drs-convert --read-det: decodes the public trace, and refuses it with --dett-max-records 500', async () => {
  const { trace, expected } = await verifiedPublicTrace();
  mkdirSync(WORK, { recursive: true });
  const det = join(WORK, TRACE_NAME);
  writeFileSync(det, trace);

  const ok = spawnSync(process.execPath, [CLI, '--read-det', det], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const summary = JSON.parse(ok.stdout);
  assert.equal(summary.messageCount, expected.messageCount);
  assert.deepEqual(summary.countsByEventType, expected.countsByEventType);
  assert.doesNotMatch(ok.stdout, /localhost/);

  const refused = spawnSync(process.execPath, [CLI, '--read-det', det, '--dett-max-records', '500'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.ok(refused.stderr.includes(det), 'names the .det');
  assert.match(refused.stderr, /limit-records/);
  assert.match(refused.stderr, /the limit is 500 records/);
  assertBothRemedies(refused.stderr, '--dett-max-records');
});

test('drs-convert: usage errors exit 2, and converting a run is not implemented yet', () => {
  for (const args of [[], ['--read-det', 'x.det', '--dett-max-records', '0'], ['--read-det', 'x.det', '--dett-max-mib', 'lots'], ['--bogus']]) {
    const run = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.equal(run.status, 2, `${args.join(' ')}: ${run.stderr}`);
  }
  const run = spawnSync(process.execPath, [CLI, 'runDir', 'stationRoot', '--dett-max-mib', '512'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /not implemented/);
});

const KIB_AS_MIB = 1 / 1024;

function workFile(name, bytes) {
  mkdirSync(WORK, { recursive: true });
  const path = join(WORK, name);
  writeFileSync(path, Buffer.alloc(bytes, 0x5a));
  return path;
}

async function fileRefusal(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof DettLimitError, String(error));
    return error;
  }
  return assert.fail('the .det was not refused');
}

test('readDettFile refuses a .det over --dett-max-mib from its size, before opening or decoding it', async () => {
  const det = workFile('over-limit.det', 2048);
  const opened = [];
  const { calls, reader } = spy();
  const fs = { stat, open: async (...args) => { opened.push(args[0]); return open(...args); } };
  const error = await fileRefusal(readDettFile(det, { dettMaxMib: KIB_AS_MIB, reader, fs }));
  assert.deepEqual(opened, [], 'the file is never opened');
  assert.deepEqual(calls, [], 'the reader is never called');
  assert.equal(error.code, 'limit-input');
  assert.ok(error.message.startsWith(`${det}: `), 'names the .det');
  assert.match(error.message, /limit-input \(2048 bytes\); the limit is 0\.0009765625 MiB \(1024 bytes\)/);
  assertBothRemedies(error.message, '--dett-max-mib');
});

test('readDettFile refuses a .det that grows past the limit after its size was checked, reading at most limit + 1 bytes', async () => {
  const det = workFile('grows.det', 4096);
  const asked = [];
  const { calls, reader } = spy();
  const fs = {
    stat: async (path) => ({ ...(await stat(path)), size: 512 }),
    open: async (...args) => {
      const handle = await open(...args);
      return {
        read: (buffer, offset, length, position) => {
          asked.push(length);
          return handle.read(buffer, offset, length, position);
        },
        close: () => handle.close(),
      };
    },
  };
  const error = await fileRefusal(readDettFile(det, { dettMaxMib: KIB_AS_MIB, reader, fs }));
  assert.deepEqual(calls, [], 'the reader is never called');
  assert.equal(error.code, 'limit-input');
  assert.match(error.message, /the file grew while it was read/);
  assertBothRemedies(error.message, '--dett-max-mib');
  assert.ok(asked.reduce((a, b) => a + b, 0) <= 1025, `asked for ${asked} bytes`);
});

test('readDettFile reads a .det at exactly the limit', async () => {
  const det = workFile('at-limit.det', 1024);
  let seen = null;
  await readDettFile(det, { dettMaxMib: KIB_AS_MIB, reader: (bytes) => { seen = bytes.length; return {}; } });
  assert.equal(seen, 1024);
});

test('readDettFile reads the .det into one buffer of its size and decodes a view of it, with no second copy', async () => {
  const det = workFile('one-buffer.det', 3000);
  const targets = new Set();
  const fs = {
    stat,
    open: async (...args) => {
      const handle = await open(...args);
      return {
        read: (buffer, offset, length, position) => {
          if (length > 1) targets.add(buffer);
          return handle.read(buffer, offset, length, position);
        },
        close: () => handle.close(),
      };
    },
  };
  let seen = null;
  await readDettFile(det, { reader: (bytes) => { seen = bytes; return {}; }, fs });
  assert.equal(targets.size, 1, 'one read buffer');
  const [target] = targets;
  assert.equal(target.length, 3000, 'sized from stat');
  assert.equal(seen.length, 3000);
  assert.equal(seen.buffer, target.buffer, 'the reader gets a view of the read buffer');
  assert.equal(seen.byteOffset, target.byteOffset);
});

test('readDettFile reads all of a .det that is longer than stat said but within the limit', async () => {
  mkdirSync(WORK, { recursive: true });
  const det = join(WORK, 'longer.det');
  const content = Buffer.from(Array.from({ length: 3000 }, (_, k) => k % 251));
  writeFileSync(det, content);
  let seen = null;
  const fs = { stat: async (path) => ({ ...(await stat(path)), size: 100 }), open };
  await readDettFile(det, { reader: (bytes) => { seen = Buffer.from(bytes); return {}; }, fs });
  assert.ok(seen.equals(content));
});

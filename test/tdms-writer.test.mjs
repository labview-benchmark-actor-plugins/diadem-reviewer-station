// The TDMS 2.0 writer (src/tdms-writer.mjs), read back by the independent test reader (test/helpers/tdms-read.mjs).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeTdms, encodeTimestamp, objectPath, TdmsWriteError, unixMsToNs } from '../src/tdms-writer.mjs';
import { encodeJson } from './helpers/approvals.mjs';
import { readTdms, tdmsTimeToUnixNs } from './helpers/tdms-read.mjs';

const NS = 1_000_000_000n;

test('the lead-in: TDSm, ToC with metadata, new object list and raw data, version 4713, both offsets', () => {
  const bytes = encodeTdms({ groups: [{ name: 'G', channels: [{ name: 'C', type: 'int32', values: [1, 2] }] }] });
  assert.equal(bytes.toString('latin1', 0, 4), 'TDSm');
  assert.equal(bytes.readUInt32LE(4), 0b1110);
  assert.equal(bytes.readUInt32LE(8), 4713);
  assert.equal(Number(bytes.readBigUInt64LE(12)), bytes.length - 28);
  const rawOffset = Number(bytes.readBigUInt64LE(20));
  assert.deepEqual([bytes.readInt32LE(28 + rawOffset), bytes.readInt32LE(32 + rawOffset)], [1, 2]);
  const empty = encodeTdms({ properties: { name: 'no data' } });
  assert.equal(empty.readUInt32LE(4), 0b0110, 'no raw data flag without raw data');
});

test('every channel and property type round-trips', () => {
  const t = 1_700_000_000_123_456_789n;
  const file = {
    properties: { name: 'round trip', ok: true, big: 2n ** 40n, ratio: 0.1, when: { type: 'timestamp', value: t }, n32: { type: 'int32', value: -5 }, u32: { type: 'uint32', value: 4_000_000_000 } },
    groups: [
      {
        name: 'Group',
        properties: { note: 'ünïcödé ✓', missing: Number.NaN },
        channels: [
          { name: 'F', type: 'float64', values: [0, -1.5, 1e-7, Number.NaN, Number.POSITIVE_INFINITY] },
          { name: 'I32', type: 'int32', values: [-(2 ** 31), 0, 2 ** 31 - 1] },
          { name: 'U32', type: 'uint32', values: [0, 2 ** 32 - 1] },
          { name: 'I64', type: 'int64', values: [-(2n ** 63n), 0, 2n ** 63n - 1n, Number.MAX_SAFE_INTEGER] },
          { name: 'T', type: 'timestamp', values: [t, 0n, -1n, -2_082_844_800n * NS] },
          { name: 'S', type: 'string', values: ['', 'a', 'ünï ✓', '', 'line\nbreak'], properties: { unit_string: 's' } },
        ],
      },
    ],
  };
  const read = readTdms(encodeTdms(file));
  assert.equal(read.version, 4713);
  assert.equal(read.segments, 1);
  assert.equal(read.properties.name, 'round trip');
  assert.equal(read.properties.ok, true);
  assert.equal(read.properties.big, 2n ** 40n);
  assert.equal(read.properties.ratio, 0.1);
  assert.equal(tdmsTimeToUnixNs(read.properties.when), t);
  assert.equal(read.properties.n32, -5);
  assert.equal(read.properties.u32, 4_000_000_000);
  const group = read.groups.get('Group');
  assert.equal(group.properties.note, 'ünïcödé ✓');
  assert.ok(Number.isNaN(group.properties.missing));
  const values = (name) => group.channels.get(name).values;
  assert.deepEqual(values('F'), [0, -1.5, 1e-7, Number.NaN, Number.POSITIVE_INFINITY]);
  assert.deepEqual(values('I32'), [-(2 ** 31), 0, 2 ** 31 - 1]);
  assert.deepEqual(values('U32'), [0, 2 ** 32 - 1]);
  assert.deepEqual(values('I64'), [-(2n ** 63n), 0n, 2n ** 63n - 1n, BigInt(Number.MAX_SAFE_INTEGER)]);
  assert.deepEqual(values('T').map(tdmsTimeToUnixNs), [t, 0n, -1n, -2_082_844_800n * NS]);
  assert.deepEqual(values('S'), ['', 'a', 'ünï ✓', '', 'line\nbreak']);
  assert.equal(group.channels.get('S').properties.unit_string, 's');
  assert.deepEqual([...group.channels.keys()], ['F', 'I32', 'U32', 'I64', 'T', 'S']);
});

test('property types distinguish equal values on the file, group and channel', () => {
  const read = (type) => readTdms(encodeTdms({
    properties: { value: { type, value: 1 } },
    groups: [{
      name: 'G',
      properties: { value: { type, value: 1 } },
      channels: [{ name: 'C', type: 'int32', values: [1], properties: { value: { type, value: 1 } } }],
    }],
  }));
  const integer = read('int32');
  const floating = read('float64');
  for (const [a, b] of [
    [integer, floating],
    [integer.groups.get('G'), floating.groups.get('G')],
    [integer.groups.get('G').channels.get('C'), floating.groups.get('G').channels.get('C')],
  ]) {
    assert.deepEqual(a.properties, b.properties);
    assert.deepEqual(a.propertyTypes, { value: 'int32' });
    assert.deepEqual(b.propertyTypes, { value: 'float64' });
    assert.notEqual(encodeJson(a), encodeJson(b));
  }
});

test('property values and types are both updated across segments', () => {
  const segment = (type, value, extra = {}) => encodeTdms({
    properties: { value: { type, value }, ...extra },
    groups: [{
      name: 'G',
      properties: { value: { type, value }, ...extra },
      channels: [{ name: 'C', type: 'int32', values: [], properties: { value: { type, value }, ...extra } }],
    }],
  });
  const read = readTdms(Buffer.concat([segment('int32', 1, { retained: 'yes' }), segment('float64', 1)]));
  assert.equal(read.segments, 2);
  for (const object of [read, read.groups.get('G'), read.groups.get('G').channels.get('C')]) {
    assert.deepEqual(object.properties, { value: 1, retained: 'yes' });
    assert.deepEqual(object.propertyTypes, { value: 'float64', retained: 'string' });
  }
});

test('a timestamp is i64 seconds since 1904-01-01 UTC and u64 fractions of 2^-64 s', () => {
  const at = encodeTimestamp(500_000_000n);
  assert.equal(at.readBigInt64LE(8), 2_082_844_800n);
  assert.equal(at.readBigUInt64LE(0), 1n << 63n);
  const epoch1904 = encodeTimestamp(-2_082_844_800n * NS);
  assert.deepEqual([epoch1904.readBigInt64LE(8), epoch1904.readBigUInt64LE(0)], [0n, 0n]);
  const before1904 = encodeTimestamp(-2_082_844_800n * NS - 250_000_000n);
  assert.deepEqual([before1904.readBigInt64LE(8), before1904.readBigUInt64LE(0)], [-1n, 3n << 62n]);
  assert.equal(unixMsToNs(1931246813000.5), 1_931_246_813_000_500_000n);
  assert.equal(unixMsToNs(-0.25), -250_000n);
});

test('string channels: the offsets array holds each string end, then the UTF-8 bytes', () => {
  const bytes = encodeTdms({ groups: [{ name: 'G', channels: [{ name: 'S', type: 'string', values: ['ab', '', 'ü'] }] }] });
  const raw = bytes.subarray(28 + Number(bytes.readBigUInt64LE(20)));
  assert.deepEqual([raw.readUInt32LE(0), raw.readUInt32LE(4), raw.readUInt32LE(8)], [2, 2, 4]);
  assert.equal(raw.subarray(12).toString('utf8'), 'abü');
});

test('object paths quote names and double a quote inside one; slashes stay inside the quotes', () => {
  assert.equal(objectPath(), '/');
  assert.equal(objectPath("it's"), "/'it''s'");
  assert.equal(objectPath('a/b', "c'd"), "/'a/b'/'c''d'");
  const read = readTdms(encodeTdms({ groups: [{ name: "it's/g", channels: [{ name: "o'ne", type: 'float64', values: [1] }] }] }));
  assert.deepEqual(read.groups.get("it's/g").channels.get("o'ne").values, [1]);
});

test('empty groups and empty channels are written and read back', () => {
  const read = readTdms(encodeTdms({ groups: [{ name: 'Empty' }, { name: 'G', channels: [{ name: 'T', type: 'timestamp', values: [] }, { name: 'S', type: 'string', values: [] }] }] }));
  assert.equal(read.groups.get('Empty').channels.size, 0);
  assert.deepEqual(read.groups.get('G').channels.get('T').values, []);
  assert.equal(read.groups.get('G').channels.get('S').type, 'string');
});

test('the writer refuses what it cannot write exactly', () => {
  const one = (channel) => () => encodeTdms({ groups: [{ name: 'G', channels: [channel] }] });
  assert.throws(one({ name: 'C', type: 'int32', values: [2 ** 31] }), TdmsWriteError);
  assert.throws(one({ name: 'C', type: 'int32', values: [1.5] }), TdmsWriteError);
  assert.throws(one({ name: 'C', type: 'uint32', values: [-1] }), TdmsWriteError);
  assert.throws(one({ name: 'C', type: 'int64', values: [2 ** 60] }), TdmsWriteError);
  assert.throws(one({ name: 'C', type: 'timestamp', values: [1] }), TdmsWriteError);
  assert.throws(one({ name: 'C', type: 'string', values: [1] }), TdmsWriteError);
  assert.throws(one({ name: 'C', type: 'complex', values: [] }), TdmsWriteError);
  assert.throws(() => encodeTdms({ groups: [{ name: 'G' }, { name: 'G' }] }), TdmsWriteError);
  assert.throws(() => encodeTdms({ properties: { x: undefined } }), TdmsWriteError);
  assert.throws(() => encodeTdms({ properties: { x: { type: 'nope', value: 1 } } }), TdmsWriteError);
  assert.throws(() => unixMsToNs(Number.NaN), TdmsWriteError);
  assert.throws(one({ name: 'C', type: 'int32', values: new Float64Array(2) }), TdmsWriteError);
  assert.throws(one({ name: 'C', type: 'string', values: new Int32Array(2) }), TdmsWriteError);
});

test('typed arrays are written as the same values as plain arrays', () => {
  const file = (float, int) => ({ groups: [{ name: 'G', channels: [{ name: 'F', type: 'float64', values: float }, { name: 'I', type: 'int32', values: int }] }] });
  const float = [1.5, Number.NaN, -0.1, 2 ** 60];
  const int = [0, -1, 2 ** 31 - 1, 7];
  const typed = encodeTdms(file(Float64Array.from(float), Int32Array.from(int)));
  assert.deepEqual(typed, encodeTdms(file(float, int)));
  const read = readTdms(typed);
  assert.deepEqual(read.groups.get('G').channels.get('I').values, int);
  assert.deepEqual(read.groups.get('G').channels.get('F').values, float);
});

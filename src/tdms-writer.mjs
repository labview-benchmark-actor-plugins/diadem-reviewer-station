// A TDMS 2.0 writer in plain Node.js, after NI's public description of the format ("TDMS File Format Internal
// Structure"): one segment, lead-in tag `TDSm`, version 4713, little-endian, non-interleaved raw data.
//
// The file is a root, groups and channels. Each object has properties; each channel has one data type and values.
//   - Channel types: float64, int32, uint32, int64, timestamp, string. A numeric channel's values may be a plain array
//     or the matching typed array (Float64Array, Int32Array, Uint32Array, BigInt64Array).
//   - Property types: string, int32, uint32, int64, float64, bool, timestamp.
//   - A timestamp is a BigInt of nanoseconds since 1970-01-01 UTC (see unixMsToNs, unixUsToNs); in the file it is
//     an i64 of seconds since 1904-01-01 UTC and a u64 of 2^-64 s fractions, fractions first.
//   - A property value is typed by its JavaScript type (string, boolean as bool, bigint as int64, number as float64,
//     Date as timestamp) or explicitly as { type, value }.

export const TDMS_VERSION = 4713;
export const TDMS_LEAD_IN_BYTES = 28;
export const TOC_META_DATA = 1 << 1;
export const TOC_NEW_OBJ_LIST = 1 << 2;
export const TOC_RAW_DATA = 1 << 3;
export const NO_RAW_DATA = 0xffffffff;
/** Seconds from 1904-01-01 UTC, TDMS's epoch, to 1970-01-01 UTC. */
export const TDMS_EPOCH_OFFSET_S = 2_082_844_800n;

const NS_PER_S = 1_000_000_000n;
const TWO_64 = 1n << 64n;

/** TDMS data type codes (tdsDataType) and value sizes in bytes; a string has no fixed size. */
export const TDMS_TYPES = Object.freeze({
  int32: { code: 0x03, size: 4 },
  int64: { code: 0x04, size: 8 },
  uint32: { code: 0x07, size: 4 },
  float64: { code: 0x0a, size: 8 },
  string: { code: 0x20, size: null },
  bool: { code: 0x21, size: 1 },
  timestamp: { code: 0x44, size: 16 },
});
const CHANNEL_TYPES = new Set(['float64', 'int32', 'uint32', 'int64', 'timestamp', 'string']);
const PROPERTY_TYPES = new Set(['string', 'int32', 'uint32', 'int64', 'float64', 'bool', 'timestamp']);
/** The typed arrays a channel's values may also be given as, for large numeric channels. */
const TYPED_VIEWS = Object.freeze({ float64: Float64Array, int32: Int32Array, uint32: Uint32Array, int64: BigInt64Array });
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export class TdmsWriteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TdmsWriteError';
  }
}

/** Unix milliseconds (a finite number, fractions allowed) as BigInt Unix nanoseconds, rounded to the nanosecond. */
export function unixMsToNs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new TdmsWriteError(`a time of ${ms} ms is not a finite number`);
  const whole = Math.floor(ms);
  let fractionNs = Math.round((ms - whole) * 1e6);
  let wholeMs = BigInt(whole);
  if (fractionNs >= 1_000_000) {
    wholeMs += 1n;
    fractionNs -= 1_000_000;
  }
  return wholeMs * 1_000_000n + BigInt(fractionNs);
}

/** Unix microseconds (a BigInt, as the DETT reader gives them) as BigInt Unix nanoseconds, exactly. */
export function unixUsToNs(us) {
  if (typeof us !== 'bigint') throw new TdmsWriteError('Unix microseconds must be a BigInt');
  return us * 1000n;
}

/** The 16 bytes of a TDMS timestamp for BigInt Unix nanoseconds: u64 fractions of 2^-64 s, then i64 seconds since 1904. */
export function encodeTimestamp(unixNs, target = Buffer.alloc(16), offset = 0) {
  if (typeof unixNs !== 'bigint') throw new TdmsWriteError('a timestamp must be a BigInt of Unix nanoseconds');
  const ns = unixNs + TDMS_EPOCH_OFFSET_S * NS_PER_S;
  let seconds = ns / NS_PER_S;
  let remainder = ns % NS_PER_S;
  if (remainder < 0n) {
    seconds -= 1n;
    remainder += NS_PER_S;
  }
  target.writeBigUInt64LE((remainder * TWO_64) / NS_PER_S, offset);
  target.writeBigInt64LE(seconds, offset + 8);
  return target;
}

function u32(value) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
}

function u64(value) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

function text(value) {
  const body = Buffer.from(value, 'utf8');
  return Buffer.concat([u32(body.length), body]);
}

/** The TDMS path of a group or channel: names in single quotes, a quote inside a name doubled. */
export function objectPath(group, channel) {
  const quote = (name) => `'${name.replaceAll("'", "''")}'`;
  if (group === undefined) return '/';
  return channel === undefined ? `/${quote(group)}` : `/${quote(group)}/${quote(channel)}`;
}

function checkInteger(value, type, where) {
  if (type === 'int64') {
    const big = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : null;
    if (big === null || big < -(1n << 63n) || big >= 1n << 63n) throw new TdmsWriteError(`${where}: ${value} is not an int64`);
    return big;
  }
  const [min, max] = type === 'int32' ? [-(2 ** 31), 2 ** 31 - 1] : [0, 2 ** 32 - 1];
  if (!Number.isInteger(value) || value < min || value > max) throw new TdmsWriteError(`${where}: ${value} is not a ${type}`);
  return value;
}

function encodeScalar(type, value, where) {
  switch (type) {
    case 'int32': {
      const b = Buffer.alloc(4);
      b.writeInt32LE(checkInteger(value, type, where));
      return b;
    }
    case 'uint32':
      return u32(checkInteger(value, type, where));
    case 'int64': {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(checkInteger(value, type, where));
      return b;
    }
    case 'float64': {
      if (typeof value !== 'number') throw new TdmsWriteError(`${where}: ${String(value)} is not a number`);
      const b = Buffer.alloc(8);
      b.writeDoubleLE(value);
      return b;
    }
    case 'bool':
      if (typeof value !== 'boolean') throw new TdmsWriteError(`${where}: ${String(value)} is not a boolean`);
      return Buffer.from([value ? 1 : 0]);
    case 'timestamp':
      if (typeof value !== 'bigint') throw new TdmsWriteError(`${where}: a timestamp must be a BigInt of Unix nanoseconds`);
      return encodeTimestamp(value);
    case 'string':
      if (typeof value !== 'string') throw new TdmsWriteError(`${where}: ${String(value)} is not a string`);
      return text(value);
    default:
      throw new TdmsWriteError(`${where}: unknown type ${type}`);
  }
}

function typedProperty(value, where) {
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    if (!PROPERTY_TYPES.has(value.type)) throw new TdmsWriteError(`${where}: unknown property type ${value.type}`);
    return { type: value.type, value: value.value };
  }
  if (typeof value === 'string') return { type: 'string', value };
  if (typeof value === 'boolean') return { type: 'bool', value };
  if (typeof value === 'bigint') return { type: 'int64', value };
  if (typeof value === 'number') return { type: 'float64', value };
  if (value instanceof Date) return { type: 'timestamp', value: unixMsToNs(value.getTime()) };
  throw new TdmsWriteError(`${where}: a property of type ${typeof value} cannot be written`);
}

function encodeProperties(properties = {}, where) {
  const entries = Object.entries(properties);
  const parts = [u32(entries.length)];
  for (const [name, raw] of entries) {
    const { type, value } = typedProperty(raw, `${where} property ${name}`);
    parts.push(text(name), u32(TDMS_TYPES[type].code), encodeScalar(type, value, `${where} property ${name}`));
  }
  return Buffer.concat(parts);
}

function encodeChannelData(channel, where) {
  const { type, values } = channel;
  if (ArrayBuffer.isView(values)) {
    const view = TYPED_VIEWS[type];
    if (view === undefined || !(values instanceof view)) throw new TdmsWriteError(`${where}: a ${values.constructor.name} cannot hold ${type} values`);
    // A typed array's bytes are the file's little-endian values as they are on a little-endian host.
    if (LITTLE_ENDIAN) return Buffer.from(values.buffer, values.byteOffset, values.byteLength);
  }
  if (type === 'string') {
    const bodies = values.map((v, i) => {
      if (typeof v !== 'string') throw new TdmsWriteError(`${where}[${i}]: ${String(v)} is not a string`);
      return Buffer.from(v, 'utf8');
    });
    // The offsets array holds each string's end, from the start of the string data.
    const offsets = Buffer.alloc(4 * bodies.length);
    let end = 0;
    bodies.forEach((body, i) => {
      end += body.length;
      if (end > 0xffffffff) throw new TdmsWriteError(`${where}: the string data is over 4 GiB`);
      offsets.writeUInt32LE(end, 4 * i);
    });
    return Buffer.concat([offsets, ...bodies]);
  }
  const { size } = TDMS_TYPES[type];
  const data = Buffer.alloc(size * values.length);
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    const at = size * i;
    switch (type) {
      case 'float64':
        if (typeof value !== 'number') throw new TdmsWriteError(`${where}[${i}]: ${String(value)} is not a number`);
        data.writeDoubleLE(value, at);
        break;
      case 'int32':
        data.writeInt32LE(checkInteger(value, type, `${where}[${i}]`), at);
        break;
      case 'uint32':
        data.writeUInt32LE(checkInteger(value, type, `${where}[${i}]`), at);
        break;
      case 'int64':
        data.writeBigInt64LE(checkInteger(value, type, `${where}[${i}]`), at);
        break;
      case 'timestamp':
        if (typeof value !== 'bigint') throw new TdmsWriteError(`${where}[${i}]: a timestamp must be a BigInt of Unix nanoseconds`);
        encodeTimestamp(value, data, at);
        break;
      default:
        throw new TdmsWriteError(`${where}: unknown channel type ${type}`);
    }
  }
  return data;
}

function rawDataIndex(channel, data) {
  const code = u32(TDMS_TYPES[channel.type].code);
  if (channel.type === 'string') {
    return Buffer.concat([u32(28), code, u32(1), u64(channel.values.length), u64(data.length)]);
  }
  return Buffer.concat([u32(20), code, u32(1), u64(channel.values.length)]);
}

/**
 * Encode a TDMS file as one segment.
 *
 * @param {{ properties?: object, groups: Array<{ name: string, properties?: object,
 *   channels?: Array<{ name: string, type: string, values: Array, properties?: object }> }> }} file
 * @returns {Buffer}
 */
export function encodeTdms({ properties = {}, groups = [] }) {
  const objects = [{ path: objectPath(), properties, where: 'root' }];
  const groupNames = new Set();
  for (const group of groups) {
    if (typeof group.name !== 'string' || group.name === '') throw new TdmsWriteError('a group needs a name');
    if (groupNames.has(group.name)) throw new TdmsWriteError(`two groups are named ${group.name}`);
    groupNames.add(group.name);
    objects.push({ path: objectPath(group.name), properties: group.properties, where: `group ${group.name}` });
    const channelNames = new Set();
    for (const channel of group.channels ?? []) {
      const where = `channel ${group.name}/${channel.name}`;
      if (typeof channel.name !== 'string' || channel.name === '') throw new TdmsWriteError(`a channel of ${group.name} needs a name`);
      if (channelNames.has(channel.name)) throw new TdmsWriteError(`two channels of ${group.name} are named ${channel.name}`);
      channelNames.add(channel.name);
      if (!CHANNEL_TYPES.has(channel.type)) throw new TdmsWriteError(`${where}: unknown channel type ${channel.type}`);
      if (!Array.isArray(channel.values) && !ArrayBuffer.isView(channel.values)) throw new TdmsWriteError(`${where}: values must be an array or a typed array`);
      objects.push({ path: objectPath(group.name, channel.name), properties: channel.properties, where, channel, data: encodeChannelData(channel, where) });
    }
  }
  const metadataParts = [u32(objects.length)];
  const rawParts = [];
  for (const object of objects) {
    metadataParts.push(text(object.path));
    if (object.channel === undefined) {
      metadataParts.push(u32(NO_RAW_DATA));
    } else {
      metadataParts.push(rawDataIndex(object.channel, object.data));
      rawParts.push(object.data);
    }
    metadataParts.push(encodeProperties(object.properties, object.where));
  }
  const metadata = Buffer.concat(metadataParts);
  const raw = Buffer.concat(rawParts);
  const leadIn = Buffer.alloc(TDMS_LEAD_IN_BYTES);
  leadIn.write('TDSm', 0, 'latin1');
  leadIn.writeUInt32LE(TOC_META_DATA | TOC_NEW_OBJ_LIST | (raw.length > 0 ? TOC_RAW_DATA : 0), 4);
  leadIn.writeUInt32LE(TDMS_VERSION, 8);
  leadIn.writeBigUInt64LE(BigInt(metadata.length + raw.length), 12);
  leadIn.writeBigUInt64LE(BigInt(metadata.length), 20);
  return Buffer.concat([leadIn, metadata, raw]);
}

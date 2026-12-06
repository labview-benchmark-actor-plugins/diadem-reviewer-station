// A TDMS reader shared by the stub agent and tests, written from NI's public description of the format ("TDMS File
// Format Internal Structure"). It shares no code with the writer and reads with a DataView.
// It reads every segment of a little-endian, non-interleaved file whose segments each carry a new object list, which
// is what the station writes, and refuses anything else.
//
// readTdms(bytes) gives { version, segments, properties, propertyTypes, groups }, where groups is a Map of name to
// { properties, propertyTypes, channels: Map of name to { type, properties, propertyTypes, values } }.
// propertyTypes maps property names to their TDMS type without changing the property values. A timestamp is
// { seconds, fraction } (i64 seconds since 1904-01-01 UTC, u64 fractions of 2^-64 s).

const TYPE_NAMES = {
  1: 'int8', 2: 'int16', 3: 'int32', 4: 'int64', 5: 'uint8', 6: 'uint16', 7: 'uint32', 8: 'uint64',
  9: 'float32', 10: 'float64', 32: 'string', 33: 'bool', 68: 'timestamp',
};
const FIXED_SIZES = { int8: 1, int16: 2, int32: 4, int64: 8, uint8: 1, uint16: 2, uint32: 4, uint64: 8, float32: 4, float64: 8, bool: 1, timestamp: 16 };
const UNIX_EPOCH_IN_TDMS_S = 2082844800;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export class TdmsReadError extends Error {}

class Cursor {
  constructor(bytes, start, end) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.bytes = bytes;
    this.at = start;
    this.end = end;
  }

  need(n) {
    if (!Number.isSafeInteger(n) || n < 0 || this.at + n > this.end || this.at + n > this.bytes.length) {
      throw new TdmsReadError(`read past the end at byte ${this.at}`);
    }
  }

  u8() { this.need(1); return this.view.getUint8(this.at++); }
  u32() { this.need(4); const v = this.view.getUint32(this.at, true); this.at += 4; return v; }
  u64() { this.need(8); const v = this.view.getBigUint64(this.at, true); this.at += 8; return v; }

  string() {
    const length = this.u32();
    this.need(length);
    const s = utf8.decode(this.bytes.subarray(this.at, this.at + length));
    this.at += length;
    return s;
  }

  scalar(type) {
    if (type === 'string') return this.string();
    const size = FIXED_SIZES[type];
    this.need(size);
    const v = this.view;
    const at = this.at;
    this.at += size;
    switch (type) {
      case 'int8': return v.getInt8(at);
      case 'int16': return v.getInt16(at, true);
      case 'int32': return v.getInt32(at, true);
      case 'int64': return v.getBigInt64(at, true);
      case 'uint8': return v.getUint8(at);
      case 'uint16': return v.getUint16(at, true);
      case 'uint32': return v.getUint32(at, true);
      case 'uint64': return v.getBigUint64(at, true);
      case 'float32': return v.getFloat32(at, true);
      case 'float64': return v.getFloat64(at, true);
      case 'bool': return v.getUint8(at) !== 0;
      case 'timestamp': return { fraction: v.getBigUint64(at, true), seconds: v.getBigInt64(at + 8, true) };
      default: throw new TdmsReadError(`no reader for ${type}`);
    }
  }
}

function typeName(code) {
  const name = TYPE_NAMES[code];
  if (name === undefined) throw new TdmsReadError(`unknown data type 0x${code.toString(16)}`);
  return name;
}

/** Split a TDMS object path into [] (root), [group] or [group, channel]. */
export function splitPath(path) {
  if (path === '/') return [];
  const names = [];
  let i = 0;
  while (i < path.length) {
    if (path[i] !== '/' || path[i + 1] !== "'") throw new TdmsReadError(`bad object path ${path}`);
    i += 2;
    let name = '';
    for (;;) {
      if (i >= path.length) throw new TdmsReadError(`unterminated name in ${path}`);
      if (path[i] === "'") {
        if (path[i + 1] === "'") { name += "'"; i += 2; continue; }
        i += 1;
        break;
      }
      name += path[i];
      i += 1;
    }
    names.push(name);
  }
  if (names.length > 2) throw new TdmsReadError(`object path ${path} is deeper than a channel`);
  return names;
}

/** Read a whole TDMS file. */
export function readTdms(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length === 0) throw new TdmsReadError('empty TDMS file');
  const file = { version: null, toc: null, segments: 0, properties: {}, propertyTypes: {}, groups: new Map() };
  const group = (name) => {
    if (!file.groups.has(name)) file.groups.set(name, { properties: {}, propertyTypes: {}, channels: new Map() });
    return file.groups.get(name);
  };
  let segmentStart = 0;
  while (segmentStart < bytes.length) {
    const lead = new Cursor(bytes, segmentStart, segmentStart + 28);
    const tag = String.fromCharCode(lead.u8(), lead.u8(), lead.u8(), lead.u8());
    if (tag !== 'TDSm') throw new TdmsReadError(`segment at ${segmentStart} starts with ${JSON.stringify(tag)}, not TDSm`);
    const toc = lead.u32();
    const version = lead.u32();
    const nextOffset = Number(lead.u64());
    const rawOffset = Number(lead.u64());
    if (version !== 4713 || !Number.isSafeInteger(nextOffset) || !Number.isSafeInteger(rawOffset)) {
      throw new TdmsReadError('unsupported version or segment offsets');
    }
    if (toc & (1 << 5)) throw new TdmsReadError('interleaved data is not read');
    if (toc & (1 << 6)) throw new TdmsReadError('big-endian data is not read');
    if (toc & (1 << 7)) throw new TdmsReadError('DAQmx raw data is not read');
    if (!(toc & (1 << 1)) || !(toc & (1 << 2))) throw new TdmsReadError('a segment without a new object list is not read');
    file.version = version;
    file.toc = toc;
    const metaStart = segmentStart + 28;
    const segmentEnd = metaStart + nextOffset;
    if (segmentEnd > bytes.length || rawOffset > nextOffset) throw new TdmsReadError('the lead-in offsets run past the file');
    const meta = new Cursor(bytes, metaStart, metaStart + rawOffset);
    const count = meta.u32();
    const withData = [];
    for (let k = 0; k < count; k += 1) {
      const path = meta.string();
      const names = splitPath(path);
      const indexLength = meta.u32();
      let index = null;
      if (indexLength === 0) {
        throw new TdmsReadError(`${path}: a raw data index "as before" is not read`);
      } else if (indexLength !== 0xffffffff) {
        const type = typeName(meta.u32());
        const dimension = meta.u32();
        if (dimension !== 1) throw new TdmsReadError(`${path}: array dimension ${dimension}`);
        const values = Number(meta.u64());
        const totalBytes = type === 'string' ? Number(meta.u64()) : values * FIXED_SIZES[type];
        if (indexLength !== (type === 'string' ? 28 : 20)) throw new TdmsReadError(`${path}: raw data index of ${indexLength} bytes`);
        index = { type, values, totalBytes };
      }
      const properties = {};
      const propertyTypes = {};
      const propertyCount = meta.u32();
      for (let p = 0; p < propertyCount; p += 1) {
        const name = meta.string();
        const type = typeName(meta.u32());
        properties[name] = meta.scalar(type);
        propertyTypes[name] = type;
      }
      let target;
      if (names.length === 0) target = file;
      else if (names.length === 1) target = group(names[0]);
      else {
        const g = group(names[0]);
        if (!g.channels.has(names[1])) g.channels.set(names[1], { type: null, properties: {}, propertyTypes: {}, values: [] });
        target = g.channels.get(names[1]);
      }
      Object.assign(target.properties, properties);
      Object.assign(target.propertyTypes, propertyTypes);
      if (index !== null) {
        if (names.length !== 2) throw new TdmsReadError(`${path}: raw data on a root or group`);
        if (target.type !== null && target.type !== index.type) throw new TdmsReadError(`${path}: type changes between segments`);
        target.type = index.type;
        withData.push({ channel: target, ...index });
      }
    }
    if (meta.at !== meta.end) throw new TdmsReadError(`metadata ends at ${meta.at}, the lead-in says ${meta.end}`);
    const raw = new Cursor(bytes, metaStart + rawOffset, segmentEnd);
    for (const { channel, type, values, totalBytes } of withData) {
      const start = raw.at;
      if (type === 'string') {
        const ends = [];
        for (let i = 0; i < values; i += 1) ends.push(raw.u32());
        const base = raw.at;
        let previous = 0;
        for (const end of ends) {
          if (end < previous) throw new TdmsReadError('string offsets go back');
          raw.need(end - (raw.at - base));
          channel.values.push(utf8.decode(bytes.subarray(base + previous, base + end)));
          previous = end;
        }
        raw.at = base + previous;
      } else {
        for (let i = 0; i < values; i += 1) channel.values.push(raw.scalar(type));
      }
      if (raw.at - start !== totalBytes) throw new TdmsReadError('a channel\'s raw data does not match its index');
    }
    if (raw.at !== segmentEnd) throw new TdmsReadError(`raw data ends at ${raw.at}, the segment at ${segmentEnd}`);
    file.segments += 1;
    segmentStart = segmentEnd;
  }
  return file;
}

/** A TDMS timestamp as Unix seconds (a number, to about 0.2 µs for present-day times). */
export function tdmsTimeToUnixSeconds({ seconds, fraction }) {
  return Number(seconds) - UNIX_EPOCH_IN_TDMS_S + Number(fraction) / 2 ** 64;
}

/** A TDMS timestamp as Unix nanoseconds (a BigInt), rounded to the nearest nanosecond. */
export function tdmsTimeToUnixNs({ seconds, fraction }) {
  return (seconds - BigInt(UNIX_EPOCH_IN_TDMS_S)) * 1_000_000_000n + (fraction * 1_000_000_000n + (1n << 63n)) / (1n << 64n);
}

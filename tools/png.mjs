// A dependency-free PNG decoder for A6 (tools/native-evidence.mjs): non-interlaced PNG of every standard colour
// type and bit depth, returned as 8-bit RGBA. 16-bit samples keep their high byte.

import { crc32, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
export const MAX_PIXELS = 64 * 1024 * 1024;

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decode a PNG buffer to `{ width, height, rgba }`; throws on anything it cannot decode exactly. */
export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || !buffer.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('not a PNG file');
  }
  let offset = 8;
  let header = null;
  let palette = null;
  let transparency = null;
  const data = [];
  let ended = false;
  while (!ended) {
    if (offset + 12 > buffer.length) throw new Error('PNG ends before its IEND chunk');
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || offset + 12 + length > buffer.length) throw new Error('PNG chunk is malformed');
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (crc32(buffer.subarray(offset + 4, offset + 8 + length)) !== buffer.readUInt32BE(offset + 8 + length)) {
      throw new Error(`PNG chunk ${type} fails its CRC`);
    }
    offset += 12 + length;
    if (!header && type !== 'IHDR') throw new Error('PNG does not start with IHDR');
    if (type === 'IHDR') {
      if (header || length !== 13) throw new Error('PNG has a malformed IHDR');
      header = {
        width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], colorType: body[9],
        compression: body[10], filter: body[11], interlace: body[12],
      };
    } else if (type === 'PLTE') {
      if (length % 3 || length === 0 || length > 768) throw new Error('PNG has a malformed PLTE');
      palette = body;
    } else if (type === 'tRNS') {
      transparency = body;
    } else if (type === 'IDAT') {
      data.push(body);
    } else if (type === 'IEND') {
      ended = true;
    } else if (type.charCodeAt(0) < 0x61) {
      throw new Error(`PNG has an unknown critical chunk ${type}`);
    }
  }
  const { width, height, depth, colorType } = header;
  if (!(colorType in DEPTHS) || !DEPTHS[colorType].includes(depth)) {
    throw new Error(`PNG colour type ${colorType} with bit depth ${depth} is not valid`);
  }
  if (header.compression !== 0 || header.filter !== 0) throw new Error('PNG uses an unknown compression or filter method');
  if (header.interlace !== 0) throw new Error('interlaced PNG is not supported; save the image without interlacing');
  if (width === 0 || height === 0 || width * height > MAX_PIXELS) throw new Error(`PNG size ${width}x${height} is out of range`);
  if (colorType === 3 && !palette) throw new Error('palette PNG has no PLTE chunk');
  if (data.length === 0) throw new Error('PNG has no image data');

  const bitsPerPixel = CHANNELS[colorType] * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, bitsPerPixel >> 3);
  let raw;
  try {
    raw = inflateSync(Buffer.concat(data), { maxOutputLength: (stride + 1) * height + 1 });
  } catch (error) {
    throw new Error(`PNG image data does not inflate: ${error.message}`);
  }
  if (raw.length !== (stride + 1) * height) throw new Error('PNG image data has the wrong length');

  const rows = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = y * stride;
    const prev = out - stride;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? rows[out + x - bpp] : 0;
      const b = y > 0 ? rows[prev + x] : 0;
      const c = x >= bpp && y > 0 ? rows[prev + x - bpp] : 0;
      let value;
      switch (filter) {
        case 0: value = line[x]; break;
        case 1: value = line[x] + a; break;
        case 2: value = line[x] + b; break;
        case 3: value = line[x] + ((a + b) >> 1); break;
        case 4: value = line[x] + paeth(a, b, c); break;
        default: throw new Error(`PNG row ${y} has an unknown filter type ${filter}`);
      }
      rows[out + x] = value & 0xff;
    }
  }

  const sample = (y, index) => {
    const row = y * stride;
    if (depth === 8) return rows[row + index];
    if (depth === 16) return rows[row + index * 2];
    const bit = index * depth;
    return (rows[row + (bit >> 3)] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
  };
  const full = (value) => (depth < 8 ? Math.round((value * 255) / ((1 << depth) - 1)) : value);
  const key16 = (index) => (transparency && transparency.length >= index * 2 + 2 ? transparency.readUInt16BE(index * 2) : null);
  const rawSample = (y, index) => (depth === 16 ? rows.readUInt16BE(y * stride + index * 2) : sample(y, index));

  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      if (colorType === 0) {
        const v = full(sample(y, x));
        rgba[o] = rgba[o + 1] = rgba[o + 2] = v;
        rgba[o + 3] = key16(0) !== null && rawSample(y, x) === key16(0) ? 0 : 255;
      } else if (colorType === 2) {
        const keyed = key16(2) !== null && [0, 1, 2].every((i) => rawSample(y, x * 3 + i) === key16(i));
        for (let i = 0; i < 3; i += 1) rgba[o + i] = sample(y, x * 3 + i);
        rgba[o + 3] = keyed ? 0 : 255;
      } else if (colorType === 3) {
        const index = sample(y, x);
        if (index * 3 + 2 >= palette.length) throw new Error(`PNG pixel uses palette index ${index} outside PLTE`);
        rgba[o] = palette[index * 3];
        rgba[o + 1] = palette[index * 3 + 1];
        rgba[o + 2] = palette[index * 3 + 2];
        rgba[o + 3] = transparency && index < transparency.length ? transparency[index] : 255;
      } else if (colorType === 4) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = sample(y, x * 2);
        rgba[o + 3] = sample(y, x * 2 + 1);
      } else {
        for (let i = 0; i < 4; i += 1) rgba[o + i] = sample(y, x * 4 + i);
      }
    }
  }
  return { width, height, rgba };
}

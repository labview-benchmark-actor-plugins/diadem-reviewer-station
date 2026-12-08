// A small PNG encoder for tests of tools/png.mjs and A6: synthetic images are built at test time, never committed.

import { crc32, deflateSync } from 'node:zlib';

function chunk(type, body = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Encode unfiltered scanlines (one Buffer per row) as a PNG, applying `filters[y]` (0 to 4) to each row.
 * `extra` chunks are inserted before IEND; `badCrc` corrupts the IDAT checksum.
 */
export function encodeScanlines({
  width, height, colorType, depth, rows, filters = [], palette, transparency, extra = [], interlace = 0, badCrc = false,
}) {
  const bpp = Math.max(1, (CHANNELS[colorType] * depth) >> 3);
  const parts = [];
  rows.forEach((row, y) => {
    const filter = filters[y] ?? 0;
    const prev = y > 0 ? rows[y - 1] : Buffer.alloc(row.length);
    const out = Buffer.alloc(row.length + 1);
    out[0] = filter;
    for (let x = 0; x < row.length; x += 1) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      const predictor = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter];
      out[x + 1] = (row[x] - predictor) & 0xff;
    }
    parts.push(out);
  });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth;
  ihdr[9] = colorType;
  ihdr[12] = interlace;
  const idat = chunk('IDAT', deflateSync(Buffer.concat(parts)));
  if (badCrc) idat[idat.length - 1] ^= 0xff;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(palette ? [chunk('PLTE', Buffer.from(palette))] : []),
    ...(transparency ? [chunk('tRNS', Buffer.from(transparency))] : []),
    idat,
    ...extra.map(([type, body]) => chunk(type, Buffer.from(body ?? []))),
    chunk('IEND'),
  ]);
}

/** Encode 8-bit RGBA pixels (`rgba[(y * width + x) * 4 + channel]`) as a PNG with a filter per row. */
export function encodeRgba(width, height, rgba, filters) {
  const rows = [];
  for (let y = 0; y < height; y += 1) rows.push(Buffer.from(rgba.subarray(y * width * 4, (y + 1) * width * 4)));
  return encodeScanlines({ width, height, colorType: 6, depth: 8, rows, filters });
}

/** A width x height RGBA image filled by `pixel(x, y) => [r, g, b, a]`. */
export function makeRgba(width, height, pixel) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) rgba.set(pixel(x, y), (y * width + x) * 4);
  }
  return rgba;
}

// A bounded file read: the size is checked with stat before the file is opened, then the file is read into one
// buffer of at most the limit, and a 1-byte probe read checks that nothing follows. A file that grows after the
// check is refused too, and the peak memory stays at the limit.

import { open, stat } from 'node:fs/promises';

const READ_CHUNK_BYTES = 1024 * 1024;
const MIB = 1024 * 1024;

/**
 * `value` when it is a whole number of bytes: a safe integer of at least `min` (0 for a cap, 1 for a budget). Anything
 * else (a fraction, NaN, Infinity, a negative number, a number past Number.MAX_SAFE_INTEGER, a non-number) is refused
 * with a RangeError naming `name`. `min` must be 0 or 1, the two minimums there are; any other `min` is refused with a
 * RangeError before `value` is looked at. Every exported reader checks its byte limits with it before any file is
 * stat'ed or opened (ADR-0023 decision 1).
 */
export function wholeBytes(value, name, min = 0) {
  if (min !== 0 && min !== 1) throw new RangeError(`the minimum for ${name} must be 0 or 1 bytes`);
  if (!(Number.isSafeInteger(value) && value >= min)) {
    throw new RangeError(`${name} must be a ${min > 0 ? 'positive' : 'nonnegative'} whole number of bytes`);
  }
  return value;
}

/**
 * A limit given in MiB as a whole number of bytes, rounded down once here: refused with a RangeError naming `name`
 * unless that is a positive safe integer (so not zero or less, NaN, Infinity, less than one byte or too many bytes to
 * count exactly).
 */
export function mibAsBytes(value, name) {
  const bytes = typeof value === 'number' ? Math.floor(value * MIB) : Number.NaN;
  if (!(Number.isSafeInteger(bytes) && bytes > 0)) {
    throw new RangeError(`${name} must be a positive number of MiB, at least one byte and a safe integer of bytes`);
  }
  return bytes;
}

/**
 * Read `path` into a Buffer of at most `maxBytes`, a whole number of bytes checked (wholeBytes) before the file is
 * stat'ed. `tooLarge(detail)` returns the error to throw when the file is over the limit, before it is opened
 * (detail: its size) or while it is read (detail: it grew). `fs` replaces node:fs/promises' stat and open in tests.
 * Returns a view of the read buffer, with no second copy.
 */
export async function readBounded(path, maxBytes, { tooLarge, fs = { stat, open } }) {
  wholeBytes(maxBytes, 'maxBytes');
  const { size } = await fs.stat(path);
  if (size > maxBytes) throw tooLarge(`${size} bytes`);
  let buffer = Buffer.allocUnsafe(Math.min(Number.isSafeInteger(size) && size > 0 ? size : READ_CHUNK_BYTES, maxBytes));
  let total = 0;
  let grew = false;
  const probe = Buffer.alloc(1);
  const handle = await fs.open(path, 'r');
  try {
    for (;;) {
      if (total === buffer.length) {
        // The buffer is full: a 1-byte probe tells the end of the file from a file longer than stat said.
        const { bytesRead } = await handle.read(probe, 0, 1, total);
        if (bytesRead === 0) break;
        if (total === maxBytes) {
          grew = true;
          break;
        }
        const larger = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(buffer.length * 2, READ_CHUNK_BYTES)));
        buffer.copy(larger, 0, 0, total);
        buffer = larger;
        buffer[total] = probe[0];
        total += 1;
        continue;
      }
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
  } finally {
    await handle.close();
  }
  if (grew) throw tooLarge(`more than ${maxBytes} bytes; the file grew while it was read`);
  return buffer.subarray(0, total);
}

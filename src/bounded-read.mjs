// A bounded file read: the size is checked with stat before the file is opened, then the file is read into one
// buffer of at most the limit, and a 1-byte probe read checks that nothing follows. A file that grows after the
// check is refused too, and the peak memory stays at the limit.

import { open, stat } from 'node:fs/promises';

const READ_CHUNK_BYTES = 1024 * 1024;

/**
 * Read `path` into a Buffer of at most `maxBytes`. `tooLarge(detail)` returns the error to throw when the file is
 * over the limit, before it is opened (detail: its size) or while it is read (detail: it grew). `fs` replaces
 * node:fs/promises' stat and open in tests. Returns a view of the read buffer, with no second copy.
 */
export async function readBounded(path, maxBytes, { tooLarge, fs = { stat, open } }) {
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

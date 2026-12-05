// The converter's DETT reader: LBA's vendored readDettTrace with the limits of ADR-0003, decision 5.

import { open, stat } from 'node:fs/promises';
import { readDettTrace as lbaReadDettTrace } from '../vendor/lba-dett/dett-events.mjs';
import { NrbfError } from '../vendor/lba-dett/nrbf.mjs';

export const MIB = 1024 * 1024;
export const DETT_DEFAULT_MAX_MIB = 256;
export const DETT_DEFAULT_MAX_RECORDS = 8_000_000;
export const DETT_DEFAULT_LIMITS = Object.freeze({
  maxInputBytes: DETT_DEFAULT_MAX_MIB * MIB,
  maxRecords: DETT_DEFAULT_MAX_RECORDS,
});
export const MAX_EVENTS_TO_RECORD = 1_000_000;

export class DettLimitError extends Error {
  constructor({ file, code, limit, unit, option, detail }) {
    super(
      `${file}: the DETT reader refused the trace with ${code} (${detail}); the limit is ${limit} ${unit}. ` +
        `Either record the trace again with Maximum Events at most ${MAX_EVENTS_TO_RECORD.toLocaleString('en-US')} (ADR-0014), ` +
        `or pass ${option} with a higher limit.`,
    );
    this.name = 'DettLimitError';
    this.code = code;
    this.file = file;
    this.limit = limit;
    this.option = option;
  }
}

/** The reader limits for one conversion: the defaults of ADR-0003, or --dett-max-mib / --dett-max-records. */
export function dettLimits({ dettMaxMib, dettMaxRecords } = {}) {
  const limits = { ...DETT_DEFAULT_LIMITS };
  if (dettMaxMib !== undefined) {
    if (!(typeof dettMaxMib === 'number' && Number.isFinite(dettMaxMib) && dettMaxMib > 0)) {
      throw new RangeError('--dett-max-mib must be a positive number of MiB');
    }
    limits.maxInputBytes = Math.floor(dettMaxMib * MIB);
  }
  if (dettMaxRecords !== undefined) {
    if (!(Number.isSafeInteger(dettMaxRecords) && dettMaxRecords > 0)) {
      throw new RangeError('--dett-max-records must be a positive integer');
    }
    limits.maxRecords = dettMaxRecords;
  }
  return limits;
}

/**
 * Decode a .det trace. `file` names it in a refusal; `reader` replaces LBA's readDettTrace in tests.
 * A limit-input or limit-records refusal becomes a DettLimitError; any other refusal is rethrown unchanged.
 */
export function readDett(bytes, { file = 'the .det trace', dettMaxMib, dettMaxRecords, reader = lbaReadDettTrace } = {}) {
  const limits = dettLimits({ dettMaxMib, dettMaxRecords });
  try {
    return reader(bytes, limits);
  } catch (error) {
    if (error instanceof NrbfError && error.code === 'limit-input') {
      throw inputLimitError(file, dettMaxMib, limits, `${bytes.length} bytes`);
    }
    if (error instanceof NrbfError && error.code === 'limit-records') {
      throw new DettLimitError({
        file,
        code: error.code,
        limit: limits.maxRecords,
        unit: 'records',
        option: '--dett-max-records',
        detail: `more than ${limits.maxRecords} records`,
      });
    }
    throw error;
  }
}

function inputLimitError(file, dettMaxMib, limits, detail) {
  return new DettLimitError({
    file,
    code: 'limit-input',
    limit: dettMaxMib ?? DETT_DEFAULT_MAX_MIB,
    unit: `MiB (${limits.maxInputBytes} bytes)`,
    option: '--dett-max-mib',
    detail,
  });
}

const READ_CHUNK_BYTES = 1024 * 1024;

/**
 * Read and decode a .det file; refusals name it by the path given. The input limit is checked against the file's
 * size before it is opened. The file is read into one buffer of at most the limit, then a 1-byte probe read checks
 * that nothing follows, so a trace that grows after the check is refused too and the peak stays at the limit.
 * `fs` replaces node:fs/promises' stat and open in tests.
 */
export async function readDettFile(path, options = {}) {
  const { fs = { stat, open }, ...rest } = options;
  const limits = dettLimits(rest);
  const max = limits.maxInputBytes;
  const { size } = await fs.stat(path);
  if (size > max) throw inputLimitError(path, rest.dettMaxMib, limits, `${size} bytes`);
  let buffer = Buffer.allocUnsafe(Math.min(Number.isSafeInteger(size) && size > 0 ? size : READ_CHUNK_BYTES, max));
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
        if (total === max) {
          grew = true;
          break;
        }
        const larger = Buffer.allocUnsafe(Math.min(max, Math.max(buffer.length * 2, READ_CHUNK_BYTES)));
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
  if (grew) throw inputLimitError(path, rest.dettMaxMib, limits, `more than ${max} bytes; the file grew while it was read`);
  return readDett(buffer.subarray(0, total), { ...rest, file: path });
}

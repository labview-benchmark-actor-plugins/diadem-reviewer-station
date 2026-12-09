// The converter's DETT reader: LBA's vendored readDettTrace with the limits of ADR-0003, decision 5.

import { readDettTrace as lbaReadDettTrace } from '../vendor/lba-dett/dett-events.mjs';
import { NrbfError } from '../vendor/lba-dett/nrbf.mjs';
import { mibAsBytes, readBounded } from './bounded-read.mjs';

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

/**
 * The reader limits for one conversion: the defaults of ADR-0003, or --dett-max-mib / --dett-max-records. The MiB
 * limit is rounded down to whole bytes once and must give a positive safe integer; the record limit must be a
 * positive safe integer. Anything else is refused with a RangeError.
 */
export function dettLimits({ dettMaxMib, dettMaxRecords } = {}) {
  const limits = { ...DETT_DEFAULT_LIMITS };
  if (dettMaxMib !== undefined) limits.maxInputBytes = mibAsBytes(dettMaxMib, '--dett-max-mib');
  if (dettMaxRecords !== undefined) {
    if (!(Number.isSafeInteger(dettMaxRecords) && dettMaxRecords > 0)) {
      throw new RangeError('--dett-max-records must be a positive integer');
    }
    limits.maxRecords = dettMaxRecords;
  }
  return limits;
}

/**
 * The DETT options of `limits` ({ dettMaxMib, dettMaxRecords }, as convertRun, inspectTraces and the trace check take
 * them), each read once, checked by dettLimits and frozen: the options a conversion or check applies are those it
 * checked, whatever the caller's object (a getter, a later change) gives afterwards (ADR-0023 decision 1).
 */
export function dettOptions(limits = {}) {
  if (limits === null || typeof limits !== 'object') throw new RangeError('the DETT limits must be an object { dettMaxMib, dettMaxRecords }');
  const { dettMaxMib, dettMaxRecords } = limits;
  const options = Object.freeze({ dettMaxMib, dettMaxRecords });
  dettLimits(options);
  return options;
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

/**
 * Read and decode a .det file; refusals name it by the path given. The input limit is checked against the file's
 * size before it is opened, and the read is bounded by it (src/bounded-read.mjs), so a trace that grows after the
 * check is refused too and the peak stays at the limit. `fs` replaces node:fs/promises' stat and open in tests.
 */
export async function readDettFile(path, options = {}) {
  const { fs, ...rest } = options;
  const limits = dettLimits(rest);
  const bytes = await readBounded(path, limits.maxInputBytes, {
    fs,
    tooLarge: (detail) => inputLimitError(path, rest.dettMaxMib, limits, detail),
  });
  return readDett(bytes, { ...rest, file: path });
}

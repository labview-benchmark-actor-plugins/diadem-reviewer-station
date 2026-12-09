#!/usr/bin/env node
// drs-convert: the station converter (ADR-0002, ADR-0003).
//
//   drs-convert <runFolder> --station-root <dir> [--utc-offset <+hh:mm>] [--dett-max-mib <n>] [--dett-max-records <n>]
//     [--uniform-max-mib <n>]
//   drs-convert --read-det <trace.det> [--dett-max-mib <n>] [--dett-max-records <n>]
//
// A run folder becomes <dir>/<run folder name>/run.tdms (layout diadem-reviewer-station/run@1); the run folder is
// only read. The summary printed is JSON: the TDMS path, the row count per group, absent_inputs and the UTC offset.
// --utc-offset gives the run's UTC offset when NITraces has no DETT .det and .txt pair (ADR-0005); a negative one is
// written --utc-offset=-05:00.
// --read-det prints the trace's counts, first and last time and overflow state as JSON, never a name or path.
// Exit codes: 0 done, 1 refused, 2 usage error.

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { summarizeDett } from '../vendor/lba-dett/dett-events.mjs';
import { mibAsBytes } from '../src/bounded-read.mjs';
import { ConvertRefusal, convertRun } from '../src/convert.mjs';
import { UNIFORM_DEFAULT_MAX_MIB } from '../src/uniform.mjs';
import { DETT_DEFAULT_MAX_MIB, DETT_DEFAULT_MAX_RECORDS, DettLimitError, readDettFile } from '../src/dett.mjs';
import { parseUtcOffset } from '../src/text-exports.mjs';

const USAGE = `usage: drs-convert --read-det <trace.det> [--dett-max-mib <n>] [--dett-max-records <n>]
       drs-convert <runFolder> --station-root <dir> [--utc-offset <+hh:mm>] [--dett-max-mib <n>] [--dett-max-records <n>]
                   [--uniform-max-mib <n>]

  --station-root <dir>     where <run folder name>/run.tdms is written (never inside captures\run-*)
  --utc-offset <+hh:mm>    the run's UTC offset, -12:00 to +14:00, when NITraces has no DETT .det and .txt pair;
                           a negative one is written --utc-offset=-05:00
  --read-det <file>        decode a DETT .det trace and print its summary
  --dett-max-mib <n>       the DETT reader's input limit in MiB (default ${DETT_DEFAULT_MAX_MIB})
  --dett-max-records <n>   the DETT reader's record limit (default ${DETT_DEFAULT_MAX_RECORDS})
  --uniform-max-mib <n>    the most channel data of the Uniform group in MiB (default ${UNIFORM_DEFAULT_MAX_MIB})
  --help                   print this help
`;

class UsageError extends Error {}

// A record limit is a positive safe integer, written as decimal digits with at most a fraction of zeros: the text is
// checked before it becomes a number, so a fraction that rounding would drop (1.0000000000000001) is refused, not
// read as an integer. A MiB limit is a positive decimal number that is at least one byte and a safe integer of bytes
// once rounded down (mibAsBytes), so the converter refuses no option the command line accepted.
function positiveNumber(text, option, integer) {
  if (text === undefined) return undefined;
  let ok;
  let value;
  if (integer) {
    const digits = /^(\d+)(?:\.0+)?$/.exec(text);
    value = digits === null ? Number.NaN : Number(digits[1]);
    ok = Number.isSafeInteger(value) && value > 0;
  } else {
    value = Number(text);
    ok = /^\d+(\.\d+)?$/.test(text) && value > 0 && Number.isFinite(value);
    if (ok) {
      try {
        mibAsBytes(value, option);
      } catch {
        ok = false;
      }
    }
  }
  if (!ok) throw new UsageError(`${option} needs a positive ${integer ? 'integer' : 'number of MiB, at least one byte'}, not '${text}'`);
  return value;
}

/** Parse the command line into { help, readDet, stationRoot, positionals, utcOffset, dettMaxMib, dettMaxRecords, uniformMaxMib }. Throws UsageError. */
export function parseCommandLine(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        'read-det': { type: 'string' },
        'station-root': { type: 'string' },
        'utc-offset': { type: 'string' },
        'dett-max-mib': { type: 'string' },
        'dett-max-records': { type: 'string' },
        'uniform-max-mib': { type: 'string' },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  let utcOffset;
  if (values['utc-offset'] !== undefined) {
    try {
      utcOffset = parseUtcOffset(values['utc-offset']);
    } catch (error) {
      throw new UsageError(error.message);
    }
  }
  return {
    help: values.help === true,
    readDet: values['read-det'],
    stationRoot: values['station-root'],
    positionals,
    utcOffset,
    dettMaxMib: positiveNumber(values['dett-max-mib'], '--dett-max-mib', false),
    dettMaxRecords: positiveNumber(values['dett-max-records'], '--dett-max-records', true),
    uniformMaxMib: positiveNumber(values['uniform-max-mib'], '--uniform-max-mib', false),
  };
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let options;
  try {
    options = parseCommandLine(argv);
    if (!options.help && options.readDet === undefined && (options.positionals.length !== 1 || options.stationRoot === undefined)) {
      throw new UsageError('give a run folder and --station-root <dir>, or --read-det <trace.det>');
    }
    if (options.readDet !== undefined && (options.positionals.length > 0 || options.stationRoot !== undefined || options.utcOffset !== undefined)) {
      throw new UsageError('--read-det takes no run folder, station root or UTC offset');
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(`drs-convert: ${error.message}\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    stdout.write(USAGE);
    return 0;
  }
  if (options.readDet === undefined) {
    try {
      const result = await convertRun({ runDir: options.positionals[0], stationRoot: options.stationRoot, utcOffset: options.utcOffset, dettLimits: options, uniformMaxMib: options.uniformMaxMib });
      const groups = Object.fromEntries(result.file.groups.map((g) => [g.name, g.channels.length > 0 ? g.channels[0].values.length : 0]));
      stdout.write(`${JSON.stringify({ tdms: result.tdmsPath, bytes: result.bytes, groups, absent_inputs: result.file.properties.absent_inputs, utc_offset_minutes: result.file.properties.utc_offset_minutes, utc_offset_source: result.file.properties.utc_offset_source }, null, 1)}\n`);
      return 0;
    } catch (error) {
      if (!(error instanceof ConvertRefusal || error instanceof DettLimitError)) throw error;
      stderr.write(`drs-convert: ${error.message}\n`);
      return 1;
    }
  }
  try {
    const trace = await readDettFile(options.readDet, options);
    stdout.write(`${JSON.stringify(summarizeDett(trace), null, 1)}\n`);
    return 0;
  } catch (error) {
    stderr.write(`drs-convert: ${error.code === 'ENOENT' ? `${options.readDet}: no such file` : error.message}\n`);
    return 1;
  }
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) process.exitCode = await main(process.argv.slice(2));

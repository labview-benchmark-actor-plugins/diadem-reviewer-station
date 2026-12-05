#!/usr/bin/env node
// drs-convert: the station converter (ADR-0002, ADR-0003). For now it only reads a DETT .det trace (#10);
// converting a run folder comes with #11 to #14.
//
//   drs-convert --read-det <trace.det> [--dett-max-mib <n>] [--dett-max-records <n>]
//   drs-convert <runDir> <stationRoot> [options]          (not implemented yet)
//
// --read-det prints the trace's counts, first and last time and overflow state as JSON, never a name or path.
// Exit codes: 0 done, 1 refused or not implemented, 2 usage error.

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { summarizeDett } from '../vendor/lba-dett/dett-events.mjs';
import { DETT_DEFAULT_MAX_MIB, DETT_DEFAULT_MAX_RECORDS, readDettFile } from '../src/dett.mjs';

const USAGE = `usage: drs-convert --read-det <trace.det> [--dett-max-mib <n>] [--dett-max-records <n>]
       drs-convert <runDir> <stationRoot> [--dett-max-mib <n>] [--dett-max-records <n>]

  --read-det <file>        decode a DETT .det trace and print its summary
  --dett-max-mib <n>       the DETT reader's input limit in MiB (default ${DETT_DEFAULT_MAX_MIB})
  --dett-max-records <n>   the DETT reader's record limit (default ${DETT_DEFAULT_MAX_RECORDS})
  --help                   print this help
`;

class UsageError extends Error {}

function positiveNumber(text, option, integer) {
  if (text === undefined) return undefined;
  const value = Number(text);
  const ok = /^\d+(\.\d+)?$/.test(text) && value > 0 && (integer ? Number.isSafeInteger(value) : Number.isFinite(value));
  if (!ok) throw new UsageError(`${option} needs a positive ${integer ? 'integer' : 'number'}, not '${text}'`);
  return value;
}

/** Parse the command line into { help, readDet, positionals, dettMaxMib, dettMaxRecords }. Throws UsageError. */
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
        'dett-max-mib': { type: 'string' },
        'dett-max-records': { type: 'string' },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  return {
    help: values.help === true,
    readDet: values['read-det'],
    positionals,
    dettMaxMib: positiveNumber(values['dett-max-mib'], '--dett-max-mib', false),
    dettMaxRecords: positiveNumber(values['dett-max-records'], '--dett-max-records', true),
  };
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let options;
  try {
    options = parseCommandLine(argv);
    if (!options.help && options.readDet === undefined && options.positionals.length !== 2) {
      throw new UsageError('give --read-det <trace.det>, or a run folder and a station root');
    }
    if (options.readDet !== undefined && options.positionals.length > 0) {
      throw new UsageError('--read-det takes no run folder or station root');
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
    stderr.write('drs-convert: converting a run is not implemented yet (#11 to #14); only --read-det is.\n');
    return 1;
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

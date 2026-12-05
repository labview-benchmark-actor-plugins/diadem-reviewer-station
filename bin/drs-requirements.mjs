#!/usr/bin/env node
// drs-requirements: convert one ecosystem-requirements@1 snapshot to a requirements TDMS file.
//
//   drs-requirements <snapshot.json> --station-root <dir>
//
// Exit codes: 0 converted, 1 refused, 2 usage error.

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { convertRequirements } from '../src/requirements.mjs';

const USAGE = 'usage: drs-requirements <snapshot.json> --station-root <root>';

class UsageError extends Error {}

export function parseCommandLine(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        'station-root': { type: 'string' },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const { values, positionals } = parsed;
  if (!values.help && (positionals.length !== 1 || !values['station-root'])) {
    throw new UsageError('give a snapshot file and --station-root <root>');
  }
  return { help: values.help === true, snapshotPath: positionals[0], stationRoot: values['station-root'] };
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let options;
  try {
    options = parseCommandLine(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr.write(`drs-requirements: ${USAGE} (${error.message})\n`);
    return 2;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const result = await convertRequirements(options);
    stdout.write(`${JSON.stringify({ tdms: result.tdmsPath, bytes: result.bytes, groups: result.groups })}\n`);
    return 0;
  } catch (error) {
    stderr.write(`drs-requirements: ${error.message.replaceAll(/[\r\n]+/g, ' ')}\n`);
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

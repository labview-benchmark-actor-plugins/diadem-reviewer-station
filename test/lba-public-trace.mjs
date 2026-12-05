// LBA's public DETT trace and its expected decode, fetched at test time from LBA at ext-v2.0.1 (pinned by its commit)
// and never committed (ADR-0015, decision 2). Set DRS_LBA_FIXTURES to a folder holding the two files to run offline.
// Either way the trace's SHA-256 is checked against the expected decode's `sha256` before anything uses it, and that
// `sha256` must be the one LBA's ext-v2.0.1 records.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const LBA_REPO = 'svelderrainruiz/labview-benchmark-actor';
export const LBA_TAG = 'ext-v2.0.1';
export const LBA_COMMIT = 'da0d679a0c57318606ea018f1f7969aa8880d621';
export const LBA_FIXTURE_DIR = 'experiments/dett-timing/fixtures';
export const TRACE_NAME = 'dett-1.6.7.det';
export const EXPECTED_NAME = 'dett-1.6.7.expected.json';
export const TRACE_SHA256 = '41df4ee2772bc0bcc79d7741abda853827a0a9d31a33473b2dcf3daf74a6363d';
export const OFFLINE_ENV = 'DRS_LBA_FIXTURES';

export const rawUrl = (name) => `https://raw.githubusercontent.com/${LBA_REPO}/${LBA_COMMIT}/${LBA_FIXTURE_DIR}/${name}`;

async function fetchBytes(name) {
  const response = await fetch(rawUrl(name));
  if (!response.ok) throw new Error(`fetching ${name} from LBA ${LBA_TAG} (${LBA_COMMIT}): HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function loadBytes(name) {
  const dir = process.env[OFFLINE_ENV];
  return dir ? readFile(join(dir, name)) : fetchBytes(name);
}

export function fixtureSource() {
  const dir = process.env[OFFLINE_ENV];
  return dir ? `${OFFLINE_ENV}=${dir}` : `LBA ${LBA_TAG} (${LBA_COMMIT})`;
}

let pending = null;

/** { trace, expected, traceSha256 }; loaded once per test process. */
export function publicTrace() {
  pending ??= (async () => {
    const [trace, expectedBytes] = await Promise.all([loadBytes(TRACE_NAME), loadBytes(EXPECTED_NAME)]);
    return {
      trace,
      expected: JSON.parse(expectedBytes.toString('utf8')),
      traceSha256: createHash('sha256').update(trace).digest('hex'),
    };
  })();
  return pending;
}

/** The trace, only once its SHA-256 equals the expected decode's `sha256`, and that one is LBA ext-v2.0.1's. */
export async function verifiedPublicTrace() {
  const fixture = await publicTrace();
  if (fixture.expected.sha256 !== TRACE_SHA256) {
    throw new Error(`${EXPECTED_NAME} from ${fixtureSource()} records sha256 ${fixture.expected.sha256}, not ${TRACE_SHA256} of LBA ${LBA_TAG}`);
  }
  if (fixture.traceSha256 !== fixture.expected.sha256) {
    throw new Error(`${TRACE_NAME} from ${fixtureSource()} has SHA-256 ${fixture.traceSha256}, not ${fixture.expected.sha256} from ${EXPECTED_NAME}`);
  }
  return fixture;
}

// T-006 (DRS-REQ-006): the converter's DETT reader decodes LBA's public trace to its expected decode.
// The decoded values are derived as LBA's selftest derives them (ext-v2.0.1:experiments/dett-timing/selftest.mjs).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { summarizeDett } from '../vendor/lba-dett/dett-events.mjs';
import { readDett } from '../src/dett.mjs';
import {
  EXPECTED_NAME, fixtureSource, LBA_TAG, publicTrace, TRACE_NAME, TRACE_SHA256, verifiedPublicTrace,
} from './lba-public-trace.mjs';

const eventLines = (events) =>
  events.map((e) => `${e.eventType},${e.evtSubType},${e.threadID},${e.callChainID},${e.timeStamp},${e.epochUs}\n`).join('');

test(`T-006: the public trace has the SHA-256 and size its expected decode records (LBA ${LBA_TAG})`, async () => {
  const { trace, expected, traceSha256 } = await publicTrace();
  assert.equal(expected.sha256, TRACE_SHA256, `${EXPECTED_NAME} from ${fixtureSource()}`);
  assert.equal(traceSha256, expected.sha256, `${TRACE_NAME} from ${fixtureSource()}`);
  assert.equal(trace.length, expected.bytes);
});

test(`T-006: the public trace decodes to its expected values (LBA ${LBA_TAG})`, async () => {
  const { trace, expected } = await verifiedPublicTrace();
  const decoded = readDett(trace, { file: TRACE_NAME });
  const summary = summarizeDett(decoded);
  for (const key of ['isOverflowed', 'startIndex', 'messageCount', 'countsByEventType', 'firstEpochUs', 'lastEpochUs', 'timeOrdered', 'runs']) {
    assert.deepEqual(summary[key], expected[key], key);
  }
  assert.equal(createHash('sha256').update(eventLines(decoded.events)).digest('hex'), expected.eventsSha256, 'eventsSha256');
  assert.equal(decoded.consumedBytes, decoded.totalBytes, 'the whole trace is consumed');
});

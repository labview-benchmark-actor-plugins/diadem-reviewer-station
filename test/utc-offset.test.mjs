// T-008 (DRS-REQ-008): the UTC offset of text exports (ADR-0005), on synthetic runs whose DETT and NI I/O Trace
// exports are written at an invented offset. This file's process runs in a time zone other than the recording's,
// so the converting machine's zone cannot give the right answer.

process.env.TZ = 'Pacific/Honolulu';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { convertRun, ConvertRefusal, injectedDettSource } from '../src/convert.mjs';
import { dettTextExport, ioTraceCsvExport, ioTraceXmlExport, timeOfDayText, writeSyntheticRun } from '../src/synthetic-run.mjs';
import { parseUtcOffset } from '../src/text-exports.mjs';
import { readTdms, tdmsTimeToUnixNs } from './helpers/tdms-read.mjs';
import { workDir } from './helpers/work-dir.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'drs-convert.mjs');
const HOUR_US = 3_600_000_000;

let work;
before(() => {
  work = workDir('utc-offset');
});
after(() => work.remove());

let counter = 0;
const nextDir = () => {
  counter += 1;
  return join(work.dir, `case-${counter}`);
};

async function refusal(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof ConvertRefusal, String(error));
    assert.equal(error.code, code, error.message);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

/** Write a synthetic run; `txt` replaces its DETT text export with dettTextExport(trace, txt). */
async function syntheticRun(options = {}, { txt } = {}) {
  const parent = nextDir();
  const run = await writeSyntheticRun(parent, options);
  if (txt) await writeFile(join(run.runDir, 'NITraces', 'invented-trace.txt'), dettTextExport(run.dettTrace, txt));
  return { run, station: join(parent, 'station') };
}

const convert = ({ run, station }, extra = {}) =>
  convertRun({ runDir: run.runDir, stationRoot: station, dett: injectedDettSource(run.dettTrace), ...extra });

const read = (result) => readTdms(readFileSync(result.tdmsPath));
const visaTimesUs = (tdms) => tdms.groups.get('VisaCalls').channels.get('Time').values.map((t) => tdmsTimeToUnixNs(t) / 1000n);

/** Rows from k on at another offset, as across a change to daylight saving time. */
const changeFrom = (trace, k, offsetMinutes) => (rows) =>
  rows.map((fields, i) => (i < k ? fields : [fields[0], timeOfDayText(trace.events[i].epochUs * 1000n, offsetMinutes, 7), ...fields.slice(2)]));

test('T-008: this process converts in a time zone other than the recording\'s', () => {
  assert.equal(new Date(Date.UTC(2031, 2, 14)).getTimezoneOffset(), 600, 'TZ is Pacific/Honolulu, UTC-10:00');
});

test('T-008.1: a pair recorded at +02:00 gives utc_offset_minutes 120 and utc_offset_source dett-pair, and dates the I/O Trace calls', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 120 }, iotrace: { format: 'xml', offsetMinutes: 120 } });
  const tdms = read(await convert(s));
  assert.equal(tdms.properties.utc_offset_minutes, 120);
  assert.equal(tdms.properties.utc_offset_source, 'dett-pair');
  assert.deepEqual(visaTimesUs(tdms), s.run.visaCalls.map((c) => c.epochUs));
});

test('T-008.2: a pair whose offset changes between rows is refused, naming the first row where it changes', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 120 } });
  await writeFile(join(s.run.runDir, 'NITraces', 'invented-trace.txt'), dettTextExport(s.run.dettTrace, { offsetMinutes: 120, rows: changeFrom(s.run.dettTrace, 4, 180) }));
  await refusal(convert(s), 'utc-offset-changes', /invented-trace\.txt row 4 \(line 5\): the UTC offset changes from \+02:00 to \+03:00/);
});

test('T-008.3: an I/O Trace export with no pair and no --utc-offset is refused; with it, utc_offset_source is operator', async () => {
  for (const format of ['xml', 'csv']) {
    const s = await syntheticRun({ dett: false, iotrace: { format, offsetMinutes: -300 } });
    await refusal(convertRun({ runDir: s.run.runDir, stationRoot: s.station }), 'no-utc-offset', /--utc-offset/);
    const tdms = read(await convertRun({ runDir: s.run.runDir, stationRoot: s.station, utcOffset: -300 }));
    assert.equal(tdms.properties.utc_offset_minutes, -300, format);
    assert.equal(tdms.properties.utc_offset_source, 'operator', format);
    assert.deepEqual(visaTimesUs(tdms), s.run.visaCalls.map((c) => c.epochUs), format);
  }
});

test('T-008.3: a .det without its .txt gives no offset; --utc-offset alone is the operator\'s', async () => {
  const s = await syntheticRun();
  const none = read(await convert(s));
  assert.ok(Number.isNaN(none.properties.utc_offset_minutes));
  assert.equal(none.properties.utc_offset_source, 'none');
  const given = read(await convert(s, { utcOffset: 330 }));
  assert.deepEqual([given.properties.utc_offset_minutes, given.properties.utc_offset_source], [330, 'operator']);
});

test('T-008.6: a pair recorded at -05:00 gives utc_offset_minutes -300, wrapped from +19:00', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: -300 }, iotrace: { format: 'xml', offsetMinutes: -300 } });
  const tdms = read(await convert(s));
  assert.deepEqual([tdms.properties.utc_offset_minutes, tdms.properties.utc_offset_source], [-300, 'dett-pair']);
  assert.deepEqual(visaTimesUs(tdms), s.run.visaCalls.map((c) => c.epochUs));
});

test('T-008.6: a pair offset in (+12:00, +14:00] is ambiguous with one a day less and is refused without --utc-offset', async () => {
  for (const [recorded, pattern] of [
    [-600, /gives the UTC offset \+14:00 or -10:00.*--utc-offset=\+14:00 or --utc-offset=-10:00/],
    [780, /gives the UTC offset \+13:00 or -11:00.*--utc-offset=\+13:00 or --utc-offset=-11:00/],
  ]) {
    const s = await syntheticRun({ dettText: { offsetMinutes: recorded } });
    await refusal(convert(s), 'utc-offset-ambiguous', pattern);
  }
});

test('T-008.6: a pair recorded at exactly +12:00 is outside the ambiguous band and stores 720 from the pair', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 720 } });
  const tdms = read(await convert(s));
  assert.deepEqual([tdms.properties.utc_offset_minutes, tdms.properties.utc_offset_source], [720, 'dett-pair']);
});

test('T-008.4: a --utc-offset agreeing with the pair modulo 24 hours is stored as the operator\'s; one that does not is refused', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: -600 }, iotrace: { format: 'csv', offsetMinutes: -600 } });
  for (const given of [-600, 840]) {
    const tdms = read(await convert(s, { utcOffset: given }));
    assert.deepEqual([tdms.properties.utc_offset_minutes, tdms.properties.utc_offset_source], [given, 'operator']);
    assert.deepEqual(visaTimesUs(tdms), s.run.visaCalls.map((c) => c.epochUs), `the calls' UTC instants with ${given}`);
  }
  await refusal(convert(s, { utcOffset: -540 }), 'utc-offset-mismatch', /--utc-offset -09:00 does not agree with the DETT pair, which gives \+14:00/);
  const plain = await syntheticRun({ dettText: { offsetMinutes: 120 } });
  await refusal(convert(plain, { utcOffset: 60 }), 'utc-offset-mismatch', /--utc-offset \+01:00 does not agree with the DETT pair, which gives \+02:00/);
});

test('T-008.7: I/O Trace times on both sides of local midnight take the date nearest T0', async () => {
  // T0 is 00:50:00.0005 local on 2031-03-15 at +01:00; the calls are at 23:20 and 23:55 local the day before, and 00:50 and 01:40.
  const startMs = Date.UTC(2031, 2, 14, 23, 50, 0) + 0.5;
  const offsetsUs = [-90 * 60_000_000, -55 * 60_000_000, 0, 50 * 60_000_000];
  const s = await syntheticRun({ startMs, dett: false, visa: { offsetsUs }, iotrace: { format: 'xml', offsetMinutes: 60 } });
  const tdms = read(await convertRun({ runDir: s.run.runDir, stationRoot: s.station, utcOffset: 60 }));
  const utcUs = (h, m) => BigInt(Date.UTC(2031, 2, 14, h, m, 0)) * 1000n + 500n;
  assert.deepEqual(visaTimesUs(tdms), [utcUs(22, 20), utcUs(22, 55), utcUs(23, 50), utcUs(24, 40)]);
});

test('T-008.5: text exports whose times span more than 12 hours are refused', async () => {
  const io = await syntheticRun({ dett: false, visa: { offsetsUs: [-HOUR_US, 5 * HOUR_US, 11 * HOUR_US + 1_000_000] }, iotrace: { format: 'xml', offsetMinutes: 0 } });
  await refusal(convertRun({ runDir: io.run.runDir, stationRoot: io.station, utcOffset: 0 }), 'time-span', /invented-capture\.xml: its times span more than 12 hours/);
  const dett = await syntheticRun({ dett: { offsetsUs: [0, 12 * HOUR_US + 1] }, dettText: { offsetMinutes: 0 } });
  await refusal(convert(dett), 'time-span', /invented-trace\.txt: its times span more than 12 hours/);
  const within = await syntheticRun({ dett: false, visa: { offsetsUs: [-6 * HOUR_US, 6 * HOUR_US - 1_000_000] }, iotrace: { format: 'xml', offsetMinutes: 0 } });
  const tdms = read(await convertRun({ runDir: within.run.runDir, stationRoot: within.station, utcOffset: 0 }));
  assert.deepEqual(visaTimesUs(tdms), within.run.visaCalls.map((c) => c.epochUs), 'calls within 12 hours, their ends included, are converted');
});

test('T-008.5: the span is that of the chronological times, midnight crossings unwrapped and call ends included, in the XML, the CSV and the DETT pair', async () => {
  const utcUs = (day, h, m = 0) => BigInt(Date.UTC(2031, 2, day, h, m, 0)) * 1000n;
  const midnight = Date.UTC(2031, 2, 15, 0, 0, 0);
  const noon = Date.UTC(2031, 2, 15, 12, 0, 0);
  const evening = Date.UTC(2031, 2, 15, 18, 0, 0);
  for (const format of ['xml', 'csv']) {
    const file = new RegExp(`invented-capture\\.${format}: its times span more than 12 hours`);
    const io = async (startMs, offsetsUs, durations = []) => {
      const s = await syntheticRun({ startMs, dett: false, visa: { offsetsUs }, iotrace: { format, offsetMinutes: 0 } });
      if (durations.length > 0) {
        const calls = s.run.visaCalls.map((c, k) => ({ ...c, durationS: durations[k] ?? c.durationS }));
        const exported = format === 'xml' ? ioTraceXmlExport(calls) : ioTraceCsvExport(calls);
        await writeFile(join(s.run.runDir, 'NITraces', `invented-capture.${format}`), exported);
      }
      return convertRun({ runDir: s.run.runDir, stationRoot: s.station, utcOffset: 0 });
    };
    // 09:00, 15:00 then 22:00 with T0 at 00:00 span 13 hours; dating each alone would put 22:00 a day early and see 11 hours.
    await refusal(io(midnight, [9 * HOUR_US, 15 * HOUR_US, 22 * HOUR_US]), 'time-span', file);
    // 09:00 then 22:00 directly is 13 hours ahead, so 11 hours back across midnight: refused as of ambiguous order.
    await refusal(io(midnight, [9 * HOUR_US, 22 * HOUR_US]), 'time-span', /call 1 at 22:00:00\.0000 is 39600 s before call 0 at 09:00:00\.0000, so their order is ambiguous/);
    // 23:00 then 01:00 with T0 at 12:00 cross midnight and span 2 hours: 01:00 is the next day, not 11 hours before T0.
    const crossing = read(await io(noon, [11 * HOUR_US, 13 * HOUR_US]));
    assert.deepEqual(visaTimesUs(crossing), [utcUs(15, 23), utcUs(16, 1)], format);
    // A call a millisecond earlier than the one before it is out of order, not a day later (VisaCalls is in time order).
    const reordered = read(await io(noon, [HOUR_US, HOUR_US - 1000]));
    assert.deepEqual(visaTimesUs(reordered), [utcUs(15, 13) - 1000n, utcUs(15, 13)], format);
    // A step back of exactly 12 hours may be either side of midnight: refused.
    await refusal(io(noon, [HOUR_US, -11 * HOUR_US]), 'time-span', /call 1 at 01:00:00\.0000 is 43200 s before call 0 at 13:00:00\.0000, so their order is ambiguous/);
    // Call ends extend the span: 09:00 and 20:00 span 11 hours, but a 2-hour second call ends at 22:00.
    await io(midnight, [9 * HOUR_US, 20 * HOUR_US], [0.001, 0.001]);
    await refusal(io(midnight, [9 * HOUR_US, 20 * HOUR_US], [0.001, 2 * 3600]), 'time-span', file);
    // Across midnight too: 18:00 then 05:00 span 11 hours; a 2-hour second call ends at 07:00, 13 hours after 18:00.
    const across = read(await io(evening, [0, 11 * HOUR_US], [0.001, 0.001]));
    assert.deepEqual(visaTimesUs(across), [utcUs(15, 18), utcUs(16, 5)], format);
    await refusal(io(evening, [0, 11 * HOUR_US], [0.001, 2 * 3600]), 'time-span', file);
  }
  const dett = await syntheticRun({ startMs: midnight, dett: { offsetsUs: [9 * HOUR_US, 22 * HOUR_US] }, dettText: { offsetMinutes: 0 } });
  await refusal(convert(dett), 'time-span', /invented-trace\.txt: its times span more than 12 hours/);
  // 23:30 then 00:30 the next day: the join crosses midnight.
  const dettCrossing = await syntheticRun({ startMs: Date.UTC(2031, 2, 15, 23, 0, 0), dett: { offsetsUs: [HOUR_US / 2, 3 * HOUR_US / 2] }, dettText: { offsetMinutes: 0 } });
  const tdms = read(await convert(dettCrossing));
  assert.deepEqual([tdms.properties.utc_offset_minutes, tdms.properties.utc_offset_source], [0, 'dett-pair']);
  const events = tdms.groups.get('DettEvents').channels.get('Event').values;
  assert.equal(events.length, 2);
  assert.ok(events.every((e) => e !== ''), 'the rows across midnight are joined');
});

test('T-008.5: a call more than 1 s and at most 12 hours before the latest one is refused as of ambiguous order, in the XML and the CSV', async () => {
  const at = (h, m = 0) => Date.UTC(2031, 2, 15, h, m, 0);
  const utcUs = (h, m = 0) => BigInt(Date.UTC(2031, 2, 15, h, m, 0)) * 1000n;
  for (const format of ['xml', 'csv']) {
    const io = async (startMs, offsetsUs, durationS) => {
      const s = await syntheticRun({ startMs, dett: false, visa: { offsetsUs }, iotrace: { format, offsetMinutes: 0 } });
      if (durationS !== undefined) {
        const calls = s.run.visaCalls.map((c) => ({ ...c, durationS }));
        await writeFile(join(s.run.runDir, 'NITraces', `invented-capture.${format}`), format === 'xml' ? ioTraceXmlExport(calls) : ioTraceCsvExport(calls));
      }
      return convertRun({ runDir: s.run.runDir, stationRoot: s.station, utcOffset: 0 });
    };
    const ambiguous = (k, time, latestK, latestTime) =>
      new RegExp(`invented-capture\\.${format}: call ${k} at ${time.replace(/\./g, '\\.')} is [0-9.]+ s before call ${latestK} at ${latestTime.replace(/\./g, '\\.')}, so their order is ambiguous`);
    // T0 13:00, calls 13:00 and 01:30 (really 12.5 hours apart).
    await refusal(io(at(13), [0, 12.5 * HOUR_US]), 'time-span', ambiguous(1, '01:30:00.0000', 0, '13:00:00.0000'));
    // T0 13:00, calls 13:00 and 12:00 (really 23 hours apart).
    await refusal(io(at(13), [0, 23 * HOUR_US]), 'time-span', ambiguous(1, '12:00:00.0000', 0, '13:00:00.0000'));
    // T0 12:00, calls 23:00, 11:30, 23:00, 11:30 (really 36.5 hours).
    await refusal(io(at(12), [11 * HOUR_US, 23.5 * HOUR_US, 35 * HOUR_US, 47.5 * HOUR_US]), 'time-span', ambiguous(1, '11:30:00.0000', 0, '23:00:00.0000'));
    // T0 20:00, calls 20:00, 09:00, 20:00 (really 24 hours).
    await refusal(io(at(20), [0, 13 * HOUR_US, 24 * HOUR_US]), 'time-span', ambiguous(1, '09:00:00.0000', 0, '20:00:00.0000'));
    // Exactly 1 s back is out of order and kept; 1 s and 1 ms back is refused; exactly 12 hours back is refused.
    const second = read(await io(at(12), [HOUR_US, HOUR_US - 1_000_000]));
    assert.deepEqual(visaTimesUs(second), [utcUs(13) - 1_000_000n, utcUs(13)], format);
    await refusal(io(at(12), [HOUR_US, HOUR_US - 1_001_000]), 'time-span', ambiguous(1, '12:59:58.9990', 0, '13:00:00.0000'));
    await refusal(io(at(12), [HOUR_US, -11 * HOUR_US]), 'time-span', ambiguous(1, '01:00:00.0000', 0, '13:00:00.0000'));
    // Steps back are from the latest start: two steps of 0.6 s add up to 1.2 s and are refused.
    await refusal(io(at(12), [HOUR_US, HOUR_US - 600_000, HOUR_US - 1_200_000]), 'time-span', ambiguous(2, '12:59:58.8000', 0, '13:00:00.0000'));
    // Under 1 s back across midnight is out of order, not a day later: T0 00:00, 00:00:00.5 then 23:59:59.8.
    const acrossBack = read(await io(at(0), [500_000, -200_000]));
    assert.deepEqual(visaTimesUs(acrossBack), [utcUs(0) - 200_000n, utcUs(0) + 500_000n], format);
    // T0 23:00, 23:59:59, 00:00:00.5 then 23:59:59.8.
    const acrossBack3 = read(await io(at(23), [3_599_000_000, 3_600_500_000, 3_599_800_000]));
    assert.deepEqual(visaTimesUs(acrossBack3), [utcUs(23) + 3_599_000_000n, utcUs(23) + 3_599_800_000n, utcUs(23) + 3_600_500_000n], format);
    // A step forward of more than 12 hours is a step back across midnight: 00:30 then 23:00 is 1.5 hours back, refused.
    await refusal(io(at(0), [HOUR_US / 2, -HOUR_US]), 'time-span', ambiguous(1, '23:00:00.0000', 0, '00:30:00.0000'));
    // A step forward of exactly 12 hours stays forward: 00:30 then 12:30.
    const twelveAhead = read(await io(at(0), [HOUR_US / 2, 12.5 * HOUR_US], 0));
    assert.deepEqual(visaTimesUs(twelveAhead), [utcUs(0, 30), utcUs(12, 30)], format);
  }
  // An XML end 2 s before its start wraps to the next day, so the call spans almost 24 hours and is refused.
  const s = await syntheticRun({ startMs: at(12), dett: false, visa: { offsetsUs: [HOUR_US] }, iotrace: { format: 'xml', offsetMinutes: 0 } });
  await writeFile(join(s.run.runDir, 'NITraces', 'invented-capture.xml'), ioTraceXmlExport([{ ...s.run.visaCalls[0], durationS: -2 }]));
  await refusal(convertRun({ runDir: s.run.runDir, stationRoot: s.station, utcOffset: 0 }), 'time-span', /invented-capture\.xml: its times span more than 12 hours \(from 13:00:00\.0000 to 12:59:58\.0000/);
});

test('T-008.5: a DETT export whose first row is at 00:00:00 is refused as possibly relative unless --utc-offset confirms the pair', async () => {
  // The first event at 12:00:00 UTC: an export in relative time, written as a clock, joins at +12:00 with no residual.
  const startMs = Date.UTC(2031, 2, 14, 12, 0, 0);
  const s = await syntheticRun({ startMs, dett: { offsetsUs: [0, 1, 125_000, 1_000_000] }, dettText: { offsetMinutes: 0 } });
  const first = s.run.dettTrace.events[0].epochUs;
  const clock = (rows) => rows.map((f, k) => [f[0], timeOfDayText((s.run.dettTrace.events[k].epochUs - first) * 1000n, 0, 7), ...f.slice(2)]);
  await writeFile(join(s.run.runDir, 'NITraces', 'invented-trace.txt'), dettTextExport(s.run.dettTrace, { rows: clock }));
  await refusal(convert(s), 'dett-text-relative-ambiguous', /first row of invented-trace\.txt is at 00:00:00.*\(\+12:00\).*absolute time format.*--utc-offset/);
  const tdms = read(await convert(s, { utcOffset: 720 }));
  assert.deepEqual([tdms.properties.utc_offset_minutes, tdms.properties.utc_offset_source], [720, 'operator']);
  await refusal(convert(s, { utcOffset: 60 }), 'utc-offset-mismatch', /--utc-offset \+01:00 does not agree with the DETT pair, which gives \+12:00/);
});

test('T-008.5: a call\'s end counts in the 12-hour span in the XML and the CSV: one call from 06:00 to 19:00 around T0 12:00 is refused', async () => {
  const startMs = Date.UTC(2031, 2, 14, 12, 0, 0);
  const s = await syntheticRun({ startMs, dett: false, visa: { offsetsUs: [-6 * HOUR_US] }, iotrace: { format: 'xml', offsetMinutes: 0 } });
  const long = [{ ...s.run.visaCalls[0], durationS: 13 * 3600 }];
  const nitraces = join(s.run.runDir, 'NITraces');
  await writeFile(join(nitraces, 'invented-capture.xml'), ioTraceXmlExport(long));
  await refusal(convertRun({ runDir: s.run.runDir, stationRoot: s.station, utcOffset: 0 }), 'time-span', /invented-capture\.xml: its times span more than 12 hours \(from 06:00:00\.0000 to 19:00:00\.0000/);
  await unlink(join(nitraces, 'invented-capture.xml'));
  await writeFile(join(nitraces, 'invented-capture.csv'), ioTraceCsvExport(long));
  await refusal(convertRun({ runDir: s.run.runDir, stationRoot: s.station, utcOffset: 0 }), 'time-span', /invented-capture\.csv: its times span more than 12 hours \(from 06:00:00\.0000 to 06:00:00\.0000 \+ 13:00:00\.0000/);
  // A call from 06:00 to exactly 18:00 spans 12 hours and is converted in both formats.
  const twelve = [{ ...s.run.visaCalls[0], durationS: 12 * 3600 }];
  await writeFile(join(nitraces, 'invented-capture.csv'), ioTraceCsvExport(twelve));
  assert.equal(read(await convertRun({ runDir: s.run.runDir, stationRoot: s.station, utcOffset: 0 })).groups.get('VisaCalls').channels.get('Time').values.length, 1);
  await unlink(join(nitraces, 'invented-capture.csv'));
  await writeFile(join(nitraces, 'invented-capture.xml'), ioTraceXmlExport(twelve));
  assert.equal(read(await convertRun({ runDir: s.run.runDir, stationRoot: s.station, utcOffset: 0 })).groups.get('VisaCalls').channels.get('Time').values.length, 1);
});

test('synthetic I/O Trace exports refuse durations that wrap at 24 hours', () => {
  const call = { epochUs: 0n, durationS: 0, call: 'custom call', type: '', statusCode: 0, statusName: '', processId: 1, threadId: 1 };
  for (const durationS of [24 * 3600, 25 * 3600]) {
    const long = { ...call, durationS };
    assert.throws(() => ioTraceXmlExport([long]), /duration must be less than 24 hours/);
    assert.throws(() => ioTraceCsvExport([long]), /duration must be less than 24 hours/);
  }
});

test('a custom time-of-day source uses duration when it omits an end time', async () => {
  const s = await syntheticRun({ dett: false, nitraceFiles: {} });
  const source = (durationS) => async () => ({
    calls: [{
      timeOfDayNs: 6n * 3_600_000_000_000n,
      time: '06:00:00.0000',
      durationS,
      statusCode: 0,
      processId: 1,
      threadId: 1,
      call: 'custom call',
      type: '',
      statusName: '',
    }],
    file: 'custom-source',
    timesOfDay: true,
  });
  const input = { runDir: s.run.runDir, stationRoot: s.station, utcOffset: 0 };
  await refusal(convertRun({ ...input, visa: source(13 * 3600) }), 'time-span', /custom-source: call 0 lasts more than 12 hours/);
  await refusal(convertRun({ ...input, visa: source(Number.NaN) }), 'bad-export', /duration that is not a finite nonnegative number/);
});

test('T-008.5: a DETT export in relative time is refused', async () => {
  const s = await syntheticRun({ dettText: { offsetMinutes: 0 } });
  const first = s.run.dettTrace.events[0].epochUs;
  const seconds = (rows) => rows.map((f, k) => [f[0], (Number(s.run.dettTrace.events[k].epochUs - first) / 1e6).toFixed(7), ...f.slice(2)]);
  await writeFile(join(s.run.runDir, 'NITraces', 'invented-trace.txt'), dettTextExport(s.run.dettTrace, { rows: seconds }));
  await refusal(convert(s), 'relative-time', /row 0 \(line 1\) has the time "0\.0000000", not an absolute time of day/);
  const clock = (rows) => rows.map((f, k) => [f[0], timeOfDayText((s.run.dettTrace.events[k].epochUs - first) * 1000n, 0, 7), ...f.slice(2)]);
  await writeFile(join(s.run.runDir, 'NITraces', 'invented-trace.txt'), dettTextExport(s.run.dettTrace, { rows: clock }));
  await refusal(convert(s), 'dett-pair', /row 0 \(line 1\).*relative time/);
});

test('T-008: --utc-offset takes +hh:mm or -hh:mm from -12:00 to +14:00', () => {
  assert.deepEqual(['+02:00', '-05:30', '+14:00', '-12:00', '-00:00'].map(parseUtcOffset), [120, -330, 840, -720, 0]);
  for (const bad of ['2:00', '+2:00', '+02', '+14:01', '-12:30', '+05:60', 'UTC']) assert.throws(() => parseUtcOffset(bad), RangeError, bad);
});

test('T-008: drs-convert --utc-offset dates an I/O Trace export, and a malformed one is a usage error', async () => {
  const s = await syntheticRun({ dett: false, iotrace: { format: 'csv', offsetMinutes: -300 } });
  const missing = spawnSync(process.execPath, [CLI, s.run.runDir, '--station-root', s.station], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no UTC offset/);
  const ok = spawnSync(process.execPath, [CLI, s.run.runDir, '--station-root', s.station, '--utc-offset=-05:00'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const summary = JSON.parse(ok.stdout);
  assert.deepEqual([summary.utc_offset_minutes, summary.utc_offset_source, summary.groups.VisaCalls], [-300, 'operator', 3]);
  const bad = spawnSync(process.execPath, [CLI, s.run.runDir, '--station-root', s.station, '--utc-offset', '5'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--utc-offset "5" must be \+hh:mm or -hh:mm/);
});

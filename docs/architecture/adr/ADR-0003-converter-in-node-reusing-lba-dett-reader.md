# ADR-0003: Write the converter in Node.js and reuse LBA's DETT reader

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-006, DRS-REQ-009

## Context

The DETT `.det` file opens only in DETT. DETT can export the trace as
delimited text, and it cannot open that text again (NI DETT manual:
`lvdett-api-ref/functions_file-menu.html`, "File Menu"). The trace table shows,
per event, a number, the time it occurred, the VI, the event, the thread ID, the
CPU ID and details (`lvdett-api-ref/functions_table-pane.html`, "Table Pane").
NI documents no reader for the `.det` format.

LBA already reads `.det` files without NI software, in Node.js:
- `nrbf.mjs` decodes the .NET binary serialization that a `.det` file uses,
  within limits. By default it refuses an input over 64 MiB or with more than
  1,000,000 records, each with a typed code, `limit-input` or `limit-records`
  (`ext-v2.0.1:experiments/dett-timing/nrbf.mjs:24-30`,
  `ext-v2.0.1:experiments/dett-timing/nrbf.mjs:221-241`;
  `ext-v2.0.1:docs/testing/test-plan.md:139`). `readDettTrace(bytes, limits)`
  passes a caller's limits on
  (`ext-v2.0.1:experiments/dett-timing/dett-events.mjs:63-65`).
- LBA's public trace has 188 events in 31,442 bytes
  (`ext-v2.0.1:experiments/dett-timing/fixtures/dett-1.6.7.expected.json:3-11`),
  and the reader counts 1,004 records in it: about 5.3 records and 167 bytes
  per event. The default record limit thus ends near 187,000 events. DETT
  keeps 100,000 events by default, and ADR-0014 asks the operator to raise
  that when a run has more.
- `readDettTrace` returns, for each message in stream order, `index`,
  `eventType`, `evtSubType`, `threadID`, `callChainID`, the `TimeStamp`
  (decimal seconds since 1904-01-01 UTC), and the same instant in Unix
  microseconds, exactly, and Unix milliseconds. It also returns `isOverflowed`,
  `startIndex` and `messageCount`
  (`ext-v2.0.1:experiments/dett-timing/dett-events.mjs:36-56`,
  `ext-v2.0.1:experiments/dett-timing/dett-events.mjs:63-116`).
- By design it never returns the machine name, the application name, call
  chains or descriptions (`ext-v2.0.1:experiments/dett-timing/dett-events.mjs:1-9`).
  So it gives no VI name and no details text.
- `selftest.mjs` checks it against a public trace and its expected decode
  (`ext-v2.0.1:experiments/dett-timing/selftest.mjs:31-32`).

In the operator's canonical capture run-a79502ec, the DETT text export has no
header row and seven tab-separated fields per row: the event number, the time
as an absolute time of day with seven decimal places, the VI, the event, the
thread ID, the CPU ID, and the details, which may be empty. Its rows are the
`.det` events one for one, in the same order. Each row's time is the `.det`
time in local time, to within one microsecond.

LBA is licensed 0BSD (`ext-v2.0.1:package.json:7`); this repository is MIT.

## Decision

1. The converter is a Node.js command-line program. It needs no NI software.
2. It vendors `nrbf.mjs` and `dett-events.mjs` from LBA at `ext-v2.0.1`
   unchanged, under `vendor/lba-dett/`, with a note of their tag, commit and
   SHA-256 per file. A change to them is a new vendoring, not an edit.
3. The `DettEvents` group takes the numbers and the time from the `.det` and
   the `VI`, `Event` and `Details` text from the `.txt` export.
   - Row `k` of the export belongs to event `k` of the `.det`.
   - The converter refuses the pair when the counts differ, when a row's number
     is not its position, or when a row's time differs from its event's time,
     after the UTC offset of ADR-0005, by more than 1 µs.
   - Without a `.txt` export, the text channels stay empty and the root
     property `absent_inputs` names it.
4. It writes `isOverflowed`, `startIndex` and `messageCount` as properties of
   the `DettEvents` group (ADR-0014).
5. **Reader limits.** The converter calls `readDettTrace` with
   `maxInputBytes` 256 MiB and `maxRecords` 8,000,000. That fits 1,000,000
   events at the public trace's density with about half again as margin.
   LBA's other limits stay as they are. `--dett-max-mib <n>` and
   `--dett-max-records <n>` set the two limits for one conversion. When the
   reader refuses with `limit-input` or `limit-records`, the converter refuses
   the run. Its message names the `.det`, LBA's code, the limit and two
   remedies: record again with Maximum Events at most 1,000,000 (ADR-0014), or
   pass the option with a higher limit.
6. It parses the NI I/O Trace XML or CSV export itself. Those exports are text
   (ADR-0014).

## Consequences

- The DETT timing that LBA's own cross-check measures
  (`ext-v2.0.1:experiments/dett-timing/crosscheck.mjs:6`) and the station's
  `DettEvents` group come from the same decoder.
- The VI names and details reach the station only through the operator's text
  export. They are review data and stay on the laptop (ADR-0015).
- The converter runs and is tested on any machine with Node.js (ADR-0013).
- A DETT release that changes the `.det` structure fails the decode with
  LBA's refusal codes. The station then waits for an LBA fix and re-vendors.
- The reader holds the whole trace in memory, as in LBA. The raised limits
  bound that; a trace near them needs a machine with memory to spare.

## Alternatives

- **The text export alone.** Rejected: it has only a local time of day, with
  no date and no UTC offset, no overflow state, and a precision that depends
  on the operator's format setting (NI DETT manual:
  `lvdett-api-ref/dialog-boxes_general-page-options-dialog-box.html`). A
  `.txt` without its `.det` is refused (ADR-0014).
- **LBA's default limits.** Rejected: they refuse a trace of more than about
  187,000 events, which the recording convention allows.
- **Reading the trace in LabVIEW.** Not possible: the toolkit's LabVIEW
  palette holds only the function that generates a user-defined trace event
  (NI DETT manual:
  `lvdett-api-ref/menus_categories_programming_dett_detracetool-mnu.html`,
  "Desktop Execution Trace Toolkit"). No VI reads a `.det` file.
- **A Python port of the reader.** Rejected: a second decoder of an
  undocumented format would need its own proof against the same fixture.
- **A DIAdem DataPlugin for `.det`.** Rejected for the same reason, and it
  would run only inside DIAdem.

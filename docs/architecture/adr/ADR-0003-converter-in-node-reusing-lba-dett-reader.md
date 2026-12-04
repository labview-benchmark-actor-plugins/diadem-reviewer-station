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
  within fixed limits (`ext-v2.0.1:experiments/dett-timing/nrbf.mjs:24`,
  `ext-v2.0.1:experiments/dett-timing/nrbf.mjs:221`).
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
5. It parses the NI I/O Trace XML or CSV export itself. Those exports are text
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

## Alternatives

- **The text export alone.** Rejected as the default: it has only a local time
  of day, with no date and no UTC offset, and its precision depends on the
  operator's format setting (NI DETT manual:
  `lvdett-api-ref/dialog-boxes_general-page-options-dialog-box.html`). ADR-0014
  keeps it as the fallback when no `.det` exists.
- **Reading the trace in LabVIEW.** Not possible: the toolkit's LabVIEW
  palette holds only the function that generates a user-defined trace event
  (NI DETT manual:
  `lvdett-api-ref/menus_categories_programming_dett_detracetool-mnu.html`,
  "Desktop Execution Trace Toolkit"). No VI reads a `.det` file.
- **A Python port of the reader.** Rejected: a second decoder of an
  undocumented format would need its own proof against the same fixture.
- **A DIAdem DataPlugin for `.det`.** Rejected for the same reason, and it
  would run only inside DIAdem.

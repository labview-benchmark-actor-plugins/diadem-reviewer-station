# ADR-0014: Record the DETT trace and the NI I/O Trace by one convention beside the capture

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-009, DRS-REQ-013

## Context

LBA does not record either trace. At the tag, its extension (`src`, `media`,
`package.json`) names no `.det` or `.nitrace` file; its test plan has the
operator save the DETT trace in the run folder for the timing cross-check
(`ext-v2.0.1:docs/testing/test-plan.md:139`). The
documentation leaves several things to the operator:

- **DETT keeps a bounded number of events.** By default the toolkit keeps
  100,000 events and then discards the oldest. The Data tab sets Maximum Events
  and, under When Exceed Limit, Discard Oldest or Stop Tracing; it can also log
  the trace to a `.txt` file while it runs (NI DETT manual:
  `labview-desktop-execution-trace-toolkit/memory-considerations.html`,
  `lvdett-api-ref/functions_data-tab.html`). LBA's reader reports whether a
  `.det` overflowed, its start index and its message count
  (`ext-v2.0.1:experiments/dett-timing/dett-events.mjs:111-113`).
- **DETT's text export follows the Options dialog box**: absolute or relative
  time and its format (ADR-0005).
- **NI I/O Trace keeps the latest 1000 calls by default.** Older calls are
  dropped from the capture window; the call history depth is set in its
  options, and file logging writes each call as it is recorded (NI I/O Trace
  help: `iotrace.chm/CaptureOptions.html`, "Capture Options";
  `iotrace.chm/LoggingCapturedData.html`, "Logging Captured Data to File").
- **NI I/O Trace exports cannot be imported again**; the `.nitrace` file can,
  and exports can be made from it later. The CSV export holds only a summary
  (`iotrace.chm/ExportingCapturedData.html`;
  `iotrace.chm/SavingCapturedDataTrace.html`). The local help documents the
  text and CSV exports; it does not document the XML export.

The operator's canonical capture run-a79502ec has a folder `NITraces` in the
run folder with one `.det`, its `.txt` export, one `.nitrace`, and its `.xml`
and `.csv` exports. The CSV has no header row and no call number. The XML has a
root element `iotracelog` with one `call` element per call (type, description,
process and thread), its status, and `input` and `output` elements stamped
with a time. Neither export numbers the calls, so a dropped call cannot be
seen in them.

## Decision

1. **Where.** The traces of a run go to `<run folder>\NITraces\`:
   - exactly one `.det` file, saved from DETT, and its `.txt` export with an
     absolute time of day, tab-separated, with DETT's default columns;
   - exactly one `.nitrace` file, saved from NI I/O Trace, and its `.xml`
     export; a `.csv` export is optional and used only when there is no
     `.xml`.
   The converter refuses a folder with two files of one kind (`.det`, `.txt`,
   `.nitrace`, `.xml` or `.csv`), and names them. It also refuses a `.txt`
   without its `.det`: the `.det` holds the reference clock (ADR-0004) and the
   overflow state, and the text has neither.
2. **When and where.** Both traces are recorded on the capture's host, in the
   same session. They start before the capture and stop after it. The
   converter does not refuse a partial trace. It records, per input, the first
   and last time on the axis (DRS-REQ-013), so a gap is visible.
3. **No silent loss.**
   - DETT: Maximum Events above the run's events and at most 1,000,000, the
     number the converter's reader limits are sized for (ADR-0003), or When
     Exceed Limit set to Stop Tracing. The converter copies `isOverflowed`,
     `startIndex` and `messageCount` to the `DettEvents` group and marks an
     overflowed trace in the layout's title.
   - NI I/O Trace: a call history depth above the run's calls, or file logging
     to an I/O Trace Capture file. The converter records the export's call
     count and its first and last time. A trace that starts after the capture
     starts is marked.
4. **The XML parser rests on the schema of the operator's exports**, not on NI
   documentation. It refuses an element it does not know rather than guessing.

## Consequences

- One rule, met by run-a79502ec as recorded, lets the converter find every
  input without asking.
- The operator's habits become checkable: an overflow, a late start or an
  early stop shows in the run's properties and layout.
- What would change this decision:
  - a relative time format in the DETT export: refused (ADR-0005);
  - a CSV-only I/O Trace export: accepted, with fewer fields;
  - traces kept outside the run folder: a `--traces` option naming the folder,
    with the same rules.

## Alternatives

- **Accept any number of trace files and merge them.** Rejected: two traces of
  one kind in one run folder are more likely a mistake than a split session.
- **Refuse a partial trace.** Rejected: a trace that missed the start is still
  worth reviewing; the recorded span tells the specialist what is missing.
- **Read the `.nitrace` file.** Rejected: only NI I/O Trace opens it
  (`iotrace.chm/LoggingCapturedData.html`), and the exports carry the calls.

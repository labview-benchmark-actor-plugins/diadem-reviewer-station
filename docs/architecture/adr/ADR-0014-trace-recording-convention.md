# ADR-0014: Record the DETT trace and the NI I/O Trace by one convention beside the capture

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-009, DRS-REQ-013, DRS-REQ-024, DRS-REQ-028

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

## Amendment 1 (2026-12-07): the trace check before DIAdem

Raised by #73. DETT and NI I/O Trace remain manual steps. LBA guides the
developer to save them into the run folder (LBA-REQ-129), and calls the
station's trace check before it opens DIAdem (DRS-REQ-024). The check does not
change how the converter reads a trace. It adds:

1. **One reading.** `inspectTraces()` in `src/convert.mjs` holds the trace
   part of `convertRun`: the listing of `NITraces`, the `.det` and its `.txt`,
   the UTC offset and the I/O Trace export. `convertRun` and the check both
   call it. The check also asks whether the traces alone would make the
   converter refuse the `Uniform` group (DRS-REQ-011). A check with no `fail`
   finding therefore means that `tools/open-review.ps1` does not refuse the
   run for a trace reason. Like that entry, the check gives no `--utc-offset`.
2. **Timing against the capture.** The capture spans `durationMs` of
   `capture.json` from its start. Decision 2 still holds, and the converter
   still converts a partial trace. But a trace with no events or calls, or one
   whose span does not overlap the capture's, cannot be reviewed with this
   run, so it fails the check. A trace that extends more than **2 s** before
   the capture's start or after its stop warns, because its events there
   cannot be matched to frames; within 2 s there is no finding. Decision 2's
   margin before and after the capture is therefore best kept within 2 s. A
   longer one warns, and the developer confirms that the events outside the
   capture are not needed.
3. **Missing pieces warn.** The converter accepts a `.det` without its `.txt`,
   and a `.nitrace` without an `.xml` or `.csv` export (it never reads the
   `.nitrace`). Both warn, because the review then lacks the VI names and the
   pair's UTC offset, or the I/O Trace calls. A run with no trace files warns,
   because traces are optional, except a confirmed Linux capture (DRS-REQ-028):
   LBA writes both root `plane` and `meta.plane` as `LINUX`. Only that agreement
   suppresses the absence warning; missing, unknown or conflicting fields retain
   it. The review host and absolute metadata paths are not capture-origin evidence.
   Actual traces still receive all normal checks.
4. **The expected offset.** LBA passes the host's UTC offset at the capture
   start. A DETT pair whose offset differs from it modulo 24 hours fails with
   the code `utc-offset-mismatch` of ADR-0005, amendment 1, item 2: the `.txt`
   was exported in another time zone or setting.
5. **A full call history.** NI I/O Trace keeps 1000 calls by default and drops
   the oldest beyond that (NI I/O Trace help, Capture Options). An export of
   exactly 1000 calls whose first call is more than 2 s after the capture
   start therefore warns: decision 3's call history depth was probably not
   raised, and the calls before it were dropped.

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

## Amendment 2 (2026-12-08): LBA 3.1.0 trace inbox

Raised by the Windows manual-run workflow for LBA 3.1.0 and DRS-REQ-029. This
amendment supersedes decision 1's one-XML and required-pair constraints for
that workflow; existing binary DETT pairs and single-file exports remain
supported.

1. **Collection.** LBA waits until Stop and an operator confirms both NI
   writers have stopped, then copies the one `dett.txt` and the complete
   `niiotrace.xml`, `niiotrace.000001.xml`, `niiotrace.000002.xml`, ... set
   unchanged from `%USERPROFILE%\NITraces` into the run's `NITraces`. LBA does
   not set the NI split size and does not copy an incomplete family.
2. **Capture offset.** LBA records the capture-start and capture-stop UTC
   offsets in `capture.json` as `meta.utcOffsetMinutes` and
   `meta.stopUtcOffsetMinutes`. DRS uses the recorded capture-start value and
   refuses local-time trace dating if the two values differ; it never uses the
   review machine's current time zone.
3. **Text-only DETT.** DRS parses the default seven-column absolute-time
   `dett.txt` without inventing a `.det`. It retains the text and records
   `source_format=text-only` and `overflow_status=unknown`; binary overflow,
   start-index and message-count fields remain absent. Legacy `.det`/`.txt`
   row-by-row validation remains unchanged.
4. **Split XML.** DRS accepts one base XML and its contiguous six-digit parts.
   Each part is parsed as a separate document, then calls are appended by
   numeric part order with duplicate boundary calls preserved. The combined
   input is bounded to 256 MiB. A gap, missing base, competing family or
   oversized set is refused. CSV remains the fallback only when no XML set is
   present; `.nitrace` is still not parsed.
5. **One rule.** `inspectTraces()` applies the same file discovery and time
   rules to conversion and the read-only trace check. The check covers the
   copied run, not the source inbox; a copied set alone does not establish
   trace completeness or a passing review.

## Amendment 3 (2026-12-08): decimal-comma times in the NI I/O Trace XML

Raised by #106. A Windows guest's NI I/O Trace XML export wrote every `input`
and `output` time with a comma before its fraction (`hh:mm:ss,ffff`). Its
elements and attributes were those of the operator's exports, and its DETT
text used a period. The probable cause, not yet confirmed by the operator, is
the guest's regional format. Decision 4 still holds: the parser accepts only
forms it knows.

1. **Either separator in the XML.** An `input` or `output` time is a time of
   day `hh:mm:ss`, optionally followed by a period or a comma and 1 to 9
   fractional digits. Both separators give the same nanoseconds. Any other
   form is refused with `bad-export`: a separator without digits, more than
   nine digits, a second separator, or any other character.
2. **One separator per writer.** One NI writer uses one regional format. An
   export whose fractional times mix the period and the comma is refused with
   `bad-export`, naming the line and call of the differing time and of the
   first. Each file of a split set (amendment 2, item 4) is checked so on its
   own first, so a part that mixes them is refused with `bad-export` naming
   that part. Only a set whose files each use one separator, but not the same
   one, is refused with `split-traces`, since its files then come from
   different sources. Whole-second times carry no separator and mix with
   neither.
3. **DETT text and CSV unchanged.** DETT text times remain period-only, as the
   native evidence shows; a comma there is refused with `relative-time`, as
   before. The CSV fallback is unchanged until a native comma-locale CSV
   sample exists: its fields are still split on commas, so a comma in its
   start time is refused with `bad-export`.
4. **One rule.** Conversion and the read-only trace check still share one
   path (amendment 2, item 5), so they accept and refuse the same exports.
   The tests use synthetic exports only; native comma-locale acceptance is
   pending.

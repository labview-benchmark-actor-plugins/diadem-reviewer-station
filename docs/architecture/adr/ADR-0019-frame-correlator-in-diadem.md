# ADR-0019: The frame correlator in DIAdem

- Status: Proposed
- Date: 2026-12-05
- Traces to: DRS-REQ-023, DRS-REQ-015

## Context

The operator's acceptance test for DIAdem adoption is a LabVIEW frame
correlator with extended capabilities (#35). Its baseline is LBA's correlator
at `labview-benchmark-actor@3101cbb:experiments/mprr-capture-ring/frame-correlator.mjs`.
Its curves and missing values are at lines 3-6 and 102-188; its cursor commands
at lines 575-593; and its marker commands at lines 286-593. Its marker frame
tolerance is at line 221 and `labview-benchmark-actor@3101cbb:src/captureMarkers.ts:16`.

The station's one-cursor layout and causal picture are defined by ADR-0006
and ADR-0007. ADR-0008 defines markers and trace stepping; ADR-0009 defines
run alignment and REPORT; ADR-0010 defines frame-interval analysis.
The proposed layout in PR #29 uses a binary search and a backward scan for
the written frame (`b74ccb6:diadem/review.vbs:187-207`).

## Decision

1. **Parity.** The layout offers these capabilities on one cursor:

| # | LBA's correlator does | The station does |
| --- | --- | --- |
| P1 | Charts the CPU, RAM and disk curves; per-disk write and read MB/s; and per GPU the utilization, dedicated memory out of the total, power and temperature. It says "not reported by this GPU" or "not sampled" where a value is missing (lines 3-6, 102-188; LBA-REQ-113). | Shows the same curves in areas 1 to 3 of ADR-0006, each in its own unit. A missing value is a gap, and the frame's text box names each curve that is not reported or not sampled, with E5's reason (#91). run.tdms keeps a value a GPU did not report as no value, so both read "not sampled". |
| P2 | Has a red line that is dragged, or stepped with the arrow keys, Home and End (lines 575-593). | Uses the crosshair cursor. User commands step it to the previous or next written frame, to the first and to the last. |
| P3 | Shows the captured picture at the line (lines 260-270). | Shows the latest written frame at or before the cursor (DRS-REQ-015). |
| P4 | Adds a marker at the line with a label, lists the markers, steps through them with `[` and `]`, and removes one with Undo (lines 286-593; LBA-REQ-114, LBA-REQ-115). | Shows LBA's markers in area 6 and the channel table, and steps to the previous or next marker. It adds a station marker at the cursor, with a label of at most 80 characters, and removes it (ADR-0008). The run folder stays unchanged (DRS-REQ-014). |
| P5 | Gives a marker its own frame, admitted within 200 ms (line 221; `src/captureMarkers.ts:16`). | Shows, in the text box beside the causal frame, the nearest frame and its distance (ADR-0007, decision 3). |
| P6 | Opens on a chosen frame, such as the peak-write frame at STOP (`labview-benchmark-actor@3101cbb:src/extension.ts:1855-1865,1938-1950`). | Delivered through the E7 `open` command, which takes a start instant or marker id and puts the cursor there (#55); the entry command takes neither. |
| P7 | Exports a clip between two markers (`labview-benchmark-actor@3101cbb:src/captureClip.ts:185-271,320-374`; LBA-REQ-105). | Makes a REPORT with one page per written frame between two markers, saved under the station's run folder. |

2. **Extensions.** The layout also offers:

| # | Capability | Builds on |
| --- | --- | --- |
| E1 | **Trace at the frame.** Shows the DETT events and NI I/O Trace calls from the shown frame up to the next written frame: their counts, plus the first VI and the first call. It updates with the picture. | ADR-0006, areas 4, 5 and 8 |
| E2 | **Step by trace.** Steps the cursor to the previous or next DETT event of a chosen type or VI, or to the next VISA call slower than a chosen duration. The picture follows. | ADR-0008, decision 4 |
| E3 | **Frame timing.** Shows a histogram of `Interval_s`. Every gap is an event that the cursor can step to; a gap is an unwritten frame, or an interval above twice the run's median written interval. | ADR-0010 (histogram, peak detection) |
| E4 | **Compare runs.** Aligns two runs on an anchor and shows each run's frame at the aligned cursor, side by side. | ADR-0009, decision 2 |
| E5 | **Report at the cursor.** Makes one REPORT page with the picture, every curve's value and the E1 list at the cursor's instant, saved under `<stationRoot>\run-<uuid>\reports\`. | ADR-0009, decision 3 |
| E6 | **Speed.** Records the median and maximum delay from a cursor step to the new picture over 100 steps, with E1 shown. The limit, set by the operator after the first real measurement (#48): median at most 1000 ms and maximum at most 2000 ms. | DRS-REQ-015, criterion 3 |
| E7 | **Local agent control.** A local agent drives the correlator from the same machine, without the GUI. One command surface (a CLI, plus the same commands as a local stdio MCP server, no network listener) opens a run at an instant or marker (P6); sets and steps the cursor by frame, marker, trace event, slow VISA call and gap (P2, E2, E3); reads the cursor state as JSON (instant, `ShownRow`, curve values, the E1 list); adds and removes a station marker (P4); and makes the P7 and E5 reports. Each command returns an exit code and one line of cause. By default, names that can carry customer content (VI names, VISA resources, marker labels, paths) are replaced by stable salted hashes; only the operator reveals them, per run. Every command is logged locally with its latency. | DRS-REQ-018 (DIAdem automation route), ADR-0008, ADR-0019 decisions 3-4, DRS-REQ-016 (#35) |

3. **Correlation channels.** The converter adds these channels to `Frames`.
   Rows are 1-based, as DIAdem counts them. Every comparison here, including
   ties, windows and `ShownRow`, uses the exact integer nanoseconds behind each
   group's `Time` channel, not `Time_s`. Frames have millisecond instants and
   traces have microsecond instants (`src/convert.mjs:240-248`).

   From FC-INDEX on, the converter computes every group's `Time_s` as
   `Number(instantNs - t0Ns) / 1e9`, where `instantNs` is the row's integer
   instant and `t0Ns` is `unixMsToNs(startMs)`. This covers frames, resources,
   GPU, markers, DETT events and I/O Trace calls, replacing the formulas at
   `src/convert.mjs:240-242` and `:539`. Equal instants have bit-identical
   `Time_s`, and a later instant never has a smaller `Time_s`. For a run shorter
   than 24 hours, comparing `Time_s` gives the same order as comparing
   instants, ties included: at 86,400 s float64 spacing is about 1.5e-11 s,
   far below 1 ns. Cursor search and correlation channels therefore agree.
   `Time_s` values move by at most 0.5 ns plus float rounding;
   DRS-REQ-007's tolerances of 1e-7 s, 1e-9 s and 1 µs still hold.

| Channel | Type | Value |
| --- | --- | --- |
| `ShownRow` | int32 | The last written row whose instant is at most this row's instant, or 0 when there is none. This is the same tie rule as `DrsFrameRows` in `diadem/review.vbs`, which keeps the last packet on a tie (`b74ccb6:diadem/review.vbs:187-207`). |
| `PrevWrittenRow` | int32 | The last written row whose instant is strictly before `ShownRow`'s instant, or 0 when there is none or `ShownRow` is 0. |
| `NextWrittenRow` | int32 | Of the written rows whose instant is strictly after this row's instant, the last at the earliest such instant, or 0 when there is none. |
| `Gap` | int32 | 1 when the row is unwritten, or when it is written and its `Interval_s` is above twice the group property `interval_median_s`; otherwise 0. On a written row it is 0 when `Interval_s` or the median is NaN. |
| `DettCount`, `VisaCount`, `MarkerCount` | int32 | On a written row, the number of rows of `DettEvents`, `VisaCalls` and `Markers` in its window, or 0 when the window is empty or the input is absent. On an unwritten row the value is -1 regardless of inputs. |
| `FirstDettRow`, `FirstVisaRow`, `FirstMarkerRow` | int32 | On a written row, the first row of that window in its group, or 0 when the window is empty or the input is absent. On an unwritten row the value is 0 regardless of inputs. |

   Only the last written row at each instant owns a window; it is the row
   `ShownRow` and `DrsFrameRows` pick on a tie. Its window starts at its
   instant and ends just before its `NextWrittenRow`'s instant. When
   `NextWrittenRow` is 0, the window has no end and includes every later row.
   An earlier written row at that instant has an empty window, so its counts
   and first rows are all 0, not -1 (which means unwritten). The cursor never
   reads these rows because `ShownRow` never points at them. `PrevWrittenRow`
   and `NextWrittenRow` retain their strictly earlier and strictly later
   instant rules for stepping. Every `DettEvents`, `VisaCalls` and `Markers`
   row at or after the first written instant is counted in exactly one window;
   rows before the first written instant are in no window.

   Setting the cursor to `PrevWrittenRow`'s `Time_s` or `NextWrittenRow`'s
   `Time_s`, when the value is nonzero, makes `DrsFrameRows` show that row.
   The Node test checks this property.

   The float64 `Frames` group property `interval_median_s` is the median of
   the finite `Interval_s` values of the written rows. For an even count it is
   the mean of the two middle values. It is NaN when there are no finite
   values, including when there are fewer than two written rows. The first
   written row's interval is NaN (`src/convert.mjs:319-324`).

   These channels are additive. The root keeps `drs_schema` =
   `diadem-reviewer-station/run@1`, because a reader that ignores unknown
   channels is unaffected.

4. **Cursor command.** The command finds the packet row with the binary
   search used in PR #29 (`b74ccb6:diadem/review.vbs:187-195`). The search
   compares `Time_s`, which by decision 3 orders rows exactly as their instants
   do for runs shorter than 24 hours. For a cursor set to any row's `Time_s`,
   it finds the last packet at or before that row's instant. It reads `ShownRow`
   from the packet row, then the counts and the first rows from row `ShownRow`.
   When `ShownRow` is 0, there is no picture and no E1 list. It does no
   backward scan and no scan of the trace groups, so a cursor step costs
   O(log n) plus one PNG load.
   A context menu step (P2, P4, E2, E3) builds, on its first use after the
   review opens, the list of rows it can stop at, with their `Time_s`, and then
   finds its place by binary search, so it scans no channel from the cursor;
   a change in a channel's length rebuilds the list (#77). The list is one
   object that each later step with the same filter searches in place, so a
   step copies no list, and a filter's key holds a numeric threshold exactly
   (#81). The step sets the
   cursor, picture and text box and leaves VIEW's `AutoRefresh` on, so VIEW
   redraws only what changes; it calls no `View.Refresh`. DIAdem's help
   advises turning `AutoRefresh` off only for a script that changes many
   properties or channel contents. On the laptop's real run, a `View.Refresh`
   of the review layout, or turning `AutoRefresh` back on, redrew all of it in
   about 0.8 s, against under 0.1 s for a step that let VIEW redraw what
   changed (#77). `UIAutoRefreshSet` is not
   used: it governs updates for changes to channel data and properties, which
   a step does not make.
   The live layout refuses a missing `ShownRow` channel or a different row
   count from `Time_s` and rolls back the open. Older converted files must be
   regenerated with the current converter into a new station output; there
   is no legacy backward-scan fallback.

   After P4 adds or removes a station marker, the layout re-runs conversion of
   that run and reloads it, keeping the cursor instant.

5. **Agent control (#35).** One command surface is offered as a CLI and as a
   local stdio MCP server with the same commands; it opens no network listener.
   `open` takes a run folder, station root and optional instant or marker id.
   `cursor.set` sets the cursor; `cursor.step` steps by frame, marker, DETT
   event type or VI, VISA call slower than a duration, or gap. `state` returns
   JSON with the instant, `ShownRow`, curve values with units and the E1 list.
   `marker.add` and `marker.remove` edit a station marker. `report.cursor`
   makes the E5 report and `report.clip` makes the P7 report (#35; ADR-0019,
   decision 1, P7; ADR-0009, decision 3).

   Each command returns an exit code and one line of cause, following
   DRS-REQ-018, criterion 2. A driver interface separates this contract from
   DIAdem: the DIAdem driver uses the automation route of DRS-REQ-018, and a
   stub driver serves tests without DIAdem (#35).

   Redaction is on by default. VI names, VISA resource strings, marker labels
   and paths are replaced in command output and logs by `h:` plus the first 12
   hexadecimal characters of HMAC-SHA-256, keyed by a per-station salt that
   never leaves the station root. An operator-set reveal flag is stored under
   the station root per run. Counts, rows, instants relative to `startMs`,
   durations, units and curve values are never redacted (#35).

   A local JSONL log records every command's arguments, exit code and latency
   under `<stationRoot>\run-<uuid>\agent\`. It is never committed
   (DRS-REQ-016). Copilot builds the contract and stub (FC-AGENT-API); the
   laptop builds the DIAdem driver (FC-LAYOUT) (#35).

   The DIAdem driver (`--driver=diadem`, `src/agent-diadem-driver.mjs`)
   runs every command in the open DRS Review through
   `diadem/agent-bridge.vbs` and the review's own commands, and checks what
   VIEW shows against `run.tdms` (#55). Its `report.cursor` and
   `report.clip` call `DrsReportCursor` and `DrsReportClip(fromRow, toRow)`
   of decision 6; the driver resolves the clip's selectors to `Markers` rows
   as the stub does, and their `[DRS-REPORT:<code>]` refusals keep their code
   and message. The stub follows decision 6 too: the same names (as
   `stub-<name>.json`), page rows, 200-page limit and refusals, so stub and
   DIAdem answer the same inputs alike (#55).

6. **Reports (E5, P7; #55).** `diadem/report.vbs` makes both reports as PDF
   files exported from DIAdem REPORT, one page at a time, under
   `<stationRoot>\run-<uuid>\reports\`. The review's context menu has
   **Report at cursor** and **Report clip between two markers...**, and the
   functions `DrsReportCursor`, `DrsReportClip(fromRow, toRow)` and
   `DrsReportClipByIds(fromId, toId)` return the path, the page count and the
   elapsed ms, so the E7 DIAdem driver calls the same code. A refusal raises
   an error whose text starts `[DRS-REPORT:<code>]` and saves nothing.
   - **Page.** The instant, the frame shown there (or for a P7 page, its own
     written frame, also one of several written at the same instant) and its
     picture, every `Resources` and `Gpu` curve's value with its unit and
     sample instant, and that frame's interval and E1 trace (counts, first VI
     and first call) with up to 8 rows each of the DETT events, I/O Trace
     calls and markers of its window, then how many more there are. Each
     missing state is stated on the page, not left out: no written frame yet,
     a picture missing from the capture folder, a curve not sampled (before
     the first sample, after the last or NaN), a trace input not in the run,
     an empty window. Text from the run is shown as text, never evaluated by
     DIAdem.
   - **Dense pages.** Every line is on the page; none is left out. The
     lines go beside the picture at 1.5 % of the page height; when they do
     not fit, also below the picture, at 1.5 %, 1.25 % and then 1 %, and
     then in two columns beside the picture at 1 %. A line too long for its
     column goes on in the next lines; when no layout holds the wrapped
     lines, each long line is cut to one line ending in `...`. 1 % (about
     6 pt on the letter landscape page DIAdem 2026 exported on the laptop)
     is the smallest size: a page that still does not fit is refused
     (`report-too-dense`), for E5 and for any P7 page, and nothing is saved.
   - **Line width.** Every line but the title is in Courier New (installed
     on every Windows), so its width is bounded, not averaged: a UTF-16 code
     unit below U+1100 counts 0.6 em, Courier New's fixed advance; every code
     unit from U+1100 up counts 1.2 em. That holds every East Asian Wide and
     Fullwidth block of the BMP, both halves of a surrogate pair and glyphs
     from a fallback font, so a width is never under-estimated; a few narrow
     characters above U+1100 (such as `…` or `→`) are counted wide, which
     costs only room. Wrapping and the
     `...` cut both use these bounds, and read a line only as far as its
     column's rows hold, so a text of any length (a DETT event detail has no
     limit) costs at most a column of lines. A text size is a percentage of the page
     height, so a column's width in em is its width in percent of the page
     width divided by size × height/width. DRS sets each report sheet's own
     orientation to landscape and reads that sheet's height/width ratio from
     DIAdem; it does not set the paper size, which DIAdem sets only for all
     of REPORT, the operator's setting.
   - **Clip ends.** Any two rows of the `Markers` group, LBA's or station
     markers, by row (1-based, as the Data Portal shows them) or by marker id.
     In the context menu a row is entered as `#` followed by digits only
     (`#3`), and any other input is an id; a marker whose id itself starts
     with `#` is chosen by its row. An id must match exactly one marker: an
     id that two or more markers share is refused as ambiguous
     (`marker-not-found`), and the operator chooses by row.
     The first marker must be the earlier: the clip is the closed interval
     from its instant to the second's, so a written frame at either marker is
     in it, and each written frame in it, tied frames included, gets its own
     page in time order. The same marker twice (`clip-same-marker`), a first
     marker after the second (`clip-order`), a marker that is not in the run
     (`marker-not-found`, also for an empty id, which LBA markers written
     without an id have), a run without markers (`no-markers`, by row or by
     id) and two
     markers with no written frame between them (`empty-clip`) are refused.
   - **Page limit.** A clip has at most 200 pages; more written frames are
     refused (`clip-too-long`) before any page is made. DIAdem builds and
     exports each page while the review waits: on the laptop's real run a
     clip took about 1.5 s per page (#55), so 200 pages keep DIAdem busy for
     about 5 minutes and give a PDF of about 40 MB. The operator chooses
     closer markers for a longer stretch.
   - **Files.** The name comes from the instants: `cursor-at-+S.SSSSSSs.pdf`
     and `clip-+S.SSSSSSs-to-+S.SSSSSSs.pdf`. A taken name gets `-2` up to
     `-99`, then the report is refused (`report-exists`); a file is never
     replaced, as the PDF is written under a new temporary name
     (`~partial-<name>-<token>.pdf`, the token 12 hex digits from a random
     GUID made by Windows, not from the clock, or the next free name, so a
     partial file left by a report that stopped is never appended to) and
     moved to its name only when every page is in it. The reports folder is
     checked again, creating nothing, against the same run folder before
     every page's export, before the publish and before the removal of the
     unfinished file (as T-014.1 asks of the converter): a refusal there is
     `report-target` and names the unfinished file it left. After every
     export the unfinished file must exist (else `report-failed`, naming the
     page), and its size and last-written time are recorded. One test decides
     ownership: the file exists with the recorded size and last-written time.
     Before every export after the first and before the publish, after the
     folder's check, the file must still be owned, else `report-target`: it
     changed or disappeared, and nothing is exported or published (an empty
     folder put in place of `reports` passes the folder's check, but would
     otherwise get the later pages alone). The file is removed only while the
     folder passes its check and the file is owned; otherwise it is left and
     named. The window between a check and DIAdem's own write cannot be closed
     from VBScript. A reports folder that cannot be created (a file of that
     name, or a run folder that denies it) is `report-target`. The reports
     folder must be in
     the station's folder for the run (`report-target`): never in a
     `captures\run-*` folder, in the LBA run folder, in any folder holding an
     LBA run file (or a `run-<uuid>` folder holding `NITraces`, by its long
     name when the path gives an 8.3 short name), in any `NITraces` folder,
     in the target of a `NITraces` link or junction (in a folder above it, or
     `%USERPROFILE%\NITraces`, resolved with Node.js because VBScript cannot
     read a junction's target), or through a link or junction (DRS-REQ-014). The report
     only reads `run.tdms` and the capture's pictures. A review DRS did not
     open (`not-drs-review`), a cursor without a position (`no-cursor`), a
     `DRS Report` sheet already in REPORT (`report-busy`) and a failed export
     (`report-failed`) are refused too; the operator's REPORT sheets are left
     as they were. Every page is exported with `Append` TRUE: on the laptop's
     DIAdem 2026 an export with `Append` FALSE wrote no file (#55).

7. **Compare runs (E4; #86).** `tools\open-review.ps1 -RunFolder <A>
   -CompareRunFolder <B>` converts both runs and opens run A's review with
   run B beside it. The anchor follows ADR-0009 decision 2:
   - `-AnchorRunClose <n>`: the `n`-th DETT run-close event (type 26) in
     time order, `n` = 1 by default; or
   - `-AnchorMarker <id or label>`: one row of `Markers`, a capture or a
     station marker, matched first by exact id, then by exact label.
   - Node finds both anchors before DIAdem is contacted. A run without the
     anchor (no DETT input, fewer than `n` run-close events, no such marker)
     or with two matching markers is refused with exit code 4 and its
     reason; it is never aligned anyway. Two anchors, `n` < 1, a run
     compared with itself (also through a junction or link), or two runs
     with the same folder name or one station copy (through a junction or
     link under the station root, including a link to a missing folder) is
     exit code 2. Both runs are checked before
     either is converted.
   - **Alignment.** `diadem/compare.vbs` loads run B's `Frames` group into
     the review as `DRS Compare run B` and adds to each run's `Frames` a new
     channel `AlignedTime_s` = `Time_s` − that run's anchor, with DIAdem's
     `ChnOffset` (free offset). `Time_s` is not changed. This is the manual
     offset of DIAdem's synchronization: its dialog (`ChnResample…`)
     resamples the channels onto one new time channel, which would replace
     the frame rows and cannot carry the text `Image` channel.
   - **View.** The cursor stays run A's `Time_s`; the aligned instant is
     `u` = cursor − run A's anchor. Each run shows the last written frame at
     or before it (decision 4). Run A's frame is the review's own lookup on
     `Time_s` at the cursor, so its text and picture agree. Run B's frames
     are moved onto run A's time in whole nanoseconds, `(ns(t) − ns(anchor
     B) + ns(anchor A)) / 1e9` with `ns(v) = floor(v·1e9 + 0.5)`, and then
     looked up the same way. Frames of both runs at the same offset from
     their anchors are then shown at the same cursors; floating-point
     subtraction would split such ties. Run B has its own picture and text
     areas, beside run A's. The text names the anchor, both anchor instants and the offset,
     and each run's state: its frame (index and aligned instant), `before its
     first frame` or `after its last frame`; run B's picture is empty in the
     last two. Run A's own areas keep the review's frame at the cursor.
   - Station markers are not edited while two runs are compared, and the E7
     agent drives a single review only.

## Consequences

- Correlation is computed in Node and tested without DIAdem.
- DIAdem only looks values up.
- E4 and E5 use DIAdem's own synchronization and REPORT (ADR-0009). E4
  takes the manual-offset part of the synchronization, `ChnOffset` into a
  new channel (decision 7).
- Each station marker edit costs one conversion and one reload.
- A change to decision 3 changes approval check A3's baseline in the same PR, and the PR names it.
- From FC-INDEX on, the `Time_s` of frames, resources, GPU and markers can move by up to about 0.5 ns. Approval baselines A1 and A3 record the new values, and the FC-INDEX PR names them.
- Approval check A7 records the E7 transcript on the synthetic run (#35).

## Alternatives

- **Compute everything in VBS at each cursor event.** Rejected: it scans the
  trace groups on every step, and it can only be tested on the laptop.
- **Keep LBA's webview and only link to DIAdem.** Rejected: the webview has no
  DETT, NI I/O Trace, DataFinder or REPORT, and its curves share one normalized
  axis (ADR-0006).

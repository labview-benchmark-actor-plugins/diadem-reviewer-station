# ADR-0021: Open a run as a workbench of worksheets that share one investigation context

- Status: Proposed
- Date: 2026-12-06
- Traces to: DRS-REQ-015, DRS-REQ-023

## Context

ADR-0006 puts the whole review on one VIEW sheet, "DRS Review", with eight
areas on one cursor. That sheet is the frame correlator (ADR-0019), and it
works: one cursor reads frames, curves, DETT events, VISA calls and markers at
one instant (DRS-REQ-015).

A specialist, however, arrives with a question from one domain:

| Specialist | Question |
| --- | --- |
| Anyone opening the run | Where should I look? |
| LabVIEW developer | Which VI and which DETT event did it? |
| Instrument engineer | Which VISA call was it, and how slow was it? |
| Performance engineer | What was the machine doing? |
| Reviewer | What changed between two runs? |
| Whoever signs off | What did we find, and where is the evidence? |

On one sheet each of them reads seven areas that answer someone else's
question, and the dense trace areas 4 and 5 compete for space with the
picture (ADR-0006, consequences; #48).

DIAdem 2026's help (the `.chm` files shipped with the product; topic paths
are inside them) documents:

- A VIEW layout holds several worksheets, each split into areas. "Transfer
  to REPORT" makes a report page from the current worksheet; a video or a
  Python graphic transfers only its last display
  (`GenView/genview/VIEW_OVERVIEW.htm`, "DIAdem VIEW").
- Cursor synchronization works inside a worksheet: areas that use the cursor
  dimension X follow the cursor (`GenView/genview/VIEW_Synchronisation.htm`,
  "Cursor Synchronization"). "You can synchronize several axis systems in a
  worksheet over the reference axis" (`GenView/genview/VIEW_OVERVIEW.htm`).
  Areas whose data are not physically related, such as a time signal and a
  spectrum, should use different cursor dimensions (the same topic).
- Each worksheet has its own cursor
  (`Scriptview/properties/VIEW_property_Cursor_IToSheetInt.htm`, "Property:
  Cursor for Sheet"), and a cursor names its worksheet
  (`Scriptview/properties/VIEW_property_Sheet_IToCursorMasterInt.htm`).
- `OnActiveSheetChanged` runs when the active worksheet changes, and passes
  the new and the old worksheet. NI's own example copies the cursor's `Mode`,
  `Type`, `X1`, `Y1`, `X2`, `Y2`, `P1` and `P2` from the old worksheet to the
  new one (`Scriptview/events/VIEW_events_ActiveSheetChanged.htm`, "Event:
  OnActiveSheetChanged"). DIAdem does not carry the cursor between worksheets
  by itself; a script does.
- `OnCursorChanged` runs when the cursor moves, when its mode or type
  changes, and when the active area changes, and passes the cursor
  (`Scriptview/events/VIEW_events_CursorChanged.htm`).
- If an event's user command has an error, DIAdem aborts it without an error
  message and writes the error only to the DIAdem logfile (both event
  topics above).
- `Sheet.Activate` makes a worksheet active
  (`Scriptview/methods/VIEW_method_Activate_IToSheetInt.htm`), and
  `Sheet.ActiveArea` returns its active area
  (`Scriptview/properties/VIEW_property_ActiveArea_IToSheetInt.htm`).
  `TagTemporary` holds any value and is not saved with the layout;
  `TagStored` holds a string and is saved
  (`Scriptview/properties/VIEW_property_TagTemporary_IToSheetInt.htm`,
  `Scriptview/properties/VIEW_property_TagStored_IToSheetInt.htm`).
- `SetZoom` sets the section that a 2D axis system shows
  (`Scriptview/methods/VIEW_method_SetZoom_ITo2DChartInt.htm`). `XBegin` and
  `XEnd` are read-only and return the X range of the last display; they are not
  valid when the Y scaling is `n systems [phys.]`
  (`Scriptview/properties/VIEW_property_XBegin_ITo2DChartInt.htm`,
  `Scriptview/properties/VIEW_property_XEnd_ITo2DChartInt.htm`). The station's
  charts use `n axes [phys.]` (`fca0ea6:diadem/review.vbs:163`, `:178`).
- `GlobalDim` declares a global variable that keeps its value while DIAdem
  runs, until the script engine restarts; only `ScriptCmdReset` deletes it.
  `ItemInfoGet` tells whether it already exists (`ComOff/GlobalDim.htm`,
  "Command: GlobalDim").
- `OnShowingContextMenu` and `OnContextMenuPointSelected` add items to a VIEW
  context menu and report the area and the item chosen
  (`Scriptview/events/VIEW_events_OnContextMenuPointSelected.htm`).

The station already tags and guards its sheet. In PR #29 the layout script
sets `TagTemporary = "drs-review/run@1"` on "DRS Review"
(`fca0ea6:diadem/review.vbs:211`); registers `DrsCursorChanged` only once
(`:213-215`); restores the previous `OnCursorChanged` value on a failed open
(`:77`, `:100`); and the handler returns at once on any other sheet
(`:250-255`). DRS-REQ-021 already adds a second sheet, "DRS Ecosystem Review"
(ADR-0018).

## Decision

1. **A run opens as a workbench.** The layout script builds these worksheets
   for one run. Each carries `TagTemporary = "drs-review/<role>@1"`.

| Worksheet | Role tag | Answers | Areas | Builds on |
| --- | --- | --- | --- | --- |
| DRS Orient | `orient` | Where should I look? | A text box with the run's duration, written and unwritten frames, `interval_median_s`, gap count, DETT, VISA and marker counts, and each curve that is not reported or not sampled; the `Interval_s` histogram, on its own cursor dimension; a table of gaps and markers | ADR-0010, ADR-0019 E3 |
| DRS Review | `run` (unchanged) | What happened at this instant? | ADR-0006's eight areas, unchanged | ADR-0006, ADR-0007, ADR-0019 |
| DRS DETT | `dett` | Which VI and which event? | DETT events by type, full height; events per VI; the context strip | ADR-0008 decision 4, ADR-0019 E1, E2 |
| DRS I/O Trace | `iotrace` | Which call, how slow? | VISA call durations, full height; the calls slower than the E2 threshold; the context strip | ADR-0019 E1, E2 |
| DRS Resources | `resources` | What was the machine doing? | CPU, RAM, disk and GPU, each in its own unit, full height; the results of ADR-0010's analyses; the context strip | ADR-0006 areas 1-3, ADR-0010 |
| DRS Compare | `compare` | What changed between runs? | Two runs aligned on an anchor, each with its frame | ADR-0009 decision 2, ADR-0019 E4 |
| DRS Findings | `findings` | What did we find? | Station markers as the findings, with label and instant; the E5 page; the P7 clip | ADR-0008, ADR-0019 P4, P7, E5 |

   The context strip is one text box: the context's instant, the shown frame,
   and E1's counts and first VI and call. It is text only; the picture stays
   on DRS Review. "DRS Review" keeps its name, its tag and its areas, so T-015,
   E6 and `diadem/check-synthetic.vbs` are unchanged.

   A **timeline** is a 2D axis system whose X is a `Time_s` channel or an
   aligned time channel of ADR-0009, decision 2. The layout script records
   which areas are timelines when it builds them, and for each DRS worksheet
   with a timeline its offset `o` in seconds between its timelines' X and
   the `Time_s` of the run open on DRS Review. All timelines of one
   worksheet share one `o`, because the worksheet has one cursor: `o` is 0
   for `Time_s`. DRS Compare's aligned time channel of each run is that
   run's `Time_s` less its anchor instant (ADR-0009, decision 2), so every
   run's anchor is at X = 0. On that axis, `o` is the reviewed run's
   `Time_s` less the aligned X of the same sample of that run, which is the
   reviewed run's anchor instant. Runs aligned by cross-correlation instead
   leave the reviewed run unshifted, so there `o` is 0. The second
   run's own shift onto the aligned axis is only its frame lookup (below) and
   never enters `o`; its rows enter the conversion below only as fixed
   boundaries, so the same aligned X always maps to the same instant. The
   context's instant and section are
   always in that run's `Time_s`. Applying the context to a worksheet
   subtracts `o` from the instant and from both section endpoints, and
   storing from it adds `o` back, so DRS Compare's aligned plots take part in
   the transfer. That sum is rounded, and cursors are free (`arbitrary`
   mode, `diadem/review.vbs`) and may sit anywhere, not only on a sample, so
   every conversion through `o` or an anchor preserves order instead of
   trusting the sum. Each conversion uses rows whose values on both sides
   are known. Between a run's `Time_s` and its aligned X, they are the rows
   of every group of that run. Between the context and DRS Compare's
   aligned X, they are the rows of both runs: each of the reviewed run's
   rows has its `Time_s` and its aligned X, and each of the second run's
   rows has its aligned X and, as its context-side value, its aligned X
   plus `o`, moved to the nearest representable value that keeps every row
   in the same order on both sides. Where rows of both runs share one
   aligned X, the reviewed run's `Time_s` is that row's context-side value.
   A position exactly on a row's value takes that row's
   own value on the other side. Any other position takes the converted
   sum, kept strictly between the other-side values of the two rows that
   bracket it (the nearest representable value inside, if rounding put the
   sum on or past either). A position before the first row or after the
   last takes the converted sum, kept strictly before the first row's or
   after the last row's other-side value in the same way. Where the two
   bracketing rows' other-side values are adjacent representable values,
   which happens when rows of the two runs differ on the aligned axis only
   by rounding, no value lies strictly between them. The position then
   takes the earlier row's other-side value: no row lies between that row
   and the position, so every lookup with `<=` selects the same rows as the
   position did, and a round trip returns the cursor onto that earlier row.
   A section converts both its endpoints by this rule. If its converted end
   is then not after its converted begin, which a section narrower than one
   rounding step can cause, the end takes the next representable value
   after the begin, so a zoomed section never collapses and always passes
   decision 4's check.
   A round trip
   therefore returns a frame's exact
   `Time_s`, which DRS Review's frame lookup compares with `<=`
   (`diadem/review.vbs`), and on DRS Compare the exact aligned X of a
   frame of the second run. A cursor before a row of either run, however
   close, stays before it, so DRS Review and DRS Compare show the same
   frames as the worksheet the cursor was moved on. `Time_s` itself is
   never rewritten. A
   histogram or any other plot whose X is not time is not a timeline. It uses
   its own cursor dimension, and it never sets or receives the instant. A DRS
   worksheet without a timeline, such as DRS Orient, neither reads nor
   receives the context.

2. **One investigation context, kept by the station.** The context is one
   instant and one X section: the last ones the specialist used on a timeline
   of a DRS worksheet. The station keeps them in one global variable, declared
   with `GlobalDim` only when `ItemInfoGet` says it does not exist.
   - When the cursor changes on a DRS worksheet whose `ActiveArea` is a
     timeline, `OnCursorChanged` stores the cursor's `X1`, plus the
     worksheet's `o`, as the instant.
   - When the worksheet changes and the old one is a DRS worksheet with a
     timeline, `OnActiveSheetChanged` stores the section read with `XBegin`
     and `XEnd`, plus the worksheet's `o`, from its active timeline, or from
     its first timeline when the active area is not one. A section zoomed by
     hand therefore travels.
   - When the new worksheet is a DRS worksheet with a timeline, the same
     command checks the context, sets the worksheet cursor's `X1` to the
     instant less the worksheet's `o`, whichever area is active, and applies
     the section, less that `o`, to each of its timelines with `SetZoom`.
     The layout script puts every timeline of a worksheet on one cursor
     dimension and any other plot on another, so the `X1` set here is the
     timelines' instant even when the picture, the table or the context strip
     is the active area. While it applies the context, the command marks the
     context as being applied, and `OnCursorChanged` stores nothing while that
     mark is set. The command clears the mark when it returns, also on
     failure, so a cursor event raised by its own `X1` change never
     overwrites the saved context.
   - A worksheet without a `drs-review/` tag, or a DRS worksheet without a
     timeline, is never changed, and passing through one keeps the context.
     DRS Review → DRS DETT → another worksheet → DRS Review shows the instant
     last used on DRS DETT.

   Copying the cursor straight from the old worksheet, as NI's example does,
   would lose the instant on such a detour. It would also copy a histogram's
   X as if it were a time.

   Everything else follows from the instant. The shown frame, the E1 window,
   the nearest marker and the gap flag are lookups in the correlation channels
   (ADR-0019, decision 3). The workbench stores no selection of its own.

   One run is open at a time, because the open refuses a Data Portal that is
   not empty (DRS-REQ-018, criterion 2). DRS Compare is the exception: it maps
   the instant to the second run through the anchor of ADR-0009, decision 2.

3. **Drilling down is a tab click.** Because the context travels, a specialist
   who puts the cursor on an event in DRS DETT and clicks the DRS Review tab
   sees the frame at that event. Context-menu items such as "Show the frame"
   and "Add a finding here" come later. They call the same commands as E7
   (`cursor.set`, `marker.add`), so the GUI and the local agent share one
   command surface. E7's `state` does not depend on which worksheet is active.

4. **Handlers fail visibly and leave other worksheets alone.** DIAdem hides an
   event command's error, so every DRS handler:
   - returns at once on a worksheet without a `drs-review/` tag, as
     `DrsCursorChanged` does today;
   - checks the context before it applies it: an instant that is a finite
     number, and a section whose end is after its start;
   - writes the cause into its worksheet's context strip or caption before it
     raises or returns, and then leaves the cursor and the context unchanged;
   - is registered once, and restored on a failed open, as `OnCursorChanged`
     is today.

   The post-launch registration check of #59 covers `OnActiveSheetChanged` as
   well as `OnCursorChanged`.

5. **E6 stays on DRS Review.** E6 is measured on DRS Review, with E1 shown, as
   ADR-0019 defines it. On a cursor step, the workbench adds only the store of
   one instant. T-024 measures E6 on the same real run with and without the
   other worksheets and their handlers, and reports both.

6. **A new requirement.** After PR #29 merges, because #29 changes `srs.md`
   and `rtm.csv`, the SRS gains:

   > **DRS-REQ-024: Specialist workbench.** The review layout shall offer,
   > beside DRS Review, the worksheets of ADR-0021, decision 1, and switching
   > between them shall keep the investigation context.
   >
   > 1. On the laptop, the layout script builds every worksheet of decision 1
   >    that the phase under test and the phases before it deliver
   >    (decision 7), from an authorized, converted real run. Each worksheet
   >    carries its role tag. T-015 passes unchanged.
   > 2. Switching to a DRS worksheet with a timeline leaves its cursor's `X1`
   >    equal to the instant last used on a timeline of a DRS worksheet, and
   >    each of its timelines showing the section read when the last DRS
   >    worksheet with a timeline was left, including a section zoomed by
   >    hand, both in the run's `Time_s` less the worksheet's offset `o`
   >    (decision 1; `o` is 0 except on DRS Compare's aligned axis). For each
   >    delivered DRS worksheet W with a timeline, the sequence DRS Review →
   >    W (cursor moved) → a worksheet without a DRS tag → DRS Review shows
   >    the instant set on W, and the reverse sequence, with the cursor moved
   >    on DRS Review, leaves W's `X1` at that instant less W's `o`. On DRS
   >    Compare this runs on runs aligned on an anchor after the reviewed
   >    run's start, so `o` is not 0, and includes round trips that put the
   >    cursor exactly on a frame's `Time_s`: DRS Review then shows that
   >    frame, not the one before. It also puts the cursor on a station
   >    marker 1 ns before a frame, and at an instant 0.5 ns before a frame
   >    that is on no row: DRS Review then shows the frame before that frame
   >    in both cases. A cursor 0.5 ns before the reviewed run's first row
   >    leaves DRS Review with no written frame at or before the cursor. A
   >    round trip DRS Compare → DRS Review → DRS Compare with the cursor
   >    exactly on a frame of the second run whose aligned X is on no row of
   >    the reviewed run, with anchors whose sum with that aligned X is not
   >    exact, returns DRS Compare's `X1` to that aligned X exactly, and DRS
   >    Compare then shows that frame of the second run, not the one before.
   >    With anchors and a station marker of the second run chosen so that
   >    the marker and a frame of the reviewed run are at the same
   >    whole-nanosecond offset from their anchors, differ on the aligned
   >    axis only by rounding and have adjacent context-side values, a
   >    cursor strictly between the two rows returns from the same round
   >    trip onto the earlier row, and both runs show the same frames as
   >    before the round trip. A section zoomed on DRS Compare whose two
   >    endpoints lie strictly between the two rows' aligned X returns from
   >    the same round trip with its end after its begin, and no worksheet
   >    shows a cause. A
   >    cursor moved on the histogram of
   >    DRS Orient does not change the instant, and entering or leaving DRS
   >    Orient leaves the context and DRS Orient's cursor unchanged.
   > 3. A worksheet without a DRS tag, created by the test and holding no
   >    data, keeps its cursor and its areas after every DRS handler has run.
   > 4. E6 is recorded on DRS Review with and without the other worksheets, on
   >    the same real run. With them, the median and the maximum are within the
   >    limit the operator sets for E6.
   > 5. On the real run, for each delivered DRS worksheet with a timeline in
   >    turn, the test activates the worksheet without a DRS tag, sets the
   >    context's section to one whose end is not after its start, and
   >    activates that DRS worksheet. Each shows the cause; its cursor, its
   >    sections and the context are unchanged; and every run-folder file's
   >    name, size and SHA-256 are unchanged.
   > 6. Only verdicts and timings are recorded (DRS-REQ-016).
   >
   > Verification: Test (T-024).

7. **Order of work.** Nothing here changes DRS Review, `diadem/review.vbs` or
   E6's conditions before #29 merges and the operator sets E6 (#55).
   - Phase 1: context transfer, DRS Orient, DRS DETT and DRS I/O Trace. They
     re-home areas that already exist.
   - Phase 2: DRS Resources and DRS Findings.
   - Phase 3: DRS Compare, with E4.
   - Phase 4, adopted only if measured: on DRS Review, replace areas 4 and 5
     with one point per frame from `DettCount` and `VisaCount`, and keep each
     event on DRS DETT and DRS I/O Trace. It is adopted only if E6 and #48's
     measurement on the same real run are faster and DRS-REQ-015, criterion 1
     still holds. It would amend ADR-0006.

   Each phase is accepted when T-024 passes all six criteria over the
   worksheets delivered by that phase and the phases before it. Phase 1 is
   therefore accepted on DRS Review, DRS Orient, DRS DETT and DRS I/O Trace.
   Criteria 2, 3 and 5 apply to every worksheet delivered with a timeline.
   DRS-REQ-024 is satisfied only when Phase 3 is accepted. Phase 4 changes
   no criterion.

## Consequences

- Each specialist reads a worksheet built for one question. DRS Review stays
  the hub, and the correlator does not change.
- Any worksheet becomes a report page through DIAdem's "Transfer to REPORT".
  DRS Findings needs no new report code beyond E5 and P7. A report holds run
  data, so it stays under the station root and is never committed
  (DRS-REQ-016).
- The instant is the only state, so the GUI and E7 cannot disagree about it.
- The station registers one more event, and #59's check grows by one event.
- The station leaves one global variable in the DIAdem session. Only
  `ScriptCmdReset` deletes it.
- A timeline must not use the Y scaling `n systems [phys.]`, because `XBegin`
  and `XEnd` are not valid there.
- The worksheets can be checked only on the laptop, because DIAdem runs only
  there (ADR-0013).

## Not verified

T-024 must establish these, on the laptop, before Phase 1 is accepted:

- Whether setting `X1` from `OnActiveSheetChanged` also runs `OnCursorChanged`
  on the new worksheet.
- Whether `OnActiveSheetChanged` runs when a script calls `Sheet.Activate`, as
  well as on a tab click.
- Whether the areas of inactive worksheets cost time during a cursor step on
  DRS Review.
- Which cursor dimension a worksheet cursor's `X1` reports when the worksheet
  holds a timeline and a plot on another cursor dimension. Phase 1 is not
  accepted unless the `X1` that decision 2 sets lands on the timelines'
  dimension while a non-timeline area is active.
- What the station's event registrations and the context do after
  `ScriptCmdReset`. The help says only that it deletes global variables.

## Alternatives

- **Keep one sheet and add areas.** Rejected: every specialist reads areas that
  answer someone else's question, and dense areas crowd the picture (#48).
- **One layout per specialist.** Rejected: each needs its own load, and no
  cursor is shared. DIAdem's sheet-change event works within one layout.
- **Rely on DIAdem to keep the cursor across worksheets.** Rejected: each
  worksheet has its own cursor, and NI's example copies it with a script.
- **Copy the cursor from the old worksheet to the new one, as NI's example
  does.** Rejected: a detour through a worksheet without a DRS tag loses the
  instant, and a histogram's X would be copied as a time (decision 2).
- **A picture on every worksheet.** Deferred: each picture costs one PNG load
  per step. The context strip names the frame, and DRS Review is one click
  away.

# diadem-reviewer-station — Test Plan

> Standards baseline: `repo-standards-review` v0.15.0. Test cases follow
> ISO/IEC/IEEE 29119-3. Test IDs are `T-NNN`; each traces to the requirements
> it verifies.

## Test cases

Native DIAdem trials use only operator-authorized real captures and actual
ecosystem snapshots. Synthetic fixtures remain valid for host-free regressions,
not native acceptance. Do not edit a capture or manufacture a missing event to
complete a case. Record an unavailable case as **not exercised**, keep its gate
open, and keep all real-derived state and images on the laptop.

| ID | Requirement | Level | Approach |
| --- | --- | --- | --- |
| T-001 | DRS-REQ-001 | Repository | Run `python3 .repo-standards-review/check_consumer.py` and assert exit 0; assert that the `consumer-check` job ran green on the pull request and on the push to `develop`, and that the `main` and `develop` rulesets require it. |
| T-002 | DRS-REQ-002 | Documentation | Assert that the `wiki-validate` job passed on the pull request with `problem_count` 0. After the merge into `develop`, assert that the `wiki-publish` job pushed the wiki and that its `--check` of a fresh clone exited 0. |
| T-003 | DRS-REQ-003 | Repository | Feed the guard step the head branches `feature/x`, `develop`, `release/0.1.0` and `hotfix/0.1.1`; assert that it fails the first two and passes the last two; assert that the `main` ruleset requires the check. |
| T-004 | DRS-REQ-004 | Documentation | Clone the published wiki; seed its head with `projectbuddy-wiki` at `946469e` into a throwaway PostgreSQL 19 cluster, never a shared database; assert that `seed` accepts it and that `project --commit <head>` reports 0 findings with exit 0. |
| T-005 | DRS-REQ-005 | Unit, and laptop | Convert a generated synthetic run with every input; read `run.tdms` back with a TDMS reader and assert the groups, channels, lengths, time order, waveform properties and root properties of ADR-0002 and ADR-0009, with `source_digest` equal to an independent computation over the run's inputs; convert it without traces and assert `absent_inputs`. On the laptop, open a real run's `run.tdms` in Measurement Data Viewer 0.6.0 and record pass or fail of criterion 5, with no run data. |
| T-006 | DRS-REQ-006 | Unit | Fetch `dett-1.6.7.det` and `dett-1.6.7.expected.json` from `labview-benchmark-actor` at `ext-v2.0.1`; assert the trace's SHA-256 equals `sha256` in the expected file; decode with the vendored reader and assert each listed field equal. Runs on CI with no NI software. |
| T-007 | DRS-REQ-007 | Unit | Generate a run with instants known to the microsecond in every input, including a DETT event 1 µs after `T0` and one input with a deliberate offset; assert every `Time_s` and `Time` within the stated tolerances, the root properties, and that the offset is kept. |
| T-008 | DRS-REQ-008 | Unit | With the process time zone set to one zone, convert synthetic pairs recorded at another offset, at an offset that changes mid-export, with and without `--utc-offset`, with an agreeing and a mismatching `--utc-offset`, at -05:00, at offsets in the ambiguous band (+12:00, +14:00] with and without `--utc-offset`, over 12 hours, and in relative time, and NI I/O Trace XML and CSV exports with no pair, with and without `--utc-offset`, with `T0` just after local midnight and calls on both sides of it, with a first DETT row at 00:00:00 with and without `--utc-offset`, and with one XML and one CSV call whose end, not its start, makes the span over 12 hours, and XML and CSV calls at 09:00 and 22:00 around `T0` at 00:00, at 23:00 and 01:00 around `T0` at 12:00, out of order by 1 ms and by exactly 1 s, steps back of 1.001 s, of 1.2 s in two steps and of exactly 12 hours, calls at 13:00 and 01:30 and at 13:00 and 12:00 around `T0` at 13:00, at 23:00, 11:30, 23:00 and 11:30 around `T0` at 12:00 and at 20:00, 09:00 and 20:00 around `T0` at 20:00, calls under 1 s apart across midnight (00:00:00.5 then 23:59:59.8 around `T0` at 00:00, and 23:59:59, 00:00:00.5 then 23:59:59.8 around `T0` at 23:00), 00:30 then 23:00 and 00:30 then 12:30 around `T0` at 00:00, an XML end 2 s before its start, and call ends that make a span across midnight over 12 hours, and a DETT pair over 13 hours and across midnight; assert the offset properties, the calls' UTC times, or the refusal and its message (`test/utc-offset.test.mjs`). |
| T-009 | DRS-REQ-009 | Unit | Feed `NITraces` folders with duplicate single-file kinds (`.det`, `.txt`, `.nitrace`, `.csv`) and DETT pairs with a missing row, a renumbered row and a row 2 µs off, including bad-time rows before and after the renumbered row and 100,000 malformed rows after row 0; assert first-record refusals and named files/rows. Parse a CSV of 20,000,000 `a` lines and a DETT text of 130,000,000 line ends; assert input limits refuse before exhausting memory. Assert that a matching pair fills the text channels and that a `.det` alone is converted with `absent_inputs`. Spy on `readDettTrace` for `maxInputBytes` 256 MiB and `maxRecords` 8,000,000; with `--dett-max-records 500`, assert the public trace names the file, `limit-records`, the limit and both remedies (`test/dett-limits.test.mjs`). Parse single-document NI I/O Trace XML and CSV exports, including a negative status, and assert the `VisaCalls` channels and CSV fallback only when no XML exists. Preserve the XML parser's security and normalization cases: unknown elements, DTD, invalid XML 1.0 characters/references (including zero-padded references), invalid `]]>`, comments containing `--` or ending in `-`, misplaced/malformed/non-UTF-8 declarations, invalid whitespace, references or CDATA outside the root, over-limit text, CRLF/lone-CR normalization and tab/reference normalization (`test/nitraces.test.mjs`). Text-only DETT and split XML behavior are covered by T-029; do not treat a lone `.txt` or a valid split family as a refusal here. |
| T-010 | DRS-REQ-010 | Unit | Convert a synthetic run with each LBA marker kind, DETT User Defined events and a `markers.station.json`; assert the `Markers` rows, their times, fields and order (by integer nanoseconds, so a DETT tag and a station marker at 1.005 ms stay a tie in source order); convert again and assert the same rows. Add station markers with the converter's writer; assert that it writes only `markers.station.json` in the station's run folder, keeps earlier entries, and refuses a station root in a run, a label over 80 characters, a non-finite `instantMs`, a `createdAt` that is not ISO 8601 or names a day its month lacks (2031-02-30, on add and on read), a non-finite or negative `lockTimeoutMs` and a sidecar it cannot read, and that a conversion refuses such a sidecar; run writers concurrently, in one process and in separate `node` processes, and assert that every marker survives or a writer is refused `busy` with nothing lost, that a lock held by another writer is waited for about 2 s, refused `busy` and left in place, that a lock whose body another writer replaced is left in place on release, and that a lock whose body cannot be written is removed while a foreign lock put in its place, an empty decoy or a body replaced in place is left (T-010.3). |
| T-011 | DRS-REQ-011 | Unit | Generate resource and GPU samples at known irregular times with one gap over 0.5 s and one of exactly 0.5 s; assert the grid start, the interpolated values against a reference computed from the input files, the NaN points, the waveform properties and the unchanged raw groups. |
| T-012 | DRS-REQ-012 | Unit | Generate DETT events and NI I/O Trace calls at known instants, including some on bin starts; assert the channels, their waveform properties, each bin, the sums per channel and the sums of each 100 bins; with curves and events together, assert that the bins start with the 0.1 s grid. Assert that a group over its size limit is refused, naming `--uniform-max-mib`. |
| T-013 | DRS-REQ-013 | Unit | Convert synthetic runs with an overflowed DETT trace, a trace that starts after the first frame and a complete trace; assert the span, overflow, count, clock, lag and `late_start` properties. |
| T-014 | DRS-REQ-014 | Unit | Make a synthetic run folder read-only, record each file's name, size and SHA-256, convert it with a `markers.station.json`, and assert the conversion succeeds, writes only under `<stationRoot>` and leaves the listing unchanged; assert that a `<stationRoot>` inside `captures\run-*` is refused, and that one equal to or inside any LBA run folder (a folder holding a run marker such as `capture.json`, wherever it is) is refused while one holding earlier `run-<uuid>\run.tdms` outputs is accepted (T-014.4); assert that a station run folder swapped for a link into the run while a station marker is added (during the lock wait, just after the lock is taken, just before the staging open, during the staging write) is refused `root-in-run` with the run folder unchanged and no staging file left in it; and that a station root swapped for a link into a run after `run.tdms` is staged is refused before the rename. |
| T-015 | DRS-REQ-015 | Windows unit, laptop | Host-free Windows tests restore overwritten root values and the cursor and context menu callbacks after a failed open, which also removes the frame timing sheet, and refuse missing or incomplete indexes; the launch guards of the live route (contention, abandoned ownership, release after each launch) are tested against a DIAdem stub on every platform (T-018). Cursor regressions preserve causal/nearest ties and bound a 100,000-packet gap to 20 time reads and one `ShownRow` read. P1 (#91): the text box must name each resource and GPU curve with no value at the cursor, with E5's reason (before the first sample, after the last, no value), at 7 stand-in cursors and at every step of the converted synthetic run, where the names must equal the agent stub's not-sampled curves. On a converted synthetic run of 20,000 frames, with gaps, DETT events, I/O Trace calls and markers, every step of the context menu (`test/review-steps.test.mjs`, E6, #77) must reach the row that an independent model of the step gives and run the review's cursor callback once, write the text box once while VIEW's `AutoRefresh` stays on, never call `View.Refresh` or turn `AutoRefresh` off and on again (either redraws the whole layout), load the picture at most once and read at most 32 values plus three binary searches' worth, 3 × ⌈log2(n + 1)⌉, in all; only a step's first use after the review opens, with that type, VI or duration, may read whole channels, at most three, while a VI that DIAdem cannot read in one block is read row by row. These counts are host-free and measure no time. Each filter's steps must get one list object (`Is`), made by its first step and searched in place, with no block read after; thresholds that differ beyond 15 digits must get lists of their own; a VI of NoValue or an empty value must match the empty VI whether the VI channel is read in one block or row by row; and the first frame step after the review opens must make the same calls and block reads as the next. The E6 timing script, `diadem/time-steps.vbs`, runs against a stand-in clock that moves when VIEW draws (1 ms for a step's changes, 50 ms for a whole redraw after a `View.Refresh`, drawn when the message queue is processed) and 1 ms per block read. On the 20,000-frame run with tied VISA calls and DETT events, and on one with no gaps and all markers at one time, its report must give the first sample, each kind's first step (its list included), places and tied rows, and the count, median and maximum of moves, moves to a new picture, stationary and boundary steps that an independent count gives, with no whole redraw inside any sample; the callbacks without a redraw take none; and it must refuse a review already stepped, or with its cursor moved, even back. A review opened again must forget every step's state, even after a step's move was cut short (`test/review-open.wsf`). Separately, on the operator's laptop, run the layout script on an authorized, converted real run; step the cursor through the positions of criterion 2 and compare the picture and text box with the recorded frames; time 100 cursor steps, and the 100 steps of E6 with `diadem/time-steps.vbs` (step 3). Report each position's verdict, including any not exercised, and the median and maximum times on the pull request, with no run data. |
| T-016 | DRS-REQ-016 | Repository | Run the data-boundary check against test commits holding each refused file kind and a run folder name with a UUID; assert that each fails, and passes once listed in `test/fixtures/APPROVED.md` with a link; assert that the check runs on pull requests and pushes to `develop`. |
| T-018 | DRS-REQ-018 | Unit, and laptop | With DIAdem stubbed (`DRS_DIADEM_STUB`, `test/helpers/diadem-stub.ps1`), run `tools/open-review.ps1 -RunFolder -StationRoot` with LBA's exact command line (`powershell.exe` on Windows, `pwsh` elsewhere, so CI runs it) for each cause of criterion 2 (including a DRS Review already open, which `diadem/review.vbs` marks as a session refusal, a run folder that is not on a local drive, and each station file the entry needs) and assert its exit code from the table under DRS-REQ-018, one line on stderr, empty stdout, an unchanged run folder (tree digest) and the stub's record of DIAdem contact, including a session refusal reported after DIAdem's own words about the user command (code 7), and on Windows a station copy of the run held open as DIAdem holds a loaded review's file (code 7, the copy unchanged); assert that success prints only `DRS Review opened` with empty stderr, that a DIAdem the entry started is shown and marked for emptying (`DrsLaunchFresh` 1) while an open DIAdem, or a started one joined by another DIAdem before the review command, is not (`DrsLaunchFresh` 0), and that the launch mutex is released after each launch (`test/open-review.test.mjs`). On the laptop, starting with no DIAdem open, open an authorized real run from LBA and assert exit 0 after `DrsLaunchResult` reports the layout built, with DIAdem visible on DRS Review; a second launch then gives code 7. |
| T-019 | DRS-REQ-019 | Unit | Validate `diadem-support.json` against its schema; assert that each listed release is named in section 1 of `diadem-python-integration.md`; with a stubbed DIAdem of an unlisted release, assert that `tools/open-review.ps1` refuses it with code 5 and its fix hint before DIAdem is contacted and before anything is written (`test/open-review.test.mjs`). |
| T-020 | DRS-REQ-020 | Unit | Convert synthetic snapshots with one repository per normalized status and per level L0 to L4, one `UNKNOWN` and one `local` scope; read `requirements.tdms` back and assert each property, channel and label; assert that a wrong schema name and a malformed file are refused before any write, a station root inside an LBA run folder is refused, and that nothing is written outside `<stationRoot>`. |
| T-021 | DRS-REQ-021 | Windows unit, and laptop | On the laptop, build the Ecosystem Review sheet from a converted actual ecosystem snapshot; check the table, including the `alw-judge` conclusion beside the level for a repository with a run and `none` for one without, if both occur. In **Repositories**, select a cell and choose **Show details for &lt;repository&gt;** from its context menu; choose a different row the same way, then return to the first. Check that the heading, requirements and API elements match only the named repository each time. Check the scope, build time and `heuristic` for every level below L4. Record verdicts and unavailable cases, never invented rows. The host-free Windows test exercises the menu handlers, not native event delivery. |
| T-022 | DRS-REQ-022 | Unit, and laptop | With DIAdem stubbed, run `tools/open-requirements.ps1 -Snapshot -StationRoot` for each cause of criterion 2 and assert its exit code, its one line and an unchanged snapshot file (`test/open-requirements.test.mjs`); on the laptop, open a converted actual ecosystem snapshot and assert exit 0 after DIAdem reports the sheet built. |
| T-023 | DRS-REQ-023 | Unit, and laptop | The Node test checks ADR-0019 decision 3's correlation channels on a synthetic run with known answers and on a run without traces. For a written frame 166.6669921875 ms after `startMs` and a marker at `instantMs` 166.666992 (both 166,666,992 ns after `T0`), assert their `Time_s` values are equal and the frame's `MarkerCount` counts the marker. At exactly another written frame's instant, assert a DETT event and an I/O Trace call are each counted in that frame's window. For two written frames at one instant with a DETT event, an I/O Trace call and a marker in their interval, assert only the later frame counts them, the earlier frame's three counts and three first rows are 0, and both frames have the same `NextWrittenRow`. For each of `DettEvents`, `VisaCalls` and `Markers`, assert the sum of counts over written rows equals the number of that group's rows at or after the first written instant. For every row of `DettEvents`, `VisaCalls` and `Markers`, assert the last `Frames` row with `Time_s` at most that row's `Time_s` has a `ShownRow` equal to the written row whose window contains it; before the first written frame, `ShownRow` is 0 (and if no packet precedes the row, no frame is shown). Across all groups, assert `Time_s` order equals instant order, ties included. A written frame is a gap only when its interval is more than twice the run's median written interval: assert that an interval of exactly twice the median is not a gap and a longer one is. Against the host-free stub, script each E7 command on synthetic inputs with a gap, an unwritten frame, two markers, DETT events of two types and NI I/O Trace calls; assert its known answer and that no unrevealed name appears in output or the local log (#35). Separately, on the laptop, check P1 to P7 and E1 to E5 using authorized real data, a genuine second capture for E4 and station-side marker actions; time E6 over 100 steps with E1 shown, with `diadem/time-steps.vbs` (T-015 step 3), against the limit of #48: median at most 1000 ms and maximum at most 2000 ms. For native E7, Copilot CLI answers this fixed task list using only E7: step to the slowest VISA call, read the frame and E1 list there, add a station marker, and make the E5 report; record the verdict and check transcript redaction (#35). Unavailable native cases stay outstanding, not passed. For the E7 DIAdem driver (`--driver=diadem`, #55), `test/agent-diadem-driver.test.mjs` runs it against a scripted fake of the automation route that records every call, with the cases `docs/agent-api.md` lists, the run folder's bytes unchanged. On Windows it runs the production `tools/diadem-agent.ps1` with the `DRS_DIADEM_STUB` stand-ins: one JSON line per request, exact doubles, `absent`, `diadem-busy` and the `diadem-support.json` preflight, each without DIAdem contact. `test/agent.test.mjs` checks the stub's reports against `diadem/report.vbs`: its names, one page per written frame, `#N` rows, the 200-page cap and every refusal, with its codes equal to those `report.vbs` raises; as in `report.vbs`, text DIAdem cannot read counts as its one-line fallback, and a report file or folder renamed away mid-stream, unreplaced or the folder replaced by a file, is `report-target`, the renamed file kept. `tests/test_package_release.py` runs `node bin/drs-agent.mjs` from an unpacked release archive. For E4 (#86), `test/compare.test.mjs` checks both anchors and their refusals and, at cursors, each run's causal frame or missing state, with tied frames shown together, on Windows also through `diadem/compare.vbs`. On Windows, `test/review-steps.test.mjs` also runs `diadem/agent-bridge.vbs` on the review's VBScript stand-ins: each step kind lands where the stub's does, the readout matches `run.tdms`, and each refusal carries its agent error code. Natively, on the laptop under the operator's grant, drive the same commands through the CLI and the stdio MCP on an authorized converted real run: open at an instant and at a marker, set and step by frame, marker, DETT event, slow VISA call and gap, read state, add then remove one station marker, make a cursor report and a short clip; record per-command latency and exit codes, whether each state matches what the VIEW layout shows, the sidecar's marker counts before and after, and hashes of every run folder file before and after (no differences). On Windows, host-free tests run `diadem/review.vbs` against DIAdem stand-ins on a converted synthetic run with a gap, unwritten frames, LBA and station markers, DETT events of two types and NI I/O Trace calls (`test/review-steps.test.mjs`, `test/review-steps.wsf`): each step of P2, P4 and E2, and E3's gap stops, from its context menu entry, including on a 20,000-frame run with the per-step bounds of T-015 (E6), and the text box's nearest written frame (P5) and trace text (E1) must give the stub's known answer, ties visited in row order and a boundary leaving the cursor where it was, and with three markers at one instant, Next three times from before them must visit all three in row order, while Next twice, a cursor move away and back to that instant, then Next must give the first marker strictly after it (the step's place holds only while the cursor stays where the step left it), and the earlier step's note must not show at either cursor position (a note goes once the cursor leaves its instant), while a step's own note survives its move; the frame timing sheet's 40 classes, closed on the right, overflow and gap counts must equal an independent binning, a converted run with written intervals of 1, 1, 1, 2 and 2.5 s must put the interval of exactly twice the median in class 20, not a gap, and 2.5 s in class 25, a gap, and a run without a median interval says so (E3); adding and removing a station marker through `tools/station-marker.mjs` must change only the station sidecar, refuse a longer label, a label with a character outside the Basic Multilingual Plane (with the converter's one reason in the review before it closes, in the tool and in the agent stub's `marker.add`, each leaving the sidecar byte-identical), an unknown id, a changed Data Portal and a failed Node.js step with their reasons, reopen the review at the same cursor and leave the run folder's listing unchanged (P4); before it closes, the review must choose the step's result file with `tools/station-marker.mjs check-result` in the first accepted of the temporary folder, `%LOCALAPPDATA%` and the station root's parent (with the temporary folder in the station root, `%LOCALAPPDATA%`, nothing written to the station root), and with none accepted must refuse naming each file tried and its reason, staying open; Node.js that cannot start, or cannot check, must be refused before the review closes; a result file that the step refuses (its folder gone) must be named with the reason its exit code gives, not as a Node.js problem; after the step, a result file that cannot be read, a missing result after the step ran (`--result` changed, or another exit code, such as Node.js's own 5 for a fatal V8 error after the edit was saved, #78) must reopen the review at the cursor and say the change may have been saved, and one that cannot be deleted must be named in the note, the change saved; `check-result` must exit 0 for an ordinary folder and each refused `--result`'s code otherwise, writing nothing, and 70 for a folder where no file can be written (the refusal codes are 64 to 71, outside Node.js's own exit codes) (run where the OS allows such a folder for its owner, as on Linux CI); a Data Portal change that keeps every count (a channel replaced by one of the same length, a root property edited, one root property added and another removed) and a root property that cannot be read must each be refused before the review closes, so nothing is removed (values inside the review's channels are DRS's data, loaded again from `run.tdms`, and are not compared); the review must close removing only the user commands it added to VIEW's three events, by name (`test/review-open.wsf`): another script's, added after the open, must stay in order, DRS's must be listed exactly once after the reopen, a DRS name listed before the open must stay, one already removed is no error, a removal that leaves DRS's entry must be reported, and a second entry of a DRS name or lists DRS cannot read must be refused before the review closes, while a failed open must still restore the events as they were; the tool must keep the sidecar's lock until it has published `run.tdms`, so that of two interleaved steps the later marker set is published, and must refuse before any edit a `--result` that is a link (a file link to `capture.json`, skipped only where Windows refuses to create one, and a folder link), lies in a missing folder or in the run folder through a folder link, leaving `capture.json` byte-identical and the sidecar unwritten, or lies in another LBA run (a sibling run's `capture.json` or a sub-folder, and a sub-folder of a run outside `captures\run-*`, found by its `capture.json`) or in the station root, also with a label that would itself be refused, writing nothing anywhere, while it must write a result in an ordinary folder, and must replace a hard link to `capture.json` rather than write through it; for a run converted with the operator's UTC offset (I/O Trace times of day without a DETT pair), the tool must refuse a malformed `--utc-offset` before any edit, leaving the sidecar unwritten and `run.tdms` byte-identical, must without `--utc-offset` report `not-converted`, saying that `run.tdms` was not updated and the change is kept in the sidecar for the run's next conversion, with `run.tdms` byte-identical, and with the recorded offset must convert again with it (`utc_offset_minutes` and `utc_offset_source` unchanged, the I/O Trace call times equal to the capture's), while the review must pass `--utc-offset` only when `run.tdms` records `utc_offset_source` `operator` (as `-05:00` or `+05:30`), nothing for another source, and refuse, before it closes, a recorded offset that is not a whole number of minutes; the context menu must still build, without a Remove entry, for a station marker whose kind or id DIAdem cannot read; a stand-in text channel refuses a value with such a character, as DIAdem 2026 does, so a station marker already in the sidecar with one must have its remove entry name its label as not readable in DIAdem, such text must give its fallback without leaving an error, and a VI step must not match it. For E5 and P7, `diadem/report.vbs` runs against REPORT stand-ins that write each exported page's texts and pictures (`test/review-report.test.mjs`, `test/review-report.wsf`), on a converted synthetic run with a frame whose picture is missing from the capture folder, a NaN curve sample, LBA and station markers (one label with `@@`) and DETT events and I/O Trace calls: every page's frame, picture, curve values with units and their not-sampled states and E1 lists must give the agent stub's state at the page's instant, before the first written frame and after the last curve sample included, and each of two frames written at one instant must have its own interval and E1 window from `run.tdms`, not the later frame's; a label must stay text; the cursor report must be one page, and a clip between two markers, by row or by id, one page per written frame from the first marker to the second, both included, tied frames each on their own page; the same marker twice, a reversed pair, a marker not in the run (an empty id included, by the function and from the context menu, while a marker has one), an id two markers share (refused as ambiguous, no file written), a run without markers (by row and by id), two markers with no written frame between them and more than 200 pages (exactly 200 made) must be refused with their codes before any page is made; a taken name must get the next suffix, every name up to `-99` taken (one a folder) must be refused, and a failed export must leave no file and the operator's REPORT sheets as they were, as must a `DRS Report` sheet already there; a review whose `run.tdms` is in the LBA run folder, in a folder holding `capture.json`, in a `captures\run-*` folder, through a junction or outside the station's folder for its run, or not opened by DRS, must be refused, writing nothing; the context menu entries must save a report and say where, or show the refusal, and a cancelled prompt does nothing, its prompts taking `#` followed by digits as a row and any other input as an id (with row 1's id `2`, input `2` selects row 1 and `#2` row 2); the LBA run folder and `run.tdms` must stay byte-identical, and the reports folder must hold only the reports made; every line but the title must be in Courier New on a landscape sheet, and no line's width, counted at 0.6 em for a UTF-16 code unit below U+1100 and 1.2 em from U+1100 up (U+FE10, U+FE19, U+A960, U+A97C, U+2026, U+6F22 and both surrogate halves wide; U+0416 and U+00E9 narrow), may pass its column; against hand-worked capacities, lines of `W` and of U+6F22 must wrap and cut beside the picture at 1.5 % and in a half column at 1 % at exactly those capacities, and an 80-character U+6F22 marker label must wrap, never overflow; a 32,768-character line, with spaces and without, must be cut to one line ending in `...` beside two short lines, all placed (the times are reported, not asserted); a page with 40 curves and 16 DETT and I/O Trace rows of about 110 characters must show every curve value and every trace row in smaller text, long lines going on in the next, one with 100 curves every one with long lines cut to one ending in `...`, each line on the page, off the picture and inside its column, and one with 150 curves must be refused with `report-too-dense` for the cursor and for a clip, leaving no file; a `~partial` file left by a report that stopped must stay as it was and not be appended to; with the reports folder swapped for a junction into an LBA run folder (one holding `capture.json`) after the first page of a clip, or after its last page before the publish, the report must be refused with `report-target`, nothing written in the LBA run folder and nothing published, the message naming the unfinished file left in the renamed folder, holding the pages exported; with the reports folder swapped for an ordinary empty folder after the first page of a clip (a folder that passes its check), the report must be refused with `report-target` as the unfinished file changed or disappeared before page 2, nothing published in either folder, the new folder left empty and the unfinished file named in the renamed folder; a file named `reports` where the folder would be made must be refused with `report-target` and `Err.Number` `vbObjectError + 1516`, nothing else created; with the folder swapped before the removal on a failing export, for a junction or for a new plain folder, a decoy with the unfinished file's name must survive and the message name the unfinished file; and a normal cursor report and clip must leave no unfinished file (T-014.1). The stand-in, as DIAdem 2026 did on the laptop, writes nothing for an export with `Append` FALSE. P1's caption is T-015's. These host-free tests are not native acceptance. The not-readable fallback is checked host-free only: with such labels refused when added, a real capture gives no native case for it. The Node part also compares the correlation channels of the synthetic run, read back as canonical JSON, with an approved baseline (approval check A3, harness #39). |
| T-024 | DRS-REQ-024 | Unit, and laptop | Run the read-only trace check (`src/trace-check.mjs`) on synthetic runs (`test/trace-check.test.mjs`). For every refusal fixture from T-008, T-009 and T-012 other than text-only DETT and split XML (T-029)—including duplicate files, a non-folder `NITraces`, invalid/oversized `.det`, a mismatched DETT pair, malformed or relative-time rows, changing pair offset, ambiguous pair offset even with an expected offset, missing offset, malformed XML/CSV, over-12-hour traces and an oversized `Uniform` group—assert `convertRun` refuses and the check gives `fail` with the same code and no adjacent `no-traces` finding. For accepted runs (DETT pairs at +01:00, -05:00 and +12:00 with and without XML/CSV/`.nitrace`; `.det` alone; `.nitrace` alone; no traces; empty `NITraces`), assert `pass` or expected warnings and every field of one result. An agreeing expected offset passes only when conversion accepts; a differing one fails. A trace with no events/calls or wholly outside capture fails; one more than 2 s beyond either end warns and one exactly 2 s beyond does not. Cover the 1000-call history-depth warning and its 999/1001-call and within-2-second controls, missing-duration warning, no finding for a `Uniform` refusal from run samples, and path-free refusal of a non-run folder. Every case asserts the run tree digest is unchanged and nothing is written beside it. Run `tools/check-traces.ps1` with LBA's exact command (`powershell.exe` on Windows, `pwsh` elsewhere) and DIAdem stubbed: cover applicable argument refusals, malformed/out-of-range `-ExpectUtcOffset`, invalid/missing run inputs, missing Node.js and station files, asserting code, one stderr line and empty stdout. Assert exit 0 and one ASCII JSON line for no traces, `.nitrace` alone, a local-time XML without a pair (still a fail with only an expected offset), and expected-offset values `-05:00`, `-09:30` and `-12:00`; each case leaves the fixture unchanged and makes no DIAdem call (`test/check-traces.test.mjs`). On the laptop, run the check once on an authorized real capture, hash run-folder files before and after, and record only verdict, finding ids/levels and counts privately. |
| T-025 | DRS-REQ-025 | Unit, and repository | Feed the gate mocked status lists (`test/native-evidence-gate.test.mjs`): assert that `success` with a verdict on both `drs/A5` and `drs/A6` on the commit passes, and that each of these fails with one line per context naming the cause and the fix: both missing, only one, `failure`, `error`, `pending`, posted by a bot, `success` without a verdict, both only on the parent commit, only the self-test contexts, a newer failure over an older success, and a status API that cannot be read. Assert that the description guard refuses a path, a file name, a run id, a name, a link and free text, that a payload with another context, state or link is refused, and that only the latest failed gate run per event and branch is re-run, ignoring a run that skipped its job. With a temporary git repository and tiny synthetic JSON files and PNG images (`test/native-evidence.test.mjs`), assert that the poster refuses a HEAD other than the claimed commit, an uncommitted or untracked file, evidence inside a working tree, received files older than the checkout, a real post from CI, and an A6 record that is missing, lists other images or names another SHA-256, and that it posts nothing then; assert the A5 and A6 verdicts and counts, that a dry run prints the statuses and posts nothing, and that a post sends only the statuses and re-runs the failed gate. Assert that `tools/package_release.py` refuses a commit that fails the gate before creating any output, and calls the gate on the exact commit (`tests/test_package_release.py`). On the pull request, the `native-evidence-self-test` label runs the gate on the head with `drs/self-test/A5` and `drs/self-test/A6`: record it failing without them, failing with one or with a `failure`, passing with both, and failing on a new head that has none. Assert that the `main` ruleset requires `native-evidence`. With WSF stand-ins for VIEW, REPORT and the Data Portal (`test/review-evidence.wsf`, `test/native-evidence-produce.test.mjs`), assert that the producer visits the `open` and `mid` cursor positions, records the state with file names only, exports both PNGs at the fixed size and restores REPORT also after a failed export, refuses a missing, non-empty or dot-named staging folder, that the same state gives byte-identical A5 files, that it refuses a dirty checkout, a received directory inside a working tree, a broken output name and a local path in the state, writing nothing, that a write failing part-way leaves no received file but keeps a file another writer put first, that a received directory in the run folder or station root (also through a junction, or named `..received`) and a staging file older than the checkout are refused while a sibling folder is not, that every text the drawn view gives an area (a 110-character caption in the right 34 %, a cut column list, a one-row text box) stays within its width and height, drawn right of and above its position, with the first row below the name, that a name at the top of the sheet ends at the page top, and that a 120-character name in a narrow area is one row cut with "...", that a URL is not a drive path, that only the one DIAdem started after the launch is closed (none for a DIAdem started earlier, a stop for two), that under Windows PowerShell 5.1 an `open-review` refusal on stderr is its own line with exit 8 and still reaches that close, that a Node.js refusal is its own line with exit 1, and that its output passes `tools/native-evidence.mjs --dry-run` against a self-approved set. The real contexts are first posted by the laptop run of A5 and A6 (FC-LAYOUT, #55). |
| T-027 | DRS-REQ-027 | Unit, synthetic | Run `test/draft-findings.test.mjs` on synthetic-only fixtures. Verify required and optional arguments, the station-root safety guard, run UUID basename, and exact artifact lookup under the explicit station root. A TDMS whose `lba_run_dir` names another folder must still draft successfully from the explicit run folder and station root, because that property is never used. These genuinely inconsistent artifacts must refuse with code 4 without revealing paths: a missing `run.tdms`; a TDMS root `drs_schema`, `lba_run` or `t0_unix_ms` that disagrees with the run; a missing `source_digest` or one of other inputs; a capture sample, `capture.json` field or trace file changed, and a trace file added or removed, after conversion; malformed converted data; a missing or invalid sidecar when marker rows exist; sidecar/TDMS marker mismatch; and `run.tdms` or the sidecar replaced, each alone or both after a reconversion, during the trace check, while rewriting them with the same bytes still drafts. A named pipe in place of `resources.jsonl` is fingerprinted as not-a-file, refused by the converter and by the command, and never opened, in a child process bounded by a timeout (POSIX; skipped where `mkfifo` is unavailable). In the same bounded child, a named pipe swapped in right after its check for `run.tdms` or the sidecar (after the `lstat` before each is read) or for `capture.json` (before the command reads it, and after the trace check's `stat`) is refused with code 4, or `bad-input` from `checkTraces`, not waited on. A conversion during which an input changes once its staging file is open refuses with `source-changed`, leaving the previous `run.tdms` byte-identical and no staging file, and converting again then drafts. The station-root check follows that input check: a run marker that appears in the station's run folder while the inputs are hashed again refuses with `root-in-run`, leaving the previous `run.tdms` byte-identical. A sidecar reordered once the command has read it, and restored when the trace check starts, still drafts each `station-marker:<index>` from the bytes read. A `.det` over `--dett-max-mib` is refused by its size with no open or read of it, counted by spying on `node:fs/promises`, while the same file within the limit is read. With `ioTraceExportSource` limited to 32 bytes, conversion refuses the XML export with `limit-input` and no open or read of it; a source that declares `readLimits` but does not refuse a file listed over them is invoked once and one staging file is opened, then refused with `limit-input` with no rename, leaving `run.tdms` byte-identical and no staging file; an invalid DETT record limit, verification budget or `readLimits`, and a `.det` over `--dett-max-mib` for a DETT source that declares no `readLimits`, are refused before any trace file is opened. With a 64 KiB CSV shadowed by the XML export and a 64 KiB notes file in `NITraces`, a conversion whose rename fails three times reads each exactly twice (131,072 bytes) and so does a draft; a 64 KiB budget refuses the conversion with `limit-digest` (previous `run.tdms` byte-identical, no staging file) and the draft with code 5, reading none of the run's files; a file that grows by one byte as it is opened, under a budget of exactly the files' bytes, refuses the draft with code 5, not by comparing part of a digest; the draft entry ignores a budget in its request. With two NI I/O Trace XML exports whose limit is 16 bytes above their listed sizes together, each grown by 16 bytes once listed, so each part fits what is left of the limit when listed but not both, conversion refuses with `limit-input` having hashed at most the limit plus one probe byte of XML, leaving `run.tdms` byte-identical and no staging file. A `.det` for a DETT source that declares no `readLimits`, at its `--dett-max-mib` when listed and one byte longer once the first digest pass opens it, refuses the conversion with `limit-input` with the source invoked zero times, no staging file opened and `run.tdms` byte-identical, while the unchanged file converts with one invocation. In child processes (`test/helpers/limit-inventory.mjs`), every exported entry that takes a byte, record, row or MiB limit, a budget or DETT options (`readBounded`, `readTextExport`, `readDettText`, `parseDettText`, `ioTraceExportSource`, `dettLimits`, `dettOptions`, `readDett`, `readDettFile`, `detFileDettSource`, `sourceDigestBudget`, `runSourceDigest`, `inspectTraces`, `traceUniformLimit`, `convertRun` with its DETT, uniform and digest options and its sources' `readLimits`, `uniformGrid`, `uniformGroup`, `checkTraces`, `traceCheckDetails`, `draftFindings` and the options of `drs-convert`, the trace entries also with an injected DETT source) is called with fractional, NaN, Infinity, negative and, where invalid, zero values (MiB values also under one byte and too large to count exactly), in each form an options property can take (own, a getter on a class prototype, inherited from a plain object, non-enumerable, and a getter that gives a valid value once and an invalid one afterwards), and must refuse each with a `RangeError` (`drs-convert` with exit code 2) with no file-system call, counted over every function of `node:fs` (synchronous, callback and stream), `node:fs/promises` and a `FileHandle` (its prototype's methods and its own `close`), each getter read once; each valid edge (a per-kind cap of 0, `maxRows` 0, an exact-size limit, one byte) gives exactly its stated result, refusal code (such as `limit-input` or `bad-header`) or exit code, so a `TypeError` or an unrelated refusal fails it. A 1-byte `--dett-max-mib` from a class getter is read once and refuses `readDettFile`'s 64-byte `.det` with `limit-input` after only a `stat`, and NaN from it is refused with no file-system call; the limits an injected DETT decoder is given are frozen. `drs-convert` refuses `--dett-max-records` `1.0000000000000001`, `9007199254740991.1`, `1.5` and `9007199254740992` with exit code 2 and accepts `1`, `1.0` and `9007199254740991`; `wholeBytes(-1, 'value', -1)` and any other minimum than 0 or 1 is refused with a `RangeError`. A limits object changed after the call starts, or whose getter gives a valid limit once and another afterwards, changes nothing read: `runSourceDigest` under an XML cap of 0 still reads no XML and gives the capped digest, reading the getter once, and `convertRun`, `inspectTraces`, `detFileDettSource` and `checkTraces` still read a junk `.det` under the first `--dett-max-mib` (bad header) rather than refusing it by a later, smaller one. A draft reads `run.tdms` into one buffer and streams its final hash; a `run.tdms` one byte longer by the end refuses with code 4 without being opened again. Converting and drafting through a Windows path that gives the run folder in other case names the run as listed, and on a case-sensitive file system two runs whose names differ only in case stay apart. Assert marker-index locators work with absent or arbitrary IDs, and exact capture step-result markers populate step and NI test IDs while instants 1 ns away do not, with the marker displaced and with the trace event displaced before conversion; a `.det` trace at +2 s, +3.0000000001 s and +4 s keeps both exact ends, so its `dett-no-overlap` draft at +2 s keeps the step IDs, while an inexact stamp in an end's own microsecond leaves that end alone without an exact instant; with several step markers at one instant the first recognized one gives the IDs, and the capture markers are read as often for 800 timing-gap drafts as for one; timing ordinals use serialized group/channel order and the earlier sample index, with a strict `> 2 x median` boundary, distinct sub-millisecond pair, a gap across NaN samples that retains the earlier sampled row index, and timing gaps in int64 channels decoded as BigInt; trace findings retain their rule/subject locator and `pass` creates none. A trace-check body is its rule ID and level, then the constant reason and corrective hint of `TRACE_FINDING_TEXT`: the table has exactly one entry for each rule ID and reason code in `TRACE_CHECK_RULES`, against which `test/trace-check.test.mjs` checks every finding it produces, each a single constant sentence within the schema's body limit; a local-time NI I/O Trace export without a capture UTC offset drafts `iotrace-export` `fail` with its reason and hint; and under `test/helpers/trace-check-sentinel-hook.mjs`, sentinel strings in trace file names and in each finding's message, fix and an unknown reason code appear nowhere in the drafts, while an unknown rule ID or reason code (`constructor` included) gets the constant fallback, with `check-traces` through the same hook showing the seeded text as a positive control. Validate each draft against the JSON Schema, compare all shared fingerprint vectors, assert marker drafts are not preselected and timing/trace drafts are, and check safe targets/evidence/privacy; a LabVIEW version padded past the schema's 120 characters is normalized or omitted, and a single-space version is kept. Through the PowerShell and Node entries assert one ASCII JSON line on success and sanitized one-line stderr/no stdout on refusal; a missing imported module, or a missing `tools/drs-entry.mjs`, in a copied station must produce a fixed path-free refusal, also when the request is longer than the pipe's buffer, so that Node.js exits while PowerShell is still writing it. `tests/test_package_release.py` unpacks the release archive and asserts that it holds `tools/draft-findings.ps1`, `src/draft-findings.mjs`, `src/drs-findings-draft.schema.json` and every file they load, found from the sources rather than the build manifest, and that the unpacked station drafts findings. Hash all fixture files before and after. Run the command's Node.js process, directly and through the PowerShell entry, under `test/helpers/side-effect-guard.mjs`, which denies and records file-system writes (including the mutating methods of a file handle opened for reading, such as `chmod`, `chown` and `utimes`) and network use, and assert no violation; negative controls show that the guard catches a transient write and a permission change through a read-only file handle, both of which the tree digest misses, and loopback HTTP and `fetch` requests that otherwise reach a listening server. Assert no DIAdem invocation. Synthetic tests do not establish native acceptance. |
| T-029 | DRS-REQ-029 | Unit | In `test/nitraces.test.mjs`, exercise text-only seven-column DETT with capture-start offset, zero-based row-number validation, first-bad-row precedence, text fields and thread IDs retained, binary-only properties absent, and malformed, over-limit, missing-offset and ambiguous-span refusals. Refuse text-only midnight-origin rows on a capture starting at 00:00:01 even with capture/explicit offsets; assert shared checker refusal, undated rows, the inclusive 1 µs midnight tolerance and unchanged paired dating. Verify offset ranges, both-or-neither metadata presence, exact explicit/capture agreement, modulo pair agreement, missing legacy metadata fallback, and refusal when start/stop offsets differ even by 24 hours. An expected-only checker offset must not mask conversion refusals. Exercise a base-only XML, a ten-part contiguous family, numeric ordering, midnight dating, repeated boundary calls, and an XML member with 130,000 calls (no JavaScript argument-limit failure). Refuse an orphan, missing base, gap, competing family, malformed part and the default aggregate limit at 1 byte over 256 MiB; verify CSV fallback only with no XML set. Assert checker parity, capture-derived offsets and unchanged run digests; preserve legacy checker behavior in `test/trace-check.test.mjs` and `test/check-traces.test.mjs`. Verify text-only run-close anchor refusal and, with Windows stand-ins in `test/review-report.test.mjs`, visible DETT captions/report rows and the stub's report-density limit despite the missing binary input. For decimal-comma XML times (#106), convert and check a comma single XML and a comma base-plus-two-part set with repeated boundary calls exactly as their period forms, with identical nanoseconds for 1–9 fractional digits; refuse malformed comma forms (`bad-export`), mixed separators in one file (`bad-export`), including a numbered part that mixes them after a period base (`bad-export` naming that part, in the converter and in the checker's observed refusal), and across a split set whose files each use one (`split-traces`), and still refuse a DETT text row with a comma (`relative-time`) and a comma CSV start time (`bad-export`). These are synthetic/host-free checks, not native acceptance. |
| T-028 | DRS-REQ-028 | Unit, and laptop | In `test/trace-check.test.mjs`, convert and check synthetic Linux runs with absent and empty `NITraces`: both origin fields must agree on `LINUX` and absence gives no finding. Windows, missing, unknown and conflicting fields retain their warning, even with another OS label saying Linux. Add foreign absolute metadata paths to a no-trace run with a capture-recorded UTC offset and assert conversion output byte-identical apart from the `source_digest` root property, which must change with `capture.json`, and an unchanged source tree. Linux runs with an unexported `.nitrace` or malformed XML retain their normal warning or failure. Separately copy a real Linux workstation capture to the laptop and verify conversion and DIAdem review; publish permitted aggregates only. Native acceptance remains pending. |

T-029 also checks explicit/capture offset agreement on runs with no traces and
with binary-only DETT: a mismatch refuses conversion and fails checking, while
matching offsets and legacy missing metadata preserve behavior. Start/stop
offset transitions alone must not refuse these runs without local-time traces.

The T-021 selector uses NI's documented [channel-table context menu](https://www.ni.com/docs/en-US/bundle/diadem/page/contextmenu/objects/contextmenu_objects_imenupoint.htm) and [ActiveRow](https://www.ni.com/docs/en-US/bundle/diadem/page/scriptview/properties/view_property_activerow_itochanneltableint.htm). Highlighting a cell alone is not the activation gesture; no chart cursor needs to move.

### T-015 operator trial

1. Convert the authorized finished capture with `drs-convert <runFolder>
   --station-root <dir>`, outside the original capture. From the repository root
   in a laptop PowerShell, run `.\tools\open-review.ps1 -Tdms <converted run.tdms>`,
   the developer route of the station's entry; it checks the DIAdem release against
   `diadem-support.json` before DIAdem contact, as the LBA route does.
   Missing or blank `-Tdms` is refused before generation or DIAdem contact.
   If DIAdem is already open, use `-UseOpenDIAdem` only when
   you intend to switch to the review sheet and there are no loaded channels
   (NI's `EXAMPLE` data shown at DIAdem start counts). Proceed only when it prints
   `DRS Review opened`; any other ending, or a DIAdem error dialog, is a launch
   failure. A launch failure exits with a code from the table under DRS-REQ-018 and
   one line of cause and fix hint. A run whose header is refused (not a DRS run, or its capture folder
   is missing) is never loaded; a failure after loading removes the groups, root
   properties and `DRS Review` sheet that the attempt added and restores prior
   root-property values and the previous VIEW cursor callback list, including
   failures after event registration. NI documents
   [`OnCursorChanged`](https://www.ni.com/docs/en-US/bundle/diadem/page/scriptview/events/view_events_cursorchanged.htm)
   as a read/write string property. An incomplete rollback is reported with the original
   failure: stop and inspect it rather than retrying blindly. To measure launch time, use
   `Measure-Command { .\tools\open-review.ps1 -Tdms <converted run.tdms> }`
   (with the same switch if appropriate). This is VIEW setup time, **not**
   a Benchmark Actor capture time.

   For retests after editing registered user commands, establish that the new
   code is loaded; a file edit alone is not proof. NI documents
   [`ScriptCmdReset`](https://www.ni.com/docs/en-US/bundle/diadem/page/comoff/scriptcmdreset.htm)
   as an end-of-script restart that reinitializes all script-global variables
   and user commands and deletes variables created with `GlobalDim`. Use it
   only with explicit operator permission covering that script-engine state.
   Permission to reset DRS-owned Data Portal groups does not cover this wider
   effect. The launcher does not reset the engine automatically.

2. If the verified real review is already open, **do not relaunch**. Do not run
   `check-synthetic.vbs` or generate invented input for this trial.
   In **DRS Review**, move the free crosshair in any populated plot. The resource,
   disk, GPU, DETT, VISA and marker plots share seconds from the run start. Use
   `DrsZoomAll` in SCRIPT with bounds derived from the actual frame times to
   zoom all six together. Compare the visible graphic, caption and event table
   with the original recorded images and channel values:

   | Cursor position | Expected graphic and caption |
   | --- | --- |
   | Before the first written frame | No picture; the first written frame is still ahead. |
   | At a written frame's recorded instant | The latest written frame at that instant; zero cursor distance. |
   | Between two distinct written instants, nearer the later one | The earlier causal picture remains; the nearer frame is still in the future. |
   | At an actual unwritten packet | The preceding written picture remains; the caption identifies the unwritten nearest packet. |
   | After the last packet | The last written picture remains; the caption identifies the past-end position. |

   If the capture contains no unwritten packet, report that check as **not
   exercised**, not passed. Do not inject a packet, remove a real image or
   relabel another condition to fill the case. The replay can establish the
   applicable cases without completing full T-015.
3. Set all plot bounds to the full recorded span with `DrsZoomAll`, then in
   SCRIPT run `Call DrsTimeCursorSteps()`. It alternates between the first and
   last written frames for 100 steps and measures from setting X through the
   callback and `View.Refresh()` (DIAdem stopwatch 49), and reports the median
   and maximum in ms in the DIAdem logfile. This is not a monitor scan-out
   measurement. Missing callbacks or missing PNGs are failures, not samples.
   Offline, `cscript //nologo test\review-cursor.wsf` checks the **same** cursor
   row selection but does not verify rendering or performance.
   For E6 (T-023, #48), with E1 shown, open the review and, before any step or
   cursor move, run
   `Call ScriptStart("<station>\diadem\time-steps.vbs", "DrsTimeMenuSteps")`,
   which also leaves its report in the global variable `DrsTimeStepsReport`; it
   refuses a review already stepped, or with its cursor moved, even back. Its
   first sample is the review's first step after it opened, a frame step from
   where the open left the cursor, reported apart; nothing is read or listed
   before it, and caches are not warmed. It then takes 20 steps of each event
   kind from the first written frame: marker, gap, DETT through the run's
   rarest event type and VI at two or more times, and VISA through calls slower
   than the run's 95th percentile duration (reading the run for these filters
   is timed apart, and the report names them by type, count and threshold, with
   no VI name or path). Frame steps then fill the 100 steps that moved the
   cursor. Only a step that finds no row turns the direction. Each kind's first
   step includes making its list of rows, once per review open and filter, and
   is reported apart. A step to a row tied with the cursor's time leaves the
   cursor where it is, and a step at a boundary finds no row: both are
   reported apart, as stationary and boundary steps, and are not E6 samples.
   The moves that showed another frame, a new picture, are also reported
   apart. A kind with fewer than two distinct times to go to has no E6
   samples; 20 of its boundary steps are timed instead, so a step that searches
   its whole list and finds nothing is timed. Each kind's start puts the cursor
   at the first written frame and redraws VIEW whole, untimed, and processes
   the message queue before its first sample starts. Each step is its own call
   into the review's user commands, as from the context menu, and each sample
   runs from the step until VIEW has drawn the cursor, picture and text box it
   changed (`ProcessMessages`). A loop inside `review.vbs` would end its samples
   before VIEW draws: on the laptop's real run it gave about 13 ms against
   about 85 ms with the drawing (#77). It also times 20 callbacks without a
   redraw, to separate the review's own work from VIEW's drawing, and returns
   the cursor where the review opened it. It writes, overall and per kind, the
   count, median and maximum in ms of the moves, the moves to a new picture,
   and the stationary and boundary steps, to the DIAdem logfile. The limit is a
   median of at most 1000 ms and a maximum of at most 2000 ms; the operator
   gives the verdict. A callback that did not finish at the cursor is a
   failure, not a sample. Every sample counts toward the maximum, the first
   included, whatever it waits for: a list being made, the disk that holds the
   run waking up, or anything else. None is excluded. The review runs on the
   run as it is stored, on the capture drive, with no power setting changed,
   and the timing itself warms no cache: nothing is read or listed before the
   first sample. Reads outside the review, such as a hash check of the run's
   files, are recorded with their time. A second run starts the script at least
   35 s after the review opened again, with no disk access meanwhile, so that
   its first sample is the step after an idle wait. The native evidence names
   the drive type and gives that idle-wake result. On the laptop, a USB disk
   that had spun down after 30 s idle took about 3.3 to 3.5 s for its first
   read, against 23 to 45 ms awake (#81).
   E6 measured at
   7ec59629ca1cb62365894d58cddd96e8c6ecfd276f60c5c52b4396016d753b91
   on the laptop's real run, held on an external USB hard disk with a 30 s
   Windows idle timeout (#81); verdict pending FC-AT (operator). Each run made
   100 moves, 0 stationary steps and 23 boundary steps (max 2.8 ms).
   - Run 1, cold, with the script started right after the review opened: median
     71.9 ms, max 100.8 ms, and a first sample of 100.8 ms. The run's files had
     been read 1 minute before run 1 started, for the hash check.
   - Run 2, started 45 s after the review opened again: median 71.0 ms, max
     1198.3 ms (one gap move; every other kind's max was at most 90.8 ms), and
     a first sample after the idle wait of 69.1 ms. The run's files had been
     read 2 minutes before run 2 started, for the hash check, so whether that
     step read the disk is not established.
   - Every kind's first step took at most 100.8 ms; for the marker, gap, DETT
     and VISA kinds it includes making the list. Lists were made from 982
     frames, 300 DETT events, 1,000 VISA calls and 0 markers, with every
     channel that has rows, the VI included, read in one block.

   | Kind | First step, run 1 / run 2 (ms) | Moves per run | Median over moves, run 1 / run 2 (ms) | Max over moves, run 1 / run 2 (ms) |
   | --- | --- | --- | --- | --- |
   | frame | 100.8 / 69.1 | 40 | 70.1 / 68.8 | 100.8 / 80.6 |
   | marker | 0 markers: 20 boundary steps, first 1.2 / 1.3 ms, max 2.8 / 1.3 ms | 0 | none | none |
   | gap (7 of 982 frames) | 78.9 / 67.2 | 20 | 71.7 / 70.0 | 78.9 / 1198.3 |
   | DETT, type 25 and one VI (75 of 300 events) | 69.4 / 73.8 | 20 | 79.2 / 76.5 | 90.3 / 90.8 |
   | VISA, slower than 11.5 ms (46 of 1,000 calls) | 75.4 / 75.7 | 20 | 75.1 / 72.6 | 85.7 / 76.6 |

   The cause of the 1198.3 ms gap move is not established.

   For E5 and P7 (T-023, #55), with the review open, put the cursor on a
   written frame and choose **Report at cursor** in the review's context menu,
   then **Report clip between two markers...** with two markers of the run;
   the E7 driver calls `DrsReportCursor` and `DrsReportClip` instead. Each
   says where it saved the PDF under `<stationRoot>\run-<uuid>\reports\`, or
   why it refused. Check that every page shows its picture, curve values and
   E1 list, that the page count is one, or one per written frame between the
   markers, and hash the run folder's files before and after: they must be
   unchanged. Keep the PDFs on the laptop; they are candidates for the
   operator's approval, not evidence to publish. Measured with FC-LAYOUT
   slice B1's `diadem/report.vbs` on the laptop's real run (1,709 written frames, 2 LBA markers
   6.753 s apart), verdict pending FC-AT (operator): the cursor report made 1
   page in 1406 ms (0.6 MB), the clip 81 pages, one per written frame, in
   119.0 s (about 1.47 s per page, 16.5 MB), every page with its picture; a
   reversed pair was refused with `clip-order`; the run folder's 1,729 files
   were unchanged. A first attempt exported its first page with `Append`
   FALSE, which wrote no file: the cursor report was refused with
   `report-failed` and the clip lacked its first page, so every page is now
   exported with `Append` TRUE.
4. Keep the finished-capture replay separate from the fresh Actor-to-picture
   trial (#50). With explicit recording approval and no customer data or
   secrets visible, start a genuine Benchmark Actor capture. Start the elapsed
   measurement at Actor run start, convert and open that capture, and stop at
   the first visually verified correct picture. If either endpoint cannot be
   observed, record the step as blocked. Do not substitute replay, conversion,
   launcher or cursor latency for this measurement.
5. Record only verdict and aggregate timings for the run; never export paths,
   screenshots, logs, capture IDs, traces or hardware names. Keep free-text
   feedback local until sanitized. For each of **launch**, **SCRIPT**, **VIEW**,
   and **Actor to VIEW**, record *unassisted / needed help / blocked* plus one
   improvement. Link it to the relevant draft in
   [ecosystem #74](https://github.com/svelderrainruiz/ecosystem/issues/74);
   retest the changed step before promoting the draft to a release requirement.

## Approval checks (regression)

These checks compare outputs with reviewed baselines under ADR-0020. A1 to A4
and A7 use host-free synthetic fixtures; native A5 and A6 use authorized real data.
They supplement, not replace, acceptance tests or change requirement status.
A1, A2 and A4 are the Node harness (#39); A3 is FC-INDEX (#38); A5 and A6
are written on the laptop by `tools/native-evidence-produce.ps1` (#49). The latter checks are not CI
tests; CI reads only their verdicts (see [Native evidence statuses](#native-evidence-statuses)).

| ID and baseline name | Output | Requirements guarded | Where it runs |
| --- | --- | --- | --- |
| A1 `convert-<case>.approved.json` | Each synthetic run in `test/convert.test.mjs`: `run.tdms` read back as canonical JSON, including file, group and channel properties, types, lengths and values. | DRS-REQ-005, DRS-REQ-007, DRS-REQ-010, DRS-REQ-011, DRS-REQ-012, DRS-REQ-013 | Node, CI (#39) |
| A2 `requirements-public.approved.json`, `requirements-local-private-unread.approved.json` | Both synthetic requirement fixtures' `requirements.tdms`, read back as canonical JSON with properties, types, lengths and values. | DRS-REQ-020 | Node, CI (#39) |
| A3 `frames-correlation-<case>.approved.json` | Correlation channels and `interval_median_s` of each synthetic FC-INDEX case, read back from `run.tdms` as canonical JSON. | DRS-REQ-023 | Node, CI (#38) |
| A4 `cli-drs-convert-*.approved.txt`, `cli-drs-requirements-*.approved.txt` | Each CLI's usage, one success summary and one line per refusal code reachable by the tests, with paths replaced by placeholders. | DRS-REQ-005, DRS-REQ-008, DRS-REQ-009, DRS-REQ-014, DRS-REQ-020 | Node, CI (#39) |
| A5 `diadem-*.approved.json` on the laptop | Authorized real run's VIEW and REPORT state as JSON: sheets, areas, channels, cursor instant, `ShownRow`, E1 list and report fields. | DRS-REQ-015, DRS-REQ-023 | DIAdem laptop (`tools/native-evidence-produce.ps1`) |
| A6 screenshot baselines on the laptop | Screenshots of VIEW and the E5 report page for the authorized real run, compared with operator-approved screenshots. | DRS-REQ-015, DRS-REQ-023 | DIAdem laptop (`tools/native-evidence-produce.ps1`) |
| A7 `agent-stub-transcript.approved.json` | E7 command transcript from `test/agent-approvals.test.mjs`: every command/step kind, exit code, cause and redacted JSON. `test/agent.test.mjs` and `test/agent-stdio.test.mjs` add known-answer, HMAC/leak, I/O/boundary and shared CLI/MCP checks. Stub JSON reports are not rendered NI REPORTs; see `docs/agent-api.md` for the exact baseline addition. | DRS-REQ-023 | Node, CI (FC-AGENT-API, #44); no laptop acceptance claim |

Host-free JSON and text baselines are under `test/approvals/`; both A5 and A6
stay on the laptop outside the repository. A5 may export only its verdict and
tested code commit; A6 may additionally report size and pixel difference.
No real-derived baseline is committed (DRS-REQ-016, ADR-0015). Release CI
rejects missing, failing or wrong-commit native evidence through the statuses
below (DRS-REQ-025, ADR-0022, #49); a passing Node test is not a substitute.

### Native evidence statuses

The laptop reports A5 and A6 as commit statuses on the commit it tested. Each
holds a verdict and aggregate numbers, never a path, name, file name, run id or
log, and links here or nowhere.

| Context | Check | Description when it passes | Description when it fails |
| --- | --- | --- | --- |
| `drs/A5` | A5 | `pass: N of N state files equal` | `fail: E of T state files equal; X differ, Y missing, Z unapproved, W unreadable` |
| `drs/A6` | A6 | `pass: N of N images match; same size; P px differ, max R%` | `fail: E of T images match; a size mismatch, b over limit, c missing, d unapproved, e unreadable; P px differ, max R%` |

A failure lists only its non-zero causes. `P` is the sum of differing pixels
over the images of the same size, and `R` the largest share of differing
pixels in one image, to four decimals. `drs/self-test/A5` and
`drs/self-test/A6` test the gate only and never count as evidence.

**On the laptop.**

1. Check out the exact commit under test in a clean working tree (no changes,
   no untracked files). Close every DIAdem, make two empty received
   directories outside every git working tree and an empty station root, then
   write the received files from 64-bit Windows PowerShell:

   ```powershell
   .\tools\native-evidence-produce.ps1 -RunFolder <finished run folder> -StationRoot <empty station root> -A5Received <A5 received dir> -A6Received <A6 received dir>
   ```

   It refuses, writing nothing, when a received directory is inside a git
   working tree, does not exist or already holds received files, is the run
   folder or the station root or inside one (by real path, so a junction
   counts), when the checkout is dirty or when an output name breaks the name
   rule below. It
   opens the run through `tools/open-review.ps1` (DRS-REQ-018), starts
   `diadem/evidence.vbs` in that DIAdem, and closes DIAdem without saving.
   It closes only the one DIAdem that started after it launched the open; a
   DIAdem started earlier is never closed, and when two or more started it
   closes none and stops, naming them to be closed without saving. A
   refusal of `tools/open-review.ps1` is reported as its own line with exit
   code 8, and the DIAdem it started is still closed.
   It sets the review's cursor, with the review's own cursor move, at two
   fixed positions:

   | Position | Cursor instant | A5 file | A6 files |
   | --- | --- | --- | --- |
   | `open` | the smallest first `Time_s` of `Frames`, `Resources`, `Gpu`, `DettEvents`, `VisaCalls` and `Markers`, where the open leaves it | `diadem-open.received.json` | none |
   | `mid` | `Frames/Time_s` of the ⌈W/2⌉-th written frame (`Written` = 1) of W written frames | `diadem-mid.received.json` | `view.received.png`, `report-e5.received.png` |

   Each A5 file is canonical JSON (sorted keys, two-space indent, LF) of
   every VIEW sheet and area, the review's cursor, `ShownRow` and X range,
   the Data Portal's groups and channels, the E1 list of the frame at the
   cursor, and the E5 page's objects. It holds no absolute path, wall-clock
   time, duration, process or session id: a picture is named by its file name
   only, and a value holding a drive path (`C:\`, `C:/`, its letter not after
   a letter or digit) or two separators in a row in any mix of `\` and `/`
   (a UNC prefix such as `\\`, `//`, `\/` or `/\`) anywhere is refused (a
   library-qualified VI name such as `Lib.lvlib:Foo.vi` is not a path, and a
   web URL, `http`, `https`, `ftp`, `ftps`, `ws` or `wss` then exactly `://`,
   is accepted up to its first space or backslash; a `file:` URL is refused). Both PNGs are REPORT's `Sheet.ExportToImage` at a fixed 1684 x 1191
   pixels, 24 bits per pixel: `report-e5` is the E5 page at the cursor, and
   `view` is the review sheet drawn on a REPORT sheet, each area at its place
   with the same curves, X range and cursor, because DIAdem documents no image
   export of a VIEW sheet. Every text drawn for an area stays inside the
   area, counting a text as drawn right of and above its position: the area's
   name is one row at its top, cut with "..." when too long, and the area's
   text starts one row below it; a line wraps as an E5 page's lines wrap, in
   the rows the area holds, and is cut with "..." when it still does not fit;
   A5 records the texts whole. A folder whose name starts with `..` inside a
   working tree, the run folder or the station root counts as inside. Files
   written before the checkout, DIAdem's
   staging files as well as the received files, are refused as stale, so run
   it again after each checkout.
2. Keep four directories outside every git working tree: A5 approved,
   A5 received, A6 approved and A6 received. A5 files are
   `<name>.approved.json` and `<name>.received.json`; A6 files are
   `<name>.approved.png` and `<name>.received.png`. A name is letters, digits,
   `_` and `-`, starting with a letter or digit.
3. To approve an A5 state, review the received file and copy it to the
   approved directory as `<name>.approved.json`. To approve A6 images, review
   them, copy each to `<name>.approved.png`, and write `a6-approval.json` in
   the A6 approved directory yourself; the tool reads it and never writes it:

   ```json
   {
     "schema": "diadem-reviewer-station/a6-approval@1",
     "approvedBy": "<operator>",
     "approvedAt": "2026-12-07T09:00:00+01:00",
     "channelTolerance": 0,
     "images": {
       "view": { "sha256": "<64 hex>", "maxDifferentPixels": 0 },
       "report-e5": { "sha256": "<64 hex>", "maxDifferentPixels": 0 }
     }
   }
   ```

   `(Get-FileHash -Algorithm SHA256 view.approved.png).Hash` gives the
   SHA-256. A pixel differs when any of its red, green, blue or alpha values
   differs by more than `channelTolerance`; an image passes with its approved
   size and at most `maxDifferentPixels` differing pixels. Changing an
   approved image without recording it again is refused.
4. From the checkout, with `gh auth login` done or `GH_TOKEN` set to the
   operator's token, print the statuses first, then post them:

   ```powershell
   $sha = git rev-parse HEAD
   node tools/native-evidence.mjs --commit $sha --a5-approved <dir> --a5-received <dir> --a6-approved <dir> --a6-received <dir> --dry-run
   node tools/native-evidence.mjs --commit $sha --a5-approved <dir> --a5-received <dir> --a6-approved <dir> --a6-received <dir>
   ```

   Exit code 0 means every check passed and was posted, 3 that a check failed
   and its `failure` was posted, 1 that it refused and posted nothing (or a
   post failed), and 2 a usage error. Per-file results are printed as
   `local (stays on this laptop)` lines; keep them there. After posting, the
   tool re-runs the commit's failed gate runs. A gate run still in progress
   read the statuses before they existed: re-run it once it ends.

**In CI.** The `native-evidence` workflow runs
`node tools/native-evidence-gate.mjs --sha <commit>` on the head of each pull
request into `main`, on each push to `main` and on each `v*` tag. It fails
unless the newest `drs/A5` and `drs/A6` on that commit are `success` with a
verdict and were not posted by a bot, printing one line per context with the
cause and the fix. `tools/package_release.py` runs the same gate and builds no
archive for a commit that fails it. The `native-evidence-self-test` label on a
pull request runs the gate on its head with `--self-test`, to show it failing
and passing without the real contexts.

**For a release.** Post A5 and A6 on the release pull request's head, so that
its `native-evidence` check passes. Merge it, then run and post them again on
the merge commit on `main`, whose push re-runs the gate. Build the archive with
`tools/package_release.py` from that commit, and tag it `v*`; the tag's gate
reads the same commit's statuses.

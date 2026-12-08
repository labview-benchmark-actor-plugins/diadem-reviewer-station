# ADR-0009: Search, compare and report runs with DataFinder, run alignment and REPORT

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-005

## Context

Issue #1 asks what DIAdem adds for searching, comparing and reporting runs.

- **Search.** DIAdem's DataFinder indexes files that follow the TDM data model,
  with properties on the root, group and channel levels, including custom
  properties (DIAdem help: `GenNavigator/GenNavigator/Navi_Search_GUI_General.htm`,
  "DataFinder"). The advanced search combines conditions on file, group and
  channel properties (`ProcNavigator/ProcNavigator/ProcNavigator_Search_extended.htm`,
  "Searching for Multiple Properties").
- **Compare.** DIAdem synchronizes data from two or three files: it removes an
  offset, given by hand or found by cross-correlation, and maps the channels
  onto a new time channel
  (`DlgMaths/calc_basis_dlg/DLGChnResampleXOffsetCalc_DIALOG.htm`,
  "Synchronize Data from Different Files").
- **Report.** A VIEW layout transfers to DIAdem REPORT
  (`ProcView/procView/procview_transfer_Report.htm`, "Transferring VIEW Layouts
  to DIAdem REPORT"), which lays out graphs and tables on worksheets
  (`GenPresent/GenPresent/GenReport_overview.htm`, "DIAdem REPORT").

LBA's DETT tools treat event type 26, the VI closing, as the end of one
benchmark run, after 25, 27 and 28 as it starts
(`ext-v2.0.1:experiments/dett-timing/dett-events.mjs:17-19`).

## Decision

1. **Search.** Each `run.tdms` carries root properties that DataFinder indexes:
   `lba_run`, `t0_utc`, `duration_s`, `frame_clock`, `frame_count`,
   `dett_event_count`, `visa_call_count`, `marker_count`, `absent_inputs`,
   `utc_offset_source`, and the LBA `capture.json` `workload`, `plane` and
   `source`. Groups carry their own counts and spans (DRS-REQ-013). The
   operator adds `<stationRoot>` as a DataFinder search area.
2. **Compare.** The station aligns two runs by the manual offset of DIAdem's
   synchronization, taken from an anchor:
   - the `n`-th DETT run-close event (type 26), the default, with `n` = 1; or
   - a marker chosen by label or id, a capture marker or a station marker.
   The aligned time is a new channel, `AlignedTime_s` = `Time_s` − the run's
   anchor, made with DIAdem's `ChnOffset` (free offset) rather than the
   synchronization dialog, which resamples onto one new time channel;
   `Time_s` is never overwritten. A run without the chosen anchor is
   refused with its reason, never aligned anyway. A third run, and
   cross-correlation of a chosen curve for runs without a common anchor,
   come after v0.2.0 (#88). ADR-0019 decision 7 gives the details (#86).
3. **Report.** The layout script transfers the review layout to REPORT and
   adds the analysis results of ADR-0010. Reports go to
   `<stationRoot>\run-<uuid>\reports\`.

## Consequences

- A specialist can find, for example, every run where `absent_inputs` is empty
  and `frame_clock` is `recorder`, without opening the files.
- Two runs line up on the same benchmark iteration, so their DETT patterns,
  VISA calls and curves overlay directly.
- Reports are files on the laptop. A report leaves it only through its own
  item on [ecosystem discussion #25](https://github.com/svelderrainruiz/ecosystem/discussions/25), one per run (ADR-0015, Q3).

## Alternatives

- **Cross-correlation as the default alignment.** Rejected: CPU and disk curves
  of two runs of one benchmark can correlate at the wrong lag when the load
  repeats. The DETT run-close event names the iteration exactly.
- **A station-built index file across runs.** Rejected: DataFinder already
  indexes TDMS properties.
- **Reports outside DIAdem, for example generated HTML.** Rejected for the
  first build: REPORT works from the same layout and needs no second tool.

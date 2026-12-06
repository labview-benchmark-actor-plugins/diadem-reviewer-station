# ADR-0012: Use Measurement Data Viewer as the fallback, on the station's TDMS

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-005

## Context

LBA names Measurement Data Viewer (`wovalab.tdms-viewer`) release 0.6.0 the
canonical tool for a person to review TDMS files made from captures
(`ext-v2.0.1:docs/information-for-users/user-guide.md:88-123`,
`ext-v2.0.1:CHANGELOG.md:59-62`). It is a free, read-only VS Code extension
that needs no NI software. The mprr transport files named `.tdms` are not TDMS,
and the viewer refuses them
(`ext-v2.0.1:docs/information-for-users/user-guide.md:125-130`).

The viewer's documentation
([Measurement Data Viewer](https://wovalab.gitlab.io/open-source/docs/measurement-data-viewer/latest/index.html),
[Time charts](https://wovalab.gitlab.io/open-source/docs/measurement-data-viewer/latest/charts.html))
says that it:
- shows the file, group and channel properties and a grid of values, and
  exports to CSV or Excel;
- plots channels against waveform time (`wf_start_time` and `wf_increment`),
  against a timestamp channel or a channel named as a time, or against the
  row index;
- plots channels of several groups on one time axis, with measurement cursors
  C1 and C2 and statistics between them;
- refuses a curve whose time goes back;
- since 0.6.0, plots a group without time against a time channel of another
  group of the same length
  ([CHANGELOG 0.6.0](https://gitlab.com/wovalab/open-source/vs-code-extension-for-tdms-file/-/raw/v0.6.0/CHANGELOG.md)).

On a capture alone, the viewer opens only the image TDMS. It shows the
stream's `Width`, `Height` and pixel format
(`ext-v2.0.1:docs/information-for-users/user-guide.md:113-118`) and each
picture as a channel of packed pixel numbers (ADR-0002), not as a picture. It
does not read the JSONL curves, the DETT trace, the NI I/O Trace or the
markers.

## Decision

1. **The fallback is the viewer on `run.tdms`.** A reviewer without DIAdem
   opens the station's `run.tdms` in Measurement Data Viewer 0.6.0, read-only.
2. **`run.tdms` is shaped for both tools.**
   - Every group has a timestamp channel `Time` in UTC next to `Time_s`
     (ADR-0002), so the viewer finds a time channel in every group without
     guessing from a name, and plots all groups on one axis.
   - Rows are in time order (ADR-0002), so no curve is refused.
   - `Uniform` channels carry the first point's instant in `wf_start_time`
     and 0 in `wf_start_offset` (ADR-0010), so the viewer, which reads
     `wf_start_time` alone, and DIAdem, LabVIEW and npTDMS, which add
     `wf_start_offset` to it, place them at the same instant.
3. **What the fallback gives.** Every curve, trace and marker channel on one
   time axis, two cursors with statistics between them, the properties of
   ADR-0009 and the exports.
4. **What it does not give.** The frame pictures at the cursor (ADR-0007),
   one cursor that also moves a picture, the event searches of ADR-0008, the
   analyses of ADR-0010 and the reports of ADR-0009. The fallback reviewer
   reads the frame index at C1 from `Frames` and opens that PNG by hand.
5. **Checked on the laptop.** That the viewer opens a real `run.tdms`, finds
   each group's `Time` and draws all groups on one axis is the laptop part of
   T-005. Until it passes, this rests on the viewer's documentation.

## Consequences

- A reviewer on any machine with VS Code reads a converted run, at the cost of
  one more channel per group.
- The fallback follows the release that LBA pins. A newer viewer release is
  used only after LBA makes it canonical.
- `run.tdms` leaves the laptop only as ADR-0015 allows, so the fallback is for
  reviewers who are given the file under that rule.

## Alternatives

- **The viewer on the capture alone.** Rejected as the fallback: it shows
  pixel numbers of one picture per second and nothing of the traces.
- **A CSV export of `run.tdms` for a spreadsheet.** Rejected: it loses the
  shared axis and the cursors; the viewer exports CSV anyway.
- **LBA's frame correlator.** Kept, not replaced: it remains LBA's view of the
  frames and curves of one capture, without the traces.

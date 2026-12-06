# ADR-0006: Lay out the specialist's view in DIAdem VIEW on one cursor

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-015

## Context

LBA's Frame Correlator, opened by `labviewBenchmarkActor.openFrameCorrelator`
(`ext-v2.0.1:package.json:78`, `ext-v2.0.1:src/extension.ts:2143`), shows:
- CPU, RAM and disk curves over the frame timeline, each normalized to its own
  range, and per-GPU indicators
  (`ext-v2.0.1:experiments/mprr-capture-ring/frame-correlator.mjs:1-6`,
  `ext-v2.0.1:experiments/mprr-capture-ring/frame-correlator.mjs:618-624`);
- a red vertical line that the reviewer drags or moves with the arrow keys
  (`ext-v2.0.1:experiments/mprr-capture-ring/frame-correlator.mjs:209-214`);
- the captured screenshot at the scrubbed frame;
- the markers, listed under the timeline (ADR-0008).

It shows no DETT event and no VISA call; LBA does not read them into a capture.

DIAdem VIEW gives:
- a crosshair cursor, whose vertical line moves with the mouse or the arrow keys
  (DIAdem help: `GenView/genview/VIEW_Cursor.htm`, "Cursor");
- cursor synchronization: areas that share the cursor dimension X show the
  cursor at the same x-coordinate (`GenView/genview/VIEW_Synchronisation.htm`,
  "Cursor Synchronization");
- curve labels taken from a text channel, drawn at the curve's points
  (`DlgView/DlgView/VIEW_2DCURVEPROP_Label_Dialog.htm`, "2D-Axis System: Curve
  Properties » Labels");
- a channel table (`GenView/genview/VIEW_CHANNEL_TABLE.htm`, "Channel Table");
- a graphic area that shows an image file (`GenView/genview/VIEW_Picture.htm`,
  "Graphic");
- scripts in VBScript or Python, which can react to the cursor
  (`Scriptview/events/VIEW_events_CursorChanged.htm`, "Event: OnCursorChanged").

## Decision

The repository holds a DIAdem script that builds the review layout from a
loaded `run.tdms`. The layout is one VIEW sheet. Every 2D axis system uses
`Time_s` as X and the cursor dimension X, so the crosshair cursor's vertical
line is the correlator's red line across all of them.

| Area | Shows | From |
| --- | --- | --- |
| 1 | CPU %, disk % (left axis) and RAM MB (right axis), each in its own unit | `Resources` |
| 2 | per-disk write and read MB/s | `Resources` |
| 3 | per-GPU utilization, memory and power | `Gpu` |
| 4 | DETT events as points: event type on Y, labelled with the `VI` text | `DettEvents` |
| 5 | VISA calls as points: duration on Y, labelled with the `Call` text | `VisaCalls` |
| 6 | markers as points on one line, labelled with their `Label` | `Markers` |
| 7 | the frame at the cursor | ADR-0007 |
| 8 | channel table of the DETT events, VISA calls and markers | the same groups |

The curves keep their units. The correlator's normalization lets three curves
share one axis in a narrow webview; DIAdem has room for one axis per unit, and
a specialist reads values, not shapes.

The layout script, not a saved layout file, is the source in the repository.
It is text, so it diffs, and it carries no data.

## Consequences

- One cursor reads frames, curves, DETT events, VISA calls and markers at one
  instant (DRS-REQ-015). The cursor's coordinates show in DIAdem's coordinate
  window (`GenView/genview/VIEW_Cursor.htm`).
- A long trace makes areas 4 and 5 dense. DIAdem follows the cursor in another
  area only while the value ranges match (`GenView/genview/VIEW_Cursor.htm`),
  so the script gives every area the same X range and offers one command that
  zooms all areas to the same span.
- A DETT or VISA trace with more than 1,000 events still plots every event as a
  spike, but omits the extra square symbols and displays at most 25 labels
  per curve. All event labels remain available in the channel table. Short
  traces and station markers retain their per-point labels and symbols.
- The script must be checked on the laptop, because DIAdem runs only there
  (ADR-0013).

## Alternatives

- **One axis system with normalized curves, as in the correlator.** Rejected:
  it hides units, and DIAdem has no webview size limit.
- **A saved layout file in the repository.** Rejected: binary-like, harder to
  review, and it may hold paths from the machine that saved it.
- **A DIAdem REPORT sheet as the view.** Rejected for review: REPORT is for
  output. The VIEW layout transfers to REPORT when a report is wanted
  (ADR-0009).

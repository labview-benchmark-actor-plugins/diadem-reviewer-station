# ADR-0008: Carry markers as events on the shared time base, and keep station markers beside the run

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-010, DRS-REQ-014

## Context

LBA keeps every marker in `capture.json` `markers[]`:
- **User markers.** The correlator adds a `user-marker` at the red line: the
  selected frame, its `tMs` as `instantMs`, an optional label of at most 80
  characters, an id `m-<ms>-<n>`, and an `imageGrab` of that frame
  (`ext-v2.0.1:experiments/mprr-capture-ring/frame-correlator.mjs:404-416`,
  `ext-v2.0.1:src/captureMarkers.ts:15`). The extension stores it with
  `appendCaptureMarker` (`ext-v2.0.1:src/extension.ts:2030-2045`).
- **Agent cues.** The MCP tool `add_capture_marker` and the GPU edge detector
  add `agent-cue` markers with `id`, `kind`, `label`, `instantMs`,
  `frameIndex`, `createdAt` (ISO 8601) and `imageGrab`
  (`ext-v2.0.1:src/captureMarkers.ts:96-105`,
  `ext-v2.0.1:src/mcp/runBenchmarkActorMcpServer.ts:169-176`). A GPU cue also
  has `source` {`kind: 'gpu-edge'`, `edge`, `gpuIndex`, `sampleMs`,
  `utilizationLag`} (`ext-v2.0.1:src/captureMarkers.ts:108-121`).
- `instantMs` is ms after frame 0 (`ext-v2.0.1:src/captureMarkers.ts:58-61`).
  `imageGrab` holds `toleranceMs`, `nearestFrameIndex`,
  `nearestCaptureEpochMs`, `deltaMs`, `admitted` and `imageRef`
  (`ext-v2.0.1:src/captureMarkers.ts:1-7`, `ext-v2.0.1:src/captureMarkers.ts:19-25`).
- An exact twin is not stored twice, and removals can be undone
  (`ext-v2.0.1:src/captureMarkers.ts:130-161`, `LBA-REQ-115`).

DETT has its own tag: the Generate User-Defined Trace Event function puts a
User Defined event in the trace, with a string of at most 255 characters and an
integer in its details (NI DETT manual:
`lvdett-api-ref/functions_generate-user-defined-trace-event.html`).

DIAdem finds events in channels: window, slope, difference and comparison
conditions joined with AND, OR and NOT (DIAdem help:
`DlgMaths/calc_basis_dlg/dlgchneventdetection_dialog.htm`, "Event Search"),
text conditions on text channels (`ComOff/ChnEventDetectionInStr.htm`,
`ComOff/ChnEventDetectionEqualStr.htm`), and turns the result into a status
channel, counts or durations (`ComOff/ChnEventCreateStatusChn.htm`,
`ComOff/ChnEventCount.htm`, `ComOff/ChnEventDuration.htm`). A search result is
a list of start and end positions
(`GenMaths/GenMaths/Calc_ChnEventFindResult.htm`, "Result of the Event Search").

## Decision

1. **Markers group.** The converter writes one row per marker, sorted by time:
   `Time_s` = `instantMs` / 1000 (ADR-0004), and `Id`, `Kind`, `Label`,
   `FrameIndex`, `GrabDeltaMs`, `GrabAdmitted`, `SourceKind`, `SourceSampleMs`.
   A field a marker lacks is empty or NaN.
2. **DETT tags are markers too.** Each DETT row whose event is User Defined
   becomes a marker of kind `dett-user-event`, at its DETT time, with the
   details text as its label.
3. **Station markers.** A marker set in DIAdem is written to
   `markers.station.json` in the station's run folder, with kind
   `station-marker`, `instantMs` on LBA's axis, a label of at most 80
   characters, and `createdAt`. The converter merges it into `Markers` on every
   conversion. The station never writes `capture.json`. The review's station
   marker step (`tools/station-marker.mjs`) converts the run again after an
   edit, with `--utc-offset` set to the operator's offset that `run.tdms`
   records when its conversion used one (ADR-0005). If that conversion is
   refused, the edit stays in the sidecar for the run's next conversion, the
   step reports `not-converted`, and `run.tdms` is unchanged. Before the step,
   the review closes, removing only the user commands it added to VIEW's
   events, by name, so another script's stay in order; it refuses the edit
   when it cannot tell its own entry. Only a failed open restores those events
   as they were. The step's result file must lie outside every LBA run and the
   station root. The review chooses it before it closes, with the step's own
   check (`check-result`): the first writable one in the temporary folder,
   `%LOCALAPPDATA%` or the station root's parent; with none, it refuses the
   edit and stays open. The step's exit code names a refused result file,
   since DIAdem runs it without a console; those codes (64 to 71) lie outside
   the ones Node.js exits with itself, so a Node.js failure after the edit is
   never read as a refusal that saved nothing (#78). Once the review has closed, it
   opens again at the cursor whatever happens to the result file; one that
   cannot be read, or is missing after the step ran, may hide a saved change,
   so the review says to check before trying again.
4. **Events.** The layout script offers searches over the shared time base:
   markers by kind or label text, and windows around a marker in which DETT
   events, VISA calls or curves meet a condition. Results become status
   channels and counts, which REPORT can show (ADR-0009).

## Consequences

- An LBA marker, a DETT tag and a station marker are rows of one group on one
  axis. The cursor and every search treat them alike.
- LBA's own view of the run never changes because of the station, and LBA's
  marker undo history stays LBA's.
- A marker set in DIAdem is not seen by LBA's correlator. Bringing it back to
  LBA would be an LBA change (an import of `markers.station.json`), not a
  station write.
- Known limit: the station root checks before writing `markers.station.json`
  and its lock are path-based (DRS-REQ-014). A swap of the station run folder
  for a link into the run between the last root check and a path-based create
  can briefly put a lock or staging file inside the run folder. The write is
  then refused with `root-in-run`, and the file is removed only while its path
  still names the file this writer created (same dev and ino). The stray file
  stays in the run if the writer crashes in that window, and also if the folder
  is swapped back before the cleanup. Handle-relative creation through a native
  helper (`NtCreateFile` relative to a verified directory handle, or `openat`
  with `O_NOFOLLOW`) fixes both;
  [DRS#22](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/22)
  tracks it.

## Alternatives

- **Write station markers into `capture.json` with LBA's `appendCaptureMarker`
  rules.** Rejected: it writes into the run folder, which DRS-REQ-014 forbids,
  and it would race LBA's own writes.
- **DIAdem VIEW flags as markers.** Rejected: flags select curve points to
  copy, delete or replace them (DIAdem help: `GenView/genview/VIEW_Flags.htm`,
  "Flag Functions"), not instants with labels.
- **Markers only as labelled points, with no event search.** Rejected: issue #1
  asks for DIAdem's searching, comparing and reporting.

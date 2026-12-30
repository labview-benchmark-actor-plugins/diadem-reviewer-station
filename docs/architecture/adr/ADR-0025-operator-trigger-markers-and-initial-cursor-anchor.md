# ADR-0025: Operator Trigger Markers, Sidecar Digesting, And Initial Cursor Anchor

- Status: Accepted
- Date: 2026-12-30
- Traces to: DRS-REQ-005, DRS-REQ-010, DRS-REQ-014

## Context

Interactive LabVIEW benchmarks (such as the `wei` testbench under `mprr ADR-0047`
and `LBA ADR-0103`) emit `mprr/operator-trigger@1` records into
`operator-triggers.jsonl` and promote them into `capture.json` `markers[]`
(`kind: "operator-trigger"`, `id: "op-start-<TestID>"`), alongside optional DETT
`User Defined` trace events (`OPERATOR_START|<TestID>|<epochMs>`).

Previously, `DRS` did not list `operator-triggers.jsonl` among `CAPTURE_MARKERS`,
did not merge raw `operator-triggers.jsonl` entries when converting a folder
prior to `capture.json` promotion, and always opened `DRS Review` with the
cursor parked at `xMin` (start of pre-roll) rather than the operator's `Start`
press.

## Decision

1. Add `operator-triggers.jsonl` to `CAPTURE_MARKERS` in `src/convert.mjs`. To
   preserve `drs-source/v1` `source_digest` values on runs without the sidecar,
   `listSourceInputs()` hashes `operator-triggers.jsonl` whenever present on
   disk (`info !== null`).
2. `parseOperatorTriggersText()` validates `mprr/operator-trigger@1` (and alias
   `labview-benchmark-actor/operator-trigger@1`), refusing non-BMP labels with
   `label-unreadable`, and `markersGroup()` merges any unpromoted entries into
   `Markers` deduplicated by `id`.
3. In `diadem/review.vbs`, `DrsBuildReview` snaps initial `sheet.Cursor.X1` via
   `DrsInitialCursorX` to the earliest `OPERATOR-START` trigger row within
   `[xMin, xMax]` (falling back to `xMin`), and adds `Previous operator trigger`
   / `Next operator trigger` stepping (`DrsStepTrigger`) without altering
   `diadem-reviewer-station/run@1` or `DrsPortalShape`.

## Consequences

- Existing `run.tdms` baselines, `source_digest` values on runs without
  `operator-triggers.jsonl`, and `DrsPortalShape` reopen checks remain unchanged.
- Reviewers opening an interactive `wei` capture land immediately on the frame
  and timeline spike where the operator pressed `Start`.

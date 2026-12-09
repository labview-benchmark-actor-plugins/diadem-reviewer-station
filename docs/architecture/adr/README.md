# Architecture Decision Records — diadem-reviewer-station

> Standards baseline: `repo-standards-review` v0.15.0. ADRs support the 42010
> architecture description. Format: Status / Context / Decision / Consequences /
> Traces-to.

## Index

| ADR | Title | Status | Traces to |
| --- | --- | --- | --- |
| [ADR-0001](ADR-0001-ecosystem-repository-standard.md) | Follow the ecosystem repository standard: gitflow, the RSR consumer kit and a generated wiki | Accepted | DRS-REQ-001, DRS-REQ-002, DRS-REQ-003, DRS-REQ-004 |
| [ADR-0002](ADR-0002-convert-inputs-to-station-tdms.md) | Convert each run's inputs to one station TDMS file | Accepted | DRS-REQ-005, DRS-REQ-014 |
| [ADR-0003](ADR-0003-converter-in-node-reusing-lba-dett-reader.md) | Write the converter in Node.js and reuse LBA's DETT reader | Accepted | DRS-REQ-006, DRS-REQ-009 |
| [ADR-0004](ADR-0004-dett-reference-time-base.md) | Use the DETT clock as the reference time base | Accepted | DRS-REQ-007, DRS-REQ-013 |
| [ADR-0005](ADR-0005-utc-offset-and-dates-for-text-exports.md) | Derive the UTC offset and the date of text-export times | Accepted | DRS-REQ-008 |
| [ADR-0006](ADR-0006-specialist-view-layout.md) | Lay out the specialist's view in DIAdem VIEW on one cursor | Accepted | DRS-REQ-015 |
| [ADR-0007](ADR-0007-frames-as-pictures-at-the-cursor.md) | Show the frame at the cursor as a picture, not as a video | Accepted | DRS-REQ-015 |
| [ADR-0008](ADR-0008-markers-as-events-and-station-sidecar.md) | Carry markers as events on the shared time base, and keep station markers beside the run | Accepted | DRS-REQ-010, DRS-REQ-014 |
| [ADR-0009](ADR-0009-search-compare-report-runs.md) | Search, compare and report runs with DataFinder, run alignment and REPORT | Accepted | DRS-REQ-005 |
| [ADR-0010](ADR-0010-sv-analyses-that-fit.md) | Apply the sound and vibration analyses that the sample rates support | Accepted | DRS-REQ-011, DRS-REQ-012 |
| [ADR-0011](ADR-0011-sv-analyses-that-do-not-fit.md) | Leave out the sound and vibration analyses that do not fit LBA's signals | Accepted | DRS-REQ-012 |
| [ADR-0012](ADR-0012-fallback-measurement-data-viewer.md) | Use Measurement Data Viewer as the fallback, on the station's TDMS | Accepted | DRS-REQ-005 |
| [ADR-0013](ADR-0013-where-it-runs.md) | Run the station on the operator's laptop, and test the converter anywhere | Accepted | DRS-REQ-006, DRS-REQ-016 |
| [ADR-0014](ADR-0014-trace-recording-convention.md) | Record the DETT trace and the NI I/O Trace by one convention beside the capture | Accepted | DRS-REQ-009, DRS-REQ-013, DRS-REQ-024, DRS-REQ-028 |
| [ADR-0015](ADR-0015-fixtures-and-data-boundary.md) | Test with synthetic runs and LBA's public trace; keep real runs and their products on the laptop | Accepted | DRS-REQ-016 |
| [ADR-0016](ADR-0016-relation-to-lba-reviewer-station.md) | Stay beside LBA's reviewer station, not inside its sign-off gate | Accepted | none (scope) |
| [ADR-0017](ADR-0017-license-holders-through-lba.md) | Run the station on each DIAdem license holder's machine, started from LBA | Proposed | DRS-REQ-018, DRS-REQ-019, DRS-REQ-022 |
| [ADR-0018](ADR-0018-ecosystem-requirements-review.md) | Review the ecosystem's requirements and API confidence in DIAdem | Proposed | DRS-REQ-020, DRS-REQ-021, DRS-REQ-022 |
| [ADR-0019](ADR-0019-frame-correlator-in-diadem.md) | The frame correlator in DIAdem | Proposed | DRS-REQ-023 |
| [ADR-0020](ADR-0020-approve-outputs-against-committed-baselines.md) | Approve the station's outputs against committed baselines | Proposed | DRS-REQ-005, DRS-REQ-007, DRS-REQ-008, DRS-REQ-009, DRS-REQ-010, DRS-REQ-011, DRS-REQ-012, DRS-REQ-013, DRS-REQ-014, DRS-REQ-015, DRS-REQ-016, DRS-REQ-020, DRS-REQ-021, DRS-REQ-023 |
| [ADR-0022](ADR-0022-native-evidence-as-same-commit-statuses.md) | Gate releases on A5 and A6 verdicts posted as same-commit statuses | Proposed | DRS-REQ-025 |
| [ADR-0023](ADR-0023-findings-drafts-targets-and-fingerprints.md) | Draft findings for LBA with explicit locators and deterministic fingerprints | Proposed | DRS-REQ-027 |
| [ADR-0024](ADR-0024-text-only-dett-and-split-iotrace-exports.md) | Read text-only DETT and split NI I/O Trace exports | Proposed | DRS-REQ-009, DRS-REQ-024, DRS-REQ-029 |

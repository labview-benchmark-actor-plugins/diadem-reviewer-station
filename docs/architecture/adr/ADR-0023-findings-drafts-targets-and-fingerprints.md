# ADR-0023: Draft findings for LBA with explicit locators and deterministic fingerprints

- Status: Proposed
- Date: 2026-12-08
- Traces to: DRS-REQ-027

## Context

LBA #205 consumes findings from an already-reviewed DRS run. DRS must provide
one draft for each station marker, timing gap and trace-check `fail` or `warn`.
LBA previews and files them; DRS never contacts GitHub.

The original proposal in #79 omitted a locator and identified timing gaps with
integer milliseconds. #104 records the corrected contract: marker IDs may be
absent or arbitrary, and distinct valid sub-millisecond gaps must not alias.

## Decision

1. `tools/draft-findings.ps1` requires `-RunFolder` and `-StationRoot`, and
   accepts optional `-ExpectUtcOffset`. It calls the existing station-root
   safety guard, validates the source run's `run-<uuid>` basename, then reads
   only `<StationRoot>\<run-id>\run.tdms` and its sibling
   `markers.station.json`. It requires the TDMS root `drs_schema`,
   `lba_run` and `t0_unix_ms` to agree with the source run. It never uses the
   TDMS `lba_run_dir` property to locate anything. Missing, stale or
   inconsistent artifacts, including a mismatch between sidecar markers and
   converted marker rows, refuse; the command never reconverts or writes.
2. The command emits one `drs-findings-draft@1` JSON object per finding:
   station markers are not preselected; timing gaps and trace-check findings
   are preselected. Trace-check findings come from the same
   `checkTraces()` inspection as `drs-trace-check@1`; `pass` creates none.
   The command neither detects nor contacts DIAdem, and makes no network call.
3. Every draft carries its locator:
   - marker: `station-marker:<zero-based index in markers.station.json markers[]>`;
   - timing gap:
     `group:<zero-based serialized TDMS group ordinal>|channel:<zero-based channel ordinal>|sample:<zero-based earlier-sample index>`;
   - trace check: `<rule id>|<subject>`, where the subject is the trace input
     concerned: `dett`, `iotrace` or `run`.

   TDMS ordinals follow serialized group and channel order, including the
   `Time_s` and `Time` channels in channel ordinals. Display names and paths
   are never identity. Timing uses the group's absolute TDMS timestamps. For
   each numeric channel, intervals connect successive non-NaN samples, even
   when missing rows lie between them; the locator retains the earlier
   sample's original row index. For even interval counts the median is
   represented exactly as the sum of the two middle intervals; a gap is
   included only when it is strictly greater than twice the channel's median.
   Channels with fewer than two sampled values and `Uniform` waveforms (which
   have no per-sample timestamp channels) are not gap sources.
4. The fingerprint is the first 16 lowercase hex characters of SHA-256 over
   UTF-8 `drs-finding/v1|<run_id>|<kind>|<locator>`. The exact vectors,
   including the two distinct sub-millisecond gaps from #104, live in
   `test/fixtures/finding-fingerprint-vectors.json` for DRS and LBA #205 tests
   to share.
5. Evidence is limited to decision-7 fields. Marker labels, channel names,
   source paths and trace text are not copied into drafts. Step and NI test IDs
   are attached only when a capture marker exactly matches the evidence
   instant and its label has the recognized manual-step form; otherwise they
   are omitted. Environment fields use only safe capture metadata and are
   empty when unavailable or unrecognized. The committed JSON Schema defines
   the required fields, kind-specific locator grammar and verdict rules.
6. Proposed targets for markers/timing gaps follow the capture's subject:
   IE and AF select their plugins copies; every other or absent subject selects
   LBA. Trace-check drafts target LBA. All targets are fixed repository names,
   never paths.
7. `.github/ISSUE_TEMPLATE/drs-finding.yml` provides the manual finding form,
   including the explicit locator and fingerprint fields.
8. The station release archive includes the PowerShell entry, Node module and
   JSON Schema so an installed station can run the same contract as the source
   tree (`tools/package_release.py`).

## Consequences

- LBA can validate the locator grammar and recompute each fingerprint without
  parsing title or Markdown.
- Repeated generation from unchanged converted artifacts is deterministic.
- The native laptop check remains separate from host-free tests and is not
  established by this decision or by synthetic fixtures.

## Traces-to

- DRS #79 and DRS-REQ-027.
- DRS #104's locator and shared-vector contract.
- LBA #207's marker at each manual-test step result.
- LBA #205's consumer validation and preview flow.

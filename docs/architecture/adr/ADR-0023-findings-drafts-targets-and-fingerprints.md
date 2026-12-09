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
   `markers.station.json`. The run ID is the folder name as its parent lists
   it, so a Windows path that names the run in other case is the same run;
   the converter records `lba_run` the same way, and names that differ only in
   case stay distinct on a case-sensitive file system. It requires the TDMS
   root `drs_schema`, `lba_run` and `t0_unix_ms` to agree with the source run,
   and the root `source_digest` to equal the source run's current digest. It
   never uses the TDMS `lba_run_dir` property to locate anything. Missing,
   stale or inconsistent artifacts, including a mismatch between sidecar
   markers and converted marker rows, refuse; the command never reconverts or
   writes.

   `source_digest` is written by the converter and recomputed read-only by the
   command with the same function (`runSourceDigest` in `src/convert.mjs`):
   lowercase SHA-256 hex over UTF-8 `drs-source/v1\n` followed by one line per
   converter input in ordinal name order. The inputs are `capture.json`,
   `ring.json`, `frames.jsonl`, `resources.jsonl`, `gpu.json`, `gpu.jsonl`,
   the `NITraces/` folder itself, and `NITraces/<name>` for every regular file
   directly in it. A regular file gives `<name>\0<byte count>\0<SHA-256 hex>\n`,
   a missing input `<name>\0-\0absent\n`, any other kind
   `<name>\0-\0not-a-file\n`, and an existing `NITraces/` gives
   `NITraces/\0-\0folder\n`. An input's kind is checked before it is opened,
   and again on the open handle, so a named pipe or device is never opened (on
   POSIX, opening a pipe for reading waits for a writer). The converter reads a
   trace file no further than its reader would: a `.det` over `--dett-max-mib`,
   the DETT text export or the NI I/O Trace CSV export (read only when there
   is no XML) over the text-export limit, or XML exports over their combined
   limit give `<name>\0-\0over-limit\n` without being read, and the reader
   then refuses the conversion by the file's size,
   so a published digest never holds such a line. The command's digest has no
   bounds, as it does not know the conversion's limits.

   The converter takes the digest before it reads any input and again right
   before each attempt to rename its staging file over `run.tdms`. If the two
   differ it refuses with code `source-changed`: the previous `run.tdms` is
   left byte for byte and the staging file is removed. A published digest
   therefore equals the inputs' digest both before the first read and at the
   last check before the rename. The station-root safety guard runs after
   that last digest, so it is the last check before each rename attempt and
   no input is read between it and the rename. The converter does not
   exclude writers: a change made after the last digest, while the rename
   completes, is published under the earlier digest and refused by the
   command as stale, and an input changed and restored between two checks
   (A, then B while it is read, then A again) is not detected. Convert a run
   only once LBA has finished writing it; nothing stronger is promised
   without excluding writers.

   The command takes the source digest before reading anything and again
   after the trace check. It reads `run.tdms` and `markers.station.json` once,
   drafts from those bytes (a sidecar reordered and restored meanwhile cannot
   shift a `station-marker:<index>` locator), and before returning drafts
   checks that both still have the bytes it read (or that the sidecar is
   still absent). An input, `run.tdms` or sidecar that
   changed after or during either step, as by a reconversion or a station
   marker edit while drafting, refuses with code 4 rather than mixing stale
   TDMS data with current trace-check findings.
2. The command emits one `drs-findings-draft@1` JSON object per finding:
   station markers are not preselected; timing gaps and trace-check findings
   are preselected. Trace-check findings come from the same
   `checkTraces()` inspection as `drs-trace-check@1`; `pass` creates none.
   Every draft is validated against the committed JSON Schema before exit 0;
   otherwise no draft is returned and the command refuses with code 4.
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
   instant, to the nanosecond, and its label has the recognized manual-step
   form; otherwise they are omitted. When several recognized step markers share
   an instant, the first in `capture.json` gives the IDs; the markers are
   indexed by instant once per command, not searched for each draft. A
   trace-check instant is exact only when its trace source keeps it to the
   nanosecond (the dated text and XML/CSV exports, or a `.det` time stamp that
   is a whole number of nanoseconds); otherwise the evidence omits the IDs.
   Each end of a trace is decided on its own, from the stamps in that end's
   microsecond: a stamp elsewhere that is not a whole number of nanoseconds
   leaves both ends exact. Environment fields use only safe
   capture metadata and are empty when unavailable or unrecognized: runs of
   white space in the LabVIEW version become one space, and a version outside
   the recognized forms or the schema's 120-character limit is omitted. The
   committed JSON Schema defines the required fields, kind-specific locator
   grammar and verdict rules.
6. Proposed targets for markers/timing gaps follow the capture's subject:
   IE and AF select their plugins copies; every other or absent subject selects
   LBA. Trace-check drafts target LBA. All targets are fixed repository names,
   never paths.
7. `.github/ISSUE_TEMPLATE/drs-finding.yml` provides the manual finding form,
   including the explicit locator and fingerprint fields.
8. The station release archive includes the PowerShell entry, Node module and
   JSON Schema so an installed station can run the same contract as the source
   tree (`tools/package_release.py`). The packaging tests check the unpacked
   archive itself for the entry and every file it loads, not the manifest that
   built it. When the Node.js step gives no result, the findings entry prints
   a fixed, path-free line instead of Node.js's error text.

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

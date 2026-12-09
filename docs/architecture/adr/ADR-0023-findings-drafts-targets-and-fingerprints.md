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
   so a named pipe or device found there is never opened (on POSIX, opening a
   pipe for reading waits for a writer), and again on the opened handle. On
   POSIX the open is non-blocking (`O_NONBLOCK`), so a pipe put in place of a
   checked input before the open is refused on that handle, not waited on.
   Node.js on Windows has no non-blocking or no-follow open (libuv defines
   `O_NONBLOCK` and `O_NOFOLLOW` as 0 there, and `fs.constants` leaves both
   undefined, so the station adds no flag), so that refusal of a swapped-in
   pipe is POSIX-only; on Windows the station relies on the regular-file
   check of the same opened handle.

   Every reader option (`--dett-max-mib`, `--dett-max-records`,
   `--uniform-max-mib`, a reader's byte or row limit, the verification
   budget) is checked before any input is listed or read, at every exported
   entry that takes one, not only by the converter. A MiB option is rounded
   down to bytes once, and one that then is not a positive safe integer of
   bytes (less than one byte, NaN, Infinity, too large to count exactly) is
   refused. A byte, record or row argument must be a nonnegative safe
   integer, and a positive one where zero would allow nothing: the raw
   whole-pass budget (`maxBytes` of `runSourceDigest`), the raw uniform byte
   budget (`maxBytes` of `uniformGrid` and `uniformGroup`, whose `limitMib`
   only names the limit in the refusal's text and is neither checked nor
   applied), and `--dett-max-records`. `drs-convert` checks a record count as
   text before it becomes a number: decimal digits with at most a fraction of
   zeros (`7`, `7.0`), so a nonzero fraction, even one a double would round
   away (`1.0000000000000001`, `9007199254740991.1`), an exponent, a sign or
   a value past 2^53 - 1 gives exit code 2; the MiB options keep their decimal
   fractions and are rounded down to bytes. The shared check (`wholeBytes`)
   takes only the minimums 0 and 1 and refuses any other minimum with a
   `RangeError` before it looks at the value. So zero differs by kind: a per-kind cap may be 0 (`readLimits: { xml: 0 }` lists
   every non-empty XML export `over-limit`, unread), while the raw budget
   may not. The entries are `readBounded` and `readTextExport`
   (`maxBytes`), `readDettText` (`maxBytes`, `maxRows`), `parseDettText`
   (`maxRows`), `ioTraceExportSource` and any source's `readLimits`,
   `runSourceDigest`, `sourceDigestBudget`, `dettLimits`, `dettOptions`,
   `readDett`, `readDettFile`, `detFileDettSource`, `inspectTraces`,
   `checkTraces`, `traceCheckDetails`, `traceUniformLimit`, `uniformGrid`,
   `uniformGroup`, `convertRun`, `draftFindings` and the options of
   `drs-convert`. Each
   refuses an invalid value with a `RangeError` (`drs-convert` with exit
   code 2) before any file-system call: before any call of a function of
   `node:fs` (synchronous, callback or stream), of `node:fs/promises` or of a
   `FileHandle` (its prototype's methods and its own `close`), which is what
   `test/helpers/limit-inventory.mjs` counts. Each reads every named option
   from the caller's object once, at entry, by property access, so an
   inherited, non-enumerable or getter option counts as an own one (no entry
   copies options by spread, rest, `Object.assign`, `Object.keys`,
   `Object.entries` or JSON), into a private frozen copy that alone governs
   its reads, so a getter or a later change to the caller's object changes
   nothing it reads. `readDettFile` checks its two limits before it calls
   `stat` and bounds both the read and the decode by the one frozen set it
   checked, and an injected decoder (`readDett`'s `reader`) is given that
   frozen set. The inventory calls each entry with every invalid value in
   each form an option can take (own, a getter on a class prototype,
   inherited from a plain object, non-enumerable, and a getter that is valid
   when first read and invalid afterwards), and with valid edges, each of
   which must give exactly its stated result, refusal code or exit code.
   The direct trace entries (`inspectTraces`,
   `checkTraces`, `traceCheckDetails`) check their DETT options even when an
   injected DETT source leaves them unused, but they take no source digest
   and do not apply the guard below for a source that declares no
   `readLimits`; only `convertRun` does. The converter reads a trace file
   no further than its reader would. A DETT or NI I/O Trace source may
   declare `readLimits`, the most bytes it reads of each kind (`{ det }` for
   DETT; `{ xml, csv }` for NI I/O Trace, the XML exports together), and
   must then refuse a file over them. The built-in sources declare theirs:
   `detFileDettSource` its `--dett-max-mib`, `ioTraceExportSource` its
   `maxBytes`, and the DETT text export is always read by the converter
   within the text-export limit. A source that declares none (an opaque
   injected reader) is held to the default source's limits (`--dett-max-mib`
   for the `.det`, the text-export limit for the exports): a file listed
   over them refuses the conversion with `limit-input` before any input is
   opened. A file listed over its bound gives `<name>\0-\0over-limit\n`
   without being read, and its reader then refuses it. A declared source
   that returns normally instead, for a file listed over its bound and
   unchanged since, has run once, and the converter has opened and written
   its one staging file, when the converter refuses with `limit-input` at
   its check before the first rename: there is no rename, the staging file
   is removed and the previous `run.tdms` is left byte for byte, so a
   published digest never holds such a line. The XML exports share their
   limit while they are hashed too: each export's bytes are debited from one
   allowance of it as they are read, so the exports are never hashed past it
   together, whatever their lengths were when listed. A file that grows past
   its bound (or past the XML allowance left) while a pass reads it refuses
   that pass with `limit-input` at once, whatever its source declares. No
   reader runs and nothing is staged in exactly two over-limit cases: (a) an
   overrun the first pass discovers while hashing, as such a growth, and (b)
   a file listed over the default limits for a source that declares no
   `readLimits`. A file listed over a declared source's bound is that
   source's to refuse, as above.

   Each source-digest pass hashes at most the verification budget of the
   run's source bytes: 1024 MiB (`SOURCE_DIGEST_MAX_MIB`), the same for the
   converter and the command. The budget bounds the source bytes one pass
   reads; it is not a limit on process memory or on everything a conversion
   or draft reads, whose readers, `run.tdms`, sidecar and outputs have their
   own limits. Every regular file the digest covers counts toward it,
   including those the converter does not otherwise read, such as an NI I/O
   Trace CSV shadowed by an XML export or an operator's notes in `NITraces`;
   the digest format still covers them all. The pass sums the files' sizes
   before opening any and refuses when they exceed the budget. While it
   reads, it debits each file's bytes from what is left and reads a file at
   most one probe byte past what is left of its bound and the budget, to see
   whether it grew; at the first file that did, it refuses, so a digest of
   part of the files is never computed or compared. A pass therefore reads at
   most the budget plus one probe byte, and the XML exports at most their
   limit plus that byte; a conversion's two passes read at most twice that.
   The converter refuses with code `limit-digest`, and the command with code
   5 and a path-free line. The budget is not an operator option:
   `digestMaxMib` of `convertRun` and `draftFindings` exists for tests, and
   the draft entry ignores it in a request. Raising `--dett-max-mib` does not
   raise the budget: a run whose files, its `.det` included, hold more is
   refused.

   A refused conversion never publishes: it does not replace `run.tdms`.
   That is not the same as never writing. A refusal of an option, of the
   first pass (cases (a) and (b) above included) or of an input by its
   reader comes before the converter writes anything. A refusal at the
   second pass or at a rename retry (`source-changed`, `limit-input`,
   `limit-digest`), including the `limit-input` for a file listed over a
   declared source's bound that the source did not refuse, comes after the
   converter has created the station run folder if it was absent and
   written one temporary staging file in it; the staging file is removed
   and the previous `run.tdms` is left byte for byte. The command never
   writes.

   The converter takes a whole digest pass before it reads any input and a
   second right before its first attempt to rename its staging file over
   `run.tdms`. If they differ it refuses with code `source-changed`: the
   previous `run.tdms` is left byte for byte and the staging file is removed.
   Before each retry of the rename (Windows refuses a replace while another
   program holds the file), it compares each input's kind, size, inode,
   device and modification and change times with the second pass's, opening
   none, and refuses with `source-changed` if any differs. A conversion
   therefore hashes at most twice the budget (plus a probe byte a pass) for
   its digest, however often the rename is retried. The station-root safety guard runs after that check,
   so it is the last check before each rename attempt and no input is read
   between it and the rename.

   The command takes a whole digest pass, with its own budget and without
   per-file bounds (it does not know the conversion's reader settings),
   before reading anything else, and a second after the trace check, so it
   too hashes at most twice the budget, plus a probe byte a pass. A run that converted within the
   budget drafts within it, as the conversion refused every file over its
   bound. It reads `run.tdms` and `markers.station.json` once, drafts from
   those bytes (a sidecar reordered and restored meanwhile cannot shift a
   `station-marker:<index>` locator), and before returning drafts checks
   that both still have the bytes it read (or that the sidecar is still
   absent): each one's length first, then its SHA-256 streamed from the
   file, so `run.tdms` is read into one buffer per draft. An input,
   `run.tdms` or sidecar that changed after or during either step, as by a
   reconversion or a station marker edit while drafting, refuses with code 4
   rather than mixing stale TDMS data with current trace-check findings.
   The command reads `run.tdms`, `markers.station.json` and `capture.json`,
   and the trace check its `capture.json`, through one handle and checks the
   kind again on that handle. On POSIX that handle is opened with
   `O_NONBLOCK` (and `O_NOFOLLOW` for the station artifacts), so a named pipe
   put in place of one after its kind was checked is refused (code 4, or
   `bad-input` from the trace check), not waited on. Node.js on Windows
   defines both flags as 0, so there the open is neither non-blocking nor
   no-follow and this refusal of a swapped-in pipe is POSIX-only: on Windows
   the command relies on the regular-file check of the same opened handle.
   The readers of the trace files and the converter's readers of its inputs
   open them by path after their checks: a pipe put in place of one of those
   while it is read is a change to a run that is not quiescent, outside the
   guarantee below, and can leave that reader waiting for a writer. Bounded
   completion is not promised when an input can be replaced while these
   readers run, nor for a special file (a named pipe, socket or device) given
   by path to a standalone reader (`readBounded`, `readTextExport`,
   `readDettText`, `readDettFile`), which stat it but do not refuse it by
   kind.

   Neither the converter nor the command excludes writers, and two
   sequential digest passes are not a locked snapshot. The guarantee holds
   for a finished, quiescent run whose inputs are regular files: one LBA has
   finished writing and nothing changes while it is converted or drafted:
   - (a) A change after the converter's last check, while the rename
     completes, is published under the earlier digest. A persistent change
     makes a later draft refuse it as stale; a conversion's success alone
     does not show that the producer had stopped.
   - (b) A change that is restored between two checks (A, then B while it is
     read, then A again), or between retries in a way that keeps the input's
     size, inode and times, is not detected. If the conversion consumed the
     intermediate bytes, a later draft need not refuse, as the restored
     inputs match the recorded digest.
   Convert and draft a run only once LBA has finished writing it; nothing
   stronger is promised without excluding writers.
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
   grammar and verdict rules. A trace-check body states the rule ID and level,
   then the constant reason and corrective-hint sentences for its rule ID and
   reason code from `TRACE_FINDING_TEXT` in `src/draft-findings.mjs`: a closed
   table of 36 rows with one entry for each pair in `TRACE_CHECK_RULES`, the
   closed enumeration exported by `src/trace-check.mjs`. The reason code is only
   a lookup key; nothing of the run or of the finding's message or fix text is
   interpolated, because both can carry run details. A pair without an entry
   gets one constant sentence pointing to the station's trace-check report. The
   table changes only the body text; fingerprints, locators, titles, evidence,
   source digests, `run.tdms` and finding identity are unchanged.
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

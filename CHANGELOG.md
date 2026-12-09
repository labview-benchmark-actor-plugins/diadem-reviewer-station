# Changelog

All notable changes to this repository are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] - 2026-12-09

### Added

- Findings drafts for LBA (DRS-REQ-027, ADR-0023, #79, #104, #110): `tools\draft-findings.ps1 -RunFolder <run>
  -StationRoot <root> [-ExpectUtcOffset <+hh:mm>]` derives finding drafts from a run the station has already converted.
  It applies the station root guard, reads only `<root>\<run-id>\run.tdms` and its `markers.station.json` (never the
  TDMS `lba_run_dir`), and never reconverts, writes a file, makes a network request or contacts DIAdem. On success it
  prints one ASCII JSON line, `{"code":0,"drafts":[...]}`, each draft validated against the new `drs-findings-draft@1`
  schema (`src/drs-findings-draft.schema.json`): one per station marker, not preselected, and one per timing gap (an
  interval of more than twice its channel's median) and per trace-check `fail` or `warn`, both preselected. Locators are
  fixed: `station-marker:<sidecar index>`,
  `group:<group ordinal>|channel:<channel ordinal>|sample:<earlier-sample index>` and `<rule id>|<subject>`. A
  fingerprint is the first 16 lowercase hex digits of SHA-256 over `drs-finding/v1|<run_id>|<kind>|<locator>`; the
  shared test vectors are in `test/fixtures/finding-fingerprint-vectors.json`. A draft carries no marker label, channel
  name, trace text, path or user name; a trace-check draft's body comes from a closed table of constant sentences. A
  `run.tdms` whose `drs_schema`, `lba_run` or `t0_unix_ms` disagrees with the run, or whose `source_digest` differs from
  a fresh digest of the run's inputs, is refused until the run is converted again. Refusals print one line on stderr
  and nothing on stdout, with exit code 1 (an incomplete station), 2 (arguments), 3 (station root), 4 (an unconverted,
  stale or inconsistent run, or a draft outside the schema) or 5 (a run over the 1024 MiB digest budget). The release
  archive carries the command, `src/draft-findings.mjs` and the schema. A manual `DRS finding` issue form requires a
  locator.
- Text-only DETT and split NI I/O Trace XML exports (DRS-REQ-029, ADR-0024, ADR-0014 amendment 2, #102, #103): a DETT
  `.txt` without its `.det` is read in the default seven-column, absolute-time format, and `DettEvents` records
  `source_format` `text-only` and `overflow_status` `unknown`, without the binary-only overflow, start index and message
  count; numeric event types are unknown, so E4 compare needs a capture or station marker as its anchor. A text-only
  first row within 1 µs of midnight is refused with `dett-text-relative-ambiguous`. An NI I/O Trace XML set of one base
  file and contiguous six-digit parts (`trace.000001.xml`, ...) is parsed file by file in part order, keeping identical
  calls at part boundaries; a missing base, a gap or a competing base is refused, and the whole set is limited to
  256 MiB. `capture.json` may give the capture's UTC offsets in `meta.utcOffsetMinutes` and `meta.stopUtcOffsetMinutes`
  (both or neither); they date local trace times (`utc_offset_source` `capture`), a `--utc-offset` must equal them, and
  differing start and stop offsets refuse local-time dating (DRS-REQ-008). Conversion and the trace check share these
  rules.
- Linux runs without traces (DRS-REQ-028, ADR-0014, #80, #105): the trace check gives no `no-traces` finding for a run
  whose `capture.json` `plane` and `meta.plane` are both `LINUX`. A missing, unknown or conflicting origin keeps the
  warning, and trace files on such a run are still checked as before.

### Changed

- The converter records `source_digest` in the TDMS root, a fingerprint of its inputs (`capture.json`, `ring.json`,
  `frames.jsonl`, `resources.jsonl`, `gpu.json`, `gpu.jsonl` and every regular file directly in `NITraces`; ADR-0023
  decision 1, #110). It takes the digest before it reads the inputs and again right before it replaces `run.tdms`: a run
  whose inputs changed meanwhile is refused with `source-changed` and the previous `run.tdms` is kept, and a run whose
  files exceed 1024 MiB in a digest pass is refused with `limit-digest`. `lba_run` is the run folder's name as its
  parent lists it. Reader limits are checked before any input is read and must give whole numbers of bytes, records or
  rows; `--dett-max-records` must be written as digits, with at most a fraction of zeros.

### Fixed

- NI I/O Trace XML times with a decimal comma (`hh:mm:ss,ffff`) are accepted and give the same nanoseconds as a period
  (ADR-0014 amendment 3, DRS-REQ-029, #106, #107). An export that mixes the two separators is refused with `bad-export`,
  and a split set whose files each use a different one with `split-traces`. DETT text times stay period-only and the CSV
  fallback is unchanged.
- A station root under a profile that holds the `NITraces` trace inbox, such as `%USERPROFILE%\Documents\drs-station`,
  is accepted: a folder that holds `NITraces` and no capture marker counts as an LBA run only when it is named
  `run-<uuid>` (DRS-REQ-014, #108, #109). Any `NITraces` folder, the inbox included, and the target of a `NITraces` link
  or junction (on Windows also `%USERPROFILE%\NITraces`, wherever it leads) are refused instead. The station root, the
    run's folder under it, the station marker step's `--result`, the reports folder and the report PDF are checked by
  one rule (`lbaZone` in `src/convert.mjs`) on the path as given and on every real path met while resolving it; the
  report checks its target through the new `tools/check-report-target.mjs`, which the release archive carries. A path
  that DRS cannot inspect is refused as unverified rather than taken as absent, and `tools/station-marker.mjs` refuses
  such a `--result` with that check's exit code (65 to 69), never 1; it checks the staged result once more before the
  rename and publishes nothing when that fails (71). A station marker lock that DRS cannot inspect, as while another
  writer makes or removes it, is waited for and refused `busy` at the deadline.
- Parallel station marker writers on Windows are refused `busy`, not `root-in-run` or a raw `EPERM`, while another
  writer makes or removes `markers.station.json.lock` (#116): before the lock is held, `EBADF` on the lock path and
  `EPERM` or `EBADF` on a path directly beneath it (such as `<lock>\resources.jsonl`) are waited out as `EPERM` on
  the lock already was, and an `EPERM` open of the lock until the deadline with no lock to read is refused `busy`,
  naming both causes it may have: another writer releasing its lock, or a folder that denies writes. Any other error
  or path is refused as before. The review's station marker step (`tools/station-marker.mjs`) says another station
  step holds the lock only for a `busy` that found it held (the refusal's `lockHeld`); for a lock it could not
  inspect or create, it shows the converter's message, which names the lock and the folder.

## [0.2.0] - 2026-12-08

### Added

- The A5/A6 received-file producer (DRS-REQ-025, ADR-0022 decision 6, #49): `tools/native-evidence-produce.ps1
  -RunFolder <run> -StationRoot <root> -A5Received <dir> -A6Received <dir>` opens the run through
  `tools/open-review.ps1`, runs the new `diadem/evidence.vbs` at two fixed cursor positions (`open`: the run's first
  timed sample; `mid`: the ⌈W/2⌉-th written frame) and closes, without saving, only the one DIAdem that started
  after its launch (none, and a stop, if two did). It writes
  `diadem-open.received.json` and `diadem-mid.received.json` (canonical JSON of the VIEW, Data Portal, E1 and E5
  state, without paths, times or ids; a drive path or a UNC prefix, two separators in a row in any mix of `\` and `/`, anywhere in a value is refused, a web URL is not) and
  `view.received.png` and `report-e5.received.png` (REPORT
  `Sheet.ExportToImage` at 1684 x 1191 pixels; `view`'s texts wrap, else are cut with "...", inside their areas).
  `tools/native-evidence-produce.mjs` refuses, writing nothing, a
  dirty checkout, a received directory inside a git working tree or already holding received files, and a broken
  output name, as `tools/native-evidence.mjs` does, and a received directory in the run folder or station root (by
  real path) and a staging file older than the checkout; a write failing part-way removes every file it wrote. A
  refusal of `tools/open-review.ps1` or of the Node.js step is reported as its own line, and every failure after the
  launch still closes the producer's DIAdem. The producer and `tools/native-evidence.mjs` count a folder whose name
  starts with `..` as inside its parent. The test plan's laptop step names the command and positions.
- Compare two runs, E4 (FC-LAYOUT slice B2, DRS-REQ-023, ADR-0009 decision 2, ADR-0019 decision 7, #86):
  `tools\open-review.ps1 -RunFolder <A> -StationRoot <S> -CompareRunFolder <B>` converts both runs and opens run A's
  review with run B's frame picture and text beside run A's. The runs are aligned on the n-th DETT run-close event
  (type 26; `-AnchorRunClose <n>`, 1 by default) or on a capture or station marker chosen by id or label
  (`-AnchorMarker`), in a new `AlignedTime_s` channel made with DIAdem's `ChnOffset`; `Time_s` is never changed. At
  each cursor each run shows its frame at or before the aligned instant, or says it is before its first or after its
  last frame; run B's frames are placed on run A's time in whole nanoseconds, so frames at the same offset from their
  anchors are shown together. A run without the anchor, or with two markers matching it, is refused with exit code 4
  before DIAdem is contacted. Both runs are checked before either is converted; a run compared with itself (also through a junction
  or link) or two runs with the same folder name or one shared station copy (including a link to a missing folder) is
  refused with exit code 2 and nothing written. Station markers are not edited while two runs are compared. A third
  run and cross-correlation are #88. New shipped files: `diadem/compare.vbs`, `src/compare.mjs`.

- P1 in the review's text box (FC-LAYOUT, DRS-REQ-023, ADR-0019, #91): below the trace, `Not sampled at this cursor:`
  names each resource and GPU curve with no value at the cursor, with the reason the E5 page gives (before the first
  sample, after the last sample, or no value at that sample); both use one helper in `diadem/review.vbs`.

- The E7 agent's DIAdem driver (FC-LAYOUT slice C, DRS-REQ-023, #55): `drs-agent --driver=diadem` and
  `drs-agent --mcp --driver=diadem` drive the open DRS Review on the licensed DIAdem 2026 (the stub stays the
  default). `open` (with P6, at an instant or a marker), `cursor.set`, `cursor.step` (frame, marker, DETT event,
  VISA call, gap), `state`, `marker.add` and `marker.remove` run the review's own commands through the approved
  route (`tools/open-review.ps1`; a new long-lived `tools/diadem-agent.ps1` child with `diadem/agent-bridge.vbs`;
  `DrsSetCursor` added to `diadem/review.vbs`), and every result is checked against `run.tdms` at DIAdem's own
  cursor. As in the stub, `open` without P6 sets the cursor to 0, clearing the review's step selection. New error
  codes `diadem-unavailable`, `diadem-busy`, `diadem-failed`, `diadem-timeout` (a call past its deadline: 120 s for
  `open`, 600 s for `report.clip`, 60 s otherwise; the automation child is stopped and replaced, and the next call or `open` through the same driver factory, in any of its review sessions, is refused once as `diadem-busy` before anything is spawned or written so DIAdem is inspected first; the state does not survive a restart of the Node.js process, after which inspecting DIAdem is the operator's responsibility; an answer that is not JSON is handled as a lost command the same way, and output with no request waiting only drops and kills the child), `not-review-layout`, `diadem-mismatch` and
  `review-stale` (a station marker's id or exact nanosecond time differs from the shown `run.tdms`, checked before
  any cursor call). `report.cursor` and `report.clip` run `DrsReportCursor` and `DrsReportClip` of
  `diadem/report.vbs` (slice B1) in the review and return the published PDF's path (redacted), page count and
  milliseconds (`elapsedMs`), with a 600 s deadline for a clip; each `[DRS-REPORT:<code>]` refusal keeps B1's code
  and message, also behind the words DIAdem 2026 puts before an error raised in a registered user command. The stub's reports now follow `diadem/report.vbs`: names `stub-<B1 name>[-N].json` (never replacing a
  file), one page per written frame, at most 200 (`clip-too-long`), `clip-same-marker` before `clip-order`,
  `report-too-dense` past 144 lines (a text value DIAdem 2026 cannot read counting, as in `report.vbs`, as its one-line fallback), a `#N` selector as a Markers row, and its write failures as `report-failed` and
  `report-target` instead of `io-failed` and `unsafe-path` (also for a report file or folder renamed away while it is written, leaving the renamed file, or a reports folder replaced by a file); a test keeps its codes equal to those `report.vbs`
  raises. The A7 approval's two report paths change to these deterministic names. Without DIAdem the driver fails explicitly and never falls back to the stub; the child runs
  the `diadem-support.json` preflight of `tools/open-review.ps1` before any DIAdem contact. The release
  archive carries the driver's three files, and `drs-agent` loads the driver only for `--driver=diadem`.
- Frame correlator commands in the DIAdem review (DRS-REQ-023, ADR-0019, #55), all on the one crosshair cursor: the
  review sheet's context menu steps to the first, previous, next and last written frame (P2), the previous or next
  marker, gap (E3), DETT event of a type or VI, or VISA call slower than a duration (E2), and adds or removes a station
  marker at the cursor (P4). The frame's text box adds the nearest written frame and its distance (P5), and the
  frame's interval with the DETT event and NI I/O Trace call counts, first VI and first call up to the next written
  frame (E1). A **DRS Frame timing** sheet shows the histogram of `Interval_s` and counts the gaps (E3). A station
  marker is saved only to the station sidecar by the new `tools/station-marker.mjs`, which converts the run again;
  the review closes and reopens at the same cursor, and the run folder stays unchanged. A new station marker label
  must be plain text that DIAdem 2026 can read: `addStationMarker` refuses one with a character outside the Basic
  Multilingual Plane, such as an emoji, with code `label-unreadable` and one reason on every route (the review before
  it closes, `tools/station-marker.mjs` and the agent's `marker.add`, exit 1), and the sidecar stays unchanged. Any
  other VI, event, call or label that DIAdem 2026 cannot read shows as not readable, and a station marker whose kind or
  id cannot be read gets no Remove entry. A gap is an interval of more than twice the median; exactly twice is not a
  gap and is in histogram class 20, as the classes are closed on the right. Before the review closes for a station
  marker, the Data Portal's groups, channels (name, length and data type) and root properties (name and value) must be
  as the review opened them, else nothing is saved or removed. `tools/station-marker.mjs` keeps the sidecar's lock
  until it has published `run.tdms`, so the later of two steps' marker sets is published, and refuses before any edit
  a `--result` that is a link or a folder, or lies in the run folder, in any other LBA run or in the station root,
  as given or once links are resolved; it writes the result as a new file renamed into place, and its exit code names
  the reason it refused one. Before it closes, the review chooses the result file with `tools/station-marker.mjs
  check-result`: in the temporary folder, `%LOCALAPPDATA%` or the station root's parent, whichever is first outside
  the run, any LBA run and the station root, and writable; with none, it refuses and stays open. After the step, the
  review opens again at the cursor even when its result file cannot be read or deleted, and says when the change may
  have been saved. The review closes for a
  station marker by removing only the user commands it added to VIEW's events, by name, so another script's stay in
  order, and refuses the edit when it cannot tell its own; only a failed open restores the events as they were. It converts a run whose conversion used the operator's UTC offset again with the
  offset `run.tdms` records, which the review passes as `--utc-offset`; when the conversion is still refused, it
  reports `not-converted`: `run.tdms` was not updated and the change is kept for the run's next conversion. A repeated
  step visits rows at one instant in row order only while the cursor stays where the step left it; after the cursor
  moves, even back to the same instant, the step starts from the cursor, and a step's note is gone for good. The VISA
  step's duration is entered in milliseconds. Host-free regressions run
  `diadem/review.vbs` against DIAdem stand-ins and the agent stub's known answers; native acceptance remains #35's.
- Reports from the DIAdem review (DRS-REQ-023, ADR-0019 decision 6, #55): **Report at cursor** (E5) and **Report clip
  between two markers...** (P7) in the review's context menu, made by the new `diadem/report.vbs` (in the release
  package, and required by the review launch's station check) as PDF files from
  DIAdem REPORT under `<stationRoot>\run-<uuid>\reports\`. A page holds the frame and its picture, every curve's value
  and the E1 trace at its instant, with missing pictures, unsampled curves and empty or absent traces stated. A clip
  has one page per written frame between two markers, both included, at most 200 pages; the same marker twice, a
  reversed pair, an unknown, empty or ambiguous (shared) marker id, no markers, no frame between them and a longer clip are refused with
  `[DRS-REPORT:<code>]` before any page is made. Every line is on the page: a dense page uses smaller text and columns,
  down to 1 % of the page height, and is refused (`report-too-dense`) if it still does not fit. Lines are in Courier
  New on a landscape sheet, wrapped and cut by bounded character widths (0.6 em, 1.2 em for every UTF-16 code unit
  from U+1100 up) so none passes its column, in work bounded by the column's rows whatever the text's length. The clip prompt takes a row as `#<row>` and anything else as an id. A report never replaces a file and never writes in the LBA run folder (the reports folder is checked again before each page's export, the publish and the removal of its unfinished file, which is appended to, published or removed only while it is still the file this report wrote, by its size and last-written time; a reports folder that cannot be created is refused as `report-target`)
  or `run.tdms`. `DrsReportCursor`, `DrsReportClip` and `DrsReportClipByIds` return the path, pages and elapsed ms
  for the E7 DIAdem driver. Host-free regressions run `diadem/report.vbs` against REPORT stand-ins
  (`test/review-report.test.mjs`); native acceptance remains #35's.
- A trace check before DIAdem (#73, DRS-REQ-024): `tools/check-traces.ps1`
  checks a run's DETT and NI I/O Trace files and their timing against the
  capture, with the trace reading that conversion uses, and prints one
  `drs-trace-check@1` result of aggregates only, with the verdict `pass`, `warn`
  or `fail` and a fix for each finding. It only reads the run folder and never
  contacts DIAdem. ADR-0014, amendment 1, records its 2 s tolerance. An I/O
  Trace export of exactly 1000 calls, NI I/O Trace's default Call history depth
  (NI I/O Trace help, Capture Options), that starts more than 2 s after the
  capture warns that its earlier calls were probably dropped. The release archive
  includes `src/trace-check.mjs` and `tools/check-traces.ps1` (#93).
- A release gate for the native approval checks A5 and A6 (DRS-REQ-025, ADR-0022, #49). On the DIAdem laptop,
  `tools/native-evidence.mjs` compares the received VIEW and REPORT state with the approved state, and the received
  screenshots with the operator-approved images, all kept outside the repository. It posts only the verdicts and
  aggregate numbers as the commit statuses `drs/A5` and `drs/A6` on the clean, checked-out commit it tested. The
  `native-evidence` workflow fails a pull request into `main`, a push to `main` or a `v*` tag unless both are `success`
  on that exact commit, and `tools/package_release.py` builds no archive for such a commit. The real statuses are first
  posted by the laptop layout run (#55).

### Fixed

- The station marker step's result-file refusal codes are now 64 to 71, outside the exit codes Node.js uses itself
  (#78). Before, a Node.js failure after the step saved its edit, such as 5 for a fatal V8 error, read as a refused
  result file, and the review said nothing was saved; it now says the change may have been saved.
- A step of the review's context menu was made cheaper toward the E6 budget (#77). E6 measured at
  7ec59629ca1cb62365894d58cddd96e8c6ecfd276f60c5c52b4396016d753b91, 100 moves per run: run 1 (cold) median 71.9 ms,
  max 100.8 ms; run 2 (after a 45 s idle wait) median 71.0 ms, max 1198.3 ms; verdict pending FC-AT (operator). Each
  step's list of the rows it can stop at is built once per review open and filter and kept as one
  object, which later steps search in place by binary search without copying it, instead of reading a channel from
  the cursor (a gap step read every frame); the cursor callback reads each channel once; and a step calls no
  `View.Refresh`, so VIEW, with its `AutoRefresh` on, redraws only the cursor, picture and text box as they change,
  where a refresh redrew the whole layout in about 0.8 s on a real run. A list's key holds a threshold exactly, and a
  VI read in one block is matched as text, as it is row by row. The new `diadem/time-steps.vbs` times the 100 steps
  of E6 with E1 shown, each as its own call into the review, as the context menu makes it, until VIEW has drawn it.
  It starts with the review's first step after it opens and reports each kind's first step apart; only steps that
  move the cursor are E6 samples, while steps to a tied row and steps that find no row are reported apart; and DETT
  and VISA steps use the run's rarest event type and VI and its 95th percentile call duration.
- A review opened again forgets every step's state. Before, a step's move cut short, such as by a script stopped
  inside the cursor callback, left the review treating every later manual cursor move as a step's, so a step's note
  never cleared.
- Concurrent first opens of the E7 agent no longer refuse with `busy`: a waiter for the station salt's lock reads the
  complete 32-byte salt without the lock instead of waiting its turn behind every other opener, so eight concurrent
  first opens share one salt within the 2-second lock wait (#70).

## [0.1.0] - 2026-12-06

### Added

- A Windows operator launcher for the DIAdem review sheet and a manual
  cursor-latency check (#15); full live laptop acceptance is pending. The
  launcher reports success only when DIAdem confirms the sheet opened. A run is
  checked from its file header before loading, and a failed open removes what it
  added to the Data Portal and VIEW, so a retry is not blocked. The launcher
  requires an explicit converted TDMS input; the laptop trial uses only
  authorized real data, never the host-free synthetic fixtures. Launches are
  serialized for the Windows session. Failed opens restore pre-existing root
  values and the VIEW cursor callback list, and report incomplete rollback.
  Host-free launch checks cover confirmed, failed, pending and unreadable results
  and lock release after command failures. The live cursor uses `Frames/ShownRow`
  in O(log n), including long unwritten gaps; legacy or incomplete indexes are
  refused with reconversion instructions.
- The local E7 agent contract, JSONL/stdio MCP transports, salted-HMAC responses and logs, and A7 converted-fixture
  stub approval (#44). Stub reports explicitly remain non-rendered and do not constitute DIAdem acceptance.
- Exact-build DIAdem support metadata and a non-starting 64-bit registration probe with host-free T-019 checks (#52).
- Frame correlation channels and a shared nanosecond-derived time key for synthetic and converted runs (ADR-0019, #38).
- ADR-0020 proposes approval checks against reviewed baselines, with A1 to A6 in the test plan (#39).
- The proposed frame-correlator design and acceptance test (DRS-REQ-023, ADR-0019, T-023; #35).
- The design of the station's part of the ecosystem's DIAdem adoption (grant G25): ADR-0017 runs the station on each
  DIAdem license holder's machine, started from the LabVIEW Benchmark Actor 3.0.0, and ADR-0018 reviews the ecosystem's
  requirements and API confidence levels in DIAdem; DRS-REQ-018 to DRS-REQ-022 and T-018 to T-022, all planned.
- A DIAdem and Python reference page (`docs/architecture/diadem-python-integration.md`): NI's canonical guidance on Python
  in DIAdem, followed through every Additional Resources link, with sources and the station findings it implies.
- The ecosystem repository standard (#2, ADR-0001): gitflow with `develop` as the default branch, the
  repo-standards-review consumer kit `v0.15.0` baked with `cruft`, the base-branch guard, and the wiki generated
  from `docs/` under `rsr/ecosystem-wiki-standard@8`.
- The `wiki` workflow: `wiki-validate` on every pull request and push, and `wiki-publish`, which publishes the wiki
  after every push to `develop` and checks the published wiki for drift.
- The first software requirements (DRS-REQ-001 to DRS-REQ-004), their tests (T-001 to T-004), and the architecture
  description skeleton for the design pass (#1).
- The published wiki passes the reference checker `projectbuddy-wiki` (DRS-REQ-004, T-004): 0 problems, exportable (#2).
- The design pass (#1): the architecture views (inputs, time base, the specialist's view, tagging and correlation,
  sound and vibration analysis, fallback, where it runs, data boundary, relation to LBA's reviewer station), the
  decisions ADR-0002 to ADR-0016, the requirements DRS-REQ-005 to DRS-REQ-016 (Planned) and their tests T-005 to
  T-016.
- The converter's Node.js package and its DETT reader (#10, DRS-REQ-006, ADR-0003): LBA's `nrbf.mjs` and
  `dett-events.mjs` vendored unchanged from `ext-v2.0.1` under `vendor/lba-dett/` with their SHA-256s, the wrapper
  `src/dett.mjs` with the reader limits 256 MiB and 8,000,000 records (`--dett-max-mib`, `--dett-max-records`) and
  a refusal that names the `.det`, LBA's code, the limit and both remedies, and the CLI `drs-convert`, which for now
  only reads a `.det` (`--read-det`).
- T-006: the DETT reader decodes LBA's public trace, fetched at test time from `ext-v2.0.1` pinned by its commit (or
  read from `DRS_LBA_FIXTURES` offline) and checked by SHA-256, to its expected values; with the limit tests of
  DRS-REQ-009.5 and the vendored files' SHA-256 check.
- The `tests` workflow: `npm test` on Node.js 24 on every pull request and every push to `develop` and `main`.
- The run converter (#11, DRS-REQ-005 criteria 1 to 4, DRS-REQ-007, DRS-REQ-013, DRS-REQ-014): `drs-convert
  <runFolder> --station-root <dir>` writes `<dir>\run-<uuid>\run.tdms` in the layout
  `diadem-reviewer-station/run@1` (ADR-0002) with the groups `Frames`, `Resources`, `Gpu`, `DettEvents`, `VisaCalls`,
  `Markers` (from `capture.json` markers) and `Uniform` (#14), `Time_s` and `Time` on the time axis of
  ADR-0004, the root properties of ADR-0002 and ADR-0009 with `absent_inputs`, and each group's span, the DETT
  overflow state, `late_start`, `clock_assumed` and the GPU utilization lag (DRS-REQ-013). It only reads the run
  folder, refuses a station root inside `captures\run-*` or inside any LBA run folder (one holding a run marker such
  as `capture.json`) before reading anything, and refuses LBA schema strings it
  does not know. Its DETT and NI I/O Trace sources are pluggable; this build reads the `.det` and no NI I/O Trace
  export (#12).
- `src/tdms-writer.mjs`, a TDMS 2.0 writer with no dependencies, and `src/synthetic-run.mjs`, the synthetic run
  generator of ADR-0015 (decision 1), whose runs the tests write at test time and never commit.
- T-005 (criteria 1 to 4), T-007, T-013 and T-014, which read `run.tdms` back with a test-only TDMS reader, and an
  optional cross-check with npTDMS that runs when a Python with `nptdms` is found and is skipped otherwise.
- Markers and the station sidecar (#13, DRS-REQ-010, ADR-0008): `Markers` now also holds each DETT User Defined
  event as kind `dett-user-event` at its DETT time with its details as the label, and each entry of
  `<stationRoot>\run-<uuid>\markers.station.json` (schema `diadem-reviewer-station/markers@1`) as kind
  `station-marker` at its `instantMs`, all in one time order by integer nanoseconds (rows at one instant keep the
  order LBA, DETT, station). `addStationMarker` writes a station marker (a label of at most 80 characters,
  `createdAt` a valid ISO 8601 date and time; a day its month lacks, such as 2031-02-30, is refused on add and on
  read) to that file with the station root checks of DRS-REQ-014 and a staged write-and-rename under the exclusive
  lock `markers.station.json.lock` (retried for `lockTimeoutMs`, about 2 s by default, then refused with `busy`; a
  non-finite or negative `lockTimeoutMs` is refused; a lock whose body cannot be written or closed is removed only
  while it is provably ours, by file identity and its own token; a stale lock is cleared by hand, see the README;
  the station root is checked again before each lock attempt, once the lock is held, before the staging file is
  created and before the rename, and a staging file is removed on failure only while its path still names the
  file this writer created; a swap between the last check and a create is a known limit, DRS#22); a conversion
  reads the file, never writes it, and
  refuses one that breaks the rules.
  T-010 covers it, and T-014.2 converts with a station marker.
- The `Uniform` group (#14, DRS-REQ-011, DRS-REQ-012, ADR-0010, ADR-0011): `src/uniform.mjs` writes each CPU, RAM,
  disk and GPU curve on a 0.1 s grid (linear interpolation, NaN outside the samples and in gaps over 0.5 s) and
  counts DETT events, per event type, and NI I/O Trace calls in 1 ms bins, as waveforms on one grid with
  `wf_start_time` (the first point's instant), `wf_start_offset` 0, `wf_increment`, `wf_samples` and
  `drs_t0_offset_s` (the first point's `Time_s`). A group over 512 MiB is refused before it is
  built, naming its span and the option `--uniform-max-mib`; whatever the limit, a grid of more than 2^31 − 1 points
  or of 2^53 ns or more is refused, and so are more than 2^31 − 1 bins when there are event-rate channels. The TDMS
  writer takes typed arrays. T-011 and T-012
  check the values on synthetic runs, and the npTDMS cross-check checks that each waveform's absolute time track
  starts at its first point's instant.
- The data-boundary check (#9, DRS-REQ-016, ADR-0015 decision 8, T-016): `tools/data_boundary_check.py` fails on a
  tracked `.det`, `.nitrace`, `.tdms`, `.tdms_index`, `.png`, `.jsonl`, `capture.json` or `ring.json`, and on a path
  or text holding `run-` and a UUID, unless `test/fixtures/APPROVED.md` lists the file's exact path with the link of
  its approval item on ecosystem discussion #25. It reads the content git will commit (the index blobs), not the
  working tree, and refuses submodules, Git LFS pointers and paths with a `filter` attribute. An `APPROVED.md` row never waives these. A filter driver named `unset` or `unspecified` is refused. The `data-boundary` workflow runs the check and its tests on every
  pull request and every push to `develop` and `main`. `test/fixtures/APPROVED.md` defines the row format and lists
  no fixture yet.
- The trace text exports (#12, DRS-REQ-008, DRS-REQ-009, ADR-0005, ADR-0014): `src/text-exports.mjs` joins DETT's
  `.txt` export to its `.det` row by row (each row numbered as its position and within 1 µs of its event after the
  offset), fills `VI`, `Event`, `Details` and `CpuId` of `DettEvents` from it, and derives the UTC offset from the
  pair; it parses NI I/O Trace's XML export, or its CSV export when there is no XML, into `VisaCalls` (with
  `export_format`), dating each time of day within 12 hours of `T0`. The root properties `utc_offset_minutes` and
  `utc_offset_source` (`dett-pair`, `operator` or `none`) say which offset applied; `drs-convert --utc-offset
  <+hh:mm>` gives it when there is no pair, and when given with a pair it must agree modulo 24 hours and is stored as
  the operator's. The converter refuses two files of one kind in `NITraces`, a `.txt` without its `.det`, a pair that
  does not match, an offset that changes, a `--utc-offset` that does not agree with the pair (`utc-offset-mismatch`),
  a pair offset in (+12:00, +14:00] without `--utc-offset` (`utc-offset-ambiguous`, ADR-0005 amendment 1), a pair
  whose first row is at 00:00:00, as a relative export's is, without `--utc-offset` (`dett-text-relative-ambiguous`),
  I/O Trace times with no offset, times spanning more than 12 hours (each I/O Trace call's end included, measured on the calls in the order recorded with midnight crossings unwrapped before the first is dated nearest `T0`, ADR-0005 amendment 1 item 6), I/O Trace calls whose start is more than 1 s (the out-of-order tolerance) and at most 12 hours before the latest start before it, across midnight too, as their order is ambiguous (`time-span`), a DETT
  export in relative time, an XML element it does not know, an XML character or character reference outside XML
  1.0's Char production, a literal `]]>` outside CDATA, a comment holding `--` or ending in `-`, an XML declaration
  that is not at the start of the file, does not match XML 1.0's grammar or names an encoding other than UTF-8,
  anything but XML's white space (S) outside the root element or between a tag's parts, a CDATA section outside
  the root, and a text export over 256 MiB, read with the `.det`'s bounded read (`src/bounded-read.mjs`). The XML
  reader turns CRLF and a lone CR into LF and a literal tab or line end in an attribute value into a space, as XML 1.0
  does; a character reference keeps its character, and may have any number of leading zeros. A DETT pair is refused
  at its first bad row, whether the row fails to parse or to pair; parsing stops at the first row that does not
  parse. The DETT text, CSV and JSON-lines readers scan their text record by record instead of splitting it or
  building every record first, so an export of millions of empty or malformed lines under the read limit is refused
  at its first bad record instead of exhausting the heap. A DETT row's fields are found from its first six tabs, the
  rest kept as Details, and a CSV record of more than 5 fields (the four and the empty one after the trailing comma)
  is refused with `bad-export` as soon as its sixth field starts; records with extra empty fields, accepted before,
  are refused. The CSV status pattern no longer backtracks quadratically on a long status field, and a text export
  with two BOMs is refused: only one leading BOM is stripped. A quoted CSV field's `""` and an XML text's references
  are decoded in blocks rather than appended one at a time, so a 64 MiB field of either decodes within a 256 MiB heap;
  the text of a status or buffer, which the converter discards, is checked but not kept. The XML's CRLF and lone CR
  are made LF in blocks too, and buffers and output parameters are checked and then dropped rather than kept until
  their call ends, so a 64 MiB export of line ends or of many buffers is also read within a 256 MiB heap.
  An XML text's runs, which each CDATA section or comment ends, are joined in blocks as well, so a parameter of
  many short CDATA sections or comments no longer holds one string per run until it ends.
- T-008 and T-009 on synthetic runs whose exports `src/synthetic-run.mjs` writes at test time.

### Changed

- DRS-REQ-011 criterion 4, ADR-0010 and ADR-0012 (#14): a `Uniform` channel's `wf_start_time` is its first point's
  instant and `wf_start_offset` is 0, because NI's waveform properties, which npTDMS follows, place a point at
  `wf_start_time + wf_start_offset + k * wf_increment`; the start on `Time_s` is `drs_t0_offset_s`.
- The converter checks the station root again right before it renames the staged `run.tdms` into place, and after
  each retry's wait (#14, DRS-REQ-014). After a failure it removes the staged file only if the path still names the
  regular file it created (same dev and ino, taken from the file handle), so a root swapped before or after the write
  never costs a run file; otherwise, or when that identity is unknown, it removes nothing and its refusal names the path
  the staged file was written as. The staged file's name is random (`.run.tdms.<16 hex>.staging`). A root swapped
  around that removal is reported too: the removal is not forced and the root is checked again after it.
- ADR-0015 records the operator's answers to its three data-boundary questions (#1), given on ecosystem discussion
  #25 on 2026-12-04: the six NI product releases the design was checked against (D4), the four derived subsets of
  run-a79502ec that may become fixtures once the fixture check exists (D5), and one approval item per run for a
  product of a real run that leaves the laptop (D6). ADR-0009, ADR-0013 and the architecture overview follow.

### Fixed

- The wiki workflow runs one at a time per ref, in push order, and `wiki-publish` publishes only when its commit
  is still `develop`'s head, so neither an older push nor a re-run of an older run can leave the wiki behind `develop`
  (#6).

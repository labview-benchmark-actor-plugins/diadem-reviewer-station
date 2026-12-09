# diadem-reviewer-station — Software Requirements Specification

> Standards baseline: `repo-standards-review` v0.15.0. Requirements follow
> ISO/IEC/IEEE 29148 §5 (requirement quality: verifiable, unambiguous,
> traceable). Requirement IDs are `DRS-REQ-NNN`; acceptance criteria are cited
> by position as `DRS-REQ-NNN.M`.

## Introduction

`diadem-reviewer-station` lets a technical specialist review a LabVIEW
Benchmark Actor (LBA) capture in DIAdem: its frames, its CPU, RAM, disk and GPU
curves, and the Desktop Execution Trace Toolkit and NI I/O Trace traces
recorded with the same run, on one time base.

The requirements of the station itself follow from the design pass
([#1](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/1)).
DRS-REQ-001 to DRS-REQ-004 hold the repository standard that every ecosystem
member meets
([#2](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/2),
ADR-0001). DRS-REQ-005 to DRS-REQ-016 hold what the design pass fixes
(ADR-0002 to ADR-0015). DRS-REQ-018 to DRS-REQ-023 hold the station's part of the
ecosystem's DIAdem adoption, under the operator's grant G25 (ADR-0017,
ADR-0018, ADR-0019). DRS-REQ-024 checks a run's copied traces before LBA opens
the run in DIAdem
([#73](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/73),
ADR-0014). DRS-REQ-029 defines LBA 3.1.0's text-only DETT and split XML
collection contract (ADR-0024). DRS-REQ-025 holds the release gate for the evidence that
only the DIAdem laptop can produce (ADR-0022). DRS-REQ-027 defines read-only
finding drafts for LBA's preview and filing flow (ADR-0023). DRS-REQ-017 is reserved by
[#28](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/28).

---

### DRS-REQ-001: Consumer kit pin

- Status: Accepted
- Statement: The repository shall pass the repo-standards-review consumer check of its pinned consumer kit on every pull request and on every push to `main` and `develop`.
- Rationale: The consumer kit pins the repo-standards-review release that every ecosystem member follows. Its check keeps the pin, the managed files and the script line endings intact.
- Acceptance Criteria:
  1. `.cruft.json` records the consumer kit template at tag `v0.15.0`, and `.repo-standards-review.json` (`rsr/consumer-pin@1`) records RSR `v0.15.0` at commit `3d4a10f1e974ad5a3cb09840c452159465154f6d`.
  2. `python3 .repo-standards-review/check_consumer.py` exits 0.
  3. The `consumer-check` job runs on every pull request and on every push to `main` and `develop`, and both branch rulesets require it.
- Verification: Test (T-001).

### DRS-REQ-002: Generated wiki

- Status: Accepted
- Statement: The repository's wiki shall be the output of the consumer kit's wiki generator for the `docs/` folder at the head of `develop`.
- Rationale: Generating the wiki from `docs/` keeps one source, makes the wiki reproducible byte for byte, and keeps it from drifting from `develop`.
- Acceptance Criteria:
  1. On every pull request and every push to `main` and `develop`, the `wiki-validate` job runs `python3 .repo-standards-review/wiki_generate.py`, which reports `problem_count` 0.
  2. After every push to `develop`, the `wiki-publish` job writes the generator's output to the wiki and pushes it. Then `python3 .repo-standards-review/wiki_generate.py --check` on a fresh clone of the wiki exits 0.
- Verification: Test (T-002).

### DRS-REQ-003: Gitflow base branches

- Status: Accepted
- Statement: The repository shall refuse to merge a pull request into `main` unless its head branch is a `release/*` or `hotfix/*` branch.
- Rationale: Gitflow (repo-standards-review `ADR-0001`) makes `develop` the integration branch. `main` holds only released states.
- Acceptance Criteria:
  1. The `enforce non-release PRs target develop` check fails for a pull request into `main` whose head branch is neither `release/*` nor `hotfix/*`, and passes for one that is.
  2. The `main` ruleset requires that check.
- Verification: Test (T-003).

### DRS-REQ-004: Wiki standard conformance

- Status: Accepted
- Statement: The repository's published wiki shall conform to `rsr/ecosystem-wiki-standard@8`.
- Rationale: Ecosystem SYS-REQ-003 requires every member's wiki to conform to the standard, so that the members' wikis stay comparable and checkable.
- Acceptance Criteria:
  1. The reference checker `projectbuddy-wiki` (VITechnologies/projectbuddy `tools/wiki` at `946469e`) accepts the published wiki's head in `seed`.
  2. `projectbuddy-wiki project --commit <wiki head>` reports 0 findings and exits 0.
- Verification: Test (T-004).

### DRS-REQ-005: Station TDMS file

- Status: Accepted
- Statement: The converter shall write each run's inputs to one TDMS file, `run.tdms`, in the layout `diadem-reviewer-station/run@1` of ADR-0002.
- Rationale: DIAdem, LabVIEW and Measurement Data Viewer read TDMS directly; DataFinder indexes one file per run (ADR-0002, ADR-0009, ADR-0012).
- Acceptance Criteria:
  1. For a synthetic run with every input, a TDMS reader finds the groups `Frames`, `Resources`, `Gpu`, `DettEvents`, `VisaCalls`, `Markers` and `Uniform`, and the root property `drs_schema` = `diadem-reviewer-station/run@1`.
  2. Every group except `Uniform` has a float64 channel `Time_s` and a timestamp channel `Time`, both as long as its value channels, and its `Time_s` never decreases.
  3. Every `Uniform` channel has `wf_start_offset`, `wf_start_time`, `wf_increment` and `wf_samples`; none is named `Time_s` or `Time`.
  4. The root holds the properties of ADR-0002 and ADR-0009, and a run without a trace names it in `absent_inputs`.
  5. On the laptop, Measurement Data Viewer 0.6.0 opens a real run's `run.tdms` and draws `Resources`, `Gpu` and `DettEvents` on one axis by their `Time` channels.
- Verification: Test (T-005).

### DRS-REQ-006: DETT decoding

- Status: Accepted
- Statement: The converter's DETT reader shall decode LBA's public trace `dett-1.6.7.det` to the values that `dett-1.6.7.expected.json` records for it.
- Rationale: LBA's public trace and its expected decode prove the vendored reader without real data (ADR-0003, ADR-0013, ADR-0015).
- Acceptance Criteria:
  1. Both files are fetched from `labview-benchmark-actor` at `ext-v2.0.1`, and the trace's SHA-256 is checked first against `sha256` in the expected file.
  2. The decoded `isOverflowed`, `startIndex`, `messageCount`, `countsByEventType`, `firstEpochUs`, `lastEpochUs`, `timeOrdered`, `runs` and `eventsSha256` equal the expected values.
  3. It runs on a machine with no NI software.
- Verification: Test (T-006).

### DRS-REQ-007: Shared time axis

- Status: Accepted
- Statement: The converter shall express every instant of a run as `Time_s`, seconds after `capture.json` `startMs`, on the host clock that stamps the DETT trace, with no fitted offset between inputs.
- Rationale: The operator declared the DETT timings canonical, and LBA's frames, samplers and DETT read one host clock (ADR-0004).
- Acceptance Criteria:
  1. For a synthetic run with known instants in every input, every `Time_s` is within 1e-7 s of its expected value.
  2. DETT times use the reader's exact microseconds: an event 1 µs after `T0` has `Time_s` = 1e-6 within 1e-9 s.
  3. Each group's `Time` equals `T0` plus its `Time_s` within 1 µs, and the root holds `t0_utc`, `t0_unix_ms` and `reference_clock` = `DETT`.
  4. An offset added to all stamps of one input stays on the axis.
- Verification: Test (T-007).

### DRS-REQ-008: UTC offset of text exports

- Status: Accepted
- Statement: The converter shall convert a local time of day from a text export only with the UTC offset derived from the DETT `.det` and `.txt` pair, recorded at capture start in `capture.json` as `meta.utcOffsetMinutes` with `meta.stopUtcOffsetMinutes` also recorded at stop, or given with `--utc-offset`; an explicit offset shall agree with capture metadata when present.
- Rationale: A text export has no date or UTC offset; the pair, capture metadata or explicit input provides that evidence, unlike the converting machine's current time zone (ADR-0005, ADR-0024).
- Acceptance Criteria:
  1. A pair recorded at +02:00, converted in another time zone, gives `utc_offset_minutes` 120 and `utc_offset_source` `dett-pair`.
  2. A pair whose offset changes between rows is refused, naming the first row where it changes.
  3. A run needing an offset, with no pair, capture metadata or `--utc-offset`, is refused; with only `--utc-offset`, `utc_offset_source` is `operator`.
  4. An explicit offset that does not agree with the pair's offset modulo 24 hours or with capture metadata is refused; one that agrees is stored with its source.
  5. A text export whose times span more than 12 hours, and a DETT export in relative time, are refused.
  6. The pair's offset is wrapped into (-12:00, +14:00]: a pair recorded at -05:00 gives `utc_offset_minutes` -300. A pair offset in (+12:00, +14:00] is a whole day from one in (-12:00, -10:00], so without `--utc-offset` it is refused, naming both offsets and `--utc-offset`.
  7. An I/O Trace time of day takes the date nearest `T0` in local time: with `T0` just after local midnight, calls just before midnight take the day before.
  8. A pair whose first row is within 1 µs of 00:00:00, as a relative export's is, is refused without `--utc-offset`; with an agreeing `--utc-offset` it is converted.
  9. The 12-hour span includes each I/O Trace call's end (the XML's output time; the CSV's start time plus its duration): one call from 06:00 to 19:00 around `T0` at 12:00 is refused in both formats.
  10. The span of I/O Trace calls is measured on their times of day in the order recorded, each start against the latest start before it: one more than 12 hours after it on its day is a step back across midnight and one more than 12 hours before it crosses midnight forward, one at most 1 s before it (the out-of-order tolerance) is out of order, and one more than 1 s and at most 12 hours before it is refused with `time-span` as of ambiguous order, before the first call is dated nearest `T0` and the others follow it (ADR-0005, amendment 1, item 6): with `T0` at 00:00, calls at 09:00 and 22:00 are refused; with `T0` at 12:00, calls at 23:00 and 01:00 are converted as 2 hours apart; with `T0` at 13:00, calls at 13:00 and 01:30 are refused; with `T0` at 00:00, calls at 00:00:00.5 and 23:59:59.8 are converted as out of order and calls at 00:30 and 23:00 are refused; a step back of exactly 1 s is converted, and steps back of 1.001 s and of exactly 12 hours are refused.
- Verification: Test (T-008).

### DRS-REQ-009: Trace files and the DETT pair

- Status: Accepted
- Statement: The converter shall refuse a run whose `NITraces` folder holds duplicate `.det`, `.txt`, `.nitrace` or `.csv` files, a DETT `.txt` paired with a `.det` that does not match it event for event, or a `.det` over the reader limits of ADR-0003.
- Rationale: The `.det` holds the reference clock and the text export the VI names, joined row by row; one convention and sized limits let the converter find and read each trace (ADR-0003, ADR-0014).
- Acceptance Criteria:
  1. A folder with duplicate `.det`, `.txt`, `.nitrace` or `.csv` files is refused, naming the files. A text-only `.txt` and a split XML set are governed by DRS-REQ-029.
  2. A pair is refused, naming the first bad row, when the counts differ, a row's number is not its position, or a row's time, after the UTC offset, is more than 1 µs from its event's.
  3. A matching pair fills `VI`, `Event` and `Details` of `DettEvents` row for row.
  4. A `.det` alone is converted with empty text channels; `absent_inputs` names the `.txt`.
  5. The reader gets `maxInputBytes` 256 MiB and `maxRecords` 8,000,000; with `--dett-max-records 500` the public trace is refused, naming the file, `limit-records`, the limit and both remedies.
- Verification: Test (T-009).

### DRS-REQ-010: Markers on the time axis

- Status: Accepted
- Statement: The converter shall put every LBA marker, DETT user-defined event and station marker of a run into the `Markers` group at its instant on the shared time axis.
- Rationale: A tag set in LBA, in the traced VI or in DIAdem becomes one kind of event for the cursor and every search (ADR-0008).
- Acceptance Criteria:
  1. A synthetic `capture.json` with a user marker, an agent cue and a GPU-edge cue gives one row each, in time order, at `Time_s` within 1e-9 s of `instantMs` / 1000 (ADR-0019, decision 3, computes it from the instant's integer nanoseconds), with ADR-0008's fields (empty or NaN when missing).
  2. Each DETT User Defined event gives a row of kind `dett-user-event` at its DETT time, with its details text as the label.
  3. Each entry of `markers.station.json` in the station's run folder gives a row of kind `station-marker` at its `instantMs`, and a second conversion gives the same rows.
- Verification: Test (T-010).

### DRS-REQ-011: Uniform hardware curves

- Status: Accepted
- Statement: The converter shall write a copy of each CPU, RAM, disk and GPU curve on a uniform 0.1 s grid to the `Uniform` group.
- Rationale: S&V analyses and DIAdem's FFT need uniform samples; LBA's samplers are irregular, at 10 Hz or less (ADR-0010).
- Acceptance Criteria:
  1. Each grid value is the linear interpolation of its two neighbouring samples, within 1e-9 of the curve's range.
  2. A grid point inside a gap of more than 0.5 s between two samples is NaN.
  3. The grid starts at a multiple of 0.1 s on `Time_s`, and `wf_increment` is 0.1.
  4. `wf_start_time` is the first grid point's instant in UTC, `wf_start_offset` is 0, `drs_t0_offset_s` is the first grid point's `Time_s` (its seconds after `T0`), and `wf_samples` is the channel's length; a reader that places point k at `wf_start_time + wf_start_offset + k * wf_increment` puts the first point at its own instant.
  5. The raw samples in `Resources` and `Gpu` are unchanged.
- Verification: Test (T-011).

### DRS-REQ-012: Event rates in 1 ms bins

- Status: Accepted
- Statement: The converter shall count DETT events and NI I/O Trace calls in 1 ms bins as waveform channels of the `Uniform` group.
- Rationale: 1 ms bins make the trace stamps uniform signals with a band up to about 390 Hz (ADR-0010, ADR-0011).
- Acceptance Criteria:
  1. There is one channel for all DETT events, one per DETT event type and one for NI I/O Trace calls, each with `wf_increment` 0.001 and DRS-REQ-011's other waveform properties.
  2. The bins start with the 0.1 s grid, and each 100 bins sum to the events of the matching 0.1 s interval.
  3. Each channel sums to the number of events or calls it counts; an event at a bin's start counts in that bin.
- Verification: Test (T-012).

### DRS-REQ-013: Spans, overflow and timing limits

- Status: Accepted
- Statement: The converter shall record, for each input of a run, its first and last instant on the shared time axis, its known timing limits and, for the DETT trace, whether it overflowed.
- Rationale: A partial or overflowed trace is still converted; its limits show as properties (ADR-0004, ADR-0014).
- Acceptance Criteria:
  1. Each group except `Uniform` holds `span_first_s` and `span_last_s`, equal to its first and last `Time_s`.
  2. `DettEvents` holds `isOverflowed`, `startIndex` and `messageCount` from the `.det`; a synthetic overflowed trace gives `isOverflowed` true.
  3. `VisaCalls` holds `call_count` and `clock_assumed` = `host-local`, and `Gpu` holds `utilization_lag_s`.
  4. A trace whose first instant is after the first frame has `late_start` true; otherwise false.
- Verification: Test (T-013).

### DRS-REQ-014: Run folders stay unchanged

- Status: Accepted
- Statement: The converter shall write no file inside an LBA run folder.
- Rationale: The run folder is LBA's record of the capture, and LBA writes its markers there (ADR-0002, ADR-0008).
- Acceptance Criteria:
  1. With a synthetic run folder made read-only, a conversion succeeds and writes only under `<stationRoot>\run-<uuid>\`.
  2. Every run-folder file's name, size and SHA-256 are unchanged by a conversion that merges a `markers.station.json`.
  3. A `<stationRoot>` inside a `captures\run-*` folder is refused before any input is read, and so is one whose destination `<stationRoot>\<run folder name>` reaches such a folder through a link or junction on any prefix visited while resolving it, also when that folder holds no capture marker and the link leads back out; the station reports folder follows the same rule (#109).
  4. A `<stationRoot>` equal to or inside an LBA run folder, by the path as given, its real path (through a link or junction) or the real path of any folder above it (a junction into such a folder and back out), is refused with `root-in-run` before any input is read, the message naming the folder and why. Every prefix visited while resolving a link target is also checked; a path that traverses `NITraces` and then resolves outside it is refused. An LBA run folder is the input run folder, a folder holding a capture marker (`capture.json`, `ring.json`, `frames.jsonl`, `resources.jsonl`, `gpu.jsonl` or `gpu.json`), or a folder named `run-<uuid>` holding `NITraces`. Any `NITraces` folder, a run's traces or the trace inbox `%USERPROFILE%\NITraces`, is refused too, and so is the canonical target of a `NITraces` entry that is a link or junction: in every folder above the station root on its given or any real path (checked against each of those paths, the same rule for `--result`, which is also refused as in the run folder when any prefix visited while resolving it is in the input run folder, such as a link into the run folder and a link in it back out, #109), and on Windows the capture account's inbox `%USERPROFILE%\NITraces` wherever it leads (LBA ADR-0102). The station reports folder (DRS-REQ-023) follows the same rule, also when its path names a folder by its 8.3 short name, and so do the report PDF and its partial file, checked with that folder in one helper call before each page is exported, before the PDF is published and before the partial file is removed: a `NITraces` link that leads to either, dangling or not, is refused with nothing written there (#109). A file's own name is no folder: a `--result` or report file named `NITraces`, new or an existing regular file, is judged by the folders above it and the targets of `NITraces` links only (#109). Every folder and file DRS derives under the station root is checked by the same rule before it is made and again before each write: the requirements output folder `requirements-<builtAt>-<hash>`, its `requirements.tdms` and staging file, and in `<stationRoot>\<run folder name>\` `run.tdms`, its staging file, `markers.station.json`, its lock and its staging file. A `NITraces` link that leads to any of them, existing or dangling, is refused `root-in-run` with nothing written there; so is a `--result` that such a link leads to, refused `lba-run` (#109). A folder holding only `NITraces` under another name, such as the profile that holds the inbox, is not a run, so a `<stationRoot>` under it   (for example `%USERPROFILE%\Documents\drs-station`) is accepted (#108; LBA ADR-0102). `NITraces` is matched in any letter case, also on a case-sensitive filesystem, where every such entry of a folder is checked; a folder DRS cannot inspect is refused, never checked for one spelling only: one it cannot list for those entries or look in for a capture marker, or a link or prefix on the path it cannot resolve (an error other than `ENOENT` or `ENOTDIR`, such as `EACCES`, `EPERM`, `EIO`, `ESTALE`, or `ELOOP` for a link cycle), whichever path of the check it is on and whichever call fails first. Such an error is no evidence of a marker: the refusal says that DRS could not verify the path, not that LBA owns it, unless DRS observes that a folder on the path is LBA's (a capture marker, `NITraces` folder or inbox link target): the report-target helper exits 4 rather than 3, for a path below a folder DRS cannot inspect or resolve too, and the review says that DRS could not list, look inside or resolve a folder on that path and asks for a station root whose folders DRS can list and open (#109). One check makes each `lstat`, `realpath`, `readlink` and `readdir` on each exact path spelling at most once, its result or error shared by the link walk, the capture-marker and `NITraces` lookups and the typing of a file leaf, however many of its paths share it, while the real path of every ancestor and every intermediate link target is still checked; the report-target helper checks the reports folder, the PDF and its partial file as one check, and `tools/station-marker.mjs` its `--result`, that file's folder, the file beside it, the run folder and the station root. The bound is per exact spelling, not per physical folder: one folder reached by two spellings, such as its own path and one through a link, junction or 8.3 short name, is observed once for each, and no lexical check is dropped to save it. Each check, a recheck before a write too, makes its calls afresh, reusing nothing from an earlier one, and a rename retried after a transient refusal (`EPERM`, `EACCES`, `EBUSY`) is checked again before each attempt, for `run.tdms` and the station marker sidecar alike. `tools/station-marker.mjs` checks `--result`, the file it stages beside it and its writability probe as files, before the step, after it and again once the result is staged, immediately before the rename, which it makes only while the staged file is still the one it wrote (its file identity); a refusal then removes the staged file and publishes nothing, and another file under the staged file's name, as in a folder replaced meanwhile, is neither published nor removed. One exception, for the station marker lock before this writer holds it: when the only errors of a check are `EPERM` or `EBADF` on the lock path itself, under any of its spellings, or on a path directly beneath it, such as `<lock>\resources.jsonl` (an `lstat`, `realpath`, `readlink` or `readdir`), as while another writer makes or removes its lock, and `DELETE-PENDING` from a `realpath` there (below), the writer opens nothing, waits with the lock backoff and checks everything again, taking the lock only after a clean check; at the deadline it is refused `busy`, naming the lock it could not inspect, with nothing opened, read, removed or replaced (#109, #116). Any other error in the same check, on the lock, beneath it or on any other path, an ancestor included, and an `EACCES` on the lock, is refused `root-in-run` at once, and `EPERM` or `DELETE-PENDING` on the lock once held is an error. Creating the lock with `EPERM` until the deadline, when no lock can be read, is refused `busy`, naming both causes it may have: another writer releasing its lock, or a folder that denies writes (#116). The review's station marker step (`tools/station-marker.mjs`) says that another station step holds the lock only for a `busy` that found it held; for these two `busy` refusals, which read no holder, it gives the converter's message (#116). A real path Windows gives in `<volume>\$Extend\$Deleted` names a file being deleted: it is delete-pending and unverified (`DELETE-PENDING`), and DRS does not treat it as absence, nor inspect or return anything under `$Extend`. Only the station marker lock before it is held waits and rechecks on it, and gives `busy` at the deadline; on any other path it is refused as the errors above are (`root-in-run`, `lba-run` for `--result`, exit 4 from the report-target helper). A path a check of `tools/station-marker.mjs` on `--result` depends on that it cannot inspect (an error other than `ENOENT`, such as `EIO`, `ESTALE`, `EPERM` or `DELETE-PENDING`) is refused with the reason of that check, never an exit 1 that the review takes for a Node.js failure: a prefix of the result's folder, or the LBA zone of the folder, the result or the file beside it, `lba-run` (66, not verified outside any LBA run folder); the run folder `run-folder` (65); the station root `station-root` (67); the result itself `not-file` (69). The checks keep their order, so a refusal an earlier check gives for certain wins over a later uncertainty, and an error that is no file-system error, a programming error, is still thrown (#109). These are checks of path names, not locks: a folder or link replaced between the last check and the write it guards is not seen, so the guarantees hold for paths that do not change meanwhile (ADR-0008, DRS#22) (#109).
  5. A `NITraces` link target is resolved through every link in the chain, component by component; `..` after a link is evaluated from that link's resolved target, and cycles fail closed. For a two-hop dangling chain or a path containing `..` after a link, conversion refuses before creating either the target or the station root (T-014.5).
- Verification: Test (T-014).

### DRS-REQ-015: Frame at the cursor

- Status: Accepted
- Statement: The review layout shall show the latest written frame at or before the cursor, on the one cursor that every curve, trace and marker area follows.
- Rationale: The specialist reads frames, curves and trace events at one instant (ADR-0006, ADR-0007).
- Acceptance Criteria:
  1. On the laptop, the layout script builds the layout from an authorized, converted real run; every axis system's X is `Time_s`, and one cursor step moves every area's cursor.
  2. At a cursor before the first frame, on a frame, between frames, on an unwritten frame and after the last, the picture and its text box show what ADR-0007 specifies.
  3. The delay from a cursor step to the new picture is recorded as the median and maximum of 100 steps.
  4. Record each position's verdict using only actual recorded data. A position absent from the authorized capture is not exercised, not passed; it remains outstanding for full acceptance. Only the verdicts and timings are recorded.
- Verification: Test (T-015).

### DRS-REQ-016: No capture data in the repository

- Status: Accepted
- Statement: The repository shall hold no file taken or derived from an operator's capture or trace unless `test/fixtures/APPROVED.md` lists it with the link of its approval item on the ecosystem's fixture discussion (ADR-0015).
- Rationale: The repository is public; a capture holds screen pictures, VI and resource names, paths and hardware names (ADR-0013, ADR-0015).
- Acceptance Criteria:
  1. A CI check fails on a tracked file of a kind that ADR-0015 lists, and on a path or text holding `run-` and a UUID, unless `APPROVED.md` lists it with an approval link.
  2. A test commit of each kind fails the check, and passes once listed with a link.
  3. The check runs on every pull request and on every push to `develop`.
- Verification: Test (T-016).

### DRS-REQ-018: Entry from LBA

- Status: Proposed
- Statement: The station shall open an LBA run folder in the review layout from one command whose only inputs are the run folder and the station root.
- Rationale: LBA 3.0.0 starts the station for a DIAdem license holder, and reads back only an exit code and one line of cause (ADR-0016, ADR-0017).
- Acceptance Criteria:
  1. `tools/open-review.ps1 -RunFolder <run> -StationRoot <root>` converts the run under `<root>` (DRS-REQ-014) and opens it in DIAdem VIEW through the live route (DRS-REQ-015).
  2. It exits 0 only after DIAdem reports the layout built. Otherwise it exits with a documented non-zero code and prints one line that names the cause and a fix hint. The causes are: no supported 64-bit DIAdem, DIAdem automation not registered, a Data Portal that is not empty, a refused station root, and a failed conversion.
  3. With DIAdem stubbed, each cause of criterion 2 gives its code and its line, and the run folder stays unchanged.

  The exit codes of criterion 2 are those of `tools/open-review.ps1`, which shares them with DRS-REQ-022 through
  `tools/drs-entry.ps1`. On exit 0, stdout is exactly `DRS Review opened`; on any other code, stdout is empty and
  stderr is one line, `<cause>. <fix hint>`.

  | Code | Cause |
  | --- | --- |
  | 0 | Opened: DIAdem reported the layout built. |
  | 1 | The station cannot run: Node.js 24 or later is not on `PATH`, a station file is missing (such as `diadem/launch.vbs`, `diadem/review.vbs` or `tools/diadem-registration.ps1`; refused before anything is written or DIAdem is contacted), `diadem-support.json` is invalid, or an unexpected error. |
  | 2 | Bad arguments, including a run folder that is not on a local drive (a UNC or device path). Nothing is written and DIAdem is not contacted. |
  | 3 | A refused station root: equal to or inside an LBA run folder or a `NITraces` folder (DRS-REQ-014), or not a folder. Nothing is written. |
  | 4 | A failed conversion (for DRS-REQ-022, a refused snapshot; for E4's `-CompareRunFolder`, a run without the anchor or with two markers matching it, ADR-0019 decision 7). DIAdem is not contacted. |
  | 5 | No supported 64-bit DIAdem: none is registered, or `diadem-support.json` does not list the registered release for 64-bit (DRS-REQ-019). Nothing is written and DIAdem is not contacted. |
  | 6 | DIAdem automation not registered: the registration metadata cannot be read or is invalid, `DIAdem.ToCommand` has no class, or the PowerShell host is 32-bit. |
  | 7 | The DIAdem session cannot take the review: a DRS Review sheet already open, a Data Portal that is not empty, DIAdem busy, more than one DIAdem or one in another Windows session, or another DRS launch in progress or one that stopped unexpectedly. The station's copy of the run held open by its loaded review (Windows will not replace it) is refused the same way, before DIAdem is contacted, and that copy is left as it was. Existing data is not cleared. |
  | 8 | DIAdem did not confirm the layout: it refused or failed the review command, or did not report the layout built. |

  When no DIAdem is open, the entry starts one through `DIAdem.ToCommand`. DIAdem starts it hidden and can load its
  example data into the Data Portal at startup, so the entry shows that window (`wndshow('shell','normal')`) and
  `diadem/launch.vbs` empties its Data Portal before the review opens. Only that DIAdem, started by this launch while
  it holds the launch mutex and still the only DIAdem once started, is emptied; if another DIAdem appeared meanwhile,
  nothing is emptied and a Data Portal that is not empty gives code 7. An open DIAdem is used only while its Data
  Portal is already empty.
  DIAdem reports an error raised in a registered user command after its own words, so a session refusal of
  `diadem/review.vbs` is recognised by its marker anywhere in the error and still gives code 7.
- Verification: Test (T-018).

### DRS-REQ-019: Supported DIAdem releases

- Status: Proposed
- Statement: The station shall name the 64-bit DIAdem releases it supports in `diadem-support.json`.
- Rationale: LBA offers the station only where a supported DIAdem is installed, and must not guess which releases work (ADR-0017).
- Acceptance Criteria:
  1. `diadem-support.json` lists each supported DIAdem release by product version and bitness `64`. It is valid against its schema, and every station release carries it.
  2. Each listed release is one that section 1 of `docs/architecture/diadem-python-integration.md` names, and the file names only product names and version numbers, nothing taken from NI's software.
  3. The live route refuses a DIAdem release that the file does not list, with a fix hint.
- Verification: Test (T-019).

### DRS-REQ-020: Ecosystem requirements snapshot to TDMS

- Status: Proposed
- Statement: The converter shall convert an `ecosystem-requirements@1` snapshot to `requirements.tdms` under `<stationRoot>`.
- Rationale: A reviewer sees each ecosystem repository's requirements status and API confidence level in DIAdem. The levels are computed by one builder in the ecosystem's CI and only shown here (ADR-0018).
- Acceptance Criteria:
  1. A file whose `schema` is not `ecosystem-requirements@1`, or that fails the schema, is refused with one line, before anything is written.
  2. A synthetic snapshot converts to one group per repository, with the root properties, group properties and channels of ADR-0018, decision 2. Each value read back equals the snapshot's. An API element without a name converts to an empty string.
  3. Every API level below L4, and every repository level below L4, carries the label `heuristic`. An `UNKNOWN` level carries its reason.
  4. The conversion writes only under `<stationRoot>` and reads nothing but the snapshot file.
- Verification: Test (T-020).

### DRS-REQ-021: Ecosystem Review layout

- Status: Proposed
- Statement: The Ecosystem Review layout shall show, for each repository of a snapshot, its number of requirements at each normalized status, its API confidence level with its label, and beside that level the conclusion of ALW's `alw-judge` check run.
- Rationale: The operator and the partners review the ecosystem's requirements and API confidence in one DIAdem sheet (ADR-0018).
- Acceptance Criteria:
  1. On the laptop, the layout script builds the "DRS Ecosystem Review" sheet from a converted actual ecosystem snapshot, with one table row per repository showing the counts, the level, the label, the distribution, for `UNKNOWN` the reason, and beside the level the `alw-judge` conclusion: the snapshot's value for a repository with a run, and `none` for a repository without one.
  2. Selecting a repository lists its requirements and its API elements.
  3. The sheet shows the snapshot's scope and build time. No confidence below L4 is shown without `heuristic`.
- Verification: Test (T-021).

### DRS-REQ-022: Snapshot entry from LBA

- Status: Proposed
- Statement: The station shall open an `ecosystem-requirements@1` snapshot in the Ecosystem Review layout from one command whose only inputs are the snapshot file and the station root.
- Rationale: LBA 3.0.0's "Review Ecosystem Requirements in DIAdem" starts the station and reads back only an exit code and one line of cause, as it does for a run (ADR-0016, ADR-0017, ADR-0018).
- Acceptance Criteria:
  1. `tools/open-requirements.ps1 -Snapshot <file> -StationRoot <root>` converts the snapshot under `<root>` (DRS-REQ-020) and opens it in the "DRS Ecosystem Review" sheet (DRS-REQ-021).
  2. It exits 0 only after DIAdem reports the sheet built. Otherwise it exits with a documented non-zero code and prints one line that names the cause and a fix hint. The causes are those of DRS-REQ-018, criterion 2, with a refused snapshot in place of a failed conversion of a run.
  3. With DIAdem stubbed, each cause of criterion 2 gives its code and its line, and the snapshot file stays unchanged.
- Verification: Test (T-022).

### DRS-REQ-023: Frame correlator

- Status: Proposed
- Statement: The review layout shall act as the frame correlator of a LabVIEW-launch capture. On one cursor it shall offer every capability of LBA's frame correlator, and the extensions of ADR-0019.
- Rationale: The operator's acceptance test for the DIAdem adoption (grant G25) is a DIAdem-based LabVIEW frame correlator with extended capabilities (#35). The station already shows the frame at the cursor (DRS-REQ-015); this requirement makes it a full correlator (ADR-0019).
- Acceptance Criteria:
  1. On the laptop, each parity capability P1 to P7 of ADR-0019 is checked against authorized real capture data and deliberate station-side marker actions. Use actual recorded gaps, unwritten frames, DETT event types and NI I/O Trace calls; do not inject missing cases or rewrite the capture. An unavailable case is not exercised, not passed, and remains outstanding for full acceptance.
  2. On the same run, each extension E1 to E5 and E7 of ADR-0019 gives its known answer.
  3. On the real run, each native E7 command gives the answer derived from the recorded data, and no unrevealed name appears in its output or its local log (#35). Synthetic commands against the host-free stub remain separate regression evidence.
  4. The `Frames` group holds the correlation channels of ADR-0019, decision 3. For the synthetic run, each value equals its known answer, and a run without a trace gives the values ADR-0019 names for that case.
  5. The median and maximum delay from a cursor step to the new picture, with E1's text shown, are recorded over 100 steps (E6).
  6. In the operator's acceptance run, on one real LabVIEW-launch capture opened from LBA 3.0.0 (DRS-REQ-018), each of P1 to E7 has a verdict. For E7, Copilot CLI on the laptop answers the fixed task list in #35 using only E7; the redaction check runs on its transcript. Only the verdicts, the timings and the notes are recorded, with no run data (DRS-REQ-016).
  7. Before a report creates its output folder, it validates the report path against the station and trace-inbox boundaries. A dangling multi-link `NITraces` chain to an absent `reports` folder is refused without creating that folder.
- Verification: Test (T-023), and Demonstration (the operator's acceptance run).
  The Node-only E7 contract/stub and A7 regression are described in
  [the agent API](../agent-api.md); they do not replace the DIAdem driver or real laptop acceptance.
  The review layout's context menu commands, text box and frame timing sheet for P2, P4, P5 and E1 to E3 have
  host-free regressions against DIAdem stand-ins (T-023); like the stub, they are not native acceptance.
  For E3, a written frame is a gap only when its interval is more than twice the run's median written interval;
  exactly twice is not a gap.

### DRS-REQ-024: Trace check before DIAdem

- Status: Proposed
- Statement: The station shall check an LBA run's DETT and NI I/O Trace files and their timing against the capture with the converter's own trace rules, from one command whose only inputs are the run folder and, optionally, the expected UTC offset, and shall report a verdict without writing anything.
- Rationale: DETT and NI I/O Trace are recorded by hand, and LBA guides the developer to save them into the run folder (LBA-REQ-129). A trace that conversion would refuse, or that belongs to another run, must be found when the traces are saved, not when DIAdem is opened. The check calls the trace inspection that `convertRun` calls, so it cannot drift from it (ADR-0014, amendment 1).
- Acceptance Criteria:
  1. Each trace refusal of `convertRun` on a synthetic run gives a `fail` finding whose `reason` is the refusal's code, including traces that span too long a time for the `Uniform` group (DRS-REQ-011). A run whose `Uniform` group is refused for its own resource samples gives no trace finding.
  2. Each synthetic run that `convertRun` accepts, with its traces within the capture, gives `pass` or `warn`: `warn` for a `.det` without its `.txt`, a `.nitrace` without an export and a run with no trace files, except a confirmed Linux capture (DRS-REQ-028). The result is a `drs-trace-check@1` object with the fields of the first table below, aggregates only: no path, file name, file content or event text.
  3. A DETT pair whose UTC offset differs from the expected offset modulo 24 hours gives `fail`, with `reason` `utc-offset-mismatch`. A capture offset must equal the expected offset exactly. The expected offset validates evidence; it cannot supply missing dating metadata or clear a converter refusal.
  4. A trace with no events or calls, or whose span does not overlap the capture's, gives `fail`. A trace that extends more than 2 s (ADR-0014, amendment 1) before the capture start or after its stop gives `warn`; one within 2 s gives no finding. An NI I/O Trace export of exactly 1000 calls, NI I/O Trace's default Call history depth (NI I/O Trace help, Capture Options), whose first call is more than 2 s after the capture start gives `warn` with the id `iotrace-history-depth`, because the calls before it were probably dropped; another count, or a first call within 2 s, gives no such finding.
  5. `tools/check-traces.ps1 -RunFolder <run> [-ExpectUtcOffset <+hh:mm>]` follows the argument rules of `tools/open-review.ps1`, takes no station root and neither detects nor contacts DIAdem. With a DIAdem stub whose detection would fail the case, the run folder's tree digest is unchanged and nothing is written anywhere, whatever the outcome.

  | Field | Value |
  | --- | --- |
  | `schema` | `drs-trace-check@1`. |
  | `verdict` | `fail` if a finding fails, else `warn` if one warns, else `pass`. |
  | `inputs` | `{ dettDet, dettTxt, ioTraceCapture, ioTraceExport }`: whether `NITraces` holds a `.det`, a `.txt`, a `.nitrace`, and an `.xml` or `.csv` export. |
  | `utcOffset` | `{ minutes, source }`: the capture offset (`capture`), else the DETT pair's offset (`dett-pair`), in minutes east of UTC; without either, the expected offset (`expected`); without that, `null` (`none`). An expected-only value is not a dating source. |
  | `capture` | `{ spanS }`: the capture's duration in seconds from `capture.json`, or `null`. |
  | `dett`, `ioTrace` | `{ events, firstS, lastS }` and `{ calls, firstS, lastS }`: the count, and the first and last instant in seconds from the capture start; `null` where not known. |
  | `findings` | `[{ id, level, reason, message, fix }]`: `level` `fail` or `warn`; `reason` the converter's refusal code, or `null`; `message` and `fix` one sentence each, the fix actionable. |

  On exit 0, whatever the verdict, stdout is one line, `{"code":0,"check":{...}}`, in ASCII, with other characters
  as JSON `\u` escapes; on any other code, stdout is empty and stderr is one line, `<cause>. <fix hint>`. The codes,
  in the second table, are those of DRS-REQ-018's table that apply:

  | Code | Cause |
  | --- | --- |
  | 0 | Checked: the verdict is in the result. |
  | 1 | The station cannot run: Node.js 24 or later is not on `PATH`, a station file is missing, or an unexpected error. |
  | 2 | Bad arguments: no `-RunFolder`, a run folder that is not an absolute path on a local drive or not a folder, or an `-ExpectUtcOffset` that is not `+hh:mm` or `-hh:mm` from -12:00 to +14:00. |
  | 4 | Not a finished LBA run: a folder not named `run-<uuid>`, or a `capture.json` that is missing or refused. |

  LBA blocks the review on `fail`, asks the developer to confirm on `warn`, and opens the review without asking on
  `pass`, or when the verdict is `warn` and `no-traces` is the only finding. The check gives `no-traces` only when
  `NITraces` is absent or was listed without a trace file, the capture is not confirmed Linux, and never beside a `fail` finding.
  PowerShell's `-File` splits a negative offset such as `-05:00` into two arguments, so the entry joins them again;
  `-ExpectUtcOffset:-05:00` arrives whole.
- Verification: Test (T-024).

### DRS-REQ-025: Native evidence release gate

- Status: Proposed
- Statement: A station release shall be built only from a commit on which the DIAdem laptop has posted passing verdicts of approval checks A5 and A6 as the commit statuses `drs/A5` and `drs/A6`.
- Rationale: A5 (the VIEW and REPORT state) and A6 (screenshots of VIEW and the E5 report page) need DIAdem and authorized real data, so they run only on the laptop, and their baselines and outputs stay there (#35, ADR-0020). CI can still require that they passed on the exact commit released, from their verdicts and aggregate numbers alone (ADR-0022, #49).
- Acceptance Criteria:
  1. `tools/native-evidence.mjs` posts `drs/A5` and `drs/A6` only from a clean checkout whose HEAD is the commit claimed, with evidence directories outside every git working tree and received files written after that commit was checked out, and never from CI. A5 passes when each received state JSON equals its approved JSON by value. A6 passes when each received image has its approved image's size and at most the differing pixels that the operator's `a6-approval.json` allows for it. The tool never approves a baseline or writes that record.
  2. A posted status holds only the verdict and aggregate numbers (no path, name, file name, run id or log), and its link is empty or the test plan's native evidence section. The tool refuses to post any other. `--dry-run` prints the statuses instead of posting them.
  3. The `native-evidence` check fails unless both statuses are `success` on the commit under test: the head of a pull request into `main`, a push to `main`, or a `v*` tag. A status that is missing, `failure`, `error` or `pending`, posted by a bot, without a verdict, or posted only on another commit fails it, with one line per status that names the cause and the fix. A status API that cannot be read fails it too.
  4. `tools/package_release.py` refuses to build the archive for a commit that fails criterion 3's gate, before writing anything. Only its tests replace the gate, through a documented keyword argument; the command line has no override.
  5. The gate's end-to-end self-test uses the contexts `drs/self-test/A5` and `drs/self-test/A6`, which never satisfy criterion 3.
  6. The `main` ruleset requires the `native-evidence` check.
- Verification: Test (T-025).

### DRS-REQ-027: Read-only finding drafts for LBA

- Status: Proposed
- Statement: For a completed LBA run, the station shall produce schema-validated finding drafts from the run's converted `run.tdms` and, when present, `markers.station.json` without reconverting, writing, making network requests or invoking DIAdem.
- Rationale: LBA #205 owns the preview, user selection and issue creation. DRS supplies deterministic, locatable evidence from artifacts already converted by the station; it must not create external issues or trust paths embedded in TDMS.
- Acceptance Criteria:
  1. `tools/draft-findings.ps1` requires `-RunFolder` and `-StationRoot`, and accepts optional `-ExpectUtcOffset`. It applies the existing station-root safety guard and run UUID-basename validation. It reads only `<StationRoot>\<run-id>\run.tdms` and sibling `markers.station.json` when present, where `<run-id>` is the run folder's name as its parent lists it (another case of a Windows path names the same run; names that differ only in case stay distinct on a case-sensitive file system); it never uses the TDMS `lba_run_dir` property, so the explicit roots decide even when that property names another folder. A missing sidecar is accepted only when the converted TDMS contains no station-marker rows. It refuses stale or inconsistent artifacts and never reconverts: a TDMS root `drs_schema`, `lba_run` or `t0_unix_ms` that disagrees with the run; a `source_digest` root property that is missing or differs from the run's current source digest (ADR-0023 decision 1: SHA-256 over the name-ordered byte counts and SHA-256 of `capture.json`, `ring.json`, `frames.jsonl`, `resources.jsonl`, `gpu.json`, `gpu.jsonl` and every regular file directly in `NITraces`, absent inputs and inputs that are not regular files marked as such, the latter without being opened), so a capture sample or trace file changed, added or removed after conversion refuses; an input, `run.tdms` or the sidecar that changes while the command drafts (each is checked again before drafts are returned, and the drafts come from the `run.tdms` and sidecar bytes so checked, not from a later read, each read through one handle that is checked again to be a regular file, as is `capture.json`; on POSIX that handle is opened without waiting for a writer, so a named pipe put in place of one once checked refuses rather than blocks, while Node.js on Windows has no non-blocking or no-follow open and the command relies there on the opened handle's regular-file check, so that refusal is POSIX-only); a missing sidecar when marker rows exist; or disagreement between sidecar markers and converted marker rows. The converter records `source_digest` from the inputs before it reads them and checks it again right before it replaces `run.tdms`, followed by the station-root check, so that check is the last before each rename attempt: a run whose inputs changed meanwhile is refused with code `source-changed`, the previous `run.tdms` kept byte for byte and no staging file left (ADR-0023 decision 1 states this guarantee and its residual). Reader options are checked before any input is read, at every exported entry that takes a byte, record, row or MiB limit, a budget or DETT options (the direct trace-inspection and trace-check entries included, even when an injected DETT source leaves the options unused, although only the converter takes a digest and guards a source that declares no `readLimits`): each must give a nonnegative safe integer of bytes, records or rows (a positive one for MiB options, the raw verification budget (`maxBytes` of `runSourceDigest`), the raw uniform byte budget (`maxBytes` of `uniformGrid` and `uniformGroup`, whose `limitMib` only formats the refusal's text) and the record limit, while a per-kind byte cap may be 0; `drs-convert` checks a record count as text, decimal digits with at most a fraction of zeros, so a fraction that rounding would drop gives exit code 2) or is refused with a `RangeError` before any file-system call (a call of any function of `node:fs`, `node:fs/promises` or a `FileHandle`), and each named option is read once from the caller's object by property access, an inherited, non-enumerable or getter option counting as an own one, into a private frozen copy, the one an injected DETT decoder is given, so a getter or a later change to that object changes nothing read; the digest reads no trace file over its reader's input limit (the `readLimits` its source declares, or the default reader's limits for a source that declares none), which is then refused by its size, unread; the NI I/O Trace XML exports are debited from one shared allowance of their limit as they are hashed, and a file that grows past its limit while a pass reads it refuses that pass with `limit-input` at once, whatever its source. No reader runs and nothing is staged only for such an overrun found while hashing and for a file listed over the default limits of a source that declares no `readLimits`; a declared source that returns normally for a file listed over its `readLimits` runs once and the converter writes its staging file, then refuses with `limit-input` before any rename and removes it. Each digest pass hashes at most the verification budget, 1024 MiB of the files the digest covers, plus one probe byte that shows a file grew, including those the converter does not otherwise read: a run whose files exceed it, or grow past it while they are hashed, is refused rather than compared by a digest of part of them, by the converter with code `limit-digest` and by the command with code 5. The budget bounds the source bytes a pass hashes, not process memory or all that the operation reads. A refused conversion never replaces `run.tdms`; a refusal at the second pass or a rename retry, including that of a listed over-limit file a declared source did not refuse, follows the write of a temporary staging file, which is removed. The converter hashes the inputs twice however often its rename is retried (a retry compares their stat only), the command hashes them twice, and the command checks the station artifacts' lengths and streams their hashes, so `run.tdms` is read into one buffer per draft. Inputs must be finished, quiescent runs whose inputs are regular files: an input changed and restored between two checks is not detected, and if the conversion consumed the intermediate bytes a later draft need not refuse; bounded completion is not promised if an input is replaced while a reader runs, or for a special file given by path to a standalone reader (ADR-0023 decision 1).
     The station release archive includes this entry, its Node module and the JSON Schema, and the packaging tests check them, and every file they load, in the unpacked archive rather than in the manifest that built it. A Node.js step that gives no result yields a fixed, path-free code 1 line.
  2. A successful command emits one ASCII JSON line with `code:0` and a `drafts` array. Every item is validated against `src/drs-findings-draft.schema.json` before exit 0 (otherwise no draft is returned and the command refuses with code 4) and contains `schema`, `run_id`, `kind`, `title`, `body_markdown`, `proposed_target`, `preselected`, `locator`, `fingerprint`, `evidence` and `environment`. Refusals emit one sanitized line on stderr, no stdout, and do not disclose paths or user names.
  3. There is one draft per sidecar marker, one per qualifying timing gap and one per trace-check `fail` or `warn`; no draft is produced for a trace-check `pass`. Marker drafts are unselected; timing and trace-check drafts are preselected. Trace findings are obtained using the same read-only trace inspection and rule IDs as `drs-trace-check@1`. A trace-check draft's body states the rule ID and level, then one constant reason sentence and one constant corrective-hint sentence from a closed table keyed by rule ID and, where the finding carries one, its reason code from the trace check's closed enumeration (`TRACE_FINDING_TEXT`, covering every rule ID and reason code the trace check can emit). The reason code is only a lookup key; no file name, path, message, fix text, count, time or other value from the run or the finding is interpolated. An unknown rule ID or reason code gives one constant sentence pointing to the station's trace-check report. The table changes only the body text: fingerprints, locators, titles, evidence, source digests, the TDMS output and finding identity are unchanged.
  4. Marker locators are `station-marker:<zero-based index in markers.station.json markers[]>`. Timing locators are `group:<zero-based serialized TDMS group ordinal>|channel:<zero-based channel ordinal>|sample:<zero-based earlier-sample index>`; group/channel display names and paths are not identity. Trace-check locators remain `<rule id>|<subject>`.
  5. Per-channel timing-gap detection uses TDMS serialized order and timestamps. For each numeric channel, including integer samples decoded as BigInt, it measures intervals between successive non-NaN samples and includes only intervals strictly greater than twice that channel's median sampled interval. The locator sample is the earlier endpoint's original zero-based sample index. Uniform-waveform data without explicit timestamp samples and channels with fewer than two sampled numeric values do not produce timing-gap drafts.
  6. The fingerprint is the first 16 lowercase hexadecimal characters of SHA-256 over UTF-8 `drs-finding/v1|<run_id>|<kind>|<locator>`. DRS and LBA #205 consume the same exact vectors, including distinct sub-millisecond timing samples, from `test/fixtures/finding-fingerprint-vectors.json`.
  7. Drafts contain only decision-7 evidence; no marker labels, channel names, trace text, source paths or user names are exposed. `step_id` and `ni_test_id` are included only when a capture marker matches the evidence instant to the nanosecond and its label matches the recognized manual-step result form (LBA-REQ-137, LBA #207); otherwise, including when the trace source keeps no nanosecond instant, they are omitted. When several such markers share the instant, the first in `capture.json` gives the IDs. Each end of a trace is exact or not on its own: a stamp that is not a whole number of nanoseconds affects only the end whose microsecond holds it. Runs of white space in the LabVIEW version become one space, and a version outside the recognized forms or the schema's length limit is omitted. Proposed targets are fixed repository names. The manual `.github/ISSUE_TEMPLATE/drs-finding.yml` form requires a locator.
  8. Tests use synthetic runs, assert artifact/tree digests are unchanged and confirm that no temporary or adjacent files are written and neither the network nor DIAdem is invoked: the command's Node.js process runs, directly and through the PowerShell entry, under a test hook that denies and records every file-system write (a metadata change through a file handle opened for reading included) and network use, and negative controls show that the hook catches a transient file write, a permission change through a read-only file handle and a loopback request that a final tree digest misses. Native acceptance remains a separately authorized operator activity and is not inferred from host-free tests.
- Verification: Test (T-027).

### DRS-REQ-028: Linux runs without traces

- Status: Proposed
- Statement: The station shall convert and open an LBA run captured on Linux without DETT and NI I/O Trace files and copied to another host, and its trace check shall give no finding for the absence of those files on such a run.
- Rationale: DETT and NI I/O Trace are Windows-only; their absence on the Linux manual-test host is expected, not a finding to file (#80, ADR-0014).
- Acceptance Criteria:
  1. A synthetic Linux run without `NITraces`, or with an empty `NITraces`, converts and its trace check gives `pass` with no findings. Confirm Linux only when both `capture.json.plane` and `capture.json.meta.plane` equal `LINUX`, as emitted by LBA. Windows, missing, unknown or conflicting origin fields retain the `no-traces` warning; the review host, paths and other OS labels do not establish origin.
  2. Foreign absolute paths in capture metadata are unused: adding them leaves conversion output byte-identical apart from the `source_digest` root property, which fingerprints the changed `capture.json` bytes (DRS-REQ-027). Capture-recorded UTC offsets are preserved; conversion and checking leave the source run unchanged.
  3. Actual trace files on a Linux run still receive the normal checks, warnings and refusals. The exemption suppresses only the expected absence finding.
  4. A real Linux workstation run copied to the laptop converts and opens in DIAdem; record only permitted aggregates. Synthetic tests do not satisfy this native criterion.
- Verification: Test (T-028).

### DRS-REQ-029: Text-only DETT and split NI I/O Trace exports

- Status: Proposed
- Statement: The converter and read-only trace check shall accept a DETT text-only export and a contiguous split NI I/O Trace XML set copied into an LBA run, and place their records on the capture time base without inventing unavailable binary metadata.
- Rationale: LBA 3.1.0 collects one `dett.txt` and the base plus numbered NI I/O Trace XML parts after Stop. The run must remain reviewable from its copied files, with dates derived from capture-time evidence rather than the review machine's current time zone (ADR-0024).
- Acceptance Criteria:
  1. LBA 3.1.0 records `meta.utcOffsetMinutes` and `meta.stopUtcOffsetMinutes` in `capture.json` as integer minutes east of UTC at capture start and stop. DRS validates their range, refuses partial metadata (only one field present), and refuses local-time trace conversion if the offsets differ; it never consults the current process time zone. Older captures without either field may use a matching DETT pair or an explicit `--utc-offset`.
  2. A single DETT `.txt` without `.det` is parsed in the default seven-column, tab-separated absolute-time format, dated relative to `capture.json` using the captured offset, and represented as text-only. `DettEvents` identifies `source_format` as `text-only`, sets `overflow_status` to `unknown`, and omits binary-only overflow, start-index and message-count fields. Missing offset, malformed or non-sequential rows, row-limit excess, or ambiguous spans are refused. A text-only first row within 1 µs of midnight is refused with `dett-text-relative-ambiguous`, even with capture/explicit UTC offsets: those cannot prove an absolute rather than relative time origin. Existing paired-DETT validation is unchanged. `absent_inputs` still reports the missing binary input, without hiding text-only events in review/report; numeric event types remain unknown, so a run-close comparison anchor is unavailable.
  3. One unsplit NI I/O Trace XML file remains valid. A split set is one base XML followed by contiguous parts named `<base>.000001.xml`, `<base>.000002.xml`, and so on. DRS parses each document separately, concatenates calls in numeric part order, preserves duplicate calls at boundaries, and refuses a missing base, gap, competing base, or malformed part.
  4. The combined XML input is limited to 256 MiB before parsing. CSV remains the fallback only when no XML set exists; `.nitrace` remains an archive and is not parsed.
  5. Conversion and `check-traces` share discovery, ordering, offset and parse rules. A passing check's run folder remains unchanged; every refusal produces a `fail` finding with the converter's refusal code.
  6. NI I/O Trace XML `input` and `output` times are `hh:mm:ss` with an optional period or comma followed by 1–9 fractional digits; both separators give the same nanoseconds. Any other form is refused with `bad-export`, as is one export whose times mix the two separators, also when it is a part of a split set; a split set whose files each use one separator, but not the same one, is refused with `split-traces` (ADR-0014, amendment 3). DETT text times remain period-only, and the CSV fallback is unchanged.
- Verification: Test (T-029).

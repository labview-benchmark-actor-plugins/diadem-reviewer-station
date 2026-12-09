# diadem-reviewer-station

A DIAdem reviewer station for [LabVIEW Benchmark Actor](https://github.com/svelderrainruiz/labview-benchmark-actor)
captures. A technical specialist reviews one run's frames, CPU, RAM, disk and GPU curves, Desktop Execution Trace
Toolkit trace and NI I/O Trace on one time base, then analyses and reports them in DIAdem, including with the NI Sound
and Vibration Toolkit.

**Status:** design, and the first part of the converter. The design pass is
[#1](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/1); the converter reads DETT
`.det` traces (#10), converts a run folder to `run.tdms` (#11), joins the DETT `.txt` export and reads the NI I/O
Trace exports (#12), merges the station markers into `Markers` (#13) and writes the `Uniform` waveforms (#14).
The E7 agent contract (#44) adds CLI/stdio MCP control over a converted-fixture stub by default, and a
DIAdem driver (`--driver=diadem`, #55) that drives the open DRS Review; neither is a laptop acceptance result.

## Local agent (E7)

`node bin\drs-agent.mjs` accepts stateful JSONL commands; `node bin\drs-agent.mjs --mcp`
exposes exactly the same eight commands as local stdio MCP tools, with no network listener.
Both default to salted-HMAC redaction, an operator-controlled per-run reveal file, and local
arguments/exit-code/latency logs under `<stationRoot>\run-<uuid>\agent\`.
The stub (the default) reads existing FC-INDEX `run.tdms`, writes only station markers and explicitly
non-rendered JSON report evidence, and never opens DIAdem or writes the input capture.
`--driver=diadem` (with or without `--mcp`) drives the licensed DIAdem 2026's DRS Review on the station
through `tools\open-review.ps1` and the review's own commands; without DIAdem it fails with `diadem-unavailable`,
never falling back to the stub. Its `report.cursor` and `report.clip` run the review's REPORT functions
(`diadem\report.vbs`, E5 and P7) and publish a PDF in the station run's `reports` folder; the stub writes JSON
evidence under the same names and refuses with the same codes.
See the [command/schema/driver contract](docs/agent-api.md), including the exact A7 baseline
addition and FC-LAYOUT handoff. No runtime dependencies or compilation step are added.

## Supported DIAdem metadata

`diadem-support.json`, validated against `diadem-support.schema.json`, currently names
only DIAdem 2026 Q4, product version `26.8.0f10135`, 64-bit. The name is from NI's
installed *DIAdem 2026 Q4 Readme* and the version is the product's file-version
metadata; the release also appears in the
[NI compatibility reference](docs/architecture/diadem-python-integration.md#1-which-python-versions-diadem-supports).
This does not infer support for other builds or claim completion of frame-correlator acceptance.

`src/diadem-support.mjs` exposes `detectDIAdem()`. On Windows its metadata-only probe
reads the 64-bit `DIAdem.ToCommand` registration, the registered executable's PE
architecture and product version. It never creates an automation object, starts
DIAdem or reads a license. Other platforms and absent or unsupported registrations
return `available: false` with a fix hint; unreadable metadata rejects explicitly.
The probe selects `RemoteSigned` for its child PowerShell process only. It changes
no user or machine policy and does not unblock downloaded files or override Group
Policy. A policy that prevents the probe remains an explicit refusal; see
[Microsoft's execution-policy scope and precedence](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-5.1#execution-policy-scope-and-precedence).
The live launcher's use of this guard remains part of DRS-REQ-018.

## Converter

The converter is a Node.js command-line program that needs no NI software
([ADR-0003](docs/architecture/adr/ADR-0003-converter-in-node-reusing-lba-dett-reader.md),
[ADR-0013](docs/architecture/adr/ADR-0013-where-it-runs.md)). It has no runtime dependencies and needs Node.js 24 or
later, as CI runs.
- `bin/drs-convert.mjs`: the CLI.
  - `node bin/drs-convert.mjs <runFolder> --station-root <dir> [--utc-offset <+hh:mm>] [--dett-max-mib <n>]
    [--dett-max-records <n>] [--uniform-max-mib <n>]`
    converts an LBA run folder (`captures\run-<uuid>`) to `<dir>\run-<uuid>\run.tdms` in the layout
    `diadem-reviewer-station/run@1`
    ([ADR-0002](docs/architecture/adr/ADR-0002-convert-inputs-to-station-tdms.md)) and prints the file, the rows
    per group, `absent_inputs` and the UTC offset as JSON. It only reads the run folder; it refuses a station root inside a
    `captures\run-*` folder or inside any LBA run folder (one holding `capture.json`, `frames.jsonl` or another capture
    marker, wherever it is, or a `run-<uuid>` folder holding `NITraces`) or inside any `NITraces` folder, the trace
    inbox included, before it reads anything. A `NITraces` entry that is a link or junction excludes its target too, in
    any folder above the station root and, on Windows, `%USERPROFILE%\NITraces` wherever it leads. A profile holding
    the inbox is not a run, so a station root under it is accepted. It also refuses an LBA schema string it does not know. The
    traces are in the run's `NITraces` folder
    ([ADR-0014](docs/architecture/adr/ADR-0014-trace-recording-convention.md)): at most one `.det`, `.txt`,
    `.nitrace` and `.csv`, and one XML base plus contiguous six-digit parts (`trace.000001.xml`, ...).
    DETT `.det` and `.txt` are joined row by row; a `.txt` alone is read in the default seven-column,
    absolute-time format. A text-only first row within 1 µs of midnight is refused as possibly relative:
    neither capture nor explicit UTC offsets prove an absolute time origin. Supply a matching `.det`/`.txt`
    pair, or record/export again with an unambiguous absolute start time.
    XML documents are parsed separately in numeric part order, keeping repeated boundary
    calls; a missing base, gap or competing family is refused. CSV is fallback only with no XML set;
    `.nitrace` is not parsed.
  - `--utc-offset <+hh:mm>`, from `-12:00` to `+14:00`, gives the run's UTC offset when `NITraces` has no DETT
    `.det` and `.txt` pair or capture-time offset metadata; local trace times of day need one
    ([ADR-0005](docs/architecture/adr/ADR-0005-utc-offset-and-dates-for-text-exports.md)). With a pair, it must
    agree with the pair's offset modulo 24 hours, and its value is stored; a pair offset in (+12:00, +14:00], a
    whole day from one in (-12:00, -10:00], is refused as ambiguous without an explicit or capture offset.
    `capture.json` may supply integer minutes east of UTC in both `meta.utcOffsetMinutes` (start) and
    `meta.stopUtcOffsetMinutes` (stop), or neither. An explicit offset must equal the capture offset;
    differing start/stop offsets refuse local-time dating. The converting
    machine's time zone is never used. Write a negative offset as `--utc-offset=-05:00`.
  - `node bin/drs-convert.mjs --read-det <trace.det> [--dett-max-mib <n>] [--dett-max-records <n>]` decodes a `.det`
    and prints its counts, times and overflow state.
  - Exit codes: 0 done, 1 refused, 2 usage error.
- `src/convert.mjs`: the converter. Every group but `Uniform` has `Time_s`, seconds after `capture.json` `startMs`,
  and `Time`, the same instant in UTC
  ([ADR-0004](docs/architecture/adr/ADR-0004-dett-reference-time-base.md)). The root property `absent_inputs` names,
  from `frames.jsonl`, `resources.jsonl`, `gpu.jsonl`, `dett-det`, `dett-txt` and `iotrace-export`, each input the
  run did not have. A text-only DETT run still lists `dett-det` as absent, but its events remain visible in the
  review and report. `DettEvents` records `source_format=text-only` and `overflow_status=unknown`, omitting
  binary-only overflow, start index and message count; numeric event types are unknown (`-1`), so Compare
  needs a capture or station marker instead of a run-close event. The root properties `utc_offset_minutes` and
  `utc_offset_source` (`dett-pair`, `capture`, `operator` or `none`) say which UTC offset dated the text exports.
  `lba_run` is the run folder's name as its parent lists it, whatever case the given path uses. `source_digest`
  fingerprints the converter's inputs (`capture.json`, `ring.json`, `frames.jsonl`, `resources.jsonl`, `gpu.json`,
  `gpu.jsonl` and every regular file directly in `NITraces`; ADR-0023, decision 1), so findings drafts can refuse a
  `run.tdms` whose run changed after conversion. The converter takes it before reading the inputs and again right
  before it replaces `run.tdms`; a run whose inputs changed meanwhile is refused with `source-changed`, keeping the
  previous `run.tdms` and leaving no staging file; a retried rename compares the inputs' stat only, so each input
  is hashed at most twice. Reader options are checked before any input is read, at every exported entry that takes a
  byte, record, row or MiB limit (each named option read once, by property access, into a private frozen copy), and
  must be whole numbers: a per-kind byte cap may be 0, a verification budget or the uniform `maxBytes` may not, and
  `--dett-max-records` must be written as digits with at most a fraction of zeros. A trace file over its reader's limit (the limit its source declares as
  `readLimits`, or the default reader's for a programmatic source that declares none) is refused by its size without
  being read for the digest; one that grows past it while the digest reads it is refused at once, before any reader
  runs, and the NI I/O Trace XML exports are hashed no further than their shared limit together. A declared source
  that does not refuse a file listed over its limit runs once and is refused before `run.tdms` is replaced. An input
  that is not a regular file when checked (a named pipe) is never opened; on POSIX one put in its place after that
  check is opened without waiting and refused, while on Windows, where Node.js has no non-blocking open, the station
  relies on the opened handle's regular-file check. Each digest pass hashes at most 1024 MiB of the run's files, plus one probe byte
  that shows a file grew, counting those the converter does not otherwise read (a CSV shadowed by an XML export,
  notes in `NITraces`); a run over that budget is refused with `limit-digest`, never compared by part of its digest.
  The budget bounds the source bytes a pass hashes, not process memory. A refused conversion never replaces
  `run.tdms`; one refused at its last check, after writing its staging file, removes that file.
- `src/text-exports.mjs`: DETT text reading and joining, the UTC offset and dates of ADR-0005, and NI I/O Trace
  XML and CSV parsing; bounded reads limit each export, and the entire XML family, to 256 MiB.
- Markers ([ADR-0008](docs/architecture/adr/ADR-0008-markers-as-events-and-station-sidecar.md)): the `Markers`
  group holds, in time order (by integer nanoseconds; rows at one instant keep the order `capture.json`, DETT,
  station), each `capture.json` marker at `Time_s` = `instantMs` / 1000, each DETT User Defined event as kind
  `dett-user-event` with its details as the label (from the DETT `.txt` join, #12), and each
  station marker. Station markers live in `<dir>\run-<uuid>\markers.station.json`, beside `run.tdms` and never in
  the run folder: `{ "schema": "diadem-reviewer-station/markers@1", "markers": [...] }`, each entry with `kind`
  `station-marker`, `instantMs` on LBA's axis, a `label` of at most 80 characters, `createdAt` (a valid ISO 8601
  date and time; a day its month lacks is refused) and an optional `id`. `addStationMarker` in `src/convert.mjs`
  adds one with the station root checks and a staged write, and refuses with `label-unreadable` a label that DIAdem
  2026 cannot read (a character outside the Basic Multilingual Plane, such as an emoji), the one reason that the
  review, `tools/station-marker.mjs` and the agent's `marker.add` give; every conversion merges the file without
  changing it, and refuses one that breaks these rules.
- Station markers are written under an exclusive lock, `markers.station.json.lock` in the same folder, which holds
  the writer's pid, the time it was taken and a token. A writer that finds it waits about 2 s, then is refused with
  `busy`. A lock path DRS cannot inspect (`EPERM` or `EBADF` on it, or on a path directly beneath it such as
  `<lock>\resources.jsonl`, and nothing else, as while another writer makes or removes its lock, or a real path
  Windows gives in `$Extend\$Deleted`, `DELETE-PENDING`, a lock being deleted) is waited for the same way, with
  nothing opened, and refused `busy` at the deadline; any other error in that check is refused with `root-in-run` at
  once (#109, #116). Creating the lock with `EPERM` until the deadline, with no lock to read, is refused `busy` too,
  naming both causes it may have: another writer releasing its lock, or a folder that denies writes (#116). The
  review's station marker step says another station step holds the lock only when it found the lock held; for a
  lock it could not inspect or create, it shows the converter's message (#116). DRS never
  takes a `$Extend\$Deleted` real path for absence: on any other path it is
  unverified and refused. The lock is removed when the write ends, also on failure, but a
  writer that was killed leaves it behind,
  and no writer ever removes another's lock. If the lock's body cannot be written or closed, the lock is removed only
  when it is provably the file this writer created: the same file identity as its handle and a non-empty start of
  its own body (which holds its token); otherwise, an empty lock included, it is left and must be cleared by hand.
  The station root is checked again before each lock attempt, once the lock is held, before the staging file is
  created and before the rename, so a station run folder swapped for a link into a run during the wait is
  refused with `root-in-run`. To clear a stale lock, check that the pid it names is no longer
  running and that no other station is writing markers for that run, then delete
  `<dir>\run-<uuid>\markers.station.json.lock` by hand.
- Known limit (residual race, ADR-0008): the checks are path-based, so a swap of the station run folder for a link
  into the run between the last root check and a path-based create can briefly put a lock or staging file inside
  the run folder. The write is then refused with `root-in-run`, and the file is removed only while its path still
  names the file this writer created (same dev and ino); otherwise the error names it. The stray file stays in the
  run if the writer crashes in that window, and also if the folder is swapped back before the cleanup.
  Handle-relative creation through a native helper (`NtCreateFile` relative to a verified directory handle, or
  `openat` with `O_NOFOLLOW`) fixes both;
  [DRS#22](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/22) tracks it.
- `tools/station-marker.mjs` is the review's station marker step (P4): `add --instant-ns=<ns> --label-hex=<hex>` or
  `remove --id-hex=<hex>`, with `--run-folder`, `--station-root`, `--result <file>` and, for a run converted with
  the operator's UTC offset, `--utc-offset=<+hh:mm>`. Text arrives as UTF-16 code units in hex, so no quoting or code
  page applies. It adds or removes one station marker with `addStationMarker` or `removeStationMarker` and converts the
  run again, with `--utc-offset` if given; the review passes the offset that `run.tdms` records when its
  `utc_offset_source` is `operator`, and nothing otherwise. A malformed `--utc-offset` is refused before any edit. It
  keeps the sidecar's lock until the new `run.tdms` is
  published, so a second step on the same run waits for it (up to 30 s, then `busy`) and the later marker set is the
  one published. Its result file, outside the run folder, holds the status (`ok`, `refused`, `in-use`,
  `not-converted` or `failed`), the marker id and a message; only `ok` exits 0. `refused` and `failed` saved nothing;
  `in-use` and `not-converted` saved the sidecar but did not replace `run.tdms`: the message says so, and the change
  is kept for the run's next conversion, which merges the sidecar. `--result` is checked before any
  edit, again before the result is written, and once more after it is staged, immediately before the rename, which
  then publishes nothing and removes the staged file (71); the staged file and the writability probe beside
  `--result` are checked as files too, each check as one decision. The rename is made only while the staged file is
  still the one written: another file under its name, as in a folder replaced meanwhile, is neither published nor
  removed (71) (#109). The step writes nothing and exits with the reason on stderr and
  as its exit code (`RESULT_EXIT`, which the review names, as DIAdem runs the step without a console) when it is
  missing (64), in the run folder (65), in any other LBA run (66: a `captures\run-*` folder, or a folder at or above it
  holding an LBA run file such as `capture.json`, found as for the station root) or in the station root (67), each as
  given or once links on its path are resolved, in a folder that does not exist (68), or is itself a link or a folder
  (69); a path one of these checks cannot inspect (`EIO`, `ESTALE`, `DELETE-PENDING` and the like) is refused with that
  check's code, never exit 1 (#109). A `--result` that changed during the step gets no result (71), though the change
  may be saved. The codes are
  outside those Node.js exits with itself (1 to 14), so the review reports any other code after the step, such as 5 for
  a fatal V8 error, as a change that may have been saved, never as nothing saved (#78). The result is
  written as a new file renamed over that name, so it never writes through a link. `check-result`, with
  `--run-folder`, `--station-root` and `--result`, only checks a `--result` so, and that a file can be written in
  its folder (70 otherwise), and leaves no file: the review runs it before it closes.
- `src/uniform.mjs`: the `Uniform` group
  ([ADR-0010](docs/architecture/adr/ADR-0010-sv-analyses-that-fit.md)): each CPU, RAM, disk and GPU curve on a
  0.1 s grid by linear interpolation, NaN before the first sample, after the last and in a gap of more than 0.5 s;
  DETT events (all, and per event type) and NI I/O Trace calls counted in 1 ms bins (`DettEventsPerMs`,
  `DettEventsPerMs_Type<n>`, `VisaCallsPerMs`). Every channel is a waveform (`wf_start_time`, the first point's
  instant in UTC, `wf_start_offset` 0, `wf_increment`, `wf_samples`, and `drs_t0_offset_s`, the first point's
  `Time_s`) on one grid that starts at a multiple of 0.1 s at or before
  the first sample, event or call, so 100 bins sum to one 0.1 s point. A group over 512 MiB is refused before it is
  built (`--uniform-max-mib`).
- `src/tdms-writer.mjs`: a TDMS 2.0 writer in one segment, with no dependencies.
- `src/synthetic-run.mjs`: the synthetic run generator of
  [ADR-0015](docs/architecture/adr/ADR-0015-fixtures-and-data-boundary.md): an LBA run folder with
  invented content, written by the tests at test time and never committed.
- `src/dett.mjs`: the DETT reader, with the limits 256 MiB and 8,000,000 records unless the options set others.
- `vendor/lba-dett/`: LBA's reader, vendored unchanged; see its [`VENDORED.md`](vendor/lba-dett/VENDORED.md).

`npm test` runs the tests with `node:test`. They read each `run.tdms` back with the independent TDMS reader
(`src/tdms-reader.mjs`, shared with the agent stub through `test/helpers/tdms-read.mjs`).
When a Python with `npTDMS` is found (`DRS_NPTDMS_PYTHON`, else `python3` or
`python`), one more test checks the file with npTDMS; otherwise it is skipped, and CI installs no Python packages for
it. T-006 fetches LBA's public trace and its expected decode from GitHub at
test time, from `ext-v2.0.1` pinned by its commit, so it needs network access; the trace is never committed
(ADR-0015). To run offline, put `dett-1.6.7.det` and `dett-1.6.7.expected.json` from LBA's
`experiments/dett-timing/fixtures/` in a folder outside the repository and set `DRS_LBA_FIXTURES` to it; the SHA-256
checks still apply.

## Open an authorized real run in DIAdem VIEW (Windows laptop)

With Node.js 24+ on `PATH` and a 64-bit DIAdem release listed in
[`diadem-support.json`](diadem-support.json) installed, LBA opens a finished run with the
station's entry (DRS-REQ-018, [ADR-0017](docs/architecture/adr/ADR-0017-license-holders-through-lba.md)):

```powershell
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File '<station>\tools\open-review.ps1' -RunFolder '<finished LBA run folder>' -StationRoot '<station root>'
```

It refuses a station root equal to or inside an LBA run folder before writing anything, refuses an
unlisted or 32-bit DIAdem before contacting DIAdem (DRS-REQ-019), converts the run under
the station root (DRS-REQ-014), only reading the run folder, and opens the review through
`DIAdem.ToCommand` and `ScriptStart` ([`diadem/launch.vbs`](diadem/launch.vbs)). It
prints exactly `DRS Review opened` only after DIAdem reports the layout built; otherwise
it prints one line, `<cause>. <fix hint>`, to stderr and exits with a code from the table
under [DRS-REQ-018](docs/requirements/srs.md#drs-req-018-entry-from-lba). It finds
DIAdem through its registration, without starting it or reading its license. An open
DIAdem in the same Windows session is used only while its Data Portal is empty; the
entry never clears existing data. When no DIAdem is open, it starts one, shows its
window and clears only the data that DIAdem loaded at startup, such as its example
data. It does not start LabVIEW or record the screen.

To compare two finished runs (E4, [ADR-0019](docs/architecture/adr/ADR-0019-frame-correlator-in-diadem.md)
decision 7), add the second run:

```powershell
.\tools\open-review.ps1 -RunFolder '<run A>' -StationRoot '<station root>' -CompareRunFolder '<run B>'
```

Both runs are converted, and run B's frame picture and text show beside run A's. The runs are aligned on their first
DETT run-close event (type 26), or on the n-th with `-AnchorRunClose <n>`, or on a capture or station marker with
`-AnchorMarker '<id or label>'`. At each cursor each run shows its frame at or before the aligned instant, or says it
is before its first or after its last frame. A run without the anchor is refused with exit code 4 before DIAdem is
contacted.

For the T-015 operator trial, a run already converted with the converter opens through
the developer route of the same script. Convert a finished, operator-approved capture
to a station root outside the capture. From the repository in PowerShell:

```powershell
node .\bin\drs-convert.mjs '<approved capture folder>' --station-root '<station root>'
.\tools\open-review.ps1 -Tdms '<converted run.tdms>'
```

Keep the returned `tdms` path and its original capture together on the laptop.
Pass that path explicitly; the launcher never generates input data. It prints the
same one success line and uses the same exit codes.

On the `-Tdms` route, if DIAdem is already open, the default is to stop **without contacting it** (code 7).
Only when you are ready to switch to VIEW in your idle DIAdem session, with no
loaded channels, add `-UseOpenDIAdem` to the same command. The command adds a
sheet; it does not clear the portal, replace a layout, change a registry setting or
close DIAdem. A DIAdem started from its icon may already show NI's `EXAMPLE` data;
that counts as loaded channels, so the launcher refuses until the portal is empty.
If there is other work open, leave it alone and defer the trial.
No Python or PyWin32 is needed for this VBScript route. Once the review is open,
and before any step or cursor move, in SCRIPT
`Call ScriptStart("<station>\diadem\time-steps.vbs", "DrsTimeMenuSteps")` times
100 context menu steps of E6 that move the cursor, with E1 shown, from the
review's first step, each until VIEW has drawn it (limit: median at most 1000 ms,
maximum at most 2000 ms, #48); it refuses a review already stepped or moved.
Then move the VIEW crosshair; `Call DrsTimeCursorSteps()` runs the 100-step
measurement of T-015. Both write the median and maximum to the DIAdem logfile.

The entire launch is serialized by a Windows-session mutex, including the
input variables and the result read. A concurrent launch is refused before
DIAdem contact. After an abandoned launch, inspect DIAdem before retrying.
A failed open restores pre-existing root-property values as well as removing
its additions; any incomplete rollback is reported alongside the original
failure, not as success.

The live cursor uses `Frames/ShownRow` from the current converter, with no
backward scan through unwritten packets. An older or incomplete index is
refused and rolled back. Reconvert the original capture to a **new station
output** rather than modifying the capture or overwriting previous evidence.

The review sheet's context menu (right-click in any of its areas) moves the one crosshair cursor, and the picture,
its text box and every chart follow (DRS-REQ-023, [ADR-0019](docs/architecture/adr/ADR-0019-frame-correlator-in-diadem.md)):

- **First**, **Previous**, **Next** and **Last written frame** (P2); a tie of written packets is one frame.
- **Previous** and **Next marker**, over the `Markers` group: LBA's markers, DETT User Defined events and station
  markers (P4).
- **Previous** and **Next gap**: an unwritten packet, or a written frame whose interval is more than twice the run's
  median written interval (E3); exactly twice is not a gap.
- **Previous** and **Next DETT event of a type or VI...**, and **Previous** and **Next VISA call slower than...** (E2).
  DIAdem asks for the type number and the VI (empty matches any; it offers those of the first DETT event at the
  shown frame), or for the duration in milliseconds, such as 12.5.
- **Add station marker at cursor...**, with a plain-text label of at most 80 characters, and **Remove station marker
  '&lt;label&gt;'** for a station marker at the cursor (P4).
- **Report at cursor** (E5) and **Report clip between two markers...** (P7), which asks for the two markers, by row of
  the `Markers` group as `#<row>` (such as `#3`) or by id, offering the markers around the cursor. An id shared by two
  markers is refused as ambiguous; choose such a marker, or one whose id starts with `#`, by its row. Each saves a PDF made in DIAdem REPORT under
  `<stationRoot>\run-<uuid>\reports\` and says where, or why it refused (see below).

At a boundary, or with no match, the cursor stays and the text box says so. Repeating a marker, gap, DETT or VISA
step visits rows at one instant in row order while the cursor stays where the step left it; once the cursor moves,
even away and back to the same instant, the next step starts strictly after (or before) the cursor. A step's or a
station marker's note in the text box goes once the cursor leaves its instant, and does not come back with the
cursor. A step finds its place in a list of the rows it can stop at, which it builds on its first use after the
review opens (for a DETT or VISA step, the first use with that type, VI or duration); it follows a change in a channel's
length, but a value edited by hand in the review's channels only after the review is opened again. A step lets VIEW
redraw only the cursor, picture and text box, never the whole layout (E6, #77). Besides the frame,
the text box shows
the written frame nearest the cursor and its distance (P5), and the shown frame's interval and whether it is a gap,
with the DETT events and NI I/O Trace calls from it up to the next written frame: their counts, the first VI and
the first call (E1). A trace that the run does not hold is named as absent, not counted as 0. DIAdem 2026 does not
read a text value with a character outside the Basic Multilingual Plane, such as an emoji, so such a VI, event or
call, or a station marker label already in the sidecar, shows as "not readable in DIAdem", and a VI step never matches
it. The **DRS Frame timing** sheet holds the histogram of the written frames' `Interval_s` in 40 classes of a tenth
of the median, closed on the right, and an overflow class above four times the median, with the gap threshold drawn
as a tall line, and counts the gaps (E3). Twice the median is the top of class 20, so an interval of exactly twice
the median, which is not a gap, is in class 20.

A report page shows the instant, the frame and its picture, every resource and GPU curve's value with its unit, and
the E1 trace with up to 8 DETT events, I/O Trace calls and markers of the frame's window; a missing picture, a curve
not sampled and an empty or absent trace are stated on the page. The cursor report is one page. A clip has one page
per written frame from the first marker to the second, both included; the first marker must be the earlier, the two
must differ, and at most 200 pages are made: a longer clip is refused before any page, so choose closer markers
(ADR-0019, decision 6). Every line is on the page: a dense page uses smaller text, the space below the picture and two
columns, and a page that still does not fit at 1 % of the page height is refused (`report-too-dense`) with nothing
saved. The lines are in Courier New, sized for the widest characters, so no line runs into the next column; the report
sheet is landscape, on the paper size of the operator's REPORT settings. A report never replaces a file: a taken name gets `-2`, `-3` and so on, and it never writes in
the LBA run folder or changes `run.tdms`.

A station marker is written only to the station's `markers.station.json`, never to the run folder (DRS-REQ-014,
[ADR-0008](docs/architecture/adr/ADR-0008-markers-as-events-and-station-sidecar.md)). DIAdem holds the loaded
`run.tdms` open, so adding or removing one closes the review, runs `node tools\station-marker.mjs`, which saves the
sidecar and converts the run again, and opens the review again at the same cursor. It does so only while the Data
Portal holds just the review: the same groups and the same channels in each, in order, by name, length and data type,
and the same root properties and values as when the review opened. Otherwise, or when DRS cannot read one of those
names or values, nothing is saved and nothing is removed, and DIAdem shows the reason. Values inside the review's
channels are not compared: they are DRS's data, which the reopen loads again from `run.tdms`, so keep your own data
in channels and groups of your own, in another review session. Closing the review removes only the user commands
it added to VIEW's cursor and context menu events when it opened, by name, so any entry another script added
stays, in order; if one of DRS's names is listed twice, or the lists cannot be read, DRS cannot tell its own entry, so nothing
is saved and DIAdem shows the reason. Only a failed open restores those events as they were before it. A run
converted with the operator's UTC offset
(`--utc-offset`) is converted again with the offset its `run.tdms` records. Node.js 24 or later on DIAdem's `PATH` is a precondition:
if DIAdem cannot start it, nothing is saved and DIAdem shows the reason, with the review still open, or opened again
if the review had closed. Before the review closes, DRS chooses where the step writes its result: a new file in the
first of the temporary folder (`TEMP`), `%LOCALAPPDATA%` and the station root's parent folder that
`tools\station-marker.mjs check-result` accepts, so outside the run folder, any LBA run and the station root, and
writable. If none is, nothing is saved, the review stays open, and DIAdem names each file tried and why. A result
file that the step itself refuses is named with its reason. If the step ran but its result cannot be read, or it
wrote none, the review still opens again at the cursor, and DIAdem says that the change may have been saved: check
the station markers at the cursor before you try again. A result file that cannot be deleted afterwards is named in
the text box. A refused change,
such as a longer label, a label with a character that DIAdem 2026 cannot read (use plain text) or an unknown id,
leaves the sidecar as it was and the review open, and DIAdem shows the reason.

See the [T-015 operator trial](docs/testing/test-plan.md#t-015-operator-trial)
for the real-data checks and what to report. Host-free tests may still use
`tools/prepare-review.mjs`; neither that fixture nor the legacy
`diadem/check-synthetic.vbs` is part of the real-only laptop trial.
The tests run `tools/open-review.ps1` and `tools/open-requirements.ps1` against a
DIAdem stub on every platform with PowerShell (T-018, T-019, T-022). Stubbed
results are not native acceptance; the laptop trials remain separate.

## Check a run's traces before DIAdem (Windows laptop)

After the developer saves the DETT and NI I/O Trace files into a finished run's
`NITraces` folder ([ADR-0014](docs/architecture/adr/ADR-0014-trace-recording-convention.md)),
LBA checks them before it opens the run, with Node.js 24+ on `PATH` (DRS-REQ-024):

```powershell
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File '<station>\tools\check-traces.ps1' -RunFolder '<finished LBA run folder>' -ExpectUtcOffset:+01:00
```

`-ExpectUtcOffset` is optional: the host's UTC offset at the capture start, `+hh:mm` or
`-hh:mm`. This validates the pair/capture evidence; it does not supply missing metadata or replace
the converter's explicit `--utc-offset`. A negative offset may be given as `-ExpectUtcOffset:-05:00` or
`-ExpectUtcOffset -05:00`. The check reads the traces with the converter's own rules,
through the `inspectTraces()` that `convertRun` calls, so a result with no `fail`
finding means that `tools/open-review.ps1` will not refuse the run for a trace reason.
It only reads the run folder, writes nothing, takes no station root, and neither
detects nor contacts DIAdem. On exit 0 it prints one ASCII line,
`{"code":0,"check":{...}}`, whose `check` is a `drs-trace-check@1` result of
aggregates only: counts, seconds from the capture start and UTC offsets, never a path,
a file name or trace content. Otherwise it prints one line, `<cause>. <fix hint>`, to
stderr and exits with a code from the table under
[DRS-REQ-024](docs/requirements/srs.md#drs-req-024-trace-check-before-diadem).

| Verdict | Meaning | LBA |
| --- | --- | --- |
| `fail` | Conversion would refuse the run, or the traces cannot be used with this run. | Blocks the review. |
| `warn` | The traces are usable, with caveats. | Asks the developer to confirm. |
| `pass` | No finding. | Opens the review. |

Linux captures without trace files have no absence finding: both `capture.json.plane`
and `capture.json.meta.plane` must equal `LINUX`. Missing or conflicting origin metadata
does not receive this exemption, and any actual trace files are still checked normally.
The review host's OS and foreign paths in metadata do not establish capture origin.

LBA also opens the review without asking when the verdict is `warn` and `no-traces`
is the only finding: another run without trace files. Each finding has an `id`, a `level`, the converter's refusal code as
`reason` (or `null`), a one-sentence `message` and a one-sentence `fix`:

| Finding `id` | Level | When |
| --- | --- | --- |
| `nitraces`, `dett-det`, `dett-txt`, `utc-offset`, `iotrace-export` | `fail` | Conversion refuses the run at that step of reading the traces. |
| `utc-offset-expected` | `fail` | The DETT pair's UTC offset differs from `-ExpectUtcOffset` modulo 24 hours (`utc-offset-mismatch`). |
| `dett-no-events`, `iotrace-no-calls` | `fail` | The trace has no events or calls. |
| `dett-no-overlap`, `iotrace-no-overlap` | `fail` | The trace's span does not overlap the capture's. |
| `trace-span-limit` | `fail` | The traces span so long a time that the converter refuses the `Uniform` group. |
| `dett-before-start`, `dett-after-stop`, `iotrace-before-start`, `iotrace-after-stop` | `warn` | The trace extends more than 2 s before the capture start or after its stop. |
| `iotrace-history-depth` | `warn` | The I/O Trace export holds exactly 1000 calls, NI I/O Trace's default Call history depth (NI I/O Trace help, Capture Options), and its first call is more than 2 s after the capture start, so earlier calls were probably dropped. Raise Call history depth before the next capture. |
| `capture-span` | `warn` | `capture.json` gives no duration, so the timing was not checked. |
| `dett-txt-missing` | `warn` | A `.det` without its `.txt` export. |
| `iotrace-export-missing` | `warn` | A `.nitrace` without an `.xml` or `.csv` export. |
| `no-traces` | `warn` | `NITraces` is absent or holds no trace file, unless both capture-origin fields confirm Linux. Never beside a `fail` finding. |

The tests run `tools/check-traces.ps1` with LBA's command line on synthetic runs, on
every platform with PowerShell, with a DIAdem stub whose detection would fail the case
(T-024). Synthetic results are not native acceptance.

## Draft findings for LBA (Windows laptop)

LBA previews and files findings; DRS only derives drafts from artifacts that have
already been converted. With Node.js 24+ on `PATH`, provide the LBA source run
and its explicit station root:

```powershell
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File '<station>\tools\draft-findings.ps1' -RunFolder '<finished LBA run folder>' -StationRoot '<station root>' [-ExpectUtcOffset:+01:00]
```

`-ExpectUtcOffset` is optional and accepts `+hh:mm` or `-hh:mm`. The command
checks the station-root safety guard and run UUID basename, then reads only
`<StationRoot>\<run-id>\run.tdms` and its sibling `markers.station.json`,
where `<run-id>` is the run folder's name as its parent lists it. It does not
use TDMS `lba_run_dir`, reconvert, write any files, make network requests or
detect/contact DIAdem. Missing, stale or inconsistent artifacts are refused:
the TDMS root `drs_schema`, `lba_run` and `t0_unix_ms` must agree with the
run, and its `source_digest` must equal a fresh, read-only digest of the run's
converter inputs, so a capture sample or trace file changed, added or removed
after conversion refuses until the run is converted again. `run.tdms` and
`markers.station.json` are read once and drafted from those bytes; they and the
inputs are checked again before drafts are returned, so a reconversion or
marker edit while the command drafts refuses too, as does, on POSIX, a named
pipe put in place of `run.tdms`, the sidecar or `capture.json` once checked,
which is never waited on (Node.js on Windows has no non-blocking or no-follow
open; there the command relies on the opened handle's regular-file check). Each of the command's two
digest passes hashes at most 1024 MiB of the run's files, plus one probe byte
that shows a file grew; a run over that budget is refused with exit code 5,
never compared by part of its digest.

Convert and draft only finished, quiescent runs: runs LBA has finished writing,
whose inputs are regular files and which nothing changes while the station
reads them. The station does not lock
the run. A change after the converter's last check is published under the
earlier digest (a persistent one makes a later draft refuse it as stale), and
a change that is restored between two checks is not detected: if the
conversion read the intermediate bytes, a later draft need not refuse, because
the restored run matches the recorded digest. A named pipe put in place of a
trace file or another converter input while it is read can leave the station
waiting for a writer: bounded completion is not promised when inputs are
replaced while they are read, or for a special file given by path to a
standalone reader (ADR-0023, decision 1).

On success it prints one ASCII JSON line, `{"code":0,"drafts":[...]}`; each
draft is validated against
[`drs-findings-draft@1`](src/drs-findings-draft.schema.json) before success,
and a LabVIEW version outside its forms is omitted. Step and NI test IDs are
attached only when a step marker matches the evidence instant to the
nanosecond (the first recognized one when several share it). A marker locator
is `station-marker:<zero-based sidecar index>`. A timing locator is
`group:<serialized zero-based TDMS group ordinal>|channel:<zero-based channel ordinal>|sample:<earlier-sample index>`;
the gap is included only when strictly greater than twice the median interval.
A trace-check locator is `<rule id>|<subject>`. A trace-check body states the
rule ID and level, then a constant reason and corrective hint for the rule and
its reason code from a closed table; it copies nothing from the run or the
trace check's message, and an unknown rule or reason points to the station's
trace-check report. Only the body text comes from this table: fingerprints,
digests and `run.tdms` do not change. Fingerprints are the first 16
lowercase SHA-256 hex of UTF-8
`drs-finding/v1|<run_id>|<kind>|<locator>`. The shared exact test vectors,
including distinct sub-millisecond samples, are in
[`test/fixtures/finding-fingerprint-vectors.json`](test/fixtures/finding-fingerprint-vectors.json).
Marker drafts are not preselected; timing and trace-check drafts are. Refusals
write one sanitized line to stderr and no stdout. See
[DRS-REQ-027](docs/requirements/srs.md#drs-req-027-read-only-finding-drafts-for-lba)
and [ADR-0023](docs/architecture/adr/ADR-0023-findings-drafts-targets-and-fingerprints.md).

## Open an ecosystem requirements snapshot in DIAdem VIEW

With Node.js 24+ on `PATH` and a supported 64-bit DIAdem installed, LBA can open a
local `ecosystem-requirements@1` snapshot with the station entry
(DRS-REQ-020 to DRS-REQ-022, [ADR-0018](docs/architecture/adr/ADR-0018-ecosystem-requirements-review.md)):

```powershell
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File '<station>\tools\open-requirements.ps1' -Snapshot '<local snapshot file>' -StationRoot '<station root>'
```

The station reads only the snapshot and writes the converted TDMS under the
station root. It uses the same DIAdem session guards and live route as
`open-review.ps1`, and prints exactly `DRS Requirements opened` only after
DIAdem reports the Ecosystem Review layout built. T-022's host-free entry tests
run against a DIAdem stub; the T-021 layout and T-022 native acceptance on the
laptop are not claimed by those tests.

In **Repositories**, select a cell in the repository's row. Open that cell's
context menu and choose **Show details for &lt;repository&gt;**. The details pane
names the repository and lists its requirements and API elements.

## Releases

A release comes from a `release/*` pull request into `main` and is tagged `vX.Y.Z` on the merge commit. Besides the
checks above, it needs the verdicts of approval checks A5 and A6, which only the DIAdem laptop can run: on a clean
checkout of the commit, `tools/native-evidence-produce.ps1` opens a finished run in DIAdem and writes the received
files outside the repository, and the laptop
posts them as the commit statuses `drs/A5` and `drs/A6` with `tools/native-evidence.mjs`, carrying the verdict and
aggregate numbers only ([ADR-0022](docs/architecture/adr/ADR-0022-native-evidence-as-same-commit-statuses.md)). The
`native-evidence` workflow fails the release pull request's head, the push to `main` and the `v*` tag unless both are
`success` on that exact commit; missing, pending, failing or other-commit evidence fails it. Build the archive from the
repository root with

```bash
python3 -m tools.package_release --commit <full-commit-hash> --out <new-directory>
```

It reads the commit's statuses with `GH_TOKEN`, `GITHUB_TOKEN` or the GitHub CLI's login (unauthenticated without
any), and builds nothing for a commit that fails the same gate. The laptop steps are in the test plan's
[native evidence statuses](docs/testing/test-plan.md#native-evidence-statuses).

## Documentation

The [wiki](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/wiki) is generated from
[`docs/`](docs/) and is the place to read it:
- [Architecture description](docs/architecture/overview.md) and its [decisions](docs/architecture/adr/README.md);
- [Software requirements](docs/requirements/srs.md), traced in the [RTM](docs/requirements/rtm.csv);
- [API surface](docs/requirements/api-surface.csv), one row per public element;
- [Test plan](docs/testing/test-plan.md).

Edit `docs/`, not the wiki: the `wiki` workflow validates the generated wiki on every pull request
(`wiki-validate`) and publishes it after every push to `develop` (`wiki-publish`). To generate it locally:

```bash
python3 .repo-standards-review/wiki_generate.py                      # validate; prints a JSON summary
python3 .repo-standards-review/wiki_generate.py --out ../diadem-reviewer-station.wiki
python3 .repo-standards-review/wiki_generate.py --check ../diadem-reviewer-station.wiki
```

## Contributing

The repository follows the ecosystem repository standard ([ADR-0001](docs/architecture/adr/ADR-0001-ecosystem-repository-standard.md)):
- **Branches:** gitflow. Branch `feature/<issue>-<slug>` from `develop` and open the pull request against `develop`.
  `main` receives only `release/*` and `hotfix/*` merges.
- **Checks:** `consumer-check` (the repo-standards-review consumer kit, `v0.15.0`) and `wiki-validate` must pass; the
  `tests` workflow runs the converter's tests on every pull request too. Run them locally with
  `python3 .repo-standards-review/check_consumer.py`,
  `python3 .repo-standards-review/wiki_generate.py` and `npm test`.
- **Kit updates:** only through `cruft update`.

## Data boundary

This repository is public. No capture data, trace or licensed NI documentation is committed. A fixture lands only
after the operator approves it, listed in [`test/fixtures/APPROVED.md`](test/fixtures/APPROVED.md) with the link of
its approval item ([ADR-0015](docs/architecture/adr/ADR-0015-fixtures-and-data-boundary.md)). The `data-boundary`
workflow enforces this on every pull request and push; run it locally with
`python3 tools/data_boundary_check.py` and `python3 -m unittest discover -s tests`.

## License

[MIT](LICENSE)

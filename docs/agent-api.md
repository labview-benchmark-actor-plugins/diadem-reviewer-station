# Local correlator agent API (E7)

FC-AGENT-API (#44), ADR-0019 decision 5, DRS-REQ-023.
The default driver (stub) is **Node-only**: it reads an already converted `run.tdms`; it does not launch DIAdem,
open a picture, interact with applications, listen on a socket, or make a rendered NI REPORT.
Its successful commands say `evidence: "stub"` and explicitly deny DIAdem acceptance.
`--driver=diadem` selects the [DIAdem driver](#diadem-driver-fc-layout-55), which drives the open DRS Review
on a licensed DIAdem 2026 station, including its REPORT commands; real-run acceptance (FC-AT) and E4 remain pending (#55).

## Transport and schema

Node 24 or later; no runtime dependencies or build step.

- `node bin\drs-agent.mjs`: newline-delimited JSON commands on stdin and one JSON result
  per line on stdout. Keep one process for a session. EOF ends it; the process exit code is
  the largest command exit code. For example, pipe a UTF-8 command file with
  `Get-Content .\commands.local.txt | node bin\drs-agent.mjs`. Keep that file private.
- `node bin\drs-agent.mjs --mcp`: MCP JSON-RPC 2.0 stdio, protocol `2025-06-18`
  (also `2024-11-05`), with `initialize`, `notifications/initialized`, `ping`,
  `tools/list` and `tools/call`. There is no network listener. Notifications have no response;
  stdout contains only protocol messages. EOF terminates the server.
- Both call the same `Agent.execute({command, arguments})` and validate the same
  [JSON schema](../src/agent-command.schema.json); `$defs.result` describes the result envelope.
  MCP advertises exactly the eight command names below, with their argument schemas.
  Successful/execution-error tool results include identical JSON in `structuredContent` and
  text `content`; nonzero command exit sets `isError`. Invalid names/arguments use JSON-RPC
  `-32602`, with the common result in `error.data`. Malformed JSON uses `-32700`.
  A tool failure does not terminate the server. Input lines are capped at 1 MiB and must be UTF-8.
- A transport failure is fatal: an already failed output or a close during a write
  returns process exit code 1 rather than leaving a CLI/MCP caller waiting.
  The diagnostic is fixed and contains no exception, stack or private data;
  if stderr has also failed, the nonzero exit remains the failure signal.
- `--driver=stub` (the default) or `--driver=diadem`, with or without `--mcp`, selects the driver for the whole
  process. Any other argument, or a repeated one, is a usage error (exit 2).
- `--help` is transport help, not a command. There is **no** reveal argument, tool, or environment switch.

CLI request example (substitute an operator-approved run and a separate station root):

```json
{"command":"open","arguments":{"runDir":"C:\\captures\\run-<uuid>","stationRoot":"C:\\station","instantS":0.2}}
{"command":"state","arguments":{}}
{"command":"cursor.step","arguments":{"by":"visa","direction":"next","minimumDurationS":0.001}}
```

Every result has `schema: "diadem-reviewer-station/agent-result@1"`, `command`,
`exitCode`, one-line `cause`, `evidence`, `redacted`, `logged`, and `data`.
Exit codes: **0** completed, **1** refused/I/O/driver failure, **2** invalid command/arguments.
An unknown command is returned as `command: null`, never echoed as text.
Errors expose a fixed cause/fix hint, a code and a hashed detail, never a raw exception or stack.
Failed opens preserve the previously opened session. Failed steps preserve the cursor.

## Commands

All arguments are objects; unknown properties are refused. Instants are finite seconds relative
to `capture.json` `startMs`, within ±86,400 seconds, endpoints included. Converted input
uses the same schema bounds, so endpoint markers remain valid after reconversion and
reopening; rows beyond either bound are refused. Rows are 1-based; `ShownRow: 0` means no causal picture.
Station-side markers use the same bounds on initial load and every refresh.
An out-of-range sidecar is refused with `bad-input` before navigation or marker
addition changes the cursor or sidecar, even if it has not been reconverted.
Selectors accept an exact raw id/VI or its station HMAC from a previous result. Ambiguous marker
selectors are refused; labels are never selectors.

| Command | Arguments | Data |
| --- | --- | --- |
| `open` | `runDir`, `stationRoot`, optionally **one** of `instantS` or `markerId` | `{state}`; default instant is 0 |
| `cursor.set` | Exactly one of `instantS` or `markerId` | `{state}` |
| `cursor.step` | `by`, `direction`, filters as below | `{selection: {by,row,instantS}, state}` |
| `state` | `{}` | Cursor state below |
| `marker.add` | `label` (at most 80 Unicode code points, empty allowed; plain text that DIAdem 2026 can read, so a character such as an emoji is refused with `label-unreadable`, exit 1, and the sidecar is unchanged) | `{marker,state}`; generated station id at the cursor |
| `marker.remove` | `id` | `{marker,state}`; exactly one **station** marker, never a capture/DETT marker |
| `report.cursor` | `{}` | `{path,kind,pageCount,rendered,acceptance}`; the DIAdem driver adds `elapsedMs` |
| `report.clip` | `fromMarkerId`, `toMarkerId`: `#N` is row N of the Markers group, anything else the one marker whose non-empty id it matches | Same report metadata; one page per written frame in the closed interval, at most 200 |

Both report commands follow `diadem/report.vbs` (slice B1, E5 and P7), the DIAdem REPORT authority, and the stub
mirrors it: the same names, refusals and refusal order. A cursor report is named `cursor-at-<instant>`, a clip
`clip-<from>-to-<to>` with the marker instants (for example `+71.086600s`); when that name exists, `-2` to `-99`
is added, and a report never replaces a file. Refusals, all exit 1 and nothing saved:

| Code | When |
| --- | --- |
| `no-markers` | the run has no markers, so there is no clip |
| `marker-not-found` | a selector is not a row of the Markers group, or not exactly one marker's id |
| `clip-same-marker` | both selectors name the same marker |
| `clip-order` | the first marker is after the second |
| `clip-too-long` | more than 200 written frames lie between the markers |
| `empty-clip` | no written frame lies between the markers |
| `report-too-dense` | a page has more lines than fit at the smallest text size (more than 144) |
| `report-exists` | the name and its `-2` to `-99` variants exist |
| `report-target` | the station reports folder is unsafe, unavailable, or changed during the report |
| `report-failed` | the report could not be made |
| `report-busy` | DIAdem only: a REPORT sheet named `DRS Report` exists |
| `not-drs-review`, `no-cursor` | DIAdem only: the review was not opened by DRS, or its cursor has no position |

`test/agent.test.mjs` reads the codes `diadem/report.vbs` raises and requires them to be exactly these.

Stepping:

- `by: "frame"`: `direction` is `previous`, `next`, `first`, or `last`.
  `previous` is the previous distinct written instant relative to the **shown frame**;
  `next` is strictly after the current packet/cursor. Tied written packets resolve to the
  last written packet, including first/last. No next/previous match returns `step-boundary`.
- `by: "marker"` or `"gap"`: `previous`/`next`; gaps use FC-INDEX `Gap`.
- `by: "dett"`: `previous`/`next`, with `eventType` (int32), `vi`, or both (AND).
- `by: "visa"`: `previous`/`next`, with finite nonnegative `minimumDurationS`.
  A match is **strictly greater** than the threshold.
- Initially event stepping is strictly before/after the cursor. Repeated event steps with
  the same filters visit tied rows in stable source order; reversing direction visits the
  preceding tied row. Setting/opening the cursor or editing markers clears this row selection.
  The stub caches one filtered index per step kind, replacing it when that kind's filter
  changes. A first lookup uses binary search; repeated steps advance directly through the
  index, without rescanning the trace or recalculating every VI HMAC.
- Cursor changes refresh markers and construct the next state before committing the position
  or tied-row selection. A malformed/unreadable marker sidecar cannot turn a failed move into
  a skipped target on retry. Successful marker refreshes still invalidate stale marker selections.

State:

- `instantS`, `ShownRow`, and `frame` (null or `row`, `frameIndex`, `instantS`, `image`,
  `ageMs`, `intervalS`, `arrivalTimed`). Image is a reference only; the stub never reads a PNG.
- `curves`: `{group,channel,unit,sampleInstantS,value,availability}` for the hardware channels
  selected by the existing Uniform helper. The stub reports the **last source sample at or before
  the cursor**, not an interpolated/UI-measured value. Before/after the sample span, or for a
  nonfinite sample, `value` is null and `availability` is `not-sampled`; otherwise `sampled`.
  An absent GPU/channel is not fabricated. Numeric values, units and sample instants remain clear.
- `E1`: `fromS`, `untilS` (null for the final unbounded window), `dettCount`, `visaCount`,
  `markerCount`, and the corresponding `dett`, `visa`, `markers` lists.
  DETT entries have row, instant, numeric event type, VI, event and details.
  VISA entries have row, instant, duration, call (including resource), type and status code.
  Marker entries have row, instant, id, kind and label.
- `markers`: all current marker selectors, including station markers.

The stub checks FC-INDEX against the shared exact-nanosecond correlation helper on open,
then uses binary packet lookup, `ShownRow`, counts and first rows for E1.
Earlier written ties own no window; the shown row owns `[instant,nextWrittenInstant)`.
Before the first written frame E1 is empty. No backward frame scan or whole-trace scan
is performed to find the shown frame/E1 window; materializing returned lists has its own cost.

## Station persistence and privacy

The input run is read-only. The existing station-root checks run before input access/writes;
agent/report outputs additionally reject escaping links, final symlinks and hard-linked files.
Special files, including POSIX FIFOs at log, salt, reveal, converted TDMS, station-marker and
marker-lock paths, are refused before opening them so a refused path cannot stall subsequent
CLI or MCP requests. Marker-lock contention still returns `busy` after the bounded wait;
non-regular lock files are never read, and foreign or unreadable locks are left in place.
A missing station-marker sidecar still means there are no station markers.
As with the converter, directory checks are path-based: the residual directory-swap race
of ADR-0008 / DRS#22 is not claimed fixed by this increment. Restrict station-root write access
to the operator. No permission/ACL changes to other folders or station policies are made.

The operator owns these files:

| Path under station root | Purpose |
| --- | --- |
| `.drs-agent-salt` | 32 random bytes, exclusively created once (mode 0600 where supported); never returned or logged |
| `.drs-agent-salt.lock` | Temporary owned lock serializing salt creation across sessions; a waiter that finds the complete 32-byte salt reads it without the lock; the same 2-second wait and ownership rules as marker edits |
| `run-<uuid>\agent\reveal.json` | Optional operator file, exactly `{"revealNames":true}` or `{"revealNames":false}` |
| `run-<uuid>\agent\commands.jsonl` | Append-only local command arguments, exit code, cause, evidence kind, redaction flag and elapsed milliseconds |
| `run-<uuid>\markers.station.json` | Existing station marker sidecar; add/remove share its existing lock and staged-write helpers |
| `run-<uuid>\reports\stub-<name>.json` | Explicit stub evidence, not rendered NI REPORT output; `<name>` is the name `diadem/report.vbs` gives its PDF |
| `run-<uuid>\reports\<name>.pdf` | DIAdem driver: the REPORT PDF that `diadem/report.vbs` published |

Default redaction replaces VI names, VISA call/resource strings, labels, ids, paths,
free-text event/details fields and unknown string/key content with
`h:` plus the first 12 lowercase hex digits of HMAC-SHA-256, keyed by that station's salt.
Known protocol fields, curve names/units, counts, rows, relative instants, durations and values stay
clear. Issued selector hashes remain usable without another layer of hashing.
MCP request ids are protocol correlation identifiers, echoed unchanged; do not put private data in them.

Only a **local operator**, outside either command surface, creates/edits the reveal file.
It is checked before every valid command, defaults off, and invalid/unreadable content refuses
the command. Reveal is per run, not inherited by another open. Remove the file or set false
to revoke it; earlier explicitly revealed logs/reports are not retroactively scrubbed.
Validation and execution failures remain redacted even when reveal is enabled.
Never delete/replace a salt merely to make an error disappear: it changes all selectors.

Logs are opened before driver execution. A write/close failure returns nonzero
`log-failed` with `outcomeUnknown: true`: a side effect might already have completed.
Before any safe station/run context exists, logging is impossible; the result explicitly
says `logged: false` and why. A failed open with a usable destination is logged in that
candidate run's agent directory, not in the previous run's revealed context. Later refusals
can keep using that safe audit destination without claiming a driver is open. Malformed requests
are logged as an opaque hash, not as untrusted property names or parser error text.
Latency is command processing time up to the append, not E6 picture/display latency.

State and marker-dependent commands re-read the sidecar, so another session's additions,
removals or sidecar deletion are visible without reopening. Changed content re-correlates
the merged markers at the preserved cursor and invalidates the cached marker step index
and tied-marker selection. Unchanged content does not rerun whole-trace correlation.
The stub **does not rewrite** the converted fixture or pretend to have reloaded DIAdem.
The real driver must reconvert/reload as ADR-0019 decision 4 requires, and add station markers
through `addStationMarker`, so it refuses a label DIAdem 2026 cannot read with the same `label-unreadable`.
Clip evidence contains one page record per written frame (including earlier written ties);
each page's causal state still identifies the last written tie. Neither report type changes
the cursor. Every document carries `evidence: "stub"`, `rendered: false`, `acceptance: false`.

### Stub report storage format

New cursor and clip documents use `schema: "diadem-reviewer-station/stub-report@2"`.
Unlike `@1`, the run-wide `markers` list occurs **once at document level**, not in every
`pages[].state`. Each page retains its full causal state otherwise, including all actual
`E1.dett`, `E1.visa` and `E1.markers` entries, counts, curves and frame information.
To reconstruct the ordinary state shape, combine a page's state with the document's
`markers`. Clip `fromS`/`untilS`, page ordering, inclusive endpoints and written ties are
unchanged. Cursor pages still contain `{state}`; clip pages contain `{frame,state}`.
Existing `@1` files are not rewritten. CLI/MCP schemas and returned report metadata are unchanged;
neither storage version is native NI REPORT evidence.

The producer creates clip pages lazily. The store redacts and serializes each shared marker
and each page separately, awaiting each write before requesting the next record. It never
builds a whole-report object/string or repeats run-wide marker metadata per frame. Additional
report buffering is linear in shared markers plus the largest page, not frames × run-wide
markers. The loaded TDMS and existing issued-hash registry still consume memory; a large
actual E1 window still costs memory, and tied pages retain their full E1.
A clip has at most 200 pages (`clip-too-long`), as in `diadem/report.vbs`. Metadata is returned only after writes,
ownership rechecks and close succeed. A failure removes the incomplete file only while its
identity and station boundary can still be verified; otherwise it may remain for operator
inspection. Secondary close or cleanup failures are retained with the original cause in an
aggregate error, preserving the primary error code and the normal redacted failure/logging
contract. The command still fails explicitly, without success-shaped report metadata: a failed write is
`report-failed`, an unsafe or changed reports folder or file `report-target`, as in `diadem/report.vbs`.

## FC-LAYOUT driver handoff

Implement the interface in [src/agent-driver.mjs](../src/agent-driver.mjs):

```js
new Agent({ driverFactory: () => new DiademDriver() })
```

The factory creates a fresh driver for each attempted open. `evidence` must be `"diadem"`.
Implement async `open(args, context)`, `cursorSet(args)`, `cursorStep(args)`, `state()`,
`markerAdd(args)`, `markerRemove(args)`, `reportCursor()` and `reportClip(args)` with the
data shapes above. `context` provides checked absolute `runDir`, `stationRoot`,
`stationRunDir`, `matches(raw, selector)` and `writeStubReport(kind, payload)`.
The latter takes `{base, markers, pages, fromS?, untilS?}` with the report name's base and iterable marker/page records;
page states omit their run-wide marker list as specified by `stub-report@2` above.
It is for stub JSON only; a DIAdem driver must perform and verify native report export,
not use it as an acceptance substitute. Throw on failures (an `AgentError` code or I/O error);
never print, return a success-shaped fallback, reveal names itself, or write to the input.

Use `main(argv, {agent})` in [src/agent-stdio.mjs](../src/agent-stdio.mjs) for **both**
transports. The shared agent owns schema validation, redaction, per-run reveal and auditing.
A real driver must preserve the causal/tie, station-marker and cursor-preserving report
semantics and use the approved DIAdem automation route. Laptop acceptance remains separate.

## DIAdem driver (FC-LAYOUT, #55)

[src/agent-diadem-driver.mjs](../src/agent-diadem-driver.mjs) implements the interface above with
`evidence: "diadem"`; `drs-agent --driver=diadem` and `drs-agent --mcp --driver=diadem` select it.
Run it from the station's checkout, on the Windows station with the licensed DIAdem 2026 (ADR-0009). Success says
`done (DIAdem driver; acceptance is separate)`: a driver result is not an FC-AT verdict.

- **Route (DRS-REQ-018).** `open` with no DRS Review in DIAdem runs `tools\open-review.ps1 -RunFolder <run>
  -StationRoot <root>`, the production entry: it converts the run, opens the review and holds the launch mutex.
  Its exit codes become `diadem-failed` (1 station, 8 layout not confirmed), `bad-run-folder` (2 not a local
  folder, 4 not a convertible finished run), `root-in-run` (3), `diadem-unavailable` (5, 6) and `diadem-busy`
  (7, including a DIAdem whose Data Portal is not empty). Every other call goes to one long-lived
  `tools\diadem-agent.ps1` child: 64-bit PowerShell, `DIAdem.ToCommand` through `tools\drs-entry.ps1`, and
  `ScriptStart` of `diadem\agent-bridge.vbs`, which runs the open review's own user commands
  (`DrsSetCursor`, `DrsStepFrame`, `DrsStepMarker`, `DrsStepGap`, `DrsStepDett`, `DrsStepVisa`,
  `DrsAddStationMarker`, `DrsRemoveStationMarker`). Before its first DIAdem contact the child runs the support
  preflight of `tools\open-review.ps1` (DRS-REQ-019, `diadem-support.json` through `tools\drs-entry.mjs`): no
  registered 64-bit DIAdem, or one that a release `diadem-support.json` does not list, is `diadem-unavailable`
  without contacting DIAdem. The child holds the launch mutex for each call, never starts
  DIAdem (no DIAdem is `absent`), refuses more than one DIAdem or a locked interface with `diadem-busy`, and never
  saves or closes anything. Text crosses as hex of its UTF-16 code units (a surrogate pair as its two units) and
  instants as their IEEE 754 bits, so values are exact.
- **What it checks.** After every command the bridge reads what VIEW shows: the review's `run.tdms`, the caption's
  shown row, that the caption finished at the cursor, the picture's file name, each group's row count, and the
  FC-INDEX counts and first rows at the shown frame. The driver checks them against `run.tdms` as DIAdem loaded it
  and returns that file's state at DIAdem's own cursor; a disagreement is `diadem-mismatch`, never repaired.
  A step's row must be in its group, at the cursor, match its filter and lie in its direction; a boundary
  (`step-boundary`) leaves the cursor where it was. A DETT `vi` selector is resolved to the run's raw VI first; one
  that names no VI of the run is a boundary without calling DIAdem.
- **Opening.** An open review of the same run is reused; one of another run, or a sheet other than the DRS
  Review, is `not-review-layout`, as is any later command once DIAdem no longer shows the run's review.
  Without `instantS` or `markerId`, `open` sets the cursor to the default instant 0, as the stub does; like every
  cursor set, this clears the review's step selection, so a tied-marker step does not carry over. P6: with one of
  them the cursor is set there. The cursor must read back exactly.
- **Station markers (ADR-0008).** `marker.add` and `marker.remove` run the review's own edit, which writes only
  the station sidecar through `tools\station-marker.mjs`, converts the run again and reopens the review at the
  cursor. Labels DIAdem cannot read are refused (`label-unreadable`) and ids that are not one station marker
  (`station-marker-not-found`) before DIAdem is called. Every command first checks that the sidecar's station
  markers are the ones of the `run.tdms` that DIAdem shows: the same ids, and each time to the nanosecond (the
  converter and the check share `t0 + round(instantMs × 10⁶)` ns, and a TDMS timestamp round-trips its nanoseconds
  exactly), in the same row order: by time, ties in sidecar order, as the converter orders them. A sidecar changed
  outside the review, even a marker moved by 500 ns or two markers at one instant swapped, is `review-stale`; `cursor.set`
  and `cursor.step` refuse it before resolving a selector or calling DIAdem, so the cursor and the step selection
  stay as they were. Capture and DETT markers are read-only. The run folder is never written.
- **REPORT.** `report.cursor` and `report.clip` run `DrsReportCursor` and `DrsReportClip` of `diadem\report.vbs`
  (slice B1, E5 and P7) in the review through the bridge. B1 renders the pages in DIAdem REPORT and publishes one PDF
  in the station run's `reports` folder; the result is its full `path` (redacted like every path), `pageCount`,
  `rendered: true`, `acceptance: false` and B1's `elapsedMs`. The driver resolves the clip's selectors to Markers
  rows as the stub does and sends a selector that names no marker as row 0, so B1 refuses it. Each
  `[DRS-REPORT:<code>]` refusal of B1 is an `AgentError` with that code and B1's message (redacted into `detail`);
  the bridge finds the marker anywhere in the error text and drops the words DIAdem puts before an error raised in a
  registered user command;
  a refusal code that is not B1's is `diadem-failed`. After the report the driver checks the readout, that the
  cursor did not move, and that the PDF exists in the station run's `reports` folder; otherwise `diadem-mismatch`.
  The stub report is never used for them.
- **No fallback.** Off Windows, without a registered 64-bit `DIAdem.ToCommand`, or where PowerShell cannot start,
  every command fails with `diadem-unavailable`; the stub is never used instead. The driver prints and logs
  nothing; the shared agent audits each command as for the stub. `drs-agent` loads the driver module only for
  `--driver=diadem`.
- **Deadlines.** Every automation call has a deadline: 120 s for each call of `open` (including
  `tools\open-review.ps1`), 600 s for a `report.clip` (200 pages measured at about 5 min), and 60 s
  for every other call, `report.cursor` included. Past it the command fails with `diadem-timeout`, the PowerShell child is killed and the next
  call starts a new one. DIAdem may still run the stopped command, so the driver's automation remembers it: after a
  call or an `open` killed at its deadline, or an agent child that ended with a request unanswered or answered it with a line that is not JSON, the next call or
  `open` is refused once with `diadem-busy` before anything is spawned or written, so the user inspects DIAdem; the call
  after it proceeds. That is one refusal however many calls stopped before it. A spawn that never started, an idle
  child's exit or an answered error sets nothing. Malformed or unsolicited output puts the child out of step, so it is
  dropped and killed (busy once only if a request was in flight). One `diademDriverFactory` shares its automation across the review
  sessions it creates, so the refusal survives a new session, but not a restart of the Node.js process: after a
  restart, inspecting DIAdem is the operator's responsibility. `tools\diadem-agent.ps1` also refuses an abandoned launch
  mutex once ("A previous DRS launch or agent call stopped unexpectedly. Inspect DIAdem before retrying; no command
  was sent."), as `tools\open-review.ps1` does, but that is a secondary check: Windows destroys a named mutex when its
  last handle closes, so a killed child that held the only handle leaves nothing abandoned.

| Code | Cause |
| --- | --- |
| `diadem-unavailable` | no 64-bit DIAdem automation on this host |
| `diadem-busy` | another DIAdem, a launch in progress, a locked interface, or the first call after a stopped one |
| `diadem-failed` | the automation or a review command failed; see the DIAdem window |
| `diadem-timeout` | an automation call outlived its deadline; the child was stopped and the next call is refused once as `diadem-busy` |
| `not-review-layout` | DIAdem does not show this run's DRS Review |
| `diadem-mismatch` | VIEW's cursor, picture or E1 counts disagree with `run.tdms` |
| `review-stale` | the station sidecar changed outside the open review |

The report codes of `diadem/report.vbs` are listed with the commands above.

E4's two-run comparison (`tools\open-review.ps1 -CompareRunFolder`, ADR-0019 decision 7, #86) is not an E7
command. While a review compares two runs, the driver moves run A's cursor and reads run A's state; a station
marker edit is refused, with the review's message naming the comparison.

## Host-free validation and baseline addition

`test/agent.test.mjs` checks known answers, RFC 4231 HMAC output, privacy including errors,
operator reveal/revoke, marker boundaries, station I/O failures and unchanged input bytes.
It checks the stub's reports against `diadem/report.vbs`: names and `-N` suffixes, page rows, `#N` selectors
and every refusal, with its codes equal to those `report.vbs` raises. Its synthetic 200-page clip over 2,048 markers
(and a 2,048-frame clip refused as `clip-too-long` before any page) runs the real producer and store in a
64 MiB-heap Node child, with an allocation-sensitive marker-copy guard that stops the old
amplification before heap exhaustion; it checks every output page, trace and marker.
Regressions also check lazy page protection, awaited writes, write/close failures and
ownership-safe cleanup when a report path has been replaced or renamed away, also a reports folder replaced by a file (`report-target`).
`test/agent-stdio.test.mjs` checks real Node CLI/MCP subprocesses, protocol-only stdout,
same-command parity, malformed/oversized input and transport failures.
`test/agent-diadem-driver.test.mjs` runs the DIAdem driver against a scripted fake of the automation route that
records every call: P6, every step kind and direction against the stub's answers, station marker edits in the
sidecar only, refusals (no DIAdem, each `tools\open-review.ps1` exit code, automation failure, another sheet or run, mismatch,
stale sidecar including a 500 ns move or two tied markers swapped and before any cursor call, unknown id,
unreadable label), the REPORT wiring (B1's result, the clip's
rows and deadline, every B1 refusal code and message, a moved cursor or a PDF outside `reports`), exact marker nanoseconds through
converter, `run.tdms` and reader, deadlines and the one `diadem-busy` refusal after a timeout or a lost child (also
in a second session of the same factory, not after an idle exit), a superseded child's late exit or line, UTF-16 code units in the hex
transport, the PowerShell child protocol and `--driver` selection, with unchanged run folder bytes. On Windows it
also runs the real `tools\diadem-agent.ps1` on the DIAdem stand-ins: one JSON line per request, exact doubles,
`absent`, `diadem-busy`, an abandoned mutex refused once as `diadem-busy` without DIAdem contact before the next call proceeds, a child killed at its deadline as the mutex's only holder followed by one `diadem-busy` refusal without contact and then a run, and the support preflight refusing without DIAdem contact.
On Windows, `test/review-steps.test.mjs` also runs `diadem/agent-bridge.vbs` on the VBScript stand-ins of
`test/review-steps.wsf`: every step kind lands where the stub's does, the readout matches run.tdms, and each refusal
carries its agent error code.
Only the existing synthetic generator is used; no operator/customer captures are read.

**Exact A7 addition:** `test/approvals/agent-stub-transcript.approved.json`, produced by
`test/agent-approvals.test.mjs`: all eight commands and all step kinds, known FC-INDEX ties,
redacted state/arguments, station edits, non-rendered report metadata and one invalid command. Its two report
paths show the deterministic `stub-<name>.json` names of `diadem/report.vbs` (before B1 they were random).
The synthetic-only test salt/id generator is deterministic; production uses random values.
Only the two open path fields and generated report path fields receive the ADR-0020
`<work>`, `<station>` and `run-<uuid>` placeholders. No arbitrary strings/whole-output regex
are masked. Latencies are asserted in tests, not normalized into an approval.

Read the **entire** `.received.json` before deliberate local promotion:
`npm run approve -- agent-stub-transcript`. Tests never update approved files.
No A1–A6 baseline is changed, no received/capture/log/report file is committed, and
an A7 match does not mark DRS-REQ-023 or laptop acceptance passed.

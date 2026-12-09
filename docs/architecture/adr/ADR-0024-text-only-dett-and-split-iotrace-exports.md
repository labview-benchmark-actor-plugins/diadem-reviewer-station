# ADR-0024: Read text-only DETT and split NI I/O Trace exports

- Status: Proposed
- Date: 2026-12-08
- Traces to: DRS-REQ-009, DRS-REQ-024, DRS-REQ-029

## Context

LBA 3.1.0's planned Windows manual workflow collects `dett.txt` and the base plus
numbered NI I/O Trace XML files from `%USERPROFILE%\NITraces` after Stop, then
copies them unchanged into the finished run. It does not collect a DETT `.det`
or a binary NI I/O Trace capture. DRS v0.2.0 rejects a lone `.txt` and more
than one XML file, so a successful copy alone does not make the run reviewable.

Both text formats contain local times of day without dates or UTC offsets.
DETT's `.det` can establish the offset and validate the text rows, but it is
absent from this workflow. The review machine's current time zone and the
files' modification times are not evidence of the capture-time offset.

## Decision

1. **Capture-time offset.** LBA 3.1.0 records `meta.utcOffsetMinutes` and
   `meta.stopUtcOffsetMinutes` in `capture.json`, as integer minutes east of
   UTC at capture start and stop. DRS validates their range, requires both
   fields or neither, and uses the start offset for local-time traces. If the
   two offsets differ, DRS refuses to date local trace times: a single offset
   cannot represent a trace crossing that change. A run without this metadata
   may use a DETT pair or an explicit `--utc-offset`; DRS never consults the
   current process time zone. Capture and explicit offsets must agree exactly,
   even for runs with no traces or only binary DETT;
   only comparison with a pair-derived offset is modulo 24 hours. The checker's
   expected offset validates evidence but cannot supply missing dating metadata.
2. **DETT text-only source.** A `.txt` without `.det` is parsed as DETT's
   default seven-column, tab-separated export, with absolute time-of-day rows.
   The rows are dated relative to capture start using the selected UTC offset.
   `DettEvents` marks `source_format` as `text-only` and `overflow_status` as
   `unknown`; it omits `isOverflowed`, `startIndex` and `messageCount`. Text
   fields such as VI, event, details, thread and CPU are kept when present;
   unavailable numeric fields use the review's unknown sentinel. Malformed
   rows, excess records, missing offset and ambiguous spans are refused.
   A first row within 1 µs of midnight is also refused with
   `dett-text-relative-ambiguous`: it could be the zero origin of a relative
   export, even when its dated rows overlap a near-midnight capture. Numeric
   capture or explicit offsets establish a time zone, not an absolute origin;
   they cannot waive this text-only refusal. Supply the matching `.det` and
   absolute-time `.txt` pair, or record/export again with an unambiguous
   absolute start time. Existing paired-DETT validation is unchanged.
3. **NI I/O Trace XML split set.** One XML file is unchanged. Multiple XML
   files are accepted only as one unsuffixed base followed by contiguous
   six-digit parts, `<base>.000001.xml`, `<base>.000002.xml`, and so on. Each
   file is parsed as its own XML document. Calls are concatenated in numeric
   file order and record order; identical calls at boundaries remain distinct.
   A missing base, gap, competing base or invalid member is refused, and so
   are a member whose times mix the period and the comma before their
   fractions (`bad-export`) and members that each use one but not the same one
   (`split-traces`) (ADR-0014, amendment 3). CSV is still used only when there
   is no XML set; `.nitrace` remains unread.
4. **Bounded aggregate input.** The combined XML byte count is checked before
   parsing and may not exceed 256 MiB. The existing per-file bounded reader
   remains in force. Conversion and the read-only trace check call the same
   discovery, ordering, parsing and dating logic.
5. **Collector boundary.** DRS reads only the copy under the finished run.
   LBA waits for the operator to confirm that both NI writers have stopped,
   verifies and publishes the full source set after Stop, and does not change
   the writer's split-size setting. A copied set certifies bytes, not trace
   coverage or a passing review.

## Consequences

- Historical manually copied runs can be recognized by their files without a
  collector receipt.
- Text-only DETT preserves readable event context but cannot establish binary
  overflow, start index or message count; the TDMS says so explicitly.
- `absent_inputs` still reports the missing `dett-det`. Review and report use
  `source_format` to keep text-only events visible. Without numeric event types,
  run-close comparison and DETT user-event markers cannot be inferred; use
  capture or station markers instead.
- Split XML parts retain their original bytes and are not concatenated into a
  synthetic document. Gaps and aggregate oversize inputs fail closed.
- A capture whose local-time traces cross a UTC-offset change is not dated
  from a single offset; LBA records both capture endpoints for this check.
- LBA's collector and VMware/native acceptance remain separate follow-up work;
  synthetic and stand-in tests do not establish native acceptance.

## Alternatives

- **Require a DETT `.det`.** Rejected: the 3.1.0 collection contract contains
  only `dett.txt`; fabricating a binary trace would misrepresent the source.
- **Select one XML file or concatenate XML text.** Rejected: selecting loses
  calls, while concatenation does not form one valid XML document and can
  alter ordering or boundary duplicates.
- **Use the review machine's current time zone.** Rejected: it may differ from
  the capture host's offset and cannot reliably date local times.

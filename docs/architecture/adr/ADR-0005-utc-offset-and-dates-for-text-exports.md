# ADR-0005: Derive the UTC offset and the date of text-export times

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-008

## Context

Two exports carry only a time of day, with no date and no offset:
- The DETT text export. DETT writes its time column in the format chosen on
  the General page of its Options dialog box. That page offers absolute and
  relative time and a set of format codes (NI DETT manual:
  `lvdett-api-ref/dialog-boxes_general-page-options-dialog-box.html`,
  "General Page (Options Dialog Box)"). In the operator's canonical capture
  run-a79502ec the format is an absolute time of day with seven decimal places.
- The NI I/O Trace XML and CSV exports. NI documents a call's start time as
  hours, minutes, seconds and milliseconds, with no date and no time zone (NI
  I/O Trace help: `iotrace.chm/SelectingColumnHeaders.html`, "Selecting Column
  Headers"). In run-a79502ec the exports write a time of day with four
  decimals (0.1 ms). That they are local time is an assumption (ADR-0004, Not
  verified).

LBA records no UTC offset in a run folder. A search of `capture.json`,
`capture-meta.json` and the samplers' records at `ext-v2.0.1` finds no offset
or time-zone field. The GPU sampler converts a local timestamp with the host's
time zone at sampling time (`ext-v2.0.1:src/gpuSamples.ts:117-127`), and keeps
no record of it.

The `.det` holds UTC; its text export holds the same events in local time
(ADR-0003). The pair therefore states the offset that was in force when the
export was made, row by row.

## Decision

1. **Offset from the DETT pair.** For each joined row, the offset is the
   export's time of day minus the `.det` time of day in UTC, wrapped into
   (-12 h, +14 h] and rounded to whole minutes. All rows must give the same
   offset. If they do not, for example across a change to or from daylight
   saving time, the converter refuses the run and names the first row where
   the offset changes. An offset in (+12 h, +14 h] is a whole day from one in
   (-12 h, -10 h], and the pair cannot tell them apart; see the amendment.
2. **Explicit offset otherwise.** Without a `.det` and `.txt` pair, the operator
   passes `--utc-offset <+hh:mm>`. The converter never uses the converting
   machine's time zone: the run may have been recorded elsewhere or in another
   season.
3. **Record the source.** The root properties `utc_offset_minutes` and
   `utc_offset_source` (`dett-pair` or `operator`) say which rule applied. A
   given `--utc-offset` that disagrees with the DETT pair is refused; see the
   amendment.
4. **Date.** A local time of day takes the date that puts it within 12 hours
   of `T0` in local time. An export whose times span more than 12 hours is
   refused, because its dates would be ambiguous.
5. **Relative DETT times.** A DETT export in relative time is refused for
   timing. ADR-0014 names the absolute format as the convention.

## Amendment 1 (2026-12-05): the ambiguous offset band, relative exports and call ends

Raised by the review of #21 (#12). The interval (-12 h, +14 h] of decision 1
is 26 hours long, so a time-of-day difference in (+12 h, +14 h] fits two
offsets a whole day apart: one in (+12 h, +14 h] and one in (-12 h, -10 h].
The operator decided to fail closed:

1. **Ambiguous pair offset.** A pair-derived offset in (+12:00, +14:00] is
   refused with the code `utc-offset-ambiguous`, unless `--utc-offset` is
   given. The refusal names both candidates and `--utc-offset`.
2. **Operator's offset with a pair.** A given `--utc-offset` must agree with
   the pair's offset modulo 24 hours, within the join's residual of 1 µs;
   otherwise the run is refused with the code `utc-offset-mismatch`. When it
   agrees, the converter stores the operator's value, with
   `utc_offset_source` `operator`.
3. Pair offsets outside the band are unchanged: they lie in (-10:00, +12:00]
   and are stored with the source `dett-pair`. +12:00 stays out of the band
   although it is a whole day from -12:00: no inhabited zone uses UTC-12:00
   (only Baker and Howland islands), while +12:00 covers New Zealand standard
   time and Fiji, so refusing it would refuse real runs; a run recorded at
   -12:00 needs `--utc-offset -12:00`.
4. **A first row at midnight.** A DETT export in relative time, written as a
   clock, starts at 00:00:00; if the first event is at a whole offset from
   midnight UTC, such as 12:00 UTC, every row joins with no residual and the
   export passes as absolute. So when the first joined row is within the 1 µs
   residual of 00:00:00.000000, the pair is refused with the code
   `dett-text-relative-ambiguous` unless `--utc-offset` is given; when it is,
   decision 2 of this amendment confirms the pair.
5. **Call ends in the span.** Decision 4's 12-hour span includes each NI I/O
   Trace call's end as well as its start: the XML's output time, and the
   CSV's start time plus its call duration. The end is dated from its start.
6. **Chronological dating of I/O Trace calls.** Dating each call alone can
   hide a long export: with `T0` at 00:00, calls at 09:00 and 22:00 would be
   dated +9 h and -2 h, an 11-hour span, and the second a day early. The
   calls are in the order recorded, so the span is measured first on their
   times of day in that order, each start against the latest start before
   it. A start more than 12 hours after it on the same day is a step back
   across midnight (00:00:00.5 then 23:59:59.8 is 0.7 s back); one exactly 12
   hours after it stays ahead. A start more than 12 hours before it has
   crossed midnight and is a day later. A start at most 1 s before it (the out-of-order tolerance,
   `OUT_OF_ORDER_TOLERANCE_NS`) is a call out of order. A step back of more
   than 1 s and at most 12 hours is refused with `time-span`, naming both
   calls: with only times of day, a step back of `b` is either a call out of
   order or one `24 h - b` later, 12 hours or more, and the converter cannot
   tell which (with `T0` at 13:00, calls at 13:00 and 01:30 may be 12.5 hours
   apart). Each call's end follows its start, wrapping midnight, so an end
   before its start makes the call last the rest of the day. Each call's end
   is included, and a span over 12 hours is refused
   with `time-span`. Only then does the first call take the date that puts it
   within 12 hours of `T0` in local time; the others keep their distance from
   it. The DETT export needs no such rule: its rows are dated by the `.det`'s
   UTC times, whose span is checked directly.

## Consequences

- The offset rests on the operator's own data, not on the laptop's settings at
  conversion time.
- The I/O Trace times use the same offset as DETT. That assumes both tools ran
  on the same host in the same session (ADR-0014), and that I/O Trace writes
  local time, which is not verified (ADR-0004).
- A run longer than 12 hours of text-export times cannot be converted until
  the rule is extended. LBA's capture length makes that unlikely, and the
  refusal says why.

## Alternatives

- **The converting machine's time zone.** Rejected: wrong for a run recorded in
  another season or on another host, and silent when wrong.
- **The GPU sampler as a witness.** Rejected: `gpu.jsonl` stores the converted
  Unix time only, not the local timestamp, so it holds no offset.
- **Asking the operator always.** Rejected as the default: the DETT pair
  answers the question exactly and the operator's input can be wrong.

## Proposed amendment 2 (2026-12-08): capture-time UTC offset metadata

Raised by DRS-REQ-029 and the LBA 3.1.0 trace-inbox proposal. This amendment
supersedes decision 2's operator-only fallback for captures whose LBA metadata
records the capture-time offset.

1. LBA records integer minutes east of UTC in `capture.json` as
   `meta.utcOffsetMinutes` at capture start and
   `meta.stopUtcOffsetMinutes` at Stop. DRS uses the start offset for local-time
   DETT and NI I/O Trace exports, and refuses metadata containing only one of
   the two fields. An explicit `--utc-offset` must agree with capture metadata
   when present.
2. If the start and stop offsets differ, DRS refuses to date local trace times
   from one offset. A trace crossing a daylight-saving transition needs a
   time-zone-aware per-event basis, which this export format does not provide.
3. Older captures without these fields retain decision 1's DETT-pair offset
   and decision 2's explicit `--utc-offset` fallback. DRS never uses the
   converter's current time zone.
4. A text-only DETT export starting within 1 µs of midnight remains ambiguous
   between absolute and relative time, even with numeric capture or explicit
   offsets. Both conversion and checking refuse it with
   `dett-text-relative-ambiguous`; the existing paired-DETT rules are unchanged.

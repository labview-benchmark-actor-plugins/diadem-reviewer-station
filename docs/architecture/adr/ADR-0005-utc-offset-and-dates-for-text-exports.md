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
   the offset changes.
2. **Explicit offset otherwise.** Without a `.det` and `.txt` pair, the operator
   passes `--utc-offset <+hh:mm>`. The converter never uses the converting
   machine's time zone: the run may have been recorded elsewhere or in another
   season.
3. **Record the source.** The root properties `utc_offset_minutes` and
   `utc_offset_source` (`dett-pair` or `operator`) say which rule applied. A
   given `--utc-offset` that disagrees with the DETT pair is refused.
4. **Date.** A local time of day takes the date that puts it within 12 hours
   of `T0` in local time. An export whose times span more than 12 hours is
   refused, because its dates would be ambiguous.
5. **Relative DETT times.** A DETT export in relative time is refused for
   timing. ADR-0014 names the absolute format as the convention.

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

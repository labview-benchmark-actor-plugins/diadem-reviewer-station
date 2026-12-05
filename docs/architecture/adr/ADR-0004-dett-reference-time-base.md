# ADR-0004: Use the DETT clock as the reference time base

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-007, DRS-REQ-013

## Context

The operator declared the DETT timings canonical. Each input stamps time
differently:

| Input | Stamp | Clock | Source |
| --- | --- | --- | --- |
| DETT `.det` | `TimeStamp`, decimal seconds since 1904-01-01 UTC, read exactly | the host's system clock | `ext-v2.0.1:experiments/dett-timing/dett-events.mjs:5-7`, `ext-v2.0.1:experiments/dett-timing/crosscheck.mjs:6` |
| DETT `.txt` | local time of day | the same events, shown in local time | ADR-0003 |
| Frames | `epochMs`, Unix ms: when ffmpeg grabbed the frame (`frameClock` `recorder`), or when it reached LBA (`arrival`) | the host's wall clock; arrival times come from a monotonic clock anchored to it at the start | `ext-v2.0.1:src/captureRing.ts:178-188`, `ext-v2.0.1:src/captureRing.ts:210-213`, `ext-v2.0.1:docs/requirements/srs.md:4286-4307` |
| `capture.json` `startMs` | the first frame's time, which is its PNG's mtime | the same as the frames | `ext-v2.0.1:src/captureAssemble.ts:96-104`, `ext-v2.0.1:src/captureAssemble.ts:122` |
| Markers | `instantMs`, ms after the first frame | relative to `startMs` | `ext-v2.0.1:src/captureMarkers.ts:58-61` |
| `resources.jsonl` | `ms`, Unix ms, taken after the sample's reads | the host's wall clock | `ext-v2.0.1:src/capturePlatform.ts:369-384` |
| `gpu.jsonl` | `ms`, from nvidia-smi's local timestamp, parsed in the host's time zone | the host's wall clock, to 1 ms | `ext-v2.0.1:src/gpuSamples.ts:117-127` |
| NI I/O Trace | the call's start time, as hours, minutes, seconds and milliseconds; the exports of run-a79502ec write a time of day with four decimals (0.1 ms) | NI names no clock and no time zone; assumed the host's local time (see Not verified) | NI I/O Trace help: `iotrace.chm/SelectingColumnHeaders.html` ("Selecting Column Headers"); the format of run-a79502ec's exports (ADR-0015) |

LBA's own DETT cross-check already treats a frame's time (`startMs + tMs`) and
a DETT `TimeStamp` as readings of one clock
(`ext-v2.0.1:experiments/dett-timing/crosscheck.mjs:6`).

## Decision

1. **Reference.** The DETT `TimeStamp` is the reference. Every other input is
   mapped onto it.
2. **Anchor.** All inputs that carry Unix time read the same host clock as
   DETT, so they map with offset zero. The station fits no offset between
   clocks. LBA's `crosscheck.mjs` is the tool that measures whether frames and
   DETT events agree; the station reports its verdict and does not correct for
   it.
3. **Origin.** `T0` is `capture.json` `startMs`, the first frame's time. Every
   group's `Time_s` is float64 seconds after `T0`, computed as
   `Number(instantNs - T0ns) / 1e9`, where `T0ns` is `T0` in integer
   nanoseconds and `instantNs` is the row's integer nanoseconds:
   - DETT and I/O Trace: from the exact microseconds;
   - frames, resources and GPU: `epochMs` rounded to the nearest nanosecond;
   - markers: `T0` plus `instantMs` rounded to the nearest nanosecond;
   - text-export rows: their instant after ADR-0005, as above.

   Amended by ADR-0019, decision 3. Before, frames, resources, GPU and markers
   divided milliseconds by 1000; the converter keeps that until FC-INDEX lands.
4. **No resampling of stamps.** The station stores each stamp as recorded. It
   does not shift samples to correct the known delays below. It records them
   as properties so that a reviewer reads them next to the curve.

| Residual | What the station records |
| --- | --- |
| GPU utilization reports compute about 0.45 s late on Windows (`ext-v2.0.1:src/gpuSamples.ts:69-76`) | `Gpu` group property `utilization_lag_s` |
| A resource sample is stamped after its reads finish, sub-millisecond on the current sampler (`ext-v2.0.1:src/capturePlatform.ts:349-352`) | none: below the curve's resolution |
| `arrival` frames are timed some frames after their grab (`ext-v2.0.1:src/capturePlatform.ts:20-25`) | root property `frame_clock`; a `Frames` channel `ArrivalTimed`, by the rule below |
| The latency between an event and its DETT or I/O Trace stamp | none: NI documents neither |
| The I/O Trace's clock | `VisaCalls` group property `clock_assumed` = `host-local` |

`ArrivalTimed` follows `capture.json` `meta`
(`ext-v2.0.1:src/extension.ts:1885-1890`,
`ext-v2.0.1:docs/requirements/srs.md:4303-4306`):
- `frameClock` `arrival` with no `frameClockFallbackFrame`: LBA had no grab
  times from the start, so 1 for every frame;
- `frameClock` `arrival` with `frameClockFallbackFrame` = N: 0 for
  `FrameIndex` below N and 1 from N on; LBA numbers frames from 1, as N does
  (`ext-v2.0.1:src/captureRing.ts:312-316`);
- `recorder` or `recording`: 0 for every frame.

## Consequences

- One cursor position on `Time_s` is one instant for every group, to within
  the residuals above.
- The origin is a frame, so the first frame sits at 0 and markers keep the
  numbers LBA shows. DETT events before the first frame get negative times.
- Absolute time is one property away: `t0_utc` and `t0_unix_ms` on the root.
  DIAdem can turn a numeric channel into a time channel when a reviewer wants
  clock times on the axis (DIAdem help:
  `DlgMaths/calc_basis_dlg/DlgChnNumericToTime_Dialog.htm`, "Numeric Channels
  <-> Time Channels").
- A capture whose host clock stepped during the run (a time sync) is not
  detected by the station. LBA's cross-check is where such a step shows up.
- Not verified: that NI I/O Trace times are the host's local time of day, and
  that they resolve 0.1 ms. NI's help gives only hours to milliseconds and no
  time zone. Both rest on the format of run-a79502ec's exports (a time of day
  with four decimals, no date and no zone) and on I/O Trace running on the
  DETT host (ADR-0014). A run with a DETT user event logged just before a
  known VISA call would test both; an I/O Trace that sits a whole UTC offset
  away from DETT would show the times are not local.

## Alternatives

- **DIAdem absolute time channels as X.** Rejected: DIAdem stores absolute
  times at a coarser resolution unless a setting is changed before loading
  (DIAdem help: `VarOff/ApplicationTimebaseHighResolution.htm`), and seconds
  after `T0` are what the S&V analyses take as `t0` and `dt` (ADR-0010).
- **The first DETT event as the origin.** Rejected: the DETT trace may start
  after the first frame (ADR-0014), and markers would no longer read as LBA
  shows them.
- **A fitted offset per input.** Rejected: the inputs share one clock, and a fit
  would hide a real disagreement that the cross-check should report.

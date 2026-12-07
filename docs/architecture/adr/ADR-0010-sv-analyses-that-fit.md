# ADR-0010: Apply the sound and vibration analyses that the sample rates support

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-011, DRS-REQ-012

## Context

The station's agent is an expert on the NI Sound and Vibration Toolkit (S&V).
Its analyses assume a signal sampled uniformly, as a waveform with a start time
and a sample interval (NI S&V manual:
`labview-sound-and-vibration-toolkit/time-continuity.html`, "Time
Continuity"). The rate must be at least 2.56 times the highest frequency of
interest (`labview-sound-and-vibration-toolkit/sampling-rate.html`, "Sampling
Rate"). DIAdem's FFT also needs an equidistant, increasing time channel
(DIAdem help: `ComOff/ChnFFT2.htm`).

LBA's signals are not uniform:

| Signal | How LBA samples it | Nominal rate | Usable band (rate / 2.56) |
| --- | --- | --- | --- |
| Resources, Windows | a sample, then a sleep of what is left of 100 ms; a slow read stretches the period | 10 Hz or less | up to 3.9 Hz |
| Resources, Linux | a read, then `sleep 0.1` | below 10 Hz | below 3.9 Hz |
| GPU | one `nvidia-smi` call every 100 ms, or at once when a call took longer | 10 Hz or less | up to 3.9 Hz, smoothed |
| Frames | at most `captureMaxFps` frames per second, default 12, minimum 1 | 12 Hz by default | 4.7 Hz by default |
| Image TDMS | at most one picture per second | 1 Hz or less | none useful |
| DETT events | single events, read to 1 µs | not sampled | after 1 ms binning: 390 Hz |
| NI I/O Trace calls | single calls; NI documents milliseconds, run-a79502ec's exports write 0.1 ms (ADR-0004, Not verified) | not sampled | after 1 ms binning: 390 Hz |

Sources: `ext-v2.0.1:src/capturePlatform.ts:369-384`,
`ext-v2.0.1:src/capturePlatform.ts:312-313`,
`ext-v2.0.1:src/gpuSamples.ts:41`, `ext-v2.0.1:src/gpuSamples.ts:239-245`,
`ext-v2.0.1:src/gpuSamples.ts:307`, `ext-v2.0.1:src/capturePlatform.ts:31-44`,
`ext-v2.0.1:src/captureTdms.ts:1-8`,
`ext-v2.0.1:experiments/dett-timing/dett-events.mjs:36-56`, ADR-0004. GPU
utilization reports compute about 0.18 to 0.45 s late
(`ext-v2.0.1:src/gpuSamples.ts:69-76`), so it also blurs fast changes.

## Decision

1. **Uniform copies.** The converter writes a `Uniform` group:
   - the CPU, RAM, disk and GPU curves on a 0.1 s grid, by linear
     interpolation; a grid point in a gap of more than 0.5 s between samples
     is NaN;
   - DETT event counts and NI I/O Trace call counts in 1 ms bins, one channel
     for all events and one per DETT event type;
   - each channel with `wf_start_time` (the first point's instant in UTC),
     `wf_start_offset` 0, `wf_increment` and `wf_samples`, so DIAdem and
     LabVIEW read it as a waveform (DIAdem help:
     `Genshell/genshell/GenShell_Waveforms.htm`, "Waveform channels and
     xy-channels"), and `drs_t0_offset_s`, the first point's `Time_s`;
   Both grids start at the same instant, a multiple of 0.1 s, so 100 bins sum
   to one point of the 0.1 s grid. The raw samples stay in their own groups.

   NI defines `wf_start_time` as the time at which the waveform was acquired
   and `wf_start_offset` as the first x value of data that is not in the time
   domain, such as a spectrum
   ([TDMS File Format Internal Structure](https://www.ni.com/en/support/documentation/supplemental/07/tdms-file-format-internal-structure.html),
   "Predefined Properties"). A reader places point k at
   `wf_start_time + wf_start_offset + k * wf_increment`; npTDMS 1.14.0's
   `TdmsChannel.time_track(absolute_time=True)` computes exactly that. So
   `wf_start_offset` is 0 and `wf_start_time` alone carries the start, which
   is right for npTDMS, LabVIEW, DIAdem and Measurement Data Viewer, which
   reads `wf_start_time` alone (ADR-0012). The start on `Time_s` stays
   available as `drs_t0_offset_s` on each channel and on the group (#14; an
   earlier text of this decision put it in `wf_start_offset`, which such a
   reader would add a second time).
2. **The analyses.** The station offers these, and only on the signals named:

| Analysis | Signal | What it reveals | Where it runs | Source |
| --- | --- | --- | --- | --- |
| Averaged power spectrum (Welch) | 0.1 s curves; 1 ms event counts | a periodic load: a timer loop, a polling period, a periodic flush | DIAdem FFT with averaging; LabVIEW with ASPT | NI ASPT manual: `labview-advanced-signal-processing-toolkit/the-welch-method.html`; DIAdem help: `GenMaths/GenMaths/Calc_FFT.htm` |
| STFT versus time, spectral map | the same | when a period starts, stops or drifts, for example a loop that slows as memory grows | LabVIEW with S&V; DIAdem cascade view | NI S&V manual: `labview-sound-and-vibration-toolkit/performing-an-stft-versus-time.html`, `labview-sound-and-vibration-toolkit-api-ref/svt-stft-vs-time-vi.html`, `labview-sound-and-vibration-toolkit/spectral-map.html`; DIAdem help: `GenView/genview/VIEW_Cascade.htm` |
| Running RMS and crest factor | 1 ms event counts; CPU | bursts against steady activity; a high crest factor flags spiky event traffic | LabVIEW with S&V; DIAdem moving RMS | NI S&V manual: `labview-sound-and-vibration-toolkit/running-window.html`, `labview-sound-and-vibration-toolkit/crest-factor.html`; DIAdem help: `ComOff/ChnRMS.htm` |
| Limit testing | CPU, RAM, GPU, frame interval, event rate | where a run leaves a mask, as a pass or fail per segment | LabVIEW with S&V; DIAdem event search | NI S&V manual: `labview-sound-and-vibration-toolkit/limit-testing.html`, `labview-sound-and-vibration-toolkit-api-ref/svl-limit-testing-vi.html` |
| Cross-correlation and coherence | DETT counts summed to 0.1 s against CPU; I/O Trace counts against disk | which trace activity drives a hardware curve, and the lag | DIAdem | NI ASPT manual: `labview-advanced-signal-processing-toolkit/correlation-methods.html`; DIAdem help: `GenMaths/GenMaths/Calc_Correlation.htm`, `GenMaths/GenMaths/Calc_FFT.htm` |
| Detrending | RAM | a steady leak separated from periodic allocation | DIAdem; LabVIEW with ASPT | NI ASPT manual: `labview-advanced-signal-processing-toolkit/remove-offsets-and-trends-advanced-signal-p.html`; DIAdem help: `DlgMaths/calc_basis_dlg/DlgChnDetrendCalc_Dialog.htm` |
| Tone detection, zoom FFT | 1 ms event counts | the exact period of a loop or a poll, finer than one FFT line | LabVIEW with S&V; DIAdem oscillation analysis | NI S&V manual: `labview-sound-and-vibration-toolkit/tone-detection.html`, `labview-sound-and-vibration-toolkit/zoom-fft-analysis.html`; DIAdem help: `GenMaths/GenMaths/Calc_SingleTone_SINAD.htm` |
| Wavelet analysis | 1 ms event counts | short transients: one slow iteration, a burst of calls | LabVIEW with ASPT | NI ASPT manual: `labview-advanced-signal-processing-toolkit/introduction-to-wavelet-signal-processing.html` |
| Histogram, peak detection | frame `Interval_s`; gaps between DETT events | frame jitter and dropped frames; stalls | DIAdem. The frame timing sheet (E3, ADR-0019) bins `Interval_s` itself, in 40 fixed classes of a tenth of the median, closed on the right so that twice the median (the gap threshold) is the top of class 20, plus an overflow class above four times the median, so its class and gap counts are exact and testable host-free. It does not use ChnHistogram: by its help, ChnHistogram counts only values within its class limits, so it has no overflow class, and it takes its class limits from global variables. | DIAdem help: `ComOff/ChnHistogram.htm`, `ComOff/ChnPeakDetect.htm` |
| Order analysis, when its condition holds | 1 ms event counts, with a looping VI's iteration events as the tachometer | activity per loop iteration, independent of drift in the loop's speed | LabVIEW with S&V; DIAdem | NI S&V manual: `labview-sound-and-vibration-toolkit-api-ref/oat-digital-tacho-process-vi.html`, `labview-sound-and-vibration-toolkit/order-tracking.html`; DIAdem help: `DlgMaths/calc_signal_dlg/dlgchnordanatime_dialog.htm`, `GenMaths/GenMaths/Calc_OA_Resampling.htm` |

3. **Order analysis condition.** The tachometer is the DETT times of one VI
   event that occurs once per loop iteration. They go to the digital
   tachometer VI as event counts, counted from the first pulse, with a counter
   timebase of 1 MHz (µs), one pulse per revolution, and the 32-bit counter
   (about 71 minutes; a longer run is split). The highest order analysed
   times the highest loop rate must stay below 390 Hz. Otherwise the analysis
   is not offered.
4. **Where results go.** DIAdem results stay in DIAdem's data portal and its
   reports (ADR-0009). LabVIEW results go to `analysis.tdms` in the station's
   run folder, on the same `Time_s` axis.

## Consequences

- A specialist sees periods from about 0.26 s up, in the hardware curves, and
  from about 2.6 ms up, in the trace event rates.
- The analyses tell how a VI's activity repeats and what it drives. They do not
  measure sound or vibration.
- The 1 ms bin is a choice, not the accuracy of the stamps. DETT and NI I/O
  Trace document no stamp latency, so a feature near the bin width is not
  trusted.
- The bins cost 400 bytes per 0.1 s per event-rate channel, so a trace far
  from its capture would need gigabytes. The converter estimates the group
  before it builds it and refuses one over 512 MiB, naming the span and the
  remedy `--uniform-max-mib` (#14).

## Alternatives

- **Analyse the raw samples.** Rejected: both tools assume uniform sampling,
  and the resource period stretches with read time.
- **A finer uniform grid for the hardware curves, such as 10 ms.** Rejected:
  it adds interpolated points, not information.
- **Event rates only at 0.1 s.** Rejected: it hides loop periods below 0.26 s,
  which the stamps resolve.

# ADR-0011: Leave out the sound and vibration analyses that do not fit LBA's signals

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-012

## Context

ADR-0010 lists the bands that LBA's signals support: up to about 3.9 Hz for
the 0.1 s hardware curves, up to about 390 Hz for the 1 ms trace event counts,
and nothing useful for the image TDMS. Many S&V analyses are built for
microphones, accelerometers and tachometers sampled in the kHz range, and their
results are only meaningful for those physical quantities.

## Decision

The station does not offer the analyses below. A specialist who runs one
anyway gets no help from the layout script and no place in the report.

| Analysis | Why it does not fit | Source |
| --- | --- | --- |
| Fractional-octave analysis (1/1, 1/3 octave) | It is built for audio and acoustic signals, with filter bands modelled on the ear. LBA has no acoustic signal, and the bands lie far above the curves' band. | NI S&V manual: `labview-sound-and-vibration-toolkit/fractional-octave.html` ("Fractional-Octave Analysis"); DIAdem help: `GenMaths/GenMaths/Calc_FFT.htm` (third and octave analysis) |
| Sound level, A, B and C weighting, Leq | They weight a sound pressure for human hearing. An event count or a CPU percentage is not a pressure, so a weighted level has no meaning. | NI S&V manual: `labview-sound-and-vibration-toolkit/rms-and-leq.html`, `labview-sound-and-vibration-toolkit/a-b-and-c-weighting-filters.html`; DIAdem help: `ComOff/ChnSoundLevelAverage.htm`, `ComOff/ChnWeightFilter.htm` |
| Human vibration weighting | It weights acceleration felt by a body. LBA measures none. | NI S&V manual: `labview-sound-and-vibration-toolkit/human-response.html` ("Human Response"); DIAdem help: `GenMaths/GenMaths/Calc_WeightedAcceleration.htm` |
| Shock response spectrum | It estimates the damage a mechanical shock does to a mass on a spring. No LBA signal is a shock acceleration. | NI S&V manual: `labview-sound-and-vibration-toolkit/measuring-a-shock-response-spectrum.html`; DIAdem help: `GenMaths/GenMaths/Calc_ShockResponse.htm` |
| Torsional vibration | It needs the angle of a rotating shaft from tachometers. A loop's iteration events give a rate, not an angle that twists. | NI S&V manual: `labview-sound-and-vibration-toolkit/torsional-vibration.html`, `labview-sound-and-vibration-toolkit-api-ref/oat-torsional-vibration-digital-tacho-vi.html` |
| Envelope detection | It recovers a modulating signal from a high-frequency carrier, such as bearing faults in vibration. No LBA signal has a carrier that the sample rate resolves. | NI S&V manual: `labview-sound-and-vibration-toolkit/envelope-detection.html` ("Envelope Detection") |
| Wigner-Ville distribution and other quadratic time-frequency methods | Event counts are sums of many periodic components, which give strong cross terms between components. The STFT of ADR-0010 shows the same changes without them. | NI ASPT manual: `labview-advanced-signal-processing-toolkit/understanding-quadratic-time-frequency-analys.html`, `labview-advanced-signal-processing-toolkit/wigner-ville-distribution.html` |
| Any analysis above a signal's band | A frequency above 3.9 Hz in a 0.1 s curve, or above 390 Hz in an event count, is not in the data. | NI S&V manual: `labview-sound-and-vibration-toolkit/sampling-rate.html` ("Sampling Rate") |
| Spectra of the raw, irregular samples | The tools assume a constant sample interval (ADR-0010). | DIAdem help: `ComOff/ChnFFT2.htm` |
| Any spectral analysis of the image TDMS | It keeps the first frame of each second, and skips frames while its writer is busy. The pictures are not a signal. | `ext-v2.0.1:src/captureTdms.ts:1-8` |

## Consequences

- The station's analysis menu stays small and every entry gives a result that
  can be explained in LBA's terms.
- If LBA one day records a physical signal, for example a microphone or an
  accelerometer on the test rig, these analyses become candidates again, in a
  new ADR.

## Alternatives

- **Offer every S&V analysis and leave the choice to the specialist.**
  Rejected: a weighted sound level of a CPU curve looks like a result and is
  not one.
- **Offer them with a warning.** Rejected for the same reason: the warning
  does not make the number meaningful.

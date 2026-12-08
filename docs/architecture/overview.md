# diadem-reviewer-station — Architecture Description

> Standards baseline: `repo-standards-review` v0.15.0. Architecture description
> follows ISO/IEC/IEEE 42010 (stakeholders, concerns, viewpoints, views,
> architecture decisions). The design pass
> ([#1](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/1))
> filled the views; the decisions behind them are ADR-0002 to ADR-0016.

## 1. Purpose

The station lets a technical specialist do in DIAdem what the LabVIEW Benchmark
Actor's Open Benchmark Frame Correlator does, and more. The correlator scrubs one
capture's frames against its CPU, RAM and disk curves. The station adds the
Desktop Execution Trace Toolkit (DETT) trace and the NI I/O Trace recorded with
the same run, puts every input on one time base, and brings DIAdem's analysis
and reporting, including the NI Sound and Vibration Toolkit, to them.

## 2. Stakeholders and concerns (42010 §5.3)

| Stakeholder | Concern |
| --- | --- |
| Technical specialist | Review frames, hardware curves and trace events of one run on one cursor, then analyse and report them |
| Benchmark operator | Records the captures and traces, owns the licensed tools, and approves any data that leaves his laptop |
| Ecosystem maintainers | The repository meets the ecosystem standard, and its wiki is generated and conforming |
| Station agent, the NI Sound and Vibration Toolkit expert | Which sound and vibration analyses apply to LBA's signals, at which sample rates, and where they run |
| Reviewer without DIAdem | Reads a converted run with free tools, knowing what that view leaves out |
| LBA maintainers | The station reads LBA's files as LBA writes them, never writes into a run folder, and changes no LBA gate |

## 3. Views

Each view answers concerns of §2. LBA citations are to
`labview-benchmark-actor` at tag `ext-v2.0.1`; NI topics are cited by path and
title in the ADRs.

### 3.1 Inputs

Concern: what the station reads, and what DIAdem opens as it is.

| Input | Recorded by | DIAdem opens it directly | In the station |
| --- | --- | --- | --- |
| PNG frames, `frames.jsonl`, `ring.json` | LBA | the PNGs as pictures; no DataPlugin for JSON lines | group `Frames`; the PNGs at the cursor |
| `capture.json` | LBA | no | `startMs` is the origin; `meta.utcOffsetMinutes` and `meta.stopUtcOffsetMinutes` preserve capture-time offsets; `markers[]` become `Markers` |
| `resources.jsonl`, `gpu.jsonl`, `gpu.json` | LBA | no | groups `Resources`, `Gpu`, `Uniform` |
| image TDMS under `tdms\` | LBA | yes, as pixel numbers | not converted |
| DETT `.det` | operator, optional in LBA 3.1.0 inbox workflow | no; only DETT opens it | decoded with LBA's reader when present |
| DETT `.txt` export | DETT; collected by LBA after Stop | as delimited text, with no date or UTC offset | joined to `.det` when present; otherwise read as text-only and dated with the capture offset |
| NI I/O Trace `.nitrace` | operator | no; only NI I/O Trace opens it | kept as the operator's archive |
| NI I/O Trace `.xml`, `.csv` exports | NI I/O Trace; XML split set collected by LBA after Stop | the CSV as delimited text; no DataPlugin for the XML | group `VisaCalls`; XML parts are parsed separately and calls concatenated by numeric part |

The planned LBA 3.1.0 workflow does not start or configure either NI tool. After Stop and operator
confirmation that both writers have stopped, it copies the `dett.txt` and
complete `niiotrace.xml` plus six-digit numbered parts unchanged from
`%USERPROFILE%\NITraces` into the run's `NITraces`. A converter writes one
`run.tdms` per run (`diadem-reviewer-station/run@1`) outside the run folder.
Collector implementation and VMware/native acceptance remain separate work.
Decisions: ADR-0002, ADR-0003, ADR-0014. Requirements: DRS-REQ-005,
DRS-REQ-006, DRS-REQ-009, DRS-REQ-014, DRS-REQ-029.

### 3.2 Time base

Concern: one instant means the same in every input.

- **Reference.** The DETT `TimeStamp`, UTC seconds since 1904, read exactly.
  The operator declared the DETT timings canonical.
- **Anchor.** Frames, resources, GPU samples and DETT read one host clock, so
  they map with offset zero; nothing is fitted. LBA's own cross-check treats a
  frame's time and a DETT stamp the same way
  (`ext-v2.0.1:experiments/dett-timing/crosscheck.mjs:6`).
- **Origin.** `T0` is `capture.json` `startMs`, the first frame. Every group's
  `Time_s` is seconds after `T0`; its `Time` channel holds the same instants in
  UTC. Markers keep LBA's numbers: `Time_s` = `instantMs` / 1000.
- **UTC offset.** The DETT and NI I/O Trace text exports hold a time of day
  only. The offset comes from the `.det` and `.txt` pair, LBA's recorded
  `meta.utcOffsetMinutes`, or an explicit converter argument; never from the
  converting machine. `meta.stopUtcOffsetMinutes` lets DRS refuse local-time
  trace dating when the capture crosses an offset transition. NI documents I/O
  Trace times to the millisecond with no time zone; run-a79502ec's exports
  write 0.1 ms, and the station assumes host-local time.
- **Unknown, and recorded as such.** The latency between an event and its DETT
  or NI I/O Trace stamp; the clock and time zone NI I/O Trace writes (assumed
  host-local; not verified, ADR-0004); a clock step during the run. The GPU's
  reporting lag and arrival-timed frames are recorded next to their channels.

Decisions: ADR-0004, ADR-0005. Requirements: DRS-REQ-007, DRS-REQ-008,
DRS-REQ-013.

### 3.3 Specialist's view

Concern: frames, curves and trace events of one run on one cursor.

One DIAdem VIEW sheet with eight areas, all with `Time_s` as X. The crosshair
cursor is the correlator's red line across every area. The curves keep their
units. A graphic area shows the latest written frame at or before the cursor,
with its index and distance; a video area is not used, because LBA's frames
come at a variable rate. A script in the repository builds the layout.
Decisions: ADR-0006, ADR-0007. Requirement: DRS-REQ-015.

### 3.4 Tagging and correlation

Concern: a tag set anywhere is an event on the shared time base.

| LBA | In the station |
| --- | --- |
| the correlator's red line (`ext-v2.0.1:experiments/mprr-capture-ring/frame-correlator.mjs:209-214`) | the crosshair cursor on `Time_s`, synchronized across areas |
| a user marker at the red line, an agent cue, a GPU edge cue (`ext-v2.0.1:src/captureMarkers.ts:96-121`) | a row of `Markers`, with `Kind`, `Label` and the GPU cue's source; labels drawn at the marker's time |
| a marker's `imageGrab`, the nearest frame within 200 ms | `GrabDeltaMs` and `GrabAdmitted`; the picture area shows its own causal frame and the difference |
| stepping through the marker list (`ext-v2.0.1:docs/testing/test-plan.md:137`) | the channel table, and DIAdem's event search over markers, DETT events, VISA calls and curves |
| none | DETT user-defined events, as markers of kind `dett-user-event` |
| none | markers set in DIAdem, kept in `markers.station.json` beside the station's run, never in `capture.json` |

Searches give status channels and counts; DataFinder finds runs by their
properties; two or three runs are aligned on a DETT run-close event or a
marker; VIEW layouts transfer to REPORT. Decisions: ADR-0008, ADR-0009.
Requirements: DRS-REQ-010, DRS-REQ-014.

### 3.5 Sound and vibration analysis

Concern: which analyses of the NI Sound and Vibration Toolkit (S&V) and the
Advanced Signal Processing Toolkit (ASPT) apply, to which signal.

| Signal | Rate, from LBA's samplers | Usable band (rate / 2.56) |
| --- | --- | --- |
| CPU, RAM, disk, GPU | 10 Hz or less, irregular; resampled to 0.1 s | up to 3.9 Hz |
| Frames | `captureMaxFps`, 12 by default | 4.7 Hz by default |
| Image TDMS | first frame of each second | none useful |
| DETT events, NI I/O Trace calls | single stamps; counted in 1 ms bins | up to 390 Hz |

The station offers averaged power spectra, STFT and spectral maps, running RMS
and crest factor, limit testing, cross-correlation and coherence, detrending,
tone detection and zoom FFT, wavelets, histograms and peak detection, and
order analysis with a looping VI's events as the tachometer when the orders fit
the band. It leaves out fractional-octave analysis, sound levels and
weightings, human vibration, shock response spectra, torsional vibration,
envelope detection, Wigner-Ville distributions, anything above a signal's band,
and spectra of raw irregular samples. Each choice, with what it reveals, where
it runs and its NI topic, is in ADR-0010 and ADR-0011. Requirements:
DRS-REQ-011, DRS-REQ-012.

### 3.6 Fallback

Concern: a reviewer without DIAdem.

Measurement Data Viewer 0.6.0, LBA's canonical TDMS viewer, opens `run.tdms`
read-only: every curve, trace and marker channel on one time axis, two cursors
with statistics, the properties and exports. It does not show the frame at the
cursor, the searches, the analyses or the reports. On a capture alone it shows
only the image TDMS's pixel numbers. Decision: ADR-0012. Requirement:
DRS-REQ-005.

### 3.7 Where it runs

| Part | Operator's laptop | Workstation and CI |
| --- | --- | --- |
| Converter | real runs | tests on synthetic runs and LBA's public DETT trace |
| DIAdem layout, searches, reports | yes, checked by hand | no |
| LabVIEW analyses with S&V and ASPT | yes | no |
| Repository checks, wiki | yes | every pull request and push |

Decision: ADR-0013. Requirements: DRS-REQ-006, DRS-REQ-016.

### 3.8 Data boundary

Concern: nothing private leaves the laptop by way of this public repository.

Tests use synthetic runs and LBA's public DETT trace, fetched by tag and
SHA-256. No file of the operator's canonical capture run-a79502ec, or derived
from it, is committed; the ADRs describe its schemas only. No NI text or
images. Converted runs and reports stay on the laptop. The operator answered
the three data-boundary questions on 2026-12-04 on
[ecosystem discussion #25](https://github.com/svelderrainruiz/ecosystem/discussions/25):
Q1, the repository names the releases of the six NI products that the design
was checked against, by name and version number only; Q2, the raw run stays
out, and four truncated, anonymised subsets derived from it may enter once
the fixture check exists, each listed in `test/fixtures/APPROVED.md`; Q3, a
converted run or report leaves the laptop only through its own item on #25,
one per run. Decision: ADR-0015. Requirement: DRS-REQ-016.

### 3.9 Relation to LBA's reviewer station

LBA `ADR-0018` gives LBA a human visual gate on a Windows VM or a Linux
codespace, with a signed sign-off beside the machine quorum. The DIAdem
station is not one of those stations and signs nothing; a specialist's report
from it may be evidence for the person who signs. Decision: ADR-0016.

## 4. Architecture decisions

The decisions are the [ADR register](adr/README.md).

| Decision | Addresses |
| --- | --- |
| [ADR-0001](adr/ADR-0001-ecosystem-repository-standard.md) | DRS-REQ-001, DRS-REQ-002, DRS-REQ-003, DRS-REQ-004 |
| [ADR-0002](adr/ADR-0002-convert-inputs-to-station-tdms.md) | DRS-REQ-005, DRS-REQ-014 |
| [ADR-0003](adr/ADR-0003-converter-in-node-reusing-lba-dett-reader.md) | DRS-REQ-006, DRS-REQ-009 |
| [ADR-0004](adr/ADR-0004-dett-reference-time-base.md) | DRS-REQ-007, DRS-REQ-013 |
| [ADR-0005](adr/ADR-0005-utc-offset-and-dates-for-text-exports.md) | DRS-REQ-008 |
| [ADR-0006](adr/ADR-0006-specialist-view-layout.md) | DRS-REQ-015 |
| [ADR-0007](adr/ADR-0007-frames-as-pictures-at-the-cursor.md) | DRS-REQ-015 |
| [ADR-0008](adr/ADR-0008-markers-as-events-and-station-sidecar.md) | DRS-REQ-010, DRS-REQ-014 |
| [ADR-0009](adr/ADR-0009-search-compare-report-runs.md) | DRS-REQ-005 |
| [ADR-0010](adr/ADR-0010-sv-analyses-that-fit.md) | DRS-REQ-011, DRS-REQ-012 |
| [ADR-0011](adr/ADR-0011-sv-analyses-that-do-not-fit.md) | DRS-REQ-012 |
| [ADR-0012](adr/ADR-0012-fallback-measurement-data-viewer.md) | DRS-REQ-005 |
| [ADR-0013](adr/ADR-0013-where-it-runs.md) | DRS-REQ-006, DRS-REQ-016 |
| [ADR-0014](adr/ADR-0014-trace-recording-convention.md) | DRS-REQ-009, DRS-REQ-013, DRS-REQ-024, DRS-REQ-028, DRS-REQ-029 |
| [ADR-0015](adr/ADR-0015-fixtures-and-data-boundary.md) | DRS-REQ-016 |
| [ADR-0016](adr/ADR-0016-relation-to-lba-reviewer-station.md) | none (scope) |
| [ADR-0024](adr/ADR-0024-text-only-dett-and-split-iotrace-exports.md) | DRS-REQ-009, DRS-REQ-024, DRS-REQ-029 |

## 5. Reference material

- [DIAdem and Python](diadem-python-integration.md): what NI documents about
  running Python in DIAdem (supported versions, how DIAdem chooses its Python,
  script behaviour, Python Graphic, Python SUD, debugging, troubleshooting),
  with sources, and what it means for the station.

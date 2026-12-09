# ADR-0002: Convert each run's inputs to one station TDMS file

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-005, DRS-REQ-014

## Context

A run has these inputs. LBA citations are to `labview-benchmark-actor` at tag
`ext-v2.0.1`.

| Input | Written by | Form | Source |
| --- | --- | --- | --- |
| PNG frames, `frames.jsonl`, `ring.json` | LBA | one PNG per frame; one JSON line per frame packet (`frameIndex`, `stream`, `file`, `timingTicks64`, `epochMs`, `bytes`, `written`, `deferred`), and a `record: "stream"` header line per stream | `ext-v2.0.1:src/captureRing.ts:23-25`, `ext-v2.0.1:src/captureRing.ts:205-225` |
| `capture.json` | LBA | one JSON record: `startMs`, `frames[]` with `tMs` and the nearest resource sample, `markers[]`, the GPU series, `meta` | `ext-v2.0.1:experiments/mprr-capture-ring/launch-capture.mjs:136-200`, `ext-v2.0.1:src/captureAssemble.ts:119-136` |
| `resources.jsonl` | LBA | one JSON line per sample: `ms`, `cpuPct`, `ramMb`, `diskPct`, `disks[]` (`name`, `writeMBs`, `readMBs`) | `ext-v2.0.1:src/capturePlatform.ts:381-382` |
| `gpu.jsonl`, `gpu.json` | LBA | one JSON line per sample (`ms`, `gpus`), and a header | `ext-v2.0.1:src/gpuSamples.ts:38-41`, `ext-v2.0.1:src/gpuSamples.ts:239-245` |
| `tdms\stream-*\images-*.tdms`, `.tdms_index`, `index.json`, `tdms.json` | LBA | image-only TDMS: group `Images`, one U32 channel of packed pixels per frame, the first frame of each second | `ext-v2.0.1:src/tdms.ts:1-20`, `ext-v2.0.1:src/captureTdms.ts:1-8` |
| DETT `.det` | operator | the trace in a binary format that only DETT opens | NI DETT manual: `lvdett-api-ref/functions_file-menu.html` ("File Menu") |
| DETT `.txt` export | operator | delimited text, one row per event; DETT cannot open it again | the same topic; `lvdett-api-ref/dialog-boxes_general-page-options-dialog-box.html` ("General Page (Options Dialog Box)") |
| NI I/O Trace `.nitrace`, `.xml`, `.csv` | operator | a log that only NI I/O Trace opens, and text exports that it cannot import | NI I/O Trace help: `iotrace.chm/LoggingCapturedData.html`, `iotrace.chm/ExportingCapturedData.html` ("Exporting Captured Data as a .txt or .csv File") |

LBA writes neither trace. A search of `src/`, `media/` and `package.json` at
`ext-v2.0.1` finds no writer of a `.det` or `.nitrace` file. Its DETT code is
the reader under `experiments/dett-timing/` (ADR-0003).

DIAdem on the operator's laptop has DataPlugins for TDMS, TDM, CSV, DAT, LVM,
ATF and Excel files, and wizards for text and Excel files. None reads JSON
lines, a DETT trace or an NI I/O Trace file (a listing of the installed
DataPlugin files). DIAdem accepts DataPlugins written in Python or VBS (DIAdem
help: `ExplOff/Examples/Example_PyCSV_DataPlugin.htm`,
`DataPlugin/Examples/ReadStore.htm`), and a DataPlugin can parse JSON
(`DataPlugin/Methods/DataPlugin_method_CreateJsonParser_IDataPlugin.htm`).

## Decision

A converter turns one LBA run folder and its traces into one station TDMS
file, `run.tdms`. DIAdem loads it with its TDMS DataPlugin. LabVIEW with the
toolkits reads the same file. The first build writes no DataPlugin.

The layout, `diadem-reviewer-station/run@1`:
- Every group holds a float64 channel `Time_s`, seconds on the time axis of
  ADR-0004, a timestamp channel `Time` with the same instants in UTC
  (ADR-0012), and value channels of the same length. Rows are in time order;
  a stable sort keeps the source order of equal times.
- `Frames`, from `frames.jsonl`: `FrameIndex`, `Stream`, `Written`,
  `ArrivalTimed` (ADR-0004), `Interval_s` (to the previous written frame), and
  the text channel `Image` (the PNG name). It keeps every packet, written or
  not.
- `Resources`, from `resources.jsonl`: `CpuPct`, `RamMb`, `DiskPct`, and
  `Disk<n>WriteMBs` and `Disk<n>ReadMBs` per disk, with the disk's name as a
  channel property. A sample may also carry a `counters` object
  (`ext-v2.0.1:experiments/mprr-capture-ring/launch-capture.mjs:114-115`); each
  of its keys becomes a channel `Counter_<key>`.
- `Gpu`, from `gpu.jsonl`: one channel per GPU and sampled field.
- `DettEvents`, from the `.det` and its `.txt` export (ADR-0003): `Index`,
  `EventType`, `EvtSubType`, `ThreadID`, `CallChainID`, `CpuId`, and the text
  channels `VI`, `Event` and `Details`.
- `VisaCalls`, from the NI I/O Trace XML export, or from its CSV export when
  there is no XML: `Duration_s`, `StatusCode`, `ProcessId`, `ThreadId`, and the
  text channels `Call`, `Type` and `StatusName`.
- `Markers`: ADR-0008.
- `Uniform`: the resampled curves and the event-rate trains of ADR-0010. They
  are waveform channels and have no `Time_s` or `Time` channel.
- Root properties: `drs_schema`, `lba_run` (the run folder's name, as its
  parent lists it), `lba_run_dir` (its path on the laptop, for the pictures of
  ADR-0007), `source_digest` (the converter inputs' fingerprint of ADR-0023,
  decision 1), `t0_utc`, `t0_unix_ms`, `utc_offset_minutes`,
  `utc_offset_source`, `reference_clock` (`DETT`), `frame_clock`
  (`capture.json` `meta.frameClock`), `absent_inputs`, and the counts of
  ADR-0009.

The converter leaves out:
- the image TDMS. It holds one frame per second at most, skips frames while
  its writer is busy (`ext-v2.0.1:src/captureTdms.ts:5-8`), and gives DIAdem
  only pixel numbers. The station shows the PNGs (ADR-0007).
- `capture.json` `frames[].tMs` and the per-frame resource values. `tMs` is
  rounded to whole milliseconds, and each frame copies its nearest resource
  sample (`ext-v2.0.1:experiments/mprr-capture-ring/launch-capture.mjs:134-146`).
  The station reads the samples themselves.
- the mprr transport files named `.tdms` (`VHTRSEG1`, `DPKT2000`). They are not
  TDMS (`ext-v2.0.1:docs/information-for-users/user-guide.md:125-130`).
- the `.nitrace` file. It stays the operator's archive.

The converter writes only under its output root, `<stationRoot>\run-<uuid>\`.
The operator sets `<stationRoot>`. The converter refuses a root inside a
`captures\run-*` folder. It reads the run folder and never writes to it.

## Consequences

- One file per run is what DIAdem's DataFinder indexes and what LabVIEW reads
  (ADR-0009, ADR-0010).
- The converter needs no NI software, so it is tested on the workstation
  (ADR-0013).
- `run.tdms` is plain TDMS, so Measurement Data Viewer opens it too (ADR-0012).
- Text channels make the file larger. DIAdem can register a large file and load
  its channels on demand (DIAdem help:
  `ProcNavigator/ProcNavigator/ProcNavigator_Register_Channels.htm`).
- A change of an LBA schema needs a converter change. The converter refuses a
  schema string it does not know.

## Alternatives

- **A DataPlugin per LBA file and trace.** Rejected for the first build: four
  plugins instead of one converter, testable only inside DIAdem, and LabVIEW
  would still need its own readers. It becomes the better choice if the
  operator wants DataFinder to index raw run folders without a conversion.
- **CSV files through DIAdem's text wizard.** Rejected: one file per input, no
  root properties, and the DETT text export holds only a local time of day.
- **The image TDMS as the frames.** Rejected: one frame per second at most, and
  DIAdem shows a frame as a channel of pixel numbers.

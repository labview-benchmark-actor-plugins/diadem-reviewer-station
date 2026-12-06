# ADR-0015: Test with synthetic runs and LBA's public trace; keep real runs and their products on the laptop

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-016

## Context

- This repository is public. Issue #1 lets capture data in only as a fixture
  the operator approves, as an item on
  [ecosystem discussion #25](https://github.com/svelderrainruiz/ecosystem/discussions/25).
- A capture and its traces hold screen pictures, VI names, VISA resource
  names, process and thread IDs, paths with the user's name, hardware names
  and software versions. The operator's canonical capture run-a79502ec holds
  all of these kinds.
- LBA keeps one public DETT trace,
  `experiments/dett-timing/fixtures/dett-1.6.7.det`, with
  `dett-1.6.7.expected.json`: its size, its SHA-256, the decoded counts, the
  first and last time, the run pattern and a hash of the events, with no event
  list (`ext-v2.0.1:experiments/dett-timing/selftest.mjs:31-32`). LBA lets
  only aggregate verdicts leave its DETT Sandbox
  (`ext-v2.0.1:docs/testing/test-plan.md:139`).
- The NI documentation is licensed and local.

## Decision

1. **Synthetic runs.** A generator in this repository writes run folders in
   LBA's schemas, with invented content: invented VI names, resource names,
   process and thread IDs, dates and UTC offsets. The converter's tests run on
   them. The generator runs at test time; its output is not committed.
2. **LBA's public trace.** The DETT reader's test fetches
   `dett-1.6.7.det` and its expected decode from LBA at `ext-v2.0.1` and checks
   the SHA-256 that the expected decode records. It is not copied here.
3. **A synthetic DETT export.** The join of ADR-0003 is tested with a `.txt`
   built from that trace's decoded events, with invented VI names and an
   invented UTC offset.
4. **Nothing raw from run-a79502ec.** No file of it enters the repository.
   The ADRs describe its schemas: file kinds, field and column names, order,
   units and time formats. Only the four derived subsets that the operator
   allowed in [item D5](https://github.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-20137499) may enter: truncated, with the times shifted and
   the names replaced, each derived on the laptop and listed in
   `test/fixtures/APPROVED.md` with the link of item D5 (see Operator answers,
   Q2). No subset is added until the check of decision 8 exists.
5. **No NI material.** NI topics are cited by path and title and paraphrased.
   No NI text beyond a short phrase, and no NI image or file.
6. **Product versions: name and number only.** The repository names the
   releases of the six products that the design was checked against (see
   Operator answers, Q1), as product name and version number. No path,
   machine name or customer data goes with them.
7. **Products of real runs stay on the laptop.** `run.tdms`, `analysis.tdms`,
   `markers.station.json` and reports of a real run hold the run's data, the
   run folder's path (`lba_run_dir`) and the VI names. A product of a real run
   leaves the laptop only through its own item on #25, one item per run. The
   item names the run, the files with their SHA-256 and the recipient (see
   Operator answers, Q3).
8. **A repository check.** CI fails on a data file (`.det`, `.nitrace`,
   `.tdms`, `.tdms_index`, `.png`, `.jsonl`, `capture.json`, `ring.json`) or on
   a full LBA run folder name (`run-` and a UUID), unless the file is listed in
   `test/fixtures/APPROVED.md` with the link of its approval item on #25.

## Operator answers

The three data-boundary questions were open when this ADR was accepted. The
operator answered them on 2026-12-04 by ticks on
[ecosystem discussion #25](https://github.com/svelderrainruiz/ecosystem/discussions/25).
Times are Amsterdam time.

- **Q1. May the repository name the target releases of DIAdem, LabVIEW, the
  NI Sound and Vibration Toolkit, the Advanced Signal Processing Toolkit, DETT
  and NI I/O Trace?** Yes. Answered by the operator's tick of Approve on
  [item D4](https://github.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-20137496) at 14:13 Amsterdam: the repository may name the releases of
  these six products that the design was checked against, as product name and
  version number only. The releases installed on the laptop, as
  NI Package Manager lists them (`nipkg list-installed`):

  | Product | Release | NI package and version |
  | --- | --- | --- |
  | DIAdem | DIAdem 2026 | `ni-diadem-2026-en` 26.8.0 |
  | LabVIEW | LabVIEW 2026 Q3 Patch 3 | `ni-labview-2026-core-en` 26.3.3 |
  | NI Sound and Vibration Toolkit | 2026 Q3 | `ni-sv-toolkit` 26.5.0 |
  | Advanced Signal Processing Toolkit | 2026 | `ni-aspt-labview-support` 26.3.0 |
  | Desktop Execution Trace Toolkit (DETT) | 2026 | `ni-labview-dett` 26.3.0 |
  | NI I/O Trace | 26.0 | `ni-iotrace` 26.0.0 |

- **Q2. May any file of run-a79502ec, or a subset derived from it, become a
  public fixture?** Only four derived subsets. Answered by the operator's ticks
  on [item D5](https://github.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-20137499) between 14:15 and 14:17 Amsterdam: the default ("nothing
  from run-a79502ec enters the repository; the tests use synthetic runs and
  LBA's public DETT fixture") and all four alternatives. Read together: the
  raw run stays out, and only these subsets may enter:
  1. a truncated `resources.jsonl` and `gpu.jsonl`, with the times shifted to
     an invented start and the GPU names replaced;
  2. a truncated `frames.jsonl`, with the times shifted and no frame images;
  3. a few rows of the DETT `.txt` export, with the VI names replaced and the
     times shifted;
  4. a few NI I/O Trace calls from the `.xml` or `.csv` export, with the
     resource names and the process and thread IDs replaced and the times
     shifted.

  Each subset is derived on the laptop and listed in
  `test/fixtures/APPROVED.md` with the link of item D5. Never allowed: frame
  PNGs, image TDMS, the `.det`, the `.nitrace`, `capture.json` and
  `ring.json`. The check of decision 8 is not built yet, so no subset is
  added until it exists.
- **Q3. May a converted `run.tdms`, an `analysis.tdms` or a report of a real
  run leave the laptop, for example for a reviewer using the fallback of
  ADR-0012?** Yes, per run. Answered by the operator's tick of Approve on
  [item D6](https://github.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-20137501) at 14:16 Amsterdam: a product of a real run may leave the
  laptop, but only through its own item on #25, one per run. The item names
  the run, the files with their SHA-256 and the recipient.

## Consequences

- Every test runs on data that anyone may see, and the converter's behaviour
  on real data is checked on the laptop (ADR-0013).
- A synthetic run can miss a quirk of real runs. When the laptop shows one,
  the generator learns it, without real data.
- The fallback reviewer of ADR-0012 gets a file only through its own item on
  #25 for that run (Q3).
- A fixture derived from run-a79502ec waits for the check of decision 8; until
  then the tests use synthetic runs and LBA's public trace only (Q2).
- 2026-12-05: the check of decision 8 exists (#9: `tools/data_boundary_check.py`, CI job `data-boundary`); subsets allowed under Q2 may now be added when listed in `test/fixtures/APPROVED.md`.

## Alternatives

- **Commit an anonymised subset of run-a79502ec now.** Rejected: anonymising
  VI names, resource names and times correctly is itself a risk. The operator
  has since allowed four derived subsets (Q2); they enter only when listed in
  `test/fixtures/APPROVED.md` and once the check of decision 8 exists.
- **Commit run-a79502ec, or its frame images, image TDMS, `.det`, `.nitrace`,
  `capture.json` or `ring.json`.** Rejected by the operator (Q2).
- **Copy LBA's `.det` fixture into this repository.** Rejected: one public
  copy, pinned by tag and SHA-256, is enough.
- **No real-data check at all.** Rejected: the laptop checks of T-005 and
  T-015 are how real runs are proven, without publishing them.

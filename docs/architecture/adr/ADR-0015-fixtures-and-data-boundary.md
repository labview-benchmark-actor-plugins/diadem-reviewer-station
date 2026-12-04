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
4. **Nothing from run-a79502ec.** No file of it, and no file derived from it,
   enters the repository until the operator approves it on #25. The ADRs
   describe its schemas only: file kinds, field and column names, order,
   units and time formats.
5. **No NI material.** NI topics are cited by path and title and paraphrased.
   No NI text beyond a short phrase, and no NI image or file.
6. **No product versions** of DIAdem, LabVIEW or the toolkits until the
   operator allows it.
7. **Products of real runs stay on the laptop.** `run.tdms`, `analysis.tdms`,
   `markers.station.json` and reports of a real run hold the run's data, the
   run folder's path (`lba_run_dir`) and the VI names. They leave the laptop
   only by the operator's approval on #25.
8. **A repository check.** CI fails on a data file (`.det`, `.nitrace`,
   `.tdms`, `.tdms_index`, `.png`, `.jsonl`, `capture.json`, `ring.json`) or on
   a full LBA run folder name (`run-` and a UUID), unless the file is listed in
   `test/fixtures/APPROVED.md` with the link of its approval item on #25.

## Open questions for the operator

These are data-boundary questions. Until each is answered, the decision above
holds.

- **Open question Q1.** May the repository name the target releases of
  DIAdem, LabVIEW, the NI Sound and Vibration Toolkit, the Advanced Signal
  Processing Toolkit, DETT and NI I/O Trace?
- **Open question Q2.** May any file of run-a79502ec, or a subset derived from
  it, become a public fixture? The default is no: synthetic runs only.
- **Open question Q3.** May a converted `run.tdms`, an `analysis.tdms` or a
  report of a real run leave the laptop, for example for a reviewer using the
  fallback of ADR-0012? The default is no, unless approved per run.

## Consequences

- Every test runs on data that anyone may see, and the converter's behaviour
  on real data is checked on the laptop (ADR-0013).
- A synthetic run can miss a quirk of real runs. When the laptop shows one,
  the generator learns it, without real data.
- The fallback reviewer of ADR-0012 gets a file only when Q3 allows it.

## Alternatives

- **Commit an anonymised subset of run-a79502ec now.** Rejected: it needs the
  operator's approval first (Q2), and anonymising VI names, resource names and
  times correctly is itself a risk.
- **Copy LBA's `.det` fixture into this repository.** Rejected: one public
  copy, pinned by tag and SHA-256, is enough.
- **No real-data check at all.** Rejected: the laptop checks of T-005 and
  T-015 are how real runs are proven, without publishing them.

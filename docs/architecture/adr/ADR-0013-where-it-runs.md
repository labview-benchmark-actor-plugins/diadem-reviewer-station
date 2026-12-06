# ADR-0013: Run the station on the operator's laptop, and test the converter anywhere

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-006, DRS-REQ-016

## Context

- DIAdem, LabVIEW and its toolkits, and the DETT and NI I/O Trace tools are
  licensed and installed on the operator's laptop. The captures and traces are
  made there.
- The repository is public. Its continuous integration runs on hosted runners
  with no NI software.
- LBA runs its DETT tools on a real capture only in an offline Windows Sandbox,
  with the run folder mapped read-only, and lets only the verdict JSON leave it
  (`ext-v2.0.1:docs/testing/test-plan.md:139`). Its self-test runs on a public
  trace, `experiments/dett-timing/fixtures/dett-1.6.7.det`, and synthetic
  frames (`ext-v2.0.1:experiments/dett-timing/selftest.mjs:31-32`).

## Decision

| Part | Laptop | Workstation and CI |
| --- | --- | --- |
| Converter (Node.js) | converts real runs to `<stationRoot>` | unit tests on synthetic runs and on LBA's public `.det` fixture (ADR-0015) |
| DIAdem layout script, picture command, event searches, REPORT | runs; checked by hand (T-015) | not run; the script files are checked only as text |
| LabVIEW analyses with S&V and ASPT | run; results to `analysis.tdms` | not run |
| Measurement Data Viewer fallback | the laptop part of T-005 | any machine with VS Code, on synthetic `run.tdms` files |
| Repository checks, wiki generator | as on CI | every pull request and push |

1. **Real data stays on the laptop.** A real run folder, its traces and its
   converted `run.tdms`, `analysis.tdms` and reports are read and written only
   on the laptop. Their path is set by the operator.
2. **The converter needs no NI software.** It reads `.det` files with LBA's
   reader (ADR-0003) and writes TDMS itself, so its tests run on CI.
3. **No Sandbox for the station.** The converter decodes the `.det` with
   LBA's reader, which reads records as plain data and loads no type
   (`ext-v2.0.1:docs/testing/test-plan.md:139`). It reads the run folder and
   writes only under `<stationRoot>` (DRS-REQ-014). DIAdem and LabVIEW must run
   on the laptop's desktop anyway. LBA's Sandbox rule is for its own
   cross-check, whose verdict is published; the station publishes nothing.
4. **Versions.** The repository names the releases of DIAdem, LabVIEW and
   the toolkits that the design was checked against, as product name and
   version number only (ADR-0015, Q1, answered by the operator on [ecosystem discussion #25](https://github.com/svelderrainruiz/ecosystem/discussions/25)).

## Consequences

- Every pull request proves the converter on data anyone may see. The parts
  that need NI software are proven by hand on the laptop and recorded as
  T-015's result, without data.
- A converter bug that only real data shows is found on the laptop. Its fix
  adds a synthetic case that shows it, never the real data.

## Alternatives

- **A self-hosted runner on the laptop.** Rejected: it would give a public
  repository's workflows a path to the captures and licensed tools.
- **Run the converter in a Windows Sandbox, as LBA's cross-check does.**
  Rejected: the station publishes nothing, and DIAdem, which reads the
  output, runs outside it.
- **Convert on the workstation.** Rejected: real runs would have to leave the
  laptop.

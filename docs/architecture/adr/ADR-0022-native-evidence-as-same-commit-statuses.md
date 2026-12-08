# ADR-0022: Gate releases on A5 and A6 verdicts posted as same-commit statuses

- Status: Proposed
- Date: 2026-12-07
- Traces to: DRS-REQ-025

## Context

Approval checks A5 (the VIEW and REPORT state of an authorized real run) and
A6 (screenshots of VIEW and of the E5 report page) need DIAdem and real data,
so they run only on the operator's DIAdem laptop. Their approved and received
files stay there (ADR-0015, ADR-0020). The ecosystem's release gate (REL-300
item f) asks for A1 to A7 to pass on the release commit, and a passing Node
test in CI says nothing about A5 or A6 (#49). Only the verdict, the tested
commit and, for A6, the size and pixel difference may leave the laptop (#35).
On 7 Dec the operator chose same-commit commit statuses posted from the
laptop, carrying the aggregate verdict only (#49).

## Decision

1. **Statuses.** The laptop posts `drs/A5` and `drs/A6` with the GitHub
   commit statuses API on the commit it tested, using
   `tools/native-evidence.mjs`. The description is the verdict and aggregate
   numbers only, from a fixed vocabulary, for example
   `pass: 2 of 2 state files equal` or
   `fail: 1 of 2 images match; 1 over limit; 37 px differ, max 0.0120%`.
   The link is empty or the test plan's native evidence section. The tool
   checks each status against these rules before it posts anything.
2. **What the laptop must prove first.** The tool refuses to post unless the
   checkout is clean, HEAD is the claimed commit and every received file was
   written after HEAD was checked out. The evidence directories must be
   outside every git working tree. The tool never runs in CI.
3. **Comparison.** A5 compares each `<name>.received.json` with
   `<name>.approved.json` by value. A6 compares each `<name>.received.png`
   with `<name>.approved.png` by size and by the number of pixels whose
   channels differ by more than a tolerance. The operator records the A6
   approval in `a6-approval.json`, naming the SHA-256 of each approved image
   and its allowed differing pixels; the tool reads that record and never
   writes it, so it cannot approve an image itself.
4. **Gate.** `tools/native-evidence-gate.mjs` reads the statuses of one commit
   and fails unless the newest `drs/A5` and `drs/A6` there are `success`
   with a verdict and were not posted by a bot. Missing, `pending`, `failure`,
   `error`, other-commit and unreadable statuses fail; nothing is skipped or
   neutral. The `native-evidence` workflow runs it on pull requests into
   `main`, on pushes to `main` and on `v*` tags, each on its exact commit.
   `tools/package_release.py` runs the same gate before writing the archive.
   After posting, the laptop tool re-runs that commit's failed gate runs.
5. **Self-test.** A run of the gate with `--self-test` reads
   `drs/self-test/A5` and `drs/self-test/A6` instead. The
   `native-evidence-self-test` label starts it on a pull request, so the
   method can be shown failing and passing without any status on the real
   contexts.
6. **Producer.** `tools/native-evidence-produce.ps1` writes the received
   files. It runs the poster's checks first (clean checkout, received
   directories outside every working tree, the run folder and the station
   root, by real path, and empty of received files, the name rule), opens the
   run through `tools/open-review.ps1`, starts `diadem/evidence.vbs` in that
   DIAdem and closes, without saving, only the one DIAdem that started after
   its launch (none if two did), also when a step after the launch fails. A
   staging file older than the checkout is refused as stale.
   The VBScript sets the review's cursor with the review's own cursor move at
   two fixed positions, `open` and `mid`, and writes A5 as canonical JSON
   without paths, times, durations or ids. A6 uses only REPORT's documented
   `Sheet.ExportToImage` at a fixed 1684 x 1191 pixels: `report-e5` is the
   E5 page, and `view` is the review sheet drawn on a REPORT sheet with the
   same curves, X range and cursor, because DIAdem documents no image export
   of a VIEW sheet; each area's texts are wrapped, else cut, to stay inside
   the area. The desktop is never captured.

## Consequences

- A release needs a laptop run on the release pull request's head and another
  on the `main` merge commit, because evidence counts only on the commit it
  was taken from.
- CI cannot check the comparison itself; it trusts a status posted with the
  operator's token from the laptop. A bot or CI token cannot satisfy the gate.
- The `main` ruleset requires the `native-evidence` check, so a merge into
  `main` depends on it.
- `view` is REPORT's drawing of the review, not VIEW's own pixels; the A5
  state records VIEW itself.
- The real statuses are first posted by the first laptop run of A5 and A6
  (FC-LAYOUT, #55).

## Alternatives

- **A controlled licensed runner.** Rejected by the operator: it would put a
  DIAdem license and real captures on a CI host.
- **Run the gate from an `on: status` workflow.** Rejected: GitHub runs
  that event from the default branch's workflow on the default branch's head,
  not on the commit whose status changed.
- **Upload the verdict as a file or artifact.** Rejected: a status is bound to
  one commit by GitHub, and needs no file to leave the laptop.

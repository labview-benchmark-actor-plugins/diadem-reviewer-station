# diadem-reviewer-station — Software Requirements Specification

> Standards baseline: `repo-standards-review` v0.15.0. Requirements follow
> ISO/IEC/IEEE 29148 §5 (requirement quality: verifiable, unambiguous,
> traceable). Requirement IDs are `DRS-REQ-NNN`; acceptance criteria are cited
> by position as `DRS-REQ-NNN.M`.

## Introduction

`diadem-reviewer-station` lets a technical specialist review a LabVIEW
Benchmark Actor (LBA) capture in DIAdem: its frames, its CPU, RAM, disk and GPU
curves, and the Desktop Execution Trace Toolkit and NI I/O Trace traces
recorded with the same run, on one time base.

The requirements of the station itself follow from the design pass
([#1](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/1)).
This first revision holds only the repository standard that every ecosystem
member meets
([#2](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/2),
ADR-0001).

---

### DRS-REQ-001: Consumer kit pin

- Status: Accepted
- Statement: The repository shall pass the repo-standards-review consumer check of its pinned consumer kit on every pull request and on every push to `main` and `develop`.
- Rationale: The consumer kit pins the repo-standards-review release that every ecosystem member follows. Its check keeps the pin, the managed files and the script line endings intact.
- Acceptance Criteria:
  1. `.cruft.json` records the consumer kit template at tag `v0.15.0`, and `.repo-standards-review.json` (`rsr/consumer-pin@1`) records RSR `v0.15.0` at commit `3d4a10f1e974ad5a3cb09840c452159465154f6d`.
  2. `python3 .repo-standards-review/check_consumer.py` exits 0.
  3. The `consumer-check` job runs on every pull request and on every push to `main` and `develop`, and both branch rulesets require it.
- Verification: Test (T-001).

### DRS-REQ-002: Generated wiki

- Status: Accepted
- Statement: The repository's wiki shall be the output of the consumer kit's wiki generator for the `docs/` folder at the head of `develop`.
- Rationale: Generating the wiki from `docs/` keeps one source, makes the wiki reproducible byte for byte, and keeps it from drifting from `develop`.
- Acceptance Criteria:
  1. On every pull request and every push to `main` and `develop`, the `wiki-validate` job runs `python3 .repo-standards-review/wiki_generate.py`, which reports `problem_count` 0.
  2. After every push to `develop`, the `wiki-publish` job writes the generator's output to the wiki and pushes it. Then `python3 .repo-standards-review/wiki_generate.py --check` on a fresh clone of the wiki exits 0.
- Verification: Test (T-002).

### DRS-REQ-003: Gitflow base branches

- Status: Accepted
- Statement: The repository shall refuse to merge a pull request into `main` unless its head branch is a `release/*` or `hotfix/*` branch.
- Rationale: Gitflow (repo-standards-review `ADR-0001`) makes `develop` the integration branch. `main` holds only released states.
- Acceptance Criteria:
  1. The `enforce non-release PRs target develop` check fails for a pull request into `main` whose head branch is neither `release/*` nor `hotfix/*`, and passes for one that is.
  2. The `main` ruleset requires that check.
- Verification: Test (T-003).

### DRS-REQ-004: Wiki standard conformance

- Status: Accepted
- Statement: The repository's published wiki shall conform to `rsr/ecosystem-wiki-standard@8`.
- Rationale: Ecosystem SYS-REQ-003 requires every member's wiki to conform to the standard, so that the members' wikis stay comparable and checkable.
- Acceptance Criteria:
  1. The reference checker `projectbuddy-wiki` (VITechnologies/projectbuddy `tools/wiki` at `946469e`) accepts the published wiki's head in `seed`.
  2. `projectbuddy-wiki project --commit <wiki head>` reports 0 findings and exits 0.
- Verification: Test (T-004).

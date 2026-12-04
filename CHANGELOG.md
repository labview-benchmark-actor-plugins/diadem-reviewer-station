# Changelog

All notable changes to this repository are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- The ecosystem repository standard (#2, ADR-0001): gitflow with `develop` as the default branch, the
  repo-standards-review consumer kit `v0.15.0` baked with `cruft`, the base-branch guard, and the wiki generated
  from `docs/` under `rsr/ecosystem-wiki-standard@8`.
- The `wiki` workflow: `wiki-validate` on every pull request and push, and `wiki-publish`, which publishes the wiki
  after every push to `develop` and checks the published wiki for drift.
- The first software requirements (DRS-REQ-001 to DRS-REQ-004), their tests (T-001 to T-004), and the architecture
  description skeleton for the design pass (#1).
- The published wiki passes the reference checker `projectbuddy-wiki` (DRS-REQ-004, T-004): 0 problems, exportable (#2).
- The design pass (#1): the architecture views (inputs, time base, the specialist's view, tagging and correlation,
  sound and vibration analysis, fallback, where it runs, data boundary, relation to LBA's reviewer station), the
  decisions ADR-0002 to ADR-0016, the requirements DRS-REQ-005 to DRS-REQ-016 (Planned) and their tests T-005 to
  T-016.

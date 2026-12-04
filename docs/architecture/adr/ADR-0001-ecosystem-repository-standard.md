# ADR-0001: Follow the ecosystem repository standard: gitflow, the RSR consumer kit and a generated wiki

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-001, DRS-REQ-002, DRS-REQ-003, DRS-REQ-004

## Context

The repository was created on 4 December 2026 with one `main` branch, a licence
and no governance. It is a plugin of the LabVIEW Benchmark Actor and joins the
ecosystem, whose members follow one standard:
- repo-standards-review (RSR) `ADR-0001` makes gitflow the branch doctrine;
- the RSR consumer kit pins the RSR release a member follows;
- ecosystem SYS-REQ-003 requires each member's wiki to conform to
  `rsr/ecosystem-wiki-standard@8`.

labview-benchmark-actor, the station's main input, follows the same standard at
RSR `v0.15.0` (its `ADR-0021` states the base-branch policy).

## Decision

1. **Gitflow.** `develop` is the default and integration branch. Every
   non-release pull request targets it. `main` receives only `release/*` and
   `hotfix/*` merges. The `enforce non-release PRs target develop` check fails a
   pull request into `main` from any other branch.
2. **Protected refs.** Rulesets mirror labview-benchmark-actor's:
   - `main` and `develop`: no deletion, no force push, pull requests with merge
     commits only and resolved review threads, and the required checks;
   - `v*` tags: created, moved or deleted by the admin role only.
3. **Consumer kit.** The consumer kit is baked with `cruft` at `v0.15.0`, the
   same pin as labview-benchmark-actor, and updated only with `cruft update`.
   Its `consumer-check` job is required on both branches.
4. **Generated wiki.** The wiki is generated from `docs/` by the kit's
   `wiki_generate.py`, configured in `.wiki-generator.json`. The design is the
   Architecture Packet: `docs/architecture/overview.md` plus ADRs in
   `docs/architecture/adr/`. Requirements are `DRS-REQ-NNN` blocks in
   `docs/requirements/srs.md`, traced in `docs/requirements/rtm.csv`, with tests
   `T-NNN` in `docs/testing/test-plan.md`.
5. **Wiki workflow.** `.github/workflows/wiki.yml` runs the generator on every
   pull request (`wiki-validate`, required on both branches). After every push
   to `develop` it publishes the output to the wiki and checks a fresh clone
   against the generator (`wiki-publish`). The reference checker
   `projectbuddy-wiki` needs .NET and PostgreSQL, so it runs on the workstation
   in a throwaway PostgreSQL 19 cluster after a publish, not in CI.

## Consequences

- The design pass (#1) lands as the architecture overview and ADRs, through a
  pull request to `develop`.
- A change to the wiki is a change to `docs/`. The wiki follows `develop`
  through `wiki-publish`; an edit made on the wiki itself is overwritten.
- Moving to a newer RSR release is a deliberate `cruft update` with its own pull
  request.
- Ecosystem membership (ecosystem SYS-REQ-001) is recorded after the first
  release, in the RSR requirement-registry constellation, then in the ecosystem
  SyRS member table and the ecosystem site.

## Alternatives

- **`main` only, with a loose design file.** Rejected: it is outside the
  standard, the wiki could not be generated, and the repository could not
  become a member.
- **Copy labview-benchmark-actor's governance files by hand.** Rejected: `cruft`
  records the template commit and makes later updates reviewable.

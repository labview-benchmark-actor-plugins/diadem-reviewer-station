# diadem-reviewer-station — Test Plan

> Standards baseline: `repo-standards-review` v0.15.0. Test cases follow
> ISO/IEC/IEEE 29119-3. Test IDs are `T-NNN`; each traces to the requirements
> it verifies.

## Test cases

| ID | Requirement | Level | Approach |
| --- | --- | --- | --- |
| T-001 | DRS-REQ-001 | Repository | Run `python3 .repo-standards-review/check_consumer.py` and assert exit 0; assert that the `consumer-check` job ran green on the pull request and on the push to `develop`, and that the `main` and `develop` rulesets require it. |
| T-002 | DRS-REQ-002 | Documentation | Run `python3 .repo-standards-review/wiki_generate.py` and assert `problem_count` 0; run `--check` against a clone of the wiki and assert exit 0; seed the wiki's head into a throwaway PostgreSQL 19 cluster with `projectbuddy-wiki` at `946469e` and assert that `project --commit` reports 0 findings with exit 0. |
| T-003 | DRS-REQ-003 | Repository | Feed the guard step the head branches `feature/x`, `develop`, `release/0.1.0` and `hotfix/0.1.1`; assert that it fails the first two and passes the last two; assert that the `main` ruleset requires the check. |

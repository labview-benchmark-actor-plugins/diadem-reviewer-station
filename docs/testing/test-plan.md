# diadem-reviewer-station — Test Plan

> Standards baseline: `repo-standards-review` v0.15.0. Test cases follow
> ISO/IEC/IEEE 29119-3. Test IDs are `T-NNN`; each traces to the requirements
> it verifies.

## Test cases

| ID | Requirement | Level | Approach |
| --- | --- | --- | --- |
| T-001 | DRS-REQ-001 | Repository | Run `python3 .repo-standards-review/check_consumer.py` and assert exit 0; assert that the `consumer-check` job ran green on the pull request and on the push to `develop`, and that the `main` and `develop` rulesets require it. |
| T-002 | DRS-REQ-002 | Documentation | Assert that the `wiki-validate` job passed on the pull request with `problem_count` 0. After the merge into `develop`, assert that the `wiki-publish` job pushed the wiki and that its `--check` of a fresh clone exited 0. |
| T-003 | DRS-REQ-003 | Repository | Feed the guard step the head branches `feature/x`, `develop`, `release/0.1.0` and `hotfix/0.1.1`; assert that it fails the first two and passes the last two; assert that the `main` ruleset requires the check. |
| T-004 | DRS-REQ-004 | Documentation | Clone the published wiki; seed its head with `projectbuddy-wiki` at `946469e` into a throwaway PostgreSQL 19 cluster, never a shared database; assert that `seed` accepts it and that `project --commit <head>` reports 0 findings with exit 0. |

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
| T-005 | DRS-REQ-005 | Unit, and laptop | Convert a generated synthetic run with every input; read `run.tdms` back with a TDMS reader and assert the groups, channels, lengths, time order, waveform properties and root properties of ADR-0002 and ADR-0009; convert it without traces and assert `absent_inputs`. On the laptop, open a real run's `run.tdms` in Measurement Data Viewer 0.6.0 and record pass or fail of criterion 5, with no run data. |
| T-006 | DRS-REQ-006 | Unit | Fetch `dett-1.6.7.det` and `dett-1.6.7.expected.json` from `labview-benchmark-actor` at `ext-v2.0.1`; assert the SHA-256; decode with the vendored reader and assert each listed field equal. Runs on CI with no NI software. |
| T-007 | DRS-REQ-007 | Unit | Generate a run with instants known to the microsecond in every input, including a DETT event 1 µs after `T0` and one input with a deliberate offset; assert every `Time_s` and `Time` within the stated tolerances, the root properties, and that the offset is kept. |
| T-008 | DRS-REQ-008 | Unit | With the process time zone set to one zone, convert synthetic pairs recorded at another offset, at an offset that changes mid-export, with and without `--utc-offset`, with a disagreeing `--utc-offset`, over 12 hours, and in relative time; assert the offset properties or the refusal and its message. |
| T-009 | DRS-REQ-009 | Unit | Feed `NITraces` folders with two files of each kind, and DETT pairs with a missing row, a renumbered row and a row 2 µs off; assert each refusal and the row it names. Assert that a matching pair fills the text channels and that a `.det` alone is converted with `absent_inputs`. |
| T-010 | DRS-REQ-010 | Unit | Convert a synthetic run with each LBA marker kind, DETT User Defined events and a `markers.station.json`; assert the `Markers` rows, their times, fields and order; convert again and assert the same rows. |
| T-011 | DRS-REQ-011 | Unit | Generate resource and GPU samples at known irregular times with one gap over 0.5 s; assert the grid start, the interpolated values, the NaN points, the waveform properties and the unchanged raw groups. |
| T-012 | DRS-REQ-012 | Unit | Generate DETT events and NI I/O Trace calls at known instants, including some on bin starts; assert the channels, their waveform properties, the sums per channel and the sums of each 100 bins. |
| T-013 | DRS-REQ-013 | Unit | Convert synthetic runs with an overflowed DETT trace, a trace that starts after the first frame and a complete trace; assert the span, overflow, count, clock, lag and `late_start` properties. |
| T-014 | DRS-REQ-014 | Unit | Make a synthetic run folder read-only, record each file's name, size and SHA-256, convert it with a `markers.station.json`, and assert the conversion succeeds, writes only under `<stationRoot>` and leaves the listing unchanged; assert that a `<stationRoot>` inside `captures\run-*` is refused. |
| T-015 | DRS-REQ-015 | Laptop, manual | On the operator's laptop, run the layout script on a converted synthetic run and on one real run; step the cursor through the positions of criterion 2 and compare the picture and text box with the expected frames; time 100 cursor steps. Record pass or fail and the median and maximum times on the pull request, with no run data. |
| T-016 | DRS-REQ-016 | Repository | Run the data-boundary check against test commits holding each refused file kind and a run folder name with a UUID; assert that each fails, and passes once listed in `test/fixtures/APPROVED.md` with a link; assert that the check runs on pull requests and pushes to `develop`. |

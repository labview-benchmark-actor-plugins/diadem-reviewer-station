# diadem-reviewer-station

A DIAdem reviewer station for [LabVIEW Benchmark Actor](https://github.com/svelderrainruiz/labview-benchmark-actor)
captures. A technical specialist reviews one run's frames, CPU, RAM, disk and GPU curves, Desktop Execution Trace
Toolkit trace and NI I/O Trace on one time base, then analyses and reports them in DIAdem, including with the NI Sound
and Vibration Toolkit.

**Status:** design, and the first part of the converter. The design pass is
[#1](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/1); the converter reads DETT
`.det` traces (#10) and converts no run yet.

## Converter

The converter is a Node.js command-line program that needs no NI software
([ADR-0003](docs/architecture/adr/ADR-0003-converter-in-node-reusing-lba-dett-reader.md),
[ADR-0013](docs/architecture/adr/ADR-0013-where-it-runs.md)). It has no runtime dependencies and needs Node.js 24 or
later, as CI runs.
- `bin/drs-convert.mjs`: the CLI. For now it only decodes a `.det` and prints its counts, times and overflow state:
  `node bin/drs-convert.mjs --read-det <trace.det> [--dett-max-mib <n>] [--dett-max-records <n>]`. Converting a run
  folder comes with #11 to #14.
- `src/dett.mjs`: the DETT reader, with the limits 256 MiB and 8,000,000 records unless the options set others.
- `vendor/lba-dett/`: LBA's reader, vendored unchanged; see its [`VENDORED.md`](vendor/lba-dett/VENDORED.md).

`npm test` runs the tests with `node:test`. T-006 fetches LBA's public trace and its expected decode from GitHub at
test time, from `ext-v2.0.1` pinned by its commit, so it needs network access; the trace is never committed
(ADR-0015). To run offline, put `dett-1.6.7.det` and `dett-1.6.7.expected.json` from LBA's
`experiments/dett-timing/fixtures/` in a folder outside the repository and set `DRS_LBA_FIXTURES` to it; the SHA-256
checks still apply.

## Documentation

The [wiki](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/wiki) is generated from
[`docs/`](docs/) and is the place to read it:
- [Architecture description](docs/architecture/overview.md) and its [decisions](docs/architecture/adr/README.md);
- [Software requirements](docs/requirements/srs.md), traced in the [RTM](docs/requirements/rtm.csv);
- [Test plan](docs/testing/test-plan.md).

Edit `docs/`, not the wiki: the `wiki` workflow validates the generated wiki on every pull request
(`wiki-validate`) and publishes it after every push to `develop` (`wiki-publish`). To generate it locally:

```bash
python3 .repo-standards-review/wiki_generate.py                      # validate; prints a JSON summary
python3 .repo-standards-review/wiki_generate.py --out ../diadem-reviewer-station.wiki
python3 .repo-standards-review/wiki_generate.py --check ../diadem-reviewer-station.wiki
```

## Contributing

The repository follows the ecosystem repository standard ([ADR-0001](docs/architecture/adr/ADR-0001-ecosystem-repository-standard.md)):
- **Branches:** gitflow. Branch `feature/<issue>-<slug>` from `develop` and open the pull request against `develop`.
  `main` receives only `release/*` and `hotfix/*` merges.
- **Checks:** `consumer-check` (the repo-standards-review consumer kit, `v0.15.0`) and `wiki-validate` must pass; the
  `tests` workflow runs the converter's tests on every pull request too. Run them locally with
  `python3 .repo-standards-review/check_consumer.py`,
  `python3 .repo-standards-review/wiki_generate.py` and `npm test`.
- **Kit updates:** only through `cruft update`.

## Data boundary

This repository is public. No capture data, trace or licensed NI documentation is committed. A fixture lands only
after the operator approves it.

## License

[MIT](LICENSE)

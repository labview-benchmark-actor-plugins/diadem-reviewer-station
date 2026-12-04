# diadem-reviewer-station

A DIAdem reviewer station for [LabVIEW Benchmark Actor](https://github.com/svelderrainruiz/labview-benchmark-actor)
captures. A technical specialist reviews one run's frames, CPU, RAM, disk and GPU curves, Desktop Execution Trace
Toolkit trace and NI I/O Trace on one time base, then analyses and reports them in DIAdem, including with the NI Sound
and Vibration Toolkit.

**Status:** design. The design pass is
[#1](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/1); nothing is built yet.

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
- **Checks:** `consumer-check` (the repo-standards-review consumer kit, `v0.15.0`) and `wiki-validate` must pass. Run
  them locally with `python3 .repo-standards-review/check_consumer.py` and
  `python3 .repo-standards-review/wiki_generate.py`.
- **Kit updates:** only through `cruft update`.

## Data boundary

This repository is public. No capture data, trace or licensed NI documentation is committed. A fixture lands only
after the operator approves it.

## License

[MIT](LICENSE)

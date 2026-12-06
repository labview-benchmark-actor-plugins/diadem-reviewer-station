# ADR-0018: Review the ecosystem's requirements and API confidence in DIAdem

- Status: Proposed
- Date: 2026-12-05
- Traces to: DRS-REQ-020, DRS-REQ-021, DRS-REQ-022

## Context

- The operator's grant G25 asks that a reviewer can see each ecosystem
  repository's requirements status and API confidence level in the station.
- The ecosystem's
  [program record](https://github.com/svelderrainruiz/ecosystem/blob/main/docs/installer-spec/diadem-adoption.md)
  and its SYS-REQ-067 to SYS-REQ-070 define the inputs:
  - the `ecosystem-requirements@1` snapshot;
  - its normalized statuses `verified`, `partial`, `specified` and `other`;
  - the API confidence levels L0 to L4, each labelled `heuristic` below L4,
    and `UNKNOWN` for a repository without a declared API;
  - for each repository, the conclusion of the `alw-judge` check run, because
    assurance-learning-workbench (ALW) reviews the members (corrected by the
    operator on 2026-12-05; repo-standards-review stays the repository
    standard).
- There are two builders: each ecosystem release carries a public snapshot,
  and the concentrator builds a local snapshot on the operator's laptop, with
  private repositories included.
- The converter already writes TDMS without DIAdem (ADR-0003), so it is tested
  in CI.

## Decision

1. **A snapshot is the only input.** The station computes no status or level
   and reads no repository. It shows what the snapshot says, labels included.
2. **Converter.** `bin/drs-requirements.mjs <snapshot.json> --station-root <root>`
   checks the snapshot's `schema` and fields. It writes
   `<stationRoot>\requirements-<builtAt>-<sha8>\requirements.tdms`, where
   `<sha8>` is the first eight characters of the snapshot's SHA-256.
   - The root properties hold the snapshot's schema, scope (`public` or
     `local`), build time, builder commit and SHA-256.
   - There is one group per repository. Its properties hold:
     - the repository and the commit SHA it was read at;
     - the CI state;
     - the API level, its label and the number of elements at each level;
     - the reason for an `UNKNOWN` level;
     - the conclusion of the `alw-judge` check run of
       assurance-learning-workbench (ALW) on that commit, or `none` when
       that commit has no such run, as a separate property.
   - Each group has two sets of channels:
     - requirements: the IDs, the written statuses, the normalized statuses
       and the TestIDs;
     - API elements: the IDs, kinds, names and levels. In a `local`
       snapshot a private repository has no names, and the channel holds
       empty strings.

     The snapshot holds no requirement text, so the station shows none.
3. **Layout.** A "DRS Ecosystem Review" VIEW sheet has two parts:
   - a table with one row per repository: its counts per normalized status,
     its API level with its label and distribution, the reason when the
     level is `UNKNOWN`, and ALW's conclusion beside the level;
   - the requirements and API elements of the repository selected in the
     table.

   The sheet shows the snapshot's scope and build time.
4. **Labels.** A level below L4 is always shown with `heuristic`. The sheet
   never calls a confidence verified unless the snapshot says L4.
5. **Private repositories.** A `local` snapshot comes only from a file on the
   holder's machine. The station writes it only under `<stationRoot>` and
   exports nothing.
6. **Entry.** `tools/open-requirements.ps1 -Snapshot <file> -StationRoot <root>`
   runs the converter, then the layout script, and opens the sheet. It keeps
   the contract of DRS-REQ-018: exit 0 only after DIAdem reports the sheet
   built; otherwise a documented non-zero code and one line that names the
   cause and a fix hint. LBA's "Review Ecosystem Requirements in DIAdem" runs
   it (DRS-REQ-022, ADR-0017).

## Consequences

- The converter's tests run in CI on synthetic snapshots, with one fixture
  per level and per normalized status. The layout and the entry command are
  checked by hand on the laptop (T-021, T-022).
- A change to the snapshot schema is a new schema name, and the converter
  refuses names it does not know.
- The same sheet serves a partner, who sees the public snapshot, and the
  operator, who sees the local one.

## Alternatives

- **Read the JSON in DIAdem with a DataPlugin or a script.** Rejected: the
  converter in Node is tested in CI, and a DIAdem script can be checked only
  by hand.
- **Compute the levels in the station.** Rejected: one builder computes them
  in the ecosystem's CI, and the station only shows them.
- **Query GitHub from the station.** Rejected: it would need credentials on
  the holder's machine and would read private repositories outside the
  concentrator's data boundary.

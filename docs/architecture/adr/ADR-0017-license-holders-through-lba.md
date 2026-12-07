# ADR-0017: Run the station on each DIAdem license holder's machine, started from LBA

- Status: Proposed
- Date: 2026-12-05
- Traces to: DRS-REQ-018, DRS-REQ-019, DRS-REQ-022

## Context

- ADR-0013 runs the station on the operator's laptop, because DIAdem and the
  captures are there, and keeps real data on that machine.
- The operator's grant G25 brings the station to every DIAdem license holder
  through the LabVIEW Benchmark Actor (LBA) 3.0.0. The ecosystem's
  [program record](https://github.com/svelderrainruiz/ecosystem/blob/main/docs/installer-spec/diadem-adoption.md)
  and its system requirements SYS-REQ-071 to SYS-REQ-074 fix the frame:
  - LBA offers the station only where a supported 64-bit DIAdem is installed.
  - LBA carries one pinned station release.
  - No release gate needs DIAdem.
  - A holder's captures and the station's output stay on the holder's
    machine.
- ADR-0016 keeps the station outside LBA's sign-off gate. Data flows one way:
  the station reads LBA's files and writes only under `<stationRoot>`.
- Draft pull request #29 adds a live route (T-015) that starts DIAdem's VIEW
  layout from one PowerShell command and reads back whether it was built
  (`DrsLaunchResult`). Its success path is not yet verified, and DRS-REQ-015
  is Planned. DRS-REQ-018 and DRS-REQ-022 build on it once it merges.

## Decision

1. **Where.** The station runs on the machine of a DIAdem license holder who
   runs LBA 3.0.0. The operator's laptop is one such machine. ADR-0013's
   rules apply on each of them, with "the laptop" read as "the holder's
   machine":
   - real runs, converted runs and reports stay on that machine, under the
     station root that the holder sets;
   - the station publishes nothing.
2. **Licensing.** The station needs a licensed DIAdem that the holder already
   has.
   - It never ships, unlocks, checks or bypasses a license.
   - Its releases carry no NI binary, help file, manual or licensed example.
   - `diadem-support.json` names the 64-bit DIAdem releases that the station
     supports (DRS-REQ-019). LBA reads it to decide whether to offer the
     station.
3. **Entry.** LBA runs one of two commands of the pinned release:
   - `tools/open-review.ps1 -RunFolder <run> -StationRoot <root>` converts a
     run and opens it in the review layout (DRS-REQ-018);
   - `tools/open-requirements.ps1 -Snapshot <file> -StationRoot <root>`
     converts a requirements snapshot and opens it in the Ecosystem Review
     (DRS-REQ-022, ADR-0018).

   Each command's exit code and its one line of cause are the whole
   interface. LBA reads nothing else back, so ADR-0016's one-way flow stands.
   The codes are listed under DRS-REQ-018 in the SRS, and both commands share
   them through `tools/drs-entry.ps1`.
4. **Releases.** Each station release is one archive with `SHA256SUMS`.
   - From the repository root, `python3 -m tools.package_release --commit <full-commit-hash> --out <new-directory>`
     builds and checks the candidate locally; it neither tags nor publishes.
     The commit's `package.json` supplies `X.Y.Z` for `diadem-reviewer-station-vX.Y.Z.zip`.
     ZIP entries are regular files at repository-relative paths, without an enclosing directory.
     `SHA256SUMS` has one LF-terminated line: lowercase SHA-256, two spaces, and the ZIP name.
     The builder reads an explicit runtime allowlist from the selected commit, never the working tree.
     Python and the station's supported Node.js are required: before writing the archive, the builder runs
     that commit's support-manifest validator against that commit's manifest and schema in a temporary directory.
     If a required entrypoint or dependency is not yet committed, packaging must wait for it.
     It also builds nothing for a commit without passing `drs/A5` and `drs/A6` statuses (ADR-0021).
   - LBA pins one release by version and SHA-256 (LBA ADR-0097).
   - A station release never waits on LBA, and no LBA release gate needs
     DIAdem.

## Consequences

- A holder without a supported DIAdem is never offered the station.
- The DIAdem parts are checked by hand (T-015, T-018, T-021, T-022). The
  operator's laptop is the reference machine, and only verdicts and timings
  are recorded.
- A holder's captures never reach the ecosystem. Nothing in the station sends
  data anywhere.
- `diadem-support.json` must follow DIAdem releases. A release it does not
  name is refused with a fix hint, not guessed.

## Alternatives

- **Keep the station on the operator's laptop only.** Rejected: G25 offers it
  to every DIAdem license holder.
- **A shared, hosted DIAdem.** Rejected: it would move captures off the
  holder's machine, and it is a licensing question that G25 leaves to NI.
- **A separate installer for the station.** Rejected: LBA's pin gives each
  holder a tested pair, and the ecosystem's partner path already installs LBA.

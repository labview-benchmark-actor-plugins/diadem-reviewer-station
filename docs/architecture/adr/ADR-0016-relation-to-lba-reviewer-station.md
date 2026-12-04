# ADR-0016: Stay beside LBA's reviewer station, not inside its sign-off gate

- Status: Accepted
- Date: 2026-12-04
- Traces to: none; this decision sets the station's scope

## Context

LBA has its own reviewer station, LBA `ADR-0018`
(`ext-v2.0.1:docs/architecture/adr/ADR-0018-reviewer-station.md:1-35`; the
same text is on LBA's `develop`):
- the human visual gate of LBA's corroboration grid runs on either a Windows
  reviewer VM or a zero-install Linux browser codespace, and the live LabVIEW
  test case `TC-09` stays on the VM;
- a recorded, signed human sign-off is a separate gate on top of the machine
  quorum, and a release publishes only when both pass;
- one reviewer now, several later.

This is `LBA-REQ-027` (`ext-v2.0.1:docs/requirements/srs.md:65`,
`ext-v2.0.1:docs/requirements/srs.md:885`). LBA's code names the reviewer
stations `WINDOWS_VM`, `UBUNTU_VM` and `LINUX_CODESPACE`
(`ext-v2.0.1:src/reviewerStation.ts:1`).

The DIAdem reviewer station has another purpose: a technical specialist
reviews one capture's frames, curves and traces on one time base, and analyses
and reports them. It needs DIAdem and licensed toolkits, so it runs only on
the operator's laptop (ADR-0013).

## Decision

1. **Not a third LBA reviewer station.** The DIAdem station is not a
   `ReviewerStation` of LBA, and it signs nothing. LBA's visual gate and
   sign-off stay as LBA `ADR-0018` decides.
2. **Its findings may be evidence.** A specialist's report from the station
   may be attached to an LBA review, as a person's evidence, by the reviewer
   who signs. The station does not decide whether a release publishes.
3. **One direction of data.** The station reads LBA's files and writes only
   under `<stationRoot>` (ADR-0002, ADR-0008). Any flow back into LBA, such as
   importing station markers or making a DIAdem review a gate, is an LBA
   change, decided in an LBA ADR.

## Consequences

- LBA's release rule does not depend on licensed software that only one laptop
  has.
- The station can change its layout, analyses and reports without touching
  LBA's gates.
- A finding in DIAdem reaches an LBA decision only through a person who
  signs.

## Alternatives

- **Add the DIAdem station as a third LBA reviewer station.** Rejected: LBA's
  stations render committed benchmark JSON so a reviewer can serve without
  installs (LBA `ADR-0018`); the DIAdem station needs licensed tools and real
  captures.
- **Make a DIAdem report a required release gate.** Rejected: it would bind
  every LBA release to the operator's laptop, and LBA `ADR-0018` keeps the
  human judgment as a signed sign-off, not as a tool's output.

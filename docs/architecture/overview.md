# diadem-reviewer-station — Architecture Description

> Standards baseline: `repo-standards-review` v0.15.0. Architecture description
> follows ISO/IEC/IEEE 42010 (stakeholders, concerns, viewpoints, views,
> architecture decisions). The design pass
> ([#1](https://github.com/labview-benchmark-actor-plugins/diadem-reviewer-station/issues/1))
> fills the views; this revision records the purpose and the repository
> decisions.

## 1. Purpose

The station lets a technical specialist do in DIAdem what the LabVIEW Benchmark
Actor's Open Benchmark Frame Correlator does, and more. The correlator scrubs one
capture's frames against its CPU, RAM and disk curves. The station adds the
Desktop Execution Trace Toolkit (DETT) trace and the NI I/O Trace recorded with
the same run, puts every input on one time base, and brings DIAdem's analysis
and reporting, including the NI Sound and Vibration Toolkit, to them.

## 2. Stakeholders and concerns (42010 §5.3)

| Stakeholder | Concern |
| --- | --- |
| Technical specialist | Review frames, hardware curves and trace events of one run on one cursor, then analyse and report them |
| Benchmark operator | Records the captures and traces, owns the licensed tools, and approves any data that leaves his laptop |
| Ecosystem maintainers | The repository meets the ecosystem standard, and its wiki is generated and conforming |

## 3. Views

The design pass adds the input, time-base, review, analysis, fallback and
deployment views here, each traced to its requirements and decisions.

## 4. Architecture decisions

The decisions are the [ADR register](adr/README.md).

| Decision | Addresses |
| --- | --- |
| [ADR-0001](adr/ADR-0001-ecosystem-repository-standard.md) | DRS-REQ-001, DRS-REQ-002, DRS-REQ-003, DRS-REQ-004 |

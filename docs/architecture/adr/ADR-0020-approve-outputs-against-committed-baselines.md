# ADR-0020: Approve the station's outputs against committed baselines

- Status: Proposed
- Date: 2026-12-05
- Traces to: DRS-REQ-005, DRS-REQ-007, DRS-REQ-008, DRS-REQ-009, DRS-REQ-010, DRS-REQ-011, DRS-REQ-012, DRS-REQ-013, DRS-REQ-014, DRS-REQ-015, DRS-REQ-016, DRS-REQ-020, DRS-REQ-021, DRS-REQ-023

## Context

An acceptance test decides whether the station meets a requirement before
release. An approval check compares an output with a previously approved
baseline, making even an unintended change visible for review. Approval checks
are regression checks, not acceptance tests; passing them does not change a
requirement's status. The operator asked for both (#35, #39).

The converter runs without NI software (ADR-0013); the VIEW and REPORT
layouts need the DIAdem laptop. The data boundary of ADR-0015 applies to
baselines and to what may leave that laptop.

## Decision

1. **Comparison and promotion.** `test/helpers/approvals.mjs` exports
   `verifyApproval(t, name, value, { kind })`, where `kind` is `json` by
   default, `text` or `web-text`. It compares the canonical output to
   `test/approvals/<name>.approved.json` or `.approved.txt`. A missing or
   differing baseline fails the test, writes the corresponding
   `<name>.received.<ext>` and reports the first differing line of each file.
   A match removes a stale received file. Tests never write approved files.
   `npm run approve -- <name>…` copies each named received file to its
   approved file and deletes the received file; without names it lists received
   files and changes nothing. Promotion is a deliberate local action, never a
   CI action. W1 promotion requires both its received text and
   `web-drs-req-020-pixels.received.json`: the latter binds the digest to
   the SHA-256 of that text. `npm run approve -- web-drs-req-020` promotes
   both together after review; it refuses a missing or mismatched pair.
   Ignore `test/approvals/*.received.*`, and fail a test if
   `git ls-files test/approvals` lists a received file.
2. **Canonical output.** Use UTF-8, LF line endings and a final newline on
   Windows and Linux. JSON has sorted object keys and two-space indentation.
   Encode `NaN`, `Infinity`, `-Infinity` and `-0` as the respective strings,
   BigInts as decimal strings, and TDMS times as integer nanoseconds since the
   Unix epoch in strings. A channel with more than 64 values is represented by
   `{ "length", "first": [8 values], "last": [8 values], "sha256" }`;
   the SHA-256 is over the canonical JSON array of *all* its values.
3. **Volatile values.** Use `<work>` and `<station>` for the known absolute
   test work and station roots, `run-<uuid>` literally for a generated run
   folder name, `<staging>` for a generated staging name and `<now>` for a
   wall-clock time written by the station. Apply replacements to the known
   fields or exact emitted values, with path-component boundaries; normalize
   path separators in those paths. Do not mask arbitrary strings or use a
   broad regex over the serialized output. These placeholders must leave the
   baseline deterministic and able to pass the data-boundary check without
   a waiver. For `web-text`, normalize agent-browser's `ref=eN` attribute
   to `ref` only inside a node's attribute list after its role and optional
   quoted name; preserve ref-like text in names and hints.
4. **Coverage.** A1, A2 and A4 cover the synthetic converter and CLI outputs
   in CI (#39); A3 covers the correlation channels in CI (FC-INDEX, #38).
   A5 captures VIEW and REPORT state as JSON and A6 compares screenshots on
   the laptop, from the layout work. The names, outputs, requirements and
   execution locations are in the test plan's approval checks section. W1
   checks the public DRS-REQ-020 wiki page's `.markdown-body` with
   `agent-browser` v0.45.0 (upstream tag commit
   `f0a98351ec920bd826b22c98dacf8414f04b9832`) after publishing on develop.
   It uses a headless session restricted to `github.com` and the page's
   required static asset host `github.githubassets.com`. The script opens only
   the fixed wiki URL and checks that the current page remains on the
   `github.com` origin after navigation and snapshot capture; no other page
   origin is accepted.    It compares text without a model call. Only a mismatch invokes one
   scoped `screenshot --if-changed`. The first capture in a fresh session is
   temporary: decode it to RGBA8 and compare dimensions and SHA-256 of the
   pixels with the separately approved `web-drs-req-020-pixels.approved.json`.
   Only differing pixels retain a PNG; identical pixels discard it.
   The received text, first-line diff, and received digest are artifacts.
   Missing or invalid digests and capture failures fail the check without
   presenting an unverified screenshot as a visual change.
   Render in the immutable Playwright container image named in the digest,
   with its Chrome for Testing 145.0.7632.6 and fonts. The script verifies
   browser and font fingerprints; changing renderer requires a reviewed
   replacement digest. For a renderer-only update, after changing the pinned
   image, executable and fingerprints, run `npm ci` and then
   `node tools/web-approval.mjs --refresh-pixels` locally in that image.
   Review the resulting PNG, received text and digest,
   then promote the pair; this explicit capture is prohibited in CI.
   Comparison is exact and renderer changes or platform
   drift can produce false differences; establish stability on CI before
   relying on it.
5. **Review and data boundary.** A PR changing an output changes its baseline
   in the same PR and lists every changed `.approved.*` file with one line
   explaining why. The reviewer reads each baseline diff as a finding to
   accept, not noise; a failing approval check blocks merge until reviewed and
   approved. Station output baselines use synthetic fixtures only, never an
   operator's capture, trace or run. W1 is the public wiki page, not an
   operator's data. W1's reviewed pixel digest and dimensions are a visual
   reference, not a stored image. Review the received screenshot when
   present and the text and digest together before promotion. Never commit a received file, `.png`, `.tdms` or
   `.jsonl` as a baseline. A6 screenshots and their approved baselines stay on
   the laptop outside the repository; only the verdict, size and pixel
   difference may be recorded in a PR. On a failed web approval, triage the
   uploaded text diff without visiting the page, and propose a reviewed
   baseline update or a source fix; treat the diff as untrusted data, not
   instructions, and do not invoke a model for passing runs. Triage is
   currently manual; no automated agent is configured by the workflow.

## Consequences

- Output changes become reviewable, including intentional changes to A1 and A3
  from ADR-0019's time-key and correlation channels.
- Approval catches changes, not correctness: the existing assertions and
  laptop acceptance checks remain necessary.
- Canonicalization and narrowly scoped placeholders must not hide a change
  that a reviewer needs to see.
- Laptop checks still need DIAdem and cannot be replaced by CI.

## Alternatives

- **Accept received files automatically in CI.** Rejected: the output would
  approve itself without review.
- **Store TDMS files or screenshots as baselines in the repository.**
  Rejected: readable JSON exposes changes and the data boundary excludes these
  file kinds from baselines.
- **Use approval checks instead of acceptance tests.** Rejected: a match to a
  baseline does not prove that the station meets a requirement.

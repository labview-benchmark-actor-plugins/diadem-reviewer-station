# Approved fixtures

This file lists every fixture that the operator approved for this public repository (DRS-REQ-016, ADR-0015).
The data-boundary check, `tools/data_boundary_check.py`, fails on a tracked file of a refused kind (`.det`,
`.nitrace`, `.tdms`, `.tdms_index`, `.png`, `.jsonl`, `capture.json`, `ring.json`) and on a path or a text file
holding `run-` followed by a UUID, unless the table below lists that file.

A row waives one file and has three cells:

1. **Path**: the file's exact path from the repository root, with forward slashes, optionally in backticks. A
   directory, a glob or a prefix waives nothing.
2. **Approval link**: the link of the file's approval item on
   [ecosystem discussion #25](https://github.com/svelderrainruiz/ecosystem/discussions/25), of the form
   `https://github.com/svelderrainruiz/ecosystem/discussions/25#` followed by `discussioncomment-` and digits, bare
   or as a Markdown link (not as an autolink in angle brackets). A row without such a link waives nothing.
3. **Description**: what the file is and how it was derived (truncated, times shifted, names replaced).

This file must be tracked as a regular file (git mode 100644), with no symbolic link in its path, and be UTF-8 with
no NUL byte, no other control character but tab, CR and LF, no Unicode line or paragraph separator, and no
less-than sign at all (so no raw HTML, no HTML comment and no autolink); otherwise the check
refuses it and it waives nothing. A row counts only at the left margin (indented by three spaces at most), outside
fenced or indented code blocks.

For example:

```markdown
| `test/fixtures/example/resources.jsonl` | [D5](https://github.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-20137499) | Truncated subset, times shifted, GPU names replaced |
```

| Path | Approval link | Description |
| --- | --- | --- |

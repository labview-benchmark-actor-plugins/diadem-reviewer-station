# Approved fixtures

This file lists every fixture that the operator approved for this public repository (DRS-REQ-016, ADR-0015).
The data-boundary check, `tools/data_boundary_check.py`, fails on a tracked file of a refused kind (`.det`,
`.nitrace`, `.tdms`, `.tdms_index`, `.png`, `.jsonl`, `capture.json`, `ring.json`) and on a path or a text file
holding `run-` followed by a UUID, unless the table below lists that file.

A row waives one file and has three cells: Path, Approval link and Description.

A row never waives a submodule (gitlink), a blob that cannot be read, Git LFS content or a path with a
filter attribute: the check cannot scan their content, so it reports them, and the row, as findings.
A filter driver named `unset` or `unspecified` in any tracked `.gitattributes` makes this file waive nothing.

The **Path** cell holds the file's exact path from the repository root, with forward slashes, in backticks, and
nothing else. A directory, a glob or a prefix waives nothing.

The **Approval link** cell holds the link of the file's approval item on ecosystem discussion #25
(https://github.com/svelderrainruiz/ecosystem/discussions/25): the bare URL
`https://github.com/svelderrainruiz/ecosystem/discussions/25#` followed by `discussioncomment-` and digits, and
nothing else (no link label, no angle brackets, no other text). A row without such a link waives nothing.

The **Description** cell says what the file is and how it was derived (truncated, times shifted, names replaced).

This file must be tracked as a regular file (git mode 100644), with no symbolic link in its path, and hold only
printable ASCII characters, tabs and line ends (CR, LF). It must not contain a less-than sign at all (so no raw
HTML, no HTML comment and no autolink), a backslash, an ampersand (so no character reference), a square bracket
(so no Markdown link or reference definition), a list, a block quote, or a line starting with three or more
backtick characters that has another backtick after them; otherwise the check refuses it and it waives
nothing. A row counts only in the table below: it starts with `|` at column 0, in the block of contiguous lines
that starts with the header row and the delimiter row after a blank line, outside fenced code blocks.

For example:

```markdown
| `test/fixtures/example/resources.jsonl` | https://github.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-20137499 | Truncated subset, times shifted, GPU names replaced |
```

| Path | Approval link | Description |
| --- | --- | --- |

#!/usr/bin/env python3
"""Data-boundary check (DRS-REQ-016, ADR-0015 decision 8, T-016).

Fails on a tracked file that may hold capture data unless test/fixtures/APPROVED.md
lists its exact path with the link of its approval item on ecosystem discussion #25:

- a file of a refused kind: .det, .nitrace, .tdms, .tdms_index, .png, .jsonl,
  or a file named capture.json or ring.json;
- a path, or a file's content, holding a full LBA run folder name:
  ``run-`` followed by a UUID (8-4-4-4-12 hex digits, any case). Content is read
  as text by its byte order mark or as UTF-8; every file but APPROVED.md is also
  searched as raw bytes and with every NUL byte removed, so neither a NUL byte nor
  UTF-16 or UTF-32 text at any alignment hides a run folder name.
  The check reads what git will commit: every index entry's blob, through git cat-file
  --batch, not the working tree. A blob that cannot be read and a submodule (gitlink)
  are findings, and so are Git LFS content (a blob that is an LFS pointer) and a path with any
  filter attribute (read from the index's .gitattributes by one git check-attr call), since
  the committed bytes then are not the content. As git check-attr prints a driver named
  "unset" or "unspecified" like its sentinels, a filter=unset or filter=unspecified in any
  indexed .gitattributes (macros included) is a repository-wide finding. An APPROVED.md row never waives these
  structural findings: a row naming such a path is a finding of its own. A tracked symbolic link is never followed: its target text is scanned.
  test/fixtures/APPROVED.md itself must be tracked as a regular file (mode 100644),
  with no ancestor that is a symbolic link, hold only printable ASCII, tab, CR and LF,
  and no "<" (so no raw HTML), backslash, "&", "[" or "]", no list, no block quote and no
  backtick fence line with another backtick after its run. A row counts
  only at column 0 in a table (a 3-cell header row, a 3-cell delimiter row, 3-cell rows)
  outside fenced code blocks.

Exit 0 with a one-line summary when clean; exit 1 with one line per finding;
exit 2 when the tracked files cannot be listed. Python standard library only.
"""

from __future__ import annotations

import argparse
import codecs
import os
import re
import subprocess
import sys
from pathlib import Path

APPROVED_PATH = "test/fixtures/APPROVED.md"
REFUSED_SUFFIXES = (".det", ".nitrace", ".tdms", ".tdms_index", ".png", ".jsonl")
REFUSED_NAMES = ("capture.json", "ring.json")
RUN_UUID = re.compile(
    r"run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE
)
APPROVAL_LINK = re.compile(
    r"https://github\.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-[0-9]+"
)
# A path cell is exactly one backtick-quoted path, with no space or tab at either end inside the backticks.
PATH_CELL = re.compile(r"`([^` \t](?:[^`]*[^` \t])?)`")
FENCE = re.compile(r" {0,3}(`{3,}|~{3,})(.*)$")
# A backtick run with another backtick later on the line is no fence for GitHub; refused rather than modelled.
INVALID_FENCE = re.compile(r" {0,3}`{3,}(?!`)[^`]*`")
SYMLINK_MODE = "120000"
GITLINK_MODE = "160000"
REGULAR_MODE = "100644"
LFS_POINTER = b"version https://git-lfs.github.com/spec/"
# check-attr prints values verbatim, so these driver names would read as "no filter". Matched in any token position of
# a non-comment line: git separates attributes by space, tab and CR as well as LF.
AMBIGUOUS_FILTER = re.compile(rb"(?<![^ \t\r\n])filter=(unset|unspecified)(?![^ \t\r\n])")
LINE_END = re.compile(r"\r\n|\r|\n")
# APPROVED.md must be printable ASCII, tab, CR or LF: no control, line separator or Unicode space can shape it.
NOT_PRINTABLE_ASCII = re.compile("[^\x20-\x7e\t\r\n]")
BLANK = " \t"  # the only whitespace that decides indentation, cells or fences
# A list item or block quote can hold a fence or a table that GitHub shows differently, so neither is allowed.
CONTAINER = re.compile(r" {0,3}(?:(?:[-*+]|[0-9]{1,9}[.)])(?:[ \t]|$)|>)")
DELIMITER_ROW = re.compile(r"\|(?:[ \t]*:?-+:?[ \t]*\|){3}[ \t]*")
RUN_UUID_BYTES = re.compile(RUN_UUID.pattern.encode("ascii"), re.IGNORECASE)
# UTF-32 comes first: the UTF-32 LE mark begins with the UTF-16 LE mark.
BOMS = (
    (codecs.BOM_UTF32_LE, "utf-32-le"),
    (codecs.BOM_UTF32_BE, "utf-32-be"),
    (codecs.BOM_UTF8, "utf-8"),
    (codecs.BOM_UTF16_LE, "utf-16-le"),
    (codecs.BOM_UTF16_BE, "utf-16-be"),
)


def attribute_lines(data: bytes) -> list[bytes]:
    """Return a .gitattributes blob's non-comment lines as git's attr.c reads them.

    git reads the blob as a C string, so nothing after its first NUL byte counts; it splits on LF only, skips leading
    space, tab, CR and LF, and ignores an empty line or one starting with "#".
    """
    lines = (line.lstrip(b" \t\r\n") for line in data.split(b"\0", 1)[0].split(b"\n"))
    return [line for line in lines if line and not line.startswith(b"#")]


def git(root: Path, *args: str) -> bytes:
    result = subprocess.run(["git", "-C", str(root), *args], capture_output=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(result.stderr.decode("utf-8", "replace").strip() or f"git {args[0]} failed")
    return result.stdout


class Index:
    """What git will commit: each tracked path's index entries, as (mode, blob contents or None if unreadable)."""

    def __init__(self, entries: dict[str, list[tuple[str, bytes | None]]] | None = None,
                 filters: dict[str, str] | None = None, attr_error: str | None = None) -> None:
        self.entries = entries or {}
        self.filters = filters or {}  # path -> its filter attribute, for paths where it is set
        self.attr_error = attr_error  # why the filter attributes could not be read, if they could not
        self.ambiguous = [  # .gitattributes entries naming a filter driver "unset" or "unspecified"
            f"{path}: refused: filter driver name is ambiguous with git's sentinels (filter={match.group(1).decode()})"
            for path, stages in self.entries.items() if path.rsplit("/", 1)[-1] == ".gitattributes"
            for _, data in stages if data
            for line in attribute_lines(data)
            for match in AMBIGUOUS_FILTER.finditer(line)
        ]
        self.ambiguous = list(dict.fromkeys(self.ambiguous))

    @property
    def paths(self) -> list[str]:
        return list(self.entries)

    def modes(self, path: str) -> set[str]:
        return {mode for mode, _ in self.entries.get(path, [])}


def read_index(root: Path) -> Index:
    """List the index with git ls-files -s -z and read every blob with git cat-file --batch, never the work tree."""
    listed: dict[str, list[tuple[str, str]]] = {}
    for entry in git(root, "ls-files", "-s", "-z").split(b"\0"):
        if not entry:
            continue
        info, _, raw_path = entry.partition(b"\t")
        mode, oid = (field.decode("ascii") for field in info.split(b" ")[:2])
        # An unmerged path is listed once per stage; every stage is scanned.
        listed.setdefault(raw_path.decode("utf-8", "surrogateescape"), []).append((mode, oid))
    oids = sorted({oid for stages in listed.values() for mode, oid in stages if mode != GITLINK_MODE})
    blobs = read_blobs(root, oids)
    try:
        filters, attr_error = read_filters(root, list(listed)), None
    except (OSError, RuntimeError, ValueError) as error:
        filters, attr_error = {}, str(error) or "git check-attr failed"
    return Index({
        path: [(mode, None if mode == GITLINK_MODE else blobs.get(oid)) for mode, oid in stages]
        for path, stages in listed.items()
    }, filters, attr_error)


def read_filters(root: Path, paths: list[str]) -> dict[str, str]:
    """Return {path: filter} for the paths whose filter attribute is set, from the index's .gitattributes."""
    if not paths:
        return {}
    result = subprocess.run(
        ["git", "-C", str(root), "check-attr", "--cached", "-z", "--stdin", "filter"],
        input=b"".join(path.encode("utf-8", "surrogateescape") + b"\0" for path in paths),
        capture_output=True, check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.decode("utf-8", "replace").strip() or "git check-attr failed")
    fields = result.stdout.split(b"\0")
    if fields[-1] != b"" or len(fields) - 1 != 3 * len(paths):
        raise RuntimeError("git check-attr gave unexpected output")
    filters: dict[str, str] = {}
    for at in range(0, len(fields) - 1, 3):
        path, info = fields[at].decode("utf-8", "surrogateescape"), fields[at + 2].decode("utf-8", "replace")
        if info not in ("unspecified", "unset"):
            filters[path] = info
    return filters


def read_blobs(root: Path, oids: list[str]) -> dict[str, bytes | None]:
    """Return each object's contents from git cat-file --batch; a missing or non-blob object maps to None."""
    if not oids:
        return {}
    result = subprocess.run(
        ["git", "-C", str(root), "cat-file", "--batch"],
        input="".join(f"{oid}\n" for oid in oids).encode("ascii"), capture_output=True, check=False,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.decode("utf-8", "replace").strip() or "git cat-file failed")
    out, at, blobs = result.stdout, 0, {}
    for oid in oids:
        end = out.index(b"\n", at)
        header = out[at:end].split(b" ")
        at = end + 1
        if len(header) != 3:
            blobs[oid] = None  # "<oid> missing" or "<oid> ambiguous"
            continue
        size = int(header[2])
        blobs[oid] = out[at:at + size] if header[1] == b"blob" else None
        at += size + 1
    return blobs


def split_row(line: str) -> list[str]:
    cells = line.strip(BLANK)
    if cells.startswith("|"):
        cells = cells[1:]
    if cells.endswith("|"):
        cells = cells[:-1]
    return [cell.strip(BLANK) for cell in cells.split("|")]


def approval_list_problem(root: Path, index: Index) -> str | None:
    """Return why the approval list cannot be used, "" when there is none, or None when it is usable.

    It is usable only as one regular file (mode 100644) entry in the index, with a readable blob and no ancestor
    that is a symbolic link in the index or on disk. Its contents are read from the index, never through a link.
    """
    parts = APPROVED_PATH.split("/")
    for ancestor in ("/".join(parts[:end]) for end in range(1, len(parts))):
        if SYMLINK_MODE in index.modes(ancestor) or (root / ancestor).is_symlink():
            return f"its ancestor {ancestor} is a symbolic link"
    stages = index.entries.get(APPROVED_PATH)
    if stages is None:
        return "" if not os.path.lexists(root / APPROVED_PATH) else (
            f"it is not tracked as a regular file (mode {REGULAR_MODE})")
    if [mode for mode, _ in stages] != [REGULAR_MODE]:
        return f"it is not tracked as a regular file (mode {REGULAR_MODE})"
    if stages[0][1] is None:
        return "it cannot be read"
    if APPROVED_PATH in index.filters or index.attr_error is not None or index.ambiguous:
        return "its filter attribute is set or cannot be read"
    if stages[0][1].startswith(LFS_POINTER):
        return "Git LFS content cannot be checked"
    if (root / APPROVED_PATH).is_symlink():
        return "it is a symbolic link"
    return None


def read_approvals(data: bytes) -> tuple[set[str], set[str], dict[int, tuple[str, str]]]:
    """Return (approved paths, paths listed without a valid link, {line number: (path, path cell)} of approved rows).

    data is the approval list's index blob; call it only when approval_list_problem() returned None.
    """
    approved: set[str] = set()
    unlinked: set[str] = set()
    rows: dict[int, tuple[str, str]] = {}
    text = plain_utf8(data)
    lines = None if text is None else split_lines(text)
    if lines is None or any(char in text for char in "<\\&[]") or NOT_PRINTABLE_ASCII.search(text) \
            or any(map(CONTAINER.match, lines)) or any(map(INVALID_FENCE.match, lines)):
        return approved, unlinked, rows  # refused by its content scan; it waives nothing
    fence: str | None = None
    # A row counts only in a table: after a blank line, a column-0 header row of three cells, then a column-0
    # delimiter row, then column-0 rows, with no other line between them.
    table: str | None = None  # None, then "header", "body", or "none" for a line that is not in a table
    previous_blank = True
    for number, line in enumerate(lines, 1):
        blank = not line.strip(BLANK)
        marker = FENCE.match(line)
        if fence is not None:
            # A fence closes only on a run of its own character, at least as long, with nothing after it.
            if marker and marker.group(1)[0] == fence[0] and len(marker.group(1)) >= len(fence) \
                    and not marker.group(2).strip(BLANK):
                fence = None
            previous_blank = False
            continue
        if marker:
            fence = marker.group(1)
            table, previous_blank = None, False
            continue
        if not line.startswith("|"):
            table, previous_blank = None, blank
            continue
        if table is None:
            table = "header" if previous_blank and len(split_row(line)) == 3 else "none"
        elif table == "header":
            table = "body" if DELIMITER_ROW.fullmatch(line) else "none"
        previous_blank = False
        if table != "body" or DELIMITER_ROW.fullmatch(line):
            continue
        cells = split_row(line)
        if len(cells) != 3:
            continue
        quoted = PATH_CELL.fullmatch(cells[0])
        if not quoted:
            continue
        path = quoted.group(1)
        if path == APPROVED_PATH:
            continue  # the approval list never waives itself
        # The approval cell is the bare link and nothing else; split_row() stripped only spaces and tabs.
        if APPROVAL_LINK.fullmatch(cells[1]):
            approved.add(path)
            rows[number] = (path, cells[0])
        else:
            unlinked.add(path)
    return approved, unlinked, rows


def split_lines(text: str) -> list[str]:
    """Split on CRLF, CR or LF only, as Markdown does; unlike str.splitlines(), never on other separators."""
    lines = LINE_END.split(text)
    return lines[:-1] if lines and lines[-1] == "" else lines


def plain_utf8(data: bytes) -> str | None:
    """Return data as text if it is strict UTF-8 with no NUL byte, else None."""
    if b"\0" in data:
        return None
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def decode_text(data: bytes) -> str:
    """Decode by the byte order mark, else as UTF-8."""
    for bom, encoding in BOMS:
        if data.startswith(bom):
            return data[len(bom):].decode(encoding, "replace")
    return data.decode("utf-8", "replace")


def hidden_run_name(data: bytes) -> bool:
    """Search the raw bytes, and the bytes with every NUL removed.

    Removing the NULs exposes an ASCII run folder name in UTF-16 or UTF-32 text at any alignment and byte order.
    """
    return bool(RUN_UUID_BYTES.search(data) or RUN_UUID_BYTES.search(data.replace(b"\0", b"")))


def link_findings(path: str, target: bytes) -> list[str]:
    """Scan a symbolic link's target text; links are never followed."""
    if RUN_UUID.search(decode_text(target)) or hidden_run_name(target):
        return [f"{path}: symbolic link target holds a run folder name with a UUID"]
    return []


def content_findings(path: str, data: bytes, masks: dict[int, str]) -> list[str]:
    """Scan a file's content for run folder names; masks maps a line number to a text to blank out on that line."""
    if path == APPROVED_PATH:
        text = plain_utf8(data)
        if text is None:
            return [f"{path}: refused: the approval list must be UTF-8 text with no NUL byte"]
        if NOT_PRINTABLE_ASCII.search(text):
            return [f"{path}: refused: APPROVED.md must be printable ASCII"]
        if "<" in text:  # no raw HTML (comments, <pre>, <details>...) can hide or reveal rows
            return [f"{path}: refused: APPROVED.md must not contain raw HTML or `<`"]
        if any(map(CONTAINER.match, split_lines(text))):
            return [f"{path}: refused: APPROVED.md must not contain lists or block quotes"]
        if any(map(INVALID_FENCE.match, split_lines(text))):
            return [f"{path}: refused: APPROVED.md has an invalid code fence"]
        if "\\" in text:  # an escaped pipe does not split cells for GitHub
            return [f"{path}: refused: APPROVED.md must not contain backslashes"]
        if "&" in text:  # an entity such as &#124; renders as a pipe without splitting cells
            return [f"{path}: refused: APPROVED.md must not contain character references"]
        if "[" in text or "]" in text:  # a link label or a reference definition can re-point a URL
            return [f"{path}: refused: APPROVED.md must not contain links or brackets"]
    else:
        text = decode_text(data)
    lines = [
        str(number)
        for number, line in enumerate(split_lines(text), 1)
        if RUN_UUID.search(line.replace(masks[number], "", 1) if number in masks else line)
    ]
    if lines:
        return [f"{path}: text holds a run folder name with a UUID (line {', '.join(lines)})"]
    # APPROVED.md is plain UTF-8, fully seen by the line scan; a byte search would ignore its masks.
    if path != APPROVED_PATH and hidden_run_name(data):
        return [f"{path}: content holds a run folder name with a UUID (in its raw bytes or with its NUL bytes removed)"]
    return []


def path_findings(root: Path, path: str, index: Index, masks: dict[int, str]) -> tuple[list[str], list[str]]:
    """Return (content findings, structural findings) for what git will commit at path.

    Content findings come from bytes that were scanned and may be waived; structural findings (a submodule, a blob
    that cannot be read, Git LFS content) mean the content was not scanned and are never waived. An untracked path
    (--paths only) is read from disk without following links.
    """
    found: list[str] = []
    structural: list[str] = []
    if path not in index.entries:
        file = root / path
        if file.is_symlink():
            return link_findings(path, os.fsencode(os.readlink(file))), []
        if not file.is_file():
            return [], []
        try:
            return content_findings(path, file.read_bytes(), masks), []
        except OSError:
            return [], [f"{path}: cannot be read"]
    for mode, data in index.entries[path]:
        if mode == GITLINK_MODE:
            structural.append(f"{path}: refused: a submodule (gitlink) cannot be scanned")
        elif data is None:
            structural.append(f"{path}: cannot be read")
        elif data.startswith(LFS_POINTER):
            structural.append(f"{path}: refused: Git LFS content cannot be checked (its blob is an LFS pointer)")
        elif mode == SYMLINK_MODE:
            found.extend(link_findings(path, data))
        else:
            found.extend(content_findings(path, data, masks))
    return list(dict.fromkeys(found)), list(dict.fromkeys(structural))


def check(root: Path, paths: list[str], index: Index) -> tuple[list[str], int]:
    """Return (unwaived findings, number of waived findings) for paths, scanning their index blobs."""
    findings: list[str] = []
    if index.attr_error is not None:
        findings.append(f"git check-attr: refused: the filter attributes cannot be read ({index.attr_error})")
    findings.extend(index.ambiguous)
    problem = approval_list_problem(root, index)
    if problem is None:
        approved, unlinked, rows = read_approvals(index.entries[APPROVED_PATH][0][1] or b"")
    else:
        approved, unlinked, rows = set(), set(), {}
        if problem:
            findings.append(f"{APPROVED_PATH}: refused: {problem}; it waives nothing")
    # Masks follow what is tracked, not which paths this run selects (--paths only limits what is scanned).
    tracked = set(index.entries)
    # An approved row's path cell may hold a run folder name; it is masked only when that path is tracked.
    masks = {number: cell for number, (listed, cell) in rows.items() if listed in tracked}
    waived = 0
    for path in paths:
        name = path.rsplit("/", 1)[-1].lower()
        found: list[str] = []
        structural: list[str] = []
        if name in REFUSED_NAMES:
            found.append(f"{path}: refused file name {name}")
        elif name.endswith(REFUSED_SUFFIXES):
            found.append(f"{path}: refused file kind {Path(name).suffix}")
        if RUN_UUID.search(path):
            found.append(f"{path}: path holds a run folder name with a UUID")
        if path != APPROVED_PATH or problem is None:  # a refused approval list is never read
            if path in index.filters:
                structural.append(f"{path}: refused: its filter attribute is set (filter={index.filters[path]}); "
                                  "its committed content cannot be checked")
            content, unscanned = path_findings(root, path, index, masks if path == APPROVED_PATH else {})
            found.extend(content)
            structural.extend(unscanned)
        if path in approved and structural:
            # An approval covers content that was scanned; it never waives a file whose content was not.
            findings.extend(found + structural)
            findings.append(f"{path}: approval cannot waive a submodule, an unreadable blob, Git LFS content or a "
                            f"filter attribute; its {APPROVED_PATH} row waives nothing")
            continue
        found.extend(structural)
        if path in approved:
            waived += len(found)
            continue
        if path in unlinked:
            found = [f"{f} (its {APPROVED_PATH} row has no link to an item on discussion #25)" for f in found]
        findings.extend(found)
    return findings, waived


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Data-boundary check (DRS-REQ-016, ADR-0015).")
    parser.add_argument("--root", type=Path, default=Path.cwd(), help="repository root (default: current directory)")
    parser.add_argument(
        "--paths", nargs="+", metavar="PATH", help="check these root-relative paths instead of git ls-files"
    )
    args = parser.parse_args(argv)
    root = args.root.resolve()
    try:
        index = read_index(root)
    except (OSError, RuntimeError) as error:
        if not args.paths:
            print(f"data-boundary: ERROR: cannot list the tracked files: {error}", file=sys.stderr)
            return 2
        index = Index()  # no index: the approval list is refused if present
    paths = [p.replace("\\", "/") for p in args.paths] if args.paths else index.paths
    findings, waived = check(root, paths, index)
    for finding in findings:
        print(f"data-boundary: FAIL: {finding}")
    if findings:
        print(f"data-boundary: {len(findings)} finding(s) in {len(paths)} files; an approved fixture is listed in "
              f"{APPROVED_PATH} with the link of its item on discussion #25 (ADR-0015)")
        return 1
    print(f"data-boundary: PASS: {len(paths)} files checked, 0 findings, {waived} waived by {APPROVED_PATH}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

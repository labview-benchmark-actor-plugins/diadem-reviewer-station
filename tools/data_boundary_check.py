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
  A tracked symbolic link is never followed: its target text is scanned instead.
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
SYMLINK_MODE = b"120000"
REGULAR_MODE = "100644"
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


def git(root: Path, *args: str) -> bytes:
    result = subprocess.run(["git", "-C", str(root), *args], capture_output=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(result.stderr.decode("utf-8", "replace").strip() or f"git {args[0]} failed")
    return result.stdout


def tracked_files(root: Path) -> tuple[list[str], dict[str, bytes], dict[str, str]]:
    """Return the tracked paths, the target text git stores for each symbolic link, and each path's index mode."""
    paths: list[str] = []
    links: dict[str, bytes] = {}
    modes: dict[str, str] = {}
    for entry in git(root, "ls-files", "-s", "-z").split(b"\0"):
        if not entry:
            continue
        info, _, raw_path = entry.partition(b"\t")
        mode, sha = info.split(b" ")[:2]
        path = raw_path.decode("utf-8", "surrogateescape")
        if path in paths:
            continue  # an unmerged path is listed once per stage
        paths.append(path)
        modes[path] = mode.decode("ascii")
        if mode == SYMLINK_MODE:
            links[path] = git(root, "cat-file", "blob", sha.decode("ascii"))
    return paths, links, modes


def split_row(line: str) -> list[str]:
    cells = line.strip(BLANK)
    if cells.startswith("|"):
        cells = cells[1:]
    if cells.endswith("|"):
        cells = cells[:-1]
    return [cell.strip(BLANK) for cell in cells.split("|")]


def approval_list_problem(root: Path, modes: dict[str, str]) -> str | None:
    """Return why the approval list cannot be used, "" when there is none, or None when it is usable.

    It is usable only as a regular file (mode 100644) in the index, with no ancestor that is a symbolic link on
    disk or in the index, so that it is never read through a link.
    """
    parts = APPROVED_PATH.split("/")
    for ancestor in ("/".join(parts[:end]) for end in range(1, len(parts))):
        if modes.get(ancestor) == SYMLINK_MODE.decode() or (root / ancestor).is_symlink():
            return f"its ancestor {ancestor} is a symbolic link"
    file = root / APPROVED_PATH
    mode = modes.get(APPROVED_PATH)
    if mode is None and not os.path.lexists(file):
        return ""
    if mode != REGULAR_MODE:
        return f"it is not tracked as a regular file (mode {REGULAR_MODE})"
    if file.is_symlink():
        return "it is a symbolic link"
    if not file.is_file():
        return "it is missing from the working tree"
    return None


def read_no_follow(file: Path) -> bytes:
    descriptor = os.open(file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
    with os.fdopen(descriptor, "rb") as stream:
        return stream.read()


def read_approvals(root: Path) -> tuple[set[str], set[str], dict[int, tuple[str, str]]]:
    """Return (approved paths, paths listed without a valid link, {line number: (path, path cell)} of approved rows).

    Call it only when approval_list_problem() returned None.
    """
    approved: set[str] = set()
    unlinked: set[str] = set()
    rows: dict[int, tuple[str, str]] = {}
    try:
        text = plain_utf8(read_no_follow(root / APPROVED_PATH))
    except OSError:
        return approved, unlinked, rows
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


def content_findings(root: Path, path: str, masks: dict[int, str], links: dict[str, bytes]) -> list[str]:
    """Scan a file's content, or a link's target text, for run folder names.

    masks maps a line number to a text to blank out on that line. Links are never followed.
    """
    if path in links:
        target = links[path]
        if RUN_UUID.search(decode_text(target)) or hidden_run_name(target):
            return [f"{path}: symbolic link target holds a run folder name with a UUID"]
        return []
    file = root / path
    if not file.is_file():
        return []
    try:
        data = read_no_follow(file) if path == APPROVED_PATH else file.read_bytes()
    except OSError as error:
        return [f"{path}: cannot be read ({error.strerror})"]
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


def check(
    root: Path, paths: list[str], links: dict[str, bytes] | None = None, modes: dict[str, str] | None = None
) -> tuple[list[str], int]:
    """Return (unwaived findings, number of waived findings).

    links maps a symbolic link's path to its target text; modes maps a tracked path to its index mode.
    """
    links = dict(links or {})
    for path in paths:
        if path not in links and (root / path).is_symlink():
            links[path] = os.fsencode(os.readlink(root / path))
    findings: list[str] = []
    problem = approval_list_problem(root, modes or {})
    if problem is None:
        approved, unlinked, rows = read_approvals(root)
    else:
        approved, unlinked, rows = set(), set(), {}
        if problem:
            findings.append(f"{APPROVED_PATH}: refused: {problem}; it waives nothing")
    tracked = set(paths)
    # An approved row's path cell may hold a run folder name; it is masked only when that path is tracked.
    masks = {number: cell for number, (listed, cell) in rows.items() if listed in tracked}
    waived = 0
    for path in paths:
        name = path.rsplit("/", 1)[-1].lower()
        found: list[str] = []
        if name in REFUSED_NAMES:
            found.append(f"{path}: refused file name {name}")
        elif name.endswith(REFUSED_SUFFIXES):
            found.append(f"{path}: refused file kind {Path(name).suffix}")
        if RUN_UUID.search(path):
            found.append(f"{path}: path holds a run folder name with a UUID")
        if path != APPROVED_PATH or problem is None:  # a refused approval list is never read
            found.extend(content_findings(root, path, masks if path == APPROVED_PATH else {}, links))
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
        paths, links, modes = tracked_files(root) if not args.paths else ([], {}, {})
    except (OSError, RuntimeError) as error:
        print(f"data-boundary: ERROR: cannot list the tracked files: {error}", file=sys.stderr)
        return 2
    if args.paths:
        paths = [p.replace("\\", "/") for p in args.paths]
        try:
            _, index_links, modes = tracked_files(root)
        except (OSError, RuntimeError):
            index_links = {}  # no index: the approval list is refused if present
        links = {p: index_links[p] for p in paths if p in index_links}
    findings, waived = check(root, paths, links, modes)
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

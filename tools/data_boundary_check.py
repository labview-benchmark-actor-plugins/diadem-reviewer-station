#!/usr/bin/env python3
"""Data-boundary check (DRS-REQ-016, ADR-0015 decision 8, T-016).

Fails on a tracked file that may hold capture data unless test/fixtures/APPROVED.md
lists its exact path with the link of its approval item on ecosystem discussion #25:

- a file of a refused kind: .det, .nitrace, .tdms, .tdms_index, .png, .jsonl,
  or a file named capture.json or ring.json;
- a path, or a file's content, holding a full LBA run folder name:
  ``run-`` followed by a UUID (8-4-4-4-12 hex digits, any case). Content is read
  as text by its byte order mark or as UTF-8; content with no mark is also
  searched as raw bytes and as UTF-16 and UTF-32 text, so a NUL byte hides nothing.
  test/fixtures/APPROVED.md itself must be UTF-8 text with no NUL byte.

Exit 0 with a one-line summary when clean; exit 1 with one line per finding;
exit 2 when the tracked files cannot be listed. Python standard library only.
"""

from __future__ import annotations

import argparse
import codecs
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
URL = re.compile(r"https?://[^\s<>()\[\]]+")
FENCE = re.compile(r" {0,3}(`{3,}|~{3,})(.*)$")
RUN_UUID_BYTES = re.compile(RUN_UUID.pattern.encode("ascii"), re.IGNORECASE)
UNMARKED_ENCODINGS = ("utf-16-le", "utf-16-be", "utf-32-le", "utf-32-be")
# UTF-32 comes first: the UTF-32 LE mark begins with the UTF-16 LE mark.
BOMS = (
    (codecs.BOM_UTF32_LE, "utf-32-le"),
    (codecs.BOM_UTF32_BE, "utf-32-be"),
    (codecs.BOM_UTF8, "utf-8"),
    (codecs.BOM_UTF16_LE, "utf-16-le"),
    (codecs.BOM_UTF16_BE, "utf-16-be"),
)


def tracked_files(root: Path) -> list[str]:
    result = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z"], capture_output=True, check=False
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.decode("utf-8", "replace").strip() or "git ls-files failed")
    return [p for p in result.stdout.decode("utf-8", "surrogateescape").split("\0") if p]


def split_row(line: str) -> list[str]:
    cells = line.strip()
    if cells.startswith("|"):
        cells = cells[1:]
    if cells.endswith("|"):
        cells = cells[:-1]
    return [cell.strip() for cell in cells.split("|")]


def unquote_path(cell: str) -> str:
    if len(cell) >= 2 and cell.startswith("`") and cell.endswith("`"):
        return cell[1:-1].strip()
    return cell


def read_approvals(root: Path) -> tuple[set[str], set[str], dict[int, tuple[str, str]]]:
    """Return (approved paths, paths listed without a valid link, {line number: (path, path cell)} of approved rows)."""
    approved: set[str] = set()
    unlinked: set[str] = set()
    rows: dict[int, tuple[str, str]] = {}
    file = root / APPROVED_PATH
    if not file.is_file():
        return approved, unlinked, rows
    text = plain_utf8(file.read_bytes())
    if text is None:
        return approved, unlinked, rows  # refused by its content scan; it waives nothing
    fence: str | None = None
    for number, line in enumerate(text.splitlines(), 1):
        marker = FENCE.match(line)
        if fence is None and marker:
            fence = marker.group(1)
            continue
        if fence is not None:
            # A fence closes only on a run of its own character, at least as long, with nothing after it.
            if marker and marker.group(1)[0] == fence[0] and len(marker.group(1)) >= len(fence) \
                    and not marker.group(2).strip():
                fence = None
            continue
        stripped = line.strip()
        if not stripped.startswith("|"):
            continue
        cells = split_row(stripped)
        if len(cells) != 3:
            continue
        path = unquote_path(cells[0])
        if not path or path.lower() == "path" or set(path) <= set("-: "):
            continue
        if path == APPROVED_PATH:
            continue  # the approval list never waives itself
        if any(APPROVAL_LINK.fullmatch(url) for url in URL.findall(cells[1])):
            approved.add(path)
            rows[number] = (path, cells[0])
        else:
            unlinked.add(path)
    return approved, unlinked, rows


def plain_utf8(data: bytes) -> str | None:
    """Return data as text if it is strict UTF-8 with no NUL byte, else None."""
    if b"\0" in data:
        return None
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def decode_text(data: bytes) -> tuple[str, bool]:
    """Decode by the byte order mark, else as UTF-8; return (text, whether a mark was found)."""
    for bom, encoding in BOMS:
        if data.startswith(bom):
            return data[len(bom):].decode(encoding, "replace"), True
    return data.decode("utf-8", "replace"), False


def hidden_run_name(data: bytes) -> bool:
    """Search bytes with no byte order mark as raw bytes and as UTF-16 and UTF-32 text without a mark."""
    if RUN_UUID_BYTES.search(data):
        return True
    return any(RUN_UUID.search(data.decode(encoding, "ignore")) for encoding in UNMARKED_ENCODINGS)


def content_findings(root: Path, path: str, masks: dict[int, str]) -> list[str]:
    """Scan a file's content for run folder names; masks maps a line number to a text to blank out on that line."""
    file = root / path
    if not file.is_file():
        return []
    try:
        data = file.read_bytes()
    except OSError as error:
        return [f"{path}: cannot be read ({error.strerror})"]
    if path == APPROVED_PATH:
        text = plain_utf8(data)
        if text is None:
            return [f"{path}: refused: the approval list must be UTF-8 text with no NUL byte"]
        marked = True  # plain UTF-8: the line scan below sees all of it
    else:
        text, marked = decode_text(data)
    lines = [
        str(number)
        for number, line in enumerate(text.splitlines(), 1)
        if RUN_UUID.search(line.replace(masks[number], "", 1) if number in masks else line)
    ]
    if lines:
        return [f"{path}: text holds a run folder name with a UUID (line {', '.join(lines)})"]
    if not marked and hidden_run_name(data):
        return [f"{path}: content holds a run folder name with a UUID (raw bytes or UTF-16/UTF-32 text)"]
    return []


def check(root: Path, paths: list[str]) -> tuple[list[str], int]:
    """Return (unwaived findings, number of waived findings)."""
    approved, unlinked, rows = read_approvals(root)
    tracked = set(paths)
    # An approved row's path cell may hold a run folder name; it is masked only when that path is tracked.
    masks = {number: cell for number, (listed, cell) in rows.items() if listed in tracked}
    findings: list[str] = []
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
        found.extend(content_findings(root, path, masks if path == APPROVED_PATH else {}))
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
        paths = [p.replace("\\", "/") for p in args.paths] if args.paths else tracked_files(root)
    except (OSError, RuntimeError) as error:
        print(f"data-boundary: ERROR: cannot list the tracked files: {error}", file=sys.stderr)
        return 2
    findings, waived = check(root, paths)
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

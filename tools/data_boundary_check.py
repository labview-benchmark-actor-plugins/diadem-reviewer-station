#!/usr/bin/env python3
"""Data-boundary check (DRS-REQ-016, ADR-0015 decision 8, T-016).

Fails on a tracked file that may hold capture data unless test/fixtures/APPROVED.md
lists its exact path with the link of its approval item on ecosystem discussion #25:

- a file of a refused kind: .det, .nitrace, .tdms, .tdms_index, .png, .jsonl,
  or a file named capture.json or ring.json;
- a path, or a text file's content, holding a full LBA run folder name:
  ``run-`` followed by a UUID (8-4-4-4-12 hex digits, any case).

Exit 0 with a one-line summary when clean; exit 1 with one line per finding;
exit 2 when the tracked files cannot be listed. Python standard library only.
"""

from __future__ import annotations

import argparse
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
BINARY_PROBE_BYTES = 8192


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


def read_approvals(root: Path) -> tuple[set[str], set[str], set[int]]:
    """Return (approved paths, paths listed without a valid link, line numbers of the approved rows)."""
    approved: set[str] = set()
    unlinked: set[str] = set()
    row_lines: set[int] = set()
    file = root / APPROVED_PATH
    if not file.is_file():
        return approved, unlinked, row_lines
    in_fence = False
    for number, line in enumerate(file.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        stripped = line.strip()
        if stripped.startswith(("```", "~~~")):
            in_fence = not in_fence
            continue
        if in_fence or not stripped.startswith("|"):
            continue
        cells = split_row(stripped)
        if len(cells) != 3:
            continue
        path = unquote_path(cells[0])
        if not path or path.lower() == "path" or set(path) <= set("-: "):
            continue
        if any(APPROVAL_LINK.fullmatch(url) for url in URL.findall(cells[1])):
            approved.add(path)
            row_lines.add(number)
        else:
            unlinked.add(path)
    return approved, unlinked, row_lines


def content_findings(root: Path, path: str, skip_lines: set[int]) -> list[str]:
    file = root / path
    if not file.is_file():
        return []
    try:
        data = file.read_bytes()
    except OSError as error:
        return [f"{path}: cannot be read ({error.strerror})"]
    if b"\0" in data[:BINARY_PROBE_BYTES]:
        return []  # binary: only its kind and path are checked
    lines = [
        str(number)
        for number, line in enumerate(data.decode("utf-8", "replace").splitlines(), 1)
        if number not in skip_lines and RUN_UUID.search(line)
    ]
    if not lines:
        return []
    return [f"{path}: text holds a run folder name with a UUID (line {', '.join(lines)})"]


def check(root: Path, paths: list[str]) -> tuple[list[str], int]:
    """Return (unwaived findings, number of waived findings)."""
    approved, unlinked, row_lines = read_approvals(root)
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
        # APPROVED.md names approved paths, which may themselves hold a run folder name.
        found.extend(content_findings(root, path, row_lines if path == APPROVED_PATH else set()))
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

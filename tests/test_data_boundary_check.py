"""T-016: the data-boundary check (DRS-REQ-016, ADR-0015 decision 8)."""

from __future__ import annotations

import codecs
import os
import subprocess
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
TOOL = REPO / "tools" / "data_boundary_check.py"
WORKFLOW = REPO / ".github" / "workflows" / "data-boundary.yml"
APPROVED = "test/fixtures/APPROVED.md"
VALID_LINK = "https://github.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-20137499"
APPROVED_HEADER = "# Approved fixtures\n\n| Path | Approval link | Description |\n| --- | --- | --- |\n"

# Built at run time so that this file holds no run folder name with a UUID.
RUN_NAME = "run-" + str(uuid.UUID(int=0x0123456789ABCDEF0123456789ABCDEF)).upper()

CASES = {
    "det": ("fixtures/trace.det", b"\x00DETT\x01\x02"),
    "nitrace": ("fixtures/io.nitrace", b"\x00\x01NITRACE"),
    "tdms": ("fixtures/run.tdms", b"TDSm\x00\x00\x00\x00"),
    "tdms_index": ("fixtures/run.tdms_index", b"TDSh\x00\x00\x00\x00"),
    "png": ("fixtures/frame.PNG", b"\x89PNG\r\n\x1a\n\x00\x00"),
    "jsonl": ("fixtures/resources.jsonl", b'{"t": 0}\n'),
    "capture.json": ("fixtures/capture.json", b"{}\n"),
    "ring.json": ("fixtures/ring.json", b"{}\n"),
    "uuid in path": (f"captures/{RUN_NAME}/notes.txt", b"invented notes\n"),
    "uuid in text": ("docs/notes.md", f"Captured in {RUN_NAME.lower()}.\n".encode()),
}


def git(repo: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-C", str(repo), "-c", "user.name=test", "-c", "user.email=test@example.invalid",
         "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", *args],
        check=True, capture_output=True,
    )


def run_check(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-B", str(TOOL), "--root", str(root)], capture_output=True, text=True, check=False
    )


class DataBoundaryCheckTest(unittest.TestCase):
    def make_repo(self, files: dict[str, bytes]) -> Path:
        temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(temp.cleanup)
        repo = Path(temp.name)
        git(repo, "init", "--quiet")
        self.commit(repo, {"README.md": b"# test\n", **files}, "test commit")
        return repo

    def commit(self, repo: Path, files: dict[str, bytes], message: str) -> None:
        for path, data in files.items():
            target = repo / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        git(repo, "add", "--", *files)
        git(repo, "commit", "--quiet", "-m", message)

    def approve(self, repo: Path, rows: str) -> None:
        self.commit(repo, {APPROVED: (APPROVED_HEADER + rows).encode()}, "approve")

    def assert_fails_naming(self, repo: Path, path: str) -> None:
        result = run_check(repo)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        findings = [line for line in result.stdout.splitlines() if line.startswith("data-boundary: FAIL: ")]
        self.assertTrue(findings, result.stdout)
        self.assertTrue(all(f"FAIL: {path}: " in line for line in findings), result.stdout)

    def assert_passes(self, repo: Path) -> None:
        result = run_check(repo)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(len(result.stdout.splitlines()), 1, result.stdout)
        self.assertIn("data-boundary: PASS: ", result.stdout)

    def test_each_refused_case_fails_until_approved_with_a_link(self) -> None:
        for case, (path, data) in CASES.items():
            with self.subTest(case=case):
                repo = self.make_repo({path: data})
                self.assert_fails_naming(repo, path)
                self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test data |\n")
                self.assert_passes(repo)

    def test_a_row_without_a_valid_link_waives_nothing(self) -> None:
        path = "fixtures/resources.jsonl"
        links = [
            "",
            "https://github.com/svelderrainruiz/ecosystem/discussions/25",
            "https://github.com/svelderrainruiz/ecosystem/discussions/250#discussioncomment-1",
            "https://github.com/svelderrainruiz/ecosystem/discussions/24#discussioncomment-20137499",
            "https://github.com/someone-else/ecosystem/discussions/25#discussioncomment-20137499",
            "https://github.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-",
            "https://github.com/svelderrainruiz/ecosystem/discussions/25#discussioncomment-1x",
            f"{VALID_LINK} see also",
            f"approved: {VALID_LINK}",
            f"`{VALID_LINK}`",
        ]
        for link in links:
            with self.subTest(link=link):
                repo = self.make_repo({path: b'{"t": 0}\n'})
                self.approve(repo, f"| `{path}` | {link} | Invented test data |\n")
                self.assert_fails_naming(repo, path)
        for cell in (path, f"`{path}` extra", f"`{path}` `other.txt`", f"` {path}`", f"``{path}``"):
            with self.subTest(cell=cell):
                repo = self.make_repo({path: b'{"t": 0}\n'})
                self.approve(repo, f"| {cell} | {VALID_LINK} | Invented test data |\n")
                self.assert_fails_naming(repo, path)

    def test_an_approval_list_with_links_or_brackets_is_refused(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        row = f"| `{path}` | {VALID_LINK} | Example only |\n"
        cases = {
            "label pointing elsewhere": f"{APPROVED_HEADER}| `{path}` | [{VALID_LINK}](https://example.invalid/) | x |\n",
            "link label around the URL": f"{APPROVED_HEADER}| `{path}` | [D5]({VALID_LINK}) | x |\n",
            "reference definition": f"{APPROVED_HEADER}{row}\n[x]: https://example.invalid\n",
        }
        for name, text in cases.items():
            with self.subTest(case=name):
                self.commit(repo, {APPROVED: text.encode()}, name)
                result = run_check(repo)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(f"FAIL: {APPROVED}: refused: APPROVED.md must not contain links or brackets",
                              result.stdout)
                self.assertIn(f"FAIL: {path}: refused file kind .jsonl", result.stdout)

    def test_a_directory_row_or_a_fenced_example_waives_nothing(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        self.approve(repo, f"| `fixtures/` | {VALID_LINK} | Whole folder |\n| `fixtures` | {VALID_LINK} | Folder |\n")
        self.assert_fails_naming(repo, path)
        fenced = f"```markdown\n| `{path}` | {VALID_LINK} | Example |\n```\n"
        self.commit(repo, {APPROVED: (APPROVED_HEADER + "\n" + fenced).encode()}, "example")
        self.assert_fails_naming(repo, path)

    def test_an_approved_row_masks_only_the_path_cell_of_a_tracked_path(self) -> None:
        path = f"captures/{RUN_NAME}/notes.txt"
        repo = self.make_repo({path: b"invented notes\n"})
        self.approve(repo, f"| `{path}` | {VALID_LINK} | Derived from {RUN_NAME} |\n")
        self.assert_fails_naming(repo, APPROVED)
        self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test data |\n")
        self.assert_passes(repo)
        untracked = f"captures/{RUN_NAME.lower()}/other.txt"
        self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test data |\n"
                           f"| `{untracked}` | {VALID_LINK} | Not tracked |\n")
        self.assert_fails_naming(repo, APPROVED)

    def test_paths_limits_the_scan_not_the_tracked_paths_that_masks_follow(self) -> None:
        path = f"captures/{RUN_NAME}/notes.txt"
        repo = self.make_repo({path: b"invented notes\n"})
        self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test data |\n")
        result = subprocess.run([sys.executable, "-B", str(TOOL), "--root", str(repo), "--paths", APPROVED],
                                capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("data-boundary: PASS: 1 files checked", result.stdout)

    def test_the_approval_list_never_waives_itself(self) -> None:
        repo = self.make_repo({})
        self.approve(repo, f"Captured in {RUN_NAME}.\n\n| `{APPROVED}` | {VALID_LINK} | Itself |\n")
        self.assert_fails_naming(repo, APPROVED)

    def test_a_fence_closes_only_on_its_own_character_and_length(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        for fenced in (
            f"````markdown\n~~~\n| `{path}` | {VALID_LINK} | Example |\n```\n````\n",
            f"~~~~\n```\n~~~\n| `{path}` | {VALID_LINK} | Example |\n~~~~\n",
        ):
            with self.subTest(fenced=fenced):
                self.commit(repo, {APPROVED: (APPROVED_HEADER + "\n" + fenced).encode()}, "example")
                self.assert_fails_naming(repo, path)

    def test_text_with_a_byte_order_mark_is_scanned(self) -> None:
        text = f"Captured in {RUN_NAME}.\n"
        encodings = {
            "utf-8-sig": text.encode("utf-8-sig"),
            "utf-16-le": codecs.BOM_UTF16_LE + text.encode("utf-16-le"),
            "utf-16-be": codecs.BOM_UTF16_BE + text.encode("utf-16-be"),
            "utf-32-le": codecs.BOM_UTF32_LE + text.encode("utf-32-le"),
            "utf-32-be": codecs.BOM_UTF32_BE + text.encode("utf-32-be"),
        }
        for encoding, data in encodings.items():
            with self.subTest(encoding=encoding):
                path = f"exports/notes-{encoding}.txt"
                repo = self.make_repo({path: data})
                self.assert_fails_naming(repo, path)
                self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test data |\n")
                self.assert_passes(repo)

    def test_rows_in_indented_code_waive_nothing(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        row = f"| `{path}` | {VALID_LINK} | Example |"
        for hidden in (f"Text.\n\n    {row}\n", f"\t{row}\n"):
            with self.subTest(hidden=hidden):
                self.commit(repo, {APPROVED: (APPROVED_HEADER + "\n" + hidden).encode()}, "hidden row")
                self.assert_fails_naming(repo, path)
        self.commit(repo, {APPROVED: (APPROVED_HEADER + row + "\n").encode()}, "row")
        self.assert_passes(repo)

    def test_an_approval_list_with_raw_html_is_refused(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        row = f"| `{path}` | {VALID_LINK} | Example |"
        for comment in (
            f"<!--\n{row}\n-->\n",
            f"<!-- note\n\n{row}\n\nend -->\n",
            f"<!-- unclosed\n{row}\n",
            f"<!-- a note -->\n{row}\n",
            f"Type <!-- to open a comment.\n\n```text\n-->\n{row}\n```\n",
            f"<!--\n```\n-->\n```\n-->\n{row}\n",
            f"```text\nType <!-- to open a comment.\n```\n\n{row}\n",
            f"<pre>\n{row}\n</pre>\n",
            f"<details>\n<summary>Example</summary>\n\n{row}\n\n</details>\n",
            f"{row}\nSee the <span>example</span> above.\n",
            f"| `{path}` | <{VALID_LINK}> | Example |\n",
        ):
            with self.subTest(comment=comment):
                self.commit(repo, {APPROVED: (APPROVED_HEADER + "\n" + comment).encode()}, "comment")
                result = run_check(repo)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(f"FAIL: {APPROVED}: refused: APPROVED.md must not contain raw HTML or `<`", result.stdout)
                self.assertIn(f"FAIL: {path}: refused file kind .jsonl", result.stdout)

    def test_an_approval_list_that_is_not_printable_ascii_is_refused(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        row = f"| `{path}` | {VALID_LINK} | Example |"
        cases = {
            "U+2028 in indented code": f"    example\u2028{row}\n",
            "VT before a closing fence": f"```text\nexample\v```\n{row}\n```\n",
            **{f"U+{ord(char):04X}": f"Note{char}\n{row}\n" for char in "\x01\f\x1c\x1d\x1e\x1f\x85\u2029"},
            "U+00A0 after a closing fence": f"```text\nexample\n```\u00a0\n{row}\n```\n",
            "U+3000 after a closing fence": f"```text\nexample\n```\u3000\n{row}\n```\n",
            "a non-ASCII letter in a description": f"| `{path}` | {VALID_LINK} | Exempl\u00e9 |\n",
        }
        for name, text in cases.items():
            with self.subTest(case=name):
                self.commit(repo, {APPROVED: (APPROVED_HEADER + "\n" + text).encode()}, "control")
                result = run_check(repo)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(f"FAIL: {APPROVED}: refused: APPROVED.md must be printable ASCII", result.stdout)
                self.assertIn(f"FAIL: {path}: refused file kind .jsonl", result.stdout)

    def test_rows_outside_a_column_0_table_waive_nothing(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        row = f"| `{path}` | {VALID_LINK} | Example only |"
        table = "| Path | Approval link | Description |\n| --- | --- | --- |\n"
        cases = {
            "indented by one space": f"# Approved fixtures\n\n{table} {row}\n",
            "no header or delimiter": f"# Approved fixtures\n\n{row}\n",
            "after a blank line": f"# Approved fixtures\n\n{table}\n{row}\n",
            "after a paragraph line": f"# Approved fixtures\n\nNote\n{table}{row}\n",
        }
        for name, text in cases.items():
            with self.subTest(case=name):
                self.commit(repo, {APPROVED: text.encode()}, name)
                self.assert_fails_naming(repo, path)
        self.commit(repo, {APPROVED: f"# Approved fixtures\n\n{table}{row}\n".encode()}, "a real table")
        self.assert_passes(repo)

    def test_a_date_prefixed_prose_line_is_not_a_list(self) -> None:
        # GitHub renders "2026.12.05 approved" as a paragraph (gh api markdown -f mode=gfm).
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        table = f"| Path | Approval link | Description |\n| --- | --- | --- |\n| `{path}` | {VALID_LINK} | x |\n"
        text = f"# Approved fixtures\n\n2026.12.05 approved\n2026)05 noted\n\n{table}"
        self.commit(repo, {APPROVED: text.encode()}, "prose")
        self.assert_passes(repo)

    def test_an_approval_list_with_a_list_or_a_block_quote_is_refused(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        row = f"| `{path}` | {VALID_LINK} | Example only |"
        cases = {
            "bulleted fence": f"# Approved fixtures\n\n- ```text\n  {row}\n  ```\n",
            "ordered fence": f"# Approved fixtures\n\n1. ```text\n   {row}\n   ```\n",
            "quoted row": f"# Approved fixtures\n\n> {row}\n",
            "list item after the table": f"{APPROVED_HEADER}{row}\n\n2) Note\n",
            "1. x": f"{APPROVED_HEADER}{row}\n\n1. x\n",
            "1) at the end of a line": f"{APPROVED_HEADER}{row}\n\n1)\n",
            "1. and a tab": f"{APPROVED_HEADER}{row}\n\n1.\tx\n",
        }
        for name, text in cases.items():
            with self.subTest(case=name):
                self.commit(repo, {APPROVED: text.encode()}, name)
                result = run_check(repo)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(f"FAIL: {APPROVED}: refused: APPROVED.md must not contain lists or block quotes",
                              result.stdout)
                self.assertIn(f"FAIL: {path}: refused file kind .jsonl", result.stdout)

    def test_an_approval_list_with_an_escape_or_a_character_reference_is_refused(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        row = f"| `{path}` | {VALID_LINK} | Example only |"
        cases = {
            "escaped pipe in the header": (
                f"# Approved fixtures\n\n| Path \\| Approval link | Description |\n| --- | --- | --- |\n{row}\n",
                "backslashes"),
            "&#124; in a cell": (f"{APPROVED_HEADER}{row}\n| `other.txt` | x &#124; y | z |\n",
                                 "character references"),
            "&vert; in a cell": (f"{APPROVED_HEADER}| `{path}` &vert; x | {VALID_LINK} | Example |\n",
                                 "character references"),
        }
        for name, (text, reason) in cases.items():
            with self.subTest(case=name):
                self.commit(repo, {APPROVED: text.encode()}, name)
                result = run_check(repo)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(f"FAIL: {APPROVED}: refused: APPROVED.md must not contain {reason}", result.stdout)
                self.assertIn(f"FAIL: {path}: refused file kind .jsonl", result.stdout)

    def test_fences_follow_github(self) -> None:
        # Rendered with `gh api markdown -f mode=gfm`: only the last case shows the table outside a code block.
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        fence = "`" * 3
        table = f"| Path | Approval link | Description |\n| --- | --- | --- |\n| `{path}` | {VALID_LINK} | x |\n"
        head = "# Approved fixtures\n\n"
        for name, text in {
            "info string with a backtick, then a real fence": f"{head}{fence}text`\n{fence}\n\n{table}",
            "inside a fence: a backtick run with a backtick later": f"{head}{fence}text\n{fence} `x`\n{fence}\n\n{table}",
        }.items():
            with self.subTest(case=name):
                self.commit(repo, {APPROVED: text.encode()}, name)
                result = run_check(repo)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(f"FAIL: {APPROVED}: refused: APPROVED.md has an invalid code fence", result.stdout)
                self.assertIn(f"FAIL: {path}: refused file kind .jsonl", result.stdout)
        with self.subTest(case="closing-looking line with trailing text stays inside the fence"):
            self.commit(repo, {APPROVED: f"{head}{fence}text\n{fence} x\n\n{table}{fence}\n".encode()}, "open")
            self.assert_fails_naming(repo, path)
        with self.subTest(case="closing-looking line with trailing text, then a real close"):
            self.commit(repo, {APPROVED: f"{head}{fence}text\n{fence} x\n{fence}\n\n{table}".encode()}, "closed")
            self.assert_passes(repo)

    def test_the_index_is_scanned_not_the_working_tree(self) -> None:
        text = f"Captured in {RUN_NAME}.\n".encode()
        with self.subTest(case="deleted from the working tree"):
            repo = self.make_repo({"docs/notes.md": text})
            (repo / "docs/notes.md").unlink()
            self.assert_fails_naming(repo, "docs/notes.md")
        with self.subTest(case="working tree clean, index holds a run name"):
            repo = self.make_repo({"docs/notes.md": text})
            (repo / "docs/notes.md").write_bytes(b"clean\n")
            self.assert_fails_naming(repo, "docs/notes.md")
        with self.subTest(case="index clean, working tree holds a run name"):
            repo = self.make_repo({"docs/notes.md": b"clean\n"})
            (repo / "docs/notes.md").write_bytes(text)
            self.assert_passes(repo)
        with self.subTest(case="an approval list deleted from the working tree still waives"):
            path = "fixtures/resources.jsonl"
            repo = self.make_repo({path: b'{"t": 0}\n'})
            self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test data |\n")
            (repo / APPROVED).unlink()
            self.assert_passes(repo)

    def test_a_gitlink_or_an_unreadable_blob_is_a_finding(self) -> None:
        repo = self.make_repo({})
        head = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, check=True,
                              text=True).stdout.strip()
        git(repo, "update-index", "--add", "--cacheinfo", f"160000,{head},vendor/sub")
        result = run_check(repo)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("FAIL: vendor/sub: refused: a submodule (gitlink) cannot be scanned", result.stdout)
        missing = "1" * len(head)
        git(repo, "update-index", "--add", "--info-only", "--cacheinfo", f"100644,{missing},docs/lost.md")
        result = run_check(repo)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("FAIL: docs/lost.md: cannot be read\n", result.stdout)

    def test_git_lfs_content_or_a_filter_attribute_is_a_finding(self) -> None:
        pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:" + b"0" * 64 + b"\nsize 4096\n"

        def stage_blob(repo: Path, path: str, data: bytes) -> None:
            sha = subprocess.run(["git", "-C", str(repo), "hash-object", "-w", "--stdin"], input=data,
                                 capture_output=True, check=True).stdout.decode().strip()
            git(repo, "update-index", "--add", "--cacheinfo", f"100644,{sha},{path}")
            git(repo, "commit", "--quiet", "-m", "stage")

        with self.subTest(case="an LFS pointer for a *.txt filter=lfs path"):
            repo = self.make_repo({".gitattributes": b"*.txt filter=lfs diff=lfs merge=lfs -text\n"})
            stage_blob(repo, "docs/runs.txt", pointer)
            result = run_check(repo)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertIn("FAIL: docs/runs.txt: refused: Git LFS content cannot be checked", result.stdout)
            self.assertIn("FAIL: docs/runs.txt: refused: its filter attribute is set (filter=lfs)", result.stdout)
        with self.subTest(case="a filter attribute on plain content"):
            repo = self.make_repo({".gitattributes": b"*.txt filter=lfs -text\n"})
            stage_blob(repo, "docs/notes.txt", b"clean\n")
            self.assert_fails_naming(repo, "docs/notes.txt")
        with self.subTest(case="an LFS pointer without an attribute"):
            repo = self.make_repo({})
            stage_blob(repo, "docs/notes.md", pointer)
            self.assert_fails_naming(repo, "docs/notes.md")
        with self.subTest(case="an unset filter attribute is no finding"):
            repo = self.make_repo({".gitattributes": b"*.txt -filter\n"})
            stage_blob(repo, "docs/notes.txt", b"clean\n")
            self.assert_passes(repo)

    def test_a_filter_driver_named_like_a_sentinel_is_a_finding(self) -> None:
        path = "fixtures/resources.jsonl"
        cases = {
            "filter=unset": {".gitattributes": b"*.txt filter=unset\n"},
            "filter=unspecified": {".gitattributes": b"*.txt filter=unspecified -text\n"},
            "macro unset": {".gitattributes": b"[attr]raw filter=unset\n*.txt raw\n"},
            "macro unspecified": {".gitattributes": b"[attr]raw -text filter=unspecified\n*.txt raw\n"},
            "nested": {"docs/.gitattributes": b"*.txt filter=unset\n"},
            "CR separator": {".gitattributes": b"*.txt\rfilter=unset\n"},
            "CR separator in a macro": {".gitattributes": b"[attr]m\rfilter=unspecified\n*.txt m\n"},
            "CRLF": {".gitattributes": b"*.txt filter=unset\r\n"},
            "two CRs": {".gitattributes": b"*.txt\r\rfilter=unset\n"},
            "no trailing newline": {".gitattributes": b"*.txt filter=unspecified"},
            "leading whitespace": {".gitattributes": b" \t\r*.txt filter=unset\n"},
            "quoted pattern": {".gitattributes": b'"a b.txt" filter=unset\n'},
            "macro through a macro": {".gitattributes": b"[attr]a filter=unset\n[attr]b a\n*.txt b\n"},
            "unset before a NUL": {".gitattributes": b"*.txt filter=unset\0ignored\n"},
            "unspecified before a NUL": {".gitattributes": b"*.txt filter=unspecified\0x\n"},
        }
        for case, files in cases.items():
            with self.subTest(case=case):
                repo = self.make_repo({**files, "docs/notes.txt": b"clean\n", path: b'{"t": 0}\n'})
                self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test data |\n")
                result = run_check(repo)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("filter driver name is ambiguous with git's sentinels", result.stdout)
                self.assertIn(f"FAIL: {APPROVED}: refused: ", result.stdout)
                self.assertIn(f"FAIL: {path}: refused file kind .jsonl", result.stdout)

    def test_a_sentinel_filter_name_in_a_gitattributes_comment_is_no_finding(self) -> None:
        path = "fixtures/resources.jsonl"
        # git check-attr reports no filter for each: a whole LF line is a comment, and nothing after a NUL is read.
        for attributes in (b"# Avoid filter=unset\n", b"  \t# filter=unset\n", b"#x\rfilter=unset\n",
                           b"*.txt -text\0\n*.txt filter=unset\n"):
            with self.subTest(attributes=attributes):
                repo = self.make_repo({".gitattributes": attributes, "docs/notes.txt": b"clean\n",
                                       path: b'{"t": 0}\n'})
                self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test data |\n")
                self.assert_passes(repo)

    def test_an_approval_never_waives_content_that_was_not_scanned(self) -> None:
        pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:" + b"0" * 64 + b"\nsize 4096\n"
        for path in ("vendor/sub", "docs/lost.md", "fixtures/resources.jsonl"):
            with self.subTest(path=path):
                repo = self.make_repo({})
                head = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True,
                                      check=True, text=True).stdout.strip()
                pointer_sha = subprocess.run(["git", "-C", str(repo), "hash-object", "-w", "--stdin"],
                                             input=pointer, capture_output=True, check=True).stdout.decode().strip()
                entry = {
                    "vendor/sub": ["--cacheinfo", f"160000,{head},{path}"],
                    "docs/lost.md": ["--info-only", "--cacheinfo", f"100644,{'1' * len(head)},{path}"],
                    "fixtures/resources.jsonl": ["--cacheinfo", f"100644,{pointer_sha},{path}"],
                }[path]
                git(repo, "update-index", "--add", *entry)
                # Staged, not committed: a commit cannot hold a missing blob, and the check reads the index.
                (repo / APPROVED).parent.mkdir(parents=True, exist_ok=True)
                (repo / APPROVED).write_bytes(
                    (APPROVED_HEADER + f"| `{path}` | {VALID_LINK} | Invented test entry |\n").encode())
                git(repo, "add", "--", APPROVED)
                result = run_check(repo)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(f"FAIL: {path}: approval cannot waive ", result.stdout)
                self.assertNotIn("PASS", result.stdout)

    def test_a_symlink_target_in_the_index_is_scanned(self) -> None:
        repo = self.make_repo({})
        cases = {
            "notes-link": f"captures/{RUN_NAME}/notes.txt".encode(),
            "fixtures/frame.png": b"harmless-target.txt",
        }
        for path, target in cases.items():
            with self.subTest(path=path):
                sha = subprocess.run(["git", "-C", str(repo), "hash-object", "-w", "--stdin"], input=target,
                                     capture_output=True, check=True).stdout.decode().strip()
                git(repo, "update-index", "--add", "--cacheinfo", f"120000,{sha},{path}")
                git(repo, "commit", "--quiet", "-m", "link")
                self.assert_fails_naming(repo, path)
                self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test link |\n")
                self.assert_passes(repo)
                git(repo, "rm", "--quiet", "--cached", path)
                self.commit(repo, {APPROVED: APPROVED_HEADER.encode()}, "unlink")

    def test_a_symlink_is_scanned_not_followed(self) -> None:
        repo = self.make_repo({"plain.txt": b"invented\n"})
        link = repo / "notes-link"
        try:
            os.symlink(f"captures/{RUN_NAME}/notes.txt", link)
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"os.symlink is unavailable ({type(error).__name__})")
        git(repo, "-c", "core.symlinks=true", "add", "notes-link")
        git(repo, "commit", "--quiet", "-m", "dangling link")
        self.assert_fails_naming(repo, "notes-link")
        result = subprocess.run([sys.executable, "-B", str(TOOL), "--root", str(repo), "--paths", "notes-link"],
                                capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("FAIL: notes-link: symbolic link target holds", result.stdout)

    def test_a_short_run_name_passes(self) -> None:
        repo = self.make_repo({
            "docs/adr.md": b"The canonical capture run-a79502ec holds all of these kinds.\n",
            "assets/blob.bin": b"\x00\x01\xff\xfe" + b"run-a79502ec" + bytes(range(256)),
        })
        self.assert_passes(repo)

    def test_a_nul_byte_does_not_hide_a_run_name(self) -> None:
        cases = {
            "docs/stray-nul.md": b"\0notes\n" + RUN_NAME.encode() + b"\n",
            "assets/blob.bin": b"\x00\x01" + RUN_NAME.encode(),
            "exports/utf-16le-no-bom.txt": f"Captured in {RUN_NAME}.\n".encode("utf-16-le"),
            "exports/utf-16be-no-bom.txt": f"Captured in {RUN_NAME}.\n".encode("utf-16-be"),
            "exports/utf-32le-no-bom.txt": f"Captured in {RUN_NAME}.\n".encode("utf-32-le"),
            "exports/utf-32be-no-bom.txt": f"Captured in {RUN_NAME}.\n".encode("utf-32-be"),
            "exports/bom16le-ascii.txt": codecs.BOM_UTF16_LE + f"Captured in {RUN_NAME}.\n".encode("ascii"),
            "exports/bom16be-ascii.txt": codecs.BOM_UTF16_BE + f"Captured in {RUN_NAME}.\n".encode("ascii"),
            "exports/bom32le-ascii.txt": codecs.BOM_UTF32_LE + f"Captured in {RUN_NAME}.\n".encode("ascii"),
            "exports/offset-utf-16le.txt": b"\x01" + f"Captured in {RUN_NAME}.\n".encode("utf-16-le"),
        }
        for path, data in cases.items():
            with self.subTest(path=path):
                repo = self.make_repo({path: data})
                self.assert_fails_naming(repo, path)
                self.approve(repo, f"| `{path}` | {VALID_LINK} | Invented test data |\n")
                self.assert_passes(repo)

    def test_an_approval_list_with_a_nul_byte_is_refused(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        rows = f"| `{path}` | {VALID_LINK} | Invented test data |\n"
        for data in ((APPROVED_HEADER + rows + f"\0{RUN_NAME}\n").encode(),
                     (APPROVED_HEADER + rows).encode() + b"\xff\n"):
            with self.subTest(data=data[-40:]):
                self.commit(repo, {APPROVED: data}, "approval list")
                result = run_check(repo)
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn(f"FAIL: {APPROVED}: refused: ", result.stdout)
                self.assertIn(f"FAIL: {path}: refused file kind .jsonl", result.stdout)

    def assert_approval_list_refused(self, repo: Path, path: str) -> None:
        result = run_check(repo)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(f"FAIL: {APPROVED}: refused: ", result.stdout)
        self.assertIn(f"FAIL: {path}: refused file kind .jsonl", result.stdout)

    def test_an_approval_list_behind_an_ancestor_link_in_the_index_is_refused(self) -> None:
        path = "fixtures/resources.jsonl"
        row = f"| `{path}` | {VALID_LINK} | Invented test data |\n"
        repo = self.make_repo({path: b'{"t": 0}\n', "approval-src/fixtures/APPROVED.md": (APPROVED_HEADER + row).encode()})
        sha = subprocess.run(["git", "-C", str(repo), "hash-object", "-w", "--stdin"], input=b"approval-src",
                             capture_output=True, check=True).stdout.decode().strip()
        git(repo, "update-index", "--add", "--cacheinfo", f"120000,{sha},test")
        git(repo, "commit", "--quiet", "-m", "ancestor link")
        (repo / APPROVED).parent.mkdir(parents=True)
        (repo / APPROVED).write_bytes((APPROVED_HEADER + row).encode())
        self.assert_approval_list_refused(repo, path)

    def test_an_untracked_approval_list_is_refused(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        (repo / APPROVED).parent.mkdir(parents=True)
        (repo / APPROVED).write_bytes((APPROVED_HEADER + f"| `{path}` | {VALID_LINK} | Invented |\n").encode())
        self.assert_approval_list_refused(repo, path)

    def test_an_approval_list_behind_an_ancestor_link_on_disk_is_refused(self) -> None:
        path = "fixtures/resources.jsonl"
        row = f"| `{path}` | {VALID_LINK} | Invented test data |\n"
        repo = self.make_repo({path: b'{"t": 0}\n', "approval-src/fixtures/APPROVED.md": (APPROVED_HEADER + row).encode()})
        try:
            os.symlink("approval-src", repo / "test", target_is_directory=True)
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"os.symlink is unavailable ({type(error).__name__})")
        git(repo, "-c", "core.symlinks=true", "add", "test")
        git(repo, "commit", "--quiet", "-m", "ancestor link")
        self.assert_approval_list_refused(repo, path)

    def test_the_repository_passes(self) -> None:
        result = run_check(REPO)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("data-boundary: PASS: ", result.stdout)

    def test_the_workflow_runs_the_check_on_pull_requests_and_pushes(self) -> None:
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("\n  pull_request:\n", text)
        self.assertRegex(text, r"\n  push:\n    branches:\n(      - \S+\n)*      - \"?develop\"?\n")
        self.assertIn("python3 -B tools/data_boundary_check.py", text)
        self.assertIn("python3 -B -m unittest discover -s tests", text)


if __name__ == "__main__":
    unittest.main()

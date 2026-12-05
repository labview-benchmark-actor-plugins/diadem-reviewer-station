"""T-016: the data-boundary check (DRS-REQ-016, ADR-0015 decision 8)."""

from __future__ import annotations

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
        git(repo, "add", "--all")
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
                self.approve(repo, f"| `{path}` | [D5]({VALID_LINK}) | Invented test data |\n")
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
        ]
        for link in links:
            with self.subTest(link=link):
                repo = self.make_repo({path: b'{"t": 0}\n'})
                self.approve(repo, f"| `{path}` | {link} | Invented test data |\n")
                self.assert_fails_naming(repo, path)

    def test_a_directory_row_or_a_fenced_example_waives_nothing(self) -> None:
        path = "fixtures/resources.jsonl"
        repo = self.make_repo({path: b'{"t": 0}\n'})
        self.approve(repo, f"| `fixtures/` | {VALID_LINK} | Whole folder |\n| `fixtures` | {VALID_LINK} | Folder |\n")
        self.assert_fails_naming(repo, path)
        fenced = f"```markdown\n| `{path}` | {VALID_LINK} | Example |\n```\n"
        self.commit(repo, {APPROVED: (APPROVED_HEADER + "\n" + fenced).encode()}, "example")
        self.assert_fails_naming(repo, path)

    def test_a_short_run_name_and_binary_content_pass(self) -> None:
        repo = self.make_repo({
            "docs/adr.md": b"The canonical capture run-a79502ec holds all of these kinds.\n",
            "assets/blob.bin": b"\x00\x01" + RUN_NAME.encode(),
        })
        self.assert_passes(repo)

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

import hashlib
import tempfile
import unittest
import zipfile
from pathlib import Path

from test_data_boundary_check import git as git_fixture
from tools.package_release import FILES, git, package_release


class PackageReleaseTest(unittest.TestCase):
    def fixture(self, missing: str = "") -> tuple[Path, Path, str]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "repo"
        root.mkdir()
        git_fixture(root, "init", "--quiet")
        for name in {*FILES, "test/package-only.txt"} - {missing}:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'{"version":"0.1.0"}\n' if name == "package.json" else b"package-only fixture\n")
        git_fixture(root, "add", "-A")
        git_fixture(root, "commit", "--quiet", "-m", "package test")
        return root, root.parent / "output", git(root, "rev-parse", "HEAD").decode().strip()

    def test_zip_contains_only_committed_runtime_files_and_matches_sums(self) -> None:
        root, out, commit = self.fixture()
        (root / "README.md").write_bytes(b"not the committed README\n")
        target = package_release(root, commit, out)
        self.assertEqual(target.name, "diadem-reviewer-station-v0.1.0.zip")
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        self.assertEqual((out / "SHA256SUMS").read_bytes(), f"{digest}  {target.name}\n".encode())
        with zipfile.ZipFile(target) as archive:
            self.assertEqual(archive.namelist(), sorted(FILES))
            self.assertEqual(archive.read("README.md"), b"package-only fixture\n")

    def test_refuse_a_missing_runtime_file_without_creating_outputs(self) -> None:
        root, out, commit = self.fixture(missing="diadem-support.json")
        (root / "diadem-support.json").write_bytes(b"uncommitted placeholder\n")
        with self.assertRaisesRegex(ValueError, "missing runtime files: diadem-support.json"):
            package_release(root, commit, out)
        self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()

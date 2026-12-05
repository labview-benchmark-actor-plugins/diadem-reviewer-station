import hashlib
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from test_data_boundary_check import REPO, RUN_NAME, git as git_fixture
from tools.package_release import FILES, LFS_POINTER, git, package_release

VALIDATION_FILES = {
    "diadem-support.json", "diadem-support.schema.json", "src/diadem-support.mjs",
    "src/requirements-schema.mjs", "src/json-schema.mjs",
    "vendor/ecosystem-requirements/ecosystem-requirements.schema.json",
}


class PackageReleaseTest(unittest.TestCase):
    def fixture(self, missing: str = "", changed: dict[str, bytes] | None = None) -> tuple[Path, Path, str]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "repo"
        root.mkdir()
        git_fixture(root, "init", "--quiet")
        for name in {*FILES, "test/package-only.txt"} - {missing}:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            data = ((REPO / name).read_bytes() if name in VALIDATION_FILES
                    else b'{"version":"0.1.0"}\n' if name == "package.json" else b"package-only fixture\n")
            path.write_bytes((changed or {}).get(name, data))
        git_fixture(root, "add", "-A")
        git_fixture(root, "commit", "--quiet", "-m", "package test")
        return root, root.parent / "output", git(root, "rev-parse", "HEAD").decode().strip()

    def test_zip_contains_only_committed_runtime_files_and_matches_sums(self) -> None:
        root, out, commit = self.fixture()
        (root / "README.md").write_bytes(b"not the committed README\n")
        (root / "diadem-support.json").write_bytes(b"{}\n")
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

    def test_refuse_invalid_committed_support_without_creating_outputs(self) -> None:
        for content in (b"{}\n", b"{invalid JSON\n", b'{"schema":"diadem-support@1","releases":[]}\n'):
            with self.subTest(content=content):
                root, out, commit = self.fixture(changed={"diadem-support.json": content})
                (root / "diadem-support.json").write_bytes((REPO / "diadem-support.json").read_bytes())
                with self.assertRaisesRegex(ValueError, "support manifest failed runtime validation"):
                    package_release(root, commit, out)
                self.assertFalse(out.exists())

    def test_refuse_non_stable_or_unversioned_package_versions(self) -> None:
        for version in ("01.2.3", "0.00.0", "0.1.00", "0.0.0", "0.1.0-preview"):
            with self.subTest(version=version):
                root, out, commit = self.fixture(changed={"package.json": json.dumps({"version": version}).encode()})
                with self.assertRaisesRegex(ValueError, "stable release version"):
                    package_release(root, commit, out)
                self.assertFalse(out.exists())

    def test_refuse_committed_links_without_creating_outputs(self) -> None:
        root, out, _ = self.fixture()
        oid = git(root, "rev-parse", "HEAD:README.md").decode().strip()
        git_fixture(root, "update-index", "--cacheinfo", f"120000,{oid},README.md")
        git_fixture(root, "commit", "--quiet", "-m", "link fixture")
        commit = git(root, "rev-parse", "HEAD").decode().strip()
        with self.assertRaisesRegex(ValueError, "must be a regular committed file"):
            package_release(root, commit, out)
        self.assertFalse(out.exists())

    def test_refuse_lfs_pointers_and_capture_identifiers_without_creating_outputs(self) -> None:
        for content in (LFS_POINTER + b"\n", RUN_NAME.encode("utf-16-le")):
            with self.subTest(content=content):
                root, out, commit = self.fixture(changed={"README.md": content})
                with self.assertRaisesRegex(ValueError, "violates the data boundary"):
                    package_release(root, commit, out)
                self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()

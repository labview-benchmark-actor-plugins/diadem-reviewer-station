import hashlib
import json
import os
import posixpath
import re
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from test_data_boundary_check import REPO, RUN_NAME, git as git_fixture
from tools.package_release import FILES, GATE, LFS_POINTER, REPOSITORY, git, package_release, require_native_evidence

VALIDATION_FILES = {
    "diadem-support.json", "diadem-support.schema.json", "src/diadem-support.mjs",
    "src/drs-findings-draft.schema.json", "src/requirements-schema.mjs", "src/json-schema.mjs",
    "vendor/ecosystem-requirements/ecosystem-requirements.schema.json",
}


def offline_evidence(commit: str) -> None:
    """The documented test-only stand-in for the release gate's GitHub status check."""


# Tracked tools that stay out of the package: npm approve, the laptop's A5/A6 status poster and gate (png.mjs serves
# only them) and the synthetic DIAdem check. No packaged file may reference them.
TOOL_ONLY = {"tools/approve.mjs", "tools/native-evidence.mjs", "tools/native-evidence-gate.mjs", "tools/png.mjs",
             "diadem/check-synthetic.vbs"}
# DRS_DIADEM_STUB names a test folder of stand-ins for the DIAdem registration and automation; tests set it, a station
# never does, so these names are resolved in that folder and are not station files.
STUB_REFERENCES = {("tools/drs-entry.mjs", "registration.json"), ("tools/drs-entry.ps1", "automation.ps1")}


def _code(text: str, suffix: str) -> str:
    """The text without its comments, which name files they do not load."""
    if suffix == ".mjs":
        text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
        prefixes = ("//",)
    elif suffix == ".ps1":
        text = re.sub(r"<#.*?#>", "", text, flags=re.S)
        prefixes = ("#",)
    else:
        prefixes = ("'", "Rem ")
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith(prefixes))


def file_references(source: str) -> tuple[set[str], set[str]]:
    """The station paths a repository script references relatively, and the stub names it resolves in the stub folder."""
    suffix = Path(source).suffix
    if suffix not in {".mjs", ".ps1", ".vbs"}:
        return set(), set()
    code = _code((REPO / source).read_text(encoding="utf-8"), suffix)
    here = posixpath.dirname(source)
    found, stubs = [], set()
    if suffix == ".mjs":
        found += [posixpath.join(here, ref) for ref in re.findall(
            r"""(?:\bfrom\s+|\bimport\(\s*|\bnew URL\(\s*)['"](\.{1,2}/[^'"]*)['"]""", code)]
        for name, folder in re.findall(
                r"""const (\w+) = fileURLToPath\(new URL\(['"](\.{1,2}/[^'"]*/)['"], import\.meta\.url\)\)""", code):
            found += [posixpath.join(here, folder, ref) for ref in re.findall(
                rf"""\bjoin\({name},\s*['"]([^'"]+)['"]\)""", code)]
        stubs |= set(re.findall(r"""\bjoin\(stub,\s*['"]([^'"]+)['"]\)""", code))
    elif suffix == ".ps1":
        found += [f"tools/{ref}" for ref in re.findall(r"Join-Path\s+\$PSScriptRoot\s+'([^']+)'", code)]
        found += re.findall(r"Join-Path\s+\(Split-Path\s+-Parent\s+\$PSScriptRoot\)\s+'([^']+)'", code)
        found += [f"diadem/{ref}" for ref in re.findall(r"'([\w.-]+\.vbs)'", code)]
        found += [f"tools/{ref}" for ref in re.findall(r"\btools[\\/]([\w.-]+\.(?:ps1|mjs))", code)]
        stubs |= set(re.findall(r"Join-Path\s+\$env:DRS_DIADEM_STUB\s+'([^']+)'", code))
    else:
        found += [f"diadem/{ref}" for ref in re.findall(r'\bScript(?:Include|Start|CmdAdd)\(\s*"([^"]+)"', code)]
        # launch.vbs passes review.vbs the station's tools folder; the scripts load .vbs from their own folder.
        found += [f"diadem/{ref}" if ref.endswith(".vbs") else f"tools/{ref}" for ref in re.findall(
            r'\bBuildPath\([^,()]+,\s*"([\w.-]+\.(?:vbs|mjs|ps1))"\)', code)]
    return {posixpath.normpath(ref.replace("\\", "/")) for ref in found}, stubs


def packaged_references() -> tuple[set[tuple[str, str]], set[tuple[str, str]]]:
    """(source, station path) for every relative file reference in a packaged script; and the stub references."""
    refs, stubs = set(), set()
    for source in FILES:
        targets, stub_names = file_references(source)
        refs |= {(source, target) for target in targets}
        stubs |= {(source, name) for name in stub_names}
    return refs, stubs


def reference_closure(entries: list[str]) -> set[str]:
    """The entries and every file they reference, transitively, read from the repository rather than FILES."""
    closure, pending = set(), list(entries)
    while pending:
        source = pending.pop()
        if source in closure:
            continue
        closure.add(source)
        pending += [target for target in file_references(source)[0] if (REPO / target).is_file()]
    return closure


class PackageReleaseTest(unittest.TestCase):
    def fixture(self, missing: str = "", changed: dict[str, bytes] | None = None,
                real: bool = False) -> tuple[Path, Path, str]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "repo"
        root.mkdir()
        git_fixture(root, "init", "--quiet")
        for name in {*FILES, "test/package-only.txt"} - {missing}:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            data = ((REPO / name).read_bytes() if name in VALIDATION_FILES or (real and name in FILES)
                    else b'{"version":"0.1.0"}\n' if name == "package.json" else b"package-only fixture\n")
            path.write_bytes((changed or {}).get(name, data))
        git_fixture(root, "add", "-A")
        git_fixture(root, "commit", "--quiet", "-m", "package test")
        return root, root.parent / "output", git(root, "rev-parse", "HEAD").decode().strip()

    def test_zip_contains_only_committed_runtime_files_and_matches_sums(self) -> None:
        root, out, commit = self.fixture()
        (root / "README.md").write_bytes(b"not the committed README\n")
        (root / "diadem-support.json").write_bytes(b"{}\n")
        target = package_release(root, commit, out, native_evidence=offline_evidence)
        self.assertEqual(target.name, "diadem-reviewer-station-v0.1.0.zip")
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        self.assertEqual((out / "SHA256SUMS").read_bytes(), f"{digest}  {target.name}\n".encode())
        with zipfile.ZipFile(target) as archive:
            self.assertEqual(archive.namelist(), sorted(FILES))
            self.assertEqual(archive.read("README.md"), b"package-only fixture\n")

    def test_unpacked_release_runs_drs_agent(self) -> None:
        """Every module drs-agent imports, the DIAdem driver's included, is in the archive (#55)."""
        version = json.loads((REPO / "package.json").read_bytes())["version"]
        package = json.dumps({"version": version if version != "0.0.0" else "0.1.0"}).encode()
        root, out, commit = self.fixture(real=True, changed={"package.json": package})
        target = package_release(root, commit, out, native_evidence=offline_evidence)
        unpacked = Path(self.enterContext(tempfile.TemporaryDirectory())) / "station"
        with zipfile.ZipFile(target) as archive:
            archive.extractall(unpacked)
        for name in ("src/agent-diadem-driver.mjs", "tools/diadem-agent.ps1", "diadem/agent-bridge.vbs"):
            self.assertTrue((unpacked / name).is_file(), name)
        run = lambda *args, stdin="": subprocess.run(  # noqa: E731
            ["node", *args], cwd=unpacked, input=stdin, capture_output=True, text=True, encoding="utf-8",
            timeout=60, check=False)
        result = run("bin/drs-agent.mjs", "--help")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(result.stdout.startswith("drs-agent [--mcp] [--driver=stub|diadem]"))
        self.assertEqual(result.stderr, "")
        for argv in (["bin/drs-agent.mjs"], ["bin/drs-agent.mjs", "--mcp"], ["bin/drs-agent.mjs", "--driver=diadem"]):
            with self.subTest(argv=argv):
                result = run(*argv)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))

    def test_unpacked_release_compares_two_runs(self) -> None:
        """E4 (#86): the archive holds the compare modules, and its entry step converts two runs and finds both anchors."""
        version = json.loads((REPO / "package.json").read_bytes())["version"]
        package = json.dumps({"version": version if version != "0.0.0" else "0.1.0"}).encode()
        root, out, commit = self.fixture(real=True, changed={"package.json": package})
        target = package_release(root, commit, out, native_evidence=offline_evidence)
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        unpacked = work / "station"
        with zipfile.ZipFile(target) as archive:
            archive.extractall(unpacked)
        for name in ("src/compare.mjs", "diadem/compare.vbs"):
            self.assertTrue((unpacked / name).is_file(), name)
        stub = work / "stub"
        stub.mkdir()
        support = json.loads((unpacked / "diadem-support.json").read_bytes())
        (stub / "registration.json").write_text(json.dumps({
            "productVersion": support["releases"][0]["productVersion"], "bitness": 64,
            "executable": "C:\\NI\\DIAdem\\DIAdem.exe"}), encoding="utf-8")
        run = lambda *args, stdin="", env=None: subprocess.run(  # noqa: E731
            ["node", *args], cwd=unpacked, input=stdin, capture_output=True, text=True, encoding="utf-8",
            timeout=120, check=False, env=env)
        script = ("import { writeSyntheticRun } from './src/synthetic-run.mjs'; const p = process.argv[1]; "
                  "const a = await writeSyntheticRun(p); const b = await writeSyntheticRun(p, { markers: [{ id: 'm-1234-1', "
                  "kind: 'user-marker', label: 'invented user marker', instantMs: 1500, frameIndex: 18 }] }); "
                  "console.log(JSON.stringify([a.runDir, b.runDir]));")
        made = run("--input-type=module", "-e", script, str(work / "runs"))
        self.assertEqual(made.returncode, 0, made.stderr)
        run_a, run_b = json.loads(made.stdout)
        request = json.dumps({"action": "compare", "runFolder": run_a, "compareRunFolder": run_b,
                              "stationRoot": str(work / "out"), "anchorMarker": "m-1234-1"})
        result = run("tools/drs-entry.mjs", stdin=request, env={**os.environ, "DRS_DIADEM_STUB": str(stub)})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        answer = json.loads(result.stdout)
        self.assertEqual((answer["anchor"], answer["anchorA"], answer["anchorB"]), ('marker "m-1234-1"', "1.2345", "1.5"))
        for key in ("tdms", "compareTdms"):
            self.assertTrue(Path(answer[key]).is_file(), key)

    def test_unpacked_release_drafts_findings(self) -> None:
        """DRS-REQ-027: the archive itself, not the manifest that built it, holds the findings entry and every file it
        loads, and its Node.js step drafts findings from a run converted there."""
        version = json.loads((REPO / "package.json").read_bytes())["version"]
        package = json.dumps({"version": version if version != "0.0.0" else "0.1.0"}).encode()
        root, out, commit = self.fixture(real=True, changed={"package.json": package})
        target = package_release(root, commit, out, native_evidence=offline_evidence)
        work = Path(self.enterContext(tempfile.TemporaryDirectory()))
        unpacked = work / "station"
        with zipfile.ZipFile(target) as archive:
            archive.extractall(unpacked)
            archived = set(archive.namelist())
        closure = reference_closure(["tools/draft-findings.ps1"])
        self.assertLessEqual({"tools/draft-findings.ps1", "tools/drs-entry.ps1", "tools/drs-entry.mjs",
                              "src/draft-findings.mjs", "src/drs-findings-draft.schema.json", "src/json-schema.mjs",
                              "src/convert.mjs", "src/trace-check.mjs", "src/tdms-reader.mjs"}, closure)
        self.assertEqual(sorted(closure - archived), [], "the findings entry loads files the archive lacks")
        self.assertEqual(sorted(name for name in closure if not (unpacked / name).is_file()), [])
        run = lambda *args, stdin="": subprocess.run(  # noqa: E731
            ["node", *args], cwd=unpacked, input=stdin, capture_output=True, text=True, encoding="utf-8",
            timeout=120, check=False)
        script = ("import { writeSyntheticRun } from './src/synthetic-run.mjs'; "
                  "import { convertRun } from './src/convert.mjs'; const [parent, stationRoot] = process.argv.slice(1); "
                  "const run = await writeSyntheticRun(parent, { dett: false, visa: false, gpu: false, markers: [], "
                  "resources: { atMs: [0, 1, 2, 5, 6, 7], disks: [], counters: [] } }); "
                  "await convertRun({ runDir: run.runDir, stationRoot }); console.log(JSON.stringify(run.runDir));")
        made = run("--input-type=module", "-e", script, str(work / "runs"), str(work / "out"))
        self.assertEqual(made.returncode, 0, made.stderr)
        request = json.dumps({"action": "draft-findings", "runFolder": json.loads(made.stdout),
                              "stationRoot": str(work / "out")})
        result = run("tools/drs-entry.mjs", stdin=request)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        answer = json.loads(result.stdout)
        self.assertEqual(answer["code"], 0)
        self.assertIn("timing-gap", {draft["kind"] for draft in answer["drafts"]})

    def test_refuse_a_missing_runtime_file_without_creating_outputs(self) -> None:
        root, out, commit = self.fixture(missing="diadem-support.json")
        (root / "diadem-support.json").write_bytes(b"uncommitted placeholder\n")
        with self.assertRaisesRegex(ValueError, "missing runtime files: diadem-support.json"):
            package_release(root, commit, out, native_evidence=offline_evidence)
        self.assertFalse(out.exists())

    def test_refuse_invalid_committed_support_without_creating_outputs(self) -> None:
        for content in (b"{}\n", b"{invalid JSON\n", b'{"schema":"diadem-support@1","releases":[]}\n'):
            with self.subTest(content=content):
                root, out, commit = self.fixture(changed={"diadem-support.json": content})
                (root / "diadem-support.json").write_bytes((REPO / "diadem-support.json").read_bytes())
                with self.assertRaisesRegex(ValueError, "support manifest failed runtime validation"):
                    package_release(root, commit, out, native_evidence=offline_evidence)
                self.assertFalse(out.exists())

    def test_refuse_non_stable_or_unversioned_package_versions(self) -> None:
        for version in ("01.2.3", "0.00.0", "0.1.00", "0.0.0", "0.1.0-preview"):
            with self.subTest(version=version):
                root, out, commit = self.fixture(changed={"package.json": json.dumps({"version": version}).encode()})
                with self.assertRaisesRegex(ValueError, "stable release version"):
                    package_release(root, commit, out, native_evidence=offline_evidence)
                self.assertFalse(out.exists())

    def test_refuse_committed_links_without_creating_outputs(self) -> None:
        root, out, _ = self.fixture()
        oid = git(root, "rev-parse", "HEAD:README.md").decode().strip()
        git_fixture(root, "update-index", "--cacheinfo", f"120000,{oid},README.md")
        git_fixture(root, "commit", "--quiet", "-m", "link fixture")
        commit = git(root, "rev-parse", "HEAD").decode().strip()
        with self.assertRaisesRegex(ValueError, "must be a regular committed file"):
            package_release(root, commit, out, native_evidence=offline_evidence)
        self.assertFalse(out.exists())

    def test_refuse_lfs_pointers_and_capture_identifiers_without_creating_outputs(self) -> None:
        for content in (LFS_POINTER + b"\n", RUN_NAME.encode("utf-16-le")):
            with self.subTest(content=content):
                root, out, commit = self.fixture(changed={"README.md": content})
                with self.assertRaisesRegex(ValueError, "violates the data boundary"):
                    package_release(root, commit, out, native_evidence=offline_evidence)
                self.assertFalse(out.exists())

    def test_refuse_a_commit_without_native_evidence_before_creating_outputs(self) -> None:
        root, out, commit = self.fixture()
        checked = []

        def missing(claimed: str) -> None:
            checked.append(claimed)
            raise ValueError("The release commit lacks native A5 and A6 evidence: FAIL drs/A5: missing")

        with self.assertRaisesRegex(ValueError, "lacks native A5 and A6 evidence: FAIL drs/A5: missing"):
            package_release(root, commit, out, native_evidence=missing)
        self.assertEqual(checked, [commit])
        self.assertFalse(out.exists())

    def test_native_evidence_runs_the_release_gate_on_the_exact_commit(self) -> None:
        commit = "a" * 64
        failing = subprocess.CompletedProcess([], 1, stdout=(
            f"FAIL drs/A5: missing on {commit}; run A5 on the DIAdem laptop.\n"
            f"PASS drs/A6: success on {commit}.\n"
            f"native-evidence gate: FAIL on {commit}\n"), stderr="")
        with mock.patch("tools.package_release.subprocess.run", return_value=failing) as run:
            with self.assertRaisesRegex(ValueError, f"lacks native A5 and A6 evidence: FAIL drs/A5: missing on {commit}; "
                                        "run A5 on the DIAdem laptop\\.$"):
                require_native_evidence(commit)
        self.assertEqual(run.call_args.args[0], ["node", str(GATE), "--repo", REPOSITORY, "--sha", commit])
        self.assertEqual(GATE.name, "native-evidence-gate.mjs")
        with mock.patch("tools.package_release.subprocess.run", return_value=subprocess.CompletedProcess([], 0, "", "")):
            require_native_evidence(commit)
        with mock.patch("tools.package_release.subprocess.run",
                        return_value=subprocess.CompletedProcess([], 2, "", "Usage: node tools/native-evidence-gate.mjs")):
            with self.assertRaisesRegex(ValueError, "evidence: Usage: node tools/native-evidence-gate.mjs$"):
                require_native_evidence(commit)

    def test_every_script_launch_vbs_loads_is_released_and_preflighted(self) -> None:
        launch = (REPO / "diadem" / "launch.vbs").read_text(encoding="utf-8")
        loaded = set(re.findall(r'BuildPath\(folder, "([^"]+\.vbs)"\)', launch))
        self.assertLessEqual({"review.vbs", "report.vbs", "compare.vbs", "requirements.vbs"}, loaded)
        self.assertEqual({f"diadem/{name}" for name in loaded} - set(FILES), set())
        entry = (REPO / "tools" / "drs-entry.ps1").read_text(encoding="utf-8")
        preflight = entry[entry.index("function Get-DrsLaunchScript"):]
        preflight = preflight[:preflight.index("\n}\n") if "\n}\n" in preflight else preflight.index("\r\n}\r\n")]
        self.assertEqual({name for name in loaded if f"'{name}'" not in preflight}, set())

    def test_every_file_a_packaged_script_references_is_packaged(self) -> None:
        """The package is closed: what a packaged .mjs imports, a .ps1 dot-sources or starts, a .vbs loads (#93)."""
        refs, stubs = packaged_references()
        packaged = set(FILES)
        folders = {posixpath.dirname(name) for name in packaged}
        missing = sorted(f"{source} -> {target}" for source, target in refs
                         if target not in packaged and target not in folders)
        self.assertEqual(missing, [], "packaged files reference files that are not in FILES")
        # The scan still sees each kind of reference, so a changed spelling cannot empty it.
        self.assertLessEqual({
            ("tools/drs-entry.mjs", "src/trace-check.mjs"), ("tools/drs-entry.mjs", "diadem-support.json"),
            ("tools/station-marker.mjs", "src/convert.mjs"), ("src/agent-diadem-driver.mjs", "tools/diadem-agent.ps1"),
            ("src/diadem-support.mjs", "tools/diadem-registration.ps1"), ("tools/check-traces.ps1", "tools/drs-entry.ps1"),
            ("tools/drs-entry.ps1", "tools/drs-entry.mjs"), ("tools/drs-entry.ps1", "diadem/launch.vbs"),
            ("tools/diadem-agent.ps1", "diadem/agent-bridge.vbs"), ("diadem/launch.vbs", "diadem/review.vbs"),
            ("diadem/review.vbs", "tools/station-marker.mjs"),
            ("diadem/report.vbs", "tools/check-report-target.mjs"),
            ("tools/check-report-target.mjs", "src/convert.mjs"),
        }, refs)
        self.assertEqual(stubs, STUB_REFERENCES)
        self.assertEqual(TOOL_ONLY & packaged, set())
        self.assertEqual({target for _, target in refs} & TOOL_ONLY, set())

    def test_the_trace_check_entry_that_lba_runs_is_packaged(self) -> None:
        """LBA looks for tools/check-traces.ps1 in the pinned station; without it, LBA skips the check (DRS-REQ-024)."""
        self.assertIn("tools/check-traces.ps1", FILES)
        self.assertIn("src/trace-check.mjs", FILES)


if __name__ == "__main__":
    unittest.main()

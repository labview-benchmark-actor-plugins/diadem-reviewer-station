#!/usr/bin/env python3
"""Build a DRS release ZIP and checksum from committed runtime files; never publish."""

import argparse
import hashlib
import io
import json
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from tools.data_boundary_check import LFS_POINTER, RUN_UUID_BYTES, git


FILES = (
    "LICENSE",
    "README.md",
    "bin/drs-agent.mjs",
    "bin/drs-convert.mjs",
    "bin/drs-requirements.mjs",
    "diadem-support.json",
    "diadem-support.schema.json",
    "diadem/agent-bridge.vbs",
    "diadem/compare.vbs",
    "diadem/launch.vbs",
    "diadem/report.vbs",
    "diadem/requirements.vbs",
    "diadem/review.vbs",
    "diadem/time-steps.vbs",
    "docs/agent-api.md",
    "package.json",
    "src/agent-command.schema.json",
    "src/agent-contract.mjs",
    "src/agent-diadem-driver.mjs",
    "src/agent-driver.mjs",
    "src/agent-stdio.mjs",
    "src/agent-store.mjs",
    "src/agent-stub.mjs",
    "src/agent.mjs",
    "src/bounded-read.mjs",
    "src/compare.mjs",
    "src/convert.mjs",
    "src/correlate.mjs",
    "src/dett.mjs",
    "src/diadem-support.mjs",
    "src/drs-findings-draft.schema.json",
    "src/draft-findings.mjs",
    "src/json-schema.mjs",
    "src/refusal.mjs",
    "src/requirements-schema.mjs",
    "src/requirements.mjs",
    "src/synthetic-run.mjs",
    "src/tdms-reader.mjs",
    "src/tdms-writer.mjs",
    "src/text-exports.mjs",
    "src/trace-check.mjs",
    "src/uniform.mjs",
    "tools/check-traces.ps1",
    "tools/check-report-target.mjs",
    "tools/diadem-agent.ps1",
    "tools/diadem-registration.ps1",
    "tools/draft-findings.ps1",
    "tools/drs-entry.mjs",
    "tools/drs-entry.ps1",
    "tools/open-requirements.ps1",
    "tools/open-review.ps1",
    "tools/prepare-review.mjs",
    "tools/station-marker.mjs",
    "vendor/ecosystem-requirements/VENDORED.md",
    "vendor/ecosystem-requirements/ecosystem-requirements.schema.json",
    "vendor/lba-dett/VENDORED.md",
    "vendor/lba-dett/dett-events.mjs",
    "vendor/lba-dett/nrbf.mjs",
)
REPOSITORY = "labview-benchmark-actor-plugins/diadem-reviewer-station"
GATE = Path(__file__).resolve().with_name("native-evidence-gate.mjs")


def require_native_evidence(commit: str) -> None:
    """Refuse a commit unless drs/A5 and drs/A6 are success statuses on it (DRS-REQ-025, ADR-0022)."""
    result = subprocess.run(
        ["node", str(GATE), "--repo", REPOSITORY, "--sha", commit],
        capture_output=True, text=True, encoding="utf-8", timeout=120, check=False,
    )
    if result.returncode:
        lines = [line for line in result.stdout.splitlines() if line.startswith("FAIL ")]
        detail = " ".join(lines) or result.stderr.strip() or f"the gate exited with {result.returncode}"
        raise ValueError(f"The release commit lacks native A5 and A6 evidence: {detail}")


def package_release(root: Path, commit: str, out: Path, *, native_evidence=require_native_evidence) -> Path:
    """Build the release ZIP for commit into the new directory out.

    native_evidence(commit) must raise unless the laptop's A5 and A6 statuses are success on the commit. Only tests
    replace it, to work offline; the command line has no override.
    """
    if not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", commit):
        raise ValueError("Specify the full release commit hash, not a tag or branch.")
    if git(root, "rev-parse", "--verify", f"{commit}^{{commit}}").decode().strip() != commit:
        raise ValueError("Specify a commit object, not a tag object.")
    native_evidence(commit)

    tree = {}
    for entry in git(root, "ls-tree", "-rz", "--full-tree", commit, "--", *FILES).split(b"\0"):
        if entry:
            metadata, name = entry.split(b"\t", 1)
            mode, kind, oid = metadata.decode("ascii").split()
            tree[name.decode("utf-8")] = (mode, kind, oid)
    missing = sorted(set(FILES) - tree.keys())
    if missing:
        raise ValueError(f"Release commit is missing runtime files: {', '.join(missing)}.")
    files = {}
    for name in sorted(FILES):
        mode, kind, oid = tree[name]
        if kind != "blob" or mode not in {"100644", "100755"}:
            raise ValueError(f"Release runtime file {name} must be a regular committed file.")
        data = git(root, "cat-file", "blob", oid)
        if data.startswith(LFS_POINTER) or RUN_UUID_BYTES.search(data.replace(b"\0", b"")):
            raise ValueError(f"Release runtime file {name} violates the data boundary.")
        files[name] = data

    metadata = json.loads(files["package.json"])
    version = metadata.get("version") if isinstance(metadata, dict) else None
    if (not isinstance(version, str) or version == "0.0.0"
            or not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version)):
        raise ValueError("Set package.json to the intended stable release version.")
    name = f"diadem-reviewer-station-v{version}.zip"

    with tempfile.TemporaryDirectory(prefix="drs-release-validation-") as directory:
        for path, data in files.items():
            target = Path(directory) / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        validation = subprocess.run(
            ["node", "--input-type=module", "--eval",
             "import { validateDIAdemSupport } from './src/diadem-support.mjs'; "
             "import support from './diadem-support.json' with { type: 'json' }; "
             "validateDIAdemSupport(support);"],
            cwd=directory, capture_output=True, text=True, encoding="utf-8", timeout=30, check=False,
        )
        if validation.returncode:
            raise ValueError(f"The release commit's support manifest failed runtime validation: {validation.stderr.strip()}")

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path, data in files.items():
            entry = zipfile.ZipInfo(path)
            entry.create_system = 3
            entry.external_attr = int(tree[path][0], 8) << 16
            archive.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)
    payload = buffer.getvalue()
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        if archive.namelist() != list(files) or any(archive.read(p) != data for p, data in files.items()):
            raise ValueError("Release ZIP does not match the selected committed files.")

    out.mkdir()
    target = out / name
    with target.open("xb") as output:
        output.write(payload)
    with target.open("rb") as output:
        digest = hashlib.file_digest(output, "sha256").hexdigest()
    if digest != hashlib.sha256(payload).hexdigest():
        raise ValueError("The written release ZIP does not match the verified ZIP.")
    with (out / "SHA256SUMS").open("xb") as sums:
        sums.write(f"{digest}  {name}\n".encode("ascii"))
    return target


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--commit", required=True, help="full commit hash for the intended release")
    parser.add_argument("--out", required=True, type=Path, help="new directory for the ZIP and SHA256SUMS")
    args = parser.parse_args()
    try:
        target = package_release(Path(__file__).resolve().parents[1], args.commit, args.out)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        print(f"DRS release packaging refused: {' '.join(str(error).splitlines())}", file=sys.stderr)
        return 1
    print(f"DRS release candidate: {target.name} and SHA256SUMS")
    return 0


if __name__ == "__main__":
    sys.exit(main())

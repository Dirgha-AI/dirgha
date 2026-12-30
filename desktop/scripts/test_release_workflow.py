"""Contract tests for the desktop release pipeline.

Two layers are covered:

* ``.github/workflows/desktop-release.yml`` — production tag builds must require
  signing credentials, the environment validator and bundle verifier must be
  wired with the correct platform arguments, the sidecar must be required for
  production, releases must stay drafts, and the manifest job must derive the
  release manifest from the checksums and updater signatures.
* ``desktop/scripts/generate-release-manifest.py`` — the manifest and updater
  feed it generates from ``SHA256SUMS.txt`` + ``.sig`` files, including every
  fail-closed path (missing digest, missing or foreign signature, digest
  mismatch, missing platform).
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None

SCRIPTS = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS.parents[1]
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "desktop-release.yml"
GENERATOR = SCRIPTS / "generate-release-manifest.py"
KEY_GENERATOR = SCRIPTS / "generate-updater-key.mjs"
SIGNATURE_MODULE = SCRIPTS / "updater-signature.mjs"
VERIFIER = SCRIPTS / "verify-updater-signature.mjs"
MANIFEST_SCHEMA = SCRIPTS.parent / "release-manifest.json"
TAURI_CONFIG = SCRIPTS.parent / "src-tauri" / "tauri.conf.json"
CHECKED_IN_PUBLIC_KEY = SCRIPTS.parent / "src-tauri" / "updater.pubkey"
NODE = shutil.which("node")

PLATFORM_ARTIFACTS = {
    "macos-arm64": "Dirgha_2.2.8_aarch64.app.tar.gz",
    "windows-x64": "Dirgha_2.2.8_x64-setup.exe",
    "linux-x64": "Dirgha_2.2.8_amd64.AppImage.tar.gz",
}
UPDATER_TARGETS = {
    "macos-arm64": "darwin-aarch64",
    "windows-x64": "windows-x86_64",
    "linux-x64": "linux-x86_64",
}
SIGN_SCRIPT = """
import {{ readFileSync, writeFileSync }} from "node:fs";
import {{ parsePublicKey, signPayload }} from "{module}";

const [envPath, publicKeyPath, artifactPath] = process.argv.slice(2);
const secret = Buffer.from(readFileSync(envPath, "utf8").trim(), "base64").toString("utf8");
const record = Buffer.from(secret.split("\\n")[1], "base64");
const publicKey = parsePublicKey(readFileSync(publicKeyPath, "utf8"));
const signature = signPayload({{
  seed: record.subarray(62, 94),
  keyId: publicKey.keyId,
  data: readFileSync(artifactPath),
  trustedComment: "timestamp:1\\tfile:test\\thashed",
}});
writeFileSync(`${{artifactPath}}.sig`, signature.text);
"""


class SignedReleaseFixture:
    """A synthetic release: artefacts, SHA256SUMS.txt and real minisign signatures."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.artifacts = root / "installers"
        self.artifacts.mkdir(parents=True)
        self.output = root / "out"
        self.output.mkdir()
        self.keys = root / "keys"
        self.public_key, self.env_file = self._generate_key(self.keys, "release")
        for platform, name in PLATFORM_ARTIFACTS.items():
            (self.artifacts / name).write_bytes(f"installer bytes for {platform}\n".encode() * 32)
        self.checksums = root / "SHA256SUMS.txt"
        self.write_checksums()
        self.sign_all()

    @staticmethod
    def _generate_key(directory: Path, name: str) -> tuple[Path, Path]:
        result = subprocess.run(
            [
                NODE,
                str(KEY_GENERATOR),
                "--private-key-dir",
                str(directory),
                "--public-key-out",
                str(directory / "updater.pubkey"),
                "--name",
                name,
            ],
            capture_output=True,
            text=True,
        )
        if result.returncode != 0:
            raise AssertionError(f"key generation failed: {result.stderr}")
        return directory / "updater.pubkey", directory / f"{name}.key.env"

    def clone(self, root: Path) -> "SignedReleaseFixture":
        shutil.copytree(self.root, root, dirs_exist_ok=True)
        clone = SignedReleaseFixture.__new__(SignedReleaseFixture)
        clone.root = root
        clone.artifacts = root / "installers"
        clone.output = root / "out"
        clone.keys = root / "keys"
        clone.public_key = root / "keys" / "updater.pubkey"
        clone.env_file = root / "keys" / "release.key.env"
        clone.checksums = root / "SHA256SUMS.txt"
        return clone

    def sign_all(self) -> None:
        for name in PLATFORM_ARTIFACTS.values():
            self.sign(name)

    def sign(self, name: str) -> None:
        script = self.root / "sign.mjs"
        script.write_text(
            SIGN_SCRIPT.format(module=SIGNATURE_MODULE.resolve().as_uri()), encoding="utf-8"
        )
        result = subprocess.run(
            [
                NODE,
                str(script),
                str(self.env_file),
                str(self.public_key),
                str(self.artifacts / name),
            ],
            capture_output=True,
            text=True,
        )
        if result.returncode != 0:
            raise AssertionError(f"signing {name} failed: {result.stderr}")

    def write_checksums(self, omit: str | None = None, override: dict[str, str] | None = None):
        lines = []
        for name in sorted(PLATFORM_ARTIFACTS.values()):
            if name == omit:
                continue
            digest = hashlib.sha256((self.artifacts / name).read_bytes()).hexdigest()
            if override and name in override:
                digest = override[name]
            lines.append(f"{digest}  {name}")
        self.checksums.write_text("\n".join(lines) + "\n", encoding="utf-8")


def run_generator(artifacts: Path, checksums: Path, public_key: Path, output: Path, *extra: str):
    command = [
        sys.executable,
        str(GENERATOR),
        "--checksums",
        str(checksums),
        "--artifacts-dir",
        str(artifacts),
        "--public-key",
        str(public_key),
        "--version",
        "2.2.8",
        "--notes-url",
        "https://dirgha.ai/releases/desktop-v2.2.8",
        "--download-base-url",
        "https://github.com/Dirgha-AI/dirgha/releases/download/desktop-v2.2.8",
        "--published-at",
        "2026-12-23T10:00:00Z",
        "--manifest-out",
        str(output / "release-manifest.json"),
        "--feed-out",
        str(output / "latest.json"),
    ]
    return subprocess.run(command + list(extra), capture_output=True, text=True)


# Secrets validate-release-environment.py requires per platform.
REQUIRED_SECRETS = {
    "macos": {
        "TAURI_SIGNING_PRIVATE_KEY",
        "TAURI_UPDATER_PUBLIC_KEY",
        "APPLE_CERTIFICATE",
        "APPLE_CERTIFICATE_PASSWORD",
        "APPLE_ID",
        "APPLE_PASSWORD",
        "APPLE_TEAM_ID",
    },
    "windows": {
        "TAURI_SIGNING_PRIVATE_KEY",
        "TAURI_UPDATER_PUBLIC_KEY",
        "WINDOWS_CERTIFICATE",
        "WINDOWS_CERTIFICATE_PASSWORD",
    },
    "linux": {
        "TAURI_SIGNING_PRIVATE_KEY",
        "TAURI_UPDATER_PUBLIC_KEY",
        "LINUX_GPG_PRIVATE_KEY",
        "LINUX_GPG_KEY_ID",
        "APPIMAGETOOL_SIGN_PASSPHRASE",
    },
}


def _steps(workflow: dict) -> list[dict]:
    return workflow["jobs"]["build"]["steps"]


def _step_by_fragment(workflow: dict, fragment: str) -> dict:
    for step in _steps(workflow):
        haystack = " ".join(
            [str(step.get("name", "")), str(step.get("run", "")), str(step.get("uses", ""))]
        )
        if fragment in haystack:
            return step
    raise AssertionError(f"no build step contains {fragment!r}")


def _step_index_by_fragment(workflow: dict, fragment: str) -> int:
    for index, step in enumerate(_steps(workflow)):
        haystack = " ".join(
            [str(step.get("name", "")), str(step.get("run", "")), str(step.get("uses", ""))]
        )
        if fragment in haystack:
            return index
    raise AssertionError(f"no build step contains {fragment!r}")


def _job_steps(workflow: dict, job: str) -> list[dict]:
    return workflow["jobs"][job]["steps"]


def _job_step(workflow: dict, job: str, fragment: str) -> dict:
    for step in _job_steps(workflow, job):
        haystack = " ".join(
            [str(step.get("name", "")), str(step.get("run", "")), str(step.get("uses", ""))]
        )
        if fragment in haystack:
            return step
    raise AssertionError(f"no {job} step contains {fragment!r}")


def _job_step_index(workflow: dict, job: str, fragment: str) -> int:
    for index, step in enumerate(_job_steps(workflow, job)):
        haystack = " ".join(
            [str(step.get("name", "")), str(step.get("run", "")), str(step.get("uses", ""))]
        )
        if fragment in haystack:
            return index
    raise AssertionError(f"no {job} step contains {fragment!r}")


class WorkflowContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if yaml is None:
            raise unittest.SkipTest("PyYAML is not available for YAML parsing")
        cls.raw = WORKFLOW_PATH.read_text(encoding="utf-8")
        cls.workflow = yaml.safe_load(cls.raw)

    def test_tag_trigger_and_dispatch_unsigned_opt_in(self) -> None:
        on = self.workflow[True] if True in self.workflow else self.workflow["on"]
        self.assertIn("desktop-v*", on["push"]["tags"])
        self.assertIn("desktop-preview-v*", on["push"]["tags"])
        inputs = on["workflow_dispatch"]["inputs"]
        unsigned = inputs["allow_unsigned_draft"]
        self.assertEqual(unsigned["type"], "boolean")
        self.assertIs(unsigned["default"], False)
        preview = inputs["preview"]
        self.assertEqual(preview["type"], "boolean")
        self.assertIs(preview["default"], False)
        self.assertIn("tag", inputs)
        self.assertIn("build_sidecar", inputs)

    def test_mode_step_forces_production_for_tags(self) -> None:
        mode = _step_by_fragment(self.workflow, "Determine release mode")
        self.assertEqual(mode["id"], "mode")
        run = mode["run"]
        self.assertIn('"$REF_TYPE" = "tag"', run)
        self.assertIn("production-signed", run)
        self.assertIn("unsigned-draft", run)
        self.assertIn("unsigned-preview", run)
        self.assertIn('"$REF_TYPE" != "tag"', run)
        self.assertIn('"$EVENT_NAME" = "workflow_dispatch"', run)
        self.assertIn('"$ALLOW_UNSIGNED_DRAFT" = "true"', run)
        self.assertIn("desktop-preview-v*", run)
        self.assertEqual(mode["env"]["TAG_INPUT"], "${{ inputs.tag }}")
        self.assertEqual(mode["env"]["REF_NAME"], "${{ github.ref_name }}")
        self.assertEqual(mode["env"]["PREVIEW_INPUT"], "${{ inputs.preview }}")
        self.assertIn('[ -n "$TAG_INPUT" ]', run)

    def test_preview_requires_only_the_updater_key_and_warns_unsigned(self) -> None:
        mode = _step_by_fragment(self.workflow, "Determine release mode")
        run = mode["run"]
        self.assertIn("require_updater_signing=false", run)
        self.assertIn("require_updater_signing=true", run)
        self.assertIn("installers are UNSIGNED", run)
        self.assertIn("release-manifest.json and latest.json are signed", run)

    def test_validate_step_runs_before_build_with_platform_arg(self) -> None:
        names = [str(step.get("name", "")) for step in _steps(self.workflow)]
        validate_index = next(
            i for i, step in enumerate(_steps(self.workflow))
            if "validate-release-environment.py" in str(step.get("run", ""))
        )
        tauri_index = next(
            i for i, step in enumerate(_steps(self.workflow))
            if "tauri-apps/tauri-action" in str(step.get("uses", ""))
        )
        self.assertLess(validate_index, tauri_index, names)
        validate = _steps(self.workflow)[validate_index]
        run = validate["run"]
        self.assertIn("validate-release-environment.py", run)
        self.assertIn("--platform", run)
        self.assertIn("${{ matrix.validator_platform }}", run)
        self.assertIn("--preview", run)
        self.assertIn("steps.mode.outputs.mode != 'unsigned-draft'", str(validate.get("if", "")))

    def test_validate_step_passes_every_required_secret(self) -> None:
        validate = _step_by_fragment(
            self.workflow, "validate-release-environment.py"
        )
        env = validate.get("env", {})
        needed = set().union(*REQUIRED_SECRETS.values())
        for name in needed:
            self.assertIn(name, env, f"{name} is not passed to the validator step")

    def test_validate_step_falls_back_to_the_committed_updater_pubkey(self) -> None:
        validate = _step_by_fragment(self.workflow, "validate-release-environment.py")
        run = validate["run"]
        self.assertIn("src-tauri/updater.pubkey", run)
        self.assertIn("TAURI_UPDATER_PUBLIC_KEY", run)

    def test_verify_step_runs_after_build_with_platform_args(self) -> None:
        names = [str(step.get("name", "")) for step in _steps(self.workflow)]
        verify_index = next(
            i for i, step in enumerate(_steps(self.workflow))
            if "verify-release-bundle.py" in str(step.get("run", ""))
        )
        tauri_index = next(
            i for i, step in enumerate(_steps(self.workflow))
            if "tauri-apps/tauri-action" in str(step.get("uses", ""))
        )
        self.assertGreater(verify_index, tauri_index, names)
        verify = _steps(self.workflow)[verify_index]
        run = verify["run"]
        self.assertIn("verify-release-bundle.py", run)
        self.assertIn("--bundle", run)
        self.assertIn("--bundle-root", run)
        self.assertIn("${{ matrix.verify_bundles }}", str(verify.get("env", {}).get("VERIFY_BUNDLES", "")))
        self.assertIn("--skip-sidecar", run)
        self.assertIn("--signed", run)
        # Production verification cannot silently skip the sidecar check.
        self.assertIn('"$REQUIRE_SIDECAR" != "true"', run)
        self.assertIn("--notarized", run)

    def test_sidecar_is_required_for_production(self) -> None:
        prepare = _step_by_fragment(self.workflow, "prepare-sidecar.mjs")
        env = prepare.get("env", {})
        self.assertIn("DIRGHA_BUILD_SIDECAR", env)
        self.assertIn("steps.mode.outputs.require_sidecar", str(env["DIRGHA_BUILD_SIDECAR"]))

    def test_production_updater_config_is_generated_and_validated(self) -> None:
        generate = _step_by_fragment(self.workflow, "create-release-config.py")
        self.assertIn("require_updater_signing", str(generate.get("if", "")))
        self.assertIn("--preview", generate["run"])
        validate = _step_by_fragment(self.workflow, "check-tauri-config.mjs")
        self.assertIn("--require-updater", validate["run"])
        self.assertIn("steps.updater_config.outputs.config_path", str(validate.get("env", {})))
        tauri = _step_by_fragment(self.workflow, "tauri-apps/tauri-action")
        self.assertIn("steps.updater_config.outputs.config_args", tauri["with"]["args"])
        self.assertLess(_step_index_by_fragment(self.workflow, "create-release-config.py"), _step_index_by_fragment(self.workflow, "tauri-apps/tauri-action"))

    def test_windows_certificate_import_is_production_only_and_wired(self) -> None:
        import_step = _step_by_fragment(self.workflow, "import-windows-certificate.ps1")
        self.assertIn("runner.os == 'Windows'", str(import_step.get("if", "")))
        self.assertIn("require_signing", str(import_step.get("if", "")))
        self.assertIn("WINDOWS_CERTIFICATE", import_step["env"])
        self.assertIn("WINDOWS_CERTIFICATE_PASSWORD", import_step["env"])
        tauri = _step_by_fragment(self.workflow, "tauri-apps/tauri-action")
        self.assertIn("steps.windows_certificate.outputs.config_args", tauri["with"]["args"])

    def test_unsigned_drafts_receive_no_signing_material(self) -> None:
        tauri = _step_by_fragment(self.workflow, "tauri-apps/tauri-action")
        for name in (
            "APPLE_CERTIFICATE",
            "WINDOWS_CERTIFICATE",
            "TAURI_SIGNING_PRIVATE_KEY",
            "LINUX_GPG_PRIVATE_KEY",
        ):
            self.assertIn("require_signing == 'true'", str(tauri["env"][name]))

    def test_preview_build_action_is_updater_signed_and_unsigned(self) -> None:
        preview = _step_by_fragment(
            self.workflow, "Build and upload native installers (unsigned preview"
        )
        self.assertEqual(preview["id"], "tauri-preview")
        self.assertIn("unsigned-preview", str(preview.get("if", "")))
        env = preview.get("env", {})
        self.assertIn("TAURI_SIGNING_PRIVATE_KEY", env)
        self.assertIn("TAURI_SIGNING_PRIVATE_KEY_PASSWORD", env)
        for certificate in (
            "APPLE_CERTIFICATE",
            "APPLE_SIGNING_IDENTITY",
            "WINDOWS_CERTIFICATE",
            "LINUX_GPG_PRIVATE_KEY",
        ):
            self.assertNotIn(certificate, env)
        self.assertIn("steps.updater_config.outputs.config_args", preview["with"]["args"])
        self.assertIs(preview["with"]["releaseDraft"], True)

        draft = _step_by_fragment(
            self.workflow, "Build and upload native installers (unsigned draft)"
        )
        self.assertEqual(draft["id"], "tauri-unsigned")
        self.assertIn("unsigned-draft", str(draft.get("if", "")))
        self.assertEqual(set(draft.get("env", {})), {"GITHUB_TOKEN"})

    def test_build_provenance_attestations_are_wired(self) -> None:
        for job in ("build", "checksums"):
            permissions = self.workflow["jobs"][job]["permissions"]
            self.assertEqual(permissions.get("id-token"), "write", job)
            self.assertEqual(permissions.get("attestations"), "write", job)
        build_attest = _job_step(self.workflow, "build", "actions/attest-build-provenance")
        self.assertIn("installers/*", build_attest["with"]["subject-path"])
        self.assertIn("unsigned-draft", str(build_attest.get("if", "")))
        checksum_attest = _job_step(
            self.workflow, "checksums", "actions/attest-build-provenance"
        )
        subject_path = checksum_attest["with"]["subject-path"]
        for asset in (
            "SHA256SUMS.txt",
            "release-manifest.json",
            "release-manifest.json.sig",
            "latest.json",
            "latest.json.sig",
        ):
            self.assertIn(asset, subject_path)

    def test_matrix_exposes_validator_platform_and_verify_bundles(self) -> None:
        matrix = self.workflow["jobs"]["build"]["strategy"]["matrix"]["include"]
        platforms = {entry["validator_platform"] for entry in matrix}
        self.assertEqual(platforms, {"macos", "linux", "windows"})
        for entry in matrix:
            self.assertIn("verify_bundles", entry, entry)
            self.assertTrue(entry["verify_bundles"])
            self.assertNotIn("deb", entry["verify_bundles"].split())
            self.assertIn("--bundles", entry["tauri_args"])

    def test_every_release_is_a_draft(self) -> None:
        tauri = _step_by_fragment(self.workflow, "tauri-apps/tauri-action")
        self.assertIs(tauri["with"]["releaseDraft"], True)
        self.assertNotIn("releaseDraft: false", self.raw)
        # The only `--draft=false` occurrence is the documented manual
        # promotion command in the step summary note; no job runs it.
        for job in self.workflow["jobs"].values():
            for step in job.get("steps", []):
                run = str(step.get("run", ""))
                if "Manual promotion note" in str(step.get("name", "")):
                    continue
                self.assertNotIn("--draft=false", run)
                self.assertNotIn("gh release delete", run)
        create_run = self.workflow["jobs"]["create-release"]["steps"][0]["run"]
        self.assertIn("--draft", create_run)

    def test_checksums_job_depends_on_verified_build(self) -> None:
        checksums = self.workflow["jobs"]["checksums"]
        self.assertEqual(checksums["needs"], ["build"])

    def test_build_stages_updater_bundles_and_signatures(self) -> None:
        stage = _step_by_fragment(self.workflow, "Stage installers for the checksum job")
        run = stage["run"]
        self.assertIn("-name '*.tar.gz'", run)
        self.assertIn("-name '*.sig'", run)
        # Bundler tools are not release assets: hashing them into
        # SHA256SUMS.txt makes `sha256sum -c` fail on every download.
        self.assertIn("! -name 'linuxdeploy*'", run)
        # Tauri names the macOS updater archive Dirgha.app.tar.gz; tauri-action
        # uploads it as Dirgha_aarch64.app.tar.gz and the manifest classifies
        # macos-arm64 by the aarch64 token, so the stage step renames it to the
        # uploaded asset name (versionless, matching the release asset).
        self.assertIn("mv installers/Dirgha.app.tar.gz installers/Dirgha_aarch64.app.tar.gz", run)
        self.assertIn("mv installers/Dirgha.app.tar.gz.sig installers/Dirgha_aarch64.app.tar.gz.sig", run)

    def test_manifest_is_generated_from_checksums_and_signatures(self) -> None:
        generate = _job_step(self.workflow, "checksums", "generate-release-manifest.py")
        run = generate["run"]
        for fragment in (
            "--checksums ../SHA256SUMS.txt",
            "--artifacts-dir ../installers",
            "--required-platforms macos-arm64,windows-x64,linux-x64",
            "--manifest-out ../release-manifest.json",
            "--feed-out ../latest.json",
            "--channel stable",
        ):
            self.assertIn(fragment, run)
        self.assertEqual(generate["id"], "manifest")
        self.assertIn('compgen -G "../installers/*.sig"', run)

        names = [str(step.get("name", "")) for step in _job_steps(self.workflow, "checksums")]
        checksum_index = _job_step_index(self.workflow, "checksums", "Generate combined checksum manifest")
        generate_index = _job_step_index(self.workflow, "checksums", "generate-release-manifest.py")
        upload_index = _job_step_index(
            self.workflow, "checksums", "Attach release manifest, updater feed and public key"
        )
        self.assertLess(checksum_index, generate_index, names)
        self.assertGreater(upload_index, generate_index, names)

    def test_manifest_is_verified_and_signed_before_publishing(self) -> None:
        validate = _job_step(self.workflow, "checksums", "desktop-release-dry-run.mjs")
        self.assertIn("desktop-release-dry-run.mjs", validate["run"])

        verify = _job_step(self.workflow, "checksums", "verify-updater-signature.mjs")
        self.assertIn("--feed ../latest.json", verify["run"])
        self.assertIn("--artifacts-dir ../installers", verify["run"])

        sign = _job_step(self.workflow, "checksums", "tauri signer sign")
        self.assertIn("TAURI_SIGNING_PRIVATE_KEY", sign["env"])
        self.assertIn("npx --no-install tauri signer sign ../release-manifest.json", sign["run"])
        self.assertIn("npx --no-install tauri signer sign ../latest.json", sign["run"])

        upload = _job_step(self.workflow, "checksums", "Attach release manifest, updater feed and public key")
        for asset in (
            "release-manifest.json",
            "release-manifest.json.sig",
            "latest.json",
            "latest.json.sig",
            "desktop/src-tauri/updater.pubkey",
        ):
            self.assertIn(asset, upload["run"])

        order = [
            _job_step_index(self.workflow, "checksums", "generate-release-manifest.py"),
            _job_step_index(self.workflow, "checksums", "desktop-release-dry-run.mjs"),
            _job_step_index(self.workflow, "checksums", "verify-updater-signature.mjs"),
            _job_step_index(self.workflow, "checksums", "tauri signer sign"),
            _job_step_index(
                self.workflow, "checksums", "Attach release manifest, updater feed and public key"
            ),
        ]
        self.assertEqual(order, sorted(order), order)

    def test_dry_run_job_can_run_the_manifest_generator(self) -> None:
        dry_run = self.workflow["jobs"]["dry-run"]
        steps = " ".join(
            f"{step.get('uses', '')} {step.get('run', '')}" for step in dry_run["steps"]
        )
        self.assertIn("actions/setup-python", steps)
        self.assertIn("desktop-release-dry-run.mjs", steps)

    def test_workflow_yaml_parses_to_a_mapping(self) -> None:
        self.assertIsInstance(self.workflow, dict)
        self.assertIn("jobs", self.workflow)
        self.assertIn("build", self.workflow["jobs"])
        self.assertIn("checksums", self.workflow["jobs"])


@unittest.skipUnless(NODE, "node is required for the signed release fixture")
class ReleaseManifestGenerationTest(unittest.TestCase):
    """The manifest and updater feed are generated from checksums + signatures."""

    @classmethod
    def setUpClass(cls) -> None:
        cls._pristine = tempfile.TemporaryDirectory()
        cls.pristine = SignedReleaseFixture(Path(cls._pristine.name))

    @classmethod
    def tearDownClass(cls) -> None:
        cls._pristine.cleanup()

    def setUp(self) -> None:
        self._temp = tempfile.TemporaryDirectory()
        self.root = Path(self._temp.name)
        self.release = self.pristine.clone(self.root)

    def tearDown(self) -> None:
        self._temp.cleanup()

    def _generate(self, *extra: str):
        return run_generator(
            self.release.artifacts,
            self.release.checksums,
            self.release.public_key,
            self.release.output,
            *extra,
        )

    def test_generates_manifest_and_feed_from_checksums_and_signatures(self) -> None:
        result = self._generate()
        self.assertEqual(result.returncode, 0, result.stderr)
        manifest = json.loads((self.release.output / "release-manifest.json").read_text())
        feed = json.loads((self.release.output / "latest.json").read_text())

        self.assertEqual(manifest["schemaVersion"], 1)
        self.assertEqual(manifest["version"], "2.2.8")
        self.assertEqual(manifest["channel"], "stable")
        self.assertEqual(manifest["publishedAt"], "2026-12-23T10:00:00Z")
        self.assertEqual(sorted(manifest["platforms"]), sorted(PLATFORM_ARTIFACTS))
        checksums = {}
        for line in self.release.checksums.read_text().splitlines():
            if line.strip():
                digest, name = line.split()
                checksums[name] = digest
        for platform, name in PLATFORM_ARTIFACTS.items():
            artifact = manifest["platforms"][platform]
            self.assertTrue(artifact["url"].endswith(f"/{name}"), artifact["url"])
            self.assertEqual(artifact["sha256"], checksums[name])
            self.assertEqual(
                artifact["size"], (self.release.artifacts / name).stat().st_size
            )
            self.assertGreaterEqual(len(artifact["signature"]), 16)
            self.assertNotIn("\n", artifact["signature"])
            self.assertEqual(
                feed["platforms"][UPDATER_TARGETS[platform]]["signature"],
                artifact["signature"],
            )
        self.assertEqual(feed["version"], manifest["version"])
        self.assertEqual(feed["pub_date"], manifest["publishedAt"])
        self.assertEqual(feed["notes"], manifest["notesUrl"])

    def test_generated_manifest_matches_the_checked_in_schema(self) -> None:
        self.assertEqual(self._generate().returncode, 0)
        manifest = json.loads((self.release.output / "release-manifest.json").read_text())
        schema = json.loads(MANIFEST_SCHEMA.read_text())
        for field in schema["required"]:
            self.assertIn(field, manifest)
        for platform, artifact in manifest["platforms"].items():
            self.assertIn(platform, schema["properties"]["platforms"]["properties"])
            for field in schema["$defs"]["artifact"]["required"]:
                self.assertIn(field, artifact)
        self.assertIn(manifest["channel"], schema["properties"]["channel"]["enum"])

    def test_generated_manifest_verifies_against_the_release_public_key(self) -> None:
        self.assertEqual(self._generate().returncode, 0)
        result = subprocess.run(
            [
                NODE,
                str(VERIFIER),
                "--manifest",
                str(self.release.output / "release-manifest.json"),
                "--feed",
                str(self.release.output / "latest.json"),
                "--artifacts-dir",
                str(self.release.artifacts),
                "--key-file",
                str(self.release.public_key),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        for platform in PLATFORM_ARTIFACTS:
            self.assertIn(f"verified {platform}", result.stdout)

    def test_refuses_an_artifact_with_no_checksum(self) -> None:
        self.release.write_checksums(omit=PLATFORM_ARTIFACTS["windows-x64"])
        result = self._generate()
        self.assertEqual(result.returncode, 1)
        self.assertIn("has no entry in the checksum file", result.stderr)

    def test_refuses_a_digest_that_does_not_match_the_file(self) -> None:
        self.release.write_checksums(override={PLATFORM_ARTIFACTS["linux-x64"]: "0" * 64})
        result = self._generate()
        self.assertEqual(result.returncode, 1)
        self.assertIn("does not match the checksum file", result.stderr)

    def test_refuses_a_missing_signature(self) -> None:
        (self.release.artifacts / f"{PLATFORM_ARTIFACTS['macos-arm64']}.sig").unlink()
        result = self._generate()
        self.assertEqual(result.returncode, 1)
        self.assertIn("missing updater signature", result.stderr)

    def test_refuses_a_signature_from_a_different_key(self) -> None:
        other_public_key, other_env = SignedReleaseFixture._generate_key(
            self.root / "other-keys", "other"
        )
        other = SignedReleaseFixture.__new__(SignedReleaseFixture)
        other.root = self.root
        other.artifacts = self.release.artifacts
        other.public_key = other_public_key
        other.env_file = other_env
        other.sign(PLATFORM_ARTIFACTS["macos-arm64"])
        result = self._generate()
        self.assertEqual(result.returncode, 1)
        self.assertIn("the updater would reject this update", result.stderr)

    def test_refuses_a_required_platform_with_no_artifact(self) -> None:
        name = PLATFORM_ARTIFACTS["windows-x64"]
        (self.release.artifacts / name).unlink()
        (self.release.artifacts / f"{name}.sig").unlink()
        result = self._generate(
            "--required-platforms", "macos-arm64,windows-x64,linux-x64"
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("no updater artifact found for windows-x64", result.stderr)

    def test_partial_release_is_allowed_only_when_requested(self) -> None:
        name = PLATFORM_ARTIFACTS["windows-x64"]
        (self.release.artifacts / name).unlink()
        (self.release.artifacts / f"{name}.sig").unlink()
        result = self._generate("--required-platforms", "macos-arm64,linux-x64")
        self.assertEqual(result.returncode, 0, result.stderr)
        manifest = json.loads((self.release.output / "release-manifest.json").read_text())
        self.assertNotIn("windows-x64", manifest["platforms"])

    def test_refuses_a_non_https_notes_url(self) -> None:
        result = subprocess.run(
            [
                sys.executable,
                str(GENERATOR),
                "--checksums",
                str(self.release.checksums),
                "--artifacts-dir",
                str(self.release.artifacts),
                "--public-key",
                str(self.release.public_key),
                "--version",
                "2.2.8",
                "--notes-url",
                "http://insecure.example/notes",
                "--download-base-url",
                "https://github.com/Dirgha-AI/dirgha/releases/download/desktop-v2.2.8",
                "--manifest-out",
                str(self.release.output / "release-manifest.json"),
                "--feed-out",
                str(self.release.output / "latest.json"),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn("HTTPS", result.stderr)


class ReleaseConfigOverlayTest(unittest.TestCase):
    """Preview builds keep the updater overlay but drop production signing settings."""

    def _generate(self, output: Path, *extra: str):
        return subprocess.run(
            [
                sys.executable,
                str(SCRIPTS / "create-release-config.py"),
                "--output",
                str(output),
                *extra,
            ],
            env={"PATH": os.environ.get("PATH", "")},
            capture_output=True,
            text=True,
        )

    def test_preview_overlay_keeps_updater_artifacts_and_omits_codesign(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "updater.json"
            result = self._generate(output, "--preview")
            self.assertEqual(result.returncode, 0, result.stderr)
            config = json.loads(output.read_text(encoding="utf-8"))
            self.assertIs(config["bundle"]["createUpdaterArtifacts"], True)
            self.assertNotIn("macOS", config["bundle"])
            self.assertIn("pubkey", config["plugins"]["updater"])
            self.assertTrue(config["plugins"]["updater"]["endpoints"][0].endswith("/latest.json"))

    def test_production_overlay_keeps_macos_developer_id_settings(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "updater.json"
            result = self._generate(output)
            self.assertEqual(result.returncode, 0, result.stderr)
            config = json.loads(output.read_text(encoding="utf-8"))
            self.assertIs(config["bundle"]["createUpdaterArtifacts"], True)
            self.assertIn("macOS", config["bundle"])
            self.assertIs(config["bundle"]["macOS"]["signingIdentity"], None)
            self.assertIs(config["bundle"]["macOS"]["hardenedRuntime"], True)


class UpdaterChannelWiringTest(unittest.TestCase):
    """The checked-in updater channel carries a real key and feed endpoint."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.config = json.loads(TAURI_CONFIG.read_text(encoding="utf-8"))
        cls.public_key_text = CHECKED_IN_PUBLIC_KEY.read_text(encoding="utf-8")

    def test_public_key_is_a_minisign_key(self) -> None:
        lines = [line for line in self.public_key_text.splitlines() if line.strip()]
        self.assertEqual(len(lines), 2)
        self.assertTrue(lines[0].startswith("untrusted comment:"))
        record = base64.b64decode(lines[1], validate=True)
        self.assertEqual(len(record), 42)
        self.assertEqual(record[:2], b"Ed")

    def test_config_ships_the_public_key_and_an_https_feed(self) -> None:
        updater = self.config["plugins"]["updater"]
        self.assertEqual(
            updater["pubkey"],
            base64.b64encode(self.public_key_text.encode("utf-8")).decode("ascii"),
        )
        self.assertTrue(updater["endpoints"])
        for endpoint in updater["endpoints"]:
            self.assertTrue(endpoint.startswith("https://"), endpoint)
            self.assertTrue(endpoint.endswith("/latest.json"), endpoint)


if __name__ == "__main__":
    unittest.main()

"""Contract tests for .github/workflows/desktop-release.yml.

These guard the fail-closed desktop release pipeline: production tag builds
must require signing credentials, the environment validator and bundle
verifier must be wired with the correct platform arguments, the sidecar
must be required for production, and releases must stay drafts.
"""

from __future__ import annotations

import unittest
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None

SCRIPTS = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS.parents[1]
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "desktop-release.yml"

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
        inputs = on["workflow_dispatch"]["inputs"]
        unsigned = inputs["allow_unsigned_draft"]
        self.assertEqual(unsigned["type"], "boolean")
        self.assertIs(unsigned["default"], False)
        self.assertIn("tag", inputs)
        self.assertIn("build_sidecar", inputs)

    def test_mode_step_forces_production_for_tags(self) -> None:
        mode = _step_by_fragment(self.workflow, "Determine release mode")
        self.assertEqual(mode["id"], "mode")
        run = mode["run"]
        self.assertIn('"$REF_TYPE" = "tag"', run)
        self.assertIn("production-signed", run)
        self.assertIn("unsigned-draft", run)
        self.assertIn('"$REF_TYPE" != "tag"', run)
        self.assertIn('"$EVENT_NAME" = "workflow_dispatch"', run)
        self.assertIn('"$ALLOW_UNSIGNED_DRAFT" = "true"', run)
        self.assertEqual(mode["env"]["TAG_INPUT"], "${{ inputs.tag }}")
        self.assertIn('[ -n "$TAG_INPUT" ]', run)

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
        self.assertIn("require_signing", str(validate.get("if", "")))

    def test_validate_step_passes_every_required_secret(self) -> None:
        validate = _step_by_fragment(
            self.workflow, "validate-release-environment.py"
        )
        env = validate.get("env", {})
        needed = set().union(*REQUIRED_SECRETS.values())
        for name in needed:
            self.assertIn(name, env, f"{name} is not passed to the validator step")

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
        self.assertIn("require_signing", str(generate.get("if", "")))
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

    def test_workflow_yaml_parses_to_a_mapping(self) -> None:
        self.assertIsInstance(self.workflow, dict)
        self.assertIn("jobs", self.workflow)
        self.assertIn("build", self.workflow["jobs"])
        self.assertIn("checksums", self.workflow["jobs"])


if __name__ == "__main__":
    unittest.main()

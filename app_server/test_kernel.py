import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from app_server import AppServer, ArtifactStore
from app_server import kernel as kernel_module
from app_server.kernel import KernelClient


class KernelClientTest(unittest.TestCase):
    def test_kernel_client_unavailable_returns_none(self):
        client = KernelClient(binary="/nonexistent/dirgha-native-host")
        self.assertIs(client.available, False)
        self.assertIsNone(client.call("dirgha_gate_check", {}))
        client.close()

    def test_workflow_records_kernel_verdicts_in_document(self):
        """With the built kernel binary, the artifact shows real gate verdicts."""
        store = _store(self)

        class FakeKernel:
            available = True

            @staticmethod
            def call(tool, arguments):
                assert tool == "dirgha_gate_check"
                return {"ok": True, "data": {"profile": arguments["profile"], "passed": True}}

            def close(self):
                pass

        server = AppServer(store, io.StringIO())
        server._runner._kernel = FakeKernel()
        seen: list[tuple[str, dict]] = []
        snapshot = server._runner.start(
            {"threadId": "thread-1", "kind": "paper2code",
             "sourceType": "requirement", "source": "kernel run"},
            lambda method, payload: seen.append((method, payload)),
        )
        # One gate per stage, plus the codegen output and its verification.
        self.assertEqual(
            sorted(snapshot["workflow"]["checkpoint"]),
            ["codegen", "gate:implement", "gate:parse", "gate:verify", "verify"],
        )
        read = server.handle_request(
            {"jsonrpc": "2.0", "id": 1, "method": "artifact/read",
             "params": {"artifactId": snapshot["artifacts"][0]["id"]}}
        )
        content = read["result"]["content"]
        self.assertIn("Kernel gate verdicts", content)
        self.assertIn("gate:parse", content)
        self.assertIn('"passed": true', content)
        self.assertNotIn("Kernel unavailable", content)

    def test_workflow_without_kernel_still_completes(self):
        store = _store(self)

        class NoKernel:
            available = False

            @staticmethod
            def call(tool, arguments):
                return None

            def close(self):
                pass

        server = AppServer(store, io.StringIO())
        server._runner._kernel = NoKernel()
        snapshot = server._runner.start(
            {"threadId": "thread-1", "kind": "paper2code",
             "sourceType": "requirement", "source": "offline run"},
            lambda m, p: None,
        )
        self.assertEqual(snapshot["workflow"]["status"], "completed")
        # Codegen ran without the kernel: the module was generated and verified.
        self.assertIs(snapshot["workflow"]["checkpoint"]["verify"]["passed"], True)
        # The gate verdict is recorded loudly instead of looking like a pass.
        self.assertEqual(
            snapshot["workflow"]["checkpoint"]["gate:parse"]["code"],
            "kernel_unavailable",
        )
        self.assertEqual(snapshot["workflow"]["errorCode"], "kernel_unavailable")

    def test_gate_check_rpc_returns_kernel_verdict(self):
        store = _store(self)

        class GateKernel:
            available = True

            @staticmethod
            def call(tool, arguments):
                assert tool == "lokahi_verify_action"
                assert arguments["tool_name"] == "bash"
                assert arguments["safety_class"] == "S1Simulation"
                return {
                    "allowed": False,
                    "verdict": {"Deny": {"rule_id": "L2", "reason": "write blocked"}},
                }

            def close(self):
                pass

        server = AppServer(store, io.StringIO())
        server._kernel = GateKernel()
        server._runner._kernel = GateKernel()
        response = server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "gate/check",
                "params": {
                    "tool_name": "bash",
                    "payload": {"cmd": "rm -rf /"},
                    "safety_class": "S1Simulation",
                },
            }
        )
        result = response["result"]
        self.assertFalse(result["allowed"])
        self.assertEqual(result["decision"], "deny")
        self.assertEqual(result["reason"], "write blocked")
        self.assertEqual(result["kernel"], "dirgha-native-host")

    def test_gate_check_and_workflow_fail_loudly_without_kernel(self):
        store = _store(self)
        class NoKernel:
            available = False

            @staticmethod
            def call(tool, arguments):
                return None

            def close(self):
                pass

        server = AppServer(store, io.StringIO())
        server._kernel = NoKernel()
        server._runner._kernel = NoKernel()
        gate = server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 8,
                "method": "gate/check",
                "params": {"tool_name": "bash", "payload": {}},
            }
        )
        self.assertIn("error", gate)
        self.assertEqual(gate["error"]["data"]["code"], "kernel_unavailable")
        workflow = server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 9,
                "method": "workflow/start",
                "params": {
                    "threadId": "thread-1",
                    "kind": "paper2code",
                    "sourceType": "requirement",
                    "source": "offline run",
                },
            }
        )
        self.assertIn("error", workflow)
        self.assertEqual(workflow["error"]["data"]["code"], "kernel_unavailable")


def _store(test: unittest.TestCase) -> ArtifactStore:
    temporary = tempfile.TemporaryDirectory()
    test.addCleanup(temporary.cleanup)
    return ArtifactStore(Path(temporary.name) / "artifacts")


class KernelResolutionTest(unittest.TestCase):
    """Resolution order: packaged app-server dir, then PATH, then repo build."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def _binary(self, parent: Path) -> Path:
        parent.mkdir(parents=True, exist_ok=True)
        binary = parent / kernel_module._kernel_executable_name()
        binary.write_text("#!/bin/sh\n")
        binary.chmod(0o755)
        return binary

    def test_packaged_binary_wins_over_path(self) -> None:
        packaged = self._binary(self.root / "app-server")
        fake_sys = SimpleNamespace(frozen=True, executable=str(self.root / "app-server" / "dirgha-app-server"))
        with mock.patch.object(kernel_module, "sys", fake_sys), mock.patch.object(
            kernel_module.shutil, "which", return_value="/usr/bin/from-path"
        ):
            resolved = kernel_module._resolve_kernel_binary()
        self.assertEqual(resolved, str(packaged))

    def test_frozen_without_packaged_binary_falls_back_to_path(self) -> None:
        sidecar = self.root / "app-server" / "dirgha-app-server"
        sidecar.parent.mkdir(parents=True)
        sidecar.write_text("")
        fake_sys = SimpleNamespace(frozen=True, executable=str(sidecar))
        with mock.patch.object(kernel_module, "sys", fake_sys), mock.patch.object(
            kernel_module.shutil, "which", return_value="/usr/bin/from-path"
        ):
            resolved = kernel_module._resolve_kernel_binary()
        self.assertEqual(resolved, "/usr/bin/from-path")

    def test_unfrozen_ignores_a_sibling_binary_and_uses_path(self) -> None:
        self._binary(self.root / "app-server")
        fake_sys = SimpleNamespace(frozen=False, executable=str(self.root / "app-server" / "python"))
        with mock.patch.object(kernel_module, "sys", fake_sys), mock.patch.object(
            kernel_module.shutil, "which", return_value="/usr/bin/from-path"
        ):
            resolved = kernel_module._resolve_kernel_binary()
        self.assertEqual(resolved, "/usr/bin/from-path")

    def test_repo_release_build_is_the_last_fallback(self) -> None:
        repo = self.root / "repo"
        release = repo / "target" / "release"
        binary = self._binary(release)
        fake_sys = SimpleNamespace(frozen=False, executable="/usr/bin/python3")
        with mock.patch.object(kernel_module, "sys", fake_sys), mock.patch.object(
            kernel_module.shutil, "which", return_value=None
        ), mock.patch.object(kernel_module, "__file__", str(repo / "app_server" / "kernel.py")):
            resolved = kernel_module._resolve_kernel_binary()
        self.assertEqual(resolved, str(binary))

    def test_no_binary_anywhere_is_none(self) -> None:
        repo = self.root / "repo"
        (repo / "app_server").mkdir(parents=True)
        fake_sys = SimpleNamespace(frozen=False, executable="/usr/bin/python3")
        with mock.patch.object(kernel_module, "sys", fake_sys), mock.patch.object(
            kernel_module.shutil, "which", return_value=None
        ), mock.patch.object(kernel_module, "__file__", str(repo / "app_server" / "kernel.py")):
            self.assertIsNone(kernel_module._resolve_kernel_binary())

    def test_explicit_binary_overrides_resolution(self) -> None:
        with mock.patch.object(
            kernel_module, "_resolve_kernel_binary", side_effect=AssertionError
        ), mock.patch.object(kernel_module.subprocess, "Popen") as popen, mock.patch.dict(
            kernel_module.os.environ, {"DIRGHA_INSTALL_ROOT": ""}
        ):
            popen.return_value = mock.MagicMock()
            client = KernelClient(binary="/explicit/dirgha-native-host")
        self.assertTrue(client.available)
        popen.assert_called_once()
        self.assertEqual(
            popen.call_args.args[0], ["/explicit/dirgha-native-host", "--mcp"]
        )
        kwargs = popen.call_args.kwargs
        self.assertEqual(kwargs["stdin"], kernel_module.subprocess.PIPE)
        self.assertEqual(kwargs["stdout"], kernel_module.subprocess.PIPE)
        self.assertIs(kwargs["text"], True)
        self.assertEqual(
            kwargs["env"]["DIRGHA_INSTALL_ROOT"],
            str(Path("/explicit/dirgha-native-host").resolve().parent),
        )
        self.assertNotIn("cwd", kwargs)
        client.close()

    def test_workspace_sets_cwd_and_install_root(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            workspace = Path(temporary) / "kernel"
            with mock.patch.object(
                kernel_module.subprocess, "Popen"
            ) as popen, mock.patch.dict(
                kernel_module.os.environ, {"DIRGHA_INSTALL_ROOT": ""}
            ):
                popen.return_value = mock.MagicMock()
                client = KernelClient(
                    binary="/explicit/dirgha-native-host", workspace=workspace
                )
            self.assertTrue(client.available)
            self.assertTrue(workspace.is_dir())
            kwargs = popen.call_args.kwargs
            self.assertEqual(kwargs["cwd"], str(workspace.resolve()))
            self.assertEqual(
                kwargs["env"]["DIRGHA_INSTALL_ROOT"],
                str(Path("/explicit/dirgha-native-host").resolve().parent),
            )
            client.close()

    def test_workspace_creates_the_audit_ledger_directory_on_first_run(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            state_dir = Path(temporary) / "state"
            with mock.patch.object(
                kernel_module.subprocess, "Popen"
            ) as popen, mock.patch.dict(
                kernel_module.os.environ, {"DIRGHA_INSTALL_ROOT": ""}
            ):
                popen.return_value = mock.MagicMock()
                client = KernelClient(
                    binary="/explicit/dirgha-native-host",
                    workspace=state_dir / "kernel",
                )
            client.close()
            self.assertTrue((state_dir / "kernel" / "data").is_dir())


if __name__ == "__main__":
    unittest.main()

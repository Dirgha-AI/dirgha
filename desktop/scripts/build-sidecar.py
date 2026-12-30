"""Build the Python App Server as a Tauri resource bundle.

An onedir bundle is deliberate: PyInstaller onefile extracts into a new temporary
directory on every launch, which forces macOS to validate every embedded library
again. The persistent resource directory starts quickly after normal app
installation validation and works without a system Python.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

_SCRIPTS_ROOT = Path(__file__).resolve().parent
if str(_SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_ROOT))
from harness_env import read_harness_env

DESKTOP_ROOT = Path(__file__).resolve().parents[1]
REPOSITORY_ROOT = DESKTOP_ROOT.parent
UPSTREAM_ROOT = REPOSITORY_ROOT / "app_server" / "_upstream"
BUILD_ROOT = DESKTOP_ROOT / "build" / "sidecar"
DIST_ROOT = BUILD_ROOT / "dist"
APP_SERVER_ROOT = DIST_ROOT / "deepcode-app-server"
SIDECAR_ENV_ROOT = BUILD_ROOT / ".venv"
# The vendored MIT-licensed upstream tree is neutralised at build time (see
# scripts/release/neutralise-vendored-names.mjs) so competitor/product names do
# not ship in the frozen modules or bundled data, while attribution and the MIT
# notice are preserved. The git source is never modified: PyInstaller freezes
# the neutralised copy instead.
NEUTRALISED_ROOT = BUILD_ROOT / "neutralised"
NEUTRALISED_UPSTREAM_ROOT = NEUTRALISED_ROOT / "app_server" / "_upstream"
BUNDLED_DATA = (
    (REPOSITORY_ROOT / "app_server" / "web_assets", "app_server/web_assets"),
    # Keep the legacy top-level resources used by local compatibility code.
    (
        REPOSITORY_ROOT / "core" / "application" / "goal_prompts",
        "core/application/goal_prompts",
    ),
    (
        REPOSITORY_ROOT / "core" / "mcp" / "presets.json",
        "core/mcp",
    ),
    # The vendored runtime resolves these resources beside its namespaced
    # modules, so PyInstaller must copy them explicitly as well.
    (
        UPSTREAM_ROOT / "core" / "application" / "goal_prompts",
        "app_server/_upstream/core/application/goal_prompts",
    ),
    (
        UPSTREAM_ROOT / "core" / "skills" / "builtin",
        "app_server/_upstream/core/skills/builtin",
    ),
    (
        UPSTREAM_ROOT / "core" / "mcp" / "presets.json",
        "app_server/_upstream/core/mcp",
    ),
    # Helper scripts the frozen executable runs as files (--run-script): there
    # is no separate Python in the bundle to run them.
    (
        REPOSITORY_ROOT / "core" / "harness" / "windows_sandbox.py",
        "core/harness",
    ),
    (
        REPOSITORY_ROOT / "core" / "harness" / "code_mode" / "_runner.py",
        "core/harness/code_mode",
    ),
    (
        UPSTREAM_ROOT / "core" / "harness" / "windows_sandbox.py",
        "app_server/_upstream/core/harness",
    ),
    (
        UPSTREAM_ROOT / "core" / "harness" / "code_mode" / "_runner.py",
        "app_server/_upstream/core/harness/code_mode",
    ),
    (
        REPOSITORY_ROOT / "tools" / "document_conversion",
        "tools/document_conversion",
    ),
)
# Nothing imports the helper scripts, so name them for analysis: their own
# imports (ctypes.wintypes, ...) must be in the bundle. The vendored server and
# dispatcher are named explicitly so the runtime probe cannot pass against a
# facade-only freeze that omitted the upstream implementation.
HIDDEN_IMPORTS = (
    "core.harness.windows_sandbox",
    "core.harness.code_mode._runner",
    "app_server._upstream.app_server.server",
    "app_server._upstream.app_server.dispatcher",
    "app_server._upstream.core.harness.windows_sandbox",
    "app_server._upstream.core.harness.code_mode._runner",
    "app_server._upstream.core.mcp.presets",
)
REQUIRED_IMPORTS = (
    "PyInstaller",
    "aiofiles",
    "aiohttp",
    "anthropic",
    "httpx",
    "json_repair",
    "loguru",
    "mcp",
    "openai",
    "pydantic_settings",
    "pypdf",
    "yaml",
)
EXCLUDED_MODULES = (
    # Pygments discovers its optional bitmap formatter during analysis. Desktop
    # renders code in React/Monaco and the App Server never creates images.
    "PIL",
    # OpenAI voice helpers and tiktoken type annotations are the only references.
    # DeepCode's text/tool runtime does not use NumPy.
    "numpy",
    # DeepCode uses Pydantic v2 only; the compatibility tree is unnecessary.
    "pydantic.v1",
    # No runtime path builds or installs Python distributions.
    "setuptools",
)

# --- Rust `dirgha-hostd` sidecar binary ----------------------------------------
# `app_server/env_scrub.py` runs `dirgha-hostd scrub-env` by default. In a
# packaged build it resolves that binary from the frozen bundle, so the release
# artifact has to be copied into the onedir root (beside the sidecar executable)
# by this script.
#
# The Python sidecar stays buildable without a Rust toolchain, but bundling is
# never silent: `DIRGHA_BUNDLE_HOSTD` selects the behaviour and every outcome is
# printed. `auto` (default) builds when cargo exists and otherwise prints why
# and continues (a packaged build then falls back to the Python env scrub); a
# requested bundle (`1`/`required`) that cannot be produced fails the build
# instead of shipping a frozen bundle without the binary it asks for.
HOSTD_PACKAGE = "dirgha-hostd"
HOSTD_BINARY = "dirgha-hostd"
#: `auto` (default): build when cargo exists, otherwise print why and continue.
#: `off`: do not bundle. `1`/`required`: build or fail. A path is copied as a
#: prebuilt artifact and fails when it is missing.
BUNDLE_HOSTD_ENV = "DIRGHA_BUNDLE_HOSTD"
#: Explicit prebuilt binary path; implies bundling regardless of the mode above.
HOSTD_PREBUILT_ENV = "DIRGHA_HOSTD_BIN"
#: Floor that catches a truncated download/copy without guessing at real sizes.
HOSTD_MIN_BYTES = 64 * 1024

# --- Rust `dirgha-native-host` kernel binary -----------------------------------
# `app_server/kernel.py` starts `dirgha-native-host --mcp` and resolves the
# packaged copy first, beside the frozen sidecar executable. The Python sidecar
# stays buildable without a Rust toolchain, so the default (`auto`) builds and
# bundles when cargo is available and prints why when it is not.
NATIVE_HOST_PACKAGE = "native-host"
NATIVE_HOST_BINARY = "dirgha-native-host"
#: `auto` (default): build when cargo exists, otherwise print why and continue.
#: `off`: do not bundle. `1`/`required`: build or fail. A path in
#: `DIRGHA_NATIVE_HOST_BIN` is copied as a prebuilt artifact and fails closed.
BUNDLE_NATIVE_HOST_ENV = "DIRGHA_BUNDLE_NATIVE_HOST"
#: Explicit prebuilt binary path; implies bundling regardless of the mode above.
NATIVE_HOST_PREBUILT_ENV = "DIRGHA_NATIVE_HOST_BIN"
#: Floor that catches a truncated download/copy without guessing at real sizes.
NATIVE_HOST_MIN_BYTES = 64 * 1024

# --- `dirgha` CLI executable ---------------------------------------------------
# The agent panel (`desktop/src-tauri/src/agent_mailbox.rs`) and the science
# inspector (`desktop/src-tauri/src/science_runs.rs`) both run `dirgha ...`
# through one shared spawn path. A packaged app has no `dirgha` on PATH, so the
# CLI is placed in the onedir root beside the sidecar executable, which Tauri
# ships as the `app-server/` resource — the same placement and resolution
# `app_server/kernel.py` uses for `dirgha-native-host`.
#
# The published CLI is the Node package `@dirgha/code`, whose bin
# (`bin/dirgha.mjs`) forwards to the compiled `dist/cli/main.js`. The bundle
# therefore carries the built package (bin, dist and the runtime dependency
# closure) plus a Node runtime, and a launcher named `dirgha` (`dirgha.cmd` on
# Windows, where a shell launcher has to be a command-script shim) that runs it
# with the bundled runtime. A self-contained single-file executable (a Node SEA
# build, or a native CLI) still lands through `DIRGHA_CLI_BIN`.
#
# `DIRGHA_BUNDLE_CLI` selects the behaviour, every outcome is printed, and a
# requested bundle that cannot be produced fails the build.
CLI_BINARY = "dirgha"
#: Directory beside the launcher holding the bundled Node CLI and runtime.
CLI_NODE_DIR = "dirgha-cli"
#: The package bin `dirgha --version` answers through (prints the marker).
CLI_BIN_ENTRY = Path("bin") / "dirgha.mjs"
#: The compiled CLI entry the bin forwards to; its absence means "not built".
CLI_DIST_ENTRY = Path("dist") / "cli" / "main.js"
#: `auto` (default): bundle when a built CLI and a Node runtime exist, otherwise
#: print why and continue. `off`: do not bundle. `1`/`required`: bundle or fail.
#: A path in `DIRGHA_CLI_BIN` is copied as a prebuilt single-file artifact and
#: fails closed.
BUNDLE_CLI_ENV = "DIRGHA_BUNDLE_CLI"
#: Explicit prebuilt single-file executable path; implies bundling regardless of
#: the mode above, and lands as `dirgha` / `dirgha.exe`.
CLI_PREBUILT_ENV = "DIRGHA_CLI_BIN"
#: Built `@dirgha/code` package directory (needs `bin/dirgha.mjs` and
#: `dist/cli/main.js`); defaults to the repository checkout when it is built.
CLI_SOURCE_ENV = "DIRGHA_CLI_DIR"
#: Node runtime to ship beside the CLI; defaults to `node` on PATH.
CLI_NODE_ENV = "DIRGHA_NODE_BIN"
#: Floor that catches a truncated download/copy without guessing at real sizes.
CLI_MIN_BYTES = 64 * 1024
#: Node itself is tens of megabytes; a megabyte catches a truncated runtime.
CLI_NODE_MIN_BYTES = 1024 * 1024
#: `dirgha --version` prints `@dirgha/code <version>`; the marker is what the
#: build smokes an artifact against before copying it into the bundle.
CLI_VERSION_MARKER = "@dirgha/code"


def target_triple() -> str:
    configured = read_harness_env("DIRGHA_TARGET_TRIPLE") or os.environ.get(
        "CARGO_BUILD_TARGET"
    )
    if configured:
        return configured
    completed = subprocess.run(
        ["rustc", "-vV"],
        check=True,
        capture_output=True,
        text=True,
    )
    for line in completed.stdout.splitlines():
        if line.startswith("host: "):
            return line.removeprefix("host: ").strip()
    raise RuntimeError("rustc did not report a host target triple")


def builder_python() -> Path:
    configured = read_harness_env("DIRGHA_SIDECAR_PYTHON")
    if configured:
        candidate = Path(configured).expanduser()
        # Do not resolve symlinks here: on POSIX a venv's bin/python is a
        # symlink to the system interpreter, and resolving it loses the venv's
        # site-packages (including PyInstaller and the sidecar dependencies).
        candidate = candidate if candidate.is_absolute() else Path.cwd() / candidate
        candidate = candidate.absolute()
        reason = _invalid_builder_reason(candidate)
        if reason is not None:
            raise RuntimeError(f"invalid DIRGHA_SIDECAR_PYTHON: {reason}")
        return candidate

    relative_python = "Scripts/python.exe" if os.name == "nt" else "bin/python"
    candidates = (
        SIDECAR_ENV_ROOT / relative_python,
        REPOSITORY_ROOT / ".venv" / relative_python,
        Path(sys.executable),
    )
    failures: list[str] = []
    for candidate in candidates:
        reason = _invalid_builder_reason(candidate)
        if reason is None:
            return candidate
        failures.append(f"{candidate}: {reason}")
    detail = "\n".join(f"  - {failure}" for failure in failures)
    raise RuntimeError(
        "no complete Python 3.12 sidecar environment was found.\n"
        "Run `npm run setup:sidecar` from desktop or set "
        "DIRGHA_SIDECAR_PYTHON.\n"
        f"{detail}"
    )


def _invalid_builder_reason(python: Path) -> str | None:
    if not python.is_file():
        return "executable does not exist"
    probe = (
        "import importlib, json, sys\n"
        f"names = {REQUIRED_IMPORTS!r}\n"
        "errors = {}\n"
        "for name in names:\n"
        "    try:\n"
        "        importlib.import_module(name)\n"
        "    except Exception as exc:\n"
        "        errors[name] = f'{type(exc).__name__}: {exc}'\n"
        "print(json.dumps({'version': list(sys.version_info[:2]), 'errors': errors}))\n"
    )
    try:
        completed = subprocess.run(
            [str(python), "-c", probe],
            check=True,
            capture_output=True,
            text=True,
            timeout=30,
        )
        result = json.loads(completed.stdout)
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as exc:
        return f"probe failed: {exc}"
    if result.get("version") != [3, 12]:
        version = ".".join(str(value) for value in result.get("version", []))
        return f"Python 3.12 is required, found {version or 'unknown'}"
    errors = result.get("errors")
    if isinstance(errors, dict) and errors:
        missing = ", ".join(f"{name} ({error})" for name, error in errors.items())
        return f"required imports failed: {missing}"
    return None


def sidecar_binary_name(target: str, name: str = "deepcode-app-server") -> str:
    return f"{name}.exe" if "windows" in target else name


def hostd_binary_name(target: str) -> str:
    return sidecar_binary_name(target, HOSTD_BINARY)


def hostd_bundle_path(target: str) -> Path:
    """Where the Rust CLI lands inside the frozen onedir bundle.

    The onedir root beside the sidecar executable is intentional:
    ``app_server/env_scrub.py`` resolves the packaged copy as
    ``Path(sys.executable).parent / "dirgha-hostd"``, and Tauri ships that whole
    directory as the ``app-server/`` resource.
    """
    return APP_SERVER_ROOT / hostd_binary_name(target)


def bundle_hostd_mode() -> str:
    """Read ``DIRGHA_BUNDLE_HOSTD`` and return ``auto``, ``off`` or ``required``."""
    raw = (os.environ.get(BUNDLE_HOSTD_ENV) or "").strip().lower()
    if raw in ("0", "false", "no", "off"):
        return "off"
    if raw in ("1", "true", "yes", "on", "required", "require"):
        return "required"
    if raw in ("", "auto"):
        return "auto"
    raise RuntimeError(
        f"invalid {BUNDLE_HOSTD_ENV}={raw!r}: use auto, off, required, "
        f"or put a prebuilt binary path in {HOSTD_PREBUILT_ENV}"
    )


def _rustc_host_triple() -> str:
    completed = subprocess.run(
        ["rustc", "-vV"],
        check=True,
        capture_output=True,
        text=True,
    )
    for line in completed.stdout.splitlines():
        if line.startswith("host: "):
            return line.removeprefix("host: ").strip()
    raise RuntimeError("rustc did not report a host target triple")


def build_hostd(target: str) -> Path:
    """Build ``dirgha-hostd`` in release mode for ``target`` and return its path."""
    cargo = shutil.which("cargo")
    if cargo is None:
        raise RuntimeError(
            f"{BUNDLE_HOSTD_ENV} requested the Rust host binary but cargo is not "
            f"on PATH. Install Rust, set {HOSTD_PREBUILT_ENV} to a prebuilt "
            f"binary, or set {BUNDLE_HOSTD_ENV}=off."
        )
    command = [cargo, "build", "--release", "--package", HOSTD_PACKAGE, "--bin", HOSTD_BINARY]
    if target != _rustc_host_triple():
        # Cross build: cargo namespaces the output under target/<triple>/.
        command.extend(("--target", target))
        output = REPOSITORY_ROOT / "target" / target / "release" / hostd_binary_name(target)
    else:
        output = REPOSITORY_ROOT / "target" / "release" / hostd_binary_name(target)
    subprocess.run(command, cwd=REPOSITORY_ROOT, check=True)
    if not output.is_file():
        raise RuntimeError(f"cargo did not produce {output}")
    return output


def verify_hostd(binary: Path) -> None:
    """Prove the artifact is the real ``dirgha-hostd`` CLI before copying it."""
    request = json.dumps({"schema": "dirgha.exec-env/v1", "env": {}})
    try:
        completed = subprocess.run(
            [str(binary), "scrub-env"],
            input=request,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        # A prebuilt artifact without an execute bit (or the wrong architecture)
        # fails at spawn time. Report it as a bundling failure with the reason
        # instead of leaking a bare OSError out of the build.
        raise RuntimeError(f"cannot run {binary} scrub-env: {error}") from error
    if completed.returncode != 0:
        raise RuntimeError(
            f"{binary} scrub-env exited {completed.returncode}: "
            f"{completed.stderr.strip()[-500:]}"
        )
    try:
        payload = json.loads(completed.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"{binary} scrub-env wrote invalid JSON: {error}") from error
    if (
        not isinstance(payload, dict)
        or payload.get("remove") != []
        or payload.get("set") != {}
    ):
        raise RuntimeError(
            f"{binary} scrub-env did not return an empty delta for an empty "
            f"environment: {payload!r}"
        )


def bundle_hostd(target: str) -> Path | None:
    """Copy or build ``dirgha-hostd`` into the frozen bundle.

    Returns the bundled path, or ``None`` when bundling is not requested. A
    requested bundle that cannot be produced raises instead of leaving the
    packaged sidecar without the binary it asks for.
    """
    prebuilt = (os.environ.get(HOSTD_PREBUILT_ENV) or "").strip()
    mode = bundle_hostd_mode()
    if mode == "off" and not prebuilt:
        print(
            f"[hostd] not bundled ({BUNDLE_HOSTD_ENV} is off); a packaged build "
            f"will fall back to the Python env scrub. Set {BUNDLE_HOSTD_ENV}=1 "
            "to bundle it."
        )
        return None

    if prebuilt:
        source = Path(prebuilt).expanduser()
        if not source.is_file():
            raise RuntimeError(f"{HOSTD_PREBUILT_ENV} does not exist: {source}")
        origin = f"{HOSTD_PREBUILT_ENV}={source}"
    else:
        try:
            source = build_hostd(target)
        except RuntimeError as error:
            if mode == "auto":
                print(f"[hostd] not bundled: {error}")
                return None
            raise
        origin = "cargo build --release"

    size = source.stat().st_size
    if size < HOSTD_MIN_BYTES:
        raise RuntimeError(
            f"{source} is {size} bytes, below the {HOSTD_MIN_BYTES}-byte floor; "
            "refusing to bundle a truncated binary"
        )
    verify_hostd(source)
    destination = hostd_bundle_path(target)
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    if os.name != "nt":
        destination.chmod(0o755)
    print(f"[hostd] bundled {origin} -> {destination}")
    return destination


def native_host_binary_name(target: str) -> str:
    return sidecar_binary_name(target, NATIVE_HOST_BINARY)


def native_host_bundle_path(target: str) -> Path:
    """Where the Rust kernel lands inside the frozen onedir bundle.

    The onedir root beside the sidecar executable is intentional:
    ``app_server/kernel.py`` resolves the packaged copy as
    ``Path(sys.executable).parent / "dirgha-native-host"``, and Tauri ships
    that whole directory as the ``app-server/`` resource.
    """
    return APP_SERVER_ROOT / native_host_binary_name(target)


def bundle_native_host_mode() -> str:
    """Read ``DIRGHA_BUNDLE_NATIVE_HOST`` and return ``auto``, ``off`` or ``required``."""
    raw = (os.environ.get(BUNDLE_NATIVE_HOST_ENV) or "").strip().lower()
    if raw in ("0", "false", "no", "off"):
        return "off"
    if raw in ("1", "true", "yes", "on", "required", "require"):
        return "required"
    if raw in ("", "auto"):
        return "auto"
    raise RuntimeError(
        f"invalid {BUNDLE_NATIVE_HOST_ENV}={raw!r}: use auto, off, required, "
        f"or put a prebuilt binary path in {NATIVE_HOST_PREBUILT_ENV}"
    )


def build_native_host(target: str) -> Path:
    """Build ``dirgha-native-host`` in release mode for ``target``."""
    cargo = shutil.which("cargo")
    if cargo is None:
        raise RuntimeError(
            f"{BUNDLE_NATIVE_HOST_ENV} requested the Rust kernel binary but "
            f"cargo is not on PATH. Install Rust, set "
            f"{NATIVE_HOST_PREBUILT_ENV} to a prebuilt binary, or set "
            f"{BUNDLE_NATIVE_HOST_ENV}=off."
        )
    command = [
        cargo,
        "build",
        "--release",
        "--package",
        NATIVE_HOST_PACKAGE,
        "--bin",
        NATIVE_HOST_BINARY,
    ]
    if target != _rustc_host_triple():
        # Cross build: cargo namespaces the output under target/<triple>/.
        command.extend(("--target", target))
        output = (
            REPOSITORY_ROOT
            / "target"
            / target
            / "release"
            / native_host_binary_name(target)
        )
    else:
        output = (
            REPOSITORY_ROOT / "target" / "release" / native_host_binary_name(target)
        )
    subprocess.run(command, cwd=REPOSITORY_ROOT, check=True)
    if not output.is_file():
        raise RuntimeError(f"cargo did not produce {output}")
    return output


def verify_native_host(binary: Path) -> None:
    """Prove the artifact answers the ``--mcp`` initialize handshake."""
    request = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "clientInfo": {"name": "sidecar-build-smoke", "version": "1"},
            },
        }
    )
    try:
        with tempfile.TemporaryDirectory() as workdir:
            completed = subprocess.run(
                [str(binary), "--mcp"],
                input=f"{request}\n",
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
                cwd=workdir,
            )
    except (OSError, subprocess.SubprocessError) as error:
        raise RuntimeError(f"cannot run {binary} --mcp: {error}") from error
    if completed.returncode != 0:
        raise RuntimeError(
            f"{binary} --mcp exited {completed.returncode}: "
            f"{completed.stderr.strip()[-500:]}"
        )
    lines = [line for line in completed.stdout.splitlines() if line.strip()]
    try:
        payload = json.loads(lines[0])
    except (IndexError, json.JSONDecodeError) as error:
        raise RuntimeError(
            f"{binary} --mcp wrote an invalid initialize response: {error}"
        ) from error
    result = payload.get("result") if isinstance(payload, dict) else None
    server_info = result.get("serverInfo") if isinstance(result, dict) else None
    if (
        not isinstance(server_info, dict)
        or server_info.get("name") != NATIVE_HOST_BINARY
    ):
        raise RuntimeError(
            f"{binary} --mcp initialize did not identify {NATIVE_HOST_BINARY}: "
            f"{payload!r}"
        )


def bundle_native_host(target: str) -> Path | None:
    """Copy or build ``dirgha-native-host`` into the frozen bundle.

    Returns the bundled path, or ``None`` when bundling is not requested. A
    requested bundle that cannot be produced raises instead of leaving the
    packaged sidecar without its kernel.
    """
    prebuilt = (os.environ.get(NATIVE_HOST_PREBUILT_ENV) or "").strip()
    mode = bundle_native_host_mode()
    if mode == "off" and not prebuilt:
        print(
            f"[native-host] not bundled ({BUNDLE_NATIVE_HOST_ENV} is off); a "
            f"packaged build will fall back to the local renderer. Set "
            f"{BUNDLE_NATIVE_HOST_ENV}=1 to bundle it."
        )
        return None

    if prebuilt:
        source = Path(prebuilt).expanduser()
        if not source.is_file():
            raise RuntimeError(f"{NATIVE_HOST_PREBUILT_ENV} does not exist: {source}")
        origin = f"{NATIVE_HOST_PREBUILT_ENV}={source}"
    else:
        try:
            source = build_native_host(target)
        except RuntimeError as error:
            if mode == "auto":
                print(f"[native-host] not bundled: {error}")
                return None
            raise
        origin = "cargo build --release"

    size = source.stat().st_size
    if size < NATIVE_HOST_MIN_BYTES:
        raise RuntimeError(
            f"{source} is {size} bytes, below the {NATIVE_HOST_MIN_BYTES}-byte "
            "floor; refusing to bundle a truncated binary"
        )
    verify_native_host(source)
    destination = native_host_bundle_path(target)
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    if os.name != "nt":
        destination.chmod(0o755)
    print(f"[native-host] bundled {origin} -> {destination}")
    return destination


def cli_binary_name(target: str) -> str:
    """The filename of a prebuilt single-file CLI (``dirgha.exe`` on Windows)."""
    return sidecar_binary_name(target, CLI_BINARY)


def cli_bundle_path(target: str) -> Path:
    """Where a prebuilt single-file `dirgha` CLI lands inside the frozen bundle.

    The onedir root beside the sidecar executable is intentional: the Tauri
    shell resolves the packaged copy from the `app-server/` resource directory
    (``desktop/src-tauri/src/agent_mailbox.rs``), mirroring how
    ``app_server/kernel.py`` finds ``dirgha-native-host`` beside ``sys.executable``.
    """
    return APP_SERVER_ROOT / cli_binary_name(target)


def cli_launcher_name(target: str) -> str:
    """The filename of the Node CLI launcher (``dirgha.cmd`` on Windows).

    POSIX gets a shell script that execs the bundled Node runtime. Windows
    cannot execute a shell script directly and Node 24 has no single-file SEA
    builder, so the launcher there is a command-script shim, which
    ``CreateProcess`` runs directly (Python's ``subprocess`` and the Tauri
    resolver both spawn it by path).
    """
    return "dirgha.cmd" if "windows" in target else CLI_BINARY


def cli_launcher_path(target: str) -> Path:
    """Where the launcher runs the bundled Node CLI from."""
    return APP_SERVER_ROOT / cli_launcher_name(target)


def cli_node_bundle_path() -> Path:
    """The directory beside the launcher holding the Node CLI and runtime."""
    return APP_SERVER_ROOT / CLI_NODE_DIR


def node_runtime_name(target: str) -> str:
    return sidecar_binary_name(target, "node")


def bundle_cli_mode() -> str:
    """Read ``DIRGHA_BUNDLE_CLI`` and return ``auto``, ``off`` or ``required``."""
    raw = (os.environ.get(BUNDLE_CLI_ENV) or "").strip().lower()
    if raw in ("0", "false", "no", "off"):
        return "off"
    if raw in ("1", "true", "yes", "on", "required", "require"):
        return "required"
    if raw in ("", "auto"):
        return "auto"
    raise RuntimeError(
        f"invalid {BUNDLE_CLI_ENV}={raw!r}: use auto, off, required, "
        f"or put a prebuilt binary path in {CLI_PREBUILT_ENV}"
    )


def node_cli_source() -> Path | None:
    """The built `@dirgha/code` package directory, when one is present.

    `DIRGHA_CLI_DIR` names one explicitly and is validated (a wrong path fails
    closed). Otherwise the repository checkout is used when its CLI is built
    (`dist/cli/main.js` exists), then a locally installed copy of the package.
    """
    configured = (os.environ.get(CLI_SOURCE_ENV) or "").strip()
    if configured:
        root = Path(configured).expanduser()
        if not (root / CLI_BIN_ENTRY).is_file():
            raise RuntimeError(f"{CLI_SOURCE_ENV} has no {CLI_BIN_ENTRY}: {root}")
        if not (root / CLI_DIST_ENTRY).is_file():
            raise RuntimeError(
                f"{CLI_SOURCE_ENV} has no built {CLI_DIST_ENTRY}: {root}; "
                f"run `npm run build` in the checkout first"
            )
        return root
    candidates = (
        REPOSITORY_ROOT,
        REPOSITORY_ROOT / "node_modules" / "@dirgha" / "code",
    )
    for candidate in candidates:
        if (candidate / CLI_BIN_ENTRY).is_file() and (
            candidate / CLI_DIST_ENTRY
        ).is_file():
            return candidate
    return None


def node_runtime_binary(target: str) -> Path:
    """The Node runtime to ship with the bundled CLI."""
    configured = (os.environ.get(CLI_NODE_ENV) or "").strip()
    if configured:
        runtime = Path(configured).expanduser()
        if not runtime.is_file():
            raise RuntimeError(f"{CLI_NODE_ENV} does not exist: {runtime}")
        return runtime
    node = shutil.which("node")
    if node is None:
        raise RuntimeError(
            f"node is not on PATH for the `{node_runtime_name(target)}` "
            f"runtime. Install Node.js, set {CLI_NODE_ENV} to a Node binary, "
            f"or set {BUNDLE_CLI_ENV}=off."
        )
    return Path(node)


def _node_package_dir(parent: Path, name: str) -> Path | None:
    """Resolve an installed package the way Node does: nearest `node_modules`."""
    current = parent
    while True:
        candidate = current / "node_modules" / name
        if (candidate / "package.json").is_file():
            return candidate
        if current == current.parent:
            return None
        current = current.parent


def node_cli_runtime_packages(source: Path) -> list[Path]:
    """Every installed package reachable from the CLI's runtime dependencies.

    Dev dependencies stay out of the bundle; only the closure of
    `dependencies` (top-level and nested) is copied.
    """
    manifest = json.loads((source / "package.json").read_text(encoding="utf-8"))
    queue = [(source, name) for name in manifest.get("dependencies", {})]
    packages: list[Path] = []
    missing: list[str] = []
    while queue:
        parent, name = queue.pop(0)
        directory = _node_package_dir(parent, name)
        if directory is None:
            missing.append(name)
            continue
        if directory in packages:
            continue
        packages.append(directory)
        dependency_manifest = json.loads(
            (directory / "package.json").read_text(encoding="utf-8")
        )
        for dependency in dependency_manifest.get("dependencies", {}):
            queue.append((directory, dependency))
    if missing:
        raise RuntimeError(
            f"{source} is missing installed runtime dependencies "
            f"({', '.join(sorted(set(missing)))}); run `npm ci` in the checkout "
            "before bundling the CLI"
        )
    return packages


def write_cli_launcher(destination: Path, target: str) -> None:
    """Write the launcher that runs the bundled CLI with the bundled runtime."""
    entry = CLI_BIN_ENTRY.as_posix()
    if "windows" in target:
        windows_entry = entry.replace("/", "\\")
        body = (
            "@echo off\r\n"
            f"\"%~dp0{CLI_NODE_DIR}\\node.exe\" "
            f"\"%~dp0{CLI_NODE_DIR}\\{windows_entry}\" %*\r\n"
        )
    else:
        body = (
            "#!/bin/sh\n"
            "# Generated by desktop/scripts/build-sidecar.py: run the bundled\n"
            "# @dirgha/code CLI with the bundled Node runtime.\n"
            "set -e\n"
            'here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n'
            f'exec "$here/{CLI_NODE_DIR}/node" '
            f'"$here/{CLI_NODE_DIR}/{entry}" "$@"\n'
        )
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(body, encoding="utf-8", newline="")
    if os.name != "nt":
        destination.chmod(0o755)


def verify_cli(binary: Path, expected_version: str | None = None) -> str:
    """Prove the artifact is the real ``dirgha`` CLI before copying it.

    Returns the version it reported. ``expected_version`` is only checked when
    the caller pins one: the bundle is allowed to drift from the repository's
    ``package.json``, but it must at least identify itself as the CLI.
    """
    try:
        completed = subprocess.run(
            [str(binary), "--version"],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        # A prebuilt artifact without an execute bit (or the wrong architecture)
        # fails at spawn time. Report it as a bundling failure with the reason
        # instead of leaking a bare OSError out of the build.
        raise RuntimeError(f"cannot run {binary} --version: {error}") from error
    if completed.returncode != 0:
        raise RuntimeError(
            f"{binary} --version exited {completed.returncode}: "
            f"{completed.stderr.strip()[-500:]}"
        )
    lines = [line for line in completed.stdout.splitlines() if line.strip()]
    fields = lines[0].split() if lines else []
    if len(fields) < 2 or fields[0] != CLI_VERSION_MARKER:
        raise RuntimeError(
            f"{binary} --version did not identify {CLI_VERSION_MARKER}: "
            f"{completed.stdout.strip()[:200]!r}"
        )
    version = fields[1]
    if expected_version is not None and version != expected_version:
        raise RuntimeError(
            f"{binary} is {CLI_VERSION_MARKER} {version}, expected "
            f"{expected_version}; refusing to bundle a mismatched CLI"
        )
    return version


def _bundle_prebuilt_cli(source: Path, target: str) -> Path:
    size = source.stat().st_size
    if size < CLI_MIN_BYTES:
        raise RuntimeError(
            f"{source} is {size} bytes, below the {CLI_MIN_BYTES}-byte floor; "
            "refusing to bundle a truncated binary"
        )
    destination = cli_bundle_path(target)
    version = verify_cli(source)
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, destination)
    if os.name != "nt":
        destination.chmod(0o755)
    print(
        f"[cli] bundled {CLI_PREBUILT_ENV}={source} "
        f"({CLI_VERSION_MARKER} {version}) -> {destination}"
    )
    return destination


def _bundle_node_cli(source: Path, runtime: Path, target: str) -> Path:
    """Copy the built Node CLI, its runtime deps and the Node runtime, then smoke it."""
    if not (source / "package.json").is_file():
        raise RuntimeError(f"{source} has no package.json; cannot bundle the CLI")
    runtime_size = runtime.stat().st_size
    if runtime_size < CLI_NODE_MIN_BYTES:
        raise RuntimeError(
            f"{runtime} is {runtime_size} bytes, below the "
            f"{CLI_NODE_MIN_BYTES}-byte floor; refusing to bundle a truncated "
            "Node runtime"
        )
    packages = node_cli_runtime_packages(source)

    node_bundle = cli_node_bundle_path()
    launcher = cli_launcher_path(target)
    shutil.rmtree(node_bundle, ignore_errors=True)
    try:
        node_bundle.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / "package.json", node_bundle / "package.json")
        shutil.copytree(source / "bin", node_bundle / "bin")
        shutil.copytree(source / "dist", node_bundle / "dist")
        for package in packages:
            shutil.copytree(
                package,
                node_bundle / package.relative_to(source),
                dirs_exist_ok=True,
            )
        bundled_runtime = node_bundle / node_runtime_name(target)
        shutil.copy2(runtime, bundled_runtime)
        if "windows" not in target:
            bundled_runtime.chmod(0o755)
        write_cli_launcher(launcher, target)
        version = verify_cli(launcher)
    except Exception:
        shutil.rmtree(node_bundle, ignore_errors=True)
        launcher.unlink(missing_ok=True)
        raise
    print(
        f"[cli] bundled {CLI_VERSION_MARKER} {version} with "
        f"{runtime.name} -> {launcher}"
    )
    return launcher


def bundle_cli(target: str) -> Path | None:
    """Copy or bundle the ``dirgha`` CLI into the frozen bundle.

    Returns the bundled launcher path, or ``None`` when bundling is not
    requested. A requested bundle that cannot be produced raises instead of
    leaving the packaged app without the CLI the agent panel and science
    inspector spawn: `DIRGHA_CLI_BIN` supplies a self-contained executable, or
    the built `@dirgha/code` package and a Node runtime are bundled together.
    """
    prebuilt = (os.environ.get(CLI_PREBUILT_ENV) or "").strip()
    mode = bundle_cli_mode()
    if mode == "off" and not prebuilt:
        print(
            f"[cli] not bundled ({BUNDLE_CLI_ENV} is off); a packaged build will "
            f"only reach a `{CLI_BINARY}` that happens to be on PATH. Set "
            f"{BUNDLE_CLI_ENV}=1 to bundle it."
        )
        return None

    if prebuilt:
        source = Path(prebuilt).expanduser()
        if not source.is_file():
            raise RuntimeError(f"{CLI_PREBUILT_ENV} does not exist: {source}")
        return _bundle_prebuilt_cli(source, target)

    try:
        source = node_cli_source()
        if source is None:
            raise RuntimeError(
                f"no built {CLI_VERSION_MARKER} CLI at {CLI_DIST_ENTRY} in "
                f"{REPOSITORY_ROOT}; run `npm run build` in the checkout, set "
                f"{CLI_SOURCE_ENV} to a built package directory, set "
                f"{CLI_PREBUILT_ENV} to a self-contained `{CLI_BINARY}` "
                f"executable, or set {BUNDLE_CLI_ENV}=off."
            )
        runtime = node_runtime_binary(target)
    except RuntimeError as error:
        if mode == "auto":
            print(f"[cli] not bundled: {error}")
            return None
        raise
    return _bundle_node_cli(source, runtime, target)


def neutralise_vendored_source() -> Path:
    """Generate the neutralised `app_server/_upstream` copy for this build.

    Copies the `app_server` package shell verbatim (so the package still imports),
    then runs the release neutraliser to rewrite the vendored `_upstream`
    comments/docstrings/prose to neutral wording. The neutraliser exits non-zero
    if a denylisted name still ships, which fails the build here. The git source
    is never modified.
    """
    shutil.rmtree(NEUTRALISED_ROOT, ignore_errors=True)
    shell = NEUTRALISED_ROOT / "app_server"
    shutil.copytree(
        REPOSITORY_ROOT / "app_server",
        shell,
        ignore=shutil.ignore_patterns("_upstream"),
    )
    subprocess.run(
        [
            "node",
            str(REPOSITORY_ROOT / "scripts" / "release" / "neutralise-vendored-names.mjs"),
            "--out",
            str(NEUTRALISED_ROOT),
        ],
        cwd=REPOSITORY_ROOT,
        check=True,
    )
    if not (NEUTRALISED_UPSTREAM_ROOT / "LICENSE").is_file():
        raise RuntimeError("neutralised vendored tree is missing the upstream LICENSE")
    return NEUTRALISED_UPSTREAM_ROOT


def _neutralised_source(source: Path) -> Path:
    """Map a bundled source path under the vendored tree to its neutralised copy."""
    try:
        relative = source.relative_to(UPSTREAM_ROOT)
    except ValueError:
        return source
    return NEUTRALISED_UPSTREAM_ROOT / relative


def main() -> int:
    target = target_triple()
    name = "deepcode-app-server"
    neutralise_vendored_source()
    shutil.rmtree(APP_SERVER_ROOT, ignore_errors=True)
    command = [
        str(builder_python()),
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onedir",
        "--name",
        name,
        "--paths",
        str(NEUTRALISED_ROOT),
        "--paths",
        str(REPOSITORY_ROOT),
        "--distpath",
        str(DIST_ROOT),
        "--workpath",
        str(BUILD_ROOT / "work" / target),
        "--specpath",
        str(BUILD_ROOT / "spec" / target),
    ]
    for module in EXCLUDED_MODULES:
        command.extend(("--exclude-module", module))
    for module in HIDDEN_IMPORTS:
        command.extend(("--hidden-import", module))
    for source, destination in BUNDLED_DATA:
        source = _neutralised_source(source)
        if not source.exists():
            raise RuntimeError(f"required sidecar resource is missing: {source}")
        command.extend(("--add-data", f"{source}{os.pathsep}{destination}"))
    command.append(str(BUILD_ROOT / "entry_stub.py"))
    DIST_ROOT.mkdir(parents=True, exist_ok=True)
    subprocess.run(command, cwd=REPOSITORY_ROOT, check=True)
    binary = APP_SERVER_ROOT / sidecar_binary_name(target, name)
    if not binary.is_file():
        raise RuntimeError(f"PyInstaller did not produce {binary}")
    _verify_bundle(binary)
    # Optional Rust CLI, copied into the onedir root beside the sidecar so
    # `app_server/env_scrub.py` finds it in a packaged build.
    bundle_hostd(target)
    # Rust kernel, copied into the onedir root beside the sidecar so
    # `app_server/kernel.py` resolves the packaged copy first.
    bundle_native_host(target)
    # `dirgha` CLI, copied into the same onedir root so the Tauri shell's
    # `cli_program()` finds it before PATH for the agent panel and the science
    # inspector.
    bundle_cli(target)
    print(binary)
    return 0


def _verify_bundle(binary: Path) -> None:
    probe = subprocess.run(
        [str(binary), "--verify-runtime"],
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    )
    result = json.loads(probe.stdout)
    if (
        result.get("ok") is not True
        or result.get("skillCreator") is not True
        or not result.get("bundledMcpPresets")
        or result.get("helperScripts") is not True
        or result.get("webAssets") is not True
        or result.get("vendoredAppServer") is not True
        or result.get("vendoredDispatcher") is not True
        or result.get("vendoredMcpPresetsModule") is not True
        or result.get("bundledUpstreamMcpPresets") is not True
        or result.get("upstreamGoalPrompts") is not True
        or result.get("builtinSkills") is not True
        or result.get("upstreamHelperScripts") is not True
    ):
        raise RuntimeError("packaged runtime import probe did not report success")

    smoke_root = BUILD_ROOT / "smoke"
    shutil.rmtree(smoke_root, ignore_errors=True)
    home = smoke_root / "home"
    artifacts = smoke_root / "artifacts"
    environment = dict(os.environ)
    # App-server runtime home contract (upstream names), not harness config.
    environment["DEEPCODE_HOME"] = str(home)
    environment["DEEPCODE_SESSIONS_DIR"] = str(home / "sessions")
    environment["DIRGHA_ARTIFACT_DIR"] = str(artifacts)
    initialize = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "1.0",
            "clientInfo": {"name": "sidecar-build-smoke", "version": "1"},
        },
    }
    shutdown = {"jsonrpc": "2.0", "id": 2, "method": "shutdown", "params": {}}
    process = None
    try:
        process = subprocess.Popen(
            [str(binary)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=environment,
        )
        stdout, stderr = process.communicate(
            f"{json.dumps(initialize)}\n{json.dumps(shutdown)}\n",
            timeout=30,
        )
        if process.returncode != 0:
            raise RuntimeError(
                f"packaged App Server smoke failed ({process.returncode}): "
                f"{stderr[-2_000:]}"
            )
        responses = [json.loads(line) for line in stdout.splitlines() if line.strip()]
        if (
            len(responses) != 2
            or responses[0].get("result", {}).get("protocolVersion") != "1.0"
            or responses[1].get("result") != {"accepted": True}
        ):
            raise RuntimeError(
                "packaged App Server smoke returned invalid RPC responses"
            )
    except subprocess.TimeoutExpired:
        if process is not None:
            process.kill()
            stdout, stderr = process.communicate()
        else:
            stderr = "Timed out starting the packaged App Server"
        raise RuntimeError(
            f"packaged App Server smoke timed out: {stderr[-2_000:]}"
        ) from None
    finally:
        if process is not None and process.poll() is None:
            process.kill()
            process.communicate()
        shutil.rmtree(smoke_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())

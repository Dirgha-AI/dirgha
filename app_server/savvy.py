"""Local Savvy preference bridge for Dirgha Desktop.

The desktop sidecar runs the vendored upstream runtime with an isolated
``DEEPCODE_HOME``, so its settings store is not the CLI's
``~/.dirgha/config.json``. This module is the one place Desktop reads and
writes the CLI's Savvy opt-in, using the same rules as
``src/mcp/savvy-mcp.ts`` and ``src/cli/subcommands/savvy.ts``:

- Default OFF: missing, unreadable, malformed or non-boolean values mean
  disabled; only ``savvy.enabled === true`` enables it.
- Detection never executes anything: ``SAVVY_BIN`` is authoritative when set
  (a broken override reports "not installed" rather than falling back to
  PATH); otherwise a ``savvy.bin`` path recorded by ``dirgha computer setup``
  is used when it still points at an executable, then PATH is scanned for
  ``savvy`` (``savvy.exe`` on Windows).
- Writes preserve every other key (including sibling keys inside ``savvy``)
  through a private temp file + atomic replace. Malformed JSON is tolerated:
  the file is rewritten with a warning, matching the CLI.
- The status and toggle handlers never install, probe or start Savvy; they
  only read and write the preference the CLI's lazy MCP loader reads.
- ``savvy/setup`` is the explicit one-step setup flow: it runs the Dirgha
  CLI's ``dirgha computer setup --json`` (install engine, resolve model,
  enable, smoke test) and returns its report. Nothing runs until the user
  asks for it.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

from .errors import RpcError

SAVVY_MCP_SERVER_NAME = "savvy"
#: Computer-use turns exceed the 30 s MCP default; Savvy gets 120 s.
SAVVY_MCP_TIMEOUT_MS = 120_000
SAVVY_INSTALL_HINT = "pip install dirgha-savvy"
#: pip install plus doctor/demo can take a few minutes on a cold cache.
SAVVY_SETUP_TIMEOUT_SECONDS = 360.0
_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_ENV_VAR_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def savvy_config_path() -> Path:
    """Path of the user-level CLI config that holds the Savvy preference."""
    return Path.home() / ".dirgha" / "config.json"


def _is_executable_file(path: Path, platform: str) -> bool:
    try:
        mode = path.stat()
        if not stat.S_ISREG(mode.st_mode):
            return False
        if platform == "win32":
            return True
        return os.access(path, os.X_OK)
    except OSError:
        return False


def read_savvy_bin(config_path: Path | str | None = None) -> str | None:
    """Read the recorded ``savvy.bin`` executable path; anything else is None."""
    path = Path(config_path) if config_path is not None else savvy_config_path()
    try:
        if not path.exists():
            return None
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(parsed, dict):
        return None
    savvy = parsed.get("savvy")
    if not isinstance(savvy, dict):
        return None
    value = savvy.get("bin")
    return value.strip() if isinstance(value, str) and value.strip() else None


def detect_savvy(
    *,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
    config_path: Path | str | None = None,
) -> dict[str, Any]:
    """Locate the Savvy executable without executing anything."""
    env = os.environ if env is None else env
    platform = sys.platform if platform is None else platform
    override = (env.get("SAVVY_BIN") or "").strip()
    if override:
        if _is_executable_file(Path(override), platform):
            return {"installed": True, "command": override, "source": "env"}
        return {"installed": False, "command": None, "source": None}

    recorded = read_savvy_bin(config_path)
    if recorded and _is_executable_file(Path(recorded), platform):
        return {"installed": True, "command": recorded, "source": "config"}

    path_var = env.get("PATH") or env.get("Path") or ""
    names = ("savvy.exe", "savvy") if platform == "win32" else ("savvy",)
    for raw_dir in path_var.split(os.pathsep):
        directory = raw_dir.strip().strip('"')
        if not directory:
            continue
        for name in names:
            candidate = Path(directory) / name
            if _is_executable_file(candidate, platform):
                return {
                    "installed": True,
                    "command": str(candidate),
                    "source": "path",
                }
    return {"installed": False, "command": None, "source": None}


def read_savvy_enabled(config_path: Path | str | None = None) -> bool:
    """Read the Savvy opt-in flag; anything but ``true`` means disabled."""
    path = Path(config_path) if config_path is not None else savvy_config_path()
    try:
        if not path.exists():
            return False
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(parsed, dict):
        return False
    savvy = parsed.get("savvy")
    if not isinstance(savvy, dict):
        return False
    return savvy.get("enabled") is True


def write_savvy_enabled(
    enabled: bool,
    config_path: Path | str | None = None,
) -> str | None:
    """Persist ``savvy.enabled``, preserving all other keys.

    Returns a warning string when the existing file was malformed and had to
    be rewritten, otherwise ``None``. Mirrors the CLI's temp-file + rename
    write so a crash cannot leave a partial config behind.
    """
    path = Path(config_path) if config_path is not None else savvy_config_path()
    path.parent.mkdir(parents=True, exist_ok=True)

    raw: dict[str, Any] = {}
    malformed = False
    try:
        if path.exists():
            parsed = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                raw = parsed
            else:
                malformed = True
    except (OSError, ValueError):
        malformed = True

    existing_savvy = raw.get("savvy")
    savvy = dict(existing_savvy) if isinstance(existing_savvy, dict) else {}
    savvy["enabled"] = bool(enabled)
    raw["savvy"] = savvy

    descriptor, tmp_name = tempfile.mkstemp(
        prefix=f".config.json.{os.getpid()}.",
        suffix=".tmp",
        dir=str(path.parent),
    )
    handle: Any | None = None
    try:
        # fchmod is POSIX-only; Windows has no equivalent and must skip it.
        if hasattr(os, "fchmod"):
            os.fchmod(descriptor, 0o600)
        handle = os.fdopen(descriptor, "w", encoding="utf-8")
        with handle:
            json.dump(raw, handle, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        if handle is None:
            try:
                os.close(descriptor)
            except OSError:
                pass
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

    if malformed:
        return (
            f"[dirgha] warning: {path} was malformed; rewriting it with the "
            "savvy preference."
        )
    return None


def get_savvy_status(
    *,
    config_path: Path | str | None = None,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
) -> dict[str, Any]:
    """Compute the current Savvy status without executing anything."""
    path = Path(config_path) if config_path is not None else savvy_config_path()
    enabled = read_savvy_enabled(path)
    detection = detect_savvy(env=env, platform=platform, config_path=path)
    hint = None
    if enabled and not detection["installed"]:
        hint = (
            f"Savvy is enabled but not installed. Install it with: "
            f"{SAVVY_INSTALL_HINT} (or set SAVVY_BIN to the executable)."
        )
    return {
        "enabled": enabled,
        "installed": detection["installed"],
        "command": detection["command"],
        "source": detection["source"],
        "configPath": str(path),
        "hint": hint,
        "warning": None,
    }


def set_savvy_enabled(
    enabled: bool,
    *,
    config_path: Path | str | None = None,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
) -> dict[str, Any]:
    """Persist the preference and return the fresh status plus any warning."""
    path = Path(config_path) if config_path is not None else savvy_config_path()
    warning = write_savvy_enabled(bool(enabled), path)
    status = get_savvy_status(config_path=path, env=env, platform=platform)
    status["warning"] = warning
    return status


# -- one-step setup (runs the Dirgha CLI) -----------------------------------


def resolve_dirgha_cli(
    *,
    env: Mapping[str, str] | None = None,
    frozen: bool | None = None,
    executable: Path | str | None = None,
    which: Callable[[str], str | None] | None = None,
    repo_root: Path | str | None = None,
) -> list[str] | None:
    """Locate the Dirgha CLI as an argv prefix: explicit, bundled, PATH, repo.

    ``DIRGHA_CLI_PATH`` wins when it names a file; a frozen sidecar looks
    beside its own executable (``desktop/scripts/build-sidecar.py`` copies the
    CLI into the onedir root); then PATH; then the repo checkout's
    ``bin/dirgha.mjs`` through ``node``. Returns ``None`` when nothing exists.
    """
    env = os.environ if env is None else env
    which_fn = shutil.which if which is None else which
    explicit = (env.get("DIRGHA_CLI_PATH") or "").strip()
    if explicit and Path(explicit).is_file():
        if explicit.lower().endswith((".mjs", ".js", ".cjs")):
            node = which_fn("node")
            if node:
                return [node, explicit]
        elif os.name == "nt" or os.access(explicit, os.X_OK):
            return [explicit]
    names = ("dirgha.exe", "dirgha.cmd", "dirgha") if os.name == "nt" else ("dirgha",)
    is_frozen = getattr(sys, "frozen", False) if frozen is None else frozen
    if is_frozen:
        base = Path(executable) if executable is not None else Path(sys.executable)
        base = base.resolve().parent
        for name in names:
            candidate = base / name
            if candidate.is_file():
                return [str(candidate)]
    for name in names:
        found = which_fn(name)
        if found:
            return [found]
    root = (
        Path(repo_root)
        if repo_root is not None
        else Path(__file__).resolve().parent.parent
    )
    script = root / "bin" / "dirgha.mjs"
    node = which_fn("node")
    if script.is_file() and node:
        return [node, str(script)]
    return None


def _validate_setup_params(params: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(params, Mapping):
        raise RpcError(-32602, "savvy/setup params must be an object")
    model = params.get("model")
    if model is not None:
        if not isinstance(model, str) or not _MODEL_ID_RE.match(model.strip()):
            raise RpcError(
                -32602,
                "savvy/setup model must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}",
            )
        model = model.strip()
    base_url = params.get("baseUrl")
    if base_url is not None:
        if not isinstance(base_url, str):
            raise RpcError(-32602, "savvy/setup baseUrl must be a string")
        candidate = base_url.strip()
        parsed = urllib.parse.urlsplit(candidate)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise RpcError(-32602, "savvy/setup baseUrl must be an http or https URL")
        if parsed.username or parsed.password:
            raise RpcError(-32602, "savvy/setup baseUrl must not contain credentials")
        base_url = candidate
    api_key_env = params.get("apiKeyEnv")
    if api_key_env is not None:
        if not isinstance(api_key_env, str) or not _ENV_VAR_RE.match(api_key_env.strip()):
            raise RpcError(
                -32602,
                "savvy/setup apiKeyEnv must be an environment variable name",
            )
        api_key_env = api_key_env.strip()
    dry_run = params.get("dryRun")
    if dry_run is not None and not isinstance(dry_run, bool):
        raise RpcError(-32602, "savvy/setup dryRun must be a boolean")
    return {
        "model": model,
        "baseUrl": base_url,
        "apiKeyEnv": api_key_env,
        "dryRun": dry_run,
    }


def _default_setup_runner(
    argv: list[str], timeout: float
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        argv,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def run_savvy_setup(
    params: Mapping[str, Any] | None = None,
    *,
    cli: Sequence[str] | None = None,
    runner: Callable[[list[str], float], subprocess.CompletedProcess[str]] | None = None,
    env: Mapping[str, str] | None = None,
    timeout: float = SAVVY_SETUP_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """Run ``dirgha computer setup --json`` and return its report payload.

    The CLI owns the setup logic (pip install with virtualenv fallback, model
    profile lookup, config write, doctor/demo smoke test); this handler only
    validates parameters, spawns it argv-only and unwraps the JSON envelope.
    """
    validated = _validate_setup_params(params or {})
    prefix = list(cli) if cli is not None else resolve_dirgha_cli(env=env)
    if not prefix:
        raise RpcError(
            -32603,
            "The Dirgha CLI is not available to run computer setup",
            {
                "code": "SAVVY_SETUP_UNAVAILABLE",
                "retryable": False,
                "hint": "Run 'dirgha computer setup' in a terminal",
            },
        )
    argv = [*prefix, "computer", "setup", "--json"]
    if validated["model"]:
        argv += ["--model", validated["model"]]
    if validated["baseUrl"]:
        argv += ["--base-url", validated["baseUrl"]]
    if validated["apiKeyEnv"]:
        argv += ["--api-key-env", validated["apiKeyEnv"]]
    if validated["dryRun"]:
        argv += ["--dry-run"]
    run = _default_setup_runner if runner is None else runner
    try:
        completed = run(argv, timeout)
    except subprocess.TimeoutExpired as error:
        raise RpcError(
            -32603,
            "computer setup timed out",
            {"code": "SAVVY_SETUP_TIMEOUT", "retryable": True},
        ) from error
    except OSError as error:
        raise RpcError(
            -32603,
            f"could not run the Dirgha CLI: {error}",
            {"code": "SAVVY_SETUP_UNAVAILABLE", "retryable": False},
        ) from error

    envelope: Any = None
    for line in reversed((completed.stdout or "").splitlines()):
        if not line.strip():
            continue
        try:
            envelope = json.loads(line)
        except ValueError:
            continue
        break
    if not isinstance(envelope, dict) or "ok" not in envelope:
        detail = (completed.stderr or completed.stdout or "").strip()[:300]
        raise RpcError(
            -32603,
            f"computer setup returned no JSON envelope: {detail or 'empty output'}",
            {"code": "SAVVY_SETUP_FAILED", "retryable": False},
        )
    if envelope.get("ok") is not True:
        error = envelope.get("error") if isinstance(envelope.get("error"), dict) else {}
        data: dict[str, Any] = {
            "code": str(error.get("code") or "SAVVY_SETUP_FAILED"),
            "retryable": False,
        }
        if isinstance(error.get("hint"), str):
            data["hint"] = error["hint"]
        raise RpcError(
            -32603,
            str(error.get("message") or "computer setup failed"),
            data,
        )
    report = envelope.get("data")
    if not isinstance(report, dict):
        raise RpcError(
            -32603,
            "computer setup returned an unexpected payload",
            {"code": "SAVVY_SETUP_FAILED", "retryable": False},
        )
    return report

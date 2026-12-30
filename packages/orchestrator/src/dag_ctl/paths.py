import re
import unicodedata

GLOB_CHARS = frozenset("*?[]{}")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

class PathError(ValueError):
    pass

def normalize_repo_id(raw):
    if not isinstance(raw, str) or not UUID_RE.match(raw): raise PathError("repo_id must be a canonical lowercase UUID")
    return raw

def normalize_path(raw):
    if not isinstance(raw, str) or raw == "": raise PathError("path must be a non-empty string")
    value = unicodedata.normalize("NFC", raw)
    if value.startswith("/") or "\\" in value or any(ord(ch) < 32 or ch in GLOB_CHARS for ch in value):
        raise PathError("path must be relative and free of control, backslash or glob characters")
    is_dir = value.endswith("/")
    value = value[:-1] if is_dir else value
    parts = value.split("/")
    if value == "" or value.endswith("/") or any(part in ("", ".", "..") for part in parts):
        raise PathError("path must not contain empty, '.' or '..' components")
    if ".git" in parts: raise PathError("path must not cross a submodule boundary")
    return value + ("/" if is_dir else ""), is_dir

def prefix(path):
    return path if path.endswith("/") else path + "/"

def overlap(a_repo, a_path, b_repo, b_path):
    return a_repo == b_repo and (a_path == b_path or b_path.startswith(prefix(a_path)) or a_path.startswith(prefix(b_path)))

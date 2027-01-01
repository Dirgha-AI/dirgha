import json, os, re, shutil, uuid
from pathlib import Path

from .db import fail, now_ms
from .models import canonical_sha256

DISK_FLOOR_BYTES = 10 * 1024 ** 3
POLICY_SCHEMA = "dirgha.sandbox-policy/v1"
IMAGE_RE = re.compile(r"^[0-9a-f]{64}$")
BOX_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
ENV_RE = re.compile(r"^[A-Z_][A-Z0-9_]*$")
SECRET_ENV_RE = re.compile(r"(TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL|AUTH|COOKIE|SESSION|DOCKER_HOST)")
PREFLIGHT_TTL_S, MAX_PREFLIGHT_TTL_S = 120, 3600
SENSITIVE_TARGETS = ("/host", "/root", "/home", "/etc", "/proc", "/sys", "/dev", "/data", "/srv", "/var/run", "/var/lib/docker")
MOUNT_TYPES = {"cow": (True, "/work/"), "scratch": (True, "/scratch/"), "readonly-base": (False, "/base/"), "evidence": (False, "/evidence/")}


def _bad_mount(index, message, **details):
    fail("mount_policy_invalid", message, index=index, **details)


def _fixtures_allowed():
    return os.environ.get("DAG_FIXTURE_PROBES") == "1"


def _inside(target, prefix):
    return target == prefix.rstrip("/") or target.startswith(prefix)


def _validate_rootfs(rootfs):
    if not isinstance(rootfs, dict):
        fail("rootfs_not_read_only", "rootfs policy object is required")
    extra = sorted(set(rootfs) - {"read_only", "source"})
    if extra:
        fail("rootfs_not_read_only", "rootfs has unknown fields", fields=extra)
    if rootfs.get("read_only") is not True:
        fail("rootfs_not_read_only", "rootfs.read_only must be true")
    source = rootfs.get("source", "pinned-image")
    if source not in ("pinned-image", "pinned-snapshot"):
        fail("rootfs_not_read_only", "rootfs.source must be pinned-image or pinned-snapshot", source=source)
    return {"read_only": True, "source": source}


def _validate_mounts(mounts):
    if not isinstance(mounts, list):
        fail("mount_policy_invalid", "mounts must be a list")
    out, seen = [], set()
    for index, raw in enumerate(mounts):
        if not isinstance(raw, dict):
            _bad_mount(index, "mount must be an object")
        extra = sorted(set(raw) - {"type", "target", "writable", "shared"})
        if extra:
            _bad_mount(index, "mount has unknown fields", fields=extra)
        mtype, target, writable = raw.get("type"), raw.get("target"), raw.get("writable")
        if mtype not in MOUNT_TYPES:
            _bad_mount(index, f"mount type must be one of {sorted(MOUNT_TYPES)}", type=mtype)
        if not isinstance(target, str) or not target.startswith("/") or target == "/":
            _bad_mount(index, "mount target must be an absolute path below /", target=target)
        parts = target.rstrip("/").split("/")[1:]
        if not parts or any(part in ("", ".", "..") for part in parts):
            _bad_mount(index, "mount target must not contain empty, '.' or '..' components", target=target)
        if any(target == p or target.startswith(p + "/") for p in SENSITIVE_TARGETS):
            _bad_mount(index, "mount target overlaps a host-sensitive path", target=target)
        expected_writable, prefix = MOUNT_TYPES[mtype]
        if writable is not expected_writable:
            _bad_mount(index, f"{mtype} mount must have writable={expected_writable}", type=mtype, writable=writable)
        if not _inside(target, prefix):
            _bad_mount(index, f"{mtype} mount target must be inside {prefix}", target=target)
        if raw.get("shared") not in (None, False):
            _bad_mount(index, "shared mounts are forbidden")
        if target in seen:
            _bad_mount(index, "duplicate mount target", target=target)
        seen.add(target)
        out.append({"type": mtype, "target": target, "writable": expected_writable})
    return out


def _validate_credentials(creds):
    if not isinstance(creds, dict):
        fail("credential_policy_invalid", "credentials policy object is required")
    extra = sorted(set(creds) - {"host_credentials", "docker_socket", "env", "private_did"})
    if extra:
        fail("credential_policy_invalid", "credentials has unknown fields", fields=extra)
    if creds.get("host_credentials") != "stripped":
        fail("credential_policy_invalid", "host_credentials must be 'stripped'")
    if creds.get("docker_socket") is not False:
        fail("credential_policy_invalid", "docker_socket must be false")
    env = creds.get("env", [])
    if not isinstance(env, list):
        fail("credential_policy_invalid", "credentials.env must be a list of names")
    for name in env:
        if not isinstance(name, str) or not ENV_RE.match(name) or SECRET_ENV_RE.search(name):
            fail("credential_policy_invalid", "credentials.env must contain non-secret environment variable names", name=name)
    if creds.get("private_did", "ephemeral") != "ephemeral":
        fail("credential_policy_invalid", "private_did must be ephemeral inside the attempt")
    return {"host_credentials": "stripped", "docker_socket": False, "env": list(env), "private_did": "ephemeral"}


def _validate_proxy(proxy):
    if not isinstance(proxy, dict):
        fail("network_policy_invalid", "network.proxy must be an object")
    extra = sorted(set(proxy) - {"controlled", "default_deny", "endpoint"})
    if extra:
        fail("network_policy_invalid", "network.proxy has unknown fields", fields=extra)
    if proxy.get("controlled") is not True or proxy.get("default_deny") is not True:
        fail("network_policy_invalid", "network.proxy must be controlled with default_deny true")
    endpoint = proxy.get("endpoint")
    if endpoint is not None and (not isinstance(endpoint, str) or not endpoint):
        fail("network_policy_invalid", "network.proxy.endpoint must be a non-empty string")
    return {"controlled": True, "default_deny": True, **({"endpoint": endpoint} if endpoint is not None else {})}


def _validate_network(net):
    if not isinstance(net, dict):
        fail("network_policy_invalid", "network policy object is required")
    extra = sorted(set(net) - {"egress", "allowlist", "proxy"})
    if extra:
        fail("network_policy_invalid", "network has unknown fields", fields=extra)
    if net.get("egress") != "deny":
        fail("network_policy_invalid", "network.egress must be 'deny'", egress=net.get("egress"))
    allowlist = net.get("allowlist", [])
    if not isinstance(allowlist, list) or any(not isinstance(item, str) or not item.strip() for item in allowlist):
        fail("network_policy_invalid", "network.allowlist must be a list of endpoint aliases")
    if allowlist and net.get("proxy") is None:
        fail("network_policy_invalid", "network.allowlist requires a controlled default-deny proxy")
    proxy = _validate_proxy(net["proxy"]) if net.get("proxy") is not None else None
    return {"egress": "deny", "allowlist": list(allowlist), **({"proxy": proxy} if proxy is not None else {})}


def validate_policy(doc):
    if not isinstance(doc, dict):
        fail("policy_schema", "sandbox policy must be a JSON object")
    doc = {k: v for k, v in doc.items() if k != "policy_sha256"}
    extra = sorted(set(doc) - {"schema", "policy_version", "image_sha256", "rootfs", "mounts", "credentials", "network"})
    if extra:
        fail("policy_schema", "sandbox policy has unknown fields", fields=extra)
    if doc.get("schema") != POLICY_SCHEMA:
        fail("policy_schema", f"sandbox policy schema must be {POLICY_SCHEMA}")
    version = doc.get("policy_version")
    if not isinstance(version, str) or not version.strip():
        fail("policy_schema", "policy_version must be a non-empty string")
    image = doc.get("image_sha256")
    if not isinstance(image, str) or not IMAGE_RE.match(image) or image == "0" * 64:
        fail("invalid_image_digest", "image_sha256 must be a non-placeholder 64-hex digest", image_sha256=image)
    normalized = {
        "schema": POLICY_SCHEMA, "policy_version": version, "image_sha256": image,
        "rootfs": _validate_rootfs(doc.get("rootfs")), "mounts": _validate_mounts(doc.get("mounts")),
        "credentials": _validate_credentials(doc.get("credentials")), "network": _validate_network(doc.get("network")),
    }
    normalized["policy_sha256"] = canonical_sha256(normalized)
    return normalized


def load_policy(path):
    p = Path(path)
    if not p.is_file():
        fail("policy_file_not_found", f"sandbox policy file not found: {path}")
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        fail("invalid_policy_file", f"cannot parse sandbox policy file: {exc}")
    return validate_policy(doc)


def store_policy(conn, policy):
    sha = policy["policy_sha256"]
    if conn.execute("SELECT 1 FROM sandbox_policies WHERE policy_sha256=?", (sha,)).fetchone() is None:
        conn.execute(
            "INSERT INTO sandbox_policies(policy_sha256,policy_json,image_sha256,rootfs_read_only,egress,created_at_ms) VALUES (?,?,?,?,?,?)",
            (sha, json.dumps({k: v for k, v in policy.items() if k != "policy_sha256"}, sort_keys=True, separators=(",", ":")), policy["image_sha256"], 1, policy["network"]["egress"], now_ms(conn)),
        )
    return sha


def _check_free_bytes(value, code, label):
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        fail(code, f"{label} must be a non-negative integer", value=value)
    return value


def record_preflight(conn, *, box_id, filesystem, require_bytes=DISK_FLOOR_BYTES, probe_free_bytes=None, ttl_s=PREFLIGHT_TTL_S, measured_free_bytes=None):
    if not isinstance(box_id, str) or not BOX_RE.match(box_id):
        fail("invalid_box_id", "box id must match ^[a-z0-9][a-z0-9._-]{0,63}$", box_id=box_id)
    if isinstance(require_bytes, bool) or not isinstance(require_bytes, int) or require_bytes < DISK_FLOOR_BYTES:
        fail("invalid_floor", f"required free bytes cannot be below the 10 GiB floor of {DISK_FLOOR_BYTES}", required_free_bytes=require_bytes, floor_bytes=DISK_FLOOR_BYTES)
    if isinstance(ttl_s, bool) or not isinstance(ttl_s, int) or ttl_s <= 0 or ttl_s > MAX_PREFLIGHT_TTL_S:
        fail("invalid_ttl", f"preflight ttl_s must be an integer in 1..{MAX_PREFLIGHT_TTL_S}", ttl_s=ttl_s)
    fs = Path(filesystem)
    if not fs.is_absolute():
        fail("invalid_filesystem", "filesystem path must be absolute", filesystem=filesystem)
    if measured_free_bytes is not None:
        # The path is on the remote box, measured there; this host never stats it.
        device = "remote"
    else:
        if not fs.is_dir():
            fail("filesystem_not_found", f"filesystem path is not a directory: {filesystem}")
        device = str(os.stat(str(fs)).st_dev)
    if probe_free_bytes is not None:
        if not _fixtures_allowed():
            fail("fixture_probe_disabled", "--probe-free-bytes requires DAG_FIXTURE_PROBES=1 and is for deterministic tests only")
        free, source = _check_free_bytes(probe_free_bytes, "invalid_probe", "probe_free_bytes"), "fixture"
    elif measured_free_bytes is not None:
        # Measured on the box itself (df/statvfs) and reported over the transport.
        free, source = _check_free_bytes(measured_free_bytes, "invalid_free_bytes", "measured_free_bytes"), "statvfs"
    else:
        free, source = int(shutil.disk_usage(str(fs)).free), "statvfs"
    now = now_ms(conn)
    record = {
        "preflight_id": "pf-" + uuid.uuid4().hex, "box_id": box_id, "filesystem": str(fs), "device": device,
        "free_bytes": free, "required_free_bytes": require_bytes, "participating": free >= require_bytes,
        "source": source, "measured_at_ms": now, "expires_at_ms": now + ttl_s * 1000,
    }
    conn.execute(
        "INSERT INTO host_preflights(preflight_id,box_id,filesystem,free_bytes,required_free_bytes,participating,source,measured_at_ms,expires_at_ms) VALUES (?,?,?,?,?,?,?,?,?)",
        (record["preflight_id"], box_id, record["filesystem"], free, require_bytes, 1 if record["participating"] else 0, source, now, record["expires_at_ms"]),
    )
    return record


def check_preflight(conn, box_id, preflight_id, now):
    if not isinstance(box_id, str) or not BOX_RE.match(box_id):
        fail("invalid_box_id", "box id must match ^[a-z0-9][a-z0-9._-]{0,63}$", box_id=box_id)
    if preflight_id is not None:
        row = conn.execute("SELECT * FROM host_preflights WHERE preflight_id=?", (preflight_id,)).fetchone()
        if row is None:
            fail("preflight_not_found", f"preflight {preflight_id} does not exist", preflight_id=preflight_id)
        if row["box_id"] != box_id:
            fail("preflight_mismatch", f"preflight {preflight_id} belongs to box {row['box_id']}, not {box_id}", preflight_id=preflight_id, box_id=box_id)
        if row["expires_at_ms"] <= now:
            fail("preflight_expired", f"preflight {preflight_id} expired; re-run `dag host preflight`", preflight_id=preflight_id)
    else:
        row = conn.execute("SELECT * FROM host_preflights WHERE box_id=? AND expires_at_ms > ? ORDER BY measured_at_ms DESC, rowid DESC LIMIT 1", (box_id, now)).fetchone()
        if row is None:
            fail("preflight_required", f"no fresh host preflight for box {box_id}; run `dag host preflight`", box_id=box_id)
    if row["source"] == "fixture" and not _fixtures_allowed():
        fail("fixture_preflight_rejected", "fixture preflights are rejected outside DAG_FIXTURE_PROBES=1 test mode", preflight_id=row["preflight_id"])
    if not row["participating"]:
        fail("insufficient_disk", f"box {box_id} has {row['free_bytes']} free bytes, below the required {row['required_free_bytes']}", box_id=box_id, free_bytes=row["free_bytes"], required_free_bytes=row["required_free_bytes"], preflight_id=row["preflight_id"])
    return dict(row)


def check_policy_matches_node(policy, node):
    execution = node.get("execution")
    if execution is None:
        return
    if policy["image_sha256"] != execution.get("image_sha256"):
        fail("image_policy_mismatch", "sandbox policy image does not match the node execution image", policy_image=policy["image_sha256"], node_image=execution.get("image_sha256"))
    requested = sorted(execution.get("egress_allowlist") or [])
    allowed = sorted(policy["network"]["allowlist"])
    if requested != allowed:
        fail("network_policy_invalid", "sandbox policy allowlist must match the node execution egress_allowlist", policy_allowlist=allowed, node_allowlist=requested)


def new_sandbox_id():
    return "sbx-" + uuid.uuid4().hex


def record_sandbox_event(conn, *, lease_id, node_id, box_id, sandbox_id, event_type, actor, detail, now):
    conn.execute(
        "INSERT INTO sandbox_events(sandbox_id,lease_id,node_id,box_id,event_type,actor,detail_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?)",
        (sandbox_id, lease_id, node_id, box_id, event_type, actor, json.dumps(detail, sort_keys=True), now),
    )


def destroy_lease_sandbox(conn, lease_id, actor, now, reason):
    row = conn.execute("SELECT lease_id,node_id,box_id,sandbox_id FROM leases WHERE lease_id=? AND sandbox_state='active'", (lease_id,)).fetchone()
    if row is None or row["sandbox_id"] is None:
        return None
    conn.execute("UPDATE leases SET sandbox_state='destroyed' WHERE lease_id=? AND sandbox_state='active'", (lease_id,))
    record_sandbox_event(conn, lease_id=lease_id, node_id=row["node_id"], box_id=row["box_id"], sandbox_id=row["sandbox_id"], event_type="destroyed", actor=actor, detail={"reason": reason}, now=now)
    return row["sandbox_id"]


def destroy_stale_sandboxes(conn, node_id, now):
    rows = conn.execute("SELECT lease_id,box_id,sandbox_id FROM leases WHERE node_id=? AND sandbox_state='active'", (node_id,)).fetchall()
    return [destroy_lease_sandbox(conn, row["lease_id"], "system:claim", now, "stale_before_release") for row in rows]

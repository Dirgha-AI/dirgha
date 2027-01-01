import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const packageDirectory = import.meta.dirname;
const python = process.env.GATEWAY_PYTHON ?? "python3";

// This intentionally runs as a separate host process against the documented
// package surface, not by calling a private verifier or trusting token claims.
const host = String.raw`
import base64
import json
import tempfile
from pathlib import Path

from dirgha_gateway import (
    IdentityGateway, OidcAuthenticator, OidcProvider, RoleBinding,
    RolePolicy, Route, SqliteBindingDirectory, StaticTransport,
)
from dirgha_gateway.wsgi import call
from test_gateway import ISSUER, NOW, binding, discovery, issue, jwks, request

provider = OidcProvider(
    issuer=ISSUER,
    audience="dirgha-control-plane",
    required_scopes=frozenset({"dag.read"}),
    transport=StaticTransport({
        ISSUER + "/.well-known/openid-configuration": discovery(),
        ISSUER + "/keys": jwks(),
    }),
)
with tempfile.TemporaryDirectory() as state_dir:
    directory = SqliteBindingDirectory(str(Path(state_dir) / "bindings.db"))
    directory.put(ISSUER, "user", "alice", binding())
    invocations = Path(state_dir) / "host-invocations.json"
    assert not invocations.exists()

    def application(environ, start_response):
        authority = environ["dirgha.authority"]
        # Read the authorized typed context reached after durable binding.
        invocation = {
            "identity": authority.principal.canonical_id,
            "tenant_id": authority.binding.tenant_id,
            "root_dag_id": authority.binding.root_dag_id,
            "role": authority.binding.role,
        }
        invocations.write_text(json.dumps(invocation), encoding="utf-8")
        start_response("200 OK", [("Content-Type", "application/json")])
        return [json.dumps(invocation).encode()]

    gateway = IdentityGateway(
        profile="oidc",
        authenticator=OidcAuthenticator([provider]),
        directory=directory,
        policy=RolePolicy({"read": frozenset({"operator"})}),
        routes=[Route("POST", "/v1/boards:query", "read")],
        now=lambda: NOW,
        application=application,
    )
    status, positive = call(gateway, request(issue()))
    assert status == 200
    forwarded_before = invocations.read_text(encoding="utf-8")
    tampered_parts = issue().split(".")
    tampered_payload = json.loads(base64.urlsafe_b64decode(tampered_parts[1] + "==="))
    tampered_payload["sub"] = "bob"
    # Keep the original signature: decoding and re-encoding impersonation must fail.
    tampered = tampered_parts[0] + "." + base64.urlsafe_b64encode(
        json.dumps(tampered_payload, separators=(",", ":")).encode()
    ).rstrip(b"=").decode() + "." + tampered_parts[2]
    invalid_status, _ = call(gateway, request(tampered))
    cross_tenant_status, _ = call(gateway, request(issue(), org="another.org"))
    expired_status, _ = call(gateway, request(issue(exp=NOW - 61)))
    assert (invalid_status, cross_tenant_status, expired_status) == (401, 403, 401)
    assert invocations.read_text(encoding="utf-8") == forwarded_before
    database = Path(directory.path)
    assert database.is_file()
    reopened = SqliteBindingDirectory(str(database))
    from dirgha_gateway.tenant import RequestContext
    persisted = reopened.resolve(
        provider.verify(issue(), NOW),
        RequestContext("org.example", "tenant-a", "dag.root-001", "dirgha-ai/repo"), NOW,
    )
    assert persisted.role == "operator"
    assert database.stat().st_size > 0
    directory.revoke(ISSUER, "user", "alice", revoked_at=NOW)
    revoked_status, _ = call(gateway, request(issue()))
    assert revoked_status == 403
    assert invocations.read_text(encoding="utf-8") == forwarded_before
    print(json.dumps({"positive": positive, "forwarded_once": json.loads(forwarded_before),
                      "persisted_binding": True, "host_returned": True}))
`;

test("public gateway binds a real signed call and skips refused host calls", () => {
  const result = spawnSync(python, ["-c", host], {
    encoding: "utf8",
    env: {
      ...process.env,
      PYTHONPATH: packageDirectory + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ""),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const response = JSON.parse(result.stdout);
  assert.equal(response.positive.identity, "user:https://id.example.com:alice");
  assert.equal(response.positive.root_dag_id, "dag.root-001");
  assert.deepEqual(response.forwarded_once, response.positive);
});

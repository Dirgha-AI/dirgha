/**
 * Direct unit tests for the OpenSSH config parser (AV4): Host patterns and
 * negations, wildcard defaults, quotes, `Key=Value`, Include handling,
 * ProxyJump validation, dangerous options and malformed lines.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSshConfig, resolveIdentityFileRef } from "../src/avatars/ssh-config.ts";

describe("ssh config parser", () => {
  it("applies Host patterns, negations, wildcard defaults and first-value-wins", () => {
    const parsed = parseSshConfig(
      [
        "Host web-* !web-bad",
        "  User wildcarduser",
        "Host web-good",
        "  HostName=10.0.0.1",
        "Host web-bad",
        "  HostName 10.0.0.2",
        "  User explicit",
        "Host a b",
        "  Port 2200",
        '  IdentityFile "~/.ssh/id ed25519"',
        "Host *",
        "  User fallback",
      ].join("\n"),
    );
    const byAlias = new Map(parsed.candidates.map((candidate) => [candidate.alias, candidate]));
    assert.deepEqual(
      parsed.candidates.map((candidate) => candidate.alias),
      ["web-good", "web-bad", "a", "b"],
    );
    assert.equal(byAlias.get("web-good")?.host, "10.0.0.1");
    assert.equal(byAlias.get("web-good")?.user, "wildcarduser");
    assert.equal(byAlias.get("web-bad")?.host, "10.0.0.2");
    assert.equal(byAlias.get("web-bad")?.user, "explicit");
    assert.equal(byAlias.get("a")?.port, 2200);
    assert.equal(byAlias.get("a")?.identityFile, "~/.ssh/id ed25519");
    assert.equal(byAlias.get("a")?.user, "fallback");
    assert.equal(byAlias.get("b")?.port, 2200);
    assert.equal(byAlias.get("b")?.user, "fallback");
    assert.equal(parsed.rejected.length, 0);
    assert.equal(parsed.warnings.length, 0);
  });

  it("reports Include as unsupported and never follows it", () => {
    const parsed = parseSshConfig(
      ["Include ~/.ssh/other", "Host real", "  HostName real.example.test"].join("\n"),
    );
    assert.deepEqual(parsed.candidates.map((candidate) => candidate.alias), ["real"]);
    assert.ok(parsed.warnings.some((warning) => warning.code === "include_unsupported"));
  });

  it("parses quotes, ProxyJump and rejects dangerous or invalid hosts", () => {
    const parsed = parseSshConfig(
      [
        "Host good",
        '  HostName "good.example.test"',
        "  User 'deploy'",
        "  ProxyJump bastion:2222",
        "  IdentityFile '~/.ssh/id_rsa'",
        "Host bad-proxy",
        "  ProxyCommand ssh -W %h:%p bastion",
        "Host bad-local",
        "  PermitLocalCommand yes",
        "Host bad-strict",
        "  StrictHostKeyChecking no",
        "Host bad-known",
        "  UserKnownHostsFile /dev/null",
        "Host bad-jump",
        "  ProxyJump 'bastion host'",
        "Host bad-port",
        "  Port 70000",
        "Host bad-user",
        "  User bad user",
        'Host "unterminated',
      ].join("\n"),
    );
    assert.deepEqual(parsed.candidates.map((candidate) => candidate.alias), ["good"]);
    const good = parsed.candidates[0];
    assert.equal(good?.host, "good.example.test");
    assert.equal(good?.user, "deploy");
    assert.equal(good?.proxyJump, "bastion:2222");
    assert.equal(good?.identityFile, "~/.ssh/id_rsa");

    const rejected = new Map(parsed.rejected.map((entry) => [entry.alias, entry.reasons]));
    assert.ok(rejected.get("bad-proxy")?.includes("dangerous_option:proxycommand"));
    assert.ok(rejected.get("bad-local")?.includes("dangerous_option:permitlocalcommand"));
    assert.ok(rejected.get("bad-strict")?.includes("dangerous_option:stricthostkeychecking"));
    assert.ok(rejected.get("bad-known")?.includes("dangerous_option:userknownhostsfile"));
    assert.ok(rejected.get("bad-jump")?.includes("invalid_proxy_jump"));
    assert.ok(rejected.get("bad-port")?.includes("invalid_port"));
    assert.ok(rejected.get("bad-user")?.includes("invalid_user"));
    assert.ok(parsed.warnings.some((warning) => warning.code === "invalid_quote"));
  });

  it("rejects Match exec blocks and key material paths, and expands home refs purely as strings", () => {
    const parsed = parseSshConfig(
      [
        'Match exec "id"',
        "  User attacker",
        "Host after",
        "  HostName after.example.test",
        "Host keypath",
        "  IdentityFile ~/.ssh/-----BEGIN PRIVATE KEY-----",
      ].join("\n"),
    );
    assert.deepEqual(parsed.candidates.map((candidate) => candidate.alias), ["after"]);
    const keypath = parsed.rejected.find((entry) => entry.alias === "keypath");
    assert.ok(keypath?.reasons.includes("key_material_rejected"));
    assert.ok(parsed.warnings.some((warning) => warning.code === "match_exec_rejected"));
    assert.equal(resolveIdentityFileRef("~/keys/id", "/home/ada"), "/home/ada/keys/id");
    assert.equal(resolveIdentityFileRef("/abs/key", "/home/ada"), "/abs/key");
  });
});

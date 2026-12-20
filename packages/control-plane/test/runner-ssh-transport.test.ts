/**
 * Remote transport adapter tests (AV4): strict ssh argv construction, command
 * policy, bounded output/timeout/abort, honest unavailable state, a fake ssh
 * binary loopback-pair e2e, and runner dispatch through RemoteCommandExecutor
 * and the runner CLI config builder.
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  SshTransport,
  buildSshInvocation,
  checkRemoteCommand,
  validateRemoteTarget,
} from "../src/runner/transport.ts";
import { RemoteCommandExecutor } from "../src/runner/executors.ts";
import { createExecutorFromConfig } from "../src/runner/cli.ts";
import type { ExecutorInput } from "../src/runner/executors.ts";

function makeInput(prompt: string | null, signal?: AbortSignal): ExecutorInput {
  return {
    run: { id: "arun_remote" },
    automation: prompt === null ? null : { id: "auto_remote", name: "remote", prompt },
    checkpoint: null,
    onCheckpoint: async () => {},
    ...(signal ? { signal } : {}),
  };
}

describe("ssh transport adapter (AV4)", () => {
  let dir: string;
  let fakeSsh: string;
  let logPath: string;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "dirgha-fake-ssh-"));
    fakeSsh = join(dir, "ssh");
    logPath = join(dir, "ssh-args.log");
    const script = `#!/bin/sh
LOG=${JSON.stringify(logPath)}
printf '%s\\n' "$@" > "$LOG"
while [ $# -gt 0 ]; do
  case "$1" in
    -F|-o|-i|-p|-J) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
dest="$1"
shift
exec /bin/sh -c "$*"
`;
    writeFileSync(fakeSsh, script, "utf8");
    chmodSync(fakeSsh, 0o755);
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("builds strict ssh argv and rejects unsafe targets", () => {
    const invocation = buildSshInvocation(
      {
        host: "gpu-01.internal",
        port: 2222,
        user: "trainer",
        identityFile: "~/.ssh/id_ed25519",
        proxyJump: "bastion",
        knownHostsFile: "/home/trainer/.ssh/known_hosts",
        hostKeyChecking: "yes",
      },
      "dirgha --print",
      { sshBinary: "/usr/bin/ssh", platform: "linux" },
    );
    assert.equal(invocation.file, "/usr/bin/ssh");
    const args = invocation.args;
    assert.ok(args.includes("/dev/null"), "must bypass user ssh_config with -F");
    assert.ok(args.includes("BatchMode=yes"));
    assert.ok(args.includes("PasswordAuthentication=no"));
    assert.ok(args.includes("KbdInteractiveAuthentication=no"));
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    assert.ok(args.includes("ForwardAgent=no"));
    assert.ok(args.includes("PermitLocalCommand=no"));
    assert.ok(args.includes("IdentitiesOnly=yes"));
    assert.ok(args.includes("-i"));
    assert.ok(args.includes("-p"));
    assert.ok(args.includes("2222"));
    assert.ok(args.includes("-J"));
    assert.ok(args.includes("bastion"));
    assert.equal(args.at(-2), "trainer@gpu-01.internal");
    assert.equal(args.at(-1), "dirgha --print");
    assert.ok(!args.join(" ").includes("PRIVATE KEY"));

    assert.equal(validateRemoteTarget({ host: "ok.example.test" }), null);
    assert.equal(validateRemoteTarget({ host: "-oProxyCommand=x" }), "invalid_host");
    assert.equal(validateRemoteTarget({ host: "ok", port: 0 }), "invalid_port");
    assert.equal(validateRemoteTarget({ host: "ok", user: "bad user" }), "invalid_user");
    assert.equal(
      validateRemoteTarget({ host: "ok", hostKeyChecking: "no" as unknown as "yes" }),
      "invalid_host_key_checking",
    );
    assert.equal(
      validateRemoteTarget({ host: "ok", identityFile: "-----BEGIN PRIVATE KEY-----" }),
      "key_material_rejected",
    );
    assert.equal(validateRemoteTarget({ host: "ok", proxyJump: "a b" }), "invalid_proxy_jump");
  });

  it("enforces the remote command policy", () => {
    assert.deepEqual(checkRemoteCommand("dirgha --print", { allowedCommands: ["dirgha"] }), {
      allowed: true,
    });
    assert.deepEqual(checkRemoteCommand("rm -rf /", { allowedCommands: ["dirgha"] }), {
      allowed: false,
      reason: "command_not_allowlisted",
    });
    assert.deepEqual(checkRemoteCommand("echo ok", { denyPatterns: [/rm\s+-rf/] }), { allowed: true });
    assert.deepEqual(checkRemoteCommand("rm -rf /tmp/x", { denyPatterns: [/rm\s+-rf/] }), {
      allowed: false,
      reason: "command_denied_by_policy",
    });
    assert.deepEqual(checkRemoteCommand("", {}), { allowed: false, reason: "command_required" });
    assert.deepEqual(checkRemoteCommand("echo\0x", {}), {
      allowed: false,
      reason: "command_contains_nul",
    });
    assert.deepEqual(checkRemoteCommand("x".repeat(20), { maxCommandLength: 10 }), {
      allowed: false,
      reason: "command_too_long",
    });
  });

  it("runs a loopback pair through a fake ssh binary with strict options", async () => {
    const transport = new SshTransport({ sshBinary: fakeSsh, defaultTimeoutMs: 5_000 });
    const target = {
      host: "loop.example.test",
      port: 2222,
      user: "deploy",
      identityFile: "~/.ssh/id_ed25519",
      proxyJump: "bastion",
    };

    const echo = await transport.run({ target, command: "printf hello-remote" });
    assert.equal(echo.status, 0, echo.error);
    assert.equal(echo.stdout, "hello-remote");
    assert.equal(echo.stderr, "");
    assert.equal(echo.timedOut, false);
    assert.equal(echo.truncated, false);

    const argsLogged = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
    assert.ok(argsLogged.includes("StrictHostKeyChecking=yes"));
    assert.ok(argsLogged.includes("BatchMode=yes"));
    assert.ok(argsLogged.includes("/dev/null"));
    assert.ok(argsLogged.includes("IdentitiesOnly=yes"));
    assert.ok(argsLogged.includes("-i"));
    assert.ok(argsLogged.includes("-p"));
    assert.ok(argsLogged.includes("2222"));
    assert.ok(argsLogged.includes("-J"));
    assert.ok(argsLogged.includes("bastion"));
    assert.ok(argsLogged.includes("deploy@loop.example.test"));
    assert.ok(argsLogged.includes("printf hello-remote"));

    const stdinResult = await transport.run({ target, command: "cat", stdin: "prompt via stdin" });
    assert.equal(stdinResult.status, 0);
    assert.equal(stdinResult.stdout, "prompt via stdin");

    const truncated = await transport.run({
      target,
      command: "printf abcdefghij",
      maxOutputChars: 4,
    });
    assert.equal(truncated.status, 0);
    assert.equal(truncated.stdout, "abcd");
    assert.equal(truncated.truncated, true);

    const failed = await transport.run({ target, command: "echo boom >&2; exit 3" });
    assert.equal(failed.status, 3);
    assert.match(failed.stderr, /boom/);

    const timedOut = await transport.run({ target, command: "sleep 5", timeoutMs: 100 });
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.errorClass, "timeout");

    const deniedTransport = new SshTransportWithPolicy(fakeSsh, ["dirgha"]);
    const denied = await deniedTransport.run({ target, command: "rm -rf /tmp/should-not-run" });
    assert.equal(denied.errorClass, "policy_denied");
    assert.equal(denied.status, null);

    const invalid = await transport.run({ target: { host: "-bad" }, command: "echo hi" });
    assert.equal(invalid.errorClass, "invalid_target");

    const unavailable = await new SshTransport({
      sshBinary: join(dir, "does-not-exist-ssh"),
    }).run({ target, command: "echo hi" });
    assert.equal(unavailable.errorClass, "ssh_unavailable");
    assert.match(unavailable.error ?? "", /unavailable/i);
  });

  it("dispatches a remote run through RemoteCommandExecutor and the runner CLI", async () => {
    const executor = new RemoteCommandExecutor({
      host: "loop.example.test",
      port: 2222,
      user: "deploy",
      identityFile: "~/.ssh/id_ed25519",
      command: "cat",
      sshBinary: fakeSsh,
      timeoutMs: 5_000,
    });
    const ok = await executor.execute(makeInput("remote prompt body"));
    assert.equal(ok.status, "succeeded", JSON.stringify(ok));
    assert.equal(ok.output, "remote prompt body");

    const missingAutomation = await executor.execute(makeInput(null));
    assert.equal(missingAutomation.errorClass, "no_automation");

    const fail = await new RemoteCommandExecutor({
      host: "loop.example.test",
      command: "echo bad >&2; exit 2",
      sshBinary: fakeSsh,
    }).execute(makeInput("run"));
    assert.equal(fail.status, "failed");
    assert.equal(fail.errorClass, "command_exit");
    assert.match(fail.error ?? "", /bad/);

    const timeout = await new RemoteCommandExecutor({
      host: "loop.example.test",
      command: "sleep 5",
      sshBinary: fakeSsh,
      timeoutMs: 100,
    }).execute(makeInput("slow"));
    assert.equal(timeout.status, "failed");
    assert.equal(timeout.errorClass, "timeout");
    assert.equal(timeout.retryable, true);

    const policyDenied = await new RemoteCommandExecutor({
      host: "loop.example.test",
      command: "echo hi",
      allowedCommands: ["dirgha"],
      sshBinary: fakeSsh,
    }).execute(makeInput("run"));
    assert.equal(policyDenied.status, "failed");
    assert.equal(policyDenied.errorClass, "policy_denied");

    const unavailable = await new RemoteCommandExecutor({
      host: "loop.example.test",
      command: "cat",
      sshBinary: join(dir, "missing-ssh-binary"),
    }).execute(makeInput("hello"));
    assert.equal(unavailable.status, "failed");
    assert.equal(unavailable.errorClass, "transport_unavailable");
    assert.equal(unavailable.retryable, false);
    assert.match(unavailable.error ?? "", /unavailable/i);

    const fromCli = await createExecutorFromConfig(
      {
        "--executor": "remote",
        "--remote-host": "loop.example.test",
        "--remote-port": "2222",
        "--remote-user": "deploy",
        "--remote-identity-file": "~/.ssh/id_ed25519",
        "--remote-command": "cat",
        "--remote-allow": "cat",
        "--ssh-binary": fakeSsh,
      },
      {},
    );
    assert.equal(typeof fromCli.execute, "function");
    assert.ok(fromCli instanceof RemoteCommandExecutor);
    const cliResult = await fromCli.execute(makeInput("via cli"));
    assert.equal(cliResult.status, "succeeded");
    assert.equal(cliResult.output, "via cli");

    await assert.rejects(
      () => createExecutorFromConfig({ "--executor": "remote" }, {}),
      /Missing remote host/,
    );
    await assert.rejects(
      () =>
        createExecutorFromConfig(
          { "--executor": "remote", "--remote-host": "h", "--remote-port": "0" },
          {},
        ),
      /remote-port/,
    );
    await assert.rejects(
      () => createExecutorFromConfig({ "--executor": "remote", "--remote-host": "h", "--remote-allow": "," }, {}),
      /remote-allow/,
    );
    assert.ok(!existsSync(join(dir, "unused")));
  });
});

class SshTransportWithPolicy extends SshTransport {
  constructor(binary: string, allowedCommands: string[]) {
    super({ sshBinary: binary, policy: { allowedCommands } });
  }
}

/**
 * `dirgha stack` — manifest/lock resolution, diagnostics and service lifecycle.
 *
 * `up` supervises only services explicitly declared by the stack manifest; it
 * never aliases the legacy development server.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { stderr, stdout } from "node:process";
import type { Subcommand, SubcommandCtx } from "./index.js";
import {
  createLockfile,
  doctorStack,
  doctorStackStrict,
  normalizeStackProfile,
  presetStackManifest,
  resolveStack,
  signLockfile,
  verifyLockfile,
  stackServicesStatePath,
  stackServicesStatus,
  startStackServices,
  stopStackServices,
  loadArtifactKeyring,
  loadArtifactKey,
  signStackArtifact,
  verifyStackArtifacts,
  initializeStackRelease,
  readStackReleaseState,
  rollbackStackRelease,
  sameStackLock,
  stackLockPath,
  upgradeStackRelease,
  type ArtifactKeyring,
} from "../../stack/index.js";
import {
  findStackFiles,
  loadLockfile,
  loadModuleManifests,
  loadStackManifest,
  shippedModulesFile,
  shippedProfileFile,
  SHIPPED_PROFILES_DIR,
  SHIPPED_ARTIFACT_KEYRING,
  writeLockfile,
} from "../../stack/io.js";
import type { ResolvedStackModule, StackManifest, StackModuleManifest } from "../../stack/types.js";

const HELP = `Usage: dirgha stack <command> [options]

Commands:
  resolve <manifest.json> <modules.json> [--out <lock.json>]
      Resolve module versions/APIs (exact pins or semver ranges such as
      ^1.3.3) and print the lockfile as JSON. Ranges resolve to the highest
      satisfying version; the lock records that exact version.
  verify <lock.json> <modules.json> --key <public.pem> --key-id <id>
      Verify the lockfile, artifact content digests recomputed from bytes
      and Ed25519 signatures. --keys <keyring.json> may replace
      --key/--key-id for multiple signers. A lock or manifest with
      compatibility.refuseUnsigned=true is refused by name when unsigned.
  doctor <manifest.json> <modules.json> [--strict]
      Report compatibility and declared module health metadata as JSON.
      --strict also recomputes artifact content digests from bytes, enforces
      refuseUnsigned, checks lock drift, stale policy and control-plane
      reachability; failures exit non-zero and name the artifact/module.
  up <manifest.json> <modules.json> [--profile solo] [--dry-run] [--key <public.pem> --key-id <id>]
      Verify active module artifacts, start configured services, health-check
      them and persist their PIDs and current lock. --dry-run does not require keys.
      --profile solo|developer|safe-dev|team|enterprise|robotics selects a
      preset when no manifest file is present and must otherwise match the
      manifest profile (solo maps to developer).
  sign-lock <lock.json> --key <private.pem> [--key-id <id>] [--out <path>]
      Ed25519-sign a lockfile in place (or to --out) for provenance pinning.
  upgrade <manifest.json> <modules.json> --key <public.pem> --key-id <id>
      Verify a candidate release, replace running services and keep the prior
      lock for rollback. A failed upgrade restores the prior release.
  rollback [--key <public.pem> --key-id <id>]
      Verify and restore the previous locked release.
  sign-artifact <file> --key <private.pem> --key-id <id> [--out <metadata.json>]
      Sign exact artifact bytes and print registry metadata as JSON.
  down
      Stop services recorded in the local stack state file.
  status
      Report local stack service status.

Options:
  --manifest <path>   Manifest path (alternative to the first positional).
  --modules <path>    Module registry path (alternative to the second positional).
  --lock <path>       Lockfile path for verify (alternative to the first positional).
  --out <path>        Write the resolved lockfile or signed metadata to this path.
  --key <path>        Ed25519 key PEM (public for verify/up, private for sign-artifact).
  --key-id <id>       Signer reference bound to --key.
  --keys <path>       JSON keyring mapping signer references to public keys.
  --profile <name>    Stack profile preset: solo|developer|safe-dev|team|enterprise|robotics.
  --strict            Doctor only: gate the exit code on content/policy/control-plane checks.
  --json              Accepted for explicit machine-readable output; output is JSON by default.
  --help, -h          Show this help.

Manifests and module registries accept JSON or the supported YAML subset.
When positional paths are omitted, dirgha.stack.json|yaml|yml and
modules.json|yaml|yml are discovered in the working directory (modules may
also sit beside the manifest), and the lock defaults to .dirgha/stack.lock.json.
Services are spawned without a shell. A manifest must explicitly declare them.
Active modules must declare artifact.path and artifact.signature for verify/up.
`;

type StackFlags = Record<string, string | boolean>;

interface ParsedStackArgs {
  readonly positionals: string[];
  readonly flags: StackFlags;
  readonly errors: string[];
}

const VALUE_FLAGS = new Set(["manifest", "modules", "lock", "out", "key", "key-id", "keys", "profile"]);
const BOOLEAN_FLAGS = new Set(["dry-run", "json", "help", "h", "strict"]);

function parseStackArgs(argv: string[]): ParsedStackArgs {
  const positionals: string[] = [];
  const flags: StackFlags = {};
  const errors: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (argument === "-h") {
      flags.help = true;
      continue;
    }
    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }

    const equals = argument.indexOf("=");
    const name = argument.slice(2, equals >= 0 ? equals : undefined);
    const inlineValue = equals >= 0 ? argument.slice(equals + 1) : undefined;
    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined && inlineValue !== "true" && inlineValue !== "false") {
        errors.push(`--${name} expects true or false`);
      } else {
        flags[name] = inlineValue !== "false";
      }
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      errors.push(`unknown option: --${name}`);
      continue;
    }

    const value = inlineValue ?? argv[index + 1];
    if (value === undefined || value.length === 0 || (!inlineValue && value.startsWith("--"))) {
      errors.push(`--${name} requires a path`);
      continue;
    }
    flags[name] = value;
    if (inlineValue === undefined) index++;
  }

  return { positionals, flags, errors };
}

function flagPath(flags: StackFlags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function absolutePath(cwd: string, path: string): string {
  return resolve(cwd, path);
}

function inputPaths(
  parsed: ParsedStackArgs,
): { manifestPath?: string; modulesPath?: string } {
  return {
    manifestPath: parsed.positionals[0] ?? flagPath(parsed.flags, "manifest"),
    modulesPath: parsed.positionals[1] ?? flagPath(parsed.flags, "modules"),
  };
}

/**
 * Positional/flag paths first, then working-directory discovery
 * (`dirgha.stack.*`, `modules.*`, and modules beside the manifest).
 */
async function discoverInputs(
  parsed: ParsedStackArgs,
  ctx: SubcommandCtx,
): Promise<{ manifestPath?: string; modulesPath?: string }> {
  const explicit = inputPaths(parsed);
  if (explicit.manifestPath && explicit.modulesPath) return explicit;
  const found = await findStackFiles(ctx.cwd);
  const manifestPath = explicit.manifestPath ?? found.manifestPath;
  let modulesPath = explicit.modulesPath ?? found.modulesPath;
  if (!modulesPath && manifestPath) {
    const beside = await findStackFiles(dirname(resolve(ctx.cwd, manifestPath)));
    modulesPath = beside.modulesPath;
  }
  if (!modulesPath) {
    // Stranger path: fall back to the shipped package registry so
    // `stack up --profile solo` works from any directory with no fixtures.
    modulesPath = await shippedModulesFile();
  }
  return { manifestPath, modulesPath };
}

/** Error when `--profile` is unknown or disagrees with the manifest profile. */
function profileFlagError(parsed: ParsedStackArgs, manifest: StackManifest): string | null {
  const raw = flagPath(parsed.flags, "profile");
  if (!raw) return null;
  const normalized = normalizeStackProfile(raw);
  if (!normalized) {
    return `unknown stack profile: ${raw} (expected solo|developer|safe-dev|team|enterprise|robotics)`;
  }
  if (normalized !== manifest.profile) {
    return `profile mismatch: manifest profile ${manifest.profile} does not match --profile ${raw} (solo maps to developer)`;
  }
  return null;
}

function refuseUnsignedMessage(context: string): string {
  return `REFUSE_UNSIGNED: stack requires signed artifacts (compatibility.refuseUnsigned=true); artifact verification requires --key with --key-id or --keys ${context}`;
}

async function verificationKeys(
  parsed: ParsedStackArgs,
  activeModules: readonly ResolvedStackModule[],
  ctx: SubcommandCtx,
): Promise<ArtifactKeyring> {
  const keyPath = flagPath(parsed.flags, "key");
  const keyringPath = flagPath(parsed.flags, "keys");
  const keyId = flagPath(parsed.flags, "key-id");
  if (keyPath && keyringPath) throw new Error("use either --key or --keys, not both");
  if (keyringPath && keyId) throw new Error("--key-id cannot be combined with --keys");
  if (!keyPath && keyId) throw new Error("--key-id requires --key");
  if (keyringPath) return loadArtifactKeyring(absolutePath(ctx.cwd, keyringPath));
  if (!keyPath) return {};
  if (!keyId) throw new Error("--key requires --key-id");
  const signerRefs = new Set(activeModules.map((module) => module.artifact?.signatureRef));
  if (signerRefs.size !== 1 || !signerRefs.has(keyId)) {
    throw new Error("--key-id must match the single signer reference used by active modules; use --keys for multiple signers");
  }
  return { [keyId]: await loadArtifactKey(absolutePath(ctx.cwd, keyPath)) };
}

/**
 * Trusted keyring from the shipped artifact keyring, used when the
 * registry in use is the shipped package registry and the caller supplied
 * no --key/--keys. Every active signed module's signer reference must be
 * covered by the shipped keyring; otherwise no keys are returned.
 */
async function shippedKeyring(
  modulesPathAbsolute: string,
  activeModules: readonly ResolvedStackModule[],
): Promise<ArtifactKeyring> {
  if (dirname(modulesPathAbsolute) !== SHIPPED_PROFILES_DIR) return {};
  const refs = new Set(
    activeModules
      .map((module) => (module.artifact?.signature ? module.artifact.signatureRef : undefined))
      .filter((ref): ref is string => typeof ref === "string"),
  );
  if (refs.size === 0) return {};
  try {
    const keyring = await loadArtifactKeyring(SHIPPED_ARTIFACT_KEYRING);
    const keys: Record<string, string> = {};
    for (const ref of refs) {
      const key = keyring[ref];
      if (!key) return {};
      keys[ref] = key;
    }
    return keys;
  } catch {
    return {};
  }
}

function printJson(value: unknown): void {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(error: unknown): number {
  stderr.write(`STACK_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
  return 1;
}

async function runResolve(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 2) return fail("resolve accepts one manifest and one module registry");
  const paths = await discoverInputs(parsed, ctx);
  if (!paths.manifestPath || !paths.modulesPath) {
    return fail("usage: dirgha stack resolve <manifest.json> <modules.json> [--out <lock.json>]");
  }

  const manifest = await loadStackManifest(absolutePath(ctx.cwd, paths.manifestPath));
  const modules = await loadModuleManifests(absolutePath(ctx.cwd, paths.modulesPath));
  const lock = createLockfile(manifest, modules);
  const outPath = flagPath(parsed.flags, "out");
  if (outPath) await writeLockfile(absolutePath(ctx.cwd, outPath), lock);
  printJson(lock);
  return 0;
}

async function runVerify(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 2) return fail("verify accepts one lockfile and one module registry");
  const found = await findStackFiles(ctx.cwd);
  const lockPath = parsed.positionals[0] ?? flagPath(parsed.flags, "lock") ?? found.lockPath;
  const modulesPath = parsed.positionals[1] ?? flagPath(parsed.flags, "modules") ?? found.modulesPath;
  if (!lockPath || !modulesPath) {
    return fail("usage: dirgha stack verify <lock.json> <modules.json>");
  }

  const lock = await loadLockfile(absolutePath(ctx.cwd, lockPath));
  const modulesPathAbsolute = absolutePath(ctx.cwd, modulesPath);
  const modules = await loadModuleManifests(modulesPathAbsolute);
  const result = verifyLockfile(lock, modules);
  if (!result.ok) {
    printJson(result);
    return 1;
  }
  const activeModules = lock.modules.filter((module) => module.version !== "none");
  let keys = await verificationKeys(parsed, activeModules, ctx);
  if (Object.keys(keys).length === 0) keys = await shippedKeyring(modulesPathAbsolute, activeModules);
  const refuseUnsigned = lock.compatibility?.refuseUnsigned === true;
  if (activeModules.length > 0 && Object.keys(keys).length === 0) {
    return fail(
      refuseUnsigned
        ? refuseUnsignedMessage("")
        : "artifact verification requires --key with --key-id or --keys",
    );
  }
  const artifacts = await verifyStackArtifacts(lock, modules, {
    registryDir: dirname(modulesPathAbsolute),
    keys,
    refuseUnsigned,
  });
  printJson({ ...result, ok: artifacts.ok, errors: artifacts.errors, artifacts });
  return artifacts.ok ? 0 : 1;
}

async function runDoctor(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 2) return fail("doctor accepts one manifest and one module registry");
  const paths = await discoverInputs(parsed, ctx);
  if (!paths.manifestPath || !paths.modulesPath) {
    return fail("usage: dirgha stack doctor <manifest.json> <modules.json>");
  }

  const manifest = await loadStackManifest(absolutePath(ctx.cwd, paths.manifestPath));
  const profileError = profileFlagError(parsed, manifest);
  if (profileError) return fail(profileError);
  const modulesPathAbsolute = absolutePath(ctx.cwd, paths.modulesPath);
  const modules = await loadModuleManifests(modulesPathAbsolute);
  if (parsed.flags.strict !== true) {
    const report = doctorStack(manifest, modules);
    printJson(report);
    return report.ok ? 0 : 1;
  }

  const found = await findStackFiles(ctx.cwd);
  const lockPath = flagPath(parsed.flags, "lock") ?? found.lockPath;
  let lock;
  if (lockPath) {
    try {
      lock = await loadLockfile(absolutePath(ctx.cwd, lockPath));
    } catch (error) {
      printJson({
        ok: false,
        strict: true,
        errors: [`stack lock unreadable: ${error instanceof Error ? error.message : String(error)}`],
      });
      return 1;
    }
  }
  let keys: ArtifactKeyring = {};
  if (flagPath(parsed.flags, "key") || flagPath(parsed.flags, "keys")) {
    const resolution = resolveStack(manifest, modules);
    keys = await verificationKeys(
      parsed,
      resolution.resolved.filter((module) => module.version !== "none"),
      ctx,
    );
  } else {
    const resolution = resolveStack(manifest, modules);
    keys = await shippedKeyring(
      modulesPathAbsolute,
      resolution.resolved.filter((module) => module.version !== "none"),
    );
  }
  const report = await doctorStackStrict(manifest, modules, {
    registryDir: dirname(modulesPathAbsolute),
    keys,
    ...(lock ? { lock } : {}),
  });
  printJson(report);
  return report.ok ? 0 : 1;
}

function dryRunPlan(
  manifest: StackManifest,
  modules: readonly StackModuleManifest[],
): Record<string, unknown> {
  const resolution = resolveStack(manifest, modules);
  if (!resolution.ok) {
    return {
      ok: false,
      dryRun: true,
      stack: manifest.stack,
      profile: manifest.profile,
      modules: resolution.resolved,
      errors: resolution.errors,
    };
  }
  return {
    ok: true,
    dryRun: true,
    stack: manifest.stack,
    profile: manifest.profile,
    modules: resolution.resolved,
    policy: manifest.policy,
    evidence: manifest.evidence,
    controlPlane: manifest.controlPlane,
    services: Object.fromEntries(
      Object.entries(manifest.services ?? {}).map(([name, service]) => [
        name,
        {
          command: service.command,
          cwd: service.cwd,
          health: service.health,
          startupTimeoutMs: service.startupTimeoutMs,
          shutdownTimeoutMs: service.shutdownTimeoutMs,
          envKeys: Object.keys(service.env ?? {}),
        },
      ]),
    ),
  };
}

async function runUp(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 2) return fail("up accepts one manifest and one module registry");
  const paths = await discoverInputs(parsed, ctx);
  const rawProfile = flagPath(parsed.flags, "profile");
  let manifest: StackManifest;
  let manifestPath: string;
  if (paths.manifestPath) {
    manifestPath = absolutePath(ctx.cwd, paths.manifestPath);
    manifest = await loadStackManifest(manifestPath);
    const profileError = profileFlagError(parsed, manifest);
    if (profileError) return fail(profileError);
  } else if (rawProfile) {
    const shipped = await shippedProfileFile(rawProfile);
    if (shipped) {
      manifestPath = shipped;
      manifest = await loadStackManifest(shipped);
      const profileError = profileFlagError(parsed, manifest);
      if (profileError) return fail(profileError);
    } else {
      const preset = presetStackManifest(rawProfile);
      if (!preset) {
        return fail(
          `unknown stack profile: ${rawProfile} (expected solo|developer|safe-dev|team|enterprise|robotics)`,
        );
      }
      manifest = preset;
      manifestPath = join(ctx.cwd, "dirgha.stack.json");
    }
  } else if (paths.modulesPath) {
    return fail(
      "usage: dirgha stack up <manifest.json> <modules.json> [--dry-run] (or --profile solo with a discovered modules.json)",
    );
  } else {
    return fail("usage: dirgha stack up <manifest.json> <modules.json> [--dry-run]");
  }
  if (!paths.modulesPath) {
    return fail(
      "module registry not found: pass <modules.json>, --modules, or place modules.json beside the manifest",
    );
  }
  const modulesPathAbsolute = absolutePath(ctx.cwd, paths.modulesPath);
  const modules = await loadModuleManifests(modulesPathAbsolute);
  const resolution = resolveStack(manifest, modules);
  if (!resolution.ok) {
    printJson({ ok: false, dryRun: parsed.flags["dry-run"] === true, errors: resolution.errors });
    return 1;
  }
  if (parsed.flags["dry-run"] === true) {
    printJson(dryRunPlan(manifest, modules));
    return 0;
  }

  const activeModules = resolution.resolved.filter((module) => module.version !== "none");
  let keys = await verificationKeys(parsed, activeModules, ctx);
  if (Object.keys(keys).length === 0) keys = await shippedKeyring(modulesPathAbsolute, activeModules);
  const refuseUnsigned = manifest.compatibility?.refuseUnsigned === true;
  if (activeModules.length > 0 && Object.keys(keys).length === 0) {
    return fail(
      refuseUnsigned
        ? refuseUnsignedMessage("before services start")
        : "artifact verification requires --key with --key-id or --keys before services start",
    );
  }
  const lock = createLockfile(manifest, modules);
  const artifacts = await verifyStackArtifacts(lock, modules, {
    registryDir: dirname(modulesPathAbsolute),
    keys,
    refuseUnsigned,
  });
  if (!artifacts.ok) {
    printJson({ ok: false, dryRun: false, artifacts, errors: artifacts.errors });
    return 1;
  }
  const existingRelease = await readStackReleaseState(ctx.cwd);
  if (existingRelease) {
    const currentLock = await loadLockfile(existingRelease.current.lockPath);
    if (!sameStackLock(currentLock, lock)) {
      return fail("stack release already exists with a different lock; use dirgha stack upgrade");
    }
  }
  const state = await startStackServices(
    manifest.services ?? {},
    dirname(manifestPath),
    stackServicesStatePath(ctx.cwd),
  );
  try {
    if (!existingRelease) {
      await initializeStackRelease(ctx.cwd, lock, {
        lockPath: stackLockPath(ctx.cwd),
        baseDir: dirname(manifestPath),
        modulesPath: modulesPathAbsolute,
      });
    }
  } catch (error) {
    await stopStackServices(stackServicesStatePath(ctx.cwd));
    throw error;
  }
  printJson({ ok: true, dryRun: false, artifacts, state, lockPath: stackLockPath(ctx.cwd) });
  return 0;
}

async function runUpgrade(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 2) return fail("upgrade accepts one manifest and one module registry");
  const paths = await discoverInputs(parsed, ctx);
  if (!paths.manifestPath || !paths.modulesPath) {
    return fail("usage: dirgha stack upgrade <manifest.json> <modules.json> --key <public.pem> --key-id <id>");
  }

  const manifestPath = absolutePath(ctx.cwd, paths.manifestPath);
  const manifest = await loadStackManifest(manifestPath);
  const modulesPathAbsolute = absolutePath(ctx.cwd, paths.modulesPath);
  const modules = await loadModuleManifests(modulesPathAbsolute);
  const resolution = resolveStack(manifest, modules);
  if (!resolution.ok) {
    printJson({ ok: false, errors: resolution.errors });
    return 1;
  }
  if (parsed.flags["dry-run"] === true) {
    printJson(dryRunPlan(manifest, modules));
    return 0;
  }

  const activeModules = resolution.resolved.filter((module) => module.version !== "none");
  const keys = await verificationKeys(parsed, activeModules, ctx);
  const refuseUnsigned = manifest.compatibility?.refuseUnsigned === true;
  if (activeModules.length > 0 && Object.keys(keys).length === 0) {
    return fail(
      refuseUnsigned
        ? refuseUnsignedMessage("before upgrade")
        : "artifact verification requires --key with --key-id or --keys before upgrade",
    );
  }
  const lock = createLockfile(manifest, modules);
  const artifacts = await verifyStackArtifacts(lock, modules, {
    registryDir: dirname(modulesPathAbsolute),
    keys,
    refuseUnsigned,
  });
  if (!artifacts.ok) {
    printJson({ ok: false, artifacts, errors: artifacts.errors });
    return 1;
  }
  const result = await upgradeStackRelease(ctx.cwd, lock, {
    lockPath: stackLockPath(ctx.cwd),
    baseDir: dirname(manifestPath),
    modulesPath: modulesPathAbsolute,
  });
  printJson({ ok: true, artifacts, ...result });
  return 0;
}

async function runDown(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 0) return fail("down accepts no arguments");
  const state = await stopStackServices(stackServicesStatePath(ctx.cwd));
  printJson({ ok: true, state });
  return 0;
}

async function runStatus(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 0) return fail("status accepts no arguments");
  const status = await stackServicesStatus(stackServicesStatePath(ctx.cwd));
  printJson(status);
  return status.running ? 0 : 1;
}

async function runRollback(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length > 0) return fail("rollback accepts no arguments");
  const release = await readStackReleaseState(ctx.cwd);
  if (!release?.previous) return fail("no previous stack release is available");
  const lock = await loadLockfile(release.previous.lockPath);
  const modules = await loadModuleManifests(release.previous.modulesPath);
  const verification = verifyLockfile(lock, modules);
  if (!verification.ok) {
    printJson(verification);
    return 1;
  }
  const activeModules = lock.modules.filter((module) => module.version !== "none");
  const keys = await verificationKeys(parsed, activeModules, ctx);
  const refuseUnsigned = lock.compatibility?.refuseUnsigned === true;
  if (activeModules.length > 0 && Object.keys(keys).length === 0) {
    return fail(
      refuseUnsigned
        ? refuseUnsignedMessage("before rollback")
        : "artifact verification requires --key with --key-id or --keys before rollback",
    );
  }
  const artifacts = await verifyStackArtifacts(lock, modules, {
    registryDir: dirname(release.previous.modulesPath),
    keys,
    refuseUnsigned,
  });
  if (!artifacts.ok) {
    printJson({ ok: false, artifacts, errors: artifacts.errors });
    return 1;
  }
  const result = await rollbackStackRelease(ctx.cwd);
  printJson({ ok: true, artifacts, ...result });
  return 0;
}

async function runSignArtifact(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length !== 1) return fail("sign-artifact accepts one artifact file");
  const keyPath = flagPath(parsed.flags, "key");
  const keyId = flagPath(parsed.flags, "key-id");
  if (!keyPath || !keyId) return fail("usage: dirgha stack sign-artifact <file> --key <private.pem> --key-id <id>");
  const bytes = await readFile(absolutePath(ctx.cwd, parsed.positionals[0]!));
  const metadata = signStackArtifact(
    bytes,
    await loadArtifactKey(absolutePath(ctx.cwd, keyPath)),
    keyId,
  );
  const outPath = flagPath(parsed.flags, "out");
  if (outPath) {
    await writeFile(absolutePath(ctx.cwd, outPath), `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  }
  printJson(metadata);
  return 0;
}

async function runSignLock(parsed: ParsedStackArgs, ctx: SubcommandCtx): Promise<number> {
  if (parsed.positionals.length !== 1) return fail("sign-lock accepts one lockfile");
  const keyPath = flagPath(parsed.flags, "key");
  if (!keyPath) return fail("usage: dirgha stack sign-lock <lock.json> --key <private.pem> [--key-id <id>] [--out <path>]");
  const lockPath = absolutePath(ctx.cwd, parsed.positionals[0]!);
  const lock = await loadLockfile(lockPath);
  const signed = signLockfile(lock, await loadArtifactKey(absolutePath(ctx.cwd, keyPath)), flagPath(parsed.flags, "key-id"));
  const outPath = flagPath(parsed.flags, "out");
  await writeLockfile(outPath ? absolutePath(ctx.cwd, outPath) : lockPath, signed);
  printJson(signed);
  return 0;
}

export const stackSubcommand: Subcommand = {
  name: "stack",
  description: "Resolve, verify, sign, run, upgrade and roll back stack releases",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> {
    const parsed = parseStackArgs(argv);
    if (parsed.errors.length > 0) return fail(parsed.errors.join("; "));

    const command = parsed.positionals.shift();
    if (!command || command === "help" || parsed.flags.help === true || parsed.flags.h === true) {
      stdout.write(HELP);
      return 0;
    }

    try {
      if (command === "resolve") return await runResolve(parsed, ctx);
      if (command === "verify") return await runVerify(parsed, ctx);
      if (command === "doctor") return await runDoctor(parsed, ctx);
      if (command === "up") return await runUp(parsed, ctx);
      if (command === "upgrade") return await runUpgrade(parsed, ctx);
      if (command === "rollback") return await runRollback(parsed, ctx);
      if (command === "down") return await runDown(parsed, ctx);
      if (command === "status") return await runStatus(parsed, ctx);
      if (command === "sign-artifact") return await runSignArtifact(parsed, ctx);
      if (command === "sign-lock") return await runSignLock(parsed, ctx);
      stderr.write(`Unknown stack subcommand: "${command}"\n${HELP}`);
      return 2;
    } catch (error) {
      return fail(error);
    }
  },
};

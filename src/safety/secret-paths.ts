/**
 * Secret-material classification for the runtime permission rules.
 *
 * Mirrors the credential locations protected by the headless/demo policy
 * (`.env`, private keys, `data/keys`) and the OpenHarness sensitive-path
 * list (`.ssh`, `.aws`, `.npmrc`, ...), with the same public-file allowlist
 * (env templates, CA bundles, public keys).
 *
 * Licensed under the Apache License, Version 2.0.
 */

const SECRET_DIRECTORIES = new Set([".ssh", ".aws", ".gnupg", ".azure"]);

const SECRET_FILES = new Set([
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  "secrets.json",
]);

const ENV_TEMPLATE_SUFFIXES = new Set([
  "example",
  "sample",
  "template",
  "dist",
  "defaults",
]);

const PUBLIC_PEM_NAMES = new Set([
  "cacert.pem",
  "ca-bundle.pem",
  "ca-certificates.pem",
]);

function normalizeComponent(component: string): string {
  return component.replace(/[.\s]+$/g, "").toLowerCase();
}

function isEnvTemplate(name: string): boolean {
  if (!name.startsWith(".env.")) return false;
  const parts = name.slice(".env.".length).split(".");
  return ENV_TEMPLATE_SUFFIXES.has(parts[parts.length - 1]!);
}

function isPublicSshFile(name: string): boolean {
  return name.endsWith(".pub") || name === "config" || name.startsWith("known_hosts");
}

/** Whether a single path or path-like token names credential material. */
export function isSecretPath(raw: string): boolean {
  if (!raw) return false;
  const normalized = raw.replace(/\\/g, "/").replace(/^["']|["']$/g, "");
  const components = normalized
    .split("/")
    .filter((component) => component.length > 0)
    .map(normalizeComponent);
  if (components.length === 0) return false;
  const name = components[components.length - 1]!;
  const parent = components.length >= 2 ? components[components.length - 2]! : "";

  for (let i = 0; i < components.length; i++) {
    const dir = components[i]!;
    if (dir === ".ssh") {
      if (i === components.length - 1) return true;
      return !isPublicSshFile(name);
    }
    if (SECRET_DIRECTORIES.has(dir)) return true;
    if (dir === "gcloud" && i > 0 && components[i - 1] === ".config") return true;
    if (dir === "data" && components[i + 1] === "keys") return true;
  }
  if (parent === ".docker" && name === "config.json") return true;
  if (parent === ".kube" && name === "config") return true;
  if (SECRET_FILES.has(name)) return true;
  if (name === ".env" || name.startsWith(".env.")) return !isEnvTemplate(name);
  if (
    name === "id_rsa" ||
    name === "id_ed25519" ||
    name.startsWith("id_rsa.") ||
    name.startsWith("id_ed25519.")
  ) {
    return !name.endsWith(".pub");
  }
  if (name.endsWith(".pem") || name.endsWith(".key")) {
    return !PUBLIC_PEM_NAMES.has(name);
  }
  return false;
}

/** Whether a shell command references credential material in any token. */
export function commandReferencesSecret(command: string): boolean {
  if (!command) return false;
  const tokens = command
    .split(/[\s|;&<>()"'`=,]+/)
    .filter((token) => token.length > 0);
  return tokens.some((token) => isSecretPath(token));
}

/** Whether a permission check targets credential material. */
export function isSecretTarget(
  req: { action: string; target: string },
): boolean {
  if (!req.target) return false;
  if (req.action === "exec") return commandReferencesSecret(req.target);
  if (
    req.action === "read" ||
    req.action === "write" ||
    req.action === "edit" ||
    req.action === "delete" ||
    req.action === "unknown"
  ) {
    return isSecretPath(req.target);
  }
  return false;
}

const SAFE_CHILD_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "APPDATA",
  "LOCALAPPDATA",
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "NODE_ENV",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "SYSTEMDRIVE",
  "NUMBER_OF_PROCESSORS",
  "OS",
]);

export function buildChildEnv(extra?: Record<string, string>): Record<string, string> {
  const overridden = new Set(Object.keys(extra ?? {}).map((key) => key.toUpperCase()));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (!SAFE_CHILD_ENV_KEYS.has(upper) || overridden.has(upper)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

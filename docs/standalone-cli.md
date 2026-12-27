# Standalone `dirgha` executable

`dirgha-<version>-<platform>-<arch>` is the single-file Dirgha CLI: one executable that carries its own Node.js runtime, the built `@dirgha/code` package and the production dependency tree. It needs no Node.js install, no `npm install -g`, and no `.cmd` shim.

Release assets:

| Platform | Asset |
|---|---|
| Windows x64 | `dirgha-<version>-win32-x64.exe` |
| macOS arm64 | `dirgha-<version>-darwin-arm64` |
| Linux x64 | `dirgha-<version>-linux-x64` |

Each asset has a matching `.sha256` file in `sha256sum` format.

## Install

**Windows.** Download `dirgha-<version>-win32-x64.exe` from the [latest release](https://github.com/Dirgha-AI/dirgha/releases/latest), save it as `dirgha.exe` in a folder on your `PATH`, and run `dirgha doctor`.

```powershell
$version = "2.2.8"   # the release you are installing
$dir = "$env:LOCALAPPDATA\Programs\dirgha"
New-Item -ItemType Directory -Force $dir | Out-Null
Invoke-WebRequest "https://github.com/Dirgha-AI/dirgha/releases/download/v$version/dirgha-$version-win32-x64.exe" -OutFile "$dir\dirgha.exe"
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*$dir*") { [Environment]::SetEnvironmentVariable("Path", "$userPath;$dir", "User") }
```

**macOS and Linux.** Download the asset for your platform, make it executable, and put it on your `PATH`:

```bash
mkdir -p "$HOME/.local/bin"
chmod +x dirgha-2.2.8-linux-x64
mv dirgha-2.2.8-linux-x64 "$HOME/.local/bin/dirgha"
export PATH="$HOME/.local/bin:$PATH"   # add to ~/.bashrc or ~/.zshrc to keep it
dirgha doctor
```

The npm package still works: `npm install -g @dirgha/code` (Node.js 22 or newer). The two installs can coexist; the executable does not read or write the npm package directory.

## Verify

```bash
dirgha --version          # @dirgha/code <version>
dirgha doctor --json      # ok: true, status READY, lokahi_wasm_gate 50/50 PASS
dirgha --self-test        # status PASS, lokahi_50_red_team 50/50 PASS
dirgha demo               # offline proof, no account or key
dirgha models list        # model catalogue
dirgha mcp --help         # MCP stdio server
dirgha ask "Reply with the single word: pong" -m nvidia/nemotron-3.5-lightning:free --max-turns 1 --json
```

`dirgha doctor` reports the optional Rust kernel as `OPTIONAL` and exits 0: the standalone executable ships the TypeScript CLI, the `lokahi_gate.wasm` policy gate and the built-in tools, not the separate `dirgha-native-host` binary.

## How it works

The executable is Node's own binary with a Single Executable Application (SEA) blob injected. The blob contains `scripts/sea-launcher.cjs` and a gzipped tar of the package: the `npm pack` contents (`bin/`, `dist/`, `skills/`, `scaffold-templates/`, `profiles/`, `extensions/firefox-mv3/lokahi_gate.wasm`, …) plus the production `node_modules` (`ink`, `ink-text-input`, `react` and their dependencies).

On first run the launcher extracts that payload into `~/.dirgha/cli/<version>` (`%USERPROFILE%\.dirgha\cli\<version>` on Windows) and imports `bin/dirgha.mjs` from there. Every path the CLI resolves relative to its package root therefore behaves exactly as it does under an npm install, and the CLI runs on the real Node runtime: `node:sqlite`, WebAssembly, worker threads and MCP are the same code paths as the npm package. Later runs reuse the extracted directory. Set `DIRGHA_CLI_CACHE_DIR` to place the cache somewhere else.

Not embedded: the optional Rust kernel (`dirgha-native-host`) and the optional native addons (`better-sqlite3`, `sqlite-vec`, `@xenova/transformers`, `kokoro-js`). The spend ledger and session import use the built-in `node:sqlite`; native-only kernel verbs refuse with a message naming the missing binary.

## Updating

`dirgha update --check` compares the installed version with the npm registry. In the standalone executable, `dirgha update --self` prints the release asset URL to download and replace instead of running `npm install -g`.

## Desktop app resolution

The desktop app resolves the CLI in this order:

1. `DIRGHA_CLI_PATH` (explicit override)
2. the copy bundled beside the app-server (`dirgha.exe` on Windows)
3. `dirgha.exe` on `PATH`
4. the npm `dirgha.cmd` shim on `PATH`

With `dirgha.exe` on `PATH`, the desktop agent panel and the science inspector find the CLI without `DIRGHA_CLI_PATH` and without npm.

## Build from source

```bash
npm ci
npm run build
node scripts/build-standalone.mjs --output-dir release-artifacts
node scripts/smoke-standalone.mjs release-artifacts/dirgha-2.2.8-linux-x64
```

`scripts/build-standalone.mjs` runs `npm pack`, installs the production dependency tree with `npm ci --omit=dev --omit=optional`, packs the payload, generates the SEA blob with `node --experimental-sea-config`, copies the running Node binary and injects the blob with `postject`. It writes `dirgha-<version>-<platform>-<arch>[.exe]` and a `.sha256` sidecar, and prints a JSON summary. On Windows it removes the Authenticode signature with `signtool` before injecting; on macOS it re-signs the result ad-hoc with `codesign --sign -`.

`scripts/smoke-standalone.mjs <exe>` runs the executable as a user would (`--version`, `doctor --json`, `--self-test`, `models list`, `demo`, `mcp --help`, a run with an empty `PATH`, and — when `OPENROUTER_API_KEY` is set — a one-shot `ask` on a free model) and exits non-zero on any failure.

## CI and releases

`.github/workflows/cli-standalone.yml` builds the executable on `windows-latest`, `macos-latest` and `ubuntu-latest` with Node 24, runs the unit tests in `scripts/__tests__/standalone-cli.test.mjs`, smoke-tests each executable, and uploads it as an artifact. It runs on `workflow_dispatch`, on pull requests that touch the build path, and as a reusable workflow called by `.github/workflows/publish.yml`, which attaches the three executables and their checksums to the GitHub Release on every `v*` tag.

The binaries are unsigned, like the desktop preview installers.

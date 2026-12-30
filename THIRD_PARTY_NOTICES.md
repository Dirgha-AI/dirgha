# Third-Party Notices & Upstream Open-Source Attributions

Dirgha v2 builds upon and interoperates with the following open-source software and research specifications. We gratefully acknowledge their authors:

1. **`deepseek-ai/deepseek-recipe` (`0.2.0`) & `deepseek-ai/deepseek-harness` (`dsh`)**
   - **Author:** DeepSeek-AI
   - **License:** MIT License (`https://github.com/deepseek-ai/deepseek-recipe`, `https://github.com/deepseek-ai/deepseek-harness`)
   - **Usage in Dirgha v2:** `crates/llm-router` directly links `deepseek-recipe-core@0.2.0` for conversation, prompt, and tool-call structures; `crates/agent-loop` and `plugins/dsh-plugin-dirgha` adopt `dsh`'s Cordis waterfall hook semantics (`agent/pre-step`, `tools/pre-execute`, `tools/post-execute`) and `session.vN.jsonl` log invariants.

2. **`SouravBeraAkaSpeed/xiryn`**
   - **Author:** Sourav Bera
   - **License:** MIT License (`https://github.com/SouravBeraAkaSpeed/xiryn`)
   - **Usage in Dirgha v2:** Architectural patterns for `<untrusted source="...">` prompt-injection defusal (`crates/dirgha-core`), `prepareStep` sliding-window context compaction (retaining the 2 most recent screenshots and 6 most recent tool outputs), OS-keychain `AES-256-GCM` (Windows DPAPI, macOS Keychain, Linux `secret-tool`) origin-verified `vault_fill`, and disposable Docker `workstation/` + Telegram takeover tunnel (`dirgha computer`).

3. **`traycerai/traycer`**
   - **Author:** Traycer AI, Inc.
   - **License:** MIT License (Clients, CLI & Protocol: `https://github.com/traycerai/traycer`)
   - **Usage in Dirgha v2:** Architectural inspiration for monotonic `generation`-stamped accessibility tree snapshots (`STALE_DOM_GENERATION` fail-closed ref verification in `crates/dirgha-core` and `extensions/firefox-mv3/`) and MCP/BYOA integration.

4. **`HKUDS` (Data Intelligence Lab @ The University of Hong Kong)**
   - **Repositories:** `HKUDS/AgentPilot`, `HKUDS/AutoSwarm`, `HKUDS/CLI-Anything`, `HKUDS/PhoneCLI`, `HKUDS/LightRAG`, `HKUDS/HELIX` (arXiv:2608.13951), `HKUDS/MGP`, `HKUDS/PrivacyFlow`
   - **License:** MIT License / Apache-2.0 (`https://github.com/HKUDS`)
   - **Usage in Dirgha v2:** `PrivacyFlow` local `<SECRET_HANDLE_01>` masking in `crates/llm-router`; `AgentPilot` KL-UCB (`D1/D2/D3`) search state + `HELIX` 96-port harness atom recomposition in `crates/flywheel-engine`; `RSI Arena` benchmark protocol; and `AutoSwarm` / `CLI-Anything` L3/L4 bridges.

5. **`thinksabin/DTrackAuditor`**
   - **Author:** Sabin Ranjit (external contributor)
   - **License:** Apache-2.0 / MIT (`https://github.com/thinksabin/DTrackAuditor`)
   - **Usage in Dirgha v2:** Core OWASP Dependency-Track SBOM policy and vulnerability auditing logic integrated into `crates/arniko-audit`.

6. **`marked` (`marked`) version `18.4.0`**
   - **Author:** Christopher Jeffrey and the marked contributors
   - **License:** MIT License (`https://github.com/markedjs/marked`)
   - **Usage in Dirgha v2:** The one runtime dependency of `@dirgha/control-plane`. It renders the canonical Markdown snapshot of a pilot SOW into HTML in `packages/control-plane/src/pilot/sow.ts`. The adapter escapes raw HTML tokens and drops link/image destinations, so intake text cannot become active markup. Pinned exactly in `packages/control-plane/package.json` and `packages/control-plane/package-lock.json`; no install script.

7. **GoogleContainerTools `distroless` (`nodejs22-debian12:nonroot`)** — the cloud image runtime base
   - **Author:** Google LLC and the distroless contributors
   - **License:** Apache-2.0 (`https://github.com/GoogleContainerTools/distroless`)
   - **Usage in Dirgha v2:** `deploy/Dockerfile` uses `gcr.io/distroless/nodejs22-debian12:nonroot` as the final layer for the Dirgha Control Plane image. It supplies a maintained Node 22 runtime with no package manager, no shell and a non-root `uid 65532`; Dirgha adds only the pinned `marked` dependency and `src/`. The base is pinned by manifest digest in the Dockerfile. We do not fork or patch it.

8. **`HKUDS/DeepCode` (`2.5.0`, commit `54f8a5d97aac1a9bd59ec8e3560adca80788cb9e`)**
   - **Author:** HKUDS Data Intelligence Lab, The University of Hong Kong
   - **License:** MIT License (`https://github.com/HKUDS/DeepCode`)
   - **Usage in Dirgha v2:** The pinned app-server runtime is vendored under `app_server/_upstream/` and its core services remain the state/execution engine for the desktop app-server. `app_server/upstream.py` supplies per-instance state and integrates upstream `ServiceHost`/`RpcPeer` with Dirgha's local artifact, browser-proof, plugin, checkpoint, and workflow methods. The 70 desktop RPC handlers in `app_server/rpc/` are derived from the pinned upstream dispatcher's request validation and handler logic (MIT) and call the vendored core services; the upstream app-server dispatcher no longer serves any called desktop method. Provenance is recorded in `app_server/_upstream/PROVENANCE.json`, including the two minimal dynamic resource-namespace patches required by the vendored import rewrite. The upstream licence is retained at `app_server/_upstream/LICENSE`.

9. **Google Sans Flex & Google Sans Code (latin subsets, `woff2`)**
   - **Author:** The Google Sans Flex Project Authors; The Google Sans Code Project Authors (Google LLC)
   - **License:** SIL Open Font License, Version 1.1 (`https://openfontlicense.org`; upstream `github.com/googlefonts/googlesans-flex`, `github.com/googlefonts/googlesans-code`)
   - **Usage in Dirgha v2:** Self-hosted UI and code typefaces in the desktop app (`desktop/src/assets/fonts/`) and the web console (`public/fonts/`). The fonts are redistributed unmodified as bundled assets under their original names; the full OFL 1.1 licence texts ship alongside them (`OFL-Google-Sans-Flex.txt`, `OFL-Google-Sans-Code.txt`) and are installed with the desktop app under `licenses/`.

10. **`react-diff-view` (`3.3.3`)**
    - **Author:** Gray Zhang and contributors
    - **License:** MIT License (`https://github.com/otakustay/react-diff-view`)
    - **Usage in Dirgha v2:** Unmodified desktop runtime dependency (`desktop/package.json`) rendering unified and split diff hunks in the Changes review surface. Provenance is recorded in `desktop/PROVENANCE.json`; the upstream licence ships in `desktop/node_modules/react-diff-view/LICENSE`.

11. **`diff` (jsdiff, `8.0.4`)**
    - **Author:** Kevin Decker and contributors
    - **License:** BSD-3-Clause (`https://github.com/kpdecker/jsdiff`)
    - **Usage in Dirgha v2:** Unmodified desktop runtime dependency (`desktop/package.json`) computing expanded diff context for the Changes review surface via `structuredPatch`. Provenance is recorded in `desktop/PROVENANCE.json`; the upstream licence ships in `desktop/node_modules/diff/LICENSE`.

12. **`snow` (`0.10.3`, minimal vendored fork at `vendor/snow`) and RustCrypto `ml-kem` (`0.2.3`)**
    - **Authors:** Jake McGinty and the snow contributors (`https://github.com/mcginty/snow`, upstream commit `5916408bb44b1039dcaeb40cea08fd56fc0265b7`); RustCrypto Developers (`https://github.com/RustCrypto/KEMs`)
    - **Licenses:** Apache-2.0 OR MIT (both, with `vendor/snow/LICENSE-APACHE` and `vendor/snow/LICENSE-MIT` shipped in the tree)
    - **Usage in Dirgha v2:** Modified third-party code. `vendor/snow` adds `KemChoice::MlKem768` (backed by `ml-kem = "=0.2.3"`, FIPS 203) and passes the handshake RNG into `Kem::encapsulate`; exact diff and rebase policy in `vendor/snow/FORK.md`. Used only by `crates/dirgha-channel` for the `Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s` suite.

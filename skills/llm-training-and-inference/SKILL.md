---
name: llm-training-and-inference
description: Answer LLM pre-training, fine-tuning and inference questions from the pretrain-index v0.5.0 corpus (354 technique specs, 39 recipes, 24 lab dossiers, 1,104 verified sources) using its static API artifacts, local CLI or MCP server
version: 1.0.0
platforms: [cli, daemon, gateway, acp]
triggers:
  keywords: [llm training, pretraining, pre-training, inference, fine-tuning, training recipe, loss spike, model architecture, frontier lab, pretrain-index]
---

# LLM training and inference

Use this skill when a task touches how a model is trained, fine-tuned, served or
evaluated — choosing an architecture, diagnosing a loss spike, comparing lab
stacks, checking whether two techniques conflict, or picking a recipe to copy.

The knowledge source is **pretrain-index v0.5.0** (released 20 Dec 2026): a
Markdown-first, agent-optimised index and lite-graph of foundation-model
pre-training techniques, covering all 8 pillars (27 categories), 9 modalities
and every scale regime from tiny speedruns to frontier runs.

## Corpus snapshot (v0.5.0)

- **354** technique specs with clean-room prose, code-vs-paper gotchas, knobs,
  smoke tests and **749** cited observations.
- **1,450** typed lite-graph edges: 949 `synergizes_with`, 276 `evolved_from`,
  137 `requires`, 88 `conflicts_with`.
- **24** frontier lab dossiers (`labs/<lab-id>/README.md`) plus **13** modular
  model sub-dossiers (`labs/<lab>/models/<model>.md`) — 569 unique primary lab
  sources.
- **39** end-to-end milestone recipes (Transformer → GPT-3 → Chinchilla → Llama
  3/4 → DeepSeek-V3/V4 → Qwen 3 → Kimi K2/K3 → Gemma 4 → Nemotron 3 → OLMo 3 →
  modded-nanogpt 2026 → SD3/Flux → Wan 2.1 → LTX-2 → V-JEPA 2 → π0 VLA → ESM3 →
  AlphaFold 3 → Evo 2).
- **14** symptom-driven triage playbooks; **17** open problems.
- **1,104 / 1,104** canonical primary sources verified at release (629 arXiv
  papers + 475 non-arXiv URLs/DOIs).
- Five optimisation axes — sample efficiency, compute (IsoFLOP) efficiency,
  systems throughput/MFU, training stability, and downstream/inference coupling
  — so the corpus tracks how a training choice changes inference cost and
  quality.

These are release figures. The corpus keeps growing: the live manifest served
on 22 Dec 2026 was already v0.5.1 with 1,105 sources and 752 observations. Read
counts from `get_manifest` (or `api/v1/manifest.json`) when an answer depends on
an exact number.

## How to query it

Start with the static artifacts — they are the surface that stays up, and each
is a single fetch:

| Surface | URL |
|---|---|
| Manifest (counts, taxonomy) | `https://pretrainindex.org/api/v1/manifest.json` |
| Compact index (JSONL, one row per technique) | `https://pretrainindex.org/api/v1/index.jsonl` |
| Lite-graph (nodes + typed edges) | `https://pretrainindex.org/api/v1/graph.json` |
| Recipe list | `https://pretrainindex.org/api/v1/recipes` |
| One technique | `https://pretrainindex.org/api/v1/techniques/<technique-id>` |
| Agent playbook | `https://pretrainindex.org/AGENTS.md` |
| API reference (Scalar) | `https://pretrainindex.org/docs/` |

The search, `check-stack`, `diagnose`, lab-dossier and source-browser routes
(`/api/v1/techniques?...`, `/api/v1/graph/check`, `/api/v1/diagnose/*`,
`/api/v1/labs`, `/api/v1/sources`) and the remote MCP endpoint `/mcp` run on a
worker that was not serving on 22 Dec 2026: they returned 404/405 while the
static artifacts returned 200. Probe before promising a caller that a dynamic
route or remote MCP works, and run the corpus locally when you need it.

```bash
# Counts first, then the edge mix by relation
curl -sS https://pretrainindex.org/api/v1/manifest.json | jq '.counts'
curl -sS https://pretrainindex.org/api/v1/graph.json \
  | jq -r '.edges | group_by(.rel) | map({(.[0].rel): length}) | add'
```

Local clone (Node.js 22.12+, no native builds) gives the CLI, the MCP server
and the dynamic routes:

```bash
git clone --depth 1 https://github.com/Sudhendra/pretrain-index
cd pretrain-index && npm install && npm run check
npm run cli -- search "logit explosion" --scale frontier
npm run cli -- check-stack muon-optimizer qk-norm fp8-blockwise-training
npm run cli -- diagnose loss-spike
npm run cli -- lineage qk-norm
npm run cli -- diff-recipes llama-3-stack deepseek-v3-stack
npm run start            # workbench UI, REST API, /docs/, /mcp on :4174
npm run mcp              # MCP over stdio
```

The MCP server exposes 13 read-only tools — `get_manifest`,
`search_techniques`, `get_technique`, `check_stack`, `trace_lineage`,
`diagnose_symptom`, `list_recipes`, `get_recipe`, `diff_recipes`,
`list_playbooks`, `list_open_problems`, `list_labs`, `get_lab` — plus three
resources (`manifest`, `agents-playbook`, `lite-graph`).

Typical calls:

- `search_techniques` — find a technique by symptom, scale regime or modality.
- `check_stack` — check a proposed stack for `conflicts_with` / `requires`
  edges before committing to it.
- `trace_lineage` — see what a technique evolved from.
- `diagnose_symptom` — map a symptom (e.g. loss spike) to playbooks.
- `diff_recipes` — compare two milestone recipes.
- `list_labs` / `get_lab` — accelerator fleets, interconnect and lab-specific
  pre-training practice through Dec 2026.

## What changed in v0.5.0 (20 Dec 2026)

- Full 2026 coverage across all 24 frontier labs, updated through 20 Dec 2026.
- 7 new modular model sub-dossiers: `gemma-4`, `muse-glimmer`, `nemotron-3-5`,
  `cosmos-3`, `qwen4`, `glm-5-3-flash`, `minimax-m3` (13 total).
- 22 new landmark techniques, including: `soft-mtp-kl-gradient-recovery`,
  `ufp4-uniform-fp4-shrinkage-bias`, `full-stack-fp4-lora-svd`,
  `format-aware-fusion-fp4`, `hyperp-hypersphere-parameterization`,
  `multi-head-attention-residuals-mhar`, `kda-plus-symmetric-delta-gates`,
  `relaymoe-ring-expert-routing`, `expert-coupling-correlated-placement`,
  `memory-grafting-offline-conditional-memory`, `meqmuon-matrix-equilibrating-muon`,
  `soren-sigmoid-spectral-reshaping`, `indexcache-cross-layer-sparse-index-reuse`,
  plus multimodal, data, world-model and bio entries.
- 9 new milestone recipes: `deepseek-v4-stack`, `kimi-k3-stack`,
  `nemotron-3-stack`, `olmo-3-stack`, `glm-5-stack`, `minimax-m2-stack`,
  `gemma-4-stack`, `ltx-2-audiovisual-stack`, `solarwm-world-model-stack`.
- Triple-verification gates: 0 errors, 0 warnings, 0 broken sources.

## Rules for using it

1. **Cite the source, not the index.** Every technique carries a primary source;
   quote the paper or report and its locator, not just the index entry.
2. **Respect the epistemic tier (T1–T5).** T1 = replicated controlled ablation;
   T2 = single controlled ablation; T3 = unablated frontier production adoption;
   T4 = practitioner lore; T5 = untested hypothesis. Never present T3–T5 as
   controlled proof.
3. **State the scale regime.** A gain in a tiny speedrun can invert at frontier
   scale; every observation tracks parameter count and token horizon.
4. **Check the stack before recommending it.** Run `check_stack` for
   `conflicts_with` / `requires` edges.
5. **Read-only.** The corpus is a reference, not an oracle; verify a claim
   against the primary source before it goes into a deck, a report or a policy.
6. **Do not paste corpus text into external material** without checking the
   licence and attribution (CC0 1.0 for the clean-room synthesis; primary
   sources keep their own licences).

## Local assets (release v0.5.0)

- `pretrain-index-v0.5.0-catalog.sqlite` (9.4 MB)
- `pretrain-index-v0.5.0-corpus.tar.gz` (1.4 MB)
- `pretrain-index-v0.5.0.git.bundle` (2.5 MB)
- `SHA256SUMS.txt`

Release: https://github.com/Sudhendra/pretrain-index/releases/tag/v0.5.0
Repo: https://github.com/Sudhendra/pretrain-index

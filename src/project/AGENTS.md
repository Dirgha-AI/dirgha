# src/project — project-local knowledge surfaces

Purpose: deterministic, dependency-free project context stored under
`<repo>/.dirgha/`:

| Module | Responsibility |
|---|---|
| `frontmatter.ts` | YAML-lite frontmatter parser (scalars, inline arrays, block lists) |
| `glob.ts` | Repo-relative glob matcher (`*`, `**`, `?`, `{a,b}`) |
| `project-fs.ts` | Injectable text-fs boundary (`ProjectFs`) + Node adapter |
| `wiki-parse.ts` | Static TS/JS/Python symbol+import extraction |
| `wiki-stack.ts` | Manifest parsing, entry points, tech-stack detection |
| `wiki-build.ts` | `WikiFs` boundary, incremental hashed scan, `.dirgha/wiki/` writer |
| `wiki-render.ts` | Deterministic `index.md` renderer |
| `wiki-model.ts` | Shared wiki model types and output paths |
| `knowledge-cards.ts` | `.dirgha/knowledge/*.md` parse/validate/search/path attach |
| `rules.ts` | `.dirgha/rules/*.md` parse/validate/glob resolver + activation gate |
| `project-memory.ts` | Bounded path-scoped JSONL store `.dirgha/memory/project-memory.jsonl` |

Entry points: `buildRepoWiki`, `loadKnowledgeCards`, `cardsForPath`,
`loadRules`, `resolveRules`, `createProjectMemoryStore`.

Invariants:
- No model calls, no network, no new runtime dependencies.
- Output is deterministic: sorted keys/lists, no timestamps in the wiki.
- Unknown values are written as the literal string `unknown`; never guessed.
- Fs and clock are injected in tests (`WikiFs`, `ProjectFs`, `now`).
- Validation returns issues; malformed/corrupt input is never silent success.
- Frontmatter dialect is intentionally tiny; extend parser + tests together.

Test command:
`npx vitest run src/project/__tests__ src/cli/subcommands/__tests__/project-knowledge.test.ts`

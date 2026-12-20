# mobile/www

Framework-free TypeScript modules for the minimal Capacitor web shell. No
bundler or runtime dependency is added; DOM views build nodes through
`ownerDocument` and use `textContent` only.

## Modules

- `deep-links.ts` — validates `dirgha://session/<id>` and
  `dirgha://file/<path>?workspace=<id>`, rejects traversal/encoded traversal,
  handles cold-start deferral vs warm resume, dedupes repeated targets, and
  renders the accessible "Link not recognized" view. Never fetch from the
  network and never place the raw link in the DOM.
- `share-sheet.ts` — redacts secrets in titles, summaries, optional content
  and URLs; omits artifact contents unless `includeContent: true`; uses Web
  Share when available and clipboard otherwise; cancelling is a no-op.
- `offline-queue.ts` — versioned, size-capped localStorage outbound message
  queue with client-generated ids, a sent-id ledger, bounded backoff retries
  on reconnect, edit/cancel/retry, and an accessible pending/failed view.
  Corrupt, future-version or over-cap storage fails closed.
- `adapters.ts` — injectable platform edges: Capacitor `App` plugin detection
  with browser `window.location` / `dirgha:appUrlOpen` fallback, browser
  `online`/`offline` connectivity, and the Web Share / clipboard capability
  probe. No plugin is imported at module load.
- `shell.ts` — plain-DOM console shell wiring launch/resume links to session
  and artifact views, share controls (with redaction and opt-in artifact
  content), and the composer/outbound-queue pending, failed, edit, cancel and
  retry states.

## Rules

- Keep the modules plain and injectable (`storage`, `connectivity`,
  `transport`, `navigator`, `scheduler`, `now`) so tests stay offline and
  deterministic.
- Never persist or log tokens, credentials, raw server bodies or file contents
  the user did not explicitly choose to include.
- Storage and link failures must surface an explicit state, never a silent
  fallback that could send a message twice.
- Tests live beside the modules and run from the repository root:

```bash
npx vitest run mobile/www --config vitest.offline.config.ts
```

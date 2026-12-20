# mobile/www/computer — phone computer-use task view

Purpose: minimal Capacitor web view for one Savvy computer-use task over the
same bridge contract as the CLI and desktop surfaces.

Entry points:
- `index.html` — page shell (`#computer-root`), loads `computer-view.js`.
- `computer-view.js` — `createComputerView({root, client, taskId})` renders
  status, events, approve/deny for pending approvals, and screenshots.
- `fake-client.js` — contract-shaped fake adapter + unavailable client +
  `redactText`; no real engine runs here.
- `computer.css` — mobile-first styles.

Invariants:
- With no client the view renders the honest offline state ("Engine offline")
  and every button is disabled; never fabricate a task.
- Approve/Deny only appear for unresolved `approval_request` events.
- Event and approval text is redacted before it enters the DOM.
- Tests run under jsdom with the fake adapter only.

Test command (from repo root):
`node node_modules/vitest/vitest.mjs run mobile/www/computer --config vitest.offline.config.ts`

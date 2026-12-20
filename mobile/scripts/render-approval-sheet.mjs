/**
 * Renders the approval sheet to a standalone HTML page (stdout).
 *
 * Used to regenerate the committed 320px screenshot:
 *   node mobile/scripts/render-approval-sheet.mjs > /tmp/approval-sheet.html
 *   CHROME="$HOME/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell"
 *   "$CHROME" --no-sandbox --disable-gpu --hide-scrollbars --window-size=320,640 \
 *     --screenshot=mobile/evidence/approval-sheet-320.png /tmp/approval-sheet.html
 *
 * Node runs the TypeScript modules directly (type stripping); no build step.
 */

import {
  APPROVAL_SHEET_CSS,
  buildApprovalSheetModel,
  renderApprovalSheet,
} from "../src/approvals/sheet.ts";

const now = Date.parse("2026-12-19T00:30:00.000Z");

const model = buildApprovalSheetModel({
  state: {
    approval: {
      id: "apr_demo",
      runId: "run_42",
      tool: "shell",
      action: "Run tests",
      target: "npm test -- --grep approvals",
      status: "pending",
      requestedAt: "2026-12-19T00:29:40.000Z",
      expiresAt: "2026-12-19T00:31:00.000Z",
    },
    phase: "pending",
    updatedAt: now,
  },
  biometrics: "available",
  now,
});

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approval sheet</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; padding: 0; background: #e9e4d9; font-family: system-ui, sans-serif; }
  main { min-height: 100vh; display: grid; place-items: end center; }
  .approval-sheet { border-radius: 1rem 1rem 0 0; box-shadow: 0 -8px 32px rgb(0 0 0 / 0.12); }
${APPROVAL_SHEET_CSS}
</style>
</head>
<body>
<main>
${renderApprovalSheet(model)}
</main>
</body>
</html>
`;

process.stdout.write(page);

# Ticket TS-101

Rename `formatAmount` to `formatMoney` across the package (`src/money.ts`,
`src/invoice.ts`, `src/index.ts`) and restore two-decimal formatting so
`npm test` passes. Keep the public exports in `src/index.ts` in sync.

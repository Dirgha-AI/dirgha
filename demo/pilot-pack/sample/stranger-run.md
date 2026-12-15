# Timed stranger run - G16 pilot pack

Isolated temp HOME and temp working directory. Entry point: repo build via `node bin/dirgha.mjs` (`--offline` falls through to `dist/cli/main.js`). This is NOT an npm-global install run; no global `dirgha` on PATH was used.
HOME=<TEMP>/home
CWD=<TEMP>/work

```text
$ node bin/dirgha.mjs --version
@dirgha/code 2.1.9
exit=0
$ node bin/dirgha.mjs demo --offline --out=<TEMP>/work/pack

dirgha demo --offline — pilot evidence pack (no network, no account, no API key) [proof:G16.C6]

[1/5] ALLOW   workspace edit allowed by the real policy engine — PASS [proof:G16.C1]
[2/5] DENY    destructive shell, secret read and confinement escape refused — PASS [proof:G16.C1]
[3/5] ESCALATE sensitive action held for a separate approver; approval single-use — PASS [proof:G16.C2]
[4/5] TIMEOUT expired approval (45s) rejected and recorded — PASS [proof:G16.C2]
[5/5] TAMPER  edited decision field fails verification naming: receipt[0]: tampered field: decision — PASS [proof:G16.C4]
      bundle    evidence/evidence-bundle.json — 7/7 receipts verified offline [proof:G16.C3]
      dsse      evidence/dsse-receipt.json verifies offline (envelope slice only; not a certified profile) [proof:G16.C5]
      pack      evidence/evidence-bundle.json · evidence/evidence-bundle.tampered.json · pack-manifest.json

PASS — 9/9 checks

pack written to <TEMP>\work\pack

exit=0
$ node bin/dirgha.mjs evidence verify --in <TEMP>/work/pack/evidence/evidence-bundle.json --key <TEMP>/work/pack/evidence/receipts.pub.pem
{
  "ok": true,
  "errors": [],
  "verified": 7
}
exit=0
```

ELAPSED_MS=8214 (start of --version process to completion of evidence verify = first verified receipt)

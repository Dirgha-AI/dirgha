# Small-repo scan fixture

Benchmark fixture for lane L4 (Arniko module). `clean.ts` is committed as-is.

`leak.ts` is deliberately NOT committed: credential-shaped literals must not
enter this repo (the repo's own scanners would flag them). Benchmark runs
generate it at runtime into a temp copy of this directory, e.g.:

```powershell
Copy-Item -Recurse src/modules/arniko/__tests__/fixtures/small-repo $tmp
node -e "require('fs').writeFileSync(process.argv[1]+'/leak.ts', 'export const k = \"'+'AKIA'+'IOSFODNN7EXAMPLE'+'\";\n')" $tmp
node bin/dirgha.mjs scan $tmp --json --scanners=dirgha-builtin-secrets
```

Expected: the built-in scanner completes (version = package version),
reports the leak.ts finding, exit code 1.

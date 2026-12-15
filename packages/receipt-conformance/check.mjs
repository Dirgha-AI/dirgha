#!/usr/bin/env node
/**
 * Receipt conformance harness — acceptance wrapper (T-230).
 *
 * This is a WRAPPER, not a verifier. It does not check a single receipt itself.
 * It runs a third party's already-written harness — the 617 test vectors of
 * draft-gruszka-audit-decision-receipts-12 and their Go verifier — verifies the
 * tarball we obtained is the one we expect by SHA-256, and turns "how did the run
 * go" into an exit code a CI job can gate on.
 *
 *   1. verify the tarball's SHA-256
 *   2. extract it if the tree is not already present
 *   3. build the Go verifier if it is not already built
 *   4. run run_vectors.py against that build
 *   5. exit non-zero if fewer than 617 vectors meet their expected result,
 *      or if the verifier output stops being byte-equal to the recorded output
 *
 * Exit codes
 *   0  all 617 vectors met their expected result AND all 617 outputs were
 *      byte-equal to the recorded output
 *   1  tarball SHA-256 mismatch
 *   2  tarball or vectors tree not found
 *   3  `go` or a Python 3 interpreter not found
 *   4  the Go verifier failed to build
 *   5  run_vectors.py reported fewer than 617 accepted vectors, or its own
 *      summary was missing/unparseable, or it exited non-zero
 *   6  verifier output was no longer byte-equal to the recorded output (617/617)
 *
 * Usage
 *   node check.mjs                 # verify, build if needed, run, gate
 *   node check.mjs --rebuild       # force a rebuild of the Go verifier
 *   node check.mjs --keep-going    # run even if the tarball hash is unexpected
 *
 * Environment overrides (all optional)
 *   GRUSZKA_TARBALL   path to the .tar.gz
 *   GRUSZKA_DIR       path to the already-extracted vectors tree
 *   PYTHON            a Python 3 interpreter to use (default: auto-detect)
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------------------------------------
// What we expect
// ---------------------------------------------------------------------------------------------

const EXPECTED_SHA256 = 'baedffe6afc20c48ee8430ba57e76e73ac0d904cfde4a74ed416c979160c64d0'
const EXPECTED_VECTORS = 617
const TARBALL_NAME = 'draft-gruszka-audit-decision-receipts-12-test-vectors.tar.gz'
const TREE_NAME = 'draft-gruszka-audit-decision-receipts-12-test-vectors'

// Relative to workspace/scripts... no: relative to this package, walking up to the workspace root.
const WORKSPACE = resolve(HERE, '..', '..')
const TARBALL = process.env.GRUSZKA_TARBALL
  ? resolve(process.env.GRUSZKA_TARBALL)
  : join(WORKSPACE, 'research', 'reference', TARBALL_NAME)
const EXTRACTED = process.env.GRUSZKA_DIR
  ? resolve(process.env.GRUSZKA_DIR)
  : join(WORKSPACE, 'research', 'reference', 'gruszka-vectors', TREE_NAME)

const BUILD_DIR = join(HERE, '.build')
const WORK_DIR = join(HERE, '.work')
const VERIFIER_EXE = join(BUILD_DIR, process.platform === 'win32' ? 'adrverify.exe' : 'adrverify')

const REBUILD = process.argv.includes('--rebuild')
const KEEP_GOING = process.argv.includes('--keep-going')

// ---------------------------------------------------------------------------------------------
// Tiny helpers
// ---------------------------------------------------------------------------------------------

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  amber: (s) => `\x1b[33m${s}\x1b[0m`,
}

function die(code, message) {
  console.error(`\n${C.red('✘ ' + message)}`)
  process.exit(code)
}

function say(ok, label, detail = '') {
  const mark = ok ? C.green('✔') : C.red('✘')
  console.log(`  ${mark} ${label}${detail ? C.dim('  ' + detail) : ''}`)
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function which(cmd, args = ['--version']) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: false })
  return r.status === 0 ? (r.stdout || r.stderr || '').trim().split('\n')[0] : null
}

// ---------------------------------------------------------------------------------------------
// 1. tarball
// ---------------------------------------------------------------------------------------------

console.log(C.bold('\n══════════════════════════════════════════════════════════════════'))
console.log(C.bold('  draft-gruszka-12 receipt conformance harness — acceptance wrapper'))
console.log(C.bold('══════════════════════════════════════════════════════════════════\n'))

console.log(C.bold('  1. tarball integrity'))
if (!existsSync(TARBALL)) die(2, `tarball not found: ${TARBALL}`)
const actualSha = sha256(TARBALL)
const shaOk = actualSha === EXPECTED_SHA256
say(shaOk, 'SHA-256 matches', shaOk ? actualSha : `${actualSha}\n      expected ${EXPECTED_SHA256}`)
if (!shaOk && !KEEP_GOING) die(1, 'tarball SHA-256 does not match — refusing to run')
if (!shaOk) console.log(C.amber('      --keep-going set: continuing despite hash mismatch'))

// ---------------------------------------------------------------------------------------------
// 2. vectors tree (extract from the tarball if it is not already present)
// ---------------------------------------------------------------------------------------------

console.log(C.bold('\n  2. vectors tree'))
let vecDir = EXTRACTED
if (!existsSync(join(vecDir, 'run_vectors.py'))) {
  console.log(C.dim(`     not present at ${EXTRACTED} — extracting from the tarball`))
  mkdirSync(WORK_DIR, { recursive: true })
  const r = spawnSync('tar', ['-xzf', TARBALL, '-C', WORK_DIR], { encoding: 'utf8', shell: false })
  if (r.error || r.status !== 0) die(3, `could not extract the tarball (needs \`tar\`): ${r.error?.message ?? r.stderr}`)
  vecDir = join(WORK_DIR, TREE_NAME)
}
if (!existsSync(join(vecDir, 'run_vectors.py'))) die(2, `run_vectors.py not found under ${vecDir}`)
say(true, 'run_vectors.py present', vecDir)

// ---------------------------------------------------------------------------------------------
// 3. toolchains
// ---------------------------------------------------------------------------------------------

console.log(C.bold('\n  3. toolchains'))
const goVersion = which('go', ['version'])
if (!goVersion) die(3, '`go` not found on PATH — install Go to build the verifier')
say(true, 'go', goVersion)

function detectPython() {
  if (process.env.PYTHON) {
    const v = which(process.env.PYTHON, ['--version'])
    if (v) return { cmd: process.env.PYTHON, args: [], label: v }
  }
  const uvPython = 'C:\\Users\\ABC\\AppData\\Roaming\\uv\\python\\cpython-3.12.6-windows-x86_64-none\\python.exe'
  const candidates =
    process.platform === 'win32'
      ? [
          { cmd: 'py', args: ['-3'] },
          { cmd: uvPython, args: [] },
          { cmd: 'python', args: [] },
          { cmd: 'python3', args: [] },
        ]
      : [
          { cmd: 'python3', args: [] },
          { cmd: 'python', args: [] },
        ]
  for (const c of candidates) {
    const v = which(c.cmd, [...c.args, '--version'])
    if (v) return { cmd: c.cmd, args: c.args, label: v }
  }
  return null
}
const python = detectPython()
if (!python) die(3, 'no Python 3 interpreter found (set PYTHON=... to override)')
say(true, 'python', `${python.label}  (${python.cmd}${python.args.length ? ' ' + python.args.join(' ') : ''})`)

// ---------------------------------------------------------------------------------------------
// 4. build the Go verifier if it is not built
// ---------------------------------------------------------------------------------------------

console.log(C.bold('\n  4. Go verifier'))
if (REBUILD || !existsSync(VERIFIER_EXE)) {
  mkdirSync(BUILD_DIR, { recursive: true })
  console.log(C.dim(`     building → ${VERIFIER_EXE}`))
  const env = { ...process.env, CGO_ENABLED: '0', GOFLAGS: '', GOPROXY: 'off', GOTOOLCHAIN: 'local' }
  const r = spawnSync('go', ['build', '-trimpath', '-o', VERIFIER_EXE, '.'], {
    cwd: join(vecDir, 'verifier'),
    env,
    encoding: 'utf8',
    shell: false,
  })
  if (r.error || r.status !== 0) die(4, `go build failed:\n${r.stdout ?? ''}${r.stderr ?? ''}${r.error?.message ?? ''}`)
  say(true, 'built', VERIFIER_EXE)
} else {
  say(true, 'already built', VERIFIER_EXE)
}
say(true, 'verifier SHA-256', sha256(VERIFIER_EXE) + C.dim('  (toolchain-dependent; see the package BUILD.txt)'))

// ---------------------------------------------------------------------------------------------
// 5. run run_vectors.py
// ---------------------------------------------------------------------------------------------

console.log(C.bold('\n  5. run_vectors.py — 617 vectors'))
console.log(C.dim('     this takes a few minutes; the suite is not re-run beyond here\n'))
const run = spawnSync(python.cmd, [...python.args, 'run_vectors.py', '--verifier', VERIFIER_EXE], {
  cwd: vecDir,
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
})
const out = `${run.stdout ?? ''}${run.stderr ?? ''}`
process.stdout.write(out)
if (!out.endsWith('\n')) process.stdout.write('\n')

// ---------------------------------------------------------------------------------------------
// 6. gate
// ---------------------------------------------------------------------------------------------

console.log(C.bold('\n  6. gate'))
const m = out.match(
  /^vectors (\d+): passing (\d+) of (\d+) with exit 0, failing, refused or with invalid input at the expected step (\d+) of (\d+)\s*$/m,
)
const b = out.match(/^verifier output equal to the recorded output: (\d+) of (\d+)\s*$/m)

if (!m || !b) die(5, 'could not parse run_vectors.py summary — did the harness change?')

const [, totalS, passOkS, passTotS, failOkS, failTotS] = m
const total = Number(totalS)
const passOk = Number(passOkS)
const passTot = Number(passTotS)
const failOk = Number(failOkS)
const failTot = Number(failTotS)
const accepted = passOk + failOk
const byteEqual = Number(b[1])
const byteTotal = Number(b[2])

const countOk = total >= EXPECTED_VECTORS && accepted >= EXPECTED_VECTORS && passOk === passTot && failOk === failTot
const byteOk = byteEqual >= EXPECTED_VECTORS && byteTotal >= EXPECTED_VECTORS

say(countOk, `${accepted} of ${total} vectors met their expected result`, C.dim(`(${passOk}/${passTot} passing, ${failOk}/${failTot} failing at the expected step)`))
say(byteOk, `${byteEqual} of ${byteTotal} outputs byte-equal to the recorded output`)
say(run.status === 0, `run_vectors.py exit code ${run.status}`)

console.log(C.bold('\n══════════════════════════════════════════════════════════════════'))
if (run.status !== 0 || !countOk) {
  console.log(C.red(C.bold('  FAIL')) + C.dim('  — the conformance harness did not pass as recorded'))
  console.log(C.bold('══════════════════════════════════════════════════════════════════\n'))
  process.exit(5)
}
if (!byteOk) {
  console.log(C.amber(C.bold('  FAIL')) + C.dim('  — vectors passed, but the output is no longer byte-equal to the recorded output'))
  console.log(C.bold('══════════════════════════════════════════════════════════════════\n'))
  process.exit(6)
}
console.log(C.green(C.bold('  PASS')) + C.dim(`  — ${EXPECTED_VECTORS}/${EXPECTED_VECTORS} vectors, output byte-equal to the recorded output`))
console.log(C.bold('══════════════════════════════════════════════════════════════════\n'))
process.exit(0)

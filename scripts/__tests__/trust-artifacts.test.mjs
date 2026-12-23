/**
 * Trust artefacts (SM-11): SECURITY-INSIGHTS profile, the self-evaluation report,
 * the SLSA Build L2 declaration and the two CSA STAR drafts.
 *
 * The point of this test is not that the documents exist. It is that they keep
 * the properties that make them honest: a machine-readable profile whose claims
 * point at artefacts, documents that say "not submitted" about programmes that
 * have not accepted them, and a Scorecard workflow that actually publishes.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8')

const DOCS = [
  'docs/trust/SELF-EVALUATION.md',
  'docs/trust/SLSA-BUILD-L2.md',
  'docs/trust/CSA-STAR-L1.md',
  'docs/trust/CSA-STAR-FOR-AI-L1.md',
]

test('every trust document exists and cites this test as its evidence', () => {
  for (const doc of DOCS) {
    assert.ok(existsSync(path.join(ROOT, doc)), `${doc} is missing`)
    assert.match(
      read(doc),
      /<!-- evidence: scripts\/__tests__\/trust-artifacts\.test\.mjs -->/,
      `${doc} has no evidence marker pointing at this test`,
    )
  }
})

test('the security-insights profile is a parseable 2.2.0 document with the required sections', () => {
  const profile = read('SECURITY-INSIGHTS.yml')
  assert.match(profile, /^header:/m)
  assert.match(profile, /^ {2}schema-version: 2\.2\.0$/m)
  for (const section of ['project:', 'repository:']) {
    assert.match(profile, new RegExp(`^${section}`, 'm'), `profile is missing ${section}`)
  }
  assert.match(profile, /^ {2}url: https:\/\/github\.com\/Dirgha-AI\/dirgha$/m)
  assert.match(profile, /^ {2}status: active$/m)
  assert.match(profile, /reports-accepted: true/)
  assert.match(profile, /accepts-change-request: true/)
  assert.match(profile, /expression: Apache-2\.0/)
})

test('the profile records the releases actually produced and claims no third-party assessment', () => {
  const profile = read('SECURITY-INSIGHTS.yml')
  assert.match(profile, /name: CycloneDX SBOM/)
  assert.match(profile, /name: SPDX SBOM/)
  assert.match(profile, /name: Checksum manifest/)
  assert.match(profile, /name: npm provenance/)
  assert.match(profile, /SLSA Build Level 2; Level 3 is not claimed/)
  assert.doesNotMatch(profile, /third-party:/, 'no third-party assessment may be claimed')
  assert.match(profile, /Self-evaluation report|self-assessment/i)
})

test('documents refuse the claims they must refuse', () => {
  const forbidden = [
    /is certified/i,
    /we are certified/i,
    /SOC 2 (?:compliant|attested)/i,
    /has been audited/i,
    /audit (?:complete|passed)/i,
    /ISO(?:\/IEC)? 27001 certified/i,
  ]
  for (const doc of DOCS) {
    const body = read(doc)
    for (const pattern of forbidden) {
      assert.doesNotMatch(body, pattern, `${doc} makes a forbidden claim: ${pattern}`)
    }
  }

  assert.match(read('docs/trust/SELF-EVALUATION.md'), /Not an audit, not a certification/)
  assert.match(read('docs/trust/CSA-STAR-L1.md'), /Draft\. Not submitted\. Not a certification\./)
  assert.match(read('docs/trust/CSA-STAR-FOR-AI-L1.md'), /Draft\. Not submitted\. Not a certification\./)
  assert.match(read('docs/trust/SLSA-BUILD-L2.md'), /Not declared:\*\* Build Level 3/)
})

test('the CSA drafts keep their submission checklist open instead of asserting a status', () => {
  for (const doc of ['docs/trust/CSA-STAR-L1.md', 'docs/trust/CSA-STAR-FOR-AI-L1.md']) {
    const body = read(doc)
    assert.doesNotMatch(body, /submitted (?:to|on) \d{4}-\d{2}-\d{2}/i)
    assert.match(body, /submission/i)
    assert.match(body, /Not applicable|Partial|No\b/)
  }
})

test('the scorecard workflow publishes results and fails loudly when publishing fails', () => {
  const workflow = read('.github/workflows/scorecard.yml')
  assert.match(workflow, /publish_results: true/)
  assert.match(
    workflow,
    /fail_on_publish_error: true/,
    'publishing failures must fail the step, not warn: the API rejects an unverifiable pin silently otherwise',
  )
  const pin = workflow.match(/ossf\/scorecard-action@([0-9a-f]{40})/)
  assert.ok(pin, 'scorecard-action must be pinned to a 40-character commit SHA')
  assert.notEqual(
    pin[1],
    '56eaeac26fc540dfface1f07f79b9426f1956b4d',
    'that SHA is an annotated tag object, not the commit; the publishing API rejects it as an imposter commit',
  )
})

test('the trust documents are covered by the documentation gate list', () => {
  const pkg = JSON.parse(read('package.json'))
  const docsGate = pkg.scripts['test:docs']
  assert.ok(docsGate, 'test:docs script is missing')
  assert.match(docsGate, /scripts\/__tests__\/trust-artifacts\.test\.mjs/)
})

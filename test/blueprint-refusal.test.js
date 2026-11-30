/**
 * A line of `blueprint.yml` the backend refuses, said at its place in the file.
 *
 * The early check (`@uniweb/build`'s `uwx/blueprint-file.js`) judges the file's shape and leaves some
 * things to the backend, such as what a hook's `settings` hold. The backend refuses such a line with a
 * `400`, `rule: 'blueprint'`, a `field` that is the row's path (`services.backend.config.blueprint.`,
 * then the line's place in the file), and a `detail` to show. These tests pin that the push says it
 * as the file's line and the backend's sentence, never as the raw problem document, on the create and
 * on the update.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSiteFromItsContent, pushSyncPackages } from '../src/backend/site-sync.js'
import { refusedBlueprintLine } from '../src/backend/blueprint-reach.js'

const ORIGIN = 'http://localhost:8080'

/**
 * The body a backend answers a push with when a hook line's `settings` say `hmac_sha256` and name no
 * header, as the backend lane gave it verbatim on 2026-11-30, from its own push test.
 */
const REFUSED = {
  status: 400,
  title: 'Validation',
  detail: 'a hook signed `hmac_sha256` names the header its signature is in',
  reason: 'invalid_field',
  field: 'services.backend.config.blueprint.integrations.stock-arrivals.settings.signature_header',
  rule: 'blueprint'
}
const SAID = 'blueprint.yml: `integrations.stock-arrivals.settings.signature_header`: a hook signed `hmac_sha256` names the header its signature is in.'

const refusal = (body) => ({ ok: false, status: 400, statusText: 'Bad Request', json: async () => body, text: async () => JSON.stringify(body) })

function siteDir() {
  const dir = mkdtempSync(join(tmpdir(), 'uw-blueprint-refused-'))
  writeFileSync(join(dir, 'site.yml'), 'name: demo\nfoundation: "@acme/base@1.0.0"\nservices:\n  backend: true\n')
  return dir
}

/** The site's content as a push sends it: the site-content lane alone. */
const sitePkg = (extra = {}) => ({
  siteContent: { buffer: Buffer.from('site'), entityCount: 1, models: ['@uniweb/site-content'], index: [{ kind: 'site' }] },
  records: null,
  hashes: {},
  ...extra
})

function listening() {
  const said = []
  const report = { info: (m) => said.push(m), note: (m) => said.push(m), error: (m) => said.push(m), dim: (s) => s }
  return { report, said }
}

test('the line is named at its place in the file, with the backend sentence', () => {
  assert.equal(refusedBlueprintLine(REFUSED), SAID)
  // A sentence that already ends stays as it is; one with none says the line is refused.
  assert.equal(refusedBlueprintLine({ ...REFUSED, detail: 'Pick one.' }), 'blueprint.yml: `integrations.stock-arrivals.settings.signature_header`: Pick one.')
  assert.equal(refusedBlueprintLine({ ...REFUSED, detail: undefined }), 'blueprint.yml: `integrations.stock-arrivals.settings.signature_header` is refused.')
})

test('CONTROL: a refusal of another rule, or a field outside the row, is not read as a line of the file', () => {
  assert.equal(refusedBlueprintLine({ ...REFUSED, rule: 'undeclared_type' }), null)
  assert.equal(refusedBlueprintLine({ ...REFUSED, field: 'queries.ghosts.schema' }), null)
  assert.equal(refusedBlueprintLine({ ...REFUSED, field: 'services.backend.config.blueprint.' }), null)
  assert.equal(refusedBlueprintLine(null), null)
})

test('⭐ an update push refused over a line of blueprint.yml says the line, not the raw document', async () => {
  const dir = siteDir()
  try {
    writeFileSync(
      join(dir, 'sync.json'),
      JSON.stringify({ version: 1, backends: { [ORIGIN]: { site: { uuid: 'SITE' } } } }, null, 2) + '\n'
    )
    const client = { origin: ORIGIN, token: async () => 't', updateSiteContent: async () => refusal(REFUSED) }
    const { report, said } = listening()
    const res = await pushSyncPackages({ client, siteDir: dir, pkg: sitePkg({ siteContentUuid: 'SITE', hashes: { x: 'y' } }), report })
    assert.equal(res.exitCode, 1)
    const text = said.join('\n')
    assert.ok(text.includes(`push refused — ${SAID}`), text)
    // ⛔ Load-bearing: the raw document holds the same words, so the test must see it gone.
    assert.ok(!/"rule"/.test(text), `raw dump leaked into the message: ${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⭐ a create refused over a line of blueprint.yml says the line, and that no site was made', async () => {
  const dir = siteDir()
  try {
    const client = { origin: ORIGIN, token: async () => 't', createSiteContent: async () => refusal(REFUSED) }
    const { report, said } = listening()
    const res = await createSiteFromItsContent({ client, siteDir: dir, emit: async () => sitePkg(), report })
    assert.equal(res.refused, true)
    const text = said.join('\n')
    assert.ok(text.includes(`push refused — ${SAID}`), text)
    assert.match(text, /no site was created/)
    assert.ok(!/"rule"/.test(text), `raw dump leaked into the message: ${text}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

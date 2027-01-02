/**
 * `uniweb i18n extract` on a site that names a registered foundation this project hasn't read yet.
 *
 * ⛔ A site that had never been pushed lost the labels `status`, `website`, `pages` and `email` from its
 * manifest, and its French pages showed them in English. The type declares them as text, but only a push
 * or a pull reads what a registered foundation declares, and nothing said that it hadn't.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src/index.js')
const SAID = /The section types of @acme\/fnd@1\.2\.0 haven't been read here yet/

function site(body, t) {
  const root = mkdtempSync(join(tmpdir(), 'i18n-unread-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const w = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), typeof text === 'string' ? text : JSON.stringify(text, null, 2))
  }
  w('site.yml', "name: t\nfoundation: '@acme/fnd@1.2.0'\nindex: home\nlanguages: [en, es]\n")
  w('package.json', { name: 'site', type: 'module' })
  w('pages/home/page.yml', 'title: Home\n')
  w('pages/home/1-form.md', `---\ntype: Form\n---\n\n# Write to us\n${body}`)
  return { root, w }
}

/** What `extract` says, and the strings it offers. */
function extract(root) {
  const out = execFileSync('node', [CLI, 'i18n', 'extract', '--target', root], { encoding: 'utf8', stdio: 'pipe' })
  const { units } = JSON.parse(readFileSync(join(root, 'locales/manifest.json'), 'utf8'))
  return { out, strings: Object.values(units).map((unit) => unit.source) }
}

const LABELS = '\n```yaml:labels\nname: Your name\nemail: Your email\n```\n'

test('says that the declarations are unread, and has every label once they are', (t) => {
  const { root, w } = site(LABELS, t)
  const before = extract(root)
  assert.match(before.out, SAID)
  assert.ok(before.strings.includes('Your name'))
  assert.ok(!before.strings.includes('Your email'), 'left out by its name, which is what the line is about')

  // What a push or a pull keeps of the version the site names.
  w('.uniweb/foundations/@acme/fnd@1.2.0.json', { schema: { Form: { data: { labels: { name: 'string', email: 'string' } } } } })
  const after = extract(root)
  assert.doesNotMatch(after.out, SAID)
  assert.ok(after.strings.includes('Your email'))
})

test('says nothing of a site with no data block, which has nothing to leave out', (t) => {
  const { root } = site('\nWe answer within a day.\n', t)
  assert.doesNotMatch(extract(root).out, SAID)
})

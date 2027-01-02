/**
 * `uniweb doctor` — a site whose foundation is not one of the workspace's.
 *
 * A site may name a foundation here, a released version of one, or an address (`docs/reference/site-configuration.md`), and doctor
 * reads the name as the build does. ⛔ Until 2027-01-01 it knew the workspace's own alone: a site cloned from the app, which names a
 * released version, was told its foundation was not found, and doctor exited with an error on a project nobody had touched.
 *
 * Run: `pnpm test` or `node --test test/`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmp } from './helpers/run-verb.js'
import { doctor } from '../src/commands/doctor.js'

const w = (root, rel, body) => {
  const p = join(root, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
}

/** A workspace with one site, naming its foundation as `foundation` says; `here` puts a foundation named `shop` beside it. */
function workspace(foundation, { here = false, dependencies = {} } = {}) {
  const root = tmp('uw-doctor-elsewhere-')
  w(root, 'pnpm-workspace.yaml', 'packages:\n  - site\n  - src\n')
  w(root, 'site/package.json', JSON.stringify({ name: 'site', dependencies }))
  w(root, 'site/site.yml', `foundation: ${JSON.stringify(foundation)}\n`)
  if (here) {
    w(root, 'src/package.json', JSON.stringify({ name: 'shop', main: './_entry.generated.js' }))
    w(root, 'src/main.js', 'export default {}\n')
  }
  return root
}

/** What doctor prints in `dir`, and the errors it counts. */
async function doctorIn(t, dir) {
  const cwd = process.cwd()
  const lines = []
  t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')))
  try {
    process.chdir(dir)
    const { issues } = await doctor([])
    return { text: lines.join('\n').replace(/\x1b\[[0-9;]*m/g, ''), errors: issues.filter((i) => i.type === 'error').map((i) => i.message) }
  } finally {
    process.chdir(cwd)
    t.mock.restoreAll()
  }
}

test('⭐ a released version is a foundation like any other: no error, from the site or from the workspace', async (t) => {
  for (const at of ['', 'site']) {
    const { text, errors } = await doctorIn(t, join(workspace('@acme/shop@1.2.0'), at))
    assert.deepEqual(errors, [], at)
    assert.match(text, /✓ Foundation reference: @acme\/shop@1\.2\.0 \(a released version; its source isn't in this workspace\)/)
    assert.doesNotMatch(text, /⚠ No foundation/)
  }
})

test('so is one loaded by its address, in either form', async (t) => {
  const url = 'https://cdn.example.com/shop/1.2.0/entry.js'
  for (const form of [url, { url, cssUrl: 'https://cdn.example.com/shop/1.2.0/assets/style.css' }]) {
    const { text, errors } = await doctorIn(t, workspace(form))
    assert.deepEqual(errors, [])
    assert.ok(text.includes(`✓ Foundation reference: ${url} (loaded from its address)`), text)
  }
})

test('and one the site depends on from a folder outside the workspace', async (t) => {
  const outside = tmp('uw-doctor-outside-')
  w(outside, 'package.json', JSON.stringify({ name: 'shop', main: './_entry.generated.js' }))
  w(outside, 'main.js', 'export default {}\n')
  const { text, errors } = await doctorIn(t, workspace('shop', { dependencies: { shop: `file:${outside}` } }))
  assert.deepEqual(errors, [])
  assert.match(text, /✓ Foundation reference: shop \(in .*uw-doctor-outside-/)
})

test('CONTROL — a name nothing answers to is an error, with what it can be', async (t) => {
  const alone = await doctorIn(t, workspace('shop'))
  assert.deepEqual(alone.errors, ['Foundation "shop" not found'])
  assert.doesNotMatch(alone.text, /Available foundations/)
  assert.match(alone.text, /a versioned registry ref: '@org\/shop@<version>'/)

  const scoped = await doctorIn(t, workspace('@acme/shop', { here: true }))
  assert.deepEqual(scoped.errors, ['Foundation "@acme/shop" not found'])
  assert.match(scoped.text, /Available foundations:\n\s+• shop \(src\/\)/)
  assert.match(scoped.text, /include the version: '@acme\/shop@<version>'/)
})

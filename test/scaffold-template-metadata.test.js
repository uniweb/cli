/**
 * What a template's `template.json` says of a package reaches the package.json scaffolded for it: the
 * dependencies it adds, and the oldest Application Engine release its foundation works with.
 *
 * `uniweb` 1.44.10 released the `app` template with no word of the engine it needs. The newest engine a
 * developer could have was older, so it refused the template's blueprint in a line of `uniweb dev`'s
 * output, and members signed in to an app that refused everything they sent (2026-12-22).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { applyTemplateMetadata } from '../src/utils/scaffold.js'
import { blueprintRefusalLines } from '../src/engine/dev.js'

/** The package.json a package has once the template's metadata is applied to it. */
async function applied(metadata, pkg, had = { name: 'src', dependencies: { '@uniweb/kit': '~1.8.0' } }) {
  const dir = mkdtempSync(join(tmpdir(), 'uniweb-template-metadata-'))
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify(had, null, 2) + '\n')
    await applyTemplateMetadata(dir, metadata, pkg)
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const metadata = {
  engine: '1.12',
  dependencies: { foundation: { '@uniweb/sdk': '~1.5.0' }, site: { d3: '^7.0.0' }, effects: { gsap: '^3.0.0' } },
}

test('⭐ a foundation gets the template’s engine floor and its dependencies', async () => {
  const pkg = await applied(metadata, { type: 'foundation', name: 'foundation' })
  assert.deepEqual(pkg.uniweb, { engine: '1.12' })
  assert.deepEqual(pkg.dependencies, { '@uniweb/kit': '~1.8.0', '@uniweb/sdk': '~1.5.0' })
})

test('a site states no floor, since the foundation is the code that calls the engine', async () => {
  const pkg = await applied(metadata, { type: 'site', name: 'site' })
  assert.equal(pkg.uniweb, undefined)
  assert.equal(pkg.dependencies.d3, '^7.0.0')
})

test('a package the template names takes the dependencies under its name, before its type’s', async () => {
  const pkg = await applied({ dependencies: { extension: { d3: '^7.0.0' }, effects: { gsap: '^3.0.0' } } }, { type: 'extension', name: 'effects' })
  assert.deepEqual(pkg.dependencies, { '@uniweb/kit': '~1.8.0', gsap: '^3.0.0' })
})

test('a template that says nothing of a package leaves its package.json as it was', async () => {
  const had = { name: 'src', uniweb: { supports: ['records'] } }
  assert.deepEqual(await applied({}, { type: 'foundation', name: 'foundation' }, had), had)
})

test('⭐ a refused blueprint says what the project is without one, and that the engine may be the older', () => {
  const [headline, meaning, engine] = blueprintRefusalLines('a level is `read` or `edit`', '1.5.2')
  assert.match(headline, /did not take blueprint\.yml: a level is `read` or `edit`$/)
  assert.match(meaning, /every type stays closed to members/)
  assert.match(engine, /this engine \(1\.5\.2\) may be from before it: uniweb engine update$/)
  assert.equal(blueprintRefusalLines('HTTP 500').length, 2, 'an engine that names no release is not called old')
})

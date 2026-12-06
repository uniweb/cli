/**
 * What `register` says when the registry refuses a version that would break its major.
 *
 * Every site that names a version of a major takes that major's newest release at its next
 * publish, so the registry refuses a release that removes or retypes what the release below it has
 * (`422`, `reason: "version_breaks_major"`, with `compared_with` and `removals`). Measured against a
 * local backend on 2026-12-06: `1.4.0` without a section type `1.1.1` has, `2.0.0` registered.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { breaksMajorLines, removalPhrases } from '../src/utils/major-refusal.js'

// The ten categories, each always present, as the impact route and the refusal give them.
const REMOVALS = {
  components: ['Timeline'],
  params: [['Hero', 'compact']],
  retyped: [{ component: 'Hero', param: 'align', from: 'select', to: 'string' }],
  option_values: [['Hero', 'align', 'center']],
  slots: [['Hero', 'footnote']],
  layouts: ['Sidebar'],
  areas: [['Main', 'footer']],
  vars: ['gap'],
  props: ['density'],
  data: [['Hero', 'links']]
}

test('each category of removals is said in the framework\'s words', () => {
  assert.deepEqual(removalPhrases(REMOVALS), [
    'section type Timeline',
    "Hero's param compact",
    "Hero's param align, a string where it was a select",
    "Hero's param align, its option center",
    "Hero's content footnote",
    'layout Sidebar',
    "Main's area footer",
    'theme variable gap',
    "the foundation's prop density",
    "Hero's data key links"
  ])
  assert.deepEqual(removalPhrases(null), [])
})

test('a category the CLI does not know yet is listed as the registry wrote it', () => {
  assert.deepEqual(removalPhrases({ components: [], presets: [['Hero', 'dark']], retyped: [{ component: 'Hero' }] }), [
    'presets: ["Hero","dark"]',
    'retyped: {"component":"Hero"}'
  ])
})

test('⭐ the refusal names what it would take from the sites on the major, and the major to register instead', () => {
  const said = breaksMajorLines({
    name: '@acme/fnd',
    version: '1.4.0',
    comparedWith: '1.1.1',
    removals: { ...REMOVALS, components: ['Extra'], params: [], retyped: [], option_values: [], slots: [], layouts: [], areas: [], vars: [], props: [], data: [] },
    newest: '2.0.0'
  })
  assert.equal(said.head, '@acme/fnd@1.4.0 was not registered: it removes or changes what 1.1.1, the newest 1.x release before it, has.')
  assert.deepEqual(said.items, ['section type Extra'])
  assert.equal(said.why, 'Every site on 1.x takes the newest 1.x release at its next publish, so a 1.x release keeps everything 1.x has.')
  // 2.0.0 is registered, and a version opening a major must be newer than every version registered.
  assert.equal(
    said.ways,
    'Keep them, or release this as a new major: set "version" to "3.0.0" in the foundation\'s package.json, then run the command again. Sites move to 3.0.0 only when they name it.'
  )
})

test('0 is a major like any other: a 0.x release that breaks goes to 1.0.0', () => {
  const said = breaksMajorLines({ name: '@acme/fnd', version: '0.4.0', comparedWith: '0.3.2', removals: { components: ['Hero'] }, newest: null })
  assert.match(said.head, /what 0\.3\.2, the newest 0\.x release before it, has\.$/)
  assert.match(said.ways, /set "version" to "1\.0\.0"/)
})

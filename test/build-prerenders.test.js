/**
 * A static build writes each page's HTML unless the site says not to, as the docs have it. ⛔ Until
 * uniweb 1.44.20 it did so only for a site that wrote `prerender: true`, which every scaffold does: a
 * site.yml written by hand gave one HTML file, and no page had an address of its own on a static host.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prerenders } from '../src/commands/build.js'

test('a site prerenders unless it says not to', () => {
  assert.equal(prerenders({}), true)
  assert.equal(prerenders({ build: { splitContent: 'auto' } }), true)
  assert.equal(prerenders({ build: { prerender: true } }), true)
  assert.equal(prerenders({ build: { prerender: false } }), false)
})

test('a flag decides over the site', () => {
  assert.equal(prerenders({ build: { prerender: false } }, { prerenderFlag: true }), true)
  assert.equal(prerenders({}, { noPrerenderFlag: true }), false)
  assert.equal(prerenders({}, { prerenderFlag: true, noPrerenderFlag: true }), false)
})

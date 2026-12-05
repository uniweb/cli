/**
 * What the CLI says of the foundation version a publish delivers.
 *
 * A publish, from either door, delivers the newest registered patch of the named version's
 * `major.minor` that changes only its code, and the named version otherwise. The backend chooses
 * and says: `delivered_foundation` in the publish reply, `publish_foundations` in the site's
 * status. The CLI reads that choice and never works it out, and the site keeps naming its version.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliveredSentence } from '../src/utils/delivered-foundation.js'
import { catalogFoundationCheck } from '../src/commands/status.js'

test('publish says when it delivered a newer patch than the site names, and only then', () => {
  assert.equal(
    deliveredSentence('@acme/fnd@1.0.0', '@acme/fnd@1.0.3'),
    'Foundation @acme/fnd@1.0.3 went live: the newest 1.0.x release that changes only code (site.yml names 1.0.0).'
  )
  assert.equal(deliveredSentence('@acme/fnd@1.0.3', '@acme/fnd@1.0.3'), null)
  // A reply that names nothing, a site that names no catalog ref, and another foundation say nothing.
  assert.equal(deliveredSentence('@acme/fnd@1.0.0', null), null)
  assert.equal(deliveredSentence('marketing-src', '@acme/fnd@1.0.3'), null)
  assert.equal(deliveredSentence('@acme/fnd@1.0.0', '@acme/other@1.0.3'), null)
})

const choice = (named, delivered) => [{ named, delivered }]

test('⭐ status reads what a publish delivers from the backend, and says what waits for site.yml', () => {
  // A newer patch is taken; a newer minor waits for site.yml to name it.
  const newer = catalogFoundationCheck({
    named: '@acme/fnd@1.0.0',
    latest: '1.1.0',
    publishFoundations: choice('@acme/fnd@1.0.0', '@acme/fnd@1.0.3'),
    live: '@acme/fnd@1.0.3'
  })
  assert.equal(newer.state, 'attention')
  assert.match(newer.summary, /newer version of the foundation \(1\.1\.0\) is registered: the site moves to it when site\.yml names it/)
  assert.deepEqual(newer.lines, ['A publish delivers 1.0.3, the newest 1.0.x release that changes only code (site.yml names 1.0.0).'])
  assert.deepEqual(newer.detail, { named: '@acme/fnd@1.0.0', delivers: '@acme/fnd@1.0.3', live: '@acme/fnd@1.0.3', latest: '1.1.0' })

  // The live site runs an older patch than a publish delivers: the next publish moves it.
  const behind = catalogFoundationCheck({
    named: '@acme/fnd@1.0.0',
    latest: '1.0.3',
    publishFoundations: choice('@acme/fnd@1.0.0', '@acme/fnd@1.0.3'),
    live: '@acme/fnd@1.0.1'
  })
  assert.equal(behind.state, 'attention')
  assert.equal(behind.summary, 'The live site runs 1.0.1 of the foundation; its next publish delivers 1.0.3.')

  // Live with the newest patch, which a publish delivers.
  const current = catalogFoundationCheck({
    named: '@acme/fnd@1.0.0',
    latest: '1.0.3',
    publishFoundations: choice('@acme/fnd@1.0.0', '@acme/fnd@1.0.3'),
    live: '@acme/fnd@1.0.3'
  })
  assert.equal(current.state, 'ok')
  assert.equal(current.summary, 'A publish delivers 1.0.3, the newest 1.0.x release that changes only code (site.yml names 1.0.0).')

  // A site that names the newest version.
  const latest = catalogFoundationCheck({
    named: '@acme/fnd@1.0.3',
    latest: '1.0.3',
    publishFoundations: choice('@acme/fnd@1.0.3', '@acme/fnd@1.0.3'),
    live: '@acme/fnd@1.0.3'
  })
  assert.equal(latest.state, 'ok')
  assert.equal(latest.summary, 'The site names the latest version of its foundation (1.0.3).')
})

test('with no choice to read, status says what is registered and nothing about what a publish does', () => {
  // A backend that reports no choice, and a version its copy of the site does not name yet.
  for (const publishFoundations of [undefined, choice('@acme/fnd@0.9.0', '@acme/fnd@0.9.4')]) {
    const check = catalogFoundationCheck({ named: '@acme/fnd@1.0.0', latest: '1.0.3', publishFoundations, live: null })
    assert.equal(check.state, 'attention')
    assert.equal(check.summary, 'A newer version of the foundation (1.0.3) is registered than the one the site names (1.0.0).')
    assert.equal(check.lines, undefined)
  }
})

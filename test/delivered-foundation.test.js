/**
 * What the CLI says of the foundation version a publish delivers.
 *
 * A publish, from either door, delivers the newest version of the named version's major whose code
 * is stored, and the named version otherwise.
 * The backend chooses and says: `delivered_foundation` in the publish reply, `publish_foundations` in
 * the site's status. The CLI reads that choice and never works it out, and the site keeps naming its
 * version.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliveredSentence } from '../src/utils/delivered-foundation.js'
import { catalogFoundationCheck } from '../src/commands/status.js'

test('publish says when it delivered a newer release of the major the site names, and only then', () => {
  assert.equal(
    deliveredSentence('@acme/fnd@1.0.0', '@acme/fnd@1.2.1'),
    'Foundation @acme/fnd@1.2.1 went live: the newest 1.x release (site.yml names 1.0.0).'
  )
  // 0 is a major like any other.
  assert.equal(
    deliveredSentence('@acme/fnd@0.3.0', '@acme/fnd@0.4.2'),
    'Foundation @acme/fnd@0.4.2 went live: the newest 0.x release (site.yml names 0.3.0).'
  )
  assert.equal(deliveredSentence('@acme/fnd@1.2.1', '@acme/fnd@1.2.1'), null)
  // A reply that names nothing, a site that names no catalog ref, and another foundation say nothing.
  assert.equal(deliveredSentence('@acme/fnd@1.0.0', null), null)
  assert.equal(deliveredSentence('marketing-src', '@acme/fnd@1.2.1'), null)
  assert.equal(deliveredSentence('@acme/fnd@1.0.0', '@acme/other@1.2.1'), null)
})

const choice = (named, delivered) => [{ named, delivered }]

test('⭐ status reads what a publish delivers from the backend, and says why a newer version is not it', () => {
  // A newer major waits for site.yml to name it.
  const major = catalogFoundationCheck({
    named: '@acme/fnd@1.0.0',
    latest: '2.0.0',
    publishFoundations: choice('@acme/fnd@1.0.0', '@acme/fnd@1.2.1'),
    live: '@acme/fnd@1.2.1'
  })
  assert.equal(major.state, 'attention')
  assert.equal(major.summary, 'A newer major of the foundation (2.0.0) is registered: the site moves to it only when site.yml names it.')
  assert.deepEqual(major.lines, ['A publish delivers 1.2.1, the newest 1.x release (site.yml names 1.0.0).'])
  assert.deepEqual(major.detail, { named: '@acme/fnd@1.0.0', delivers: '@acme/fnd@1.2.1', live: '@acme/fnd@1.2.1', latest: '2.0.0' })

  // A newer version of the major is delivered once its code is stored.
  const uploading = catalogFoundationCheck({
    named: '@acme/fnd@1.0.0',
    latest: '1.3.0',
    publishFoundations: choice('@acme/fnd@1.0.0', '@acme/fnd@1.2.1'),
    live: null
  })
  assert.equal(uploading.state, 'attention')
  assert.equal(uploading.summary, 'A publish delivers 1.3.0 once its code is stored, and 1.2.1 until then.')

  // The live site runs an older release than a publish delivers: the next publish moves it.
  const behind = catalogFoundationCheck({
    named: '@acme/fnd@1.0.0',
    latest: '1.2.1',
    publishFoundations: choice('@acme/fnd@1.0.0', '@acme/fnd@1.2.1'),
    live: '@acme/fnd@1.0.3'
  })
  assert.equal(behind.state, 'attention')
  assert.equal(behind.summary, 'The live site runs 1.0.3 of the foundation; its next publish delivers 1.2.1.')
  assert.deepEqual(behind.lines, ['A publish delivers 1.2.1, the newest 1.x release (site.yml names 1.0.0).'])

  // Live with the newest release of its major, which a publish delivers.
  const current = catalogFoundationCheck({
    named: '@acme/fnd@1.0.0',
    latest: '1.2.1',
    publishFoundations: choice('@acme/fnd@1.0.0', '@acme/fnd@1.2.1'),
    live: '@acme/fnd@1.2.1'
  })
  assert.equal(current.state, 'ok')
  assert.equal(current.summary, 'A publish delivers 1.2.1, the newest 1.x release (site.yml names 1.0.0).')

  // A site that names the newest version.
  const latest = catalogFoundationCheck({
    named: '@acme/fnd@1.2.1',
    latest: '1.2.1',
    publishFoundations: choice('@acme/fnd@1.2.1', '@acme/fnd@1.2.1'),
    live: '@acme/fnd@1.2.1'
  })
  assert.equal(latest.state, 'ok')
  assert.equal(latest.summary, 'The site names the latest version of its foundation (1.2.1).')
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

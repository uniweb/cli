/**
 * What `uniweb status` says of a foundation in the project: what the next push or publish does
 * with it, weighed as they weigh it, against its own major (`registeredFor`).
 *
 * Every release of a major reaches every site on it, and the registry orders versions within their
 * major and leaves old majors open (backend, 2026-12-06). ⛔ Until 2026-12-06 status weighed a copy
 * against the newest version of any major, and called a 1.x copy blocked once 2.0.0 was registered.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localFoundationCheck } from '../src/commands/status.js'
import { catalog } from './helpers/catalog.js'

const local = (version) => ({ dir: '/nowhere', version })
const twoMajors = { '1.4.2': 'sha256:one', '2.0.0': 'sha256:two' }

test('a newer major stops nothing; a newer version of its own major stops a push and a publish', async () => {
  const fix = await localFoundationCheck(local('1.4.3'), '@acme/base', catalog(twoMajors))
  assert.equal(fix.state, 'attention')
  assert.equal(fix.summary, "The foundation's 1.4.3 is not registered yet: the next push or publish releases it.")

  const behind = await localFoundationCheck(local('1.4.1'), '@acme/base', catalog(twoMajors))
  assert.equal(behind.state, 'blocking')
  assert.match(behind.summary, /holds foundation 1\.4\.2, newer than your 1\.4\.1/)
  assert.deepEqual(behind.blocks, ['push', 'publish'])
})

test('a version that opens a new major says other sites stay on theirs', async () => {
  const opens = await localFoundationCheck(local('3.0.0'), '@acme/base', catalog(twoMajors))
  assert.equal(opens.state, 'attention')
  assert.equal(
    opens.summary,
    "The foundation's 3.0.0 opens a new major: the next push or publish releases it, and other sites stay on theirs until they name 3.x."
  )
})

test("a version that isn't three numbers stops the push and publish that would release it", async () => {
  const labelled = await localFoundationCheck(local('2.1.0-beta.1'), '@acme/base', catalog(twoMajors))
  assert.equal(labelled.state, 'blocking')
  assert.equal(
    labelled.summary,
    "The foundation's version, 2.1.0-beta.1, is not three numbers: a push or publish stops until its package.json names one, major.minor.patch."
  )
  // Behind its major, the way on is a pull or `--bump`, which replace the version: said as that.
  const behind = await localFoundationCheck(local('2.0.0-beta.1'), '@acme/base', catalog(twoMajors))
  assert.match(behind.summary, /^The registry holds foundation 2\.0\.0, newer than your 2\.0\.0-beta\.1/)
})

test('a name the registry does not hold, and a registered version with no build to compare, say nothing', async () => {
  assert.equal(await localFoundationCheck(local('1.0.0'), '@acme/base', catalog({})), null)
  assert.equal(await localFoundationCheck(local('1.4.2'), '@acme/base', catalog(twoMajors)), null)
})

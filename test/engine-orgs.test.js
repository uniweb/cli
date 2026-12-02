/**
 * The organizations an engine on this machine holds (`src/engine/local.js`), and what `uniweb dev`
 * says when a registration is refused for one it doesn't hold (`src/engine/dev.js`). Since engine
 * 1.5.1 they are its owner's on the backend that issued it, founded at each check-in.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { engineOrgs, orgHandles } from '../src/engine/local.js'
import { scopeRefusalLines } from '../src/engine/dev.js'
import { belongsToScope } from '../src/utils/registry-orgs.js'

const INFO = { api: 'http://localhost:4100/api' }
const HELD = { account_handle: 'xiang', orgs: [{ handle: 'xiang', is_primary: true }, { handle: 'studio', is_primary: false }] }

test('⭐ read from the engine itself, with its own key', async () => {
  const asked = []
  const fetchFn = async (url, init) => (asked.push({ url, auth: init.headers.authorization }), Response.json(HELD))
  assert.deepEqual(await engineOrgs(INFO, 'cli-token', fetchFn), HELD)
  assert.deepEqual(asked, [{ url: 'http://localhost:4100/dev/orgs', auth: 'Bearer cli-token' }])
})

test('null when it can\'t be read: no key, no address, a refusal, or no answer', async () => {
  const never = async () => assert.fail('nothing is asked')
  assert.equal(await engineOrgs(INFO, null, never), null)
  assert.equal(await engineOrgs({}, 'cli-token', never), null)
  assert.equal(await engineOrgs(INFO, 'cli-token', async () => new Response('', { status: 401 })), null)
  assert.equal(await engineOrgs(INFO, 'cli-token', async () => { throw new Error('ECONNREFUSED') }), null)
})

test('the handles it names, the account\'s own first, each once', () => {
  assert.deepEqual(orgHandles(HELD), ['xiang', 'studio'])
  assert.deepEqual(orgHandles({ account_handle: '@jane', orgs: [{ handle: '@acme' }, {}] }), ['jane', 'acme'])
  assert.deepEqual(orgHandles(null), [])
})

test('⭐ a scope the engine doesn\'t hold is said in the engine\'s terms: what it holds, and what changes that', () => {
  assert.equal(belongsToScope('@proximify', HELD), false)
  assert.equal(belongsToScope('@studio', HELD), true)
  assert.deepEqual(scopeRefusalLines({ name: '@proximify/academic', scope: '@proximify', held: orgHandles(HELD) }), [
    "The engine holds no @proximify, so @proximify/academic's data schemas can't register on it. Its organizations are your account's on Uniweb, taken at each check-in: @xiang, @studio.",
    'If your account belongs to @proximify on Uniweb, restart the engine so it checks in again: uniweb engine stop, then uniweb engine start.',
    "If it doesn't, an owner of @proximify adds you there, which publishing under @proximify needs as well.",
  ])
})

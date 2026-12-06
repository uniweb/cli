/**
 * A backend that cannot be reached is not an answer, and must not read as one.
 *
 * `readFoundationLatest` folded every failure into `null` — "not registered" — so a publish
 * with the backend down announced "Releasing the foundation (not yet registered)…", failed
 * inside `register`, and ended on "Fix the foundation". Now a transport failure throws
 * `BackendUnreachableError`, and every answer the backend gives still degrades to `null`
 * as before (a refusal on another scope is explained by the release path, not here).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BackendClient, BackendUnreachableError } from '../src/backend/client.js'

const client = (fetchImpl) =>
  new BackendClient({ origin: 'http://backend.test', token: 'TKN', fetchImpl })

const down = async () => {
  throw new TypeError('fetch failed')
}

test('a backend that does not answer throws BackendUnreachableError, naming the origin', async () => {
  await assert.rejects(client(down).readFoundationLatest('@acme/site'), (err) => {
    assert.ok(err instanceof BackendUnreachableError)
    assert.match(err.message, /Could not reach the backend at http:\/\/backend\.test: fetch failed/)
    return true
  })
})

test('every answer the backend gives still reads as not found', async () => {
  for (const status of [404, 403, 500]) {
    const c = client(async () => new Response('{}', { status }))
    assert.equal(await c.readFoundationLatest('@acme/site'), null, `status ${status}`)
  }
})

test('control: a registered foundation is read as before', async () => {
  const c = client(async () => new Response(JSON.stringify({ version: '1.2.0', digest: 'sha256:x' }), { status: 200 }))
  const got = await c.readFoundationLatest('@acme/site')
  assert.equal(got.latest_version, '1.2.0')
  assert.equal(got.digest, 'sha256:x')
})

test('an error that is not a transport failure is not mistaken for one', async () => {
  const c = client(async () => {
    throw new TypeError('something else')
  })
  assert.equal(await c.readFoundationLatest('@acme/site'), null)
})

test("a major's read: its route, the reply as backend gives it, null on any other answer, and a throw when nothing answers", async () => {
  const asked = []
  const reply = { major: 1, newest_release: { version: '1.1.0', digest: 'sha256:1.1.0' }, newest: { version: '1.2.0-rc.1', digest: 'sha256:1.2.0-rc.1' } }
  const c = client(async (url) => (asked.push(String(url)), new Response(JSON.stringify(reply), { status: 200 })))
  assert.deepEqual(await c.readFoundationMajor('@acme/site', 1), reply)
  assert.match(asked[0], /\/dev\/registry\/acme\/site\/major\/1$/)
  // A major with no version is the major alone; a backend without the route answers 404.
  assert.deepEqual(await client(async () => new Response('{"major":3}', { status: 200 })).readFoundationMajor('@acme/site', 3), { major: 3 })
  for (const status of [404, 400, 500]) {
    assert.equal(await client(async () => new Response('{}', { status })).readFoundationMajor('@acme/site', 1), null, `status ${status}`)
  }
  // A reply about another major is not this one's.
  assert.equal(await client(async () => new Response('{"major":2}', { status: 200 })).readFoundationMajor('@acme/site', 1), null)
  await assert.rejects(client(down).readFoundationMajor('@acme/site', 1), BackendUnreachableError)
})

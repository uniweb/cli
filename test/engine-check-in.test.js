/**
 * The engine's check-in, the CLI's half (`src/engine/check-in.js`): the token setup asks for and
 * writes before the first start, and what `engine.json` says of whether the engine serves.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CHECK_IN_FILE, engineStanding, makeCheckIn } from '../src/engine/check-in.js'

const ORIGIN = 'https://backend.example'

/** A client that answers the token request with `status` and `body`, and keeps what it was asked. */
function clientAnswering(status, body, calls = []) {
  return {
    origin: ORIGIN,
    request: async (path, opts) => {
      calls.push({ path, opts })
      if (status instanceof Error) throw status
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
    },
  }
}

function withFolder(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'uw-check-in-'))
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }))
}

test('⭐ setup asks for the token with a POST and no body, and writes the answer as it came, mode 600', () =>
  withFolder(async (dir) => {
    const answer = '{ "check_in": "https://backend.example/engine/check-in", "token": "t0k", "lease_until": "2026-12-15T04:00:00Z" }'
    const calls = []
    assert.deepEqual(await makeCheckIn(dir, clientAnswering(201, answer, calls)), { made: true })
    assert.deepEqual(calls, [{ path: '/dev/engine/token', opts: { method: 'POST' } }])
    const file = join(dir, CHECK_IN_FILE)
    assert.equal(readFileSync(file, 'utf8'), answer, 'verbatim, its spacing included')
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }))

test('⭐ one token per engine: a folder that holds one keeps it, and nothing is asked', () =>
  withFolder(async (dir) => {
    writeFileSync(join(dir, CHECK_IN_FILE), '{"token":"first"}')
    const calls = []
    assert.deepEqual(await makeCheckIn(dir, clientAnswering(201, { token: 'second' }, calls)), { kept: true })
    assert.equal(calls.length, 0)
    assert.equal(readFileSync(join(dir, CHECK_IN_FILE), 'utf8'), '{"token":"first"}')
  }))

test('⚖️ a backend that offers no engine (404) gives none, and setup goes on: the engine says whether it needs one', () =>
  withFolder(async (dir) => {
    const out = await makeCheckIn(dir, clientAnswering(404, { error: 'not found' }))
    assert.match(out.none, /^https:\/\/backend\.example gives no engine check-in, so this one has none\.$/)
    assert.equal(existsSync(join(dir, CHECK_IN_FILE)), false)
  }))

test('⛔ a refusal is shown as the backend sent it, and writes nothing', async () => {
  const cases = [
    [403, { reason: 'engine_licence_not_accepted', detail: 'Accept the licence first.', accept_url: 'https://backend.example/engine' }, { refused: 'Accept the licence first.', accept: 'https://backend.example/engine', licence: true }],
    [403, { reason: 'engine_elsewhere', detail: 'Not offered to this account.' }, { refused: "https://backend.example refused the engine's check-in: HTTP 403, Not offered to this account." }],
  ]
  for (const [status, body, expected] of cases) {
    await withFolder(async (dir) => {
      assert.deepEqual(await makeCheckIn(dir, clientAnswering(status, body)), expected)
      assert.equal(existsSync(join(dir, CHECK_IN_FILE)), false)
    })
  }
  await withFolder(async (dir) => {
    assert.match((await makeCheckIn(dir, clientAnswering(401, {}))).refused, /not accepted\. Sign in again: uniweb login/)
    assert.match((await makeCheckIn(dir, clientAnswering(500, { detail: 'boom' }))).refused, /refused the engine's check-in: HTTP 500, boom/)
    assert.match((await makeCheckIn(dir, clientAnswering(new Error('getaddrinfo ENOTFOUND')))).refused, /could not be asked of https:\/\/backend\.example: getaddrinfo ENOTFOUND/)
    assert.match((await makeCheckIn(dir, clientAnswering(201, { lease_until: 'x' }))).refused, /without a token/)
    assert.equal(existsSync(join(dir, CHECK_IN_FILE)), false)
  })
})

test('⭐ an engine with no `refused` serves; a newer release offered is a notice, never an update', () => {
  assert.deepEqual(engineStanding({ version: '1.6.0' }, 'club'), { serving: true, refusal: null, notice: null })
  assert.equal(engineStanding({ version: '1.6.0', latest: '1.7.0' }, 'club').notice, 'Engine release 1.7.0 is offered; club runs 1.6.0. To move to it: uniweb engine update club')
  // What follows a `+` is ignored, and an engine that names no release is older than every one.
  assert.equal(engineStanding({ version: '1.7.0+12.abc12345', latest: '1.7.0' }, 'club').notice, null)
  assert.equal(engineStanding({ version: '1.8.0', latest: '1.7.0' }, 'club').notice, null)
  assert.equal(engineStanding({ version: '0.0.0+5312.0f1a7916', latest: '1.6.0' }, 'club').notice, 'Engine release 1.6.0 is offered; club runs 0.0.0+5312.0f1a7916. To move to it: uniweb engine update club')
  assert.equal(engineStanding({ latest: '1.6.0' }, 'club').notice, 'Engine release 1.6.0 is offered. To move to it: uniweb engine update club')
  assert.equal(engineStanding({ version: '1.6.0', latest: 'next' }, 'club').notice, null)
  assert.deepEqual(engineStanding(null, 'club'), { serving: true, refusal: null, notice: null })
})

test('⛔ an engine that serves nothing says why, as it sent it, and what to do', () => {
  const licence = engineStanding({ version: '1.6.0', refused: { reason: 'engine_licence_not_accepted', detail: 'The licence changed.', accept_url: 'https://backend.example/engine' } }, 'club')
  assert.equal(licence.serving, false)
  assert.equal(licence.refusal[0], 'The engine club serves nothing: The licence changed. (engine_licence_not_accepted)')
  assert.equal(licence.refusal[1], 'Accept the licence here: https://backend.example/engine. Then: uniweb engine stop club, then uniweb engine start club')

  const lapsed = engineStanding({ refused: { reason: 'engine_lease_lapsed', detail: 'No check-in went through.', lease_until: '2026-12-15T04:00:00Z' } }, 'club')
  assert.match(lapsed.refusal[1], /^Its lease ended 2026-12-15T04:00:00Z\. It checks in again when it starts with this machine online: uniweb engine stop club, then uniweb engine start club$/)

  // Each that a new release or a new token puts right names `uniweb engine update`, which keeps the data.
  for (const reason of ['engine_check_in_missing', 'engine_token_refused']) {
    const s = engineStanding({ refused: { reason, detail: 'd' } }, 'club')
    assert.equal(s.serving, false)
    assert.match(s.refusal.at(-1), /: uniweb engine update club$/, reason)
  }
  // A release that is withdrawn or not listed: the release offered to move to, by name…
  for (const reason of ['engine_release_not_listed', 'engine_release_withdrawn']) {
    const s = engineStanding({ version: '1.5.1', latest: '1.5.2', refused: { reason, detail: 'd' } }, 'club')
    assert.equal(s.refusal.at(-1), 'Move it to release 1.5.2, the one its backend offers now: uniweb engine update club', reason)
  }
  // …or, with none offered (a backend whose newest release was withdrawn offers none since 1.5.2), nothing to move to yet.
  const waiting = engineStanding({ version: '1.5.2', refused: { reason: 'engine_release_withdrawn', detail: 'd' } }, 'club')
  assert.equal(waiting.serving, false)
  assert.equal(waiting.notice, null)
  assert.equal(waiting.refusal.at(-1), 'Its backend offers no release to move to yet. Once it offers one, uniweb engine status names it, and uniweb engine update club moves the engine to it.')
  // A reason the CLI has no step for is shown as sent, alone.
  assert.deepEqual(engineStanding({ refused: { reason: 'engine_suspended', detail: 'Suspended for now.' } }, 'club').refusal, [
    'The engine club serves nothing: Suspended for now. (engine_suspended)',
  ])
})

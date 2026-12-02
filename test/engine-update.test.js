/**
 * `uniweb engine update [<name>]` (`src/engine/update.js`): an engine on this machine moved to the
 * release its backend offers, its data kept when the release opens it, nothing changed until the
 * checks pass. The container is a fake here: what reaches it is recorded, in order.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runVerb, tmp } from './helpers/run-verb.js'
import { compareVersions, opensDataOf, updateEngine } from '../src/engine/update.js'

const ORIGIN = 'https://backend.example'
const OFFER = { version: '1.5.0', cli: '1.41.2', data: { from: '1.1.0' }, files: [] }

/** A backend answering the offer, the token and the licence, keeping what it was asked. */
function backend({ offer = OFFER, token = () => Response.json({ check_in: `${ORIGIN}/engine/check-in`, token: 'new-token', lease_until: '2026-12-15T00:00:00Z' }, { status: 201 }), licenceAccepted = true } = {}) {
  const calls = []
  return {
    calls,
    client: {
      origin: ORIGIN,
      request: async (path, opts = {}) => {
        calls.push(`${opts.method || 'GET'} ${path}`)
        if (path === '/dev/engine') {
          if (offer === null) return new Response('', { status: 404 })
          return licenceAccepted ? Response.json(offer) : Response.json({ reason: 'engine_licence_not_accepted', detail: 'Accept it first.' }, { status: 403 })
        }
        if (path === '/dev/engine/token') return token()
        if (path === '/dev/engine/licence') return Response.json({ licence: { version: '1', text: 'The licence.' }, accepted_version: null, eligible: false })
        return new Response('', { status: 404 })
      },
    },
  }
}

/** An engine's folder and a fake container for it. */
function engine({ version = '1.1.0', refused = null, checkIn = true, running = false, startsAs = null, serves = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'uw-engine-update-'))
  if (checkIn) writeFileSync(join(dir, 'check-in.json'), '{"token":"old-token"}')
  writeFileSync(join(dir, 'registered.json'), '{}')
  const state = { events: [], asked: [], running, info: { version, ...(refused ? { refused } : {}) } }
  const ops = {
    problem: () => null,
    running: () => state.running,
    stop: async () => (state.events.push('stop'), (state.running = false), true),
    wipe: async () => (state.events.push('wipe'), true),
    start: async () => {
      state.events.push('start')
      state.running = true
      state.info = serves ? { version: startsAs ?? OFFER.version } : { version: startsAs ?? OFFER.version, refused: { reason: 'engine_lease_lapsed', detail: 'No check-in went through.' } }
      return true
    },
    readInfo: () => state.info,
    getFiles: async () => (state.events.push('files'), 0),
    cliVersion: '1.41.6',
    interactive: false,
    ask: async (q) => (state.asked.push(q), state.answer),
  }
  return { dir, state, ops, done: () => rmSync(dir, { recursive: true, force: true }) }
}

async function update(e, b, args = [], extra = {}) {
  return runVerb(tmp('uw-update-run-'), () => updateEngine({ name: 'club', dir: e.dir, args, deps: { ...e.ops, client: b.client, ...extra } }), args, {})
}

test('versions compare by release, what follows a + or - aside; one naming no release is older than all', () => {
  assert.equal(compareVersions('1.5.0', '1.1.0'), 1)
  assert.equal(compareVersions('1.5.0+12.abc', '1.5.0'), 0)
  assert.equal(compareVersions('0.0.0+5312.0f1a7916', '1.1.0'), -1)
  assert.equal(compareVersions(undefined, '1.1.0'), -1)
  assert.equal(opensDataOf('1.1.0', '1.1.0'), true)
  assert.equal(opensDataOf('1.0.9', '1.1.0'), false)
  assert.equal(opensDataOf(null, '1.1.0'), false, 'an engine naming no release')
  assert.equal(opensDataOf(null, undefined), true, 'a release naming no data.from')
})

test('⭐ an engine on the release offered is up to date, and nothing is touched', async () => {
  const e = engine({ version: '1.5.0' })
  try {
    const r = await update(e, backend())
    assert.equal(r.exitCode, 0, r.output)
    assert.match(r.output, /club is on the release offered, 1\.5\.0\./)
    assert.deepEqual(e.state.events, [])
  } finally {
    e.done()
  }
})

test('⛔ a release needing a newer CLI is refused before anything changes', async () => {
  const e = engine()
  try {
    const r = await update(e, backend({ offer: { ...OFFER, cli: '1.42.0' } }))
    assert.equal(r.exitCode, 1)
    assert.match(r.output, /Release 1\.5\.0 needs uniweb 1\.42\.0 or later, and this is 1\.41\.6\./)
    assert.match(r.output, /npx uniweb@latest update --yes, then: uniweb engine update club/)
    assert.deepEqual(e.state.events, [])
  } finally {
    e.done()
  }
})

test('⭐ a release that opens the engine\'s data: files, then a start on the same data; stopped again as it was', async () => {
  const e = engine({ version: '1.1.0', running: false })
  try {
    const r = await update(e, backend())
    assert.equal(r.exitCode, 0, r.output)
    assert.deepEqual(e.state.events, ['files', 'start', 'stop'])
    assert.match(r.output, /club is on 1\.5\.0, its data kept\. It is stopped again, as it was\./)
    assert.ok(existsSync(join(e.dir, 'registered.json')), 'the registrations stand with the data')
  } finally {
    e.done()
  }
  const running = engine({ version: '1.1.0', running: true })
  try {
    const r = await update(running, backend())
    assert.equal(r.exitCode, 0, r.output)
    assert.deepEqual(running.state.events, ['files', 'stop', 'start'], 'left running, as it was')
  } finally {
    running.done()
  }
})

test('⛔ a release that can\'t open the data: unattended, nothing changes without --yes; with it, the data is wiped', async () => {
  const e = engine({ version: '0.0.0+5312.0f1a7916' })
  try {
    let r = await update(e, backend())
    assert.equal(r.exitCode, 2)
    assert.match(r.output, /club runs 0\.0\.0\+5312\.0f1a7916, and release 1\.5\.0 opens data from 1\.1\.0 on, so updating wipes its members, entries and settings\. Nothing has changed\./)
    assert.match(r.output, /To go ahead: uniweb engine update club --yes/)
    assert.deepEqual(e.state.events, [])
    r = await update(e, backend(), ['--yes'])
    assert.equal(r.exitCode, 0, r.output)
    assert.deepEqual(e.state.events, ['files', 'wipe', 'start', 'stop'])
    assert.ok(!existsSync(join(e.dir, 'registered.json')), 'what uniweb dev registered went with the data')
    assert.match(r.output, /club is on 1\.5\.0, started over/)
  } finally {
    e.done()
  }
})

test('at a terminal, a wipe is asked: a no leaves it as it was, a yes goes ahead', async () => {
  const e = engine({ version: null })
  try {
    e.state.answer = false
    let r = await update(e, backend(), [], { interactive: true })
    assert.equal(r.exitCode, 0, r.output)
    assert.deepEqual(e.state.asked, ['Update club to 1.5.0, wiping its data?'])
    assert.deepEqual(e.state.events, [])
    e.state.answer = true
    r = await update(e, backend(), [], { interactive: true })
    assert.equal(r.exitCode, 0, r.output)
    assert.deepEqual(e.state.events, ['files', 'wipe', 'start', 'stop'])
  } finally {
    e.done()
  }
})

test('⭐ an engine with no check-in gets one before its files, from the backend the CLI is signed in to', async () => {
  const e = engine({ version: '1.1.0', checkIn: false })
  const b = backend()
  try {
    const r = await update(e, b)
    assert.equal(r.exitCode, 0, r.output)
    assert.deepEqual(b.calls, ['GET /dev/engine', 'POST /dev/engine/token'])
    assert.match(readFileSync(join(e.dir, 'check-in.json'), 'utf8'), /new-token/)
    assert.deepEqual(e.state.events, ['files', 'start', 'stop'])
  } finally {
    e.done()
  }
})

test('⭐ a token its backend refused is replaced; if no new one comes, the old file is put back', async () => {
  const refused = { reason: 'engine_token_refused', detail: 'The backend no longer takes this token.' }
  const e = engine({ version: '1.5.0', refused })
  try {
    const r = await update(e, backend())
    assert.equal(r.exitCode, 0, r.output)
    assert.match(readFileSync(join(e.dir, 'check-in.json'), 'utf8'), /new-token/)
    assert.ok(!existsSync(join(e.dir, 'check-in.json.refused')))
  } finally {
    e.done()
  }
  const f = engine({ version: '1.5.0', refused })
  try {
    const r = await update(f, backend({ token: () => Response.json({ detail: 'down' }, { status: 500 }) }))
    assert.equal(r.exitCode, 1)
    assert.match(readFileSync(join(f.dir, 'check-in.json'), 'utf8'), /old-token/, 'put back')
    assert.deepEqual(f.state.events, [], 'nothing downloaded or restarted')
  } finally {
    f.done()
  }
})

test('⛔ a licence not yet accepted: unattended, nothing is accepted or changed, and the person is told how', async () => {
  const e = engine()
  try {
    const r = await update(e, backend({ licenceAccepted: false }))
    assert.equal(r.exitCode, 1)
    assert.match(r.output, /With their yes: uniweb engine licence --accept 1/)
    assert.match(r.output, /Then: uniweb engine update club/)
    assert.deepEqual(e.state.events, [])
  } finally {
    e.done()
  }
})

test('⛔ no release offered, as after a withdrawn one: nothing changes, and a withdrawn engine waits for a newer release', async () => {
  const withdrawn = { reason: 'engine_release_withdrawn', detail: 'This release was withdrawn.' }
  const e = engine({ version: '1.5.2', refused: withdrawn })
  try {
    const r = await update(e, backend({ offer: null }))
    assert.equal(r.exitCode, 1)
    assert.match(r.output, /https:\/\/backend\.example offers no engine release now\./)
    assert.match(r.output, /club runs 1\.5\.2, which was withdrawn, so it serves nothing until a newer one is offered\. Once one is, uniweb engine status names it, and this moves the engine to it: uniweb engine update club/)
    assert.deepEqual(e.state.events, [])
  } finally {
    e.done()
  }
  const plain = engine({ version: '1.5.2' })
  try {
    const r = await update(plain, backend({ offer: null }))
    assert.equal(r.exitCode, 1)
    assert.match(r.output, /offers no engine release now\./)
    assert.doesNotMatch(r.output, /withdrawn/)
  } finally {
    plain.done()
  }
})

test('an engine that serves nothing once restarted says why, and is stopped again if it was', async () => {
  const e = engine({ version: '1.1.0', serves: false })
  try {
    const r = await update(e, backend())
    assert.equal(r.exitCode, 1)
    assert.match(r.output, /The engine club serves nothing: No check-in went through\. \(engine_lease_lapsed\)/)
    assert.deepEqual(e.state.events, ['files', 'start', 'stop'])
  } finally {
    e.done()
  }
})

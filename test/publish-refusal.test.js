/**
 * A publish the backend refused for anything but payment (`src/backend/publish-refusal.js`): its own
 * sentence, how to go on, and what the publish had already changed in what the site pays for.
 *
 * `publish` cannot be driven to its report in-process (see live-address.test.js), so the reading is
 * tested here and the printing is read off the source.
 *
 * Run: `node --test test/publish-refusal.test.js`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { NOTHING_LIVE, askWhileBackendStarts, readPublishRefusal } from '../src/backend/publish-refusal.js'
import { readPaymentRefusal, settleRefusal } from '../src/backend/payment-handoff.js'

const STARTING = "this site's own backend is being started, which takes about a minute"
const CHARGE = 'confirmed — hosting: add App Services, $12.50 now, then $25.00/month, on Visa ••4242'
const problem = (status, more) => JSON.stringify({ status, title: 'Conflict', ...more })
const printed = (r) => [r.headline, ...r.lines, ...r.applied, r.stands ?? ''].join('\n')

test('⭐ the backend’s sentence is the headline, and the raw document is never shown', () => {
  const r = readPublishRefusal({
    status: 409,
    statusText: 'Conflict',
    body: problem(409, { detail: STARTING, reason: 'backend_starting', state: 'provisioning' })
  })
  assert.equal(r.headline, STARTING)
  assert.deepEqual(r.lines, [NOTHING_LIVE, 'Once that is settled, run `uniweb publish` again.'])
  assert.deepEqual(r.applied, [])
  assert.equal(r.stands, null)
  assert.doesNotMatch(printed(r), /"reason"|provisioning|HTTP 409/)
})

test('⭐ what it had already changed in what the site pays for is said: no later publish mentions it', () => {
  const one = readPublishRefusal({ status: 409, body: problem(409, { detail: STARTING, reason: 'backend_starting', applied: [CHARGE] }) })
  assert.deepEqual(one.applied, [CHARGE])
  assert.match(one.stands, /^That change .* stands: the next publish doesn't ask for it again\.$/)
  const two = readPublishRefusal({ status: 409, body: problem(409, { detail: STARTING, reason: 'sandbox_not_cleared', applied: [CHARGE, 'confirmed — hosting: add French'] }) })
  assert.equal(two.applied.length, 2)
  assert.match(two.stands, /^Those changes .* stand: the next publish doesn't ask for them again\.$/)
})

test('only sentences are shown as changes', () => {
  for (const applied of ['not a list', [], ['', ' ', 7, null], undefined]) {
    const r = readPublishRefusal({ status: 409, body: problem(409, { detail: STARTING, applied }) })
    assert.deepEqual(r.applied, [], JSON.stringify(applied))
    assert.equal(r.stands, null)
  }
})

test('the set of reasons is open: one this CLI has never heard of, or none, is shown the same way', () => {
  for (const reason of ['backend_upgrading', 'named_next_year', undefined]) {
    assert.equal(readPublishRefusal({ status: 409, body: problem(409, { detail: STARTING, reason }) }).headline, STARTING, String(reason))
  }
})

test('⛔ a 403 that says why is not the credentials: an account that may not settle what the site pays for', () => {
  const r = readPublishRefusal({
    status: 403,
    statusText: 'Forbidden',
    body: problem(403, { detail: 'an administrator of this site settles what it pays for', reason: 'publish_needs_admin' })
  })
  assert.equal(r.headline, 'an administrator of this site settles what it pays for')
  assert.doesNotMatch(printed(r), /Credentials|uniweb login/)
})

test('CONTROL — a 401, and a 403 that says nothing, are still the credentials', () => {
  for (const [status, statusText, body] of [[401, 'Unauthorized', problem(401, { detail: 'the session ended' })], [401, 'Unauthorized', ''], [403, 'Forbidden', ''], [403, 'Forbidden', problem(403, {})]]) {
    const r = readPublishRefusal({ status, statusText, body })
    assert.equal(r.headline, `Publish rejected: HTTP ${status} ${statusText}`)
    assert.match(r.lines[0], /Credentials weren't accepted/)
  }
  assert.equal(readPublishRefusal({ status: 401, body: problem(401, { detail: 'the session ended' }) }).lines[1], 'the session ended')
})

test('⛔ a backend that failed is not said to have published nothing: it hasn’t told', () => {
  const r = readPublishRefusal({ status: 503, statusText: 'Service Unavailable', body: problem(503, { detail: 'busy: run it again' }) })
  assert.equal(r.headline, 'Publish rejected: HTTP 503 Service Unavailable')
  assert.deepEqual(r.lines, ['busy: run it again'])
})

test('an answer that is no problem document is shown as it came, cut', () => {
  const page = `<html>${'x'.repeat(2000)}</html>`
  const r = readPublishRefusal({ status: 502, statusText: 'Bad Gateway', body: page })
  assert.equal(r.headline, 'Publish rejected: HTTP 502 Bad Gateway')
  assert.deepEqual(r.lines, [page.slice(0, 800)])
  for (const body of ['', 'null', '[]', '"text"']) assert.doesNotThrow(() => readPublishRefusal({ status: 409, body }))
  assert.equal(readPublishRefusal({ status: 409 }).headline, 'Publish rejected: HTTP 409', 'no status text, no trailing space')
})

test('⭐ a change confirmed at the terminal, then a publish held back: both are said', async () => {
  const offer = { prompt: 'Confirm and publish?', token: 't', reduction: false }
  const verdict = readPaymentRefusal({
    status: 402,
    contentType: 'application/problem+json',
    body: JSON.stringify({ status: 402, detail: 'owed', reason: 'pending_request', confirm: offer })
  })
  const held = new Response(problem(409, { detail: STARTING, reason: 'backend_starting', applied: [CHARGE] }), {
    status: 409,
    headers: { 'content-type': 'application/problem+json' }
  })
  const quiet = { ok() {}, info() {}, warn() {}, err() {}, dim() {} }
  const settled = await settleRefusal({ verdict, say: quiet, interactive: true, ask: async (_q, options) => options[0], republish: async () => held })
  const r = readPublishRefusal({ status: settled.response.status, body: settled.body })
  assert.equal(r.headline, STARTING)
  assert.deepEqual(r.applied, [CHARGE])
})

// ─── The site's own backend isn't running yet: asked for again ───────────────

const answer = (status, more) =>
  new Response(problem(status, more), { status, headers: { 'content-type': 'application/problem+json' } })
const starting = (more) => answer(409, { detail: STARTING, reason: 'backend_starting', state: 'provisioning', ...more })
const live = () => new Response(JSON.stringify({ status: 'delivered' }), { status: 200 })

/** Publish against `answers`, each `[response, seconds the door holds it]`, on a clock of its own. */
async function publishAgainst(...answers) {
  let clock = 0
  const lines = []
  const say = Object.fromEntries(['ok', 'info', 'warn', 'err', 'dim'].map((k) => [k, (m) => lines.push(m)]))
  let asked = 0
  const publish = async () => {
    const next = answers[Math.min(asked++, answers.length - 1)]
    const [make, held = 0] = Array.isArray(next) ? next : [next]
    clock += held * 1000
    return make()
  }
  const response = await publish()
  const began = clock
  const body = response.ok ? '' : await response.text()
  const last = await askWhileBackendStarts({ response, body, publish, say, now: () => clock, sleep: async (ms) => void (clock += ms) })
  return { ...last, lines, asked, waited: (clock - began) / 1000 }
}

test('⭐ it goes live by itself once the backend runs, and says once what it waits for', async () => {
  const out = await publishAgainst([starting, 30], [starting, 30], [live, 10])
  assert.equal(out.response.status, 200)
  assert.equal(out.asked, 3)
  assert.equal(out.lines.length, 2)
  assert.match(out.lines[0], /own backend isn't running yet/)
})

test('⭐ what it changed in what the site pays for is said before the wait, once, and holds if it runs out of time', async () => {
  const paid = () => starting({ applied: [CHARGE] })
  const through = await publishAgainst(paid, starting, live)
  assert.equal(through.lines[0], CHARGE)
  assert.equal(through.lines.filter((l) => l === CHARGE).length, 1)

  const late = await publishAgainst(paid, starting)
  const r = readPublishRefusal({ status: late.response.status, body: late.body, said: late.said })
  assert.deepEqual(r.applied, [], 'not said twice')
  assert.match(r.stands, /^That change .* stands/)
})

test('⭐ it waits three minutes at most, held by the door or answered at once, then says it as a refusal', async () => {
  for (const [held, least] of [[30, 150], [0, 177]]) {
    const out = await publishAgainst([starting, held])
    assert.equal(out.response.status, 409)
    assert.ok(out.waited <= 180 && out.waited >= least, `held ${held}: waited ${out.waited}`)
    assert.equal(readPublishRefusal({ status: 409, body: out.body, said: out.said }).headline, STARTING)
  }
})

test('⛔ nothing else is asked for again, at first or after a wait', async () => {
  const others = {
    'another reason': () => answer(409, { detail: STARTING, reason: 'sandbox_not_cleared' }),
    'no reason': () => answer(409, { detail: STARTING }),
    'owed': () => answer(402, { detail: 'owed', reason: 'pending_request' }),
    'no document': () => new Response('<html>', { status: 409 }),
    'a backend that failed': () => answer(503, { detail: 'busy', reason: 'backend_starting' }),
  }
  for (const [name, make] of Object.entries(others)) {
    const first = await publishAgainst(make)
    assert.equal(first.asked, 1, name)
    assert.deepEqual(first.lines, [], name)
    const later = await publishAgainst(starting, make)
    assert.equal(later.asked, 2, name)
    assert.equal(later.response.status, make().status, name)
    assert.equal(later.body, await make().text(), name)
  }
})

test('a request that fails while it waits reaches the caller', async () => {
  const broken = () => Promise.reject(new Error('socket hang up'))
  await assert.rejects(publishAgainst(starting, broken), /socket hang up/)
})

test('⭐ publish asks again after a change confirmed at the terminal too, and without the confirmation', () => {
  const src = readFileSync(new URL('../src/commands/publish.js', import.meta.url), 'utf8')
  const settled = src.indexOf('await settleRefusal(')
  const again = src.indexOf('await askWhileBackendStarts(')
  const report = src.indexOf('const refused = readPublishRefusal(')
  assert.ok(settled > 0 && settled < again && again < report)
  assert.match(src.slice(again, report), /publish: \(\) => goLive\(\),/)
  assert.match(src.slice(report, report + 200), /\bsaid\b/)
})

test('publish prints it, and stops', () => {
  const src = readFileSync(new URL('../src/commands/publish.js', import.meta.url), 'utf8')
  const at = src.indexOf('const refused = readPublishRefusal(')
  assert.ok(at > 0)
  const block = src.slice(at, src.indexOf('return { exitCode: 1 }', at))
  assert.match(block, /say\.err\(refused\.headline\)/)
  assert.match(block, /for \(const line of refused\.lines\) say\.dim\(line\)/)
  assert.match(block, /for \(const line of refused\.applied\) say\.info\(line\)/)
  assert.match(block, /if \(refused\.stands\) say\.dim\(refused\.stands\)/)
})

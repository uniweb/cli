/**
 * A 409 from `register` is not always the duplicate-version rejection a resume expects.
 *
 * Re-running `register` after a partial code delivery hits the duplicate rejection — a 409
 * naming the `version` it refused — and resumes the delivery. ⛔ Until 2026-09-26 EVERY 409 was
 * read that way: a data schema changed where the backend holds records of it is refused with a
 * 409 too (`reason: "destructive_republish"`), and register said "already registered — resuming
 * code delivery", then failed with a 404 for a version that was never registered — the refusal's
 * own sentence, which names the way out, never shown. Until 2026-12-29 one that names a type the
 * foundation declares, with that type's version, was read the same way.
 *
 * Run: `pnpm test` or `node --test test/`
 */

import { runVerb, tmp } from './helpers/run-verb.js' // before the verb — see the helper
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'

const ORIGIN = 'http://registry.test'
const ENV = { UNIWEB_SERVER: ORIGIN, UNIWEB_TOKEN: 'test-token' }

// A built foundation register submits as it stands (its dist/ newer than its source, so no rebuild).
function foundation(dataSchemas = {}) {
  const dir = tmp('uw-reg-409-')
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'src', version: '0.1.0', main: '_entry.generated.js' }))
  writeFileSync(join(dir, 'main.js'), "export default { name: '@std/marketing' }\n")
  mkdirSync(join(dir, 'dist', 'meta'), { recursive: true })
  writeFileSync(join(dir, 'dist', 'entry.js'), 'export default {}\n')
  writeFileSync(join(dir, 'dist', 'entry-ssr.js'), 'export default {}\n')
  writeFileSync(join(dir, 'dist', 'meta', 'schema.json'), JSON.stringify({ _self: { name: '@std/marketing', version: '0.1.0' }, dataSchemas }))
  const past = Date.now() / 1000 - 3600
  for (const f of ['package.json', 'main.js']) utimesSync(join(dir, f), past, past)
  const future = Date.now() / 1000 + 3600
  for (const f of ['entry.js', 'entry-ssr.js', 'meta/schema.json']) utimesSync(join(dir, 'dist', f), future, future)
  return dir
}

const json = (body, status) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/problem+json' } })

// The registry answers the submit with `answer`; a code-delivery plan, if one is asked for, is recorded and refused.
async function register(answer, dataSchemas) {
  const planned = []
  const respond = async (url, init) => {
    if (url === `${ORIGIN}/dev/registry/register`) return json(answer, answer.status)
    if (url === `${ORIGIN}/dev/registry/code-uploads`) {
      planned.push(JSON.parse(init.body).name)
      return json({ detail: 'stopped by the test', code: 'test_stop' }, 409)
    }
  }
  const { register } = await import('../src/commands/register.js')
  const run = await runVerb(foundation(dataSchemas), register, [], { env: ENV, respond })
  return { ...run, planned }
}

test('⭐ a 409 that names a reason is a refusal: said in its own words, and no code is delivered', async () => {
  const run = await register({
    status: 409,
    title: 'Conflict',
    detail: 'data-schema `@std/member` cannot be republished: publish the new shape under a new name (`@std/member-v2`) instead.',
    reason: 'destructive_republish',
    name: '@std/member',
  })
  assert.deepEqual(run.planned, [], run.output)
  assert.doesNotMatch(run.output, /resuming code delivery/)
  assert.match(run.output, /publish the new shape under a new name/)
  assert.match(run.output, /destructive_republish/)
  assert.equal(run.exitCode, 1, run.output)
})

test('CONTROL: the duplicate-version 409 — it names the version — still resumes the delivery', async () => {
  const run = await register({ status: 409, title: 'Conflict', detail: 'version exists', name: '@std/marketing', version: '0.1.0' })
  assert.match(run.output, /resuming code delivery/)
  assert.deepEqual(run.planned, ['@std/marketing'], run.output)
})

// As a backend answered on 2026-12-29: an org's name comes without its scope, a type's and a foundation's alike.
const taken = (name, version) => ({
  status: 409,
  title: 'Conflict',
  detail: `unit 2 package ${name}@${version} is already registered (immutable)`,
  unit_id: '2',
  name,
  version,
})
const MEMBER = { '@/member': { name: 'member', fields: { name: { type: 'string' } } } }

test('⭐ a 409 that names a type the foundation declares is about that type: no code is delivered, and it says to run again', async () => {
  for (const name of ['member', '@std/member']) {
    const run = await register(taken(name, '2'), MEMBER)
    assert.deepEqual(run.planned, [], run.output)
    assert.doesNotMatch(run.output, /resuming code delivery/)
    assert.match(run.output, /Someone registered @std\/member at the same moment\. Run the command again/)
    assert.equal(run.exitCode, 1, run.output)
  }
})

test('a package of data schemas alone is told the same', async () => {
  const dir = tmp('uw-reg-409-types-')
  mkdirSync(join(dir, 'schemas'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'types', uniweb: { scope: '@std' } }))
  writeFileSync(join(dir, 'schemas', 'member.yml'), 'name: member\nfields:\n  name: { type: string }\n')
  const respond = async (url) => (url === `${ORIGIN}/dev/registry/register` ? json(taken('member', '2'), 409) : undefined)
  const { register } = await import('../src/commands/register.js')
  const run = await runVerb(dir, register, [], { env: ENV, respond })
  assert.match(run.output, /Someone registered @std\/member at the same moment\. Run the command again/)
  assert.equal(run.exitCode, 1, run.output)
})

test('CONTROL: with types of its own, the 409 that names the foundation still resumes the delivery', async () => {
  for (const name of ['marketing', '@std/marketing']) {
    const run = await register(taken(name, '0.1.0'), MEMBER)
    assert.match(run.output, /resuming code delivery/)
    assert.doesNotMatch(run.output, /at the same moment/)
    assert.deepEqual(run.planned, ['@std/marketing'], run.output)
  }
})

test('a registry that is busy has rejected nothing: its own sentence is said, and the command fails', async () => {
  const run = await register({ status: 503, title: 'Busy', detail: 'Another registration of these names is running.' })
  assert.deepEqual(run.planned, [], run.output)
  assert.match(run.output, /The registry couldn't take the submission: HTTP 503/)
  assert.doesNotMatch(run.output, /rejected/)
  assert.match(run.output, /Another registration of these names is running\./)
  assert.equal(run.exitCode, 1, run.output)
})

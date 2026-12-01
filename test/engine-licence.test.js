/**
 * The engine's licence from the CLI (`src/engine/licence.js`): read, accepted for a version, and
 * settled where a request was refused for it. A person at a terminal accepts it; an unattended run
 * accepts nothing.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { acceptLicence, readLicence, settleLicence, unattendedLines } from '../src/engine/licence.js'

const ORIGIN = 'https://backend.example'
const ANSWER = { version: '1.1.0', licence: { version: '1', text: '# Licence\n\nFor development only.\n' }, accepted_version: null, eligible: false }

/** A client answering `/dev/engine/licence`: `get` for a GET, `post` for a POST; keeps what it was asked. */
function client({ get = () => Response.json(ANSWER), post = () => Response.json({ ...ANSWER, accepted_version: '1', eligible: true }) } = {}) {
  const calls = []
  return {
    origin: ORIGIN,
    calls,
    request: async (path, opts = {}) => {
      calls.push({ path, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined })
      const answer = (opts.method || 'GET') === 'POST' ? post : get
      const res = answer()
      if (res instanceof Error) throw res
      return res
    },
  }
}

test('⭐ the licence is read with its version, text and whether this account accepted it', async () => {
  const c = client()
  assert.deepEqual(await readLicence(c), {
    licence: { version: '1', text: '# Licence\n\nFor development only.\n', url: null },
    accepted: null,
    eligible: false,
  })
  assert.deepEqual(c.calls, [{ path: '/dev/engine/licence', method: 'GET', body: undefined }])
  const withUrl = client({ get: () => Response.json({ ...ANSWER, licence: { ...ANSWER.licence, url: 'https://www.example/licence' }, accepted_version: '1' }) })
  const read = await readLicence(withUrl)
  assert.equal(read.licence.url, 'https://www.example/licence')
  assert.equal(read.accepted, '1')
})

test('⛔ a licence that can\'t be read says why', async () => {
  assert.match((await readLicence(client({ get: () => new Response('', { status: 404 }) }))).error, /offers no engine licence to read/)
  assert.match((await readLicence(client({ get: () => new Response('', { status: 401 }) }))).error, /Sign in again: uniweb login/)
  assert.match((await readLicence(client({ get: () => Response.json({ licence: { version: '1' } }) }))).error, /without its text and version/)
  assert.match((await readLicence(client({ get: () => new Error('ECONNREFUSED') }))).error, /could not be read from https:\/\/backend\.example: ECONNREFUSED/)
})

test('⭐ an acceptance names the version read; another version is refused as outdated', async () => {
  const c = client()
  assert.deepEqual(await acceptLicence(c, '1'), { accepted: '1' })
  assert.deepEqual(c.calls, [{ path: '/dev/engine/licence', method: 'POST', body: { version: '1' } }])
  // The 409 as backend answers it: the current version in `current_version`.
  const outdated = client({ post: () => Response.json({ status: 409, title: 'Conflict', detail: 'licence version 1 is not the current one, 2', reason: 'engine_licence_outdated', current_version: '2' }, { status: 409 }) })
  assert.deepEqual(await acceptLicence(outdated, '1'), { outdated: '2' })
  assert.match((await acceptLicence(client({ post: () => Response.json({ detail: 'nope' }, { status: 500 }) }), '1')).error, /refused the acceptance: HTTP 500, nope/)
})

test('⛔ unattended, nothing is accepted: the lines say how the person reads it and records their yes', async () => {
  const c = client()
  const out = await settleLicence({ client: c, interactive: false, show: () => assert.fail('shows nothing'), ask: () => assert.fail('asks nothing'), again: 'uniweb engine setup' })
  assert.deepEqual(out.stop, unattendedLines({ version: '1', url: null }, 'uniweb engine setup'))
  assert.deepEqual(out.stop, [
    "The Application Engine's licence, version 1, is for the person whose account this is to accept.",
    'Show it to them: uniweb engine licence',
    'With their yes: uniweb engine licence --accept 1',
    'Then: uniweb engine setup',
  ])
  assert.ok(!c.calls.some((call) => call.method === 'POST'), 'no acceptance sent')
})

test('⭐ at a terminal, the licence is shown, the person asked, and a yes accepted for the version shown', async () => {
  const c = client()
  const shown = []
  const asked = []
  const out = await settleLicence({ client: c, interactive: true, show: (l) => shown.push(l), ask: async (q) => (asked.push(q), true), again: 'uniweb engine setup' })
  assert.deepEqual(out, { accepted: '1' })
  assert.ok(shown.includes('  For development only.'), shown.join('\n'))
  assert.deepEqual(asked, ["Do you accept the Application Engine's licence, version 1?"])
  assert.deepEqual(c.calls.at(-1), { path: '/dev/engine/licence', method: 'POST', body: { version: '1' } })
})

test('at a terminal, a no accepts nothing; a licence changed while read is said, and nothing accepted', async () => {
  const no = client()
  const declined = await settleLicence({ client: no, interactive: true, show: () => {}, ask: async () => false, again: 'uniweb engine setup' })
  assert.match(declined.stop[0], /licence isn't accepted/)
  assert.ok(!no.calls.some((call) => call.method === 'POST'))
  const changed = client({ post: () => Response.json({ reason: 'engine_licence_outdated', current_version: '2' }, { status: 409 }) })
  const out = await settleLicence({ client: changed, interactive: true, show: () => {}, ask: async () => true, again: 'uniweb engine setup' })
  assert.match(out.stop[0], /changed while you read it: the current one is version 2/)
})

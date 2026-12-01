/**
 * `uniweb engine get | update` — the Application Engine's files, from the backend you are
 * logged in to, written and never run.
 *
 * The backend's half: `GET /dev/engine?arch=` answers `{ version, files: [{ path, size, sha256,
 * url }] }`, or `403` with `reason` (`engine_licence_not_accepted`, with `accept_url`), or `404` where no
 * engine is offered. Each `url` answers a range with `206`. These
 * tests answer as the backend says it does and check what the CLI writes, keeps and says.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runVerb, tmp } from './helpers/run-verb.js'
import { placeIn } from '../src/commands/engine.js'

const ORIGIN = 'http://backend.test'
const ENV = { UNIWEB_SERVER: ORIGIN, UNIWEB_TOKEN: 'TKN' }
const sha = (b) => createHash('sha256').update(b).digest('hex')

const FILES = {
  'compose.yaml': Buffer.from('services: {}\n'),
  'AGENTS.md': Buffer.from('# Start the engine\n'),
  [`images-${process.arch}.tar.gz`]: Buffer.alloc(4096, 7)
}

/** A backend that serves FILES, with `version`; `refuse` answers the listing instead. */
function engineBackend({ files = FILES, refuse, expireOnce = false, corrupt = null } = {}) {
  const seen = []
  let listings = 0
  const respond = async (url, init = {}) => {
    const u = new URL(url)
    seen.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), range: init.headers?.Range ?? null })
    if (u.pathname === '/dev/engine') {
      listings++
      if (refuse) return refuse()
      return Response.json({
        version: '2026.11.24',
        files: Object.entries(files).map(([path, b]) => ({ path, size: b.length, sha256: sha(b), url: `${ORIGIN}/file/${encodeURIComponent(path)}?n=${listings}` }))
      })
    }
    if (u.pathname.startsWith('/file/')) {
      const path = decodeURIComponent(u.pathname.slice('/file/'.length))
      if (expireOnce && u.searchParams.get('n') === '1') return new Response('expired', { status: expireOnce === true ? 403 : expireOnce })
      let bytes = files[path]
      if (corrupt === path) bytes = Buffer.from(bytes).fill(0)
      const range = /^bytes=(\d+)-$/.exec(init.headers?.Range ?? '')
      if (range) return new Response(bytes.subarray(Number(range[1])), { status: 206 })
      return new Response(bytes, { status: 200 })
    }
    return undefined
  }
  return { respond, seen, downloads: () => seen.filter((r) => r.path.startsWith('/file/')) }
}

async function run(args, backend, dir = tmp('uw-engine-')) {
  const { engine } = await import('../src/commands/engine.js')
  const res = await runVerb(dir, engine, args, { env: ENV, respond: backend.respond })
  return { ...res, dir }
}

test('get writes every listed file into the directory, asking for this machine\'s arch', async () => {
  const backend = engineBackend()
  const { exitCode, output, dir } = await run(['get', 'eng'], backend)
  assert.equal(exitCode, 0, output)
  for (const [path, bytes] of Object.entries(FILES)) {
    assert.deepEqual(readFileSync(join(dir, 'eng', path)), bytes)
  }
  assert.equal(backend.seen[0].query.arch, process.arch)
  assert.match(output, /Wrote 3 files/)
  assert.match(output, /Next: follow eng\/AGENTS\.md/)
  assert.ok(!existsSync(join(dir, 'eng', 'AGENTS.md.part')))
})

test('a second run downloads nothing: what matches its size and SHA-256 is kept', async () => {
  const backend = engineBackend()
  const dir = tmp('uw-engine-')
  await run(['get', 'eng'], backend, dir)
  const before = backend.downloads().length
  const { exitCode, output } = await run(['update', 'eng'], backend, dir)
  assert.equal(exitCode, 0, output)
  assert.equal(backend.downloads().length, before)
  assert.match(output, /up to date \(2026\.11\.24\)/)
})

test('update replaces only the file whose SHA-256 changed, and leaves unlisted files alone', async () => {
  const dir = tmp('uw-engine-')
  await run(['get', 'eng'], engineBackend(), dir)
  writeFileSync(join(dir, 'eng', '.env'), 'MINE=1\n')
  const changed = { ...FILES, 'compose.yaml': Buffer.from('services: { a: {} }\n') }
  const backend = engineBackend({ files: changed })
  const { exitCode, output } = await run(['update', 'eng'], backend, dir)
  assert.equal(exitCode, 0, output)
  assert.deepEqual(backend.downloads().map((d) => d.path), ['/file/compose.yaml'])
  assert.deepEqual(readFileSync(join(dir, 'eng', 'compose.yaml')), changed['compose.yaml'])
  assert.equal(readFileSync(join(dir, 'eng', '.env'), 'utf8'), 'MINE=1\n')
  assert.match(output, /Wrote 1 file to eng, kept 2 unchanged/)
})

test('an interrupted download carries on from where it stopped, by range', async () => {
  const dir = tmp('uw-engine-')
  const big = `images-${process.arch}.tar.gz`
  mkdirSync(join(dir, 'eng'), { recursive: true })
  writeFileSync(join(dir, 'eng', `${big}.part`), FILES[big].subarray(0, 1000))
  const backend = engineBackend()
  const { exitCode, output } = await run(['get', 'eng'], backend, dir)
  assert.equal(exitCode, 0, output)
  assert.equal(backend.downloads().find((d) => d.path.endsWith(big)).range, 'bytes=1000-')
  assert.deepEqual(readFileSync(join(dir, 'eng', big)), FILES[big])
})

test('a file that does not match its SHA-256 is never kept', async () => {
  const backend = engineBackend({ corrupt: 'compose.yaml' })
  const { exitCode, output, dir } = await run(['get', 'eng'], backend)
  assert.equal(exitCode, 1)
  assert.match(output, /compose\.yaml did not match the size and SHA-256/)
  assert.ok(!existsSync(join(dir, 'eng', 'compose.yaml')))
  assert.ok(!existsSync(join(dir, 'eng', 'compose.yaml.part')))
})

test('an expired address (403), or a file a new release replaced (404), is asked for again, once', async () => {
  for (const status of [403, 404]) {
    const backend = engineBackend({ expireOnce: status })
    const { exitCode, output } = await run(['get', 'eng'], backend)
    assert.equal(exitCode, 0, output)
    assert.equal(backend.seen.filter((r) => r.path === '/dev/engine').length, 2)
  }
})

test('a path that leaves the directory is refused before anything is written', async () => {
  const backend = engineBackend({ files: { 'AGENTS.md': FILES['AGENTS.md'], '../outside.txt': Buffer.from('x') } })
  const { exitCode, output, dir } = await run(['get', 'eng'], backend)
  assert.equal(exitCode, 1)
  assert.match(output, /outside the directory, refused: "\.\.\/outside\.txt"/)
  assert.equal(backend.downloads().length, 0)
  assert.ok(!existsSync(join(dir, 'outside.txt')))
})

test('placeIn: only a relative, `/`-separated path inside the directory', () => {
  const dir = '/tmp/eng'
  assert.equal(placeIn(dir, 'a/b.txt'), '/tmp/eng/a/b.txt')
  for (const bad of ['/etc/passwd', '../x', 'a/../../x', 'a//b', './a', 'a\\b', '', null, 'a/..']) {
    assert.equal(placeIn(dir, bad), null, String(bad))
  }
})

/**
 * A backend whose engine needs licence 1 accepted first. `/dev/engine/licence` answers it and takes
 * the acceptance, and the listing refuses until then, naming the app's page as well.
 */
function licenceBackend() {
  const state = { accepted: false, posts: [] }
  const files = engineBackend()
  const respond = async (url, init = {}) => {
    const u = new URL(url)
    if (u.pathname === '/dev/engine/licence') {
      if ((init.method || 'GET') === 'POST') {
        const body = JSON.parse(init.body)
        state.posts.push(body)
        if (body.version !== '1') return Response.json({ status: 409, reason: 'engine_licence_outdated', detail: `licence version ${body.version} is not the current one, 1`, current_version: '1' }, { status: 409 })
        state.accepted = true
      }
      return Response.json({ version: '2026.11.24', licence: { version: '1', text: '# The engine licence\n\nYou may run it on your machine.\n' }, accepted_version: state.accepted ? '1' : null, eligible: state.accepted })
    }
    if (u.pathname === '/dev/engine' && !state.accepted) {
      return Response.json({ reason: 'engine_licence_not_accepted', detail: 'Accept the engine licence (version 1) first.', accept_url: 'http://app.test/engine' }, { status: 403 })
    }
    return files.respond(url, init)
  }
  return { respond, state }
}

test('⛔ run unattended, a licence not yet accepted is accepted by nobody: the person is told how', async () => {
  const backend = licenceBackend()
  const { exitCode, output, dir } = await run(['get', 'eng'], backend)
  assert.equal(exitCode, 1)
  assert.match(output, /licence, version 1, is for the person whose account this is to accept/)
  assert.match(output, /Show it to them: uniweb engine licence/)
  assert.match(output, /With their yes: uniweb engine licence --accept 1/)
  assert.match(output, /Then: uniweb engine get eng/)
  assert.match(output, /Or accept it in the app: http:\/\/app\.test\/engine/)
  assert.deepEqual(backend.state.posts, [], 'nothing accepted')
  assert.ok(!existsSync(join(dir, 'eng')))
})

async function runAt(args, backend, answer) {
  const { engine } = await import('../src/commands/engine.js')
  const asked = []
  const dir = tmp('uw-engine-')
  const res = await runVerb(dir, (a) => engine(a, { interactive: true, ask: async (q) => (asked.push(q), answer) }), args, { env: ENV, respond: backend.respond })
  return { ...res, dir, asked }
}

test('⭐ at a terminal, the licence is shown and the person\'s yes accepted, then the engine downloads', async () => {
  const backend = licenceBackend()
  const { exitCode, output, dir, asked } = await runAt(['get', 'eng'], backend, true)
  assert.equal(exitCode, 0, output)
  assert.match(output, /You may run it on your machine\./)
  assert.deepEqual(asked, ["Do you accept the Application Engine's licence, version 1?"])
  assert.deepEqual(backend.state.posts, [{ version: '1' }])
  assert.match(output, /The engine's licence, version 1, is accepted\./)
  for (const [path, bytes] of Object.entries(FILES)) assert.deepEqual(readFileSync(join(dir, 'eng', path)), bytes)
})

test('at a terminal, a no accepts nothing and downloads nothing', async () => {
  const backend = licenceBackend()
  const { exitCode, output, dir } = await runAt(['get', 'eng'], backend, false)
  assert.equal(exitCode, 1)
  assert.match(output, /licence isn't accepted, so the engine can't be set up/)
  assert.deepEqual(backend.state.posts, [])
  assert.ok(!existsSync(join(dir, 'eng')))
})

test('⭐ uniweb engine licence shows the licence and whether the account accepted it; --accept records that version', async () => {
  const backend = licenceBackend()
  let r = await run(['licence'], backend)
  assert.equal(r.exitCode, 0, r.output)
  assert.match(r.output, /licence, version 1 \(not accepted by your account yet\)/)
  assert.match(r.output, /You may run it on your machine\./)
  assert.match(r.output, /To accept it: uniweb engine licence --accept 1/)
  r = await run(['licence', '--accept', '1'], backend)
  assert.equal(r.exitCode, 0, r.output)
  assert.match(r.output, /Your account accepts the Application Engine's licence, version 1\./)
  assert.deepEqual(backend.state.posts, [{ version: '1' }])
  r = await run(['licence'], backend)
  assert.match(r.output, /version 1 \(accepted by your account\)/)
  assert.doesNotMatch(r.output, /To accept it/)
})

test('⛔ --accept takes the version shown and no other; a bare --accept says what to write', async () => {
  const backend = licenceBackend()
  let r = await run(['licence', '--accept', '2'], backend)
  assert.equal(r.exitCode, 1)
  assert.match(r.output, /Version 2 isn't the engine's current licence; the current one is version 1/)
  r = await run(['licence', '--accept'], backend)
  assert.equal(r.exitCode, 2)
  assert.match(r.output, /uniweb engine licence --accept <version>/)
  assert.equal(backend.state.accepted, false)
})

test('any other refusal is shown with its detail; a backend with no engine says it offers none', async () => {
  let r = await run(['get'], engineBackend({ refuse: () => Response.json({ reason: 'engine_elsewhere', detail: 'Not offered to this account.' }, { status: 403 }) }))
  assert.equal(r.exitCode, 1)
  assert.match(r.output, /The backend refused: HTTP 403 — Not offered to this account\./)
  r = await run(['get'], engineBackend({ refuse: () => new Response('', { status: 404 }) }))
  assert.equal(r.exitCode, 1)
  assert.match(r.output, /offers no engine/)
})

test('update in a directory with no engine says how to get one', async () => {
  const backend = engineBackend()
  const { exitCode, output } = await run(['update'], backend)
  assert.equal(exitCode, 2)
  assert.match(output, /holds no engine to update\. To download one: uniweb engine get/)
  assert.equal(backend.downloads().length, 0)
})

test('an unknown flag is refused', async () => {
  const { exitCode, output } = await run(['get', '--server', 'http://x'], engineBackend())
  assert.equal(exitCode, 2)
  assert.match(output, /--server/)
})

test('a download that stops says so, and the next run carries on from there', async () => {
  const big = `images-${process.arch}.tar.gz`
  let cut = true
  const backend = engineBackend()
  const respond = async (url, init) => {
    if (cut && url.includes(encodeURIComponent(big))) {
      cut = false
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(FILES[big].subarray(0, 1500))
        },
        // The connection drops once the first part has been read and written.
        async pull(ctrl) {
          await new Promise((r) => setTimeout(r, 20))
          ctrl.error(new Error('terminated'))
        }
      })
      return new Response(stream, { status: 200 })
    }
    return backend.respond(url, init)
  }
  const dir = tmp('uw-engine-')
  const { engine } = await import('../src/commands/engine.js')
  let r = await runVerb(dir, engine, ['get', 'eng'], { env: ENV, respond })
  assert.equal(r.exitCode, 1)
  assert.match(r.output, /the download stopped \(terminated\)\. Run the command again/)
  r = await runVerb(dir, engine, ['get', 'eng'], { env: ENV, respond })
  assert.equal(r.exitCode, 0, r.output)
  assert.equal(backend.downloads().at(-1).range, 'bytes=1500-')
  assert.deepEqual(readFileSync(join(dir, 'eng', big)), FILES[big])
})

test('paths are shown from here when under here, else from home, else whole', async () => {
  const { shown } = await import('../src/commands/engine.js')
  const { homedir } = await import('node:os')
  assert.equal(shown(process.cwd()), '.')
  assert.equal(shown(join(process.cwd(), 'eng', 'AGENTS.md')), join('eng', 'AGENTS.md'))
  const elsewhere = join(homedir(), 'nowhere-under-cwd-xyz', 'AGENTS.md')
  if (!elsewhere.startsWith(process.cwd())) assert.equal(shown(elsewhere), join('~', 'nowhere-under-cwd-xyz', 'AGENTS.md'))
  assert.equal(shown('/opt/engine'), '/opt/engine')
})

test('run by setup, which starts the engine itself, get says no next step', async () => {
  const backend = engineBackend()
  const { engine } = await import('../src/commands/engine.js')
  const res = await runVerb(tmp('uw-engine-'), (a) => engine(a, { setup: true }), ['get', 'eng'], { env: ENV, respond: backend.respond })
  assert.equal(res.exitCode, 0, res.output)
  assert.match(res.output, /Wrote 3 files/)
  assert.doesNotMatch(res.output, /Next: follow/)
})

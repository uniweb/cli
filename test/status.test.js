/**
 * `uniweb status` — what to know before working on a site, and what to run about it.
 *
 * [Diego, 2026-10-26] a site agent — one that knows nothing of the framework's insides —
 * is surprised by a synced site that changes in the app at any time, and misses a Uniweb
 * release that is ready. So status asks the backend and npm by default (`--offline` asks
 * nothing), reads without taking, names a release calmly, and ends with steps that work in
 * the order given.
 *
 * Run: `pnpm test` or `node --test test/`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmp, runVerb } from './helpers/run-verb.js'
import { computeUnitHashes, createZip } from '@uniweb/build/uwx'

const ORIGIN = 'http://backend.test'
const SITE = '01a13807-2400-7000-8000-0000000000aa'
const FOLDER = '01a13807-2400-7000-8000-0000000000bb'
const REC = '01a13807-2400-7000-8000-0000000000cc'
const OWN_REC = '01a13807-2400-7000-8000-0000000000dd'

/** The backend's site-content document: one page, About, whose hero says `hero`. */
const siteDoc = (hero) => ({
  $uuid: SITE,
  info: { name: 'T' },
  pages: [{ slug: 'about', title: 'About', page_sections: [{ stable_id: 'hero', type: 'Section', content: hero }] }],
  layout_sections: []
})
/** What the backend held at this copy's last sync. */
const BASE = siteDoc('# About')

/** A pull lane's `.uwx`: the manifest with each entity's version, and the entities. */
const uwx = (entries) =>
  createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ entries: entries.map(({ doc, version }) => ({ uuid: doc.$uuid, version })) })) },
    ...entries.map(({ doc }) => ({ name: `entities/${doc.$uuid}.json`, data: Buffer.from(JSON.stringify(doc)) }))
  ])

const git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

/** A site synced with ORIGIN, whose author keeps About's hero as `1-hero.md`. */
function project({ repo = false, org = null } = {}) {
  const dir = join(tmp('uw-status-'), 'site')
  const files = {
    'site.yml': "name: T\nfoundation: 'https://example.test/foundation/entry.js'\n",
    'package.json': JSON.stringify({ name: 't', dependencies: { uniweb: '*' } }),
    'pages/about/page.yml': 'title: About\n',
    'pages/about/1-hero.md': '# About\n',
    '.gitignore': '.uniweb/\n',
    'sync.json': JSON.stringify({
      version: 1,
      backends: {
        [ORIGIN]: {
          site: { uuid: SITE, ...(org ? { org } : {}) },
          items: { 'pages/about/hero.md': '01a13807-2435-75a1-a2dd-50d125a84676' },
          records: { [OWN_REC]: REC }
        }
      }
    })
  }
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  const cache = { unitBases: { remote: computeUnitHashes(BASE), local: {} }, baseVersions: { [SITE]: 'v1', [REC]: 'r1', [FOLDER]: 'f1' } }
  if (repo) {
    git(dir, ['init', '-q'])
    git(dir, ['config', 'user.email', 'test@example.test'])
    git(dir, ['config', 'user.name', 'Test'])
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-qm', 'the site'])
    cache.syncPoint = git(dir, ['rev-parse', 'HEAD']).trim()
  }
  mkdirSync(join(dir, '.uniweb'), { recursive: true })
  writeFileSync(join(dir, '.uniweb', 'backend-cache.json'), JSON.stringify({ version: 1, backends: { [ORIGIN]: cache } }))
  return dir
}

const loggedIn = { version: 2, current: ORIGIN, sessions: { [ORIGIN]: { token: 't', handle: 'jane' } } }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const LIVE = { published: true, draft_dirty: false, editors: [] }

/** The backend, and npm: each lane a `.uwx` or a 304. */
function answering({ content = null, folder = null, site = LIVE, npm = null } = {}) {
  return async (url) => {
    if (url.includes(`/dev/site/status/${SITE}`)) return json(site)
    if (url.includes(`/dev/site/content/pull/${SITE}`)) return content ? new Response(content, { status: 200, headers: { etag: '"e2"' } }) : new Response(null, { status: 304 })
    if (url.includes(`/dev/site/folder/pull/${SITE}`)) return folder ? new Response(folder, { status: 200, headers: { etag: '"f2"' } }) : new Response(null, { status: 304 })
    if (npm && url.startsWith('https://registry.npmjs.org/uniweb/latest')) return json({ version: npm })
    return undefined
  }
}

async function status(dir, args, opts = {}) {
  const { status: verb } = await import('../src/commands/status.js')
  return runVerb(dir, verb, args, opts)
}
const plain = (out) => out.replace(/\x1b\[[0-9;]*m/g, '')
const docOf = (run) => JSON.parse(run.output.trim().split('\n').pop())
const checkOf = (doc, id) => doc.checks.find((c) => c.id === id)

test('⭐ --offline asks nothing beyond this machine', { timeout: 60_000 }, async () => {
  const run = await status(project(), ['--offline', '--json'], { session: loggedIn })
  assert.equal(run.requests, 0, run.urls.join('\n'))
  const doc = docOf(run)
  assert.equal(doc.schema, 1)
  assert.equal(doc.offline, true)
  for (const id of ['app.session', 'uniweb.version', 'dev.server']) assert.equal(checkOf(doc, id)?.state, 'skipped', id)
})

test('--remote is refused, naming the default and --offline', async () => {
  const run = await status(project(), ['--remote'])
  assert.equal(run.exitCode, 2)
  assert.match(run.output, /asks the backend by default now/)
  assert.match(run.output, /--offline/)
  assert.equal(run.requests, 0)
})

test('the document: schema 1, every check an id, a state, a summary and what it blocks', { timeout: 60_000 }, async () => {
  const doc = docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering() }))
  assert.equal(doc.schema, 1)
  assert.equal(doc.backend, ORIGIN)
  assert.equal(doc.site, '.')
  for (const c of doc.checks) {
    assert.match(c.id, /^(project|git|app|hosting|uniweb|health|dev)\.[a-z]+$/, c.id)
    assert.ok(['ok', 'attention', 'blocking', 'unknown', 'skipped'].includes(c.state), `${c.id}: ${c.state}`)
    assert.equal(typeof c.summary, 'string')
    assert.ok(Array.isArray(c.blocks), c.id)
  }
  for (const s of doc.next) {
    assert.ok(s.command === null || typeof s.command === 'string')
    assert.equal(typeof s.why, 'string')
    assert.equal(typeof s.ask, 'boolean')
  }
})

test('⭐ not signed in: nothing goes to the backend, and the first step signs in', { timeout: 60_000 }, async () => {
  const run = await status(project(), ['--json'], { env: { UNIWEB_SERVER: ORIGIN } })
  assert.ok(!run.urls.some((u) => u.startsWith(ORIGIN)), run.urls.join('\n'))
  const doc = docOf(run)
  assert.equal(checkOf(doc, 'app.session').state, 'unknown')
  assert.equal(doc.next[0].command, `npx uniweb login --browser --server ${ORIGIN} --personal`)
})

test('…in the workspace the site was created in', { timeout: 60_000 }, async () => {
  const doc = docOf(await status(project({ org: 'acme' }), ['--json'], { env: { UNIWEB_SERVER: ORIGIN } }))
  assert.equal(doc.next[0].command, `npx uniweb login --browser --server ${ORIGIN} --org @acme`)
})

test('⭐ a section changed on the backend is named by the file it is in here', { timeout: 60_000 }, async () => {
  const content = uwx([{ doc: siteDoc('# About us'), version: 'v2' }])
  const run = await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ content }) })
  const doc = docOf(run)
  const changes = checkOf(doc, 'app.changes')
  assert.equal(changes.state, 'attention', JSON.stringify(changes))
  assert.deepEqual(changes.files, ['pages/about/1-hero.md'])
  assert.deepEqual(changes.blocks, [])
  assert.ok(doc.next.some((s) => s.command === 'npx uniweb pull'), JSON.stringify(doc.next))

  const human = plain((await status(project(), ['--personal'], { session: loggedIn, respond: answering({ content }) })).output)
  assert.match(human, /1 change on the backend since this copy last synced/, human)
  assert.match(human, / {6}pages\/about\/1-hero\.md/)
})

test('nothing moved: the same version, or a 304, is nothing to take', { timeout: 60_000 }, async () => {
  // The document differs, the version does not: the version is the backend's word.
  const same = uwx([{ doc: siteDoc('# About us'), version: 'v1' }])
  for (const content of [same, null]) {
    const doc = docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ content }) }))
    assert.equal(checkOf(doc, 'app.changes').state, 'ok')
    assert.ok(!doc.next.some((s) => s.command === 'npx uniweb pull'))
  }
})

test('⭐ status takes nothing: no ETag, version or hash is banked', { timeout: 60_000 }, async () => {
  const dir = project()
  const before = readFileSync(join(dir, '.uniweb', 'backend-cache.json'), 'utf8')
  const sync = readFileSync(join(dir, 'sync.json'), 'utf8')
  const content = uwx([{ doc: siteDoc('# About us'), version: 'v2' }])
  const run = await status(dir, ['--personal', '--json'], { session: loggedIn, respond: answering({ content }) })
  assert.equal(checkOf(docOf(run), 'app.changes').state, 'attention', 'control: a change was read')
  assert.equal(existsSync(join(dir, '.uniweb', 'pull-cache.json')), false)
  assert.equal(readFileSync(join(dir, '.uniweb', 'backend-cache.json'), 'utf8'), before)
  assert.equal(readFileSync(join(dir, 'sync.json'), 'utf8'), sync)
})

test('a record changed on the backend is named by its folder and slug', { timeout: 60_000 }, async () => {
  const folder = uwx([
    { doc: { $uuid: FOLDER, $schema: '@uniweb/folder', contents: [{ kind: 'ref', name: 'my-post', entry: { schema: '@acme/article', entity: REC } }] }, version: 'f1' },
    { doc: { $uuid: REC, $schema: '@acme/article', title: 'Edited in the app' }, version: 'r2' }
  ])
  const changes = checkOf(docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ folder }) })), 'app.changes')
  assert.equal(changes.state, 'attention', JSON.stringify(changes))
  assert.deepEqual(changes.detail.records.changed, ['article/my-post'])
  assert.deepEqual(changes.lines, ['records changed: article/my-post'])
})

// ── in a repository: the pull's own answer (`probePull`) ─────────────────────

const para = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
const section = (id, uuid, text) => ({ $id: id, $uuid: uuid, stable_id: id, type: 'Section', content: { type: 'doc', content: [para(text)] } })
/** A site-content document as a backend sends it: a home page with a welcome and an about. */
const realDoc = ({ welcome = 'Welcome to the site.', about = 'About us.' } = {}) => ({
  $uuid: SITE,
  $id: 'site-content',
  $schema: '@uniweb/site-content',
  info: { name: { en: 'S' }, foundation: '@a/base' },
  pages: [{ $id: 'home', $uuid: 'P1', slug: 'home', mode: 'page', stable_id: 'home', is_index: true, page_sections: [section('welcome', 'S1', welcome), section('about', 'S2', about)] }],
  layout_sections: [],
  extensions: [],
  collections: []
})

/**
 * A backend whose site the test moves: the content lane a `.uwx` with its version, no records lane.
 * `state.source`, when set, is the commit the backend says its content last came from.
 */
function movingBackend() {
  const state = { doc: realDoc(), version: 'v1', source: null }
  const respond = async (url) => {
    if (url.includes(`/dev/site/status/${SITE}`)) return json(LIVE)
    if (url.includes(`/dev/site/content/pull/${SITE}`)) {
      return new Response(uwx([{ doc: state.doc, version: state.version }]), { status: 200, headers: state.source ? { 'x-uniweb-source': state.source } : {} })
    }
    if (url.includes(`/dev/site/folder/pull/${SITE}`)) return json(null, 404)
    return undefined
  }
  return { state, respond }
}

/** A project in git, taken from the backend by a real first pull, committed — as a person has one. */
async function syncedRepo(backend) {
  const top = tmp('uw-status-git-')
  const dir = join(top, 'site')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(top, '.gitignore'), '.uniweb\nnode_modules\n')
  writeFileSync(join(dir, 'site.yml'), "name: S\nfoundation: '@a/base'\n")
  writeFileSync(join(dir, 'sync.json'), JSON.stringify({ version: 1, backends: { [ORIGIN]: { site: { uuid: SITE } } } }))
  git(top, ['init', '-q'])
  git(top, ['config', 'user.email', 'test@example.test'])
  git(top, ['config', 'user.name', 'Test'])
  git(top, ['add', '-A'])
  git(top, ['commit', '-qm', 'create'])
  const { pull } = await import('../src/commands/pull.js')
  const run = await runVerb(dir, pull, ['--force'], { session: loggedIn, env: { UNIWEB_WORKSPACE: 'personal' }, respond: backend.respond })
  assert.equal(run.exitCode, 0, run.output)
  git(top, ['add', '-A'])
  if (git(top, ['status', '--porcelain']).trim()) git(top, ['commit', '-qm', 'pull'])
  return dir
}

// A project copied into another repository — its sync points, and its `.uniweb/`, left in the old one.
// ⛔ Until 2026-10-26 status said "Your branch does not hold the backend content this copy last
// took", could not say what the first pull would ask (the probe gave up with no base), and proposed
// a push: every entity counted as unsent with nothing banked.
test('⭐ a copied project: no shared history, what says something else, and no push before the pull', { timeout: 60_000 }, async () => {
  const backend = movingBackend()
  const from = await syncedRepo(backend)
  const top = tmp('uw-status-moved-')
  cpSync(join(from, '..'), top, { recursive: true, filter: (src) => !/[/\\]\.(git|uniweb)([/\\]|$)/.test(src) })
  git(top, ['init', '-q'])
  git(top, ['config', 'user.email', 'test@example.test'])
  git(top, ['config', 'user.name', 'Test'])
  git(top, ['add', '-A'])
  git(top, ['commit', '-qm', 'the project, copied in'])
  backend.state.doc = realDoc({ welcome: 'Welcome — written in the app.' })
  backend.state.version = 'v2'

  const doc = docOf(await status(join(top, 'site'), ['--personal', '--json'], { session: loggedIn, respond: backend.respond }))
  assert.equal(checkOf(doc, 'app.base').summary, 'This copy has not taken the site from the backend yet: a push waits until a pull has merged its content.')
  const changes = checkOf(doc, 'app.changes')
  assert.equal(changes.detail.noBase, true, JSON.stringify(changes))
  assert.match(changes.summary, /^This copy shares no history with the site's content on the backend — brought from another repository, most likely\. 1 file here says something else/)
  assert.deepEqual(changes.files.map((f) => f.replace(/^.*\//, '')), ['welcome.md'])
  assert.equal(checkOf(doc, 'app.unpushed').state, 'unknown')
  assert.equal(doc.next[0]?.command, 'npx uniweb pull', JSON.stringify(doc.next))
  assert.equal(doc.next.some((s) => /uniweb push/.test(s.command || '')), false, JSON.stringify(doc.next))
})

test('⭐ a file changed here and on the backend blocks the push, and the pull comes first', { timeout: 60_000 }, async () => {
  const backend = movingBackend()
  const dir = await syncedRepo(backend)
  const welcome = git(dir, ['ls-files', 'pages']).split('\n').find((p) => p.endsWith('welcome.md'))
  assert.ok(welcome, 'control: the first pull wrote the welcome section')
  writeFileSync(join(dir, welcome), `${readFileSync(join(dir, welcome), 'utf8')}\nEdited here.\n`)
  backend.state.doc = realDoc({ welcome: 'Welcome — written in the app.' })
  backend.state.version = 'v2'
  const doc = docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: backend.respond }))

  const changes = checkOf(doc, 'app.changes')
  assert.equal(changes.detail.source, 'pull', JSON.stringify(changes))
  assert.equal(changes.state, 'blocking', JSON.stringify(changes))
  assert.deepEqual(changes.blocks, ['push', 'publish'])
  assert.deepEqual(changes.detail.overlap, [welcome])
  assert.deepEqual(checkOf(doc, 'app.unpushed').files, [welcome])
  assert.equal(checkOf(doc, 'git.uncommitted').state, 'attention')

  const order = doc.next.map((s) => s.command)
  const push = order.indexOf('npx uniweb push --commit -m "<what you changed>"')
  assert.ok(push > 0, order.join('\n'))
  assert.ok(order.indexOf('npx uniweb pull') < push, order.join('\n'))
})

test('…and with the change only on the backend, its file is named and nothing blocks', { timeout: 60_000 }, async () => {
  const backend = movingBackend()
  const dir = await syncedRepo(backend)
  backend.state.doc = realDoc({ about: 'About us, since 1990.' })
  backend.state.version = 'v2'
  const changes = checkOf(docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: backend.respond })), 'app.changes')
  assert.equal(changes.state, 'attention', JSON.stringify(changes))
  assert.equal(changes.files.length, 1)
  assert.match(changes.files[0], /about\.md$/)
  assert.deepEqual(changes.detail.files, [{ path: changes.files[0], change: 'changed' }])
})

/**
 * A copy that last synced before another copy — a teammate's, another computer — pushed: git brought
 * that copy's edit and its push's record here, and the backend names the commit its content came from.
 * Returns the site, with the welcome section's file.
 */
async function pushedFromAnotherCopy() {
  const backend = movingBackend()
  const dir = await syncedRepo(backend)
  const top = join(dir, '..')
  const welcome = git(dir, ['ls-files', 'pages']).split('\n').find((p) => p.endsWith('welcome.md'))
  const file = join(dir, welcome)
  writeFileSync(file, readFileSync(file, 'utf8').replace('Welcome to the site.', 'Welcome, from another computer.'))
  git(top, ['commit', '-qam', 'an edit on another computer'])
  backend.state.source = git(top, ['rev-parse', 'HEAD']).trim()
  git(top, ['commit', '-q', '--allow-empty', '-m', `Record what ${ORIGIN} gave the site\n\nUniweb-Recorded: ${ORIGIN} ${SITE}`])
  backend.state.doc = realDoc({ welcome: 'Welcome, from another computer.' })
  backend.state.version = 'v2'
  return { backend, dir, top, welcome }
}

// ⛔ Until 2026-12-20 what waits to be pushed was counted from this copy's own sync point alone, older
// than the other copy's push: every file that push carried read as "changes the backend does not have
// yet", and a push was proposed for a site nobody here had changed.
test('⭐ another copy pushed since this one synced: nothing it pushed is called unpushed, and no push is proposed', { timeout: 60_000 }, async () => {
  const { backend, dir, welcome } = await pushedFromAnotherCopy()
  const doc = docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: backend.respond }))
  const unpushed = checkOf(doc, 'app.unpushed')
  assert.equal(unpushed.state, 'ok', JSON.stringify(unpushed))
  assert.equal(unpushed.summary, 'Nothing waiting to be pushed.')
  assert.equal(checkOf(doc, 'app.changes').state, 'ok', JSON.stringify(checkOf(doc, 'app.changes')))
  assert.ok(!doc.next.some((s) => /uniweb push/.test(s.command || '')), JSON.stringify(doc.next))
  // Control: offline, with no backend to name the commit, this copy can only count from its own.
  const offline = checkOf(docOf(await status(dir, ['--offline', '--json'], { session: loggedIn, respond: backend.respond })), 'app.unpushed')
  assert.deepEqual(offline.files, [welcome])
})

test('…and a change made here since that push is named, alone', { timeout: 60_000 }, async () => {
  const { backend, dir, top } = await pushedFromAnotherCopy()
  const about = git(dir, ['ls-files', 'pages']).split('\n').find((p) => p.endsWith('about.md'))
  writeFileSync(join(dir, about), readFileSync(join(dir, about), 'utf8').replace('About us.', 'About us, edited here.'))
  git(top, ['commit', '-qam', 'an edit here'])
  const doc = docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: backend.respond }))
  assert.deepEqual(checkOf(doc, 'app.unpushed').files, [about])
  assert.ok(doc.next.some((s) => s.command === 'npx uniweb push'), JSON.stringify(doc.next))
})

test('control: in git with nothing changed, nothing waits to be pushed', { timeout: 60_000 }, async () => {
  const doc = docOf(await status(project({ repo: true }), ['--personal', '--json'], { session: loggedIn, respond: answering() }))
  assert.equal(checkOf(doc, 'app.unpushed').state, 'ok')
  assert.equal(checkOf(doc, 'git.uncommitted').state, 'ok')
  assert.equal(checkOf(doc, 'git.remote').state, 'skipped', 'no upstream')
  assert.ok(!doc.next.some((s) => s.command?.startsWith('npx uniweb push')))
})

test("⭐ a translation tool's list, refreshed and committed, is nothing the backend lacks — a translation is", { timeout: 60_000 }, async () => {
  const backend = movingBackend()
  const dir = await syncedRepo(backend)
  for (const list of ['locales/manifest.json', 'locales/records/manifest.json']) {
    mkdirSync(join(dir, list, '..'), { recursive: true })
    writeFileSync(join(dir, list), '{ "version": "1.0", "units": { "a1b2c3d4": { "source": "Hello" } } }\n')
  }
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'refresh the translation lists'])
  let unpushed = checkOf(docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: backend.respond })), 'app.unpushed')
  assert.equal(unpushed.state, 'ok', JSON.stringify(unpushed))
  // CONTROL: a translation beside them is something the backend lacks.
  writeFileSync(join(dir, 'locales', 'es.json'), '{ "a1b2c3d4": "Hola" }\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'a translation'])
  unpushed = checkOf(docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: backend.respond })), 'app.unpushed')
  assert.deepEqual(unpushed.files, ['locales/es.json'], JSON.stringify(unpushed))
})

test('⭐ a newer Uniweb is named with the one way to take it — and never called breaking', { timeout: 60_000 }, async () => {
  const run = await status(project(), ['--personal'], { session: loggedIn, respond: answering({ npm: '99.0.0' }) })
  const out = plain(run.output)
  assert.match(out, /Uniweb 99\.0\.0 is out; this project runs /, out)
  assert.match(out, /npx uniweb@latest update --yes\n\s+bring the project and its AGENTS\.md up to date, since the docs describe the latest release — then build, and look at the pages/, out)
  assert.doesNotMatch(out, /breaking/i)
})

test('a project that has shipped nowhere is pointed at the guide for it, and a synced one is not', { timeout: 60_000 }, async () => {
  const nowhere = project()
  rmSync(join(nowhere, 'sync.json'))
  assert.match(plain((await status(nowhere, ['--offline'])).output), /First time shipping this project\? npx uniweb guide ship/)
  assert.doesNotMatch(plain((await status(project(), ['--offline'])).output), /First time shipping/)
})

test('npm not answering is not knowing, never "the latest"', { timeout: 60_000 }, async () => {
  const doc = docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering() }))
  assert.equal(checkOf(doc, 'uniweb.version').state, 'unknown')
})

test('a site the backend says it does not hold is `gone` — on its word alone', { timeout: 60_000 }, async () => {
  const gone = async (url) =>
    url.includes(`/dev/site/status/${SITE}`) ? json({ kind: 'site', key: SITE, detail: 'No such site.' }, 404) : answering()(url)
  const site = checkOf(docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: gone })), 'app.site')
  assert.equal(site.detail.site_state, 'gone')
  assert.equal(site.state, 'blocking')

  // Control: no answer at all is not knowing, never `gone`.
  const silent = checkOf(docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: async () => undefined })), 'app.site')
  assert.equal(silent.detail.site_state, 'unknown')
})

test('going live is the person\'s to decide', { timeout: 60_000 }, async () => {
  const doc = docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ site: { published: false, draft_dirty: true, editors: [] } }) }))
  const publish = doc.next.find((s) => s.command === 'npx uniweb publish')
  assert.equal(publish?.ask, true, JSON.stringify(doc.next))
  assert.equal(checkOf(doc, 'app.live').state, 'attention')
})

// ── where the site is hosted ────────────────────────────────────────────────

test('⭐ the summary says what the site is: synced where, live where, deployed where', { timeout: 60_000 }, async () => {
  const dir = project()
  writeFileSync(
    join(dir, 'deploy.yml'),
    'default: production\ntargets:\n  production:\n    host: github-pages\n  cloud:\n    host: uniweb\ndeploys:\n  production:\n    at: 2026-10-20T00:00:00.000Z\n    host: github-pages\n'
  )
  const site = { ...LIVE, last_published_url: 'https://t.example/', last_published_at: new Date(Date.now() - 3 * 3600e3).toISOString() }
  const doc = docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: answering({ site }) }))
  assert.equal(doc.summary, 'T — synced with http://backend.test · live on http://backend.test at https://t.example/ · also deployed to GitHub Pages')
  assert.deepEqual(doc.synced, [ORIGIN])
  const live = checkOf(doc, 'app.live')
  assert.equal(live.detail.url, 'https://t.example/')
  assert.equal(live.summary, 'Live on http://backend.test at https://t.example/, published 3 h ago, with the latest content.')
})

test('⭐ the address it names is where visitors go — the site’s own domain while it has one', { timeout: 60_000 }, async () => {
  const site = { ...LIVE, visitor_url: 'https://own.example/', last_published_url: 'https://t.example/' }
  const live = checkOf(docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ site }) })), 'app.live')
  assert.equal(live.detail.url, 'https://own.example/')
  assert.equal(live.summary, 'Live on http://backend.test at https://own.example/, with the latest content.')
  // A backend that sends no visitor address, or `null`, still has the delivered one said.
  const told = { ...site, visitor_url: null }
  const fallback = checkOf(docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ site: told }) })), 'app.live')
  assert.equal(fallback.detail.url, 'https://t.example/')
})

test('a site that is not live says where it was live, never that it is', { timeout: 60_000 }, async () => {
  const site = { published: false, draft_dirty: true, editors: [], last_published_url: 'https://t.example/' }
  const doc = docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ site }) }))
  const live = checkOf(doc, 'app.live')
  assert.equal(live.summary, 'On http://backend.test, not live yet.')
  assert.deepEqual(live.lines, ['It was live at https://t.example/ before.'])
  assert.match(doc.summary, /not live on http:\/\/backend\.test yet/)
  assert.doesNotMatch(doc.summary, /t\.example/)
})

test('⭐ a host deployed by CI says so; one deployed by hand says how far behind it is', { timeout: 60_000 }, async () => {
  const dir = project({ repo: true })
  const first = git(dir, ['rev-parse', 'HEAD']).trim()
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
  writeFileSync(join(dir, '.github', 'workflows', 'deploy-github-pages.yml'), 'name: Deploy\non:\n  push:\n    branches: [main, master]\njobs: {}\n')
  writeFileSync(
    join(dir, 'deploy.yml'),
    `default: pages\ntargets:\n  pages:\n    host: github-pages\n  bucket:\n    host: s3-cloudfront\ndeploys:\n  bucket:\n    at: 2026-10-20T00:00:00.000Z\n    host: s3-cloudfront\n    git:\n      sha: ${first}\n      dirty: false\n`
  )
  writeFileSync(join(dir, 'pages/about/1-hero.md'), '# About — edited\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'an edit, and the deploy config'])

  const doc = docOf(await status(dir, ['--offline', '--json'], { session: loggedIn }))
  const deploys = checkOf(doc, 'hosting.deploys')
  assert.equal(deploys.state, 'attention', JSON.stringify(deploys))
  const [pages, bucket] = deploys.detail.targets
  assert.deepEqual(pages.ci, { file: '.github/workflows/deploy-github-pages.yml', branches: ['main', 'master'] })
  assert.equal(pages.default, true)
  assert.equal(bucket.behind, 1)
  assert.match(deploys.lines[0], /^GitHub Pages — target `pages`, the one a bare `uniweb deploy` uses: deployed by CI on every push to main or master/)
  assert.match(deploys.lines[1], /^S3 \+ CloudFront — target `bucket`: deployed by hand, last .+ — the site changed in 1 commit since$/)
  assert.equal(doc.next.find((s) => s.command === 'npx uniweb deploy --target bucket')?.ask, true, JSON.stringify(doc.next))
})

test('a deploy recorded only under the retired `lastDeploy:` is said, with its fix', { timeout: 60_000 }, async () => {
  const dir = project()
  writeFileSync(join(dir, 'deploy.yml'), 'default: production\ntargets:\n  production:\n    host: s3-cloudfront\nlastDeploy:\n  production:\n    at: 2026-05-26T18:38:41.635Z\n    host: s3-cloudfront\n')
  const deploys = checkOf(docOf(await status(dir, ['--offline', '--json'], {})), 'hosting.deploys')
  assert.equal(deploys.state, 'attention')
  assert.equal(deploys.detail.targets[0].retired, true)
  assert.match(deploys.lines[0], /\(2026-05-26\) is under `lastDeploy:`, which nothing reads — `npx uniweb doctor --fix deploy-yml-retired-key` moves it/)
})

test('control: with no other host, the check is skipped and says so', { timeout: 60_000 }, async () => {
  const deploys = checkOf(docOf(await status(project(), ['--offline', '--json'], {})), 'hosting.deploys')
  assert.equal(deploys.state, 'skipped')
})

test('⭐ services: what the live site has beside the request — in the shapes the backend sends', { timeout: 60_000 }, async () => {
  // Measured 2026-10-26 on uniweb.app: the stored request is rows, what the last publish
  // delivered is names. Read as rows alone, every live service read as none.
  const dir = project()
  writeFileSync(join(dir, 'site.yml'), "name: T\nfoundation: 'https://example.test/foundation/entry.js'\nservices:\n  submit: true\n  records: true\n  search: false\n")
  const site = { ...LIVE, services: [{ name: 'submit' }, { name: 'search', enabled: false }], last_published_services: ['submit', 'search'] }
  const services = checkOf(docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: answering({ site }) })), 'app.services')
  assert.deepEqual(services.detail, { asked: ['submit', 'records'], requested: ['submit'], live: ['submit', 'search'] })
  assert.equal(services.summary, 'Services on the live site: `submit`, `search`.')
  assert.ok(services.lines.some((l) => /^site\.yml asks for `records`, which the backend does not hold yet/.test(l)), services.lines.join('\n'))
  assert.ok(services.lines.some((l) => /^site\.yml turns off `search`, which the live site has/.test(l)), services.lines.join('\n'))
})

test("⭐ hosting.blueprint: once the site's backend has started, a change to blueprint.yml doesn't reach it", { timeout: 60_000 }, async () => {
  // The backend's status carries `backend_state`, `null` until a backend is started from the site, and
  // the stored request whole, its `backend` row's blueprint included (measured 2026-11-10 locally).
  const dir = project()
  writeFileSync(join(dir, 'site.yml'), "name: T\nfoundation: 'https://example.test/foundation/entry.js'\nservices:\n  backend: true\n")
  writeFileSync(join(dir, 'blueprint.yml'), "signup: invite_only\naccess:\n  '@acme/track': { all: { members: read } }\n")
  const held = { access: { '@acme/track': { all: { members: 'read' } } }, signup: 'invite_only' }
  const site = (backend_state, blueprint = held) => ({ ...LIVE, services: [{ name: 'backend', config: { blueprint } }], last_published_services: ['backend'], backend_state })
  const ask = async (s, args = ['--json']) => status(dir, ['--personal', ...args], { session: loggedIn, respond: answering({ site: s }) })

  const same = checkOf(docOf(await ask(site('active'))), 'hosting.blueprint')
  assert.equal(same.state, 'ok')
  assert.equal(same.summary, "blueprint.yml is how a backend started from this site begins, and this site's backend has started: a change to the file doesn't reach it.")
  assert.deepEqual(same.detail, { backend_state: 'active', differs: false })

  const differs = checkOf(docOf(await ask(site('active', { ...held, signup: 'open' }))), 'hosting.blueprint')
  assert.equal(differs.state, 'attention')
  assert.match(differs.summary, /the file here differs from what the site holds, and a push of it doesn't reach that backend\.$/)
  assert.deepEqual(differs.lines, ["The site's owner changes a running backend's settings in the backend's administration."])

  // Under Hosting, after the services the live site has.
  const shown = plain((await ask(site('active'), [])).output)
  assert.ok(shown.indexOf('a change to the file doesn') > shown.indexOf('Services on the live site: `backend`'), shown)
  assert.ok(shown.indexOf('Services on the live site') > shown.indexOf('Hosting'), shown)

  assert.equal(checkOf(docOf(await ask(site(null))), 'hosting.blueprint'), undefined, 'none started: the file is how it will begin')
  const { backend_state, ...older } = site('active')
  assert.equal(checkOf(docOf(await ask(older)), 'hosting.blueprint'), undefined, 'a backend older than the field says nothing')
})

test('a service requested and not live yet is the next publish, the person deciding', { timeout: 60_000 }, async () => {
  const site = { ...LIVE, services: [{ name: 'records' }], last_published_services: [] }
  const doc = docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ site }) }))
  assert.ok(checkOf(doc, 'app.services').lines.some((l) => /^Requested, not live yet: `records`/.test(l)))
  assert.equal(doc.next.find((s) => s.command === 'npx uniweb publish')?.ask, true)
})

test('a Google tag is never "not live yet": a publish does not report it, and nothing sells it', { timeout: 60_000 }, async () => {
  // Measured 2026-11-02 on uniwebapp.com: the tag live, and `last_published_services` naming the
  // others alone. Read as a service waiting, status asked for a publish after every publish.
  const site = { ...LIVE, services: [{ name: 'google', config: { id: 'G-X1' } }, { name: 'records' }], last_published_services: ['records'] }
  const doc = docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ site }) }))
  assert.deepEqual(checkOf(doc, 'app.services').lines.filter((l) => /not live yet/.test(l)), [])
  assert.equal(doc.next.find((s) => s.command === 'npx uniweb publish'), undefined)
})

test('an ad platform\'s row is never "not live yet" either: x and meta reach the host in its credentials map', { timeout: 60_000 }, async () => {
  // [backend, 2026-11-03] `last_published_services` lists what a publish addressed in the page's
  // `config.services`; the `x` and `meta` rows travel in the credentials map instead.
  const site = {
    ...LIVE,
    services: [{ name: 'x', config: { pixel: 'qlthw' } }, { name: 'meta', config: { pixel: '123' } }, { name: 'records' }],
    last_published_services: ['records']
  }
  const doc = docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ site }) }))
  assert.deepEqual(checkOf(doc, 'app.services').lines.filter((l) => /not live yet/.test(l)), [])
  assert.equal(doc.next.find((s) => s.command === 'npx uniweb publish'), undefined)
})

test('control: another service beside it still reads as waiting', { timeout: 60_000 }, async () => {
  const site = { ...LIVE, services: [{ name: 'google', config: { id: 'G-X1' } }, { name: 'records' }], last_published_services: [] }
  const doc = docOf(await status(project(), ['--personal', '--json'], { session: loggedIn, respond: answering({ site }) }))
  assert.ok(checkOf(doc, 'app.services').lines.some((l) => /^Requested, not live yet: `records` —/.test(l)))
})

// ── what moved on the backend with no file to show for it ────────────────────

/** A `.uwx` as `uwx` makes one, with a version for each of the document's items. */
const uwxWithItems = ({ doc, version, items }) =>
  createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ entries: [{ uuid: doc.$uuid, version, item_versions: items }] })) },
    { name: `entities/${doc.$uuid}.json`, data: Buffer.from(JSON.stringify(doc)) }
  ])

function itemBackend() {
  const state = { doc: realDoc(), version: 'v1', items: { P1: 'i1', S1: 'i1', S2: 'i1' } }
  const respond = async (url) => {
    if (url.includes(`/dev/site/status/${SITE}`)) return json(LIVE)
    if (url.includes(`/dev/site/content/pull/${SITE}`)) return new Response(uwxWithItems(state), { status: 200, headers: { etag: `"${state.version}"` } })
    if (url.includes(`/dev/site/folder/pull/${SITE}`)) return json(null, 404)
    return undefined
  }
  return { state, respond }
}

// ⛔ Until 2026-10-31 status said nothing changed there, and the push that followed was refused: the
// backend held newer versions of pages a mounted folder gave it, which a pull does not write.
test('⭐ newer versions on the backend and no file to show for them: said, with the pull first', { timeout: 60_000 }, async () => {
  const backend = itemBackend()
  const dir = await syncedRepo(backend)
  backend.state.version = 'v2'
  backend.state.items = { ...backend.state.items, S2: 'i2' }
  const doc = docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: backend.respond }))
  const changes = checkOf(doc, 'app.changes')
  assert.equal(changes.state, 'attention', JSON.stringify(changes))
  assert.match(changes.summary, /^The backend moved with no file here to show it/)
  assert.equal(changes.detail.itemsBehind, 1)
  assert.equal(doc.next[0]?.command, 'npx uniweb pull', JSON.stringify(doc.next))
})

test('CONTROL — the versions this copy last saw: nothing changed', { timeout: 60_000 }, async () => {
  const backend = itemBackend()
  const dir = await syncedRepo(backend)
  const changes = checkOf(docOf(await status(dir, ['--personal', '--json'], { session: loggedIn, respond: backend.respond })), 'app.changes')
  assert.equal(changes.state, 'ok', JSON.stringify(changes))
})

// ── a site whose folder moved ───────────────────────────────────────────────

test('⭐ a moved site: status says so and proposes the pull, and calls nothing changed that is not', { timeout: 60_000 }, async () => {
  const backend = movingBackend()
  const dir = await syncedRepo(backend)
  const top = join(dir, '..')
  mkdirSync(join(top, 'web'))
  git(top, ['mv', 'site', 'web/site'])
  git(top, ['commit', '-qm', 'one folder per project'])
  const doc = docOf(await status(join(top, 'web/site'), ['--personal', '--json'], { session: loggedIn, respond: backend.respond }))
  const changes = checkOf(doc, 'app.changes')
  assert.match(changes.summary, /^The site's folder moved from site since it last synced, and its files say what the backend holds/, JSON.stringify(changes))
  assert.equal(doc.next[0]?.command, 'npx uniweb pull', JSON.stringify(doc.next))
  assert.doesNotMatch(checkOf(doc, 'app.unpushed').summary, /\d+ files? here holds? changes/)
})

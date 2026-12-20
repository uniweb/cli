/**
 * ⭐ A PULL BRINGS WHAT THE BACKEND CHANGED, NEVER HOW AN OLDER VERSION READ A FILE.
 *
 * The backend holds each page, section and record as the version that pushed it read its file. A later
 * one may read the same file better: a heading an older one dropped, a setting it did not know. Nobody
 * edited anything, and the backend's copy lacks the words until the next push sends them. A pull before
 * that push writes the backend's content onto the last sync point, and takes every difference as the
 * backend's change.
 *
 * ⛔ Until 2026-12-20 it therefore took the words out of the author's file, merged with no conflict, and
 * `uniweb status` named the file as changed on the backend. Found on a site whose translations opened
 * with a divider: a release that read their first card again was about to delete it from three files.
 *
 * An older version is played here by what it leaves behind: its reading of a file, pushed and banked,
 * and the commit it found nothing new to send from, which holds the file with the words it did not read.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { siteProjectToDocument, createZip, readZip } from '@uniweb/build/uwx'
import { tmp, runVerb } from './helpers/run-verb.js'

const A = 'http://dev.test'
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const w = (root, rel, body) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), body)
}
const read = (root, rel) => readFileSync(join(root, rel), 'utf8')
const commitAll = (cwd, msg) => {
  git(cwd, 'add', '-A')
  if (git(cwd, 'status', '--porcelain').trim()) git(cwd, 'commit', '-qm', msg)
  return git(cwd, 'rev-parse', 'HEAD').trim()
}

const GUIDE = '# Guide\n\nRead this first.\n'
const GUIDE_FR = '# Guide\n\nCommencez ici.\n'
const HELLO = 'First words.\n'

const article = {
  name: '@acme/article',
  sections: {
    article: {
      brief: true,
      fields: {
        title: { type: 'string', localized: true },
        body: { type: 'text', format: 'markdown', localized: true }
      }
    }
  }
}

// A project as it is after its first sync: the site in `site/`, in English and French, its guide
// translated whole by hand, and one record.
function project({ siteYml = '', files = {} } = {}) {
  const repo = tmp('uw-reread-')
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.name', 't')
  git(repo, 'config', 'user.email', 't@t')
  w(repo, '.gitignore', '.uniweb\nnode_modules\n')
  w(repo, 'site/site.yml', "name: S\nfoundation: '@acme/base@1.0.0'\nindex: home\nlanguages: [en, fr]\nqueries:\n  articles:\n    schema: '@/article'\n" + siteYml)
  w(repo, 'site/package.json', JSON.stringify({ name: 's', dependencies: { uniweb: '*' } }))
  w(repo, 'site/sync.json', JSON.stringify({ version: 1, backends: { [A]: { site: { uuid: 'SITE' }, records: { R1: 'R1' } } } }, null, 2) + '\n')
  w(repo, 'site/pages/home/page.yml', 'title: Home\n')
  w(repo, 'site/pages/home/hero.md', '---\ntype: Section\n---\n\n# Welcome\n')
  w(repo, 'site/pages/guide/page.yml', 'title: Guide\n')
  w(repo, 'site/pages/guide/1-start.md', `---\ntype: Section\n---\n\n${GUIDE}`)
  w(repo, 'site/locales/freeform/fr/pages/guide/start.md', GUIDE_FR)
  w(repo, 'site/records/article/hello.md', `---\n$uuid: R1\ntitle: Hello\n---\n\n${HELLO}`)
  for (const [rel, body] of Object.entries(files)) w(repo, rel, body)
  commitAll(repo, 'create')
  return repo
}

// A record as a backend holds it, and the name its folder gives it.
const articleOf = (uuid, name, title, body) => ({ name, doc: { $uuid: uuid, $schema: '@acme/article', article: { title: { en: title }, body: { en: body } } } })
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
const jsonOf = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const slugOf = (r) => r.slug?.en ?? r.slug

// An object as a backend stores it: its keys in the store's order, shortest first.
const stored = (v) =>
  Array.isArray(v)
    ? v.map(stored)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort((a, b) => a.length - b.length || (a < b ? -1 : 1)).map((k) => [k, stored(v[k])]))
      : v

// Each item's version as a backend tokens one: its own content. Never `settings`' uuid, which the
// backend mints for the one row it holds.
function itemVersions(doc) {
  const out = {}
  const walk = (r) => {
    const { $children, page_sections, ...own } = r
    out[r.$uuid] = hash(own)
    for (const x of page_sections || []) walk(x)
    for (const x of $children || []) walk(x)
  }
  for (const p of doc.pages) walk(p)
  for (const one of [doc.info, doc.settings, ...(doc.queries || [])]) if (one?.$uuid) walk(one)
  return out
}

/**
 * The site as a backend holds it: what the files push at the moment it is made, each item with its uuid.
 * `pins` gives an item a version of its own, for content nothing in the app touched.
 */
async function backendOf(repo) {
  const doc = await siteProjectToDocument(join(repo, 'site'), { scope: 'acme' })
  doc.$uuid = 'SITE'
  const stamp = (r, key) => {
    r.$uuid = `u-${key}`
    for (const s of r.page_sections || []) s.$uuid = `u-${key}#${s.$id}`
    for (const c of r.$children || []) stamp(c, `${key}/${slugOf(c)}`)
  }
  for (const p of doc.pages) stamp(p, slugOf(p))
  doc.info.$uuid = 'u-info'
  if (doc.settings) doc.settings.$uuid = 'u-settings'
  for (const q of doc.queries || []) q.$uuid = `u-query-${q.name}`
  const state = {
    site: doc,
    pins: {},
    records: [articleOf('R1', 'hello', 'Hello', HELLO)],
    sent: []
  }
  const versions = () => ({ ...itemVersions(state.site), ...state.pins })
  const archive = (init, entries) => {
    const etag = `"${hash(entries)}"`
    if (init?.headers?.['If-None-Match'] === etag) return new Response(null, { status: 304 })
    return new Response(
      createZip([
        { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'uwx/1', entries: entries.map(({ doc: d, ...e }) => e) })) },
        ...entries.map((e) => ({ name: e.file, data: Buffer.from(JSON.stringify(stored(e.doc))) }))
      ]),
      { status: 200, headers: { etag } }
    )
  }
  const folder = () => ({
    $uuid: 'F1',
    $schema: '@uniweb/folder',
    contents: state.records.map(({ doc, name }) => ({ kind: 'ref', name, $uuid: `PL-${doc.$uuid}`, entry: { schema: '@acme/article', entity: doc.$uuid } }))
  })
  const respond = (url, init) => {
    if (url.endsWith('/dev/config')) return jsonOf({})
    if (url.includes('/dev/registry/data-schemas/acme/article')) return jsonOf(article)
    if (url.includes('/dev/site/content/pull/SITE'))
      return archive(init, [{ kind: 'entity', uuid: 'SITE', file: 'entities/SITE.json', version: hash(state.site), item_versions: versions(), doc: state.site }])
    if (url.includes('/dev/site/folder/pull/SITE'))
      return archive(init, [
        { kind: 'entity', uuid: 'F1', file: 'entities/F1.json', version: hash(folder()), doc: folder() },
        ...state.records.map(({ doc }) => ({ kind: 'entity', uuid: doc.$uuid, file: `entities/${doc.$uuid}.json`, version: hash(doc), doc }))
      ])
    if (url.includes('/dev/site/content')) {
      const zip = readZip(Buffer.from(init.body))
      const manifest = JSON.parse(zip.get('manifest.json').toString('utf8'))
      const site = JSON.parse(zip.get('entities/site-content.json').toString('utf8'))
      state.sent.push({ site, entry: manifest.entries.find((e) => e.file === 'entities/site-content.json') })
      // Stored as sent, each single row's uuid filled in, and the pins gone: a push moves what it changes.
      state.site = { ...structuredClone(site), $uuid: 'SITE' }
      state.site.info.$uuid = 'u-info'
      if (state.site.settings) state.site.settings.$uuid = 'u-settings'
      state.pins = {}
      return jsonOf({ siteContentUuid: 'SITE', report: { finalized: [{ index: 0, uuid: 'SITE', changed: true, version: hash(state.site), item_versions: versions(), document: state.site }] } })
    }
    return jsonOf(null, 404)
  }
  return { state, opts: { session: { version: 2, current: A, sessions: { [A]: { token: 't' } } }, env: { UNIWEB_WORKSPACE: 'personal' }, respond } }
}

const pageOf = (be, slug) => be.state.site.pages.find((p) => slugOf(p) === slug)
const textOf = (doc) => JSON.stringify(doc)
// An author's edit in the app, on another page than the guide.
function heroEdited(be, text = 'Welcome, everyone') {
  const content = pageOf(be, 'home').page_sections[0].content
  const body = content.type === 'doc' ? content : content.en
  body.content.find((n) => n.type === 'heading').content = [{ type: 'text', text }]
}

const verbs = async () => ({
  pull: (await import('../src/commands/pull.js')).pull,
  push: (await import('../src/commands/push.js')).push,
  ...(await import('../src/backend/site-sync.js')),
  ...(await import('../src/utils/sync-point.js'))
})

const RECORD = 'site/records/article/hello.md'
const START = 'site/pages/guide/1-start.md'
const START_FR = 'site/locales/freeform/fr/pages/guide/start.md'
const HERO = 'site/pages/home/hero.md'
const withWords = `---\ntype: Section\n---\n\n# Before you begin\n\n${GUIDE}`

/** A copy after its first sync. Its `run` is a verb that has to succeed and to bank what it did. */
async function synced(opts) {
  const { pull } = await verbs()
  const repo = project(opts)
  const be = await backendOf(repo)
  const siteDir = join(repo, 'site')
  const run = async (verb, args = []) => {
    const r = await runVerb(siteDir, verb, args, be.opts)
    assert.equal(r.exitCode, 0, r.output)
    assert.doesNotMatch(r.output, /could not re-bank/)
    return r
  }
  await run(pull)
  commitAll(repo, 'synced')
  return { repo, siteDir, be, run }
}

/**
 * …synced by an older version, which read `files` (path → what they say now) as they were when it first
 * pushed them: it found nothing new to send, and kept the commit as one that holds what the backend has
 * (`holdUnchangedPush`).
 */
async function readByAnOlderVersion(files, opts) {
  const { writeSyncPoint } = await verbs()
  const copy = await synced(opts)
  for (const [rel, body] of Object.entries(files)) w(copy.repo, rel, body)
  writeSyncPoint(copy.siteDir, A, commitAll(copy.repo, 'the words it did not read'))
  return copy
}

test('⭐ words this version reads in a page, which the last push did not, stay in the file, and the next push sends them', { timeout: 120_000 }, async () => {
  const { pull, push, probeUnpushed } = await verbs()
  const { repo, siteDir, be, run } = await readByAnOlderVersion({ [START]: withWords })
  heroEdited(be)

  const dry = await run(pull, ['--dry-run'])
  assert.match(dry.output, /pages\/home\/hero\.md/)
  assert.doesNotMatch(dry.output, /1-start\.md/, 'a dry run names what the app changed, and only that')

  const pulled = await run(pull)
  assert.equal(read(repo, START), withWords, `the words were taken out:\n${pulled.output}`)
  assert.match(read(repo, HERO), /Welcome, everyone/, "and the app's edit arrived")
  assert.match(pulled.output, /does not have yet[^]*pages\/guide\/1-start\.md/, 'it names the file that says more')
  assert.equal(git(repo, 'status', '--porcelain').trim(), '')

  assert.equal((await probeUnpushed(siteDir, { backend: A })).changed, 1, "the site's content waits to be sent")
  const version = itemVersions(be.state.site)['u-guide#start']
  await run(push)
  const { site, entry } = be.state.sent.at(-1)
  assert.match(textOf(site.pages.find((p) => p.slug === 'guide' || p.slug?.en === 'guide')), /Before you begin/)
  assert.equal(entry.item_base_versions['u-guide#start'], version, 'sent as a change to the version this copy holds')
  assert.equal((await probeUnpushed(siteDir, { backend: A })).changed, 0)

  heroEdited(be, 'Welcome back')
  const after = await run(pull)
  assert.equal(read(repo, START), withWords)
  assert.doesNotMatch(after.output, /does not have yet/, 'and nothing is left to say')
})

test('⭐ a translation written whole keeps the words this version reads in it', { timeout: 60_000 }, async () => {
  const { pull } = await verbs()
  const fr = `# Avant de commencer\n\n${GUIDE_FR}`
  const { repo, be, run } = await readByAnOlderVersion({ [START_FR]: fr })
  heroEdited(be)

  const r = await run(pull)
  assert.equal(read(repo, START_FR), fr, r.output)
  assert.match(r.output, /does not have yet[^]*pages\/guide\/1-start\.md \(fr\)/, 'named as its French, the source saying nothing new')
})

test('⭐ a translation kept by its texts stays so', { timeout: 60_000 }, async () => {
  const { pull } = await verbs()
  const { computeHash } = await import('@uniweb/build/i18n')
  const FR = 'site/locales/fr.json'
  const said = { [computeHash('link')]: 'lien' }
  const { repo, be, run } = await readByAnOlderVersion(
    { [FR]: JSON.stringify({ ...said, [computeHash('Where next')]: 'Ensuite' }, null, 2) + '\n' },
    {
      files: {
        'site/pages/next/page.yml': 'title: Next\n',
        'site/pages/next/1-links.md': '---\ntype: Section\n---\n\n# Where next\n\n[link](/guide){target=_blank class=quiet}\n\n[link](/home){target=_self class=quiet}\n',
        [FR]: JSON.stringify(said, null, 2) + '\n'
      }
    }
  )
  heroEdited(be)

  const r = await run(pull)
  assert.match(r.output, /does not have yet[^]*pages\/next\/1-links\.md \(fr\)/)
  assert.match(read(repo, FR), /Ensuite/, r.output)
  assert.ok(!existsSync(join(repo, 'site/locales/freeform/fr/pages/next')), 'and is not written as a file of its own')
})

test('⭐ keys this version reads stay in page.yml and site.yml, and one only the backend holds still arrives', { timeout: 60_000 }, async () => {
  const { pull } = await verbs()
  const { repo, be, run } = await readByAnOlderVersion({ 'site/pages/guide/page.yml': 'title: Guide\ndescription: Start with this.\n' })
  w(repo, 'site/site.yml', read(repo, 'site/site.yml') + 'keywords: [guides, starting]\n')
  ;(await verbs()).writeSyncPoint(join(repo, 'site'), A, commitAll(repo, 'and keywords'))
  // What an older pull did not know how to write: the page as the backend has held it all along.
  be.state.pins['u-guide'] = itemVersions(be.state.site)['u-guide']
  pageOf(be, 'guide').label = { en: 'Start here' }

  const r = await run(pull)
  const page = read(repo, 'site/pages/guide/page.yml')
  assert.match(page, /description: Start with this\./, r.output)
  assert.match(page, /label: Start here/, 'a key only the backend holds')
  assert.match(read(repo, 'site/site.yml'), /keywords: \[guides, starting\]/, r.output)
})

test('⭐ a record keeps the words this version reads in it and in its translation', { timeout: 60_000 }, async () => {
  const { pull, probeUnpushed } = await verbs()
  const recordFr = 'site/locales/freeform/fr/records/article/hello.md'
  const hello = `---\n$uuid: R1\ntitle: Hello\n---\n\n# Before the words\n\n${HELLO}`
  const { repo, siteDir, be, run } = await readByAnOlderVersion({ [RECORD]: hello, [recordFr]: 'Premiers mots.\n' })
  // A record added in the app.
  be.state.records.push(articleOf('R2', 'second', 'Second', 'More words.\n'))

  const r = await run(pull)
  assert.equal(read(repo, RECORD), hello, r.output)
  assert.equal(read(repo, recordFr), 'Premiers mots.\n', r.output)
  assert.match(read(repo, 'site/records/article/second.md'), /More words\./, 'and the one added in the app arrived')
  assert.match(r.output, /does not have yet[^]*records\/article\/hello\.md/)
  assert.equal((await probeUnpushed(siteDir, { backend: A })).changed, 2, 'the record waits to be sent, with the folder that places it')
})

test('CONTROL — a file that reads as it did takes what the backend holds, its version unmoved', { timeout: 60_000 }, async () => {
  const { pull } = await verbs()
  const { repo, be, run } = await synced()
  // What an older pull wrote wrong, or a backend cleaned: the files never said it.
  be.state.pins['u-guide#start'] = itemVersions(be.state.site)['u-guide#start']
  pageOf(be, 'guide').page_sections[0].content.en.content.at(-1).content = [{ type: 'text', text: 'It costs *5*.' }]

  const r = await run(pull)
  assert.match(read(repo, START), /It costs \\\*5\\\*\./, r.output)
})

test("CONTROL — the app's edit of a section arrives, whatever more its file says", { timeout: 60_000 }, async () => {
  const { pull } = await verbs()
  const { repo, be, run } = await readByAnOlderVersion({ [START]: withWords })
  pageOf(be, 'guide').page_sections[0].content.en.content.at(-1).content = [{ type: 'text', text: 'Edited in the app.' }]

  const r = await run(pull)
  assert.match(read(repo, START), /Edited in the app\./, r.output)
})

test('CONTROL — a branch behind the last sync takes what the backend has changed since', { timeout: 60_000 }, async () => {
  const { pull } = await verbs()
  const { repo, be, run } = await synced()
  git(repo, 'branch', 'older')
  pageOf(be, 'guide').page_sections[0].content.en.content.at(-1).content = [{ type: 'text', text: 'Edited in the app.' }]
  await run(pull)
  git(repo, 'checkout', '-q', 'older')

  const r = await run(pull)
  assert.match(read(repo, START), /Edited in the app\./, r.output)
})

test('CONTROL — --force takes what the backend holds, the words it lacks gone', { timeout: 60_000 }, async () => {
  const { pull } = await verbs()
  const { repo, run } = await readByAnOlderVersion({ [START]: withWords })
  await run(pull, ['--force'])
  assert.doesNotMatch(read(repo, START), /Before you begin/)
})

test('⭐ a pull that takes only records leaves the words of a page to be sent', { timeout: 60_000 }, async () => {
  const { pull, probeUnpushed } = await verbs()
  const { repo, siteDir, be, run } = await readByAnOlderVersion({ [START]: withWords })
  be.state.records.push(articleOf('R2', 'second', 'Second', 'More words.\n'))
  const r = await run(pull)
  assert.match(r.output, /content: unchanged \(304\)/)
  assert.equal(read(repo, START), withWords)
  assert.equal((await probeUnpushed(siteDir, { backend: A })).changed, 1, r.output)
})

test('⭐ what a mounted folder gained since the last push still waits to be sent after a pull', { timeout: 60_000 }, async () => {
  const { pull, probeUnpushed } = await verbs()
  const docs = tmp('uw-reread-docs-')
  git(docs, 'init', '-q')
  git(docs, 'config', 'user.name', 't')
  git(docs, 'config', 'user.email', 't@t')
  w(docs, 'folder.yml', 'title: Docs\n')
  w(docs, 'intro.md', '# Intro\n')
  commitAll(docs, 'create')
  const { repo, siteDir, be, run } = await synced({ siteYml: `paths:\n  pages/docs: ${docs}\n` })
  assert.equal((await probeUnpushed(siteDir, { backend: A })).changed, 0, 'CONTROL — synced')
  w(docs, 'next.md', '# Next\n')
  commitAll(docs, 'a page')
  assert.equal((await probeUnpushed(siteDir, { backend: A })).changed, 1, 'CONTROL — before the pull')
  heroEdited(be)
  const r = await run(pull)
  assert.match(read(repo, HERO), /Welcome, everyone/)
  assert.equal((await probeUnpushed(siteDir, { backend: A })).changed, 1, r.output)
})

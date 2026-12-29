/**
 * ⭐ WHAT A SITE'S OWNER DOES IN THE APP STANDS HOWEVER OFTEN A DEVELOPER PUSHES BEFORE CATCHING UP.
 *
 * Only a pull takes the app's changes into the files. A push's answer shows them too, since it carries the
 * whole site as the backend now holds it, and a copy that recorded that as its own forgot what its files
 * still lacked: the next push then sent the files over it.
 *
 * ⛔ Until 2026-12-28, for a developer who pushed or published TWICE without a pull (each measured with the
 * released CLI, on a local backend, exit 0 and nothing said):
 *
 *   - a page, a section, a layout section or a query the owner had deleted came back, since 2026-11-13:
 *     the first push's answer no longer held it, so its `$uuid` and its version were dropped, and the second
 *     sent the files' copy as something new;
 *   - a page set as a draft was public again, and an option set on a section whose file has none was gone:
 *     a unit was compared on the keys its file sends, so the site's version was banked as the files' own.
 *
 * So those cases push twice. One push proves nothing: both faults were in what the first left behind.
 *
 * ⛔ And the everyday way, a pull and then a push (`uniweb sync`), brought back what the pull had left in the
 * files, until the same day: the last of anything (a page's last section, the last page below another, the
 * whole layout, a query), and whatever the owner had cleared for the whole site.
 *
 * The backend below holds one site and keeps the rule of the real one, row by row
 * (`project-a-push-deletes-only-rows-it-has-seen.md`): an item stated as at the version held leaves the
 * site's copy standing, a deletion included; one that both sides changed refuses the push; and one that
 * carries a `$uuid` the site no longer holds, with no version held, is refused too.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
const commitAll = (cwd, msg) => {
  git(cwd, 'add', '-A')
  if (git(cwd, 'status', '--porcelain').trim()) git(cwd, 'commit', '-qm', msg)
}
const jsonOf = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const clone = (v) => JSON.parse(JSON.stringify(v))
/** A document as the backend hands it back: a list with nothing in it is left out. */
const asSent = (v) =>
  Array.isArray(v)
    ? v.map(asSent)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !([...LISTS, ...TOP].includes(k) && x?.length === 0)).map(([k, x]) => [k, asSent(x)]))
      : v

// ─── the backend ─────────────────────────────────────────────────────────────

const LISTS = ['page_sections', '$children']
const TOP = ['pages', 'layout_sections', 'queries', 'services']
const sorted = (v) =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v
/** What an item says: its own keys, neither its identity nor the items below it. */
const says = (item) => Object.fromEntries(Object.entries(item).filter(([k]) => !k.startsWith('$') && !LISTS.includes(k)))
const versionOf = (item) => createHash('sha256').update(JSON.stringify(sorted(says(item)))).digest('hex').slice(0, 16)

/** Every item of a document, by `$uuid`, with the list that holds it. */
function itemsOf(doc) {
  const out = new Map()
  const walk = (list) => {
    for (const item of list || []) {
      out.set(item.$uuid, { item, list })
      for (const key of LISTS) walk(item[key])
    }
  }
  for (const key of TOP) walk(doc[key])
  for (const key of ['info', 'settings']) if (doc[key]) out.set(doc[key].$uuid, { item: doc[key], list: null })
  return out
}

async function backendOf(site) {
  const doc = await siteProjectToDocument(site, { scope: 'acme' })
  let minted = 0
  const stamp = (list) => {
    for (const item of list || []) {
      item.$uuid ??= `U${++minted}`
      for (const key of LISTS) stamp(item[key])
    }
  }
  for (const key of TOP) stamp(doc[key])
  doc.$uuid = 'SITE'
  doc.info.$uuid = 'INFO'
  if (doc.settings) doc.settings.$uuid = 'SETTINGS'
  const state = { doc, pushes: 0 }

  const versions = () => Object.fromEntries([...itemsOf(state.doc)].map(([uuid, { item }]) => [uuid, versionOf(item)]))
  const archive = (init) => {
    const etag = `"${createHash('sha256').update(JSON.stringify(state.doc)).digest('hex').slice(0, 16)}"`
    if (init?.headers?.['If-None-Match'] === etag) return new Response(null, { status: 304 })
    const entry = { kind: 'entity', uuid: 'SITE', file: 'entities/SITE.json', version: etag, item_versions: versions() }
    const members = [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'uwx/1', entries: [entry] })) },
      { name: 'entities/SITE.json', data: Buffer.from(JSON.stringify(asSent(state.doc))) }
    ]
    return new Response(createZip(members), { status: 200, headers: { etag } })
  }
  const take = (body) => {
    const zip = readZip(Buffer.from(body))
    const entry = JSON.parse(zip.get('manifest.json').toString('utf8')).entries[0]
    const sent = JSON.parse(zip.get(entry.file).toString('utf8'))
    const base = entry.item_base_versions ?? {}
    // A row of a keyed Section is found by its name, whatever `$uuid` it carries.
    for (const key of ['queries', 'services']) {
      for (const row of sent[key] || []) row.$uuid ??= (state.doc[key] || []).find((r) => r.name === row.name)?.$uuid
    }
    for (const key of ['info', 'settings']) if (sent[key]) sent[key].$uuid = state.doc[key]?.$uuid
    const stored = itemsOf(state.doc)
    const stated = new Set()
    const stale = []
    const unknown = []
    const judge = (list) =>
      (list || []).flatMap((item) => {
        const uuid = item.$uuid
        const below = {}
        for (const key of LISTS) if (item[key]) below[key] = judge(item[key])
        if (!uuid) return [{ ...item, ...below, $uuid: `U${++minted}` }]
        stated.add(uuid)
        const mine = versionOf(item)
        const there = stored.get(uuid)?.item
        if (!there) {
          if (!base[uuid]) unknown.push(uuid)
          else if (base[uuid] !== mine) stale.push(uuid)
          return [] // the deletion stands
        }
        const theirs = versionOf(there)
        const standing = { ...clone(says(there)), ...below, $uuid: uuid }
        if (mine === theirs || base[uuid] === mine) return [standing]
        if (base[uuid] === theirs) return [{ ...item, ...below }]
        stale.push(uuid)
        return [standing]
      })
    const next = { ...clone(state.doc) }
    for (const key of TOP) if (sent[key] || state.doc[key]) next[key] = judge(sent[key])
    for (const key of ['info', 'settings']) if (sent[key]) next[key] = judge([sent[key]])[0]
    // What the push left out: deleted where it holds the version and nobody changed it, else kept.
    const landed = itemsOf(next)
    for (const [uuid, { item, list }] of stored) {
      if (stated.has(uuid) || !list) continue
      if (base[uuid] && base[uuid] === versionOf(item)) continue
      if (base[uuid]) stale.push(uuid)
      const [parent, key] = parentOf(state.doc, uuid)
      const into = parent ? landed.get(parent)?.item : next
      if (into && !landed.has(uuid)) (into[key] ??= []).push(clone(item))
    }
    if (unknown.length) return jsonOf({ status: 409, title: 'This push would bring back items removed on the site', reason: 'unknown_uuid', item_uuids: unknown }, 409)
    if (stale.length) return jsonOf({ status: 409, title: 'Conflict', reason: 'stale_base', stale_items: stale }, 409)
    state.doc = next
    state.pushes++
    return jsonOf({ report: { finalized: [{ index: 0, uuid: 'SITE', changed: true, version: `v${state.pushes}`, item_versions: versions(), document: asSent(state.doc) }] } })
  }
  const respond = (url, init) => {
    if (url.endsWith('/dev/config')) return jsonOf({})
    if (url.includes('/dev/registry/data-schemas/acme/article')) return jsonOf(MODEL)
    if (url.includes('/dev/site/content/pull/SITE')) return archive(init)
    if (url.includes('/dev/site/content/push/SITE')) return take(init.body)
    return jsonOf(null, 404)
  }
  const find = (test) => [...itemsOf(state.doc).values()].find(({ item }) => test(item))
  const page = (slug) => find((i) => i.slug?.en === slug || i.slug === slug)
  const section = (slug, id) => page(slug).item.page_sections.find((s) => s.stable_id === id)
  return {
    state,
    page,
    section,
    /** The owner deletes an item: a page, a section, a query. */
    remove: ({ item, list }) => list.splice(list.indexOf(item), 1),
    pages: () => state.doc.pages.map((p) => p.slug?.en ?? p.slug),
    sections: (slug) => page(slug).item.page_sections.map((s) => s.stable_id),
    named: (key) => (state.doc[key] || []).map((r) => r.name).sort(),
    row: (key, name) => ({ list: state.doc[key], item: state.doc[key].find((r) => r.name === name) }),
    opts: { session: { version: 2, current: A, sessions: { [A]: { token: 't' } } }, env: { UNIWEB_WORKSPACE: 'personal' }, respond }
  }
}
function parentOf(doc, uuid) {
  for (const key of TOP) if ((doc[key] || []).some((i) => i.$uuid === uuid)) return [null, key]
  for (const [at, { item }] of itemsOf(doc)) for (const key of LISTS) if ((item[key] || []).some((i) => i.$uuid === uuid)) return [at, key]
  return [null, null]
}

// ─── the project ─────────────────────────────────────────────────────────────

// The type its query asks for, as the registry answers it.
const MODEL = {
  name: '@acme/article',
  sections: { article: { brief: true, fields: { title: { type: 'string', localized: true }, body: { type: 'text', format: 'markdown', localized: true } } } }
}

const verbs = async () => ({ pull: (await import('../src/commands/pull.js')).pull, push: (await import('../src/commands/push.js')).push })
const SITE_YML = [
  'name: S',
  "foundation: '@acme/base@1.0.0'",
  'index: home',
  'pages: [home, about, contact]',
  'services:',
  '  search: true',
  '  records: true',
  ''
].join('\n')

/** A project in git, in step with the backend: three pages, which it took by a pull. `files`, more of the site's. */
async function synced({ inGit = true, siteYml = SITE_YML, files = {} } = {}) {
  const { pull, push } = await verbs()
  const repo = tmp('uw-app-did-')
  w(repo, 'site/site.yml', siteYml)
  w(repo, 'site/package.json', JSON.stringify({ name: 's', dependencies: { uniweb: '*' } }))
  w(repo, 'site/sync.json', JSON.stringify({ version: 1, backends: { [A]: { site: { uuid: 'SITE' } } } }, null, 2) + '\n')
  for (const page of ['home', 'about', 'contact']) {
    w(repo, `site/pages/${page}/page.yml`, `title: ${page}\nsections: [intro, more]\n`)
    for (const id of ['intro', 'more']) w(repo, `site/pages/${page}/${id}.md`, `---\ntype: Section\n---\n\n# ${page} ${id}\n`)
  }
  w(repo, 'site/layout/header.md', '---\ntype: Header\n---\n\n# S\n')
  w(repo, 'site/layout/footer.md', '---\ntype: Footer\n---\n\nThe end.\n')
  for (const [rel, body] of Object.entries(files)) w(repo, `site/${rel}`, body)
  if (inGit) {
    git(repo, 'init', '-q')
    git(repo, 'config', 'user.name', 't')
    git(repo, 'config', 'user.email', 't@t')
    w(repo, '.gitignore', '.uniweb\nnode_modules\n')
    commitAll(repo, 'create')
  }
  const site = join(repo, 'site')
  const be = await backendOf(site)
  const run = (verb, args = []) => runVerb(site, verb, args, be.opts)
  const did = async (verb, args) => {
    const r = await run(verb, args)
    assert.equal(r.exitCode, 0, r.output)
    return r
  }
  await did(pull, inGit ? [] : ['--force'])
  if (inGit) commitAll(repo, 'synced')
  let edits = 0
  /** The developer adds a line to a file, and pushes. Returns the push. */
  const editAndPush = async (rel = 'pages/home/intro.md') => {
    appendFileSync(join(site, rel), `\nLine ${++edits}.\n`)
    if (inGit) commitAll(repo, `line ${edits}`)
    return run(push)
  }
  const twice = async () => {
    const pushes = []
    for (let i = 0; i < 2; i++) {
      const r = await editAndPush()
      assert.equal(r.exitCode, 0, r.output)
      pushes.push(r.output)
    }
    assert.match(JSON.stringify(be.section('home', 'intro')), /Line 2/, 'control: the developer’s own edits landed')
    return pushes
  }
  const read = (rel) => readFileSync(join(site, rel), 'utf8')
  return { repo, site, be, run, did, pull, push, editAndPush, twice, read, has: (rel) => existsSync(join(site, rel)) }
}

// ─── what the owner did stands, twice, is said, and a pull takes it ──────────

test('⭐ a page deleted in the app stays deleted through two pushes, and the next pull takes it out of the files', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, has, run, push } = await synced()
  be.remove(be.page('contact'))
  const said = await twice()
  assert.deepEqual(be.pages(), ['home', 'about'])
  for (const output of said) assert.match(output, /Removed on the backend by someone else, still in your files: .*pages\/contact\/page\.yml/)

  await did(pull)
  assert.equal(has('pages/contact'), false, 'the page left the files')
  assert.equal(has('pages/about/page.yml'), true)
  assert.match((await run(push)).output, /Nothing to push/)
  assert.deepEqual(be.pages(), ['home', 'about'])
})

test('⭐ a section and a layout section deleted in the app stay deleted through two pushes', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, has } = await synced()
  be.remove({ list: be.page('about').item.page_sections, item: be.section('about', 'more') })
  be.remove({ list: be.state.doc.layout_sections, item: be.state.doc.layout_sections.find((s) => s.type === 'Footer') })
  const said = await twice()
  assert.deepEqual(be.sections('about'), ['intro'])
  assert.deepEqual(be.state.doc.layout_sections.map((s) => s.type), ['Header'])
  for (const output of said) assert.match(output, /Removed on the backend by someone else, still in your files: layout\/footer\.md, pages\/about\/more\.md/)
  await did(pull)
  assert.equal(has('pages/about/more.md'), false)
  assert.equal(has('layout/footer.md'), false)
})

test('⭐ a page set as a draft in the app stays one through two pushes, and a pull writes it', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, read } = await synced()
  be.page('about').item.hidden = true
  const said = await twice()
  assert.equal(be.page('about').item.hidden, true, 'visitors still do not see it')
  for (const output of said) assert.match(output, /Changed on the backend by someone else, not in your files yet: pages\/about\/page\.yml/)
  await did(pull)
  assert.match(read('pages/about/page.yml'), /hidden: true/)
})

test('⭐ an option set in the app on a section whose file has none stays through two pushes', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, read } = await synced()
  assert.equal(be.section('about', 'more').params, undefined, 'control: its file sends no options')
  be.section('about', 'more').params = { layout: 'wide' }
  const said = await twice()
  assert.deepEqual(be.section('about', 'more').params, { layout: 'wide' })
  for (const output of said) assert.match(output, /Changed on the backend by someone else, not in your files yet: pages\/about\/more\.md/)
  await did(pull)
  assert.match(read('pages/about/more.md'), /layout: wide/)
})

const QUERIES = "queries:\n  # what the blog shows\n  articles:\n    schema: '@/article'\n"

test('⭐ a query deleted in the app stays deleted through two pushes, and a pull takes it out of `site.yml`', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, read, editAndPush } = await synced({ siteYml: SITE_YML + QUERIES })
  assert.deepEqual(be.named('queries'), ['articles'], 'control: the site had it')
  be.remove(be.row('queries', 'articles'))
  await twice()
  assert.deepEqual(be.named('queries'), [])
  await did(pull)
  assert.doesNotMatch(read('site.yml'), /queries|articles/)
  assert.match(read('site.yml'), /services:/, 'the rest of the file stays')
  // ⛔ The site's only query kept its `$uuid` here, so this push was refused, with advice to pull.
  assert.equal((await editAndPush()).exitCode, 0)
  assert.deepEqual(be.named('queries'), [])
})

// ─── and so does the everyday way, a pull and then a push ────────────────────

test('⭐ the last of anything deleted in the app leaves the files with the next pull, and the push after it brings none back', { timeout: 120_000 }, async () => {
  const { be, did, pull, has, editAndPush } = await synced({
    files: { 'pages/about/team/page.yml': 'title: team\n', 'pages/about/team/people.md': '---\ntype: Section\n---\n\n# Team\n' }
  })
  const about = be.page('about').item
  assert.equal(about.$children.length, 1, 'control: one page below it')
  about.$children = []
  be.page('contact').item.page_sections = []
  be.state.doc.layout_sections = []

  await did(pull)
  for (const rel of ['pages/about/team', 'pages/contact/intro.md', 'pages/contact/more.md', 'layout/header.md', 'layout/footer.md']) assert.equal(has(rel), false, rel)
  for (const rel of ['pages/about/intro.md', 'pages/contact/page.yml']) assert.equal(has(rel), true, rel)

  assert.equal((await editAndPush()).exitCode, 0)
  assert.match(JSON.stringify(be.section('home', 'intro')), /Line 1/, 'control: the developer’s own edit landed')
  assert.deepEqual(be.pages(), ['home', 'about', 'contact'])
  assert.deepEqual([be.page('about').item.$children ?? [], be.page('contact').item.page_sections ?? [], be.state.doc.layout_sections ?? []], [[], [], []])
})

test('⭐ what the owner clears for the whole site leaves the files with the next pull, and stays cleared', { timeout: 120_000 }, async () => {
  const { be, did, pull, read, editAndPush } = await synced({
    siteYml: SITE_YML + 'description: Boats\nfavicon: https://a.test/i.svg\ntags: [boats, sea]\nkeywords: [harbour]\nbuild:\n  prerender: true\nplaceholders:\n  phone: 555-0100\n  currency: CAD\n',
    files: { 'theme.yml': '# Colours\ncolors:\n  primary: "#123456"\n  neutral: slate\n' }
  })
  const { info, settings } = be.state.doc
  for (const key of ['description', 'favicon', 'tags']) { assert.ok(info[key], `control: the site had ${key}`); delete info[key] }
  delete settings.keywords
  delete settings.placeholders.phone
  delete settings.theme.colors.primary

  await did(pull)
  assert.doesNotMatch(read('site.yml'), /description|favicon|tags|keywords|phone/)
  assert.match(read('site.yml'), /build:\n {2}prerender: true\nplaceholders:\n {2}currency: CAD/)
  assert.equal(read('theme.yml'), '# Colours\ncolors:\n  neutral: slate\n')

  assert.equal((await editAndPush()).exitCode, 0)
  assert.deepEqual(['description', 'favicon', 'tags'].filter((key) => key in be.state.doc.info), [])
  assert.deepEqual(be.state.doc.settings.placeholders, { currency: 'CAD' })
  assert.deepEqual(be.state.doc.settings.theme, { colors: { neutral: 'slate' } })
  assert.equal('keywords' in be.state.doc.settings, false)
})

// ─── and the developer's own work is still theirs ────────────────────────────

test('CONTROL — with nothing done in the app, each push lands and says nothing of anyone else', { timeout: 120_000 }, async () => {
  const { be, twice } = await synced()
  for (const output of await twice()) assert.doesNotMatch(output, /by someone else/)
  assert.deepEqual(be.pages(), ['home', 'about', 'contact'])
})

test('CONTROL — a page the DEVELOPER deletes is deleted, and one they make at its path later is new', { timeout: 120_000 }, async () => {
  const { repo, site, be, did, push } = await synced()
  const before = be.page('contact').item.$uuid
  git(repo, 'rm', '-rq', 'site/pages/contact')
  writeFileSync(join(site, 'site.yml'), SITE_YML.replace(', contact]', ']'))
  commitAll(repo, 'no contact page')
  const gone = await did(push)
  assert.doesNotMatch(gone.output, /by someone else/)
  assert.deepEqual(be.pages(), ['home', 'about'])
  w(repo, 'site/pages/contact/page.yml', 'title: Reach us\n')
  w(repo, 'site/pages/contact/form.md', '---\ntype: Section\n---\n\n# Write to us\n')
  commitAll(repo, 'a new one')
  await did(push)
  assert.deepEqual(be.pages().sort(), ['about', 'contact', 'home'])
  assert.notEqual(be.page('contact').item.$uuid, before)
})

test('⭐ a developer who edits what the owner deleted is refused, told it was removed there, and keeps the owner’s deletion', { timeout: 120_000 }, async () => {
  const { be, editAndPush } = await synced()
  be.remove(be.page('contact'))
  await editAndPush()
  const refused = await editAndPush('pages/contact/intro.md')
  assert.equal(refused.exitCode, 1, refused.output)
  assert.match(refused.output, /Removed upstream, and changed by you: pages\/contact\/intro\.md/)
  assert.doesNotMatch(refused.output, /Added by you/, 'nobody here added it')
  assert.deepEqual(be.pages(), ['home', 'about'])
})

test('⭐ a developer who edits the page an owner set as a draft is refused, on the second push too', { timeout: 120_000 }, async () => {
  const { be, editAndPush, repo, site, run, push } = await synced()
  be.page('about').item.hidden = true
  await editAndPush()
  writeFileSync(join(site, 'pages/about/page.yml'), readFileSync(join(site, 'pages/about/page.yml'), 'utf8').replace('title: about', 'title: About us'))
  commitAll(repo, 'retitle')
  const refused = await run(push)
  assert.equal(refused.exitCode, 1, refused.output)
  assert.match(refused.output, /Changed on both sides: pages\/about\/page\.yml/)
  assert.equal(be.page('about').item.hidden, true)
})

/**
 * A site two people work on, for the tests of what each keeps: its owner in the app, and a developer with
 * the same site in files, who runs the CLI's own verbs.
 *
 * `siteBackend` holds one site and keeps the backend's rule, row by row:
 *
 *   - WHAT AN ITEM SAYS is judged against the version the push holds: stated as at that version, the site's
 *     copy stands, a deletion included; changed on both sides, the push is refused; stated with a `$uuid` the
 *     site no longer holds and no version held, refused too.
 *   - WHERE IT SITS is judged against the arrangement the push states (`base_arrangement`), with
 *     `judgesPosition`: what an item is under, and the order of each list over the items both sides still have
 *     in it. Only the files moved it: the push's. Only the site did: the site's. Both, differently: refused,
 *     each clash named in `stale_places`. An item the arrangement does not name, such as one a teammate's commit
 *     brought, is refused where the two have it differently, since nothing says who moved it. What the push
 *     creates is never named in a refusal: it has no `$uuid` yet. Without `judgesPosition`, or from a push that
 *     states no arrangement, the push's position is written over the site's.
 *   - WITH `--force`, which states neither a version nor an arrangement, the push's copy of everything is
 *     written and what it leaves out goes. One the site no longer holds is refused all the same (measured on a
 *     local backend, 2026-12-29).
 *
 * It answers a refusal before it writes anything, and hands a document back as the real one does: a list with
 * nothing in it is left out, and a pull names the commit the last push was made from (`x-uniweb-source`).
 */

import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { siteProjectToDocument, createZip, readZip } from '@uniweb/build/uwx'
import { tmp, runVerb } from './run-verb.js'

export const ORIGIN = 'http://dev.test'
const LISTS = ['page_sections', '$children']
const TOP = ['pages', 'layout_sections', 'queries', 'services']
const PLACED = ['pages', 'layout_sections', ...LISTS]

export const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
export const w = (root, rel, body) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true })
  writeFileSync(join(root, rel), body)
}
export const commitAll = (cwd, msg) => {
  git(cwd, 'add', '-A')
  if (git(cwd, 'status', '--porcelain').trim()) git(cwd, 'commit', '-qm', msg)
}
const jsonOf = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const clone = (v) => JSON.parse(JSON.stringify(v))
const asSent = (v) =>
  Array.isArray(v)
    ? v.map(asSent)
    : v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !([...LISTS, ...TOP].includes(k) && x?.length === 0)).map(([k, x]) => [k, asSent(x)]))
      : v
const sorted = (v) =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v
/** What an item says: its own keys, neither its identity nor the items below it. */
const says = (item) => Object.fromEntries(Object.entries(item).filter(([k]) => !k.startsWith('$') && !LISTS.includes(k)))
const versionOf = (item) => createHash('sha256').update(JSON.stringify(sorted(says(item)))).digest('hex').slice(0, 16)

/** Every item of a document by `$uuid`: the item, the array it is in, and which list that is (`<parent>/<list>`). */
export function itemsOf(doc) {
  const out = new Map()
  const walk = (list, at) => {
    for (const item of list || []) {
      out.set(item.$uuid, { item, list, at })
      for (const key of LISTS) walk(item[key], `${item.$uuid}/${key}`)
    }
  }
  for (const key of TOP) walk(doc[key], `/${key}`)
  for (const key of ['info', 'settings']) if (doc[key]) out.set(doc[key].$uuid, { item: doc[key], list: null, at: null })
  return out
}
const listName = (at) => at.split('/')[1]
const parentOf = (at) => at?.split('/')[0] || null
/** Each list pages and sections are placed in: `{ '<parent>/<list>': [<$uuid>] }`. */
function listsOf(doc) {
  const out = {}
  for (const [uuid, { at }] of itemsOf(doc)) if (at && PLACED.includes(listName(at))) (out[at] ??= []).push(uuid)
  return out
}

/**
 * Where each of `alive` goes, judged three ways, and every clash. `push`, `site`, `base`: as `listsOf` gives them;
 * `created`, whether an item is new in this push.
 */
function arrange({ push, site, base, alive, sectionOf, created }) {
  const placeIn = (lists) => new Map(Object.entries(lists).flatMap(([at, uuids]) => uuids.map((u) => [u, at])))
  const [p, s, b] = [push, site, base].map(placeIn)
  const places = []
  const clash = (why, items, parent) =>
    places.push({ why, section: sectionOf(items[0]), parent, items: items.filter((u) => !created(u)) })
  const to = new Map()
  for (const u of alive) {
    if (!s.has(u)) to.set(u, p.get(u))
    else if (!p.has(u)) to.set(u, s.get(u))
    else if (p.get(u) === s.get(u) || s.get(u) === b.get(u)) to.set(u, p.get(u))
    else {
      if (p.get(u) !== b.get(u)) clash('moved', [u], parentOf(s.get(u)))
      to.set(u, s.get(u))
    }
  }
  for (const [u, at] of s) if (!alive.has(u) && !p.has(u) && b.has(u) && b.get(u) !== at) clash('moved', [u], parentOf(at))
  const rings = new Set()
  const orphans = new Map()
  for (const u of alive) {
    const path = [u]
    for (let up = parentOf(to.get(u)); up; up = parentOf(to.get(up))) {
      if (!alive.has(up)) {
        if (path.length === 1) orphans.set(up, [...(orphans.get(up) ?? []), u])
        break
      }
      if (path.includes(up)) {
        const ring = path.slice(path.indexOf(up))
        const key = [...ring].sort().join()
        if (!rings.has(key)) clash('cycle', ring, null)
        rings.add(key)
        break
      }
      path.push(up)
    }
  }
  for (const [up, items] of orphans) clash('deleted', items, up)
  const lists = {}
  for (const at of new Set(to.values())) {
    const here = (list) => (list[at] || []).filter((u) => to.get(u) === at)
    const [ours, theirs] = [here(push), here(site)]
    const shared = ours.filter((u) => theirs.includes(u))
    const common = shared.filter((u) => (base[at] || []).includes(u))
    const order = (list) => list.filter((u) => common.includes(u)).join()
    const was = order(base[at] || [])
    const pushs = order(ours) !== was && (order(theirs) === was || order(theirs) === order(ours))
    const followed = (list) => {
      const both = list.filter((u) => shared.includes(u))
      return (u) => both[both.indexOf(u) - 1]
    }
    const unsure = shared.some((u) => !common.includes(u) && followed(ours)(u) !== followed(theirs)(u))
    if (unsure || (order(ours) !== was && !pushs)) clash('order', theirs.filter((u) => shared.includes(u)), parentOf(at))
    const [line, rest] = pushs ? [[...ours], theirs] : [[...theirs], ours]
    // One the other side has: after the one it follows there, and first when it follows none.
    rest.forEach((u, i) => {
      if (line.includes(u)) return
      let k = i - 1
      while (k >= 0 && !line.includes(rest[k])) k--
      line.splice(k < 0 ? 0 : line.indexOf(rest[k]) + 1, 0, u)
    })
    lists[at] = line
  }
  return { lists, places }
}

/**
 * @param {string} site - the project whose document the site starts as
 * @param {object} [opts]
 * @param {boolean} [opts.judgesPosition]
 * @param {(url: string) => Response|undefined} [opts.answers] - any other request the verbs make
 */
export async function siteBackend(site, { judgesPosition = false, answers = () => undefined } = {}) {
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
  /** `entries`: the manifest entry of each push, as it arrived; `source`, the commit the last one taken named. */
  const state = { doc, pushes: 0, entries: [], source: null }

  const versions = () => Object.fromEntries([...itemsOf(state.doc)].map(([uuid, { item }]) => [uuid, versionOf(item)]))
  // The site's own version: one for one content, whether a pull or a push hands it out.
  const siteVersion = () => createHash('sha256').update(JSON.stringify(sorted(asSent(state.doc)))).digest('hex').slice(0, 16)
  const archive = (init) => {
    const etag = `"${siteVersion()}"`
    if (init?.headers?.['If-None-Match'] === etag) return new Response(null, { status: 304 })
    const entry = { kind: 'entity', uuid: 'SITE', file: 'entities/SITE.json', version: siteVersion(), item_versions: versions() }
    const members = [
      { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'uwx/1', entries: [entry] })) },
      { name: 'entities/SITE.json', data: Buffer.from(JSON.stringify(asSent(state.doc))) }
    ]
    return new Response(createZip(members), { status: 200, headers: { etag, ...(state.source ? { 'x-uniweb-source': state.source } : {}) } })
  }

  const take = (body, source) => {
    const zip = readZip(Buffer.from(body))
    const entry = JSON.parse(zip.get('manifest.json').toString('utf8')).entries[0]
    const sent = JSON.parse(zip.get(entry.file).toString('utf8'))
    state.entries.push(entry)
    const held = entry.item_base_versions ?? {}
    const forced = !entry.item_base_versions && !entry.base_version
    const conflict = (more) => jsonOf({ status: 409, title: 'Conflict', ...more }, 409)
    if (judgesPosition && 'base_arrangement' in entry && !entry.item_base_versions) {
      return jsonOf({ status: 400, title: 'Bad Request', detail: 'base_arrangement without item_base_versions' }, 400)
    }
    // A row of a keyed Section is found by its name, whatever `$uuid` it carries.
    for (const key of ['queries', 'services']) {
      for (const row of sent[key] || []) row.$uuid ??= (state.doc[key] || []).find((r) => r.name === row.name)?.$uuid
    }
    for (const key of ['info', 'settings']) if (sent[key]) sent[key].$uuid = state.doc[key]?.$uuid
    const known = new Set(itemsOf(sent).keys())
    for (const key of TOP) stamp(sent[key])

    const pushed = itemsOf(sent)
    const stored = itemsOf(state.doc)
    const keep = new Map()
    const stale = []
    const unknown = []
    for (const [uuid, { item }] of pushed) {
      const mine = versionOf(item)
      const there = stored.get(uuid)?.item
      if (!there) {
        if (!known.has(uuid)) keep.set(uuid, item)
        else if (!held[uuid]) unknown.push(uuid)
        else if (held[uuid] !== mine) stale.push(uuid)
        continue // else the deletion stands
      }
      const theirs = versionOf(there)
      if (mine === theirs || held[uuid] === mine) keep.set(uuid, there)
      else if (forced || held[uuid] === theirs) keep.set(uuid, item)
      else stale.push(uuid)
    }
    // What the push left out: deleted where it holds the version and nobody changed it, else kept.
    for (const [uuid, { item }] of stored) {
      if (forced || pushed.has(uuid) || (held[uuid] && held[uuid] === versionOf(item))) continue
      if (held[uuid]) stale.push(uuid)
      keep.set(uuid, item)
    }

    const at = (uuid) => (pushed.get(uuid) ?? stored.get(uuid)).at
    const alive = new Set([...keep.keys()].filter((uuid) => at(uuid) && PLACED.includes(listName(at(uuid)))))
    const sectionOf = (uuid) => {
      let from = at(uuid)
      while (listName(from) === '$children') from = at(parentOf(from))
      return listName(from)
    }
    const stated = judgesPosition && entry.base_arrangement
    const { lists, places } = arrange({
      push: listsOf(sent),
      site: listsOf(state.doc),
      base: stated ? listsOf(entry.base_arrangement) : listsOf(state.doc),
      alive,
      sectionOf,
      created: (uuid) => pushed.has(uuid) && !known.has(uuid)
    })
    if (unknown.length) return conflict({ title: 'This push would bring back items removed on the site', reason: 'unknown_uuid', item_uuids: unknown })
    if (stale.length || (stated && places.length)) {
      return conflict({ reason: 'stale_base', stale_items: stale, ...(stated && places.length ? { stale_places: places } : {}) })
    }

    const build = (from) =>
      (lists[from] || []).map((uuid) => {
        const item = { ...clone(says(keep.get(uuid))), $uuid: uuid }
        for (const key of LISTS) if (lists[`${uuid}/${key}`]) item[key] = build(`${uuid}/${key}`)
        return item
      })
    const next = { ...clone(state.doc), pages: build('/pages'), layout_sections: build('/layout_sections') }
    for (const key of ['queries', 'services']) {
      next[key] = [...keep].filter(([uuid]) => at(uuid) === `/${key}`).map(([uuid, item]) => ({ ...clone(says(item)), $uuid: uuid }))
    }
    for (const key of ['info', 'settings']) {
      const uuid = next[key]?.$uuid
      if (keep.has(uuid)) next[key] = { ...clone(says(keep.get(uuid))), $uuid: uuid }
    }
    state.doc = next
    state.source = source ?? null
    state.pushes++
    return jsonOf({ report: { finalized: [{ index: 0, uuid: 'SITE', changed: true, version: siteVersion(), item_versions: versions(), document: asSent(state.doc) }] } })
  }

  const respond = (url, init) => {
    if (url.endsWith('/dev/config')) return jsonOf({})
    if (url.includes('/dev/site/content/pull/SITE')) return archive(init)
    if (url.includes('/dev/site/content/push/SITE')) return take(init.body, new Headers(init.headers).get('x-uniweb-source'))
    return answers(url) ?? jsonOf(null, 404)
  }

  const slugOf = (page) => page.slug?.en ?? page.slug
  const page = (slug) => [...itemsOf(state.doc).values()].find(({ item }) => item.slug && slugOf(item) === slug)
  const section = (slug, id) => page(slug).item.page_sections.find((s) => s.stable_id === id)
  const lift = (slug) => {
    const { item, list } = page(slug)
    list.splice(list.indexOf(item), 1)
    return item
  }
  /** The pages in order, each with those under it: `home about(team jobs) contact`. */
  const outline = (list = state.doc.pages) =>
    (list || []).map((p) => slugOf(p) + (p.$children?.length ? `(${outline(p.$children)})` : '')).join(' ')
  return {
    state,
    page,
    section,
    outline,
    /** The owner deletes an item: a page, a section, a query. */
    remove: ({ item, list }) => list.splice(list.indexOf(item), 1),
    /** The owner puts a page at the top level, at `index` there, or last. */
    putAtTop: (slug, index = Infinity) => {
      const item = lift(slug)
      state.doc.pages.splice(Math.min(index, state.doc.pages.length), 0, item)
    },
    /** The owner puts a page under another, last. */
    putUnder: (slug, parent) => {
      const item = lift(slug)
      ;(page(parent).item.$children ??= []).push(item)
    },
    /** The owner adds a page at the top level, at `index`. */
    addPage: (slug, index) =>
      state.doc.pages.splice(index, 0, { $uuid: `U${++minted}`, slug: { en: slug }, title: { en: slug }, mode: 'regular', stable_id: slug, page_sections: [] }),
    pages: () => state.doc.pages.map(slugOf),
    sections: (slug) => page(slug).item.page_sections.map((s) => s.stable_id),
    named: (key) => (state.doc[key] || []).map((r) => r.name).sort(),
    row: (key, name) => ({ list: state.doc[key], item: state.doc[key].find((r) => r.name === name) }),
    opts: { session: { version: 2, current: ORIGIN, sessions: { [ORIGIN]: { token: 't' } } }, env: { UNIWEB_WORKSPACE: 'personal' }, respond }
  }
}

/**
 * A project in step with that backend, which it took by a pull: `pages`, each with the sections `intro` and
 * `more`, and a layout with a header and a footer. In git unless `inGit` is false.
 *
 * @param {object} opts
 * @param {string} opts.siteYml
 * @param {string[]} [opts.pages] - by folder (`about/team`)
 * @param {Object<string,string>} [opts.files] - more of the site's, by path
 * @param {object} [opts.backend] - `siteBackend`'s options
 */
export async function syncedSite({ inGit = true, siteYml, pages = ['home', 'about', 'contact'], files = {}, backend = {} }) {
  const { pull } = await import('../../src/commands/pull.js')
  const { push } = await import('../../src/commands/push.js')
  const repo = tmp('uw-synced-')
  const site = join(repo, 'site')
  w(repo, 'site/site.yml', siteYml)
  w(repo, 'site/package.json', JSON.stringify({ name: 's', dependencies: { uniweb: '*' } }))
  w(repo, 'site/sync.json', JSON.stringify({ version: 1, backends: { [ORIGIN]: { site: { uuid: 'SITE' } } } }, null, 2) + '\n')
  const newPage = (at) => {
    const name = at.split('/').pop()
    w(site, `pages/${at}/page.yml`, `title: ${name}\nsections: [intro, more]\n`)
    for (const id of ['intro', 'more']) w(site, `pages/${at}/${id}.md`, `---\ntype: Section\n---\n\n# ${name} ${id}\n`)
  }
  for (const page of pages) newPage(page)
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
  const be = await siteBackend(site, backend)
  const run = (verb, args = []) => {
    if (inGit) commitAll(repo, 'work')
    return runVerb(site, verb, args, be.opts)
  }
  const did = async (verb, args) => {
    const r = await run(verb, args)
    assert.equal(r.exitCode, 0, r.output)
    return r
  }
  await did(pull, inGit ? [] : ['--force'])
  if (inGit) commitAll(repo, 'synced')
  let edits = 0
  const line = (rel = 'pages/home/intro.md') => appendFileSync(join(site, rel), `\nLine ${++edits}.\n`)
  const read = (rel) => readFileSync(join(site, rel), 'utf8')
  return {
    repo, site, be, run, did, pull, push, read,
    has: (rel) => existsSync(join(site, rel)),
    /** The developer adds a line to a file. */
    line,
    /** The developer adds a line to a file, and pushes. Returns the push. */
    editAndPush: (rel) => {
      line(rel)
      return run(push)
    },
    newPage,
    /** What `work` commits and pushes reaches this copy through git alone, as a teammate's does: its own record of the last sync stays. */
    asTeammate: async (work) => {
      const record = join(site, '.uniweb', 'backend-cache.json')
      const mine = readFileSync(record)
      await work()
      writeFileSync(record, mine)
    },
    /** The developer moves a page's folder. */
    movePage: (from, to) => {
      mkdirSync(dirname(join(site, 'pages', to)), { recursive: true })
      renameSync(join(site, 'pages', from), join(site, 'pages', to))
    },
    deletePage: (at) => rmSync(join(site, 'pages', at), { recursive: true }),
    /** The developer orders the top level: `site.yml`'s `pages:`, however it was written. */
    order: (...names) => writeFileSync(join(site, 'site.yml'), read('site.yml').replace(/^pages:.*(\n[ \t]+-.*)*$/m, `pages: [${names.join(', ')}]`))
  }
}

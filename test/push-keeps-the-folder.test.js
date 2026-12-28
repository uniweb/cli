/**
 * ⭐ A SITE'S RECORDS ARE ITS OWNER'S TO ADD, MOVE AND NAME IN THE APP, AND A PUSH UNDOES NONE OF IT.
 *
 * They sit in the site's folder, and a push states that folder whole: a record the files do not hold
 * leaves the site. The backend refuses a folder that moved since the version it is sent with, and
 * replaces one that is sent with none.
 *
 * ⛔ Until 2026-12-28 it was sent with none. A developer who had not pulled, and pushed or published any
 * record, took every article the owner had added since off the live site, exit 0, and put back each one
 * they had moved or renamed (measured on a local backend). `uniweb status` had listed them.
 *
 * The backend here holds a folder and its records, and keeps that one rule of the real one
 * (`entity-sync-wire.md` §12): an entity sent with a version that moved refuses the push whole, and one
 * sent with none is written over.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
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
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
const jsonOf = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const MODEL = {
  name: '@acme/article',
  sections: { article: { brief: true, fields: { title: { type: 'string', localized: true }, body: { type: 'text', format: 'markdown', localized: true } } } }
}
const article = (uuid, title) => ({ $uuid: uuid, $schema: '@acme/article', article: { title: { en: title }, body: { en: `${title}.\n` } } })
const file = (title, uuid) => `---\n${uuid ? `$uuid: ${uuid}\n` : ''}title: ${title}\n---\n\n${title}.\n`

async function backendOf(site) {
  const doc = await siteProjectToDocument(site, { scope: 'acme' })
  const stamp = (r, key) => {
    r.$uuid = `u-${key}`
    for (const s of r.page_sections || []) s.$uuid = `u-${key}#${s.$id}`
    for (const c of r.$children || []) stamp(c, `${key}/${c.$id}`)
  }
  for (const p of doc.pages) stamp(p, p.$id)
  doc.$uuid = 'SITE'
  doc.info.$uuid = 'u-info'
  if (doc.settings) doc.settings.$uuid = 'u-settings'
  for (const q of doc.queries || []) q.$uuid = `u-query-${q.name}`

  let minted = 0
  const state = { contents: [], records: new Map(), folderStatus: 200, reads: 0, sent: null }
  const place = (record, name = record, at = state.contents) => at.push({ kind: 'ref', name, entry: { schema: '@acme/article', entity: record }, $uuid: `E${++minted}` })
  const folder = () => ({ $uuid: 'FOLDER', $schema: '@uniweb/folder', contents: state.contents })
  const held = (uuid) => (uuid === 'FOLDER' ? folder() : state.records.get(uuid))
  const archive = (init, docs) => {
    const entries = docs.map((d) => ({ kind: 'entity', uuid: d.$uuid, file: `entities/${d.$uuid}.json`, version: hash(d) }))
    const etag = `"${hash(entries)}"`
    if (init?.headers?.['If-None-Match'] === etag) return new Response(null, { status: 304 })
    const members = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'uwx/1', entries })) }, ...docs.map((d) => ({ name: `entities/${d.$uuid}.json`, data: Buffer.from(JSON.stringify(d)) }))]
    return new Response(createZip(members), { status: 200, headers: { etag } })
  }
  const take = (body) => {
    const zip = readZip(Buffer.from(body))
    const sent = JSON.parse(zip.get('manifest.json').toString('utf8')).entries.map((e) => ({ base: e.base_version, doc: JSON.parse(zip.get(e.file).toString('utf8')) }))
    state.sent = sent
    const uuidOf = (doc) => (doc.$schema === '@uniweb/folder' ? 'FOLDER' : doc.$uuid)
    const stale = sent.filter(({ base, doc }) => base && base !== hash(held(uuidOf(doc)))).map(({ doc }) => uuidOf(doc))
    if (stale.length) return jsonOf({ status: 409, title: 'Conflict', reason: 'stale_base', stale_entities: stale }, 409)
    const byId = new Map()
    for (const { doc } of sent) {
      if (uuidOf(doc) === 'FOLDER') continue
      const { $id, ...rest } = doc
      const uuid = doc.$uuid ?? `R${++minted}`
      byId.set($id, uuid)
      state.records.set(uuid, { $uuid: uuid, ...rest })
    }
    const settle = (items) =>
      items.map((i) => ({
        ...i,
        $uuid: i.$uuid ?? `E${++minted}`,
        ...(i.entry?.$ref ? { entry: { schema: '@acme/article', entity: byId.get(i.entry.$ref) } } : {}),
        ...(i.$children ? { $children: settle(i.$children) } : {})
      }))
    state.contents = settle(sent.find(({ doc }) => uuidOf(doc) === 'FOLDER').doc.contents)
    const now = sent.map(({ doc }, index) => ({ index, doc: held(uuidOf(doc) ?? byId.get(doc.$id)) }))
    return jsonOf({ report: { finalized: now.map(({ index, doc: d }) => ({ index, uuid: d.$uuid, changed: true, version: hash(d), document: d })) } })
  }
  const respond = (url, init) => {
    if (url.endsWith('/dev/config')) return jsonOf({})
    if (url.includes('/dev/registry/data-schemas/acme/article')) return jsonOf(MODEL)
    if (url.includes('/dev/site/content/pull/SITE')) return archive(init, [doc])
    if (url.includes('/dev/site/folder/pull/SITE')) {
      state.reads++
      return state.folderStatus === 200 ? archive(init, [folder(), ...state.records.values()]) : jsonOf(null, state.folderStatus)
    }
    if (url.includes('/dev/site/folder/push/SITE')) return take(init.body)
    return jsonOf(null, 404)
  }
  const names = (items = state.contents, at = '') => items.flatMap((i) => (i.kind === 'branch' ? names(i.$children, `${at}${i.name}/`) : [`${at}${i.name}`]))
  return {
    state,
    names: () => names().sort(),
    add: (uuid, name, title) => (state.records.set(uuid, article(uuid, title)), place(uuid, name)),
    also: (record, name, branch) => place(record, name, state.contents.find((i) => i.name === branch).$children),
    entry: (name) => state.contents.find((i) => i.name === name),
    opts: { session: { version: 2, current: A, sessions: { [A]: { token: 't' } } }, env: { UNIWEB_WORKSPACE: 'personal' }, respond }
  }
}

const verbs = async () => ({ pull: (await import('../src/commands/pull.js')).pull, push: (await import('../src/commands/push.js')).push })
const cacheOf = (site) => join(site, '.uniweb/backend-cache.json')
const cached = (site) => JSON.parse(readFileSync(cacheOf(site), 'utf8')).backends[A]

/** A project in git, in step with the backend: two articles, which it took by a pull. */
async function synced() {
  const { pull, push } = await verbs()
  const repo = tmp('uw-folder-')
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.name', 't')
  git(repo, 'config', 'user.email', 't@t')
  w(repo, '.gitignore', '.uniweb\nnode_modules\n')
  w(repo, 'site/site.yml', "name: S\nfoundation: '@acme/base@1.0.0'\nindex: home\nqueries:\n  articles:\n    schema: '@/article'\n")
  w(repo, 'site/package.json', JSON.stringify({ name: 's', dependencies: { uniweb: '*' } }))
  w(repo, 'site/sync.json', JSON.stringify({ version: 1, backends: { [A]: { site: { uuid: 'SITE' } } } }, null, 2) + '\n')
  w(repo, 'site/pages/home/page.yml', 'title: Home\n')
  w(repo, 'site/pages/home/hero.md', '---\ntype: Section\n---\n\n# Welcome\n')
  commitAll(repo, 'create')
  const site = join(repo, 'site')
  const be = await backendOf(site)
  be.add('HIGH', 'high-tide', 'High Tide')
  be.add('LOW', 'low-tide', 'Low Tide')
  const run = (verb, args = []) => runVerb(site, verb, args, be.opts)
  const did = async (verb, args) => {
    const r = await run(verb, args)
    assert.equal(r.exitCode, 0, r.output)
    return r
  }
  await did(pull)
  commitAll(repo, 'synced')
  const articles = () => readdirSync(join(site, 'records/article')).sort()
  const write = (name, title) => (w(site, `records/article/${name}.md`, file(title)), commitAll(repo, title))
  return { repo, site, be, run, did, pull, push, articles, write }
}

test('⭐ a push that has not seen what the owner did to the records is refused, says what that was, and a pull settles it', { timeout: 120_000 }, async () => {
  const { be, run, did, pull, push, articles, write } = await synced()
  be.add('LAMP', 'the-lamp-room', 'The Lamp Room')
  be.entry('low-tide').name = 'ebb'
  write('neap', 'Neap')

  const refused = await run(push)
  assert.equal(refused.exitCode, 1, refused.output)
  assert.match(refused.output, /newer content than your last pull/)
  assert.match(refused.output, /Added there since: article\/the-lamp-room/)
  assert.match(refused.output, /Moved or renamed there since: low-tide → ebb/)
  assert.deepEqual(be.names(), ['ebb', 'high-tide', 'the-lamp-room'], 'nothing of the owner’s was touched')

  const pulled = await did(pull)
  assert.match(pulled.output, /records\/article\/ebb\.md/)
  assert.deepEqual(articles(), ['ebb.md', 'high-tide.md', 'neap.md', 'the-lamp-room.md'])
  await did(push)
  assert.deepEqual(be.names(), ['ebb', 'high-tide', 'neap', 'the-lamp-room'])
})

test('CONTROL — with nothing changed in the app a push goes, and so does the one after it', { timeout: 120_000 }, async () => {
  const { be, did, push, write } = await synced()
  for (const [name, title] of [['neap', 'Neap'], ['spring', 'Spring']]) {
    write(name, title)
    await did(push)
    assert.ok(be.state.sent[0].base, 'the folder went with the version it descends from')
  }
  assert.deepEqual(be.names(), ['high-tide', 'low-tide', 'neap', 'spring'])
})

// A copy that last synced with an earlier CLI holds the folder's version, and not which entity it is.
test('⭐ a copy last synced before the folder was known is refused too: it asks which it is, once', { timeout: 120_000 }, async () => {
  const { site, be, run, did, pull, push, write } = await synced()
  const file = JSON.parse(readFileSync(cacheOf(site), 'utf8'))
  delete file.backends[A].folderUuid
  delete file.backends[A].heldEntries
  writeFileSync(cacheOf(site), JSON.stringify(file))
  be.add('LAMP', 'the-lamp-room', 'The Lamp Room')
  write('neap', 'Neap')
  assert.equal((await run(push)).exitCode, 1)
  assert.deepEqual(be.names(), ['high-tide', 'low-tide', 'the-lamp-room'])
  assert.equal(cached(site).folderUuid, 'FOLDER')

  await did(pull)
  be.state.reads = 0
  await did(push)
  assert.equal(be.state.reads, 0, 'and not again')
  assert.deepEqual(be.names(), ['high-tide', 'low-tide', 'neap', 'the-lamp-room'])
})

test('⛔ records this copy never took, or a folder it cannot read, stop a push — and `--force` sends it', { timeout: 120_000 }, async () => {
  const { site, be, run, did, push, write } = await synced()
  // As after a pull that could not write some of them: it keeps no version of the folder.
  const file = JSON.parse(readFileSync(cacheOf(site), 'utf8'))
  delete file.backends[A].baseVersions.FOLDER
  writeFileSync(cacheOf(site), JSON.stringify(file))
  write('neap', 'Neap')
  const never = await run(push)
  assert.equal(never.exitCode, 1)
  assert.match(never.output, /holds records this copy has not taken/)

  be.state.folderStatus = 503
  const unread = await run(push)
  assert.equal(unread.exitCode, 1)
  assert.match(unread.output, /could not be read[\s\S]*503/)
  assert.deepEqual(be.names(), ['high-tide', 'low-tide'])

  be.state.folderStatus = 200
  await did(push, ['--force'])
  assert.deepEqual(be.names(), ['high-tide', 'low-tide', 'neap'])
})

test('⭐ a record the owner also shows in a sub-folder stays in both, through a pull and a push', { timeout: 120_000 }, async () => {
  const { site, be, run, did, pull, push, write } = await synced()
  be.state.contents.unshift({ kind: 'branch', name: 'spring', $uuid: 'SPRING', $children: [] })
  be.also('LOW', 'low-tide', 'spring')
  write('neap', 'Neap')
  assert.match((await run(push)).output, /Shown in another place there since: low-tide in spring/)
  const pulled = await did(pull)
  assert.match(pulled.output, /article\/low-tide\.md: the app also keeps it in spring/)
  assert.match(readFileSync(join(site, 'records/folder.yml'), 'utf8'), /^- folder: spring\n  records: \[\]\n$/, 'the files keep it where they had it')
  await did(push)
  assert.deepEqual(be.names(), ['high-tide', 'low-tide', 'neap', 'spring/low-tide'])
  assert.equal((await did(push)).output.includes('Nothing to push'), true, 'and it is no change to send')
})

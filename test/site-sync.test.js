/**
 * site-sync — pushSyncPackages (the two-lane submission core, extracted from the push
 * command) + the response helpers. The push command flow has no DI seam, but
 * pushSyncPackages takes the client + report as parameters, so the lane orchestration
 * (CREATE vs UPDATE, the minted-uuid write-back, the failure exit codes, the
 * send-only-changed cache) is unit-driven here with a mock client + a temp site dir.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import {
  extractFinalized,
  templateOutcome,
  writtenDespiteRefusal,
  readFolderItemUuids,
  pushSyncPackages,
  createSiteFromItsContent,
  clearRemoteSyncStateIfUnbound,
  readBaseVersions,
  readSyncCache,
  readAppliedInjections,
  readSiteWorkspace,
  readItemBaseVersions,
  mergeItemBaseVersions,
  writeUnitBases,
  describeContentMoved,
  readItemUuids,
  probeUnpushed,
  rebankSyncHashes,
  writeSyncCache,
  readRecordItemUuids,
  recoverRecordItemUuids,
  readQueryUuids,
  writeItemUuids,
  ensureItemUuids,
  recoverItemUuids,
  recoverUnbankedIdentity,
  recoverRecordsIdentity,
  heldTokens,
  statedAsLastSynced,
  pulledItemVersions,
  describeStaleKeys,
  mergeBaseVersions,
  untakenBase,
  writeItemUuidsFrom,
  writeQueryUuidsFrom
} from '../src/backend/site-sync.js'
import { createZip, computeUnitHashes, readZip, collectUnitUuids } from '@uniweb/build/uwx'
import { readSiteIdentity } from '../src/utils/site-identity.js'
import { readSyncPoint, writeSyncPoint } from '../src/utils/sync-point.js'
import { execFileSync } from 'node:child_process'

const ORIGIN = 'http://x'

const ok = (body) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => body,
  text: async () => JSON.stringify(body)
})
const fail = (status, body = 'boom') => ({
  ok: false,
  status,
  statusText: 'Error',
  json: async () => ({}),
  text: async () => body
})
const finalized = (entries) => ({ report: { finalized: entries } })

function tmpSite() {
  const dir = mkdtempSync(join(tmpdir(), 'site-sync-'))
  writeFileSync(join(dir, 'site.yml'), "name: Acme\nfoundation: '@a/base'\n")
  return dir
}


/** Bind this site dir to ORIGIN in `sync.json` — where identity lives since 2026-09-20. */
function bind(dir, uuid, org) {
  const file = join(dir, 'sync.json')
  let doc = { version: 1, backends: {} }
  if (existsSync(file)) {
    try { doc = JSON.parse(readFileSync(file, 'utf8')) } catch { /* fresh */ }
  }
  doc.backends[ORIGIN] = {
    ...(doc.backends[ORIGIN] || {}),
    site: { ...(uuid ? { uuid } : {}), ...(org ? { org } : {}) }
  }
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
}

function makeReport() {
  const calls = { info: [], note: [], error: [] }
  const report = {
    info: (m) => calls.info.push(m),
    note: (m) => calls.note.push(m),
    error: (m) => calls.error.push(m),
    dim: (s) => s
  }
  return { report, calls }
}

const siteOnlyPkg = (extra) => ({
  siteContent: {
    buffer: Buffer.from('site'),
    entityCount: 1,
    models: ['@uniweb/site-content'],
    index: [{ kind: 'site' }]
  },
  records: null,
  hashes: {},
  ...extra
})

test('extractFinalized tolerates the report.finalized / bare-array shapes and drops invalid entries', () => {
  assert.deepEqual(
    extractFinalized({
      report: { finalized: [{ index: 0, uuid: 'A', changed: true }] }
    }),
    [
      {
        index: 0,
        uuid: 'A',
        changed: true,
        version: null,
        itemVersions: null,
        document: null
      }
    ]
  )
  assert.deepEqual(extractFinalized([{ index: 1, uuid: 'B' }]), [
    {
      index: 1,
      uuid: 'B',
      changed: undefined,
      version: null,
      itemVersions: null,
      document: null
    }
  ])
  // entries without a valid index + uuid are dropped; a non-list payload → null
  assert.deepEqual(
    extractFinalized({ finalized: [{ uuid: 'no-index' }, { index: 2 }] }),
    []
  )
  assert.equal(extractFinalized({}), null)
})

test('extractFinalized carries the post-write version (the push-gate re-arm token)', () => {
  // The whole point of the field: without it, caching a base only on pull makes
  // the gate self-defeating — the second consecutive push is stale by construction.
  assert.deepEqual(
    extractFinalized([
      {
        index: 0,
        uuid: 'A',
        changed: true,
        version: '2026-07-25T21:09:44.120388Z'
      }
    ]),
    [
      {
        index: 0,
        uuid: 'A',
        changed: true,
        version: '2026-07-25T21:09:44.120388Z',
        itemVersions: null,
        document: null
      }
    ]
  )
  // A non-string version is ignored rather than cached as junk.
  assert.equal(
    extractFinalized([{ index: 0, uuid: 'A', version: 42 }])[0].version,
    null
  )
})

test('a successful push banks the returned versions; a refused lane still banks what landed', async () => {
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    createSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1' }]))
  }
  const { report } = makeReport()
  const pkg = siteOnlyPkg({
    siteContentUuid: undefined,
    hashes: { '@uniweb/site-content site': 'h1' }
  })

  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg,
    report
  })
  assert.equal(res.exitCode, 0)
  assert.deepEqual(readBaseVersions(dir, ORIGIN), { S1: 'V1' })

  // The hash cache and the version map share one file and must not clobber each other.
  assert.deepEqual(readSyncCache(dir, ORIGIN), { '@uniweb/site-content site': 'h1' })
})

// ─── the banked hash and the document it describes ───────────────────────────
// A push hashes the DELIVERED document — local `/images/x.svg` rewritten to the
// serve URL it just uploaded to, `info.foundation` replaced by the pinned ref — and
// banks those hashes. A hash says nothing about WHICH document it is of, so a cache
// that records the hashes and not the delivery cannot be re-checked offline: the
// reader rebuilds the AUTHORED document and matches nothing, forever.
//
// That is the defect backend reported in backend↔framework (2026-08-19):
// `uniweb push` said "1 entity unchanged since the last push" and `uniweb status
// --json` said `changed: 1`, from one cache, seconds apart.

test('a push banks the injections its emit applied, beside the hashes — except the one with a committed home', async () => {
  const dir = tmpSite()
  const applied = {
    assetRewrite: { '/images/a.svg': 'https://cdn.example/assets/a/base.svg' },
    injectInfo: { foundation: '@acme/base@1.2.3' },
    // ⛔ Must NOT be banked: `assets.json` is committed project state holding this
    // exact map, and the reader re-derives it there. A gitignored second copy is a
    // second thing to disagree, and it is wiped by clearRemoteSyncState while the
    // committed map correctly survives.
    assetIds: { '/images/a.svg': { id: 'aaa', ext: 'svg' } }
  }
  const client = {
    origin: 'http://x',
    createSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'S1', changed: true }]))
  }
  const { report } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: siteOnlyPkg({ hashes: { '@uniweb/site-content site': 'h1' }, applied })
  })
  assert.equal(res.exitCode, 0)
  const banked = readAppliedInjections(dir, ORIGIN)
  assert.deepEqual(banked, {
    assetRewrite: applied.assetRewrite,
    injectInfo: applied.injectInfo
  })
  assert.equal(banked.assetIds, undefined)
  // Still one file, still not clobbering the map beside it.
  assert.deepEqual(readSyncCache(dir, ORIGIN), { '@uniweb/site-content site': 'h1' })
})

test('a push that applied NOTHING clears the injections an earlier one banked', async () => {
  // The two maps are written as a pair or the cache lies. A leftover rewrite outliving
  // the hashes it belongs to would be replayed against a document it does not
  // describe — and nothing errors on either side, which is how it would go unseen.
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    createSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'S1', changed: true }])),
    updateSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'S1', changed: true }]))
  }
  const { report } = makeReport()
  await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: siteOnlyPkg({
      hashes: { k: 'h1' },
      applied: { assetRewrite: { '/images/a.svg': 'https://cdn.example/a' } }
    })
  })
  assert.notDeepEqual(readAppliedInjections(dir, ORIGIN), {}) // control: it was banked

  await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: siteOnlyPkg({ hashes: { k: 'h2' }, applied: {} })
  })
  assert.deepEqual(readAppliedInjections(dir, ORIGIN), {})
})

// ─── per-item tokens must be re-armed from the PUSH response ──────────────────
// The entity token was returned on push precisely so consecutive pushes stop being
// stale by construction. The per-item token had the same hole until backend
// `d7e46335` began echoing `item_versions`, and the CLI read it on pull only — so a
// push wrote, every token for a record it just changed went stale, and push 2
// conflicted on records nobody else had touched. Unrecoverable locally: the tokens
// are opaque, so only a pull could refresh them, and a pull rewrites the tree.

// The smallest site-content exchange a push banks from: one page with one section,
// sent as ours and returned as the backend stores it (`asStored`, below).
const onePageSent = () => siteDoc([held('intro', 'hello')])

test('TWO CONSECUTIVE PUSHES: item tokens come from the push response, not a pull', async () => {
  const dir = tmpSite()
  const seen = []
  let round = 0
  // The section is edited before each push, so its version moves with each: a version is a hash of what
  // an item says, and an item nobody changed keeps the one it had.
  let sent
  const client = {
    origin: 'http://x',
    updateSiteContent: async () =>
      ok(
        finalized([
          {
            index: 0,
            uuid: 'S1',
            changed: true,
            version: `V${round}`,
            item_versions: { 'U-home': 'h1', 'U-intro': `t${round}` },
            document: asStored(sent)
          }
        ])
      )
  }
  const { report } = makeReport()
  const push = async () => {
    // What THIS push would send is what the cache holds when it starts — the same
    // read `push.js` does via readItemBaseVersions.
    seen.push(readItemBaseVersions(dir, ORIGIN)['U-intro'] ?? null)
    round += 1
    sent = siteDoc([held('intro', `hello ${round}`)])
    return pushSyncPackages({
      client,
      siteDir: dir,
      pkg: {
        ...siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }),
        siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) }
      },
      report
    })
  }

  assert.equal((await push()).exitCode, 0)
  assert.equal((await push()).exitCode, 0)

  // Push 1 had nothing cached; push 2 carried push 1's token — NOT a stale one, and
  // with no pull in between. Reading on pull alone is what made this `[null, null]`,
  // and the backend would then refuse push 2 naming records nobody touched.
  assert.deepEqual(seen, [null, 't1'])
  assert.deepEqual(readItemBaseVersions(dir, ORIGIN), { 'U-home': 'h1', 'U-intro': 't2' })
  // The entity grain keeps working alongside it, in the same file.
  assert.deepEqual(readBaseVersions(dir, ORIGIN), { S1: 'V2' })
})

test('an older backend omitting item_versions leaves the cached tokens alone', async () => {
  const dir = tmpSite()
  mergeItemBaseVersions(dir, ORIGIN, { REC: 'from-a-pull' })
  const client = {
    origin: 'http://x',
    // No `item_versions` — the pre-d7e46335 shape.
    updateSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1' }]))
  }
  const { report } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }),
    report
  })
  assert.equal(res.exitCode, 0)
  // Absent ≠ empty. Clearing here would silently drop to the entity grain AND throw
  // away a token a pull had legitimately banked.
  assert.deepEqual(readItemBaseVersions(dir, ORIGIN), { REC: 'from-a-pull' })
})

test('item tokens are banked even when the push is not the last lane to succeed', async () => {
  const dir = tmpSite()
  const sent = onePageSent()
  const client = {
    origin: 'http://x',
    updateSiteContent: async () =>
      ok(
        finalized([
          {
            index: 0,
            uuid: 'S1',
            changed: true,
            version: 'V1',
            item_versions: { 'U-home': 'h1', 'U-intro': 't1' },
            document: asStored(sent)
          }
        ])
      ),
    // The folder lane then fails: what lane 1 banked must survive, or the retry
    // re-sends a base the backend has already moved past.
    pushFolder: async () => ({
      ok: false,
      status: 500,
      statusText: 'Server Error',
      text: async () => 'boom'
    })
  }
  const { report } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: {
      ...siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }),
      siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) },
      records: { buffer: Buffer.from('PK'), index: [] }
    },
    report
  })
  assert.equal(res.exitCode, 1)
  assert.deepEqual(readItemBaseVersions(dir, ORIGIN), { 'U-home': 'h1', 'U-intro': 't1' })
})

// ─── a push banks only the tokens for content this copy HOLDS ─────────────────
// Measured 2026-09-23 on a live uniwebd, two copies of one site. B edits a section
// and pushes; A, which has not pulled, pushes an edit elsewhere. The per-item gate
// keeps B's section — correctly — but its response carries that section's token for
// B's content, and A banked it. A's next push of the section then read as "only you
// changed it" and overwrote B's edit, with no refusal. The entity token did the same
// to a section B ADDED: kept on A's first push, deleted on A's second.
//
// Every test below asserts what the cache holds AFTER a push — what the NEXT push
// reads — because a fixture that builds its own starting state cannot see what the
// previous operation left behind (delivery-lane.md, "Both feed directions").

// A section in OUR representation — what the emit sends.
const held = (id, text) => ({
  type: 'Section',
  stable_id: id,
  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }
})
const siteDoc = (sections) => ({
  $model: '@uniweb/site-content',
  pages: [{ stable_id: 'home', slug: { en: 'home' }, title: { en: 'Home' }, page_sections: sections }]
})
// The backend's representation of a stored document: `$uuid` on every item, fields we
// never emit, and its own key order — the reason the two are never compared by hash.
const asStored = (doc) => {
  const reorder = (o) => Object.fromEntries(Object.entries(o).reverse())
  return {
    $uuid: 'S1',
    ...doc,
    pages: doc.pages.map((p) =>
      reorder({
        ...p,
        $uuid: `U-${p.stable_id}`,
        page_sections: p.page_sections.map((s) =>
          reorder({ ...s, $uuid: `U-${s.stable_id}`, params: {}, theme_override: null })
        )
      })
    )
  }
}
const uwxOf = (doc) =>
  createZip([
    {
      name: 'manifest.json',
      data: Buffer.from(
        JSON.stringify({ format: 'uwx/1', entries: [{ kind: 'entity', uuid: 'S1', file: 'entities/S1.json' }] })
      )
    },
    { name: 'entities/S1.json', data: Buffer.from(JSON.stringify(doc)) }
  ])

test('heldTokens: a unit the backend kept for someone else keeps the token we hold', () => {
  const sent = siteDoc([held('cta', 'ours, untouched'), held('pricing', 'ours, edited')])
  const written = asStored(siteDoc([held('cta', 'B edited this'), held('pricing', 'ours, edited')]))
  const t = heldTokens({
    sent,
    written,
    version: 'V1',
    itemVersions: { 'U-home': 'h1', 'U-cta': 'c1', 'U-pricing': 'p1' }
  })
  // No token for cta: the one we hold is for OUR content, which is what makes the
  // next push that changes it a conflict instead of an overwrite.
  assert.deepEqual(t.itemVersions, { 'U-home': 'h1', 'U-pricing': 'p1' })
  assert.deepEqual(t.held, ['pages/home/page.yml', 'pages/home/pricing.md'])
  assert.deepEqual(t.kept, ['pages/home/cta.md'])
  assert.deepEqual(t.foreign, [])
  // Nor the entity's: it would say this copy holds B's edit, and `status` outside git reads it so.
  assert.equal(t.version, null)
})

test('heldTokens: a unit the backend holds that we did not send keeps the entity token back', () => {
  const sent = siteDoc([held('cta', 'x')])
  const written = asStored(siteDoc([held('cta', 'x'), held('added', 'B added this')]))
  const t = heldTokens({
    sent,
    written,
    version: 'V1',
    itemVersions: { 'U-home': 'h1', 'U-cta': 'c1', 'U-added': 'a1' }
  })
  // Banking V1 would date B's section before our base, and the next push would
  // delete it as a section we dropped.
  assert.equal(t.version, null)
  assert.deepEqual(t.foreign, ['pages/home/added.md'])
  assert.deepEqual(t.itemVersions, { 'U-home': 'h1', 'U-cta': 'c1' })
})

test("heldTokens: the backend's own fields and key order are not a difference", () => {
  // Control for the two above — without it, "kept" could just mean "compared badly".
  const sent = siteDoc([held('cta', 'x'), held('pricing', 'y')])
  const t = heldTokens({
    sent,
    written: asStored(sent),
    version: 'V1',
    itemVersions: { 'U-home': 'h1', 'U-cta': 'c1', 'U-pricing': 'p1', Q1: 'q1' }
  })
  // Q1 is in neither document: an item this copy never saw, so no version is kept for
  // it. ⛔ Until 2026-10-07 a version for an item that is not a unit was banked as
  // returned — and a version held is now what a push deletes by.
  assert.deepEqual(t.itemVersions, { 'U-home': 'h1', 'U-cta': 'c1', 'U-pricing': 'p1' })
  assert.deepEqual([t.kept, t.foreign, t.version], [[], [], 'V1'])
})

test('heldTokens: with no document to compare against, nothing is banked and the held versions stay', () => {
  const t = heldTokens({ sent: null, written: null, version: 'V1', itemVersions: { R: 't1' }, held: { R: 't0' } })
  // `itemVersions: null` is "leave the set as it is": a version banked unseen could
  // delete an item on the next push.
  assert.deepEqual(t, { version: 'V1', itemVersions: null, held: [], kept: [], foreign: [], removed: [] })
})

// ─── what the site's owner did there is not in our files, and only a pull puts it there ───
// ⛔ Until 2026-12-28 an answer lost the version of what the site had deleted, and took as ours the version of
// what the app had added to: `push-keeps-what-the-app-did.test.js` has what each did on the push after.

const prior = { 'U-home': 'h1', 'U-cta': 'c1', 'U-pricing': 'p1' }

test('heldTokens: ⭐ a section the site deleted keeps the version we held, and is named', () => {
  const sent = asStored(siteDoc([held('cta', 'x'), held('pricing', 'y')]))
  const written = asStored(siteDoc([held('cta', 'x')]))
  const t = heldTokens({ sent, written, version: 'V2', itemVersions: { 'U-home': 'h1', 'U-cta': 'c1' }, held: prior })
  assert.deepEqual(t.itemVersions, prior)
  assert.deepEqual([t.removed, t.kept, t.foreign], [['pages/home/pricing.md'], [], []])
  assert.equal(t.version, null, 'the site is not as this copy has it')
  // CONTROL: one we did not send is one we deleted, and is forgotten.
  const ours = heldTokens({ sent: written, written, version: 'V2', itemVersions: { 'U-home': 'h1', 'U-cta': 'c1' }, held: prior })
  assert.deepEqual([ours.itemVersions, ours.removed, ours.version], [{ 'U-home': 'h1', 'U-cta': 'c1' }, [], 'V2'])
})

test('heldTokens: ⭐ an option the app added to a section we sent unchanged is the site’s, not ours', () => {
  const sent = asStored(siteDoc([held('cta', 'x'), held('pricing', 'y')]))
  const itemVersions = { 'U-home': 'h1', 'U-cta': 'c2', 'U-pricing': 'p1' }
  const unchanged = new Set(['unit:pages/home/page.yml', 'unit:pages/home/cta.md', 'unit:pages/home/pricing.md'])
  const written = structuredClone(sent)
  written.pages[0].page_sections[0].params = { columns: 3 }
  delete sent.pages[0].page_sections[0].params // our file has no option to send
  const t = heldTokens({ sent, written, version: 'V2', itemVersions, held: prior, unchanged })
  assert.deepEqual([t.itemVersions, t.kept, t.version], [prior, ['pages/home/cta.md'], null])
  // CONTROL: the same answer to a section we had changed is our own edit, stored.
  const edited = heldTokens({ sent, written, version: 'V2', itemVersions, held: prior, unchanged: new Set() })
  assert.deepEqual([edited.itemVersions, edited.kept, edited.version], [itemVersions, [], 'V2'])
})

test('heldTokens: ⭐ a section that says no more than we sent is ours, though its version moved: the push gave it its name', () => {
  // What a pull leaves of a section pasted in the app: its file has a name, and the site's copy none until a push.
  const written = asStored(siteDoc([held('cta', 'x'), held('pricing', 'y')]))
  const sent = structuredClone(written)
  for (const key of ['params', 'theme_override']) delete sent.pages[0].page_sections[0][key] // which a backend may answer, empty
  const itemVersions = { 'U-home': 'h1', 'U-cta': 'c2', 'U-pricing': 'p1' }
  const unchanged = new Set(['unit:pages/home/page.yml', 'unit:pages/home/cta.md', 'unit:pages/home/pricing.md'])
  const t = heldTokens({ sent, written, version: 'V2', itemVersions, held: prior, unchanged })
  assert.deepEqual([t.itemVersions, t.kept, t.version], [itemVersions, [], 'V2'])
})

test('heldTokens: ⭐ sections the site has in another order are held, and the site’s own version is not', () => {
  const sent = asStored(siteDoc([held('cta', 'x'), held('pricing', 'y')]))
  const written = asStored(siteDoc([held('pricing', 'y'), held('cta', 'x')]))
  const t = heldTokens({ sent, written, version: 'V2', itemVersions: prior, held: prior })
  assert.deepEqual([t.itemVersions, t.kept, t.version], [prior, [], null])
})

test('statedAsLastSynced: ⭐ the items a document states as the last sync left them, and no new one', () => {
  const last = siteDoc([held('cta', 'x'), held('pricing', 'y')])
  const bases = { local: computeUnitHashes(last), items: {} }
  const now = siteDoc([held('cta', 'x'), held('pricing', 'edited'), held('news', 'new')])
  const stated = statedAsLastSynced(now, bases)
  assert.equal(stated.has('unit:pages/home/cta.md'), true)
  assert.equal(stated.has('unit:pages/home/pricing.md'), false)
  assert.equal(stated.has('unit:pages/home/news.md'), false)
  assert.deepEqual(statedAsLastSynced(null, bases), new Set())
})

// ─── every Section, not only units — a version held is what a push deletes by ─────
// Since 2026-10-07 the site-content entity sends every version it holds, present or
// dropped, and the backend deletes only items a push holds a version for. So a version
// is kept for an item only as this copy saw it — pulled, or sent and returned as sent
// — in every Section but `secrets`.

const withSections = (doc, extra) => ({ ...doc, ...extra })

test('heldTokens: queries, services and settings sent as stored are held; secrets never are', () => {
  const sent = withSections(siteDoc([held('cta', 'x')]), {
    settings: { placeholders: { vendor: 'Acme' } },
    queries: [{ $id: 'articles', name: 'articles', schema: '@std/article' }],
    services: [{ $id: 'search', name: 'search' }],
    secrets: [{ $id: 'submit:key', service: 'submit', name: 'key', value: '#ref' }]
  })
  const written = withSections(asStored(siteDoc([held('cta', 'x')])), {
    settings: { $uuid: 'U-settings', placeholders: { vendor: 'Acme' } },
    queries: [{ $uuid: 'U-q', name: 'articles', schema: '@std/article', label: null }],
    services: [{ $uuid: 'U-svc', name: 'search', enabled: true }],
    secrets: [{ $uuid: 'U-secret', service: 'submit', name: 'key', value: '#ref' }]
  })
  const t = heldTokens({
    sent,
    written,
    version: 'V1',
    itemVersions: { 'U-home': 'h1', 'U-cta': 'c1', 'U-settings': 's1', 'U-q': 'q1', 'U-svc': 'v1', 'U-secret': 'x1' }
  })
  assert.deepEqual(t.itemVersions, { 'U-home': 'h1', 'U-cta': 'c1', 'U-settings': 's1', 'U-q': 'q1', 'U-svc': 'v1' })
})

test('heldTokens: a service the site holds unlike we sent it keeps the version we held', () => {
  // We stated `search` on, unchanged; the app had switched it off, so the site's copy
  // stood. On the keys we sent (`name`) the two are equal — compared by switch and
  // config, they are not, and banking the off row's version would read our next `on`
  // as "only you changed it".
  const sent = withSections(siteDoc([held('cta', 'x')]), { services: [{ $id: 'search', name: 'search' }] })
  const written = withSections(asStored(siteDoc([held('cta', 'x')])), {
    services: [{ $uuid: 'U-svc', name: 'search', enabled: false }]
  })
  const t = heldTokens({
    sent,
    written,
    version: 'V1',
    itemVersions: { 'U-home': 'h1', 'U-cta': 'c1', 'U-svc': 'v-off' },
    held: { 'U-svc': 'v-on' }
  })
  assert.equal(t.itemVersions['U-svc'], 'v-on')
})

test('heldTokens: an item the backend holds that this copy never saw gets no version', () => {
  // A service added in the app after our last pull: kept by the push, never seen here.
  // A version banked for it would make the next push — which states it off, being held
  // and not listed — switch off a service its author never saw.
  const sent = siteDoc([held('cta', 'x')])
  const written = withSections(asStored(sent), { services: [{ $uuid: 'U-new', name: 'assistant' }] })
  const t = heldTokens({ sent, written, version: 'V1', itemVersions: { 'U-home': 'h1', 'U-cta': 'c1', 'U-new': 'n1' } })
  assert.equal(t.itemVersions['U-new'], undefined)
})

test('heldTokens: an item held before and gone after leaves the set', () => {
  // The push dropped `old` (its version was sent, so the backend deleted it), or the
  // site deleted it: either way a version for it must not be sent again.
  const sent = siteDoc([held('cta', 'x')])
  const t = heldTokens({
    sent,
    written: asStored(sent),
    version: 'V1',
    itemVersions: { 'U-home': 'h1', 'U-cta': 'c1' },
    held: { 'U-home': 'h0', 'U-cta': 'c0', 'U-old': 'o0' }
  })
  assert.deepEqual(t.itemVersions, { 'U-home': 'h1', 'U-cta': 'c1' })
})

// ─── what a backend that cleans rich text at write removed ────────────────────
// The store cleans each write to the vocabulary and answers what it removed beside each
// finalized document (`cleaned`). A push never writes the returned document over the file,
// so the file still holds what went: the push says so, beside the file, and counts the
// section as its own — what the store removed is nobody's edit.

const HREF = '/content/0/content/0/marks/0/attrs/href'
const sectionWith = (id, marks) => ({
  type: 'Section',
  stable_id: id,
  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Go', marks }] }] }
})
const linkedTo = (href) => [{ type: 'link', attrs: { href } }]

test('heldTokens: a section the backend cleaned to the vocabulary is held, its new version banked', () => {
  const sent = siteDoc([sectionWith('cta', linkedTo('ftp://example.com/x'))])
  const written = asStored(siteDoc([sectionWith('cta', [])]))
  const t = heldTokens({ sent, written, version: 'V1', itemVersions: { 'U-home': 'h1', 'U-cta': 'c1' }, held: { 'U-cta': 'c0' } })
  // Kept, the section would keep c0 — the version for what was sent — and the next push of
  // the same file would read as a conflict with an edit nobody made.
  assert.deepEqual(t.itemVersions, { 'U-home': 'h1', 'U-cta': 'c1' })
  assert.deepEqual([t.held, t.kept], [['pages/home/cta.md', 'pages/home/page.yml'], []])
})

test('heldTokens: CONTROL — a section cleaned AND edited by someone else is still theirs', () => {
  const sent = siteDoc([sectionWith('cta', linkedTo('ftp://example.com/x'))])
  const written = asStored(siteDoc([held('cta', 'B edited this')]))
  const t = heldTokens({ sent, written, version: 'V1', itemVersions: { 'U-home': 'h1', 'U-cta': 'c1' }, held: { 'U-cta': 'c0' } })
  assert.deepEqual(t.kept, ['pages/home/cta.md'])
  assert.equal(t.itemVersions['U-cta'], 'c0')
})

// ─── what a push says it moved ───────────────────────────────────────────────
// The lane's one entity is the site's whole document, so the backend's flag counts to 1.

const pageOf = (...sections) => ({
  info: { name: 'Acme', default_language: 'en' },
  pages: [
    {
      $uuid: 'P',
      route: '/home',
      slug: 'home',
      mode: 'page',
      stable_id: 'home',
      page_sections: sections.map(([id, text]) => ({
        stable_id: id,
        data: { content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } }
      }))
    }
  ]
})

test("a push names the files it moved, by the author's own names", async () => {
  const dir = tmpSite()
  mkdirSync(join(dir, 'pages', 'home'), { recursive: true })
  writeFileSync(join(dir, 'pages', 'home', '1-hero.md'), 'Now\n')
  writeFileSync(join(dir, 'pages', 'home', '2-more.md'), 'Same\n')
  writeFileSync(join(dir, 'pages', 'home', '3-new.md'), 'New\n')
  writeUnitBases(dir, ORIGIN, {
    local: computeUnitHashes(pageOf(['hero', 'Before'], ['more', 'Same'], ['gone', 'Bye']))
  })
  const sent = pageOf(['hero', 'Now'], ['more', 'Same'], ['new', 'New'])
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1' }]))
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: { ...siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }), siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) } },
    report
  })
  assert.equal(res.exitCode, 0)
  const said = calls.note.join('\n')
  assert.match(said, /site-content: 3 files changed/)
  assert.match(said, /  pages\/home\/1-hero\.md/)
  assert.match(said, /  pages\/home\/3-new\.md \(new\)/)
  assert.match(said, /  pages\/home\/gone\.md \(removed\)/)
  assert.doesNotMatch(said, /2-more/)
  assert.doesNotMatch(said, /1 changed/)
})

test('a push moving more files than it lists says how many more', () => {
  const dir = tmpSite()
  const before = pageOf(...Array.from({ length: 15 }, (_, i) => [`s${i}`, 'old']))
  const after = pageOf(...Array.from({ length: 15 }, (_, i) => [`s${i}`, 'new']))
  const lines = describeContentMoved(dir, after, computeUnitHashes(before))
  assert.equal(lines[0], 'site-content: 15 files changed')
  assert.equal(lines.length, 14)
  assert.equal(lines[13], '  … and 3 more')
})

test("a push that moved no file says it was the site's settings", () => {
  const dir = tmpSite()
  const doc = pageOf(['hero', 'Same'])
  assert.deepEqual(describeContentMoved(dir, doc, computeUnitHashes(doc)), [
    "site-content: the site's settings changed, in a file such as site.yml, theme.yml or queries.yml"
  ])
})

test('a push with nothing to compare with says only that it changed', () => {
  assert.deepEqual(describeContentMoved(tmpSite(), pageOf(['hero', 'Now']), {}), ['site-content: changed'])
})

// A push sends the delivered document, so a file can be listed with nothing changed in it: each media
// file is there by a serve address that changes with the file, and the foundation by the version it pins.
const siteWithFiles = (...names) => {
  const dir = tmpSite()
  mkdirSync(join(dir, 'pages', 'home'), { recursive: true })
  for (const name of names) writeFileSync(join(dir, 'pages', 'home', name), 'Same\n')
  return dir
}
const media = (name) => `https://media.test/${name}`
const siteDocPinning = (pin, image) => ({
  ...pageOf(['hero', 'Same']),
  info: { name: 'Acme', default_language: 'en', foundation: pin },
  // `seo.image` is written in site.yml, and the document keeps it here: no unit holds it.
  settings: { seo: { image } }
})

test('a file listed because of a picture it shows names the picture', () => {
  const dir = siteWithFiles('1-hero.md', '2-more.md', '3-text.md')
  const before = pageOf(['hero', media('hero-1')], ['more', media('same')], ['text', `Before ${media('same')}`])
  const after = pageOf(['hero', media('hero-2')], ['more', media('same')], ['text', `Now ${media('same')}`])
  assert.deepEqual(
    describeContentMoved(dir, after, computeUnitHashes(before), {
      before: {
        assetRewrite: {
          'pages/home/hero.webp': media('hero-1'),
          'pages/home/same.webp': media('same'),
          '/elsewhere.png': media('elsewhere-1')
        }
      },
      now: {
        assetRewrite: {
          'pages/home/hero.webp': media('hero-2'),
          'pages/home/same.webp': media('same'),
          '/elsewhere.png': media('elsewhere-2')
        }
      }
    }),
    // `3-text.md` shows a picture too, one that stayed, so it moved for its own reasons.
    ['site-content: 2 files changed', '  pages/home/1-hero.md (hero.webp changed)', '  pages/home/3-text.md']
  )
})

test('site.yml says what moved it: the foundation it pins, and a picture its settings name', () => {
  const was = siteDocPinning('@acme/site@0.1.0', media('card-1'))
  const is = siteDocPinning('@acme/site@0.2.0', media('card-2'))
  assert.deepEqual(
    describeContentMoved(tmpSite(), is, computeUnitHashes(was), {
      before: { assetRewrite: { '/card.png': media('card-1') }, injectInfo: { foundation: '@acme/site@0.1.0' } },
      now: { assetRewrite: { '/card.png': media('card-2') }, injectInfo: { foundation: '@acme/site@0.2.0' } }
    }),
    ['site-content: 1 file changed', '  site.yml (foundation now @acme/site@0.2.0, card.png changed)']
  )
})

test('a replaced share card alone is listed under site.yml, though it moves no unit', () => {
  const was = siteDocPinning('@acme/site@0.1.0', media('card-1'))
  const is = siteDocPinning('@acme/site@0.1.0', media('card-2'))
  assert.deepEqual(computeUnitHashes(was), computeUnitHashes(is))
  assert.deepEqual(
    describeContentMoved(tmpSite(), is, computeUnitHashes(was), {
      before: { assetRewrite: { '/card.png': media('card-1') }, injectInfo: { foundation: '@acme/site@0.1.0' } },
      now: { assetRewrite: { '/card.png': media('card-2') }, injectInfo: { foundation: '@acme/site@0.1.0' } }
    }),
    ['site-content: 1 file changed', '  site.yml (card.png changed)']
  )
})

test('with no record of the last push, a moved file is listed with no reason given', () => {
  const was = siteDocPinning('@acme/site@0.1.0', media('card-1'))
  const is = siteDocPinning('@acme/site@0.2.0', media('card-2'))
  assert.deepEqual(
    describeContentMoved(tmpSite(), is, computeUnitHashes(was), {
      now: { assetRewrite: { '/card.png': media('card-2') }, injectInfo: { foundation: '@acme/site@0.2.0' } }
    }),
    ['site-content: 1 file changed', '  site.yml']
  )
})

test('a file showing several changed pictures names a few, then says how many more', () => {
  const dir = siteWithFiles('1-hero.md')
  const lineFor = (names) =>
    describeContentMoved(dir, pageOf(['hero', names.map((n) => media(`${n}-2`)).join(' ')]), computeUnitHashes(pageOf(['hero', 'Before'])), {
      before: { assetRewrite: Object.fromEntries(names.map((n) => [`pages/home/${n}`, media(`${n}-1`)])) },
      now: { assetRewrite: Object.fromEntries(names.map((n) => [`pages/home/${n}`, media(`${n}-2`)])) }
    })[1]
  assert.equal(lineFor(['b.webp', 'a.webp']), '  pages/home/1-hero.md (a.webp and b.webp changed)')
  assert.equal(lineFor(['c.webp', 'a.webp', 'b.webp']), '  pages/home/1-hero.md (a.webp, b.webp and c.webp changed)')
  assert.equal(
    lineFor(['d.webp', 'c.webp', 'a.webp', 'b.webp']),
    '  pages/home/1-hero.md (a.webp, b.webp and 2 more changed)'
  )
})

test('a push compares what it applied with what the last one did, and banks its own after', async () => {
  const dir = siteWithFiles('1-hero.md', '2-text.md')
  writeUnitBases(dir, ORIGIN, {
    local: computeUnitHashes(pageOf(['hero', media('hero-1')], ['text', 'Before']))
  })
  writeSyncCache(dir, ORIGIN, {}, { assetRewrite: { 'pages/home/hero.webp': media('hero-1') } })
  const sent = pageOf(['hero', media('hero-2')], ['text', 'Now'])
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1' }]))
  }
  const { report, calls } = makeReport()
  const applied = { assetRewrite: { 'pages/home/hero.webp': media('hero-2') } }
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: {
      ...siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }),
      siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) },
      applied
    },
    report
  })
  assert.equal(res.exitCode, 0)
  assert.deepEqual(readAppliedInjections(dir, ORIGIN), applied)
  const said = calls.note.join('\n')
  assert.match(said, /site-content: 2 files changed/)
  assert.match(said, /  pages\/home\/1-hero\.md \(hero\.webp changed\)/)
  assert.match(said, /  pages\/home\/2-text\.md$/m)
})

test("a push the backend wrote nothing for keeps the backend's word", async () => {
  const dir = tmpSite()
  writeUnitBases(dir, ORIGIN, { local: computeUnitHashes(pageOf(['hero', 'Before'])) })
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'S1', changed: false, version: 'V1' }]))
  }
  const { report, calls } = makeReport()
  await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: { ...siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }), siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(pageOf(['hero', 'Now'])) } },
    report
  })
  assert.match(calls.note.join('\n'), /site-content: 1 unchanged/)
})

test('a push names, beside each file, what the backend removed', async () => {
  const dir = tmpSite()
  mkdirSync(join(dir, 'pages', 'home'), { recursive: true })
  writeFileSync(join(dir, 'pages', 'home', '1-cta.md'), '[Go](ftp://example.com/x)\n')
  const sent = siteDoc([sectionWith('cta', linkedTo('ftp://example.com/x'))])
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      ok(
        finalized([
          {
            index: 0,
            uuid: 'S1',
            changed: true,
            version: 'V1',
            item_versions: { 'U-home': 'h1', 'U-cta': 'c1' },
            document: asStored(siteDoc([sectionWith('cta', [])])),
            cleaned: [{ $uuid: 'U-cta', field: 'data.content', path: HREF, rule: 'url' }]
          }
        ])
      )
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: {
      ...siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }),
      siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) }
    },
    report
  })
  assert.equal(res.exitCode, 0)
  // Named by the author's file — `1-cta.md`, not the unit's `cta.md`.
  assert.ok(
    calls.note.includes('! pages/home/1-cta.md: a link to `ftp://example.com/x` is never followed — the backend removed it'),
    calls.note.join('\n')
  )
  assert.ok(calls.note.some((m) => /files still hold what the backend removed/.test(m)))
  assert.ok(!calls.note.some((m) => /by someone else/.test(m)), calls.note.join('\n'))
  assert.equal(readItemBaseVersions(dir, ORIGIN)['U-cta'], 'c1')
  rmSync(dir, { recursive: true, force: true })
})

test('CONTROL — a push the backend removed nothing from says nothing of it', async () => {
  const dir = tmpSite()
  const sent = siteDoc([held('cta', 'x')])
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1', document: asStored(sent) }]))
  }
  const { report, calls } = makeReport()
  await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: { ...siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }), siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) } },
    report
  })
  assert.ok(!calls.note.some((m) => /backend removed/.test(m)), calls.note.join('\n'))
  rmSync(dir, { recursive: true, force: true })
})

test("a records push names, beside the record's file, what the backend removed", async () => {
  const dir = tmpSite()
  mkdirSync(join(dir, 'records', 'article'), { recursive: true })
  const file = join(dir, 'records', 'article', 'a.yml')
  writeFileSync(file, "title: A\nbody: '[Go](ftp://example.com/x)'\n")
  const body = (marks) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Go', marks }] }] })
  const entities = [
    ['entities/folder.json', { $id: 'folder', $schema: '@uniweb/folder' }],
    ['entities/article/a.json', { $id: 'article/a', $schema: '@a/article', article: { title: 'A', body: body(linkedTo('ftp://example.com/x')) } }]
  ]
  const buffer = createZip([
    {
      name: 'manifest.json',
      data: Buffer.from(JSON.stringify({ format: 'uwx/1', entries: entities.map(([f, d]) => ({ kind: 'entity', uuid: d.$id, file: f })) }))
    },
    ...entities.map(([name, d]) => ({ name, data: Buffer.from(JSON.stringify(d)) }))
  ])
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
    pushFolder: async () =>
      ok(
        finalized([
          { index: 0, uuid: 'FOLDER', changed: true },
          {
            index: 1,
            uuid: 'R1',
            changed: true,
            document: { $uuid: 'R1', $schema: '@a/article', article: { $uuid: 'I1', title: 'A', body: body([]) } },
            cleaned: [{ $uuid: 'I1', field: 'data.body', path: HREF, rule: 'url' }]
          }
        ])
      )
  }
  const pkg = siteOnlyPkg({
    siteContentUuid: 'SITE',
    records: {
      buffer,
      entityCount: 2,
      models: ['@uniweb/folder', '@a/article'],
      index: [{ kind: 'folder' }, { id: 'article/a', slug: 'a', model: '@a/article', sourceFile: file, format: 'yaml' }]
    }
  })
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 0)
  assert.ok(
    calls.note.includes('! records/article/a.yml: a link to `ftp://example.com/x` is never followed — the backend removed it'),
    calls.note.join('\n')
  )
  rmSync(dir, { recursive: true, force: true })
})

test("⛔ a push holds the services it stated, and never one added on the site since this copy's pull", async () => {
  // Held, `assistant` would be stated off by the next push — switching off a service
  // nobody here has seen. And the list a copy kept before 2026-10-07 is replaced.
  const dir = tmpSite()
  bind(dir, 'S1')
  const file = join(dir, 'sync.json')
  const store = JSON.parse(readFileSync(file, 'utf8'))
  store.backends[ORIGIN].services = { backend: 'U-backend' }
  writeFileSync(file, JSON.stringify(store))
  const sent = withSections(siteDoc([held('cta', 'x')]), {
    services: [{ $id: 'search', name: 'search' }, { $id: 'backend', name: 'backend', enabled: false, $uuid: 'U-backend' }]
  })
  const written = withSections(asStored(siteDoc([held('cta', 'x')])), {
    services: [
      { $uuid: 'U-search', name: 'search' },
      { $uuid: 'U-backend', name: 'backend', enabled: false },
      { $uuid: 'U-new', name: 'assistant' }
    ]
  })
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1', item_versions: {}, document: written }]))
  }
  const { report } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: { ...siteOnlyPkg({ siteContentUuid: 'S1' }), siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) } }
  })
  assert.equal(res.exitCode, 0)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).backends[ORIGIN].services, { backend: 'U-backend', search: 'U-search' })
})

test('⭐ a site push records that its pushes send the hiding a strict `pages:` list gives — a refused one does not', async () => {
  // A pull reads a page such a list leaves out that the site shows as one the app showed only
  // after this copy has pushed so; before, the site holds every such page shown (`strictListPlan`).
  const marked = async (response) => {
    const dir = tmpSite()
    bind(dir, 'S1')
    const client = { origin: ORIGIN, updateSiteContent: async () => response }
    const { report } = makeReport()
    await pushSyncPackages({ client, siteDir: dir, report, pkg: siteOnlyPkg({ siteContentUuid: 'S1' }) })
    const state = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8')).backends[ORIGIN]
    rmSync(dir, { recursive: true, force: true })
    return state.strictListsHide
  }
  const written = asStored(siteDoc([held('cta', 'x')]))
  assert.equal(await marked(ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1', item_versions: {}, document: written }]))), true)
  assert.equal(await marked(fail(409)), undefined)
})

test('a pull holds a version for every site-content item it returns, secrets aside', () => {
  const doc = withSections(asStored(siteDoc([held('cta', 'x')])), {
    queries: [{ $uuid: 'U-q', name: 'articles' }],
    secrets: [{ $uuid: 'U-secret', service: 'submit', name: 'key', value: '#ref' }]
  })
  assert.deepEqual(
    pulledItemVersions(doc, { 'U-home': 'h1', 'U-cta': 'c1', 'U-q': 'q1', 'U-secret': 'x1', 'U-elsewhere': 'e1' }),
    { 'U-home': 'h1', 'U-cta': 'c1', 'U-q': 'q1' }
  )
  assert.equal(pulledItemVersions(doc, null), null)
})

test("⛔ A PUSH THAT MERGED SOMEONE ELSE'S EDIT does not bank its token — the next push is refused, not an overwrite", async () => {
  const dir = tmpSite()
  // What A last agreed with the backend on.
  mergeBaseVersions(dir, ORIGIN, { S1: 'V0' })
  mergeItemBaseVersions(dir, ORIGIN, { 'U-home': 'h0', 'U-cta': 'c0', 'U-pricing': 'p0' })
  // A sends cta untouched and pricing edited; the backend kept B's cta.
  const sent = siteDoc([held('cta', 'the text A pulled'), held('pricing', 'A edited this')])
  const written = asStored(siteDoc([held('cta', 'B edited this'), held('pricing', 'A edited this')]))
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      ok(
        finalized([
          {
            index: 0,
            uuid: 'S1',
            changed: true,
            version: 'V1',
            item_versions: { 'U-home': 'h0', 'U-cta': 'c1', 'U-pricing': 'p1' },
            document: written
          }
        ])
      )
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: {
      ...siteOnlyPkg({ siteContentUuid: 'S1' }),
      siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) }
    }
  })
  assert.equal(res.exitCode, 0)
  // What A's NEXT push sends. cta must still carry c0 — the token for A's content —
  // so that editing it now is `pkg != base, host != base`: refused. Banking c1 is
  // what made it `host == base`, and the overwrite.
  assert.deepEqual(readItemBaseVersions(dir, ORIGIN), { 'U-home': 'h0', 'U-cta': 'c0', 'U-pricing': 'p1' })
  assert.deepEqual(readBaseVersions(dir, ORIGIN), { S1: 'V0' })
  // And A is told its files are behind, rather than finding out from a refusal.
  assert.match(calls.note.join('\n'), /not in your files yet: pages\/home\/cta\.md/)
})

test("⛔ A PUSH THAT KEPT SOMEONE ELSE'S NEW SECTION does not bank the entity token — the next push keeps it", async () => {
  const dir = tmpSite()
  mergeBaseVersions(dir, ORIGIN, { S1: 'V0' })
  mergeItemBaseVersions(dir, ORIGIN, { 'U-home': 'h0', 'U-cta': 'c0' })
  const sent = siteDoc([held('cta', 'A edited this')])
  const written = asStored(siteDoc([held('cta', 'A edited this'), held('added', 'B added this')]))
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      ok(
        finalized([
          {
            index: 0,
            uuid: 'S1',
            changed: true,
            version: 'V1',
            item_versions: { 'U-home': 'h0', 'U-cta': 'c1', 'U-added': 'a1' },
            document: written
          }
        ])
      )
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: {
      ...siteOnlyPkg({ siteContentUuid: 'S1' }),
      siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) }
    }
  })
  assert.equal(res.exitCode, 0)
  // Still V0: B's section was created after it, so the next push — which does not
  // carry that section — KEEPS it. At V1 it would read as one A dropped, and delete it.
  assert.deepEqual(readBaseVersions(dir, ORIGIN), { S1: 'V0' })
  // A's own write is banked as usual.
  assert.deepEqual(readItemBaseVersions(dir, ORIGIN), { 'U-home': 'h0', 'U-cta': 'c1' })
  assert.match(calls.note.join('\n'), /not in your files yet: pages\/home\/added\.md/)
})

test("⭐ a push from a repository sends the commit it was made from, and keeps it as this copy's sync point", async () => {
  // What the backend then holds descends from that commit: the base the next pull merges
  // from (`utils/sync-point.js`), here and — once the backend records it — for every copy
  // whose history holds it.
  const dir = tmpSite()
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  g('init', '-q')
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base')
  const head = g('rev-parse', 'HEAD').trim()
  mergeBaseVersions(dir, ORIGIN, { S1: 'V0' })
  const sent = siteDoc([held('pricing', 'A edited this')])
  let source = 'unset'
  const client = {
    origin: ORIGIN,
    updateSiteContent: async (_uuid, _buf, opts) => {
      source = opts?.source
      return ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1', item_versions: {}, document: asStored(sent) }]))
    }
  }
  const { report } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: { ...siteOnlyPkg({ siteContentUuid: 'S1' }), siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) } }
  })
  assert.equal(res.exitCode, 0)
  assert.equal(source, head)
  assert.equal(readSyncPoint(dir, ORIGIN), head)
})

test("⛔ a push whose content landed and whose records were refused keeps no sync point — the commit describes one lane and not the other", async () => {
  // As the base, that commit would read the records the backend refused as its removal of
  // them. Measured: the pull after such a push reverted the record edits, exit 0.
  const dir = tmpSite()
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  g('init', '-q')
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base')
  const before = g('rev-parse', 'HEAD').trim()
  writeSyncPoint(dir, ORIGIN, before)
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'edits')
  mergeBaseVersions(dir, ORIGIN, { S1: 'V0' })
  const sent = siteDoc([held('pricing', 'A edited this')])
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1', item_versions: {}, document: asStored(sent) }])),
    pushFolder: async () => fail(409, JSON.stringify({ status: 409, title: 'Conflict', detail: 'the folder moved' }))
  }
  const { report } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: {
      ...siteOnlyPkg({ siteContentUuid: 'S1' }),
      siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) },
      records: { buffer: Buffer.from('c'), entityCount: 1, models: ['@uniweb/folder'], index: [{ kind: 'folder' }] }
    }
  })
  assert.equal(res.exitCode, 1)
  assert.equal(res.complete, undefined)
  assert.equal(readSyncPoint(dir, ORIGIN), before, 'the sync point moved to a commit the backend holds only half of')
  assert.equal(readBaseVersions(dir, ORIGIN).S1, 'V1', 'the lane that landed is banked')
})

// ── the push gate: a base claimed only while the files hold it ──────────────

test('⛔ a push to a site the backend has, from a copy holding no versions, is refused — it would go over whatever changed there', () => {
  // An entry without a token falls back to the `collision` policy, which the client sends as
  // `force`: a fresh copy's first push used to overwrite the backend unconditionally.
  const dir = tmpSite()
  bind(dir, 'S1')
  const why = untakenBase(dir, ORIGIN)
  assert.ok(why, 'pushed with no precondition')
  assert.match(why.headline, /holds no record of the backend content/)
  mergeBaseVersions(dir, ORIGIN, { S1: 'V1' })
  assert.equal(untakenBase(dir, ORIGIN), null, 'CONTROL — a copy that took the site pushes')
})

test('a push that creates the site has nothing to be stale against', () => {
  const dir = tmpSite()
  assert.equal(untakenBase(dir, ORIGIN), null)
})

test("⛔ in a repository a push claims the versions it holds only while HEAD's history holds the commit they describe", () => {
  const dir = tmpSite()
  bind(dir, 'S1')
  const g = (...a) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  g('init', '-q')
  g('commit', '-q', '--allow-empty', '-m', 'base')
  mergeBaseVersions(dir, ORIGIN, { S1: 'V1' })
  assert.match(untakenBase(dir, ORIGIN)?.headline || '', /does not hold the backend content/, 'versions with no commit they describe')
  writeSyncPoint(dir, ORIGIN, g('rev-parse', 'HEAD').trim())
  assert.equal(untakenBase(dir, ORIGIN), null, 'CONTROL — the commit is in the history')
  // A merge abandoned: the versions describe a commit the branch never took.
  const abandoned = g('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'the merge nobody committed').trim()
  writeSyncPoint(dir, ORIGIN, abandoned)
  const why = untakenBase(dir, ORIGIN)
  assert.match(why?.lines.join('\n') || '', /not in your history/)
})

test('a push during a merge still waiting for its commit is told to finish it — not that a merge was abandoned', () => {
  const dir = tmpSite()
  bind(dir, 'S1')
  const g = (...a) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  g('init', '-q')
  writeFileSync(join(dir, 'page.md'), 'base\n')
  g('add', '-A')
  g('commit', '-qm', 'base')
  // The sync point a pull made, on a side of history the branch has not taken yet.
  g('checkout', '-qb', 'pulled')
  writeFileSync(join(dir, 'page.md'), 'theirs\n')
  g('commit', '-qam', 'the backend content')
  const pulled = g('rev-parse', 'HEAD').trim()
  g('checkout', '-q', '-')
  writeFileSync(join(dir, 'page.md'), 'mine\n')
  g('commit', '-qam', 'mine')
  mergeBaseVersions(dir, ORIGIN, { S1: 'V1' })
  writeSyncPoint(dir, ORIGIN, pulled)
  assert.throws(() => g('merge', pulled), 'the merge was meant to stop on its conflict')
  writeFileSync(join(dir, 'page.md'), 'both\n')
  g('add', 'page.md') // settled, not yet committed
  const why = untakenBase(dir, ORIGIN)
  assert.equal(why?.headline, 'Not pushed — a merge is in progress here.')
  assert.match(why.lines.join('\n'), /git commit/)
  // CONTROL — committed, the branch holds the sync point and the push may go.
  g('commit', '-q', '--no-edit')
  assert.equal(untakenBase(dir, ORIGIN), null)
})

test('CONTROL — outside a repository a push names no commit and keeps no sync point', async () => {
  const dir = tmpSite()
  mergeBaseVersions(dir, ORIGIN, { S1: 'V0' })
  const sent = siteDoc([held('pricing', 'A edited this')])
  let source = 'unset'
  const client = {
    origin: ORIGIN,
    updateSiteContent: async (_uuid, _buf, opts) => {
      source = opts?.source
      return ok(finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1', item_versions: {}, document: asStored(sent) }]))
    }
  }
  const { report } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: { ...siteOnlyPkg({ siteContentUuid: 'S1' }), siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) } }
  })
  assert.equal(res.exitCode, 0)
  assert.equal(source, null)
  assert.equal(readSyncPoint(dir, ORIGIN), null)
})

test('a push that holds everything it was sent banks every token, and says nothing', async () => {
  // Control for the two above: the ordinary push must still re-arm both grains —
  // not banking would make the NEXT push a false conflict (the older failure).
  const dir = tmpSite()
  mergeBaseVersions(dir, ORIGIN, { S1: 'V0' })
  mergeItemBaseVersions(dir, ORIGIN, { 'U-home': 'h0', 'U-cta': 'c0', 'U-pricing': 'p0' })
  const sent = siteDoc([held('cta', 'x'), held('pricing', 'A edited this')])
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      ok(
        finalized([
          {
            index: 0,
            uuid: 'S1',
            changed: true,
            version: 'V1',
            item_versions: { 'U-home': 'h0', 'U-cta': 'c0', 'U-pricing': 'p1' },
            document: asStored(sent)
          }
        ])
      )
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: {
      ...siteOnlyPkg({ siteContentUuid: 'S1' }),
      siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) }
    }
  })
  assert.equal(res.exitCode, 0)
  assert.deepEqual(readItemBaseVersions(dir, ORIGIN), { 'U-home': 'h0', 'U-cta': 'c0', 'U-pricing': 'p1' })
  assert.deepEqual(readBaseVersions(dir, ORIGIN), { S1: 'V1' })
  assert.doesNotMatch(calls.note.join('\n'), /not in your files yet/)
})

test('a stale refusal explains WHICH pages diverged, and attributes them', async () => {
  const dir = tmpSite()
  const page = (id, slug, body) => ({
    stable_id: id,
    slug: { en: slug },
    title: { en: slug },
    page_sections: [
      {
        type: 'Section',
        stable_id: slug,
        content: {
          type: 'doc',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: body }] }
          ]
        }
      }
    ]
  })
  const uwx = (doc) =>
    createZip([
      {
        name: 'manifest.json',
        data: Buffer.from(
          JSON.stringify({
            format: 'uwx/1',
            entries: [{ kind: 'entity', uuid: 'S1', file: 'entities/S1.json' }]
          })
        )
      },
      { name: 'entities/S1.json', data: Buffer.from(JSON.stringify(doc)) }
    ])
  // Base = what both sides last agreed on. We edited /home; they added /news and
  // edited /about. Forcing would DELETE their new page — the headline.
  const base = {
    $model: '@uniweb/site-content',
    pages: [page('h', 'home', 'H0'), page('a', 'about', 'A0')]
  }
  writeUnitBases(dir, ORIGIN, {
    local: computeUnitHashes(base),
    remote: computeUnitHashes(base)
  })
  const localDoc = {
    $model: '@uniweb/site-content',
    pages: [page('h', 'home', 'H-mine'), page('a', 'about', 'A0')]
  }
  const remoteDoc = {
    $model: '@uniweb/site-content',
    pages: [
      page('h', 'home', 'H0'),
      page('a', 'about', 'A-theirs'),
      page('n', 'news', 'new upstream')
    ]
  }

  const problem = {
    status: 409,
    title: 'Conflict',
    detail: 'x',
    reason: 'stale_base',
    stale_entities: ['S1']
  }
  const client = {
    origin: 'http://x',
    updateSiteContent: async () => ({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      text: async () => JSON.stringify(problem),
      json: async () => problem
    }),
    pullSiteContent: async () => ({
      ok: true,
      arrayBuffer: async () => uwx(remoteDoc)
    })
  }
  const { report, calls } = makeReport()
  const pkg = siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} })
  pkg.siteContent.buffer = uwx(localDoc)

  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg,
    report
  })
  assert.equal(res.exitCode, 1)
  const out = [...calls.error, ...calls.note].join('\n')
  assert.match(out, /forcing DELETES these.*news/)
  assert.match(out, /Changed upstream — forcing discards these.*about/)
  assert.match(out, /Changed by you.*home/)
})

test('the stale explainer degrades to the plain refusal when the remote read fails', async () => {
  // It runs on an already-failed path: a second failure must not replace a clear
  // error with a confusing one.
  const dir = tmpSite()
  const problem = {
    status: 409,
    reason: 'stale_base',
    stale_entities: ['S1'],
    title: 'Conflict',
    detail: 'x'
  }
  const client = {
    origin: 'http://x',
    updateSiteContent: async () => ({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      text: async () => JSON.stringify(problem),
      json: async () => problem
    }),
    pullSiteContent: async () => {
      throw new Error('network down')
    }
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }),
    report
  })
  assert.equal(res.exitCode, 1)
  const out = [...calls.error, ...calls.note].join('\n')
  assert.match(out, /newer content than your last pull/)
  assert.match(out, /Changed upstream: 1 entity \(S1\)/) // the fallback line
  assert.match(out, /--force/)
})

test('a stale_base 409 is reported as a staleness refusal, not the structure conflict', async () => {
  const dir = tmpSite()
  const problem = {
    status: 409,
    title: 'Conflict',
    detail: 'content changed upstream since your last pull — pull first (…)',
    reason: 'stale_base',
    stale_entities: ['0198f2']
  }
  const client = {
    origin: 'http://x',
    updateSiteContent: async () => ({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      text: async () => JSON.stringify(problem),
      json: async () => problem
    })
  }
  const { report, calls } = makeReport()
  const pkg = siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} })

  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg,
    report
  })
  assert.equal(res.exitCode, 1)
  const out = [...calls.error, ...calls.note].join('\n')
  assert.match(out, /newer content than your last pull/)
  assert.match(out, /0198f2/)
  assert.match(out, /--force/)
  // Must NOT misreport it as the genesis-owned collection-structure conflict.
  assert.ok(!/collection structure is already established/.test(out))
})

test('a stale_base 409 names the services and queries it lists in stale_keys', async () => {
  // A service or a query has no file path for the per-file account to name, so the
  // refusal names it by its Section's key — and the user is told which ones to pull.
  const dir = tmpSite()
  const problem = {
    status: 409,
    reason: 'stale_base',
    stale_entities: [],
    stale_items: ['U-svc-1', 'U-svc-2', 'U-q'],
    stale_keys: [
      { section: 'services', key: { name: 'search' } },
      { section: 'services', key: { name: 'backend' } },
      { section: 'queries', key: { name: 'articles' } }
    ]
  }
  const client = {
    origin: 'http://x',
    updateSiteContent: async () => ({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      text: async () => JSON.stringify(problem),
      json: async () => problem
    })
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg: siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }), report })
  assert.equal(res.exitCode, 1)
  const out = calls.note.join('\n')
  assert.match(out, /services: search, backend/)
  assert.match(out, /queries: articles/)
  assert.match(out, /pull/)
})

test('describeStaleKeys: one line per Section, and nothing for an entry it cannot name', () => {
  assert.deepEqual(describeStaleKeys(undefined), [])
  assert.deepEqual(
    describeStaleKeys([
      { section: 'services', key: { name: 'search' } },
      { section: 'secrets', key: { service: 'submit', name: 'key' } },
      { section: 'services' },
      { key: { name: 'x' } }
    ]),
    ['Changed on your site since your last pull — services: search', 'Changed on your site since your last pull — secrets: key']
  )
  // A single-item Section comes named by the Section alone.
  assert.deepEqual(describeStaleKeys([{ section: 'settings', key: {} }]), [
    'Changed on your site since your last pull — settings'
  ])
})

test('pushSyncPackages CREATE: mints + records the site $uuid, persists the cache, exit 0', async () => {
  const dir = tmpSite()
  let created = 0
  const client = {
    origin: 'http://x',
    createSiteContent: async () => {
      created++
      return ok(finalized([{ index: 0, uuid: 'NEW-UUID', changed: true }]))
    }
  }
  const { report } = makeReport()
  const pkg = siteOnlyPkg({
    siteContentUuid: undefined,
    hashes: { '@uniweb/site-content site': 'h1' }
  })

  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg,
    report
  })

  assert.equal(created, 1)
  assert.equal(res.exitCode, 0)
  assert.equal(res.boundSiteUuid, 'NEW-UUID')
  assert.equal(readSiteIdentity(dir, ORIGIN).uuid, 'NEW-UUID')
  // Where it was recorded, named truthfully: this said "in site.yml" for a day after
  // identity moved to sync.json, while the create notice beside it said sync.json.
  assert.ok(res.wrote.includes('recorded the site in sync.json'), JSON.stringify(res.wrote))
  // the send-only-changed cache is persisted on success
  const cache = JSON.parse(
    readFileSync(join(dir, '.uniweb/backend-cache.json'), 'utf8')
  ).backends[ORIGIN]
  assert.equal(cache.hashes['@uniweb/site-content site'], 'h1')
  rmSync(dir, { recursive: true, force: true })
})

test('pushSyncPackages UPDATE: a known $uuid updates by uuid (never CREATE)', async () => {
  const dir = tmpSite()
  let updatedWith = null
  let created = 0
  const client = {
    origin: 'http://x',
    createSiteContent: async () => {
      created++
      return ok(finalized([]))
    },
    updateSiteContent: async (uuid) => {
      updatedWith = uuid
      return ok(finalized([{ index: 0, uuid: 'EXIST', changed: false }]))
    }
  }
  const { report } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: 'EXIST' }),
    report
  })

  assert.equal(created, 0, 'a known uuid must UPDATE, never CREATE')
  assert.equal(updatedWith, 'EXIST')
  assert.equal(res.exitCode, 0)
  assert.equal(res.boundSiteUuid, 'EXIST')
  rmSync(dir, { recursive: true, force: true })
})

test('pushSyncPackages: a rejected lane returns exit 1, reports the error, and does NOT persist the cache', async () => {
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    createSiteContent: async () => fail(500, 'server boom')
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: undefined, hashes: { x: 'y' } }),
    report
  })

  assert.equal(res.exitCode, 1)
  assert.ok(calls.error.some((m) => /rejected: HTTP 500/.test(m)))
  assert.equal(
    existsSync(join(dir, '.uniweb/backend-cache.json')),
    false,
    'a failed push must not persist the cache'
  )
  rmSync(dir, { recursive: true, force: true })
})

test('pushSyncPackages: a 409 is shown as the backend names it — with no explanation of our own', async () => {
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    createSiteContent: async () =>
      fail(409, JSON.stringify({ status: 409, title: 'Bad Reference', detail: 'item.data.entry names a record that cannot be referenced' }))
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: undefined, hashes: { x: 'y' } }),
    report
  })

  assert.equal(res.exitCode, 1)
  assert.ok(calls.error.some((m) => /rejected: HTTP 409/.test(m)))
  assert.ok(
    calls.note.includes('Bad Reference — item.data.entry names a record that cannot be referenced'),
    `shows the backend's cause:\n${calls.note.join('\n')}`
  )
  // ⛔ Until 2026-09-26 every 409 was explained as the first folder's rule — "this site's record
  // structure is already established … push it as a new site" — which the backend no longer has.
  assert.ok(!calls.note.some((m) => /push it as a new site/.test(m)))
  rmSync(dir, { recursive: true, force: true })
})

test('pushSyncPackages: a record that would change its type is explained — with nothing to learn from, make it a new record', async () => {
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    createSiteContent: async () =>
      fail(409, JSON.stringify({
        status: 409,
        title: 'Type Changed',
        reason: 'type_changed',
        detail: 'record 01a0-… is stored as @acme/note, and this push sends it as @acme/article',
      }))
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: undefined, hashes: { x: 'y' } }),
    report
  })
  assert.equal(res.exitCode, 1)
  assert.ok(calls.error.some((m) => /would change its type/.test(m)))
  assert.ok(calls.note.some((m) => /stored as @acme\/note/.test(m)), 'the backend\'s naming of the record')
  // An unbound copy has no folder to learn the types from, so it says what works by hand.
  assert.ok(calls.note.some((m) => /delete the `\$uuid` line from its file, keep its name for this push/.test(m)), 'what to do')
  // ⛔ No longer the empty-folder route: a move keeps its entries (`heldTypes`, 2026-11-04).
  assert.ok(!calls.note.some((m) => /empty it/.test(m)))
  rmSync(dir, { recursive: true, force: true })
})

test('⭐ pushSyncPackages: a type refusal learns what each record is held as, so the next push sends the move', async () => {
  // A copy banked before 2026-11-04 knows no types, so it sent a moved record with its `$uuid`.
  const dir = tmpSite()
  bind(dir, 'SITE')
  let read = null
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      fail(409, JSON.stringify({ status: 409, title: 'Type Changed', reason: 'type_changed', detail: 'record T1 is stored as @std/article' })),
    pullFolder: async (uuid) => {
      read = uuid
      return folderLane([STORED_FOLDER, STORED_T1, STORED_T2])
    }
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg: siteOnlyPkg({ siteContentUuid: 'SITE', hashes: { x: 'y' } }), report })
  assert.equal(res.exitCode, 1)
  assert.equal(read, 'SITE', 'read by the site the copy is bound to')
  const state = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8')).backends[ORIGIN]
  assert.deepEqual(state.types, { T1: '@std/article', T2: '@std/article' })
  assert.ok(calls.note.some((m) => /now knows the type the backend holds each of 2 record\(s\) as\. Push again/.test(m)), calls.note.join('\n'))
  rmSync(dir, { recursive: true, force: true })
})

test('pushSyncPackages: the folder refusing every placement as new is explained — empty it first', async () => {
  // Every record moved to another data schema is a new record, so every placement in the site's
  // folder is new, and the backend refuses the folder whole — measured 2026-10-29, thirteen gallery
  // records moving from @std/project to their foundation's own schema. Its count and section were
  // said; what to do was not.
  const { root, site } = talkSite()
  const { emitSyncPackages } = await import('@uniweb/build/uwx')
  try {
    const pkg = await emitSyncPackages(site, { backend: ORIGIN })
    const problem = {
      status: 400,
      title: 'Identity Required',
      reason: 'identity_required',
      detail: 'identity required: entity F, section `contents`: …',
      section_name: 'contents',
      records_without_uuid: 1,
      stored_items: 1
    }
    const client = {
      origin: ORIGIN,
      updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
      pushFolder: async () => ({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: async () => JSON.stringify(problem),
        json: async () => problem
      })
    }
    const { report, calls } = makeReport()
    const res = await pushSyncPackages({ client, siteDir: site, pkg, report })
    assert.equal(res.exitCode, 1)
    const out = [...calls.error, ...calls.note].join('\n')
    assert.match(out, /records push refused — one section carries no item identity \(section contents\)/)
    assert.match(out, /the site's folder, one entry per record/)
    assert.match(out, /Put back each file's `\$uuid` line \(git has it\)/)
    // The empty-folder route stays, last, for replacing every record with new ones.
    assert.match(out, /To replace every record in the folder with new ones instead, push once with the records directory/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('pushSyncPackages: the folder lane is keyed by the bound site uuid', async () => {
  const dir = tmpSite()
  let folderKey = null
  const client = {
    origin: 'http://x',
    updateSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
    pushFolder: async (uuid) => {
      folderKey = uuid
      return ok(finalized([{ index: 0, uuid: 'FOLDER', changed: true }]))
    }
  }
  const { report } = makeReport()
  const pkg = siteOnlyPkg({
    siteContentUuid: 'SITE',
    records: {
      buffer: Buffer.from('c'),
      entityCount: 1,
      models: ['@uniweb/folder'],
      index: [{ kind: 'folder' }]
    }
  })

  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg,
    report
  })

  assert.equal(res.exitCode, 0)
  assert.equal(
    folderKey,
    'SITE',
    'the folder push is keyed by the site-content uuid'
  )
  rmSync(dir, { recursive: true, force: true })
})

test('⭐ pushSyncPackages: a push banks what the folder now places, and retires what it no longer does', async () => {
  // As a push that moved one record to another schema: the folder came back placing NEW where OLD was.
  // The copy's own records are in its map, as every push and pull leaves them.
  const dir = tmpSite()
  writeFileSync(
    join(dir, 'sync.json'),
    JSON.stringify({
      version: 1,
      backends: {
        'http://x': {
          site: { uuid: 'SITE' },
          records: { 'own-old': 'OLD', 'own-keep': 'KEEP' },
          types: { OLD: '@std/project', KEEP: '@std/article' }
        }
      }
    })
  )
  const returned = {
    $schema: '@uniweb/folder',
    contents: [
      { kind: 'ref', name: 'launch', entry: { schema: '@acme/project', entity: 'NEW' }, $uuid: 'E1' },
      { kind: 'ref', name: 'keep', entry: { schema: '@std/article', entity: 'KEEP' }, $uuid: 'E2' }
    ]
  }
  const client = {
    origin: 'http://x',
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
    pushFolder: async () => ok(finalized([{ index: 0, uuid: 'FOLDER', changed: true, document: returned }]))
  }
  const { report } = makeReport()
  const pkg = siteOnlyPkg({
    siteContentUuid: 'SITE',
    records: { buffer: Buffer.from('c'), entityCount: 1, models: ['@uniweb/folder'], index: [{ kind: 'folder' }] }
  })
  const res = await pushSyncPackages({ client, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 0)
  const state = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8')).backends['http://x']
  assert.deepEqual(state.types, { NEW: '@acme/project', KEEP: '@std/article' })
  assert.deepEqual(state.retired, { OLD: '@std/project' })
  rmSync(dir, { recursive: true, force: true })
})

// ⛔ A backend must echo `$disabled: true` on a record it stored disabled. One that
// predates the key stores the draft ENABLED, and it would be delivered once the site is
// published. The push fails, after banking its state, so a publish (which stops on
// anything but 0) never goes live on top of it, and the file keeps its `draft: true`.
const draftPush = (echo) => {
  const dir = tmpSite()
  mkdirSync(join(dir, 'records', 'article'), { recursive: true })
  const file = join(dir, 'records', 'article', 'soon.yml')
  writeFileSync(file, 'title: Soon\ndraft: true\n')
  const declaration = {
    name: '@a/article',
    sections: { article: { brief: true, fields: { title: { type: 'string' } } } }
  }
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
    pushFolder: async () =>
      ok(
        finalized([
          { index: 0, uuid: 'FOLDER', changed: true },
          {
            index: 1,
            uuid: 'R1',
            changed: true,
            document: {
              $uuid: 'R1',
              $model: '@a/article',
              ...(echo ? { $disabled: true } : {}),
              article: { title: 'Soon' }
            }
          }
        ])
      )
  }
  const pkg = siteOnlyPkg({
    siteContentUuid: 'SITE',
    records: {
      buffer: Buffer.from('c'),
      entityCount: 2,
      models: ['@uniweb/folder', '@a/article'],
      index: [
        { kind: 'folder' },
        { id: 'article/soon', slug: 'soon', model: '@a/article', sourceFile: file, format: 'yaml', declaration, draft: true }
      ]
    }
  })
  return { dir, file, client, pkg }
}

// ⭐ A LINK RECORD'S IDENTITY is its folder entry's `$uuid` (`@uniweb/link`, 2026-09-28): the push
// banks it as a record's — into the file the first time, then mapped per backend.
test('a link record takes the uuid the backend gives its folder entry, into its file and the map', async () => {
  const dir = tmpSite()
  mkdirSync(join(dir, 'records', 'uniweb', 'link'), { recursive: true })
  const file = join(dir, 'records', 'uniweb', 'link', 'tour.yml')
  writeFileSync(file, 'url: https://vimeo.com/1\n')
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
    pushFolder: async () =>
      ok(
        finalized([
          {
            index: 0,
            uuid: 'FOLDER',
            changed: true,
            document: { $schema: '@uniweb/folder', contents: [{ kind: 'link', name: 'tour', url: 'https://vimeo.com/1', $uuid: 'L1' }] }
          }
        ])
      )
  }
  const pkg = siteOnlyPkg({
    siteContentUuid: 'SITE',
    records: {
      buffer: Buffer.from('c'),
      entityCount: 1,
      models: ['@uniweb/folder'],
      index: [{ kind: 'folder' }],
      links: [{ id: 'uniweb/link/tour', slug: 'tour', url: 'https://vimeo.com/1', ownId: null, uuid: null, sourceFile: file }]
    }
  })
  const { report } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 0)
  assert.deepEqual(yaml.load(readFileSync(file, 'utf8')), { $uuid: 'L1', url: 'https://vimeo.com/1' })
  const state = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8')).backends[ORIGIN]
  assert.equal(state.records.L1, 'L1')
  rmSync(dir, { recursive: true, force: true })
})

// ⭐ THE PLACEMENTS ARE THE FOLDER THE BACKEND STORED, WHOLE (`writeFolderPlacements`). An entry gone
// from it, one the app removed, leaves the map with it: kept, the next push stamped its `$uuid` on a
// record's entry again, and the backend re-created the entry (measured on a site, 2026-11-10).
test('⭐ a push banks the placements of the folder it stored, whole: an entry gone from it leaves the map', async () => {
  const dir = tmpSite()
  bind(dir, 'SITE')
  const store = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8'))
  store.backends[ORIGIN].folders = { '@T1': 'P1', designing: 'P1', '@T9': 'P9', removed: 'P9' }
  writeFileSync(join(dir, 'sync.json'), JSON.stringify(store))
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
    pushFolder: async () =>
      ok(
        finalized([
          {
            index: 0,
            uuid: 'FOLDER',
            changed: true,
            document: { $schema: '@uniweb/folder', contents: [{ kind: 'ref', name: 'designing', entry: { schema: '@std/article', entity: 'T1' }, $uuid: 'P1' }] }
          }
        ])
      )
  }
  const pkg = siteOnlyPkg({
    siteContentUuid: 'SITE',
    records: { buffer: Buffer.from('c'), entityCount: 1, models: ['@uniweb/folder'], index: [{ kind: 'folder' }] }
  })
  const { report } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 0)
  const state = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8')).backends[ORIGIN]
  assert.deepEqual(state.folders, { '@T1': 'P1', designing: 'P1' })
  rmSync(dir, { recursive: true, force: true })
})

// ⭐ A FOLDER A PUSH EMPTIED comes back with no `contents` at all, `{ $uuid, $schema }` (measured on
// a local backend, 2026-12-08), and is found by its `$schema`. Found by its `contents` until then, it
// was never banked: the copy went on naming the records it took out, and every later push asked to
// remove them again and stopped without `--yes`.
test('⭐ a push that empties the folder clears its placements, so the next push asks nothing', async () => {
  const dir = tmpSite()
  bind(dir, 'SITE')
  const store = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8'))
  store.backends[ORIGIN].folders = { '@T1': 'P1', designing: 'P1' }
  store.backends[ORIGIN].types = { T1: '@std/article' }
  writeFileSync(join(dir, 'sync.json'), JSON.stringify(store))
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
    pushFolder: async () =>
      ok(finalized([{ index: 0, uuid: 'FOLDER', changed: true, document: { $uuid: 'FOLDER', $schema: '@uniweb/folder' } }]))
  }
  const pkg = siteOnlyPkg({
    siteContentUuid: 'SITE',
    records: { buffer: Buffer.from('c'), entityCount: 1, models: ['@uniweb/folder'], index: [{ kind: 'folder' }] }
  })
  const { report } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 0)
  const state = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8')).backends[ORIGIN]
  assert.equal(state.folders, undefined)
  assert.equal(state.types, undefined)
  assert.deepEqual(readFolderItemUuids(dir, ORIGIN), {})
  rmSync(dir, { recursive: true, force: true })
})

// ⭐ A FILE RECORD'S IDENTITY is its folder entry's `$uuid`, banked by the file's path — a file
// cannot carry it (`@uniweb/file`, 2026-09-28).
test('a file record’s entry uuid is banked by the file’s path', async () => {
  const dir = tmpSite()
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
    pushFolder: async () =>
      ok(
        finalized([
          {
            index: 0,
            uuid: 'FOLDER',
            changed: true,
            document: { $schema: '@uniweb/folder', contents: [{ kind: 'file', name: 'brochure', file: { url: 'https://cdn.example/a1/base.pdf' }, $uuid: 'F1' }] }
          }
        ])
      )
  }
  const pkg = siteOnlyPkg({
    siteContentUuid: 'SITE',
    records: {
      buffer: Buffer.from('c'),
      entityCount: 1,
      models: ['@uniweb/folder'],
      index: [{ kind: 'folder' }],
      files: [{ id: 'uniweb/file/brochure', slug: 'brochure', poolPath: 'uniweb/file/brochure.pdf', uuid: null }]
    }
  })
  const { report } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 0)
  const state = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8')).backends[ORIGIN]
  assert.deepEqual(state.files, { 'uniweb/file/brochure.pdf': 'F1' })
  rmSync(dir, { recursive: true, force: true })
})

test('a draft the backend stored enabled fails the push, naming it, and the file stays a draft', async () => {
  const { dir, file, client, pkg } = draftPush(false)
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 1)
  const said = calls.error.join('\n')
  assert.match(said, /did not keep a record as a draft/)
  assert.match(said, /records\/article\/soon\.yml/)
  const out = yaml.load(readFileSync(file, 'utf8'))
  assert.equal(out.draft, true, 'the draft flag survives')
  assert.equal(out.$uuid, 'R1', 'identity is still written back')
  rmSync(dir, { recursive: true, force: true })
})

// CONTROL — a backend that kept it: exit 0, nothing reported, the file rendered as a draft.
test('CONTROL — a draft the backend kept pushes cleanly and stays a draft', async () => {
  const { dir, file, client, pkg } = draftPush(true)
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 0)
  assert.deepEqual(calls.error, [])
  assert.deepEqual(yaml.load(readFileSync(file, 'utf8')), { $uuid: 'R1', title: 'Soon', draft: true })
  rmSync(dir, { recursive: true, force: true })
})

test('a 422 template refusal names each record it cannot copy, in the backend\'s words', async () => {
  const dir = tmpSite()
  // As measured on a local backend (2026-09-28): a push asking `template: true` over a folder
  // holding a record from another workspace is refused whole, naming each record.
  const problem = {
    status: 422,
    title: 'Template Records Not Copyable',
    reason: 'template_records_not_copyable',
    records: [{ name: 'personal-book', entity: '01a0e8f4', reason: 'outside_workspace', detail: '`personal-book` belongs to another workspace' }],
    limit: 20
  }
  const client = {
    origin: 'http://x',
    updateSiteContent: async () => ({
      ok: false,
      status: 422,
      statusText: 'Unprocessable Content',
      text: async () => JSON.stringify(problem),
      json: async () => problem
    }),
    pullSiteContent: async () => ({ ok: false, status: 500 })
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg: siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }), report })
  assert.equal(res.exitCode, 1)
  const out = [...calls.error, ...calls.note].join('\n')
  assert.match(out, /Template Records Not Copyable/)
  assert.match(out, /personal-book — `personal-book` belongs to another workspace/)
  // ⛔ Not the raw problem document it printed until 2026-09-28.
  assert.doesNotMatch(out, /"reason":"template_records_not_copyable"/)
  // With no `written`, the refusal came before the write.
  assert.match(out, /Nothing was written/)
  rmSync(dir, { recursive: true, force: true })
})

test('writtenDespiteRefusal: the reply a designation refused after the write carries, and nothing else', () => {
  const written = { report: { finalized: [] }, site: { composite_uuid: 'C1', content_entity_uuid: 'S1' } }
  assert.equal(writtenDespiteRefusal({ reason: 'template_records_not_copyable', records: [], written }), written)
  // CONTROLS — no `written` is a refusal before the write; another refusal's is not read.
  assert.equal(writtenDespiteRefusal({ reason: 'template_records_not_copyable', records: [] }), null)
  assert.equal(writtenDespiteRefusal({ reason: 'stale_base', written }), null)
  assert.equal(writtenDespiteRefusal(null), null)
})

test("⭐ a designation refused after the write banks the write as a 200's is banked, sends the site's content again next time, and fails the push", async () => {
  // As backend declared it (2026-12-08): a push asking `template: true` is checked again once its
  // content is written, and a refusal then carries `written`, the reply a `200` would have carried
  // about the write, with no `template`. ⛔ Until then the CLI banked nothing of such a push, and the
  // next one was refused as stale until a pull (measured against a local backend, 2026-12-08).
  const dir = tmpSite()
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  g('init', '-q')
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base')
  const head = g('rev-parse', 'HEAD').trim()
  mergeBaseVersions(dir, ORIGIN, { S1: 'V0' })
  const sent = siteDoc([held('pricing', 'A edited this')])
  const problem = {
    status: 422,
    title: 'Template Records Not Copyable',
    detail: "A record a site made from this template would copy cannot be copied. This push's content was written; the site is not a template.",
    reason: 'template_records_not_copyable',
    records: [{ name: 'personal-book', entity: '01a0e8f4', reason: 'outside_workspace', detail: '`personal-book` belongs to another workspace' }],
    written: {
      ...finalized([{ index: 0, uuid: 'S1', changed: true, version: 'V1', item_versions: {}, document: asStored(sent) }]),
      site: { composite_uuid: 'C1', content_entity_uuid: 'S1' }
    }
  }
  let folderPushed = false
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () => fail(422, JSON.stringify(problem)),
    pushFolder: async () => {
      folderPushed = true
      return ok(finalized([{ index: 0, uuid: 'F1', changed: true, version: 'FV1' }]))
    }
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: {
      ...siteOnlyPkg({ siteContentUuid: 'S1', hashes: { '@uniweb/site-content site': 'h1', '@uniweb/folder f': 'h2' } }),
      siteContent: { ...siteOnlyPkg().siteContent, buffer: uwxOf(sent) },
      records: { buffer: Buffer.from('c'), entityCount: 1, models: ['@uniweb/folder'], index: [{ kind: 'folder' }] }
    }
  })
  assert.equal(res.exitCode, 1, 'what the author asked for was not done, so a publish stops here')
  assert.equal(res.complete, true, 'every lane landed')
  assert.ok(folderPushed, 'the records lane went on')
  // The write is banked as a 200's is: its version, for the next push's base, and the commit as
  // this copy's sync point.
  assert.equal(readBaseVersions(dir, ORIGIN).S1, 'V1')
  assert.equal(readSyncPoint(dir, ORIGIN), head)
  // …but not the site-content's hash, so the next push sends `template: true` again, and the
  // backend checks it again.
  assert.deepEqual(readSyncCache(dir, ORIGIN), { '@uniweb/folder f': 'h2' })
  const said = [...calls.error, ...calls.note].join('\n')
  assert.match(said, /content was written, but the backend did not make the site a template/)
  assert.match(said, /personal-book — `personal-book` belongs to another workspace/)
  assert.match(said, /The next push asks again/)
  assert.doesNotMatch(said, /Nothing was written|push rejected/)
  rmSync(dir, { recursive: true, force: true })
})

test("⭐ a 403 naming the operation is said in the backend's words, not as the credentials — an editor's push changing `template`", async () => {
  // As backend declared it (2026-12-08): refused before anything is written.
  // ⛔ Until then the CLI read every 403 with no `reason` as the credentials.
  const refusal = {
    title: 'Forbidden',
    detail:
      '`template` in `site.yml` changes whether this site is offered as a template, which takes an administrator of the site: ask one to push it, or push it without `template`',
    op: 'admin',
    target: 'entity 01a0e8f4'
  }
  const { report, calls } = makeReport()
  const dir = tmpSite()
  const res = await pushSyncPackages({
    client: { origin: ORIGIN, updateSiteContent: async () => fail(403, JSON.stringify(refusal)) },
    siteDir: dir,
    report,
    pkg: siteOnlyPkg({ siteContentUuid: 'S1' })
  })
  assert.equal(res.exitCode, 1)
  const said = calls.note.join('\n')
  assert.match(said, /takes an administrator of the site: ask one to push it, or push it without `template`/)
  assert.doesNotMatch(said, /Credentials weren't accepted/)
  rmSync(dir, { recursive: true, force: true })
})

test('an identity_required 400 is explained, not surfaced as a raw error', async () => {
  const dir = tmpSite()
  const problem = {
    status: 400,
    title: 'Identity Required',
    reason: 'identity_required',
    detail: 'identity required: entity 77, section 18: …',
    entity_id: 77,
    section_id: 18,
    records_without_uuid: 2,
    stored_items: 2
  }
  const client = {
    origin: 'http://x',
    updateSiteContent: async () => ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () => JSON.stringify(problem),
      json: async () => problem
    }),
    pullSiteContent: async () => ({ ok: false, status: 500 })
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} }),
    report
  })
  assert.equal(res.exitCode, 1)
  const out = [...calls.error, ...calls.note].join('\n')

  // ⭐ THE BACKEND SENDS WHAT LOCATES THE PROBLEM, AND WE USED TO DISCARD IT.
  // Note this fixture already carried `section_id` / `records_without_uuid` /
  // `stored_items` before 2026-08-28 — the fields were always in the response; the
  // handler rendered them as one sentence that named none of them, so every refusal
  // anyone collected in the field was missing the only detail that says WHERE.
  assert.match(out, /section 18/, 'must name the offending section')
  assert.match(out, /2 record\(s\), none carrying a `\$uuid`/, 'must give the count that was blank')
  assert.match(out, /2 item\(s\) are already stored/, 'must give what would have been replaced')
  assert.match(out, /Nothing was written/)
  // The site-content lane's sections are not the folder: no folder route for them.
  assert.doesNotMatch(out, /site's folder/)

  // ⛔ The refusal is PER-SECTION, so the old wording was wrong three ways in the
  // ordinary case: the copy does have identity, no recovery was attempted, and a
  // pull re-fetches a map that is already intact. Suggesting one sends the user to
  // fix something that is not broken.
  assert.ok(!/no record of the site's item identity/.test(out), 'must not claim the copy has no identity')
  assert.ok(!/uniweb pull/.test(out), 'must not prescribe a pull for a cache that is intact')

  // Must not be mistaken for the staleness refusal — different cause, different fix.
  assert.ok(!/newer content than your last pull/.test(out))
})

test('headProvenance reports the commit and whether the tree was clean', async () => {
  // A version number cannot answer "what is actually live" — two publishes of the
  // same version are not the same content. `dirty` carries as much weight as the
  // sha: it says the deploy matched no commit, so the sha alone would mislead.
  const { execFileSync } = await import('node:child_process')
  const { headProvenance } = await import('../src/utils/git.js')
  const dir = tmpSite()
  assert.equal(headProvenance(dir), null) // not a repo

  const g = (a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' })
  try {
    g(['init', '-q'])
  } catch {
    return
  } // no git available — nothing to assert
  g(['add', '-A'])
  execFileSync(
    'git',
    ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x'],
    { cwd: dir, stdio: 'ignore' }
  )

  const clean = headProvenance(dir)
  assert.match(clean.sha, /^[0-9a-f]{40}$/)
  assert.equal(clean.dirty, false)

  writeFileSync(join(dir, 'site.yml'), 'name: changed\n')
  assert.equal(headProvenance(dir).dirty, true)
})

test('a 404 on a uuid-bound lane names BOTH causes, recoverable one first', async () => {
  // A bare 404 leaves the user with no idea that the remedy is local. But there are two
  // local causes, and they call for opposite actions:
  //
  //   · the site was deleted there              → forget that backend, push as new
  //   · you are pointed at the wrong backend    → log in elsewhere; NOTHING is lost
  //
  // (The first read "clear `$uuid` from site.yml" until 2026-09-21: a key that left
  // site.yml the day before, so the advice named nothing that existed.)
  //
  // Naming only the first (which this branch did until 2026-08-24) hands destructive
  // advice to anyone hitting the second: the site is fine, and clearing its uuid orphans
  // a live binding. `assertSiteBackendScope` now catches most wrong-backend cases before
  // the request goes out, but not a project that predates `$backend` and records no
  // scope — so ORDER matters here, and the cheap, reversible cause must come first.
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    updateSiteContent: async () => ({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      text: async () => ''
    })
  }
  const { report, calls } = makeReport()
  const pkg = siteOnlyPkg({ siteContentUuid: 'GONE-1' })

  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg,
    report
  })
  assert.equal(res.exitCode, 1)
  const notes = calls.note.join('\n')
  assert.match(notes, /no site with uuid GONE-1/)
  assert.match(notes, /http:\/\/x/) // names WHICH backend answered 404
  assert.match(notes, /wrong backend/)
  assert.match(notes, /deleted there/)
  assert.match(notes, /uniweb forget --server http:\/\/x, then push again/)
  assert.doesNotMatch(notes, /\$uuid/, 'site.yml holds no identity to clear')
  // The ordering is the point, not decoration: the destructive remedy must not be the
  // first thing a reader acts on. Assert it structurally so a later reword cannot
  // silently put them back the other way round.
  assert.ok(
    notes.indexOf('wrong backend') < notes.indexOf('deleted there'),
    `the recoverable cause must be offered first:\n${notes}`
  )
})

test('a 404 on the CREATE lane does NOT claim a site was deleted', async () => {
  // The create carries no uuid, so a 404 there means the route is missing, not that
  // a site is gone — advising the user to forget a site they do not have would be a
  // confident wrong answer.
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    createSiteContent: async () => ({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      text: async () => ''
    })
  }
  const { report, calls } = makeReport()
  const pkg = siteOnlyPkg({ siteContentUuid: undefined })

  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg,
    report
  })
  assert.equal(res.exitCode, 1)
  const notes = calls.note.join('\n')
  // The bound-site remedy, in its current words — a check on the old wording would pass
  // here whatever the branch said, once that wording no longer existed anywhere.
  assert.ok(!/deleted there/.test(notes), notes)
  assert.ok(!/uniweb forget/.test(notes), notes)
})

test('a 413 says how large the push was, on the lane that sent it, and quotes no limit of its own', async () => {
  // The limit is the backend's and counts the request as sent; the one number this side
  // holds is the package's size. A size-less "Payload Too Large" left nothing to act on.
  const dir = tmpSite()
  const tooLarge = (status) => ({
    ok: false,
    status,
    statusText: 'Payload Too Large',
    text: async () => JSON.stringify({ status, title: 'Payload Too Large' })
  })
  const big = Buffer.alloc(3 * 1024 * 1024)
  const lanes = {
    update: [{ updateSiteContent: async () => tooLarge(413) }, { siteContentUuid: 'S1' }],
    create: [{ createSiteContent: async () => tooLarge(413) }, { siteContentUuid: undefined }]
  }
  for (const [lane, [methods, extra]] of Object.entries(lanes)) {
    const { report, calls } = makeReport()
    const pkg = siteOnlyPkg(extra)
    pkg.siteContent = { ...pkg.siteContent, buffer: big }
    const res = await pushSyncPackages({ client: { origin: 'http://x', ...methods }, siteDir: dir, pkg, report })
    assert.equal(res.exitCode, 1, lane)
    assert.match(calls.error.join('\n'), /site-content push rejected: HTTP 413/, lane)
    const notes = calls.note.join('\n')
    assert.match(notes, /This push sent 3 MiB — more than the backend at http:\/\/x accepts in one request\./, lane)
    assert.match(notes, /Payload Too Large/, `${lane}: the backend's own answer is still shown`)
  }

  // CONTROL — another refusal says nothing about size.
  const { report, calls } = makeReport()
  const pkg = siteOnlyPkg({ siteContentUuid: 'S1' })
  await pushSyncPackages({ client: { origin: 'http://x', updateSiteContent: async () => fail(500) }, siteDir: dir, pkg, report })
  assert.doesNotMatch(calls.note.join('\n'), /This push sent/)
})

test("a package refused for what it inflates to says its uncompressed size, beside the limit the backend's refusal names", async () => {
  // The backend's package limit counts every entry inflated, summed, and its refusal carries
  // `reason: package_too_large` with `limit` in bytes (backend, 2026-10-23). The size sent is
  // the wrong number here: this package Deflates 3 MiB of zeros to a few KiB.
  const dir = tmpSite()
  const sent = createZip([
    { name: 'manifest.json', data: Buffer.from('{"uwx":1}') },
    { name: 'entities/site.json', data: Buffer.alloc(3 * 1024 * 1024) }
  ])
  const refused = {
    ok: false,
    status: 413,
    statusText: 'Payload Too Large',
    text: async () =>
      JSON.stringify({ status: 413, title: 'Payload Too Large', detail: 'over the package limit', reason: 'package_too_large', limit: 2 * 1024 * 1024 })
  }
  const { report, calls } = makeReport()
  const pkg = siteOnlyPkg({ siteContentUuid: 'S1' })
  pkg.siteContent = { ...pkg.siteContent, buffer: sent }
  const res = await pushSyncPackages({ client: { origin: 'http://x', updateSiteContent: async () => refused }, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 1)
  const notes = calls.note.join('\n')
  // 3 MiB and the manifest's 9 bytes, every entry counted.
  assert.match(notes, /This push's content is 3\.0 MiB uncompressed — more than the 2 MiB the backend at http:\/\/x takes in one push\./)
  assert.doesNotMatch(notes, /This push sent/, 'the size on the wire is not what this limit counts')
})

// ─── createSiteFromItsContent ─────────────────────────────────────────────────
// A site's first push creates it from its content, before any byte is uploaded: the backend
// takes the content or creates nothing (measured 2026-11-09), so a push it refuses leaves no
// site and no bytes, and the next push is a first push again. These pin what the push and
// publish rely on.

const okJson = (body) => ({ ok: true, status: 200, statusText: 'OK', json: async () => body, text: async () => JSON.stringify(body) })
const minted = (uuid, extra = {}) => okJson({ site_content_uuid: uuid, report: { finalized: [{ index: 0, uuid, changed: true, version: 'V1' }] }, ...extra })
const createPkg = () => ({
  siteContent: { buffer: Buffer.from('site'), entityCount: 1, models: ['@uniweb/site-content'], index: [{ kind: 'site' }] },
  records: { buffer: Buffer.from('records'), entityCount: 1, models: ['@uniweb/folder'], index: [] },
  hashes: { '@uniweb/site-content site': 'h-site', '@uniweb/folder folder': 'h-folder' },
  siteContentUuid: undefined
})
const said = () => {
  const lines = []
  return { lines, report: { info: (m) => lines.push(m), note: (m) => lines.push(m), error: (m) => lines.push(m), dim: (s) => s } }
}
const createIn = (dir, client, emit = async () => createPkg()) => {
  const { lines, report } = said()
  return createSiteFromItsContent({ client: { origin: ORIGIN, ...client }, siteDir: dir, emit, report }).then((res) => ({ res, out: lines.join('\n') }))
}

test('createSiteFromItsContent is a no-op when the site is already bound', async () => {
  const dir = tmpSite()
  bind(dir, 'EXISTING-1')
  let emitted = false
  let called = false
  const { res } = await createIn(
    dir,
    { createSiteContent: async () => ((called = true), minted('NEW')) },
    async () => ((emitted = true), createPkg())
  )
  assert.equal(res.uuid, 'EXISTING-1')
  assert.equal(res.created, false)
  assert.equal(emitted, false, 'a bound site builds nothing to create')
  assert.equal(called, false, 'must not mint a second site for a bound clone')
})

test('createSiteFromItsContent creates the site from its content alone, records it at once, and banks no hash', async () => {
  const dir = tmpSite()
  const sent = []
  const { res, out } = await createIn(dir, {
    workspace: '@acme',
    createSiteContent: async (buffer) => (sent.push(buffer.toString()), minted('MINTED-9')),
    pushFolder: async () => {
      throw new Error('the records wait until the media went up')
    }
  })
  assert.equal(res.uuid, 'MINTED-9')
  assert.equal(res.created, true)
  assert.deepEqual(sent, ['site'], 'the content lane alone')
  // Written back at once — the window where a crash strands a site is one write.
  assert.equal(readSiteIdentity(dir, ORIGIN).uuid, 'MINTED-9')
  // ⛔ No hash banked: banking the records' would read them as sent, and the push after the
  // media would skip them.
  assert.deepEqual(readSyncCache(dir, ORIGIN), {})
  assert.match(out, /created from its content first/)
  // …and the push after it holds a base, so it goes without --force.
  assert.equal(untakenBase(dir, ORIGIN), null)
})

test('a create the backend refuses creates nothing here, and the next push is a first push again', async () => {
  const dir = tmpSite()
  const { res, out } = await createIn(dir, {
    createSiteContent: async () => ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      text: async () => JSON.stringify({ status: 400, title: 'Validation', detail: 'a query of a type no foundation declares', reason: 'invalid_field', rule: 'undeclared_type' })
    })
  })
  assert.equal(res.uuid, null)
  assert.equal(res.refused, true)
  assert.match(out, /no site was created/)
  assert.equal(readSiteIdentity(dir, ORIGIN).uuid, null)
  // Nothing recorded, so nothing stops the retry (`untakenBase` gates only a recorded site).
  assert.equal(untakenBase(dir, ORIGIN), null)
})

test('a create that fails on the way is not said to have created nothing', async () => {
  const dir = tmpSite()
  const { res, out } = await createIn(dir, {
    createSiteContent: async () => {
      throw new Error('ECONNRESET')
    }
  })
  assert.equal(res.uuid, null)
  assert.equal(res.refused, false)
  assert.doesNotMatch(out, /no site was created/, 'a request that never answered proves nothing about the backend')
})

test('a create that returns no uuid is said, and binds nothing', async () => {
  const dir = tmpSite()
  const { res, out } = await createIn(dir, { createSiteContent: async () => okJson({ ok: true }) })
  assert.equal(res.uuid, null)
  assert.match(out, /no minted site-content uuid/)
  assert.equal(readSiteIdentity(dir, ORIGIN).uuid, null)
})

test('a site.yml with no name is said as the line to fix, before any create', async () => {
  // `info.name` is required to create a site. Catching it here is the difference between
  // "fix this line of site.yml" and a refusal.
  const dir = mkdtempSync(join(tmpdir(), 'site-sync-bare-'))
  writeFileSync(join(dir, 'site.yml'), 'foundation: "@a/base@1.0.0"\n')
  let called = false
  const { res, out } = await createIn(dir, { createSiteContent: async () => ((called = true), minted('X')) })
  assert.equal(res.uuid, null)
  assert.match(out, /site\.yml has no `name:`/)
  assert.equal(called, false, 'must not make a call it knows will be refused')
})

// ─── the site's org record (sync.json → backends.<origin>.site.org) ──────────
// Ownership is decided by the workspace the create that mints the uuid names, and by
// nothing afterwards. The record makes that decision readable from the repo, and it
// is the workspace every later request from the project names.

test('the created site records its org BARE, and reads back with the @', async () => {
  const dir = tmpSite()
  const { out } = await createIn(dir, { workspace: '@acme', createSiteContent: async () => minted('MINTED-ORG') })
  // BARE at rest, re-dressed with the `@` on the way out. The old reason was YAML —
  // `@` is a reserved indicator, so `$org: @acme` would not parse — and that hazard
  // is gone with JSON. The convention stays because the WIRE and the CLI both use
  // the bare handle, and one representation at rest beats two.
  const stored = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8'))
  assert.equal(stored.backends[ORIGIN].site.org, 'acme')
  assert.equal(readSiteWorkspace(dir, ORIGIN), '@acme')
  // "Show what was resolved" — the org is named, not silently recorded.
  assert.ok(out.includes('@acme'), out)
})

test('a bare workspace value is accepted and normalized on the way in', async () => {
  const dir = tmpSite()
  await createIn(dir, { workspace: 'acme', createSiteContent: async () => minted('M') }) // no leading @
  assert.equal(readSiteIdentity(dir, ORIGIN).org, 'acme')
  assert.equal(readSiteWorkspace(dir, ORIGIN), '@acme')
})

test('a create naming no workspace records NO org when the echo carries none', async () => {
  const dir = tmpSite()
  await createIn(dir, { createSiteContent: async () => minted('M2') })
  // The create response carries no org, so there is nothing true to record.
  // Inventing one would be worse than the gap it fills.
  assert.equal(readSiteIdentity(dir, ORIGIN).org, null)
  assert.equal(readSiteWorkspace(dir), null)
})

// ─── the create echo — recording what the site IS, not what we asked for ──────

test('the backend echo wins over what we asked for, and null means personal', async () => {
  const dir = tmpSite()
  // We asked for an org…
  await createIn(dir, { workspace: '@acme', createSiteContent: async () => minted('M', { org: null }), discover: async () => ({}) })
  // …the backend says the site is personal. `org: null` is an ANSWER, not an
  // absent key, so it must not fall back to the request.
  assert.equal(readSiteIdentity(dir, ORIGIN).org, null)
  assert.equal(readSiteWorkspace(dir), null)
})

test('an older backend omitting `org` falls back to what we asked for', async () => {
  const dir = tmpSite()
  await createIn(dir, { workspace: '@acme', createSiteContent: async () => minted('M'), discover: async () => ({}) }) // no `org` key
  assert.equal(readSiteWorkspace(dir, ORIGIN), '@acme')
})

test('the billing line speaks ONLY the reassuring fact, and never predicts a charge', async () => {
  // SUPERSEDES 'the billing line needs BOTH facts'. That test pinned a JOIN of
  // `hosts_free` (scope) with `siteSubscriptionRequired` (deployment). The second fact
  // has left the wire: every deployment charges, so it read true everywhere and the join
  // was testing a constant.
  //
  // ⛔ The response was NOT to fall back to the scope alone — that is precisely what the
  // join existed to prevent, and the old test's second case names why: it would fire on
  // every local publish against a box that does not enforce. Whether a publish is charged
  // is derived per-site at publish time on a side the CLI cannot see, so the prediction
  // was dropped entirely. The backend's typed 402 is the exact, per-site, timely answer.
  const run = async (org, hostsFree) => {
    const dir = tmpSite()
    let discovered = false
    const { out } = await createIn(dir, {
      createSiteContent: async () => minted('M', { org, hosts_free: hostsFree }),
      discover: async () => ((discovered = true), {})
    })
    return { out, discovered }
  }

  // Exempt owner: the one thing the create actually told us, said plainly.
  const exempt = await run('proximify', true)
  assert.match(exempt.out, /hosted free/)

  // Not exempt: SILENT. This is the assertion that carries the ruling — the CLI does
  // not tell you a publish will cost money, because it cannot know that it will.
  const paying = await run(null, false)
  assert.doesNotMatch(paying.out, /require a hosting|subscription/)

  // An older backend echoes no scope at all — missing is not an answer.
  const unknown = await run(undefined, undefined)
  assert.doesNotMatch(unknown.out, /subscription|hosted free/)

  // ⭐ And none of it consults discovery. This was the LAST /dev/config reader in the
  // CLI; with it gone the endpoint has no reader at all, which is what let the backend
  // decide whether it belongs on the CLI's route.
  for (const r of [exempt, paying, unknown]) {
    assert.equal(r.discovered, false, 'the billing line must not call discover()')
  }
})

test('readSiteWorkspace returns null for every site that predates the record', () => {
  const dir = tmpSite()
  // No record ⇒ the project names no workspace, and the client adopts the one the
  // backend works on the site from (its `409 wrong_workspace`).
  bind(dir, 'OLD-1')
  assert.equal(readSiteWorkspace(dir), null)

  bind(dir, null, '   ')
  assert.equal(readSiteWorkspace(dir), null, 'a blank handle is not an org')
})

// ─── clearRemoteSyncStateIfUnbound ───────────────────────────────────────────
// `.uniweb/backend-cache.json` keys every map by UNIT PATH (`site.yml`,
// `pages/about/about.md`) — the same string for every site — so it does not
// self-invalidate when the clone stops being bound to the site it describes.
// That is a state we actively tell people to enter: the 404 guidance says to
// clear `$uuid` to re-publish as a new site.

const cachePath = (dir) => join(dir, '.uniweb', 'backend-cache.json')
const writeCache = (dir, obj) => {
  mkdirSync(join(dir, '.uniweb'), { recursive: true })
  // ⭐ The identity maps go to `sync.json`, the rest to the cache — the split under
  // test. `clearRemoteSyncState` must invalidate BOTH, because they describe one
  // dead site between them.
  const { itemUuids, queryUuids, folderItemUuids, ...cache } = obj
  writeFileSync(
    cachePath(dir),
    JSON.stringify({ version: 1, backends: { [ORIGIN]: cache } })
  )
  if (itemUuids || queryUuids || folderItemUuids) {
    // ⛔ MERGE — `bind()` may already have written the `site` section here, and
    // replacing the file would silently unbind the very site under test.
    const file = join(dir, 'sync.json')
    let doc = { version: 1, backends: {} }
    if (existsSync(file)) {
      try { doc = JSON.parse(readFileSync(file, 'utf8')) } catch { /* fresh */ }
    }
    doc.backends[ORIGIN] = {
      ...(doc.backends[ORIGIN] || {}),
      ...(itemUuids ? { items: itemUuids } : {}),
      ...(queryUuids ? { queries: queryUuids } : {}),
      ...(folderItemUuids ? { folders: folderItemUuids } : {})
    }
    writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
  }
}
// ⚠️ The uuid maps are NOT here any more — they are identity and live in
// `sync.json` (items / queries / folders). A test that seeds `itemUuids` into the
// cache is seeding a key nothing reads.
const readCache = (dir) =>
  JSON.parse(readFileSync(cachePath(dir), 'utf8')).backends[ORIGIN]

test('an UNBOUND clone drops every map that describes a backend site', () => {
  const dir = tmpSite() // no $uuid
  writeCache(dir, {
    itemUuids: { 'site.yml': 'OLD-1' },
    hashes: { 'x y': 'h' },
    baseVersions: { OLD: 'v' },
    unitBases: { 'a.md': 'h' },
    applied: {
      assetRewrite: { '/images/a.svg': 'https://cdn.example/OLD/base.svg' }
    }
  })
  const dropped = clearRemoteSyncStateIfUnbound(dir, ORIGIN)
  assert.deepEqual(dropped.sort(), [
    'applied',
    'baseVersions',
    'hashes',
    'itemUuids',
    'unitBases'
  ])
  const c = readCache(dir)
  // applied: it holds the OLD site's asset serve URLs. Surviving the drop, it would
  // rewrite the NEW site's media to bytes owned by the site this folder used to be.
  assert.deepEqual(c.applied, {})
  // itemUuids: the backend refuses outright — "item uuid … is already stored on
  // entity N; cross-entity move is not supported". It lives in `sync.json` now and
  // is cleared by the same call, which is the point.
  assert.deepEqual(readItemUuids(dir, ORIGIN), {})
  // hashes is the SILENT one: send-only-changed would skip every entity that had
  // not changed since the old site's last push, so the new site would come up
  // missing exactly the content that did not change — and publish successfully.
  assert.deepEqual(c.hashes, {})
  assert.deepEqual(c.baseVersions, {})
  assert.deepEqual(c.unitBases, {})
})

test('a clone bound to the SAME site keeps its cache and gets stamped', () => {
  const dir = tmpSite()
  bind(dir, 'SITE-A')
  writeCache(dir, { siteUuid: 'SITE-A', itemUuids: { 'site.yml': 'I1' } })
  assert.deepEqual(clearRemoteSyncStateIfUnbound(dir, ORIGIN), [])
  assert.deepEqual(readItemUuids(dir, ORIGIN), { 'site.yml': 'I1' })
})

test('a clone bound to a DIFFERENT site than the cache describes is cleared', () => {
  // Reachable in one step before the stamp existed: the create mints a uuid and
  // writes it BEFORE the push, so a push that then fails leaves exactly this.
  const dir = tmpSite()
  bind(dir, 'SITE-NEW')
  writeCache(dir, { siteUuid: 'SITE-OLD', itemUuids: { 'site.yml': 'I1' } })
  assert.deepEqual(clearRemoteSyncStateIfUnbound(dir, ORIGIN), ['itemUuids'])
  const c = readCache(dir)
  assert.deepEqual(readItemUuids(dir, ORIGIN), {})
  assert.equal(c.siteUuid, 'SITE-NEW')
})

test('a legacy cache with no siteUuid on a bound clone is LEFT ALONE', () => {
  // Deliberate: that is every pre-existing clone, and assuming it matches is
  // right far more often than wiping it would be. The cost is that a clone
  // already broken before the stamp existed stays broken until `.uniweb/` is
  // removed — an accepted trade, recorded so it is not read as an oversight.
  const dir = tmpSite()
  bind(dir, 'SITE-A')
  writeCache(dir, { itemUuids: { 'site.yml': 'I1' } })
  assert.deepEqual(clearRemoteSyncStateIfUnbound(dir, ORIGIN), [])
  assert.deepEqual(readItemUuids(dir, ORIGIN), { 'site.yml': 'I1' })
  // ...but it IS stamped now, so a later divergence becomes detectable.
  assert.equal(readCache(dir).siteUuid, 'SITE-A')
})

test('an empty cache is a no-op, and still records identity', () => {
  const dir = tmpSite()
  bind(dir, 'SITE-A')
  writeCache(dir, {})
  assert.deepEqual(clearRemoteSyncStateIfUnbound(dir, ORIGIN), [])
  assert.equal(readCache(dir).siteUuid, 'SITE-A')
})

test('an item_uuid_conflict clears the stale cache and says re-run', async () => {
  // The exit for a clone broken BEFORE the pre-flight guard existed: an unstamped
  // legacy cache on a bound site, which the guard deliberately leaves alone rather
  // than wiping every existing clone. Branches on `reason` — the backend types this
  // as 409 alongside `stale_base`; `detail` is prose and must not be matched.
  const dir = tmpSite()
  bind(dir, 'SITE-NEW')
  writeCache(dir, { itemUuids: { 'site.yml': 'OLD-ITEM' }, hashes: { a: 'h' } })

  const client = {
    origin: 'http://x',
    updateSiteContent: async () => ({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      text: async () =>
        JSON.stringify({
          title: 'Item UUID Conflict',
          reason: 'item_uuid_conflict',
          item_uuid: 'OLD-ITEM',
          document_entity_id: 161,
          stored_entity_id: 156,
          detail: 'prose that may be reworded at any time'
        })
    })
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: 'SITE-NEW' }),
    report
  })

  assert.equal(res.exitCode, 1)
  const said = [...calls.error, ...calls.note].join('\n')
  assert.match(said, /describing a different site/)
  assert.match(said, /entity 156/) // the entity that actually holds it
  assert.match(said, /entity 161/) // the one being pushed to
  assert.match(said, /re-run the same command/)
  // The prose must not be echoed as if it were the contract.
  assert.ok(!/may be reworded/.test(said))

  // And the recovery actually happened, so the re-run it promises will work.
  const c = readCache(dir)
  assert.deepEqual(readItemUuids(dir, ORIGIN), {})
  assert.deepEqual(c.hashes, {})
  assert.equal(c.siteUuid, 'SITE-NEW')
})

// ─── identity banking, and the silence that used to follow its failure ───────
//
// A push banks per-item `$uuid` from `finalized[0].document`, so the NEXT push or
// publish can address stored rows instead of re-minting them. That step is
// best-effort — the document may not be there — and its failure was SILENT.
//
// ⛔ The cost lands two commands away and names something else: the next publish
// emits with no per-item `$uuid`, the backend refuses (correctly — silently
// re-identifying every stored row is far worse), and the refusal reads as a stale
// token or a producer bug, with nothing pointing back at the push that did not bank.
//
// Reported by the backend lane, 2026-08-27, channel backend↔framework↔hosting:
// "push stores the items and we hand their $uuids back in finalized; publish
// re-pushes the same package still without them, and the guard refuses."

test('a push that banks identity leaves it readable for the next one', async () => {
  const dir = tmpSite()
  // The backend's post-write document: `$uuid` filled in at every nesting level.
  // The real shape `collectUnitUuids` walks: pages keyed by `slug`, their sections
  // at `page_sections`. Getting this wrong is how the first version of this test
  // failed — which is the test doing its job.
  const document = {
    $uuid: 'S1',
    pages: [
      {
        $uuid: 'P1',
        slug: 'home',
        page_sections: [{ $uuid: 'X1', $id: 'hero' }]
      }
    ]
  }
  const client = {
    origin: 'http://x',
    createSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'S1', changed: true, document }]))
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: siteOnlyPkg({ hashes: { '@uniweb/site-content site': 'h1' } })
  })
  assert.equal(res.exitCode, 0)
  // Identity is banked, so the next emit can address rows rather than re-mint them.
  assert.ok(Object.keys(readItemUuids(dir, ORIGIN)).length > 0, 'no per-item identity banked')
  // ...and nothing is reported, because nothing went wrong.
  assert.ok(
    !calls.note.join('\n').includes('identity not banked'),
    'warned about banking on a push that banked'
  )
})

test('⛔ a push that banks NO identity SAYS SO — it used to be silent', async () => {
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    // No `document` — the shape the banking step needs is simply absent.
    createSiteContent: async () => ok(finalized([{ index: 0, uuid: 'S1', changed: true }]))
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: siteOnlyPkg({ hashes: { '@uniweb/site-content site': 'h1' } })
  })
  // ⭐ The push still SUCCEEDS — the content landed. That is exactly why the
  // silence was expensive: nothing here is an error, and the next command pays.
  assert.equal(res.exitCode, 0)
  assert.deepEqual(readItemUuids(dir, ORIGIN), {}, 'banked identity from a document-less response')
  assert.ok(
    calls.note.join('\n').includes('identity not banked'),
    'a push that banked no identity said nothing about it'
  )
})

/**
 * ⛔ probeUnpushed must resolve `@/x` the way the push did — into the FOUNDATION's scope.
 *
 * The scope is what resolves a foundation-relative `@/member` into the `@acme/member`
 * a push shipped and keyed its hashes by. Missing it does not fail: the emit WARNS
 * and ships the model unresolved (deliberate — an unscoped export still works), so
 * every record of a `@/`-scoped collection is emitted under a key that can never
 * match its banked one, and `uniweb status` reports it changed forever.
 *
 * ⭐ Since 2026-09-22 the scope is the one in the foundation's NAME (`@acme/base` in its
 * main.js) — the scope `register` stored its Models under — and never the org that owns
 * the SITE, which this read from sync.json until then. The emit reads it itself, the
 * same read a push makes, so the two agree by construction.
 *
 * ⚠️ It hid because `@std/…` collections are unaffected — their scope is already
 * absolute. A site mixing both shows some records settling and others never
 * settling, which reads like a content problem rather than a resolution one.
 *
 * Measured on the `matinee` manor, 2026-08-29: immediately after a successful push,
 * `status` reported 4 changed entities of 8. Passing the org took it to 1 (the
 * remaining one is the folder — a separate defect: its hash is banked before the
 * push's uuid back-fill and is unreproducible afterwards).
 *
 * The assertion is the WARNING rather than a hash, because a hash test needs a real
 * banked cache from a real round trip. The warning is emitted on exactly the path
 * the defect travels, and the control below is what makes its absence mean something.
 */
test('probeUnpushed resolves a foundation-relative schema into the foundation’s scope', async () => {
  // A site beside its foundation `base`, whose main.js names it `foundationName`. The
  // site is owned by ANOTHER org — `client` — which must not be the scope. The
  // foundation declares no `member`, so the emit's lookup fails and its error names the
  // qualified model it asked for.
  const make = (foundationName) => {
    const dir = mkdtempSync(join(tmpdir(), 'probe-scope-'))
    const site = join(dir, 'site')
    const fnd = join(dir, 'base')
    mkdirSync(join(fnd, 'dist', 'meta'), { recursive: true })
    writeFileSync(join(fnd, 'package.json'), JSON.stringify({ name: 'base', main: './_entry.generated.js' }))
    writeFileSync(join(fnd, 'main.js'), `export default { name: '${foundationName}' }\n`)
    writeFileSync(join(fnd, 'dist', 'meta', 'schema.json'), JSON.stringify({ dataSchemas: {} }))
    mkdirSync(site)
    writeFileSync(join(site, 'site.yml'), 'name: Acme\nfoundation: base\n')
    writeFileSync(
      join(site, 'sync.json'),
      JSON.stringify({ version: 1, backends: { [ORIGIN]: { site: { org: 'client' } } } })
    )
    writeFileSync(join(site, 'queries.yml'), 'members:\n  schema: "@/member"\n')
    return { dir, site }
  }

  // The model name the emit ends up asking for is the observable: it is exactly what
  // keys the banked hashes, so it is the thing the defect got wrong.
  const askedFor = async (dir) => {
    try {
      await probeUnpushed(dir, { backend: ORIGIN })
      return null // resolved outright — no name to read
    } catch (err) {
      return /Model "([^"]+)"/.exec(err.message)?.[1] ?? null
    }
  }

  const scoped = make('@acme/base')
  const bare = make('base')
  try {
    // CONTROL. A foundation whose name carries no scope yet has nothing to resolve
    // WITH, so the emit must still ask for the bare `@/member` — whoever owns the site.
    // Without this the assertion below would pass just as well if the message shape
    // changed or the query stopped being read.
    assert.equal(
      await askedFor(bare.site),
      '@/member',
      'control: a foundation with no scope in its name leaves `@/member` unresolved'
    )

    assert.equal(
      await askedFor(scoped.site),
      '@acme/member',
      'the foundation’s scope must be applied offline, so `status` asks for the same ' +
        'qualified model the push banked its hashes under — not the site owner’s `@client/member`'
    )
  } finally {
    rmSync(scoped.dir, { recursive: true, force: true })
    rmSync(bare.dir, { recursive: true, force: true })
  }
})

/**
 * ⛔ A WRITER THAT REWRITES THE WORKING TREE MUST RE-BANK THE HASHES.
 *
 * `uniweb pull` projects the backend's document into source files, and that
 * projection is CANONICAL rather than byte-identical to what was there: section
 * ordering moves out of filename prefixes (`1-hero.md` → `hero.md` plus an explicit
 * `sections:` list) and each section gains an `id`. Lossless, and a different
 * document.
 *
 * ⚠️ The pull already knew this for the OTHER map — it clears the `local` unit base
 * because "what we would emit from them is not byte-identical to it". That reasoning
 * was never carried to the send-only-changed hashes, which were left STALE rather
 * than unknown: `uniweb status` reported unpushed content immediately after a pull,
 * permanently. Measured on matinee 2026-08-29 — push → pull reported 1 changed of 8
 * with nothing edited in between, and re-banking took it to 0.
 *
 * ⭐ The property under test is a FIXED POINT: bank over the current tree, and a
 * probe of that same tree must report nothing to send. It is the same invariant the
 * whole sync cache rests on — a hash banked by the writer must be recomputable by
 * the reader — stated once, offline, with no backend.
 */
test('rebankSyncHashes makes the tree a fixed point for probeUnpushed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rebank-'))
  try {
    writeFileSync(join(dir, 'site.yml'), 'name: Acme\nfoundation: base\n')
    mkdirSync(join(dir, 'pages', 'home'), { recursive: true })
    writeFileSync(join(dir, 'pages', 'home', 'page.yml'), 'title: Home\n')
    writeFileSync(join(dir, 'pages', 'home', 'hero.md'), '---\ntype: Hero\n---\n\n# Hi\n')

    // CONTROL. With nothing banked, the probe must report something to send —
    // otherwise the assertion below passes on a site that emits nothing at all,
    // and would keep passing if the emit silently stopped working.
    const cold = await probeUnpushed(dir, { backend: ORIGIN })
    assert.ok(
      cold.changed > 0,
      `control: an unbanked site must have something to send — got ${JSON.stringify(cold)}`
    )

    const { siteProjectToDocument } = await import('@uniweb/build/uwx')
    const banked = await rebankSyncHashes(dir, ORIGIN, { siteDoc: await siteProjectToDocument(dir) })
    assert.ok(banked > 0, `re-bank wrote no hashes (${banked})`)

    const warm = await probeUnpushed(dir, { backend: ORIGIN })
    assert.equal(
      warm.changed,
      0,
      'after re-banking over the current tree, a probe of that same tree must report ' +
        `nothing to send — got ${JSON.stringify(warm)}`
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * ⛔ A PULL BANKS ONLY WHAT IT TOOK. A record written since the last push is not on the
 * backend, so not among the documents a pull takes, and it stays to send — with the folder
 * that places it. Until 2026-09-26 the re-bank banked the whole tree, so the next push
 * skipped such a record for good and `status` said "in sync".
 */
test('rebankSyncHashes: a record the pull did not take stays to send, and the folder with it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rebank-local-'))
  const A = '01a0d4fb-0000-7000-8000-00000000000a'
  const B = '01a0d4fb-0000-7000-8000-00000000000b'
  try {
    const site = join(root, 'site')
    const fnd = join(root, 'foundation')
    mkdirSync(join(fnd, 'dist', 'meta'), { recursive: true })
    writeFileSync(join(fnd, 'package.json'), JSON.stringify({ name: '@acme/marketing', version: '1.0.0' }))
    writeFileSync(
      join(fnd, 'dist', 'meta', 'schema.json'),
      JSON.stringify({
        _self: { name: '@acme/marketing', version: '1', role: 'foundation' },
        dataSchemas: { '@/note': { name: 'note', sections: { brief: { kind: 'single', brief: true, fields: { title: { type: 'string' } } } } } }
      })
    )
    mkdirSync(join(site, 'pages', 'home'), { recursive: true })
    mkdirSync(join(site, 'records', 'note'), { recursive: true })
    writeFileSync(join(site, 'site.yml'), 'name: Acme\nfoundation: "@acme/marketing"\n')
    writeFileSync(join(site, 'package.json'), JSON.stringify({ name: 's', dependencies: { '@acme/marketing': 'file:../foundation' } }))
    writeFileSync(join(site, 'pages', 'home', 'page.yml'), 'title: Home\n')
    writeFileSync(join(site, 'records', 'note', 'a.yml'), `$uuid: ${A}\ntitle: Pulled\n`)
    writeFileSync(join(site, 'records', 'note', 'b.yml'), 'title: Written since\n')
    bind(site, 'SITE')
    const mapRecords = (map) => {
      const file = join(site, 'sync.json')
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      doc.backends[ORIGIN].records = map
      writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
    }
    mapRecords({ [A]: A })

    // The site's content as the pull took it: what the files say.
    const { emitSyncPackages, siteProjectToDocument } = await import('@uniweb/build/uwx')
    const siteDoc = await siteProjectToDocument(site)
    await rebankSyncHashes(site, ORIGIN, { siteDoc, recordDocs: [{ $uuid: A, $schema: '@acme/note' }] })
    const after = await probeUnpushed(site, { backend: ORIGIN })
    assert.equal(after.changed, 2, `the new record and the folder that places it — got ${JSON.stringify(after)}`)

    // …and a cache the old re-bank poisoned heals — the whole tree banked, as it did: a hash for a
    // record this backend never accepted is dropped, not kept.
    const tree = await emitSyncPackages(site, { backend: ORIGIN, sendAll: true })
    writeSyncCache(site, ORIGIN, tree.hashes, {})
    assert.equal((await probeUnpushed(site, { backend: ORIGIN })).changed, 0, 'control: the poisoned cache hides it')
    await rebankSyncHashes(site, ORIGIN, { siteDoc, recordDocs: [{ $uuid: A, $schema: '@acme/note' }] })
    const healed = await probeUnpushed(site, { backend: ORIGIN })
    assert.ok(healed.changed >= 1, `a record the backend never accepted is sent — got ${JSON.stringify(healed)}`)

    // CONTROL — once the backend holds it too, a pull that takes both leaves nothing to send.
    writeFileSync(join(site, 'records', 'note', 'b.yml'), `$uuid: ${B}\ntitle: Written since\n`)
    mapRecords({ [A]: A, [B]: B })
    await rebankSyncHashes(site, ORIGIN, { siteDoc, recordDocs: [{ $uuid: A, $schema: '@acme/note' }, { $uuid: B, $schema: '@acme/note' }] })
    const settled = await probeUnpushed(site, { backend: ORIGIN })
    assert.equal(settled.changed, 0, `control: nothing to send — got ${JSON.stringify(settled)}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * ⭐ A PUSH THAT NAMES A NEW RECORD BY `$ref` BANKS WHAT THE NEXT PUSH WILL SEND.
 *
 * A talk naming a speaker the same push creates sends `speaker: { $ref: "speaker/ada" }`,
 * and the backend stores the uuid it mints. The next push names the speaker by that
 * uuid — the same reference, another hash — so a talk banked as it was sent reads as
 * changed after every push, and is sent again. That is not harmless: a record's
 * list-section items go without the identity a re-send needs, and the backend refuses
 * it (`identity_required`).
 *
 * The property is the fixed point of the test above, across a real push: nothing to
 * send once the push has been applied. The CONTROL runs the same push with the
 * re-bank taken out, and must leave the talk to send — which is also what shows the
 * probe emits the records at all.
 */
test('a push that names a new record by $ref leaves nothing to send', async () => {
  const pushOnce = async ({ rebank }) => {
    const root = mkdtempSync(join(tmpdir(), 'ref-rebank-'))
    const site = join(root, 'site')
    const fnd = join(root, 'foundation')
    mkdirSync(join(fnd, 'dist', 'meta'), { recursive: true })
    writeFileSync(join(fnd, 'package.json'), JSON.stringify({ name: '@acme/marketing', version: '1.0.0' }))
    writeFileSync(
      join(fnd, 'dist', 'meta', 'schema.json'),
      JSON.stringify({
        _self: { name: '@acme/marketing', version: '1', role: 'foundation' },
        dataSchemas: {
          '@/speaker': { name: 'speaker', fields: { name: { type: 'string' } } },
          '@/talk': {
            name: 'talk',
            fields: { title: { type: 'string' }, speaker: { type: 'ref', ref: '@/speaker', required: true } }
          }
        }
      })
    )
    mkdirSync(join(site, 'pages', 'home'), { recursive: true })
    mkdirSync(join(site, 'records', 'speaker'), { recursive: true })
    mkdirSync(join(site, 'records', 'talk'), { recursive: true })
    writeFileSync(join(site, 'site.yml'), 'name: Acme\nfoundation: "@acme/marketing"\n')
    writeFileSync(join(site, 'package.json'), JSON.stringify({ name: 's', dependencies: { '@acme/marketing': 'file:../foundation' } }))
    writeFileSync(join(site, 'pages', 'home', 'page.yml'), 'title: Home\n')
    writeFileSync(join(site, 'records', 'speaker', 'ada.yml'), 'name: Ada\n')
    writeFileSync(join(site, 'records', 'talk', 'opening.yml'), 'title: Opening\nspeaker: ada\n')
    bind(site, 'SITE')

    const { emitSyncPackages } = await import('@uniweb/build/uwx')
    const pkg = await emitSyncPackages(site, { backend: ORIGIN })
    assert.deepEqual(pkg.refusals, [])
    assert.deepEqual(pkg.namesNew, ['@acme/talk talk/opening'], 'the talk names the speaker this push creates')
    if (!rebank) pkg.namesNew = []

    const minted = (id) => `01a0d4fb-0000-7000-8000-${Buffer.from(id).toString('hex').slice(0, 12).padEnd(12, '0')}`
    const client = {
      origin: ORIGIN,
      updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
      pushFolder: async () =>
        ok(
          finalized(
            pkg.records.index.map((entry, index) =>
              entry.kind === 'folder'
                ? { index, uuid: 'FOLDER', changed: true }
                : { index, uuid: minted(entry.id), changed: true }
            )
          )
        )
    }
    const { report, calls } = makeReport()
    const res = await pushSyncPackages({ client, siteDir: site, pkg, report })
    assert.equal(res.exitCode, 0, calls.error.join('\n'))
    const after = await probeUnpushed(site, { backend: ORIGIN })
    rmSync(root, { recursive: true, force: true })
    return after
  }

  // CONTROL — banked as sent, the talk is left to send, and the folder rides with it.
  const unbanked = await pushOnce({ rebank: false })
  assert.equal(unbanked.changed, 2, `control: the talk and its folder — got ${JSON.stringify(unbanked)}`)

  const rebanked = await pushOnce({ rebank: true })
  assert.equal(rebanked.changed, 0, `nothing to send after the push — got ${JSON.stringify(rebanked)}`)
})

/**
 * ⭐ A RECORD'S LIST ITEMS KEEP THEIR IDENTITY: banked from a push, from a pull, or recovered.
 *
 * An item of a record's `many` section without a `$uuid` is a new row, so a record re-sent
 * with its items uuid-less is refused whole (`identity_required`) — measured 2026-09-25 on an
 * edit of a talk's title. Each item's `$uuid` is banked per record in `sync.json`, and the
 * next emit stamps it.
 */
function talkSite() {
  const root = mkdtempSync(join(tmpdir(), 'record-items-'))
  const site = join(root, 'site')
  const fnd = join(root, 'foundation')
  mkdirSync(join(fnd, 'dist', 'meta'), { recursive: true })
  writeFileSync(join(fnd, 'package.json'), JSON.stringify({ name: '@acme/marketing', version: '1.0.0' }))
  writeFileSync(
    join(fnd, 'dist', 'meta', 'schema.json'),
    JSON.stringify({
      _self: { name: '@acme/marketing', version: '1', role: 'foundation' },
      dataSchemas: {
        '@/talk': {
          name: 'talk',
          sections: {
            brief: { kind: 'single', brief: true, fields: { title: { type: 'string' } } },
            sessions: { kind: 'multi', fields: { room: { type: 'string' } } }
          }
        }
      }
    })
  )
  mkdirSync(join(site, 'pages', 'home'), { recursive: true })
  mkdirSync(join(site, 'records', 'talk'), { recursive: true })
  writeFileSync(join(site, 'site.yml'), 'name: Acme\nfoundation: "@acme/marketing"\n')
  writeFileSync(join(site, 'package.json'), JSON.stringify({ name: 's', dependencies: { '@acme/marketing': 'file:../foundation' } }))
  writeFileSync(join(site, 'pages', 'home', 'page.yml'), 'title: Home\n')
  const talk = join(site, 'records', 'talk', 'opening.yml')
  writeFileSync(talk, 'brief:\n  title: Opening\nsessions:\n  - room: Hall A\n  - room: Hall B\n')
  bind(site, 'SITE')
  return { root, site, talk }
}
const talkOf = (pkg) => {
  for (const [name, buf] of readZip(pkg.records.buffer)) {
    if (!name.startsWith('entities/')) continue
    const doc = JSON.parse(buf.toString('utf8'))
    if (doc.$id === 'talk/opening') return doc
  }
  return null
}
// The backend's copy of a document it stored: its uuid, and one for every item of a list.
const storedAs = (doc, uuid) => ({
  ...doc,
  $uuid: uuid,
  sessions: doc.sessions.map((s, i) => ({ ...s, $uuid: `ITEM-${i}` }))
})

test('a push banks each record’s list items, and the next send carries them', async () => {
  const { root, site, talk } = talkSite()
  const { emitSyncPackages } = await import('@uniweb/build/uwx')
  try {
    const first = await emitSyncPackages(site, { backend: ORIGIN })
    const sent = talkOf(first)
    const client = {
      origin: ORIGIN,
      updateSiteContent: async () => ok(finalized([{ index: 0, uuid: 'SITE', changed: true }])),
      pushFolder: async () =>
        ok(
          finalized(
            first.records.index.map((entry, index) =>
              entry.kind === 'folder'
                ? { index, uuid: 'FOLDER', changed: true }
                : { index, uuid: 'MINT-TALK', changed: true, document: storedAs(sent, 'MINT-TALK') }
            )
          )
        )
    }
    const { report, calls } = makeReport()
    const res = await pushSyncPackages({ client, siteDir: site, pkg: first, report })
    assert.equal(res.exitCode, 0, calls.error.join('\n'))
    const bank = readRecordItemUuids(site, ORIGIN)
    assert.deepEqual(Object.keys(bank), ['MINT-TALK'])
    assert.deepEqual(
      Object.entries(bank['MINT-TALK']).map(([place, v]) => [place, v.split(' ')[0]]),
      [['sessions[0]', 'ITEM-0'], ['sessions[1]', 'ITEM-1']]
    )

    // An edit, then the next send: each item carries its uuid — a room inserted above them
    // goes as new, and the two banked ones are found by what they hold.
    writeFileSync(talk, readFileSync(talk, 'utf8').replace('sessions:\n', 'sessions:\n  - room: Foyer\n'))
    const next = await emitSyncPackages(site, { backend: ORIGIN, recordItemUuids: bank })
    assert.deepEqual(talkOf(next).sessions.map((s) => s.$uuid), [undefined, 'ITEM-0', 'ITEM-1'])
    assert.equal(next.recordItemIdentity.stamped, 2)

    // CONTROL — without the bank the record is named as unbanked, its items uuid-less.
    const blind = await emitSyncPackages(site, { backend: ORIGIN })
    assert.deepEqual(blind.recordItemIdentity.unbanked, ['MINT-TALK'])
    assert.ok(talkOf(blind).sessions.every((s) => !('$uuid' in s)))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a pull banks the list items of the records it took, against the files it wrote', async () => {
  const { root, site, talk } = talkSite()
  const { emitSyncPackages } = await import('@uniweb/build/uwx')
  try {
    // As a pull leaves it: the record's file carries its uuid, which maps to itself here.
    writeFileSync(talk, `$uuid: MINT-TALK\n${readFileSync(talk, 'utf8')}`)
    const doc = JSON.parse(readFileSync(join(site, 'sync.json'), 'utf8'))
    doc.backends[ORIGIN].records = { 'MINT-TALK': 'MINT-TALK' }
    writeFileSync(join(site, 'sync.json'), JSON.stringify(doc))
    const stored = {
      $uuid: 'MINT-TALK',
      $schema: '@acme/talk',
      brief: { title: { en: 'Opening' }, $uuid: 'BRIEF' },
      sessions: [
        { room: { en: 'Hall A' }, $uuid: 'ITEM-0' },
        { room: { en: 'Hall B' }, $uuid: 'ITEM-1' }
      ]
    }
    await rebankSyncHashes(site, ORIGIN, { recordDocs: [stored] })
    const bank = readRecordItemUuids(site, ORIGIN)
    assert.match(bank['MINT-TALK']['sessions[1]'], /^ITEM-1 [0-9a-f]{16}$/)
    // The next send finds each item by what it holds, wherever it moved.
    writeFileSync(talk, readFileSync(talk, 'utf8').replace(/- room: Hall A\n  - room: Hall B/, '- room: Hall B\n  - room: Hall A'))
    const next = await emitSyncPackages(site, { backend: ORIGIN, recordItemUuids: bank })
    assert.deepEqual(talkOf(next).sessions.map((s) => s.$uuid), ['ITEM-1', 'ITEM-0'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a clone re-banks with the Models its pull read — its foundation is not in the project', async () => {
  // Measured 2026-09-25 on every template clone: the pull wrote the files, then its offline
  // re-bank could resolve none of the foundation's Models, so nothing was banked — "could not
  // re-bank the sync cache: Model @std/person could not be resolved".
  const root = mkdtempSync(join(tmpdir(), 'clone-rebank-'))
  const site = join(root, 'site')
  try {
    mkdirSync(join(site, 'pages', 'home'), { recursive: true })
    mkdirSync(join(site, 'records', 'talk'), { recursive: true })
    writeFileSync(join(site, 'site.yml'), 'name: Acme\nfoundation: "@acme/fnd@1.0.0"\n')
    // The query a pull writes back names the schema, as the live clone's `people` did.
    writeFileSync(join(site, 'queries.yml'), 'talks:\n  schema: "@/talk"\n')
    writeFileSync(join(site, 'pages', 'home', 'page.yml'), 'title: Home\n')
    writeFileSync(join(site, 'records', 'talk', 'opening.yml'), '$uuid: MINT-TALK\nbrief:\n  title: Opening\nsessions:\n  - room: Hall A\n')
    bind(site, 'SITE')
    const doc = JSON.parse(readFileSync(join(site, 'sync.json'), 'utf8'))
    doc.backends[ORIGIN].records = { 'MINT-TALK': 'MINT-TALK' }
    writeFileSync(join(site, 'sync.json'), JSON.stringify(doc))
    const declarations = new Map([
      [
        '@acme/talk',
        {
          name: '@acme/talk',
          sections: {
            brief: { brief: true, fields: { title: { type: 'string' } } },
            sessions: { multiple: true, fields: { room: { type: 'string' } } }
          }
        }
      ]
    ])
    const stored = {
      $uuid: 'MINT-TALK',
      $schema: '@acme/talk',
      brief: { title: 'Opening', $uuid: 'BRIEF' },
      sessions: [{ room: 'Hall A', $uuid: 'ITEM-0' }]
    }

    // CONTROL — offline, with nothing to resolve the foundation's Models by.
    await assert.rejects(rebankSyncHashes(site, ORIGIN, { recordDocs: [stored] }), /could not be resolved/)

    const banked = await rebankSyncHashes(site, ORIGIN, { recordDocs: [stored], declarations })
    assert.ok(banked > 0, 'hashes were banked')
    assert.match(readRecordItemUuids(site, ORIGIN)['MINT-TALK']['sessions[0]'], /^ITEM-0 [0-9a-f]{16}$/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a record never banked is recovered from the backend’s own document, by place', async () => {
  const { root, site } = talkSite()
  try {
    const stored = {
      $uuid: 'MINT-TALK',
      $schema: '@acme/talk',
      brief: { title: { en: 'Opening' }, $uuid: 'BRIEF' },
      sessions: [
        { room: { en: 'Hall A' }, $uuid: 'ITEM-0' },
        { room: { en: 'Hall B' }, $uuid: 'ITEM-1' }
      ]
    }
    const zip = createZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'uwx/1', entries: [] })) },
      { name: 'entities/FOLDER.json', data: Buffer.from(JSON.stringify({ $uuid: 'FOLDER', $schema: '@uniweb/folder', contents: [] })) },
      { name: 'entities/MINT-TALK.json', data: Buffer.from(JSON.stringify(stored)) }
    ])
    let asked = null
    const client = {
      origin: ORIGIN,
      pullFolder: async (uuid) => {
        asked = uuid
        return { ok: true, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) }
      }
    }
    const said = []
    const n = await recoverRecordItemUuids({ client, siteDir: site, uuids: ['MINT-TALK'], note: (m) => said.push(m) })
    assert.equal(n, 1)
    assert.equal(asked, 'SITE', 'read by the site the copy is bound to')
    assert.deepEqual(readRecordItemUuids(site, ORIGIN), {
      'MINT-TALK': { 'sessions[0]': 'ITEM-0', 'sessions[1]': 'ITEM-1' }
    })
    assert.match(said[0], /Recovered the identity of the list items of 1 record/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ─── the site's page and section identity: saved when it lands, recovered when missing ──
// Measured 2026-09-25 on a blog site whose `sync.json` held `site.yml` and the query, and no
// page — so every push sent the pages uuid-less while the backend held them, and was
// refused ("one section carries no item identity (section pages)"). Two defects: the pages'
// identity was saved only after the records lane, which had been refused; and the recovery
// ran only on an EMPTY map, so a map holding `site.yml` alone was never repaired.

// The backend's post-write copy of a site: its `info`, one page with one section, one query.
const LANDED_SITE = {
  $uuid: 'SITE',
  $model: '@uniweb/site-content',
  info: { $uuid: 'INFO' },
  pages: [{ $uuid: 'P-HOME', slug: { en: 'home' }, page_sections: [{ $uuid: 'S-HERO', stable_id: 'hero' }] }],
  queries: [{ $uuid: 'Q-ART', name: 'articles' }]
}
const LANDED_UNITS = { 'site.yml': 'INFO', 'pages/home/page.yml': 'P-HOME', 'pages/home/hero.md': 'S-HERO' }

const siteContentZip = (doc) => {
  const zip = createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'uwx/1', entries: [] })) },
    { name: 'entities/site-content.json', data: Buffer.from(JSON.stringify(doc)) }
  ])
  return { ok: true, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) }
}

test('⭐ the pages a push landed keep their identity when the records lane is refused after them', async () => {
  const dir = tmpSite()
  bind(dir, 'SITE')
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'SITE', changed: true, document: LANDED_SITE }])),
    pushFolder: async () => fail(422, JSON.stringify({ title: 'refused', detail: 'not this time' }))
  }
  const pkg = siteOnlyPkg({
    siteContentUuid: 'SITE',
    records: { buffer: Buffer.from('c'), entityCount: 1, models: ['@uniweb/folder'], index: [{ kind: 'folder' }] }
  })
  const { report } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg, report })
  assert.equal(res.exitCode, 1, 'the records lane was refused')
  assert.deepEqual(readItemUuids(dir, ORIGIN), LANDED_UNITS, 'the pages it landed are saved')
  assert.deepEqual(readQueryUuids(dir, ORIGIN), { articles: 'Q-ART' })
})

test('a site created by its content push saves its queries’ identity too', async () => {
  const dir = tmpSite()
  const client = {
    origin: ORIGIN,
    createSiteContent: async () =>
      ok(finalized([{ index: 0, uuid: 'SITE', changed: true, document: LANDED_SITE }]))
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({ client, siteDir: dir, pkg: siteOnlyPkg({ siteContentUuid: undefined }), report })
  assert.equal(res.exitCode, 0, calls.error.join('\n'))
  assert.deepEqual(readItemUuids(dir, ORIGIN), LANDED_UNITS)
  assert.deepEqual(readQueryUuids(dir, ORIGIN), { articles: 'Q-ART' }, 'it was saved on the update path only')
})

test('⭐ a PARTIAL item map is filled in from the backend’s document, keeping what the copy holds', async () => {
  const dir = tmpSite()
  bind(dir, 'SITE')
  writeItemUuids(dir, ORIGIN, { 'site.yml': 'INFO-MINE' })
  let reads = 0
  const client = {
    origin: ORIGIN,
    pullSiteContent: async (uuid) => {
      reads++
      assert.equal(uuid, 'SITE', 'read by the site the copy is bound to')
      return siteContentZip(LANDED_SITE)
    }
  }
  // CONTROL — the recovery before the package is built leaves a partial map alone, which is
  // why a map holding `site.yml` alone was never repaired.
  assert.deepEqual(await ensureItemUuids({ client, siteDir: dir }), { 'site.yml': 'INFO-MINE' })
  assert.equal(reads, 0)

  const said = []
  assert.equal(await recoverItemUuids({ client, siteDir: dir, note: (m) => said.push(m) }), 2)
  assert.deepEqual(readItemUuids(dir, ORIGIN), { ...LANDED_UNITS, 'site.yml': 'INFO-MINE' })
  assert.match(said[0], /Recovered identity for 2 item\(s\)/)

  // Nothing missing now: nothing written, nothing said.
  assert.equal(await recoverItemUuids({ client, siteDir: dir, note: (m) => said.push(m) }), 0)
  assert.equal(said.length, 1)
})

test('recoverUnbankedIdentity reads only when the package went out without identity, on a bound site', async () => {
  let reads = 0
  const client = {
    origin: ORIGIN,
    pullSiteContent: async () => {
      reads++
      return siteContentZip(LANDED_SITE)
    }
  }
  const unknownOf = (n) => ({ itemIdentity: { stamped: 0, unknown: n, collisions: [] } })

  // A site never pushed: every item is new, and there is nothing to read.
  const fresh = tmpSite()
  assert.equal(await recoverUnbankedIdentity({ client, siteDir: fresh, pkg: unknownOf(3) }), null)
  assert.equal(reads, 0)

  // Every item stamped: nothing to recover, and nothing read.
  const bound = tmpSite()
  bind(bound, 'SITE')
  assert.equal(await recoverUnbankedIdentity({ client, siteDir: bound, pkg: unknownOf(0) }), null)
  assert.equal(reads, 0)

  // Items went out without identity: one read, and the package is built again with the map.
  const again = await recoverUnbankedIdentity({ client, siteDir: bound, pkg: unknownOf(3) })
  assert.equal(reads, 1)
  assert.deepEqual(again, { itemUuids: LANDED_UNITS })
})

// ─── the records lane: which stored record each is, and its placement ─────────
// Measured 2026-09-25 on the same blog site: its binding held no `records` and no `folders`, so
// its folder sent three placements with no `$uuid` while three were stored, and was refused.

const folderLane = (docs) => {
  const zip = createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'uwx/1', entries: [] })) },
    ...docs.map((d) => ({ name: `entities/${d.$uuid}.json`, data: Buffer.from(JSON.stringify(d)) }))
  ])
  return { ok: true, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) }
}
const STORED_FOLDER = {
  $uuid: 'FOLDER',
  $schema: '@uniweb/folder',
  contents: [
    { kind: 'ref', name: 'designing', entry: { schema: '@std/article', entity: 'T1' }, $uuid: 'P1' },
    { kind: 'ref', name: 'start', entry: { schema: '@std/article', entity: 'T2' }, $uuid: 'P2' }
  ]
}
const STORED_T1 = { $uuid: 'T1', $schema: '@std/article', article: { title: 'Designing' }, links: [{ url: 'a', $uuid: 'L1' }] }
const STORED_T2 = { $uuid: 'T2', $schema: '@std/article', article: { title: 'Start' } }
const BLOG_INDEX = [
  { kind: 'folder' },
  { id: 'std/article/designing', model: '@std/article', slug: 'designing', ownId: 'U1' },
  { id: 'std/article/start', model: '@std/article', slug: 'start', ownId: 'U2' }
]

test('⭐ a copy that lost its records and folder maps recovers both from one read of the folder lane', async () => {
  const dir = tmpSite()
  bind(dir, 'SITE')
  let asked = null
  const client = {
    origin: ORIGIN,
    pullFolder: async (uuid) => {
      asked = uuid
      return folderLane([STORED_FOLDER, STORED_T1, STORED_T2])
    }
  }
  const said = []
  const n = await recoverRecordsIdentity({ client, siteDir: dir, index: BLOG_INDEX, note: (m) => said.push(m) })
  assert.equal(asked, 'SITE', 'read by the site the copy is bound to')
  assert.equal(n, 2 + 4, 'two records, four placement keys (by record and by name)')
  const state = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8')).backends[ORIGIN]
  assert.deepEqual(state.records, { U1: 'T1', U2: 'T2' })
  assert.deepEqual(state.folders, { '@T1': 'P1', '@T2': 'P2', designing: 'P1', start: 'P2' })
  assert.deepEqual(state.recordItems, { T1: { 'links[0]': 'L1' }, T2: {} }, 'the list items of the matched records, from the same read')
  assert.deepEqual(state.types, { T1: '@std/article', T2: '@std/article' }, 'what each placed record is held as, from the same read')
  assert.match(said[0], /Recovered the identity of 2 record\(s\) and 4 folder placement\(s\)/)
})

test('CONTROL — a copy whose maps name every record it sends reads nothing', async () => {
  const dir = tmpSite()
  bind(dir, 'SITE')
  const store = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8'))
  store.backends[ORIGIN].records = { U1: 'T1', U2: 'T2' }
  store.backends[ORIGIN].folders = { '@T1': 'P1' }
  writeFileSync(join(dir, 'sync.json'), JSON.stringify(store))
  let reads = 0
  const client = { origin: ORIGIN, pullFolder: async () => { reads++; return folderLane([STORED_FOLDER]) } }
  assert.equal(await recoverRecordsIdentity({ client, siteDir: dir, index: BLOG_INDEX }), 0)
  assert.equal(reads, 0)
})


// ─── the designation outcome (E6) ────────────────────────────────────────────
// A push carries the author's `template:` intent in `info`; what the backend DID
// with it comes back as `template` — `designated` · `undesignated`, absent when it
// did not move (backend, 2026-09-23). ⛔ Absent is "unchanged", never "failed": a
// designation the backend will not make refuses the whole push, with its own message.

test('templateOutcome reads the state the backend reported, wherever it rides', () => {
  assert.equal(templateOutcome({ template: 'designated' }), 'designated')
  assert.equal(templateOutcome({ report: { template: 'undesignated' } }), 'undesignated')
  // CONTROL — nothing to say, and nothing that could be mistaken for a state
  assert.equal(templateOutcome({ report: { finalized: [] } }), null)
  assert.equal(templateOutcome({ template: '' }), null)
  assert.equal(templateOutcome({ template: true }), null)
  assert.equal(templateOutcome(null), null)
})

test('an UPDATE push says what the backend did with the designation — and says nothing when it did not move', async () => {
  const push = async (body) => {
    const dir = tmpSite()
    bind(dir, 'S1')
    const client = {
      origin: ORIGIN,
      updateSiteContent: async () => ok(body)
    }
    const { report, calls } = makeReport()
    const res = await pushSyncPackages({
      client,
      siteDir: dir,
      report,
      pkg: siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} })
    })
    rmSync(dir, { recursive: true, force: true })
    return { res, said: calls.note.join('\n') }
  }
  const one = finalized([{ index: 0, uuid: 'S1', changed: true }])

  const designated = await push({ ...one, template: 'designated' })
  assert.equal(designated.res.exitCode, 0)
  assert.match(designated.said, /designated this site as a template/)

  const undesignated = await push({ ...one, template: 'undesignated' })
  assert.match(undesignated.said, /no longer a template/)

  // CONTROL — the same push with no state reported prints neither line
  const quiet = await push(one)
  assert.equal(quiet.res.exitCode, 0)
  assert.doesNotMatch(quiet.said, /template/i)
})

test('a CREATE push reports it too — the site is born designated or not', async () => {
  const dir = tmpSite()
  const client = {
    origin: ORIGIN,
    createSiteContent: async () =>
      ok({
        ...finalized([{ index: 0, uuid: 'S1', changed: true }]),
        template: 'designated'
      })
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: siteOnlyPkg({ hashes: {} })
  })
  rmSync(dir, { recursive: true, force: true })
  assert.equal(res.exitCode, 0)
  assert.match(calls.note.join('\n'), /designated this site as a template/)
})

test('⛔ a state we do not know about is printed, not swallowed', async () => {
  const dir = tmpSite()
  bind(dir, 'S1')
  const client = {
    origin: ORIGIN,
    updateSiteContent: async () =>
      ok({
        ...finalized([{ index: 0, uuid: 'S1', changed: true }]),
        template: 'queued-for-review'
      })
  }
  const { report, calls } = makeReport()
  await pushSyncPackages({
    client,
    siteDir: dir,
    report,
    pkg: siteOnlyPkg({ siteContentUuid: 'S1', hashes: {} })
  })
  rmSync(dir, { recursive: true, force: true })
  assert.match(calls.note.join('\n'), /template state as "queued-for-review"/)
})

// ⭐ A FOUNDATION THE SITE MAY NOT TAKE is said, with the next step. A site takes any version
// of a foundation it already uses, and a new one only from a scope its author owns; a push
// naming another is refused `403 foundation_not_licensed`. ⛔ Until 2026-10-06 a push
// printed "Credentials weren't accepted — log in again" for it: a 403 read as a credential.
test('pushSyncPackages: a foundation that is not yours to attach is said, with the templates that carry it', async () => {
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    createSiteContent: async () =>
      fail(403, JSON.stringify({
        status: 403,
        reason: 'foundation_not_licensed',
        package: '@agency/theme',
        templates: [{ uuid: 't-1', name: 'Agency Starter' }]
      }))
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: undefined, hashes: { x: 'y' } }),
    report
  })
  assert.equal(res.exitCode, 1)
  assert.ok(calls.error.some((m) => /@agency\/theme is not yours to attach/.test(m)), calls.error.join('\n'))
  assert.ok(calls.note.some((m) => /“Agency Starter” in the app/.test(m) && /uniweb clone/.test(m)), calls.note.join('\n'))
  assert.ok(!calls.note.some((m) => /Credentials weren't accepted/.test(m)), 'not a credential problem')
  rmSync(dir, { recursive: true, force: true })
})

test('pushSyncPackages: a 403 with no attach reason is still a credential problem — the control', async () => {
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    createSiteContent: async () => fail(403, JSON.stringify({ status: 403, title: 'Forbidden' }))
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: undefined, hashes: { x: 'y' } }),
    report
  })
  assert.equal(res.exitCode, 1)
  assert.ok(calls.note.some((m) => /Credentials weren't accepted/.test(m)), calls.note.join('\n'))
  assert.ok(!calls.error.some((m) => /not yours to attach/.test(m)))
  rmSync(dir, { recursive: true, force: true })
})

test('pushSyncPackages: a foundation this backend has not registered is said by version', async () => {
  const dir = tmpSite()
  const client = {
    origin: 'http://x',
    createSiteContent: async () =>
      fail(400, JSON.stringify({ status: 400, reason: 'foundation_not_registered', foundation: '@x/theme@1.2.0' }))
  }
  const { report, calls } = makeReport()
  const res = await pushSyncPackages({
    client,
    siteDir: dir,
    pkg: siteOnlyPkg({ siteContentUuid: undefined, hashes: { x: 'y' } }),
    report
  })
  assert.equal(res.exitCode, 1)
  assert.ok(calls.error.some((m) => /@x\/theme@1\.2\.0 is not registered on this backend/.test(m)), calls.error.join('\n'))
  assert.ok(calls.note.some((m) => /uniweb register/.test(m)))
  rmSync(dir, { recursive: true, force: true })
})

// ⭐ A push refused because its session was made for the Uniweb app says so and names a sign-in;
// any other 401 keeps the general advice. ⛔ Until 2026-11-11 a 401's body was never read here, so
// the first could not be told from the second, and the lines written for it never showed.
test("⭐ a push refused for a session made for the Uniweb app says so — any other 401 keeps the general advice", async () => {
  const refusal = { status: 401, title: 'Session For Another Client', detail: 'x', reason: 'session_for_another_client', client: 'cli' }
  const app = makeReport()
  await pushSyncPackages({
    client: { origin: ORIGIN, updateSiteContent: async () => fail(401, JSON.stringify(refusal)) },
    siteDir: tmpSite(),
    report: app.report,
    pkg: siteOnlyPkg({ siteContentUuid: 'S1' })
  })
  const said = app.calls.note.join('\n')
  assert.match(said, /This session was made for the Uniweb app, and http:\/\/x takes only a session the uniweb CLI signed in with\./)
  assert.match(said, /Sign in from the CLI: .*login.* --browser \(or --password\)\./)
  assert.doesNotMatch(said, /Credentials weren't accepted/)

  // CONTROL — a 401 with no reason, and one with another reason, keep the general advice.
  for (const body of ['{}', JSON.stringify({ status: 401, reason: 'session_expired' })]) {
    const other = makeReport()
    await pushSyncPackages({
      client: { origin: ORIGIN, updateSiteContent: async () => fail(401, body) },
      siteDir: tmpSite(),
      report: other.report,
      pkg: siteOnlyPkg({ siteContentUuid: 'S1' })
    })
    assert.match(other.calls.note.join('\n'), /Credentials weren't accepted/, body)
  }
})

// ─── identity the backend no longer holds leaves the maps ────────────────────
// A page, a section or a query removed in the app kept its `$uuid` in this copy's maps, and a new one
// made at the same path or under the same name took it on the next push (the failure a folder entry
// had, measured on a site, 2026-11-10). `writeItemUuidsFrom` and `writeQueryUuidsFrom` keep only what
// the document the backend handed back holds.

const unitDoc = (pages) => ({
  $uuid: 'SITE',
  $schema: '@uniweb/site-content',
  info: { name: { en: 'S' }, foundation: '@a/base' },
  pages: pages.map(([slug, uuid, sections]) => ({
    $id: slug,
    $uuid: uuid,
    slug,
    mode: 'page',
    stable_id: slug,
    ...(slug === 'home' ? { is_index: true } : {}),
    page_sections: sections.map(([id, sUuid]) => ({ $id: id, $uuid: sUuid, stable_id: id, type: 'Section', content: { type: 'doc', content: [] } }))
  })),
  layout_sections: []
})
const seedMap = (dir, section, map) => {
  const store = JSON.parse(readFileSync(join(dir, 'sync.json'), 'utf8'))
  store.backends[ORIGIN][section] = map
  writeFileSync(join(dir, 'sync.json'), JSON.stringify(store))
}

test('⭐ a unit the backend no longer holds leaves the item map; a path banked for one it holds stays', () => {
  const dir = tmpSite()
  bind(dir, 'SITE')
  const doc = unitDoc([['home', 'P1', [['welcome', 'S1']]], ['about', 'P2', [['team', 'S2']]]])
  const now = collectUnitUuids(doc)
  assert.ok(Object.values(now).includes('P2') && Object.values(now).includes('S2'), JSON.stringify(now))
  // Banked before: the same units, a page the app moved still known by the path its files have, and a
  // section the app removed.
  seedMap(dir, 'items', { ...now, 'pages/2-about/page.yml': 'P2', 'pages/home/gone.md': 'S9' })
  writeItemUuidsFrom(dir, ORIGIN, doc)
  const items = readItemUuids(dir, ORIGIN)
  assert.equal(Object.values(items).includes('S9'), false, JSON.stringify(items))
  assert.equal(items['pages/2-about/page.yml'], 'P2', 'the path its files keep a held page at stays')
  for (const [path, uuid] of Object.entries(now)) assert.equal(items[path], uuid)
  // CONTROL: a document with no units says nothing about them, and leaves the map as it is.
  writeItemUuidsFrom(dir, ORIGIN, { $uuid: 'SITE', pages: [] })
  assert.deepEqual(readItemUuids(dir, ORIGIN), items)
  rmSync(dir, { recursive: true, force: true })
})

test('⭐ after a push, a unit the site removed and these files still state keeps its `$uuid`; a pull lets it go', () => {
  const dir = tmpSite()
  bind(dir, 'SITE')
  const stated = unitDoc([['home', 'P1', [['welcome', 'S1']]], ['about', 'P2', [['team', 'S2']]]])
  const answer = unitDoc([['home', 'P1', [['welcome', 'S1']]]])
  seedMap(dir, 'items', { ...collectUnitUuids(stated), 'pages/home/deleted-here.md': 'S9' })
  // ⛔ From 2026-11-13 to 2026-12-28 these left with the answer, and the next push sent the page as new.
  writeItemUuidsFrom(dir, ORIGIN, answer, { stated })
  assert.deepEqual(Object.values(readItemUuids(dir, ORIGIN)).sort(), Object.values(collectUnitUuids(stated)).sort())
  writeItemUuidsFrom(dir, ORIGIN, answer)
  assert.deepEqual(Object.values(readItemUuids(dir, ORIGIN)).sort(), Object.values(collectUnitUuids(answer)).sort())
  rmSync(dir, { recursive: true, force: true })
})

test('⭐ the query map is the document\'s queries, whole, and none where a site has none', () => {
  const dir = tmpSite()
  bind(dir, 'SITE')
  seedMap(dir, 'queries', { articles: 'Q1', gone: 'Q9' })
  const both = { info: { name: 'S' }, queries: [{ name: 'articles', $uuid: 'Q1' }, { name: 'people', $uuid: 'Q2' }] }
  writeQueryUuidsFrom(dir, ORIGIN, both)
  assert.deepEqual(readQueryUuids(dir, ORIGIN), { articles: 'Q1', people: 'Q2' })
  // CONTROL: a document that is not a whole site's says nothing about them.
  writeQueryUuidsFrom(dir, ORIGIN, { pages: [] })
  assert.deepEqual(readQueryUuids(dir, ORIGIN), { articles: 'Q1', people: 'Q2' })
  // The site has none left: after a push that states them, they keep their `$uuid`s; after a pull they go.
  writeQueryUuidsFrom(dir, ORIGIN, { info: { name: 'S' } }, { stated: both })
  assert.deepEqual(readQueryUuids(dir, ORIGIN), { articles: 'Q1', people: 'Q2' })
  writeQueryUuidsFrom(dir, ORIGIN, { info: { name: 'S' } })
  assert.deepEqual(readQueryUuids(dir, ORIGIN), {})
  rmSync(dir, { recursive: true, force: true })
})

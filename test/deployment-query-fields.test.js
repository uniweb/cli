/**
 * The keys a deployment's `queries` Section takes — read from the deployment, banked by
 * the push, replayed by `status`.
 *
 * A push sends `typed_by_data_key` on a query typed by its data key only where the
 * deployment declares the key (`GET /dev/config` → `siteContent.queryFields`); one that
 * does not refuses a push carrying it. The list is hash-affecting — it changes the
 * `queries` Section — so the push banks it with its hashes, and an offline re-emit
 * replays it: without it, `status` reports the site as changed after every push.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emitSyncPackages, siteProjectToDocument } from '@uniweb/build/uwx'
import {
  deploymentFields,
  writeSyncCache,
  readSyncCache,
  probeUnpushed,
  rebankSyncHashes
} from '../src/backend/site-sync.js'

const ORIGIN = 'http://backend.test'
const FIELDS = ['name', 'schema', 'sort', 'typed_by_data_key']

const clientAnswering = (doc) => {
  const client = { origin: ORIGIN, asked: 0 }
  client.discover = async () => {
    client.asked++
    return doc
  }
  return client
}

// A site on a local foundation `@acme/fnd` whose section type reads the data key `team`
// as `@/member`, and a query `team` naming no schema — the international template's shape.
function makeSite() {
  const root = mkdtempSync(join(tmpdir(), 'query-fields-'))
  const w = (rel, body) => {
    const p = join(root, rel)
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body))
  }
  w('site/site.yml', 'name: T\nfoundation: fnd\n')
  w('site/package.json', { name: 'site', dependencies: { fnd: 'file:../fdn' } })
  w('site/queries.yml', 'team: {}\n')
  w('site/pages/home/page.yml', 'title: Home\n')
  w('site/records/team/wei.yml', 'name: Wei\n')
  w('fdn/package.json', { name: 'fnd', type: 'module', main: './_entry.generated.js' })
  w('fdn/main.js', "export default { name: '@acme/fnd' }\n")
  w('fdn/dist/meta/schema.json', {
    _self: { name: '@acme/fnd', version: '1.0.0', role: 'foundation' },
    dataSchemas: { '@/member': { name: 'member', fields: { name: { type: 'string' } } } },
    Team: { data: { team: '@/member' } }
  })
  return { root, site: join(root, 'site') }
}

test('deploymentFields reads the deployment’s answer', async () => {
  const { root, site } = makeSite()
  try {
    const PAGE = ['title', 'og_title', 'og_description']
    const client = clientAnswering({ siteContent: { queryFields: FIELDS, pageFields: PAGE, other: ['x'] } })
    assert.deepEqual(await deploymentFields({ client, siteDir: site }), { queryFields: FIELDS, pageFields: PAGE })
    // Not an array — an older deployment, or no answer: nothing optional is sent.
    for (const doc of [{}, { siteContent: {} }, { siteContent: { queryFields: 'typed_by_data_key' } }]) {
      assert.deepEqual(await deploymentFields({ client: clientAnswering(doc), siteDir: site }), {})
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('deploymentFields, offline, is what the last push banked — and asks nothing', async () => {
  const { root, site } = makeSite()
  try {
    const client = clientAnswering({ siteContent: { queryFields: ['name'] } })
    assert.deepEqual(await deploymentFields({ client, siteDir: site, offline: true }), {})
    writeSyncCache(site, ORIGIN, {}, { queryFields: FIELDS })
    assert.deepEqual(await deploymentFields({ client, siteDir: site, offline: true }), { queryFields: FIELDS })
    assert.equal(client.asked, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('⭐ `status` after a push that sent the mark finds nothing to send', async () => {
  const { root, site } = makeSite()
  try {
    // As the push does: emit with the deployment's list, bank the hashes with what it applied.
    const pushed = await emitSyncPackages(site, { backend: ORIGIN, queryFields: FIELDS })
    writeSyncCache(site, ORIGIN, pushed.hashes, pushed.applied)
    assert.equal((await probeUnpushed(site, { backend: ORIGIN })).changed, 0)

    // CONTROL — the same hashes banked WITHOUT the list: the re-emit omits the mark, and
    // the site document reads as changed. The banked list is what makes the two agree.
    const { queryFields: _dropped, ...rest } = pushed.applied
    writeSyncCache(site, ORIGIN, pushed.hashes, rest)
    assert.ok((await probeUnpushed(site, { backend: ORIGIN })).changed > 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('⭐ a pull re-banks with the deployment’s keys — the next push finds nothing to send', async () => {
  const { root, site } = makeSite()
  try {
    await rebankSyncHashes(site, ORIGIN, { siteDoc: await siteProjectToDocument(site), fields: { queryFields: FIELDS } })
    const pushed = await emitSyncPackages(site, { backend: ORIGIN, queryFields: FIELDS, priorHashes: readSyncCache(site, ORIGIN) })
    assert.equal(pushed.siteContent, null)

  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CONTROL — a fresh clone re-banked without them, as every pull did, reads as changed', async () => {
  const { root, site } = makeSite()
  try {
    await rebankSyncHashes(site, ORIGIN, { siteDoc: await siteProjectToDocument(site) })
    const pushed = await emitSyncPackages(site, { backend: ORIGIN, queryFields: FIELDS, priorHashes: readSyncCache(site, ORIGIN) })
    assert.ok(pushed.siteContent)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

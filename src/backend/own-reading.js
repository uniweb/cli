/**
 * ⭐ A PULL BRINGS WHAT THE BACKEND CHANGED, NEVER HOW AN OLDER VERSION READ A FILE.
 *
 * The backend holds each item — a page, a section, a record, the site's settings — as the version that
 * pushed it read its file. A later one may read more there: a heading an older one dropped, a key it did
 * not know. Until a push sends it, the backend's copy lacks it, and a pull, which writes that copy onto the
 * last sync point and takes each difference as the backend's change, would write it out of the author's
 * file. ⛔ Until 2026-12-20 it did: merged with no conflict, and named by `uniweb status` as a change made in
 * the app. Found on a site whose translations opened with a divider: the release that had just learned to
 * read their first card was about to delete it from three files.
 *
 * So an item the backend holds at the version this copy last agreed on, and which the files say otherwise
 * now than they did then, goes to the files as they say it. It stays to be sent: what was banked for it is
 * left (`rebankSyncHashes`'s `own`), so `uniweb status` counts it and the next push sends it.
 *
 * Not told, and taken as the backend has it: an item the app changed as well, whose one difference holds
 * both; and all of them in a copy that does not know its last sync — a fresh clone — or on a branch that
 * holds only an older one, whose files are behind it. The records folder's own tree, `folder.yml`, is
 * always taken whole.
 */
import { relative, sep } from 'node:path'
import { documentSourceLocale, entityContentHash, siteItemsByKey, walkSiteUnits } from '@uniweb/build/uwx'
import {
  comparisonEmit,
  filesOfUnits,
  readBaseVersions,
  readItemBaseVersions,
  readItemUuids,
  readSyncCache,
  readUnitBases,
  sentSiteDocument,
  submittedDocsFromUwx
} from './site-sync.js'
import { isAncestor, readSyncPoint } from '../utils/sync-point.js'

const UNIT = 'unit:'

const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isRichText = (v) => isMap(v) && v.type === 'doc' && Array.isArray(v.content)
// A value with keys to look into: a map, not a rich text, which is one value.
const hasKeys = (v) => isMap(v) && !isRichText(v)

// The same content, whatever the order of its keys. `$` keys are identity, but for these.
const SAID = new Set(['$children', '$disabled', '$ref'])
const canonical = (v) =>
  Array.isArray(v)
    ? v.map(canonical)
    : isMap(v)
      ? Object.fromEntries(Object.keys(v).filter((k) => !k.startsWith('$') || SAID.has(k)).sort().map((k) => [k, canonical(v[k])]))
      : v
const same = (a, b) => a === b || JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

/**
 * The backend's item with what the files say written over it, key by key. A key they do not say stays the
 * backend's: an older pull may not have known how to write it. `took` hears the key of each value taken.
 */
function saidOver(theirs, ours, took, key) {
  if (!hasKeys(ours)) {
    if (!same(theirs, ours)) took(key)
    // A rich text that says the same is ours too. A pull reads a translation against its source, and the
    // backend orders an object's keys its own way: one side's French beside the other's English looked
    // like another text, and was written as a file of its own.
    else if (!isRichText(ours)) return theirs
    return ours
  }
  const out = hasKeys(theirs) ? { ...theirs } : {}
  for (const [k, v] of Object.entries(ours)) if (!k.startsWith('$')) out[k] = saidOver(out[k], v, took, k)
  return out
}

/**
 * What a pull writes in place of the documents it read, where the files say what the backend does not
 * hold and nobody changed there. Reads only. Null when there is none, and where it cannot be told.
 *
 * @param {object} p
 * @param {string} p.siteDir - the site in the pull's stand-in: filled from `base`, nothing written yet
 * @param {string} p.origin
 * @param {object} p.repo - `repoOf` the site
 * @param {string} p.base - the commit the pull writes onto
 * @param {object|null} p.siteDoc - the site-content document it read, if it took one
 * @param {object[]} [p.recordDocs] - the records it read
 * @param {Record<string, string>} p.versions - the version the backend holds each item and record at
 * @param {object} [p.emit] - `declarations` and `fields`, as for every emit a pull compares with
 * @returns {Promise<null | { siteDoc: object|null, recordDocs: object[], files: string[],
 *   banked: { units: object, items: object, records: Set<string> } }>} the documents to write; the files
 *   that say it, from the site, with the languages when only a translation does; and what
 *   `rebankSyncHashes` leaves as it was: the hash banked for a unit, by its `$uuid`, and for any other item,
 *   by its key, and the records, by `$uuid`
 */
export async function ownReading({ siteDir, origin, repo, base, siteDoc, recordDocs = [], versions, emit = {} }) {
  const held = readSyncPoint(siteDir, origin)
  if (!held || !isAncestor(repo, held, base)) return null
  let pkg
  try {
    pkg = await comparisonEmit(siteDir, { backend: origin, sendAll: true, ...emit, extra: { itemUuids: readItemUuids(siteDir, origin) } })
  } catch {
    return null // a push could not send these files either, and says why
  }
  const ours = sentSiteDocument(pkg)
  const source = documentSourceLocale(ours)
  const translations = new Set((ours?.settings?.languages ?? []).filter((l) => l !== source))
  const agreed = { ...readBaseVersions(siteDir, origin), ...readItemBaseVersions(siteDir, origin) }

  const files = []
  // What to write for one item, or null to write the backend's. `then` and `now`: its hash at the last sync
  // and as the files say it now.
  const written = (theirs, said, { then, now, file }) => {
    if (!then || then === now || !agreed[theirs?.$uuid] || agreed[theirs.$uuid] !== versions[theirs.$uuid]) return null
    const took = new Set()
    const out = saidOver(theirs, said, (key) => took.add(translations.has(key) ? key : null))
    if (!took.size) return null
    files.push(took.has(null) ? file() : `${file()} (${[...took].sort().join(', ')})`)
    return out
  }

  const banked = { units: {}, items: {}, records: new Set() }
  let document = siteDoc
  if (siteDoc && ours) {
    document = structuredClone(siteDoc)
    const theirs = new Map()
    for (const [key, { record }] of siteItemsByKey(document)) if (!key.startsWith(UNIT)) theirs.set(key, record)
    walkSiteUnits(document, (_path, record) => theirs.set(record.$uuid, record))
    const before = readUnitBases(siteDir, origin)
    for (const [key, { uuid, record }] of siteItemsByKey(ours)) {
      const unit = key.startsWith(UNIT) ? key.slice(UNIT.length) : null
      const then = unit ? before.local[unit] : before.items[key]
      const item = theirs.get(unit ? uuid : key)
      // How a page's files are laid out (`mode`) is not something they say.
      const { mode, ...page } = record
      const out = written(item, /\/(page|folder)\.yml$/.test(unit ?? '') ? page : record, {
        then,
        now: entityContentHash(record),
        file: () => (unit ? filesOfUnits(siteDir, [unit])[0] : 'site.yml')
      })
      if (!out) continue
      Object.assign(item, out)
      if (unit) banked.units[uuid] = then
      else banked.items[key] = then
    }
  }

  const before = readSyncCache(siteDir, origin)
  const sent = new Map(submittedDocsFromUwx(pkg.records?.buffer).map((doc, i) => [doc?.$uuid, { doc, entry: pkg.records.index[i] }]))
  const records = recordDocs.map((theirs) => {
    const { doc, entry } = sent.get(theirs?.$uuid) ?? {}
    const key = entry && `${entry.model} ${entry.id}`
    // One that names a record still to be created names it by its file, as no record the backend holds does.
    if (!key || pkg.namesNew.includes(key)) return theirs
    const out = written(theirs, doc, {
      then: before[key],
      now: pkg.hashes[key],
      file: () => relative(siteDir, entry.sourceFile).split(sep).join('/')
    })
    if (!out) return theirs
    banked.records.add(theirs.$uuid)
    return out
  })

  return files.length ? { siteDoc: document, recordDocs: records, files: files.sort(), banked } : null
}

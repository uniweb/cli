/**
 * site-sync — the reusable core of `uniweb push`: given a site's emitted sync
 * packages, submit them over the two directional lanes (site-content first, then the
 * folder keyed by the site's uuid), back-fill the minted uuids into the source files,
 * and persist the send-only-changed cache. Extracted from the push command so
 * `uniweb publish` (the composite path) reuses the exact same lane submission.
 *
 * The command keeps flag parsing, the emit, and the `-o`/`--dry-run` preview;
 * everything from "the packages are built, now POST them" lives here. Logging is
 * injected via `report` ({ info, note, error, dim }) so each caller styles output its
 * own way.
 */

import { writeFileSync, readFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs'
import { join, dirname, relative, isAbsolute, basename } from 'node:path'
import yaml from 'js-yaml'
import {
  repoOf,
  readSyncPoint,
  writeSyncPoint,
  isAncestor,
  contentCommitted,
  uncommittedPaths,
  commitRoots,
  gitError,
  RECORDED_TRAILER,
  unmergedPaths,
  mergeInProgress
} from '../utils/sync-point.js'
import { sentRoots } from '../utils/site-roots.js'
import { humanBytes } from '../utils/bytes.js'
import { anotherClientsSessionLines } from '../utils/registry-auth.js'
import { refusedBlueprintLine } from './blueprint-reach.js'
import {
  describeRequestError,
  describeWorkspace,
  WorkspaceMismatchError,
  workspaceHandle,
  workspaceHeader
} from './client.js'
import {
  backfillEntityUuids,
  writeSiteEntityUuid,
  updateBackendState,
  emitSyncPackages,
  readZip,
  diffSiteUnits,
  describeSiteDiff,
  computeUnitHashes,
  collectSiteUnits,
  collectUnitUuids,
  entityContentHash,
  heldUnitsOf,
  collectFolderItemUuids,
  collectHeldEntries,
  collectFolderRecordTypes,
  collectQueryUuids,
  siteItemsByKey,
  stampUnitUuids,
  arrangementOf,
  movesBetween,
  pairedPaths,
  underOurPaths,
  unitNames,
  nameMoves,
  describeMoves,
  describeStalePlaces,
  movedUnits,
  sameServiceRow,
  heldServices,
  readBackendState,
  updateBackendMap,
  setBackendMap,
  clearBackendSections,
  normalizeBackendOrigin,
  harvestRecordItems,
  storedRecordItems,
  reprintRecordItems,
  matchStoredRecords,
  parseCatalogRef,
  readRegisteredFoundation,
  writeRegisteredFoundation,
  backfillLinkUuids,
  LINK_MODEL,
  bankedFileUuids,
  existingSectionFile,
  layoutUnitFile,
  siteContentRemovals,
  recordRemovals,
  cleanedRecord,
  documentRows,
  documentSourceLocale,
  sectionsChangedSince,
  SYNC_STORE_FILE
} from '@uniweb/build/uwx'
import { keepEditedTranslations, rowsWantTranslation, formatKeptTranslations } from '@uniweb/build/i18n'

// First entity `$`-document out of a `.uwx` we produced or the backend served.
// Deliberately NOT pull.js's `readPullDocuments`: that one is tolerant of JSON
// envelopes for a lane whose shape may change, and importing it here would be a
// cycle (pull.js already imports this module). Both lanes here are always ZIPs.
// `uniweb promote` reads the site's pages from it, as pushed.
export function entityDocFromUwx(buf) {
  if (!buf || buf.length < 2 || buf[0] !== 0x50 || buf[1] !== 0x4b) return null
  for (const [name, data] of readZip(buf)) {
    if (name === 'manifest.json' || !name.endsWith('.json')) continue
    try {
      return JSON.parse(data.toString('utf8'))
    } catch {
      return null
    }
  }
  return null
}

/**
 * The site-content document a package sends, or null when its site-content lane sends nothing.
 *
 * @param {object} pkg - from `emitSyncPackages`
 * @returns {object|null}
 */
export function sentSiteDocument(pkg) {
  return pkg?.siteContent ? entityDocFromUwx(pkg.siteContent.buffer) : null
}

// What a `.uwx`'s entries inflate to, summed — the quantity a backend's package limit counts.
// null for anything that is not a readable `.uwx`.
function inflatedSizeOfUwx(buf) {
  if (!buf || buf.length < 2 || buf[0] !== 0x50 || buf[1] !== 0x4b) return null
  try {
    return [...readZip(buf).values()].reduce((n, data) => n + data.length, 0)
  } catch {
    return null
  }
}

// Every entity `$`-document of a `.uwx` in the order it was submitted — the manifest's, which is
// what a push's `finalized[].index` counts in. null where a listed file is missing or unreadable.
export function submittedDocsFromUwx(buf) {
  if (!buf || buf.length < 2 || buf[0] !== 0x50 || buf[1] !== 0x4b) return []
  const files = readZip(buf)
  let entries
  try {
    entries = JSON.parse(files.get('manifest.json')?.toString('utf8') ?? '{}').entries
  } catch {
    return []
  }
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    try {
      return JSON.parse(files.get(entry?.file).toString('utf8'))
    } catch {
      return null
    }
  })
}

// Every entity `$`-document of a `.uwx` — the folder lane holds the folder and its records.
function entityDocsFromUwx(buf) {
  const docs = []
  if (!buf || buf.length < 2 || buf[0] !== 0x50 || buf[1] !== 0x4b) return docs
  for (const [name, data] of readZip(buf)) {
    if (name === 'manifest.json' || !name.endsWith('.json')) continue
    try {
      docs.push(JSON.parse(data.toString('utf8')))
    } catch {
      // not a document
    }
  }
  return docs
}

/**
 * Turn an entity-grained staleness refusal into a file-level account.
 *
 * The gate can only report that the site-content document moved. What the user
 * needs is which FILES — content is split one section per file, so two people
 * editing different sections of the same page have not conflicted — and, since we
 * cache per-unit hashes of the last agreed state, which side moved them. Fetches the backend's current document (a plain
 * read; it writes nothing locally, unlike `uniweb pull`) and diffs.
 *
 * Best-effort by design: this runs on a path that has ALREADY failed, so any
 * problem fetching or parsing must degrade to the plain refusal rather than
 * replace a clear error with a confusing one.
 *
 * @param {object} p.bases - what this copy last synced (`readUnitBases`), by the paths its files have now
 * @returns {string[]} lines to print, or [] when nothing useful can be said.
 */
async function explainStaleSiteContent({ client, siteDir, localBuffer, uuid, bases, places = null }) {
  const label = (unit) => unitFilesOf(siteDir, unit)[0] ?? unit
  const localDoc = entityDocFromUwx(localBuffer)
  // Where something sits, as the refusal names each clash (`stale_places`): the backend's own reason, so
  // it is said whether or not its document can be read.
  const uuids = readItemUuids(siteDir, client.origin)
  const clashes = (remoteDoc) => (localDoc ? describeStalePlaces(places, { ours: localDoc, theirs: remoteDoc, uuids }, { label }) : [])
  try {
    if (!uuid) return clashes(null)
    const res = await client.pullSiteContent(uuid)
    const remoteDoc = res?.ok ? entityDocFromUwx(Buffer.from(await res.arrayBuffer())) : null
    if (!remoteDoc || !localDoc) return clashes(null)
    return [...clashes(remoteDoc), ...describeSiteDiff(diffSiteUnits(localDoc, remoteDoc, { ...bases, uuids }), { label })]
  } catch {
    return clashes(null)
  }
}

/**
 * The items a `stale_base` refusal names by key — `stale_keys`, one
 * `{ section, key }` per clashing item of a Section matched by a field of its own
 * (`services` and `queries` by `name`) — as one line per Section.
 *
 * @param {*} staleKeys - the refusal's `stale_keys`
 * @returns {string[]}
 */
export function describeStaleKeys(staleKeys) {
  const bySection = new Map()
  for (const entry of Array.isArray(staleKeys) ? staleKeys : []) {
    const section = typeof entry?.section === 'string' && entry.section ? entry.section : null
    if (!section) continue
    const key = entry?.key
    // A single-item Section (`settings`) is named by the Section alone, `key: {}`.
    const single = key && typeof key === 'object' && !Object.keys(key).length
    const name =
      key && typeof key === 'object'
        ? typeof key.name === 'string' ? key.name : Object.values(key).filter((v) => typeof v === 'string').join(' ')
        : typeof key === 'string' ? key : null
    if (!single && !name) continue
    if (!bySection.has(section)) bySection.set(section, [])
    if (name) bySection.get(section).push(name)
  }
  return [...bySection].map(([section, names]) =>
    `Changed on your site since your last pull — ${section}${names.length ? `: ${names.join(', ')}` : ''}`
  )
}

// A unit in the form it is compared in across the two representations: keys sorted,
// `$`-keys dropped (`$uuid`, `$id` — identity and payload handles, not content).
const canonicalUnit = (v) =>
  Array.isArray(v)
    ? v.map(canonicalUnit)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .filter((k) => !k.startsWith('$'))
            .sort()
            .map((k) => [k, canonicalUnit(v[k])])
        )
      : v

/**
 * Whether the backend's post-write copy of a unit is the content we sent.
 *
 * Compared on OUR keys only. The two are not byte-comparable — the backend's copy
 * carries fields we don't emit (`params`, `theme_override`, its own `$uuid`) and
 * orders keys its own way, which is why `site-diff.js` never hashes one side against
 * the other — but what we emit, it stores verbatim: measured 2026-09-23 against a
 * live `uniwebd`, 15 of 15 units equal on our keys after a push.
 */
function writtenAsSent(sent, written) {
  if (!sent || !written) return false
  const onOurKeys = {}
  for (const k of Object.keys(sent)) if (!k.startsWith('$')) onOurKeys[k] = written[k]
  return JSON.stringify(canonicalUnit(sent)) === JSON.stringify(canonicalUnit(onOurKeys))
}

/**
 * …and nothing more, as sent or as cleaned: a copy that says no more than we sent holds nobody else's
 * addition. A field with nothing in it (`params: {}`, `theme_override: null`) says nothing.
 */
function writtenOnlyAsSent(sent, written) {
  const says = (unit) => JSON.stringify(canonicalUnit(unit), (_key, v) => (v === null || (typeof v === 'object' && !Object.keys(v).length) ? undefined : v))
  return [sent, cleanedRecord(sent)].some((said) => says(said) === says(written))
}

/**
 * The post-write tokens a site-content push may bank: only those that describe
 * content this copy HOLDS.
 *
 * ⛔ BANKING EVERY RETURNED TOKEN LOST OTHER WRITERS' WORK — measured 2026-09-23 on a
 * live `uniwebd`, two copies of one site:
 *
 *   1. B edits section X and pushes.
 *   2. A, which has not pulled, pushes an edit to section Y. The per-item gate reads
 *      A's X as untouched (`pkg == base`) and keeps B's X — correct. But the response
 *      carries X's token for B's content, and A banked it.
 *   3. A's next push of X then reads as "only you changed it" (`host == base`) and
 *      overwrites B's edit, with no refusal.
 *
 * The entity token did the same to ADDITIONS: a section B added survived A's first
 * push (created after A's base ⇒ KEEP), A banked a base newer than it, and A's next
 * push deleted it (created at-or-before the base ⇒ "you dropped it").
 *
 * So a unit's token is banked only when its post-write copy is what we sent — our own
 * write, or a unit nobody touched. A unit the backend kept for someone else keeps the
 * token we already hold, which is the one for OUR content, so the next push that
 * changes it is `pkg != base, host != base` and refused. And while the backend holds
 * units we don't, the entity token stays where it was, so the next push keeps them.
 *
 * ⭐ SINCE 2026-10-07 A HELD VERSION IS ALSO WHAT LETS A PUSH DELETE, so the rule covers
 * every item, not only units. The site-content entity sends every version this copy
 * holds, for items present and items the files dropped (`withBaseVersion`), and the
 * backend deletes only the items a push holds a version for, while the site left them
 * unchanged [Diego: "yes, apply it to pages too"].
 * A version banked for an item this copy never saw would therefore delete it. The map
 * returned is the WHOLE set this copy now holds, in every Section but `secrets`
 * (`siteItemsByKey`), and it replaces the one held before:
 *
 *   - an item the backend holds as we sent it → its new version;
 *   - an item it holds as we sent it once cleaned to the rich-text vocabulary → its new version
 *     too: what a backend that cleans at write removed is not someone else's content
 *     (`cleanedRecord`). ⛔ Until 2026-10-18 it was, so a push with a link the store removed
 *     said the section had changed on the backend, and kept the version for what was sent;
 *   - an item we sent that it kept for someone else → the version we held, for OUR content;
 *   - an item it holds that we did not send → the version we held, if we had seen it, and
 *     none if we had not (a unit of it is `foreign`);
 *   - an item we sent that it no longer holds → the version we held: the site removed it, and
 *     our files still have it (a unit of it is `removed`);
 *   - an item we held, and did not send, that it no longer holds → none: the push deleted it.
 *
 * ⭐ An item is found in the backend's copy BY ITS `$uuid`, wherever it sits there (`pairedPaths`). A push
 * can land a developer's words on a page and leave it where the site's owner moved it, so the two copies
 * have it at different paths. ⛔ Until 2026-12-28 units were paired by path: a page renamed in the app kept
 * none of its sections' new versions here, and a second push of one was refused as changed by both.
 *
 * ⭐ ONLY A PULL TAKES THE SITE'S CHANGES INTO THE FILES, so an answer is never read as if it had
 * [Diego, 2026-11-12: a removal in the app is the owner's edit]. Two ways it was, until 2026-12-28, and
 * both undid the owner's work on the SECOND push, exit 0 (measured on a local backend, with the released
 * CLI, by push and by publish):
 *
 *   - ⛔ a page, a section or a query the site had removed lost its version here and its `$uuid` in
 *     `sync.json`, so the next push sent the files' copy as a new one, and it came back;
 *   - ⛔ a unit was compared on the keys our file sends, so what the app ADDED to one went unseen: the
 *     draft switch of a page, an option on a section with none. Its version was banked as ours, and the
 *     next push read as "only you changed it", and took the addition out. So an item this push stated as
 *     it was at the last sync (`unchanged`) is ours only while its version is the one we held, or while
 *     the site's copy says nothing more than we sent.
 *
 * ⭐ That last case is a push's own doing. The files say a little more than the app does of what a pull has just
 * taken: a section pasted in the app has no name there, and a push gives it the one its file has. ⛔ Until
 * 2026-12-29 that was read as someone else's change: the push said so, kept the version from before, and the
 * developer's next edit of the section was refused as changed on both sides.
 *
 * ⛔ Until then only units were compared, and every other item's version was banked as
 * the backend returned it — harmless only while none of them was ever sent.
 *
 * A service is compared by its switch and its whole `config` (`sameServiceRow`), every
 * other item on the keys we sent (`writtenAsSent`), as sent or as cleaned.
 *
 * With either document missing there is nothing to compare, and with no versions
 * returned (an older backend) nothing to bank: `itemVersions` is null, and the versions
 * held stay as they were. The contract is that `finalized[].document` is always there.
 *
 * @param {object} p
 * @param {object|null} p.sent - the site-content document this push sent
 * @param {object|null} p.written - the backend's post-write copy of it
 * @param {string|null} [p.version] - the entity's post-write version
 * @param {Object<string,string>|null} [p.itemVersions] - the post-write version of every item
 * @param {Object<string,string>} [p.held] - the versions this copy held before the push
 * @param {Set<string>|null} [p.unchanged] - the items this push stated as this copy last synced them,
 *   by key (`statedAsLastSynced`)
 * @returns {{ version: string|null, itemVersions: Object<string,string>|null,
 *   held: string[], kept: string[], foreign: string[], removed: string[] }} `version`: the entity's, or
 *   null where the site has something this copy lacks; `itemVersions`: the versions
 *   this copy now holds, or null to leave them as they were; `held`: units the backend
 *   holds as we sent them; `kept`: units it kept someone else's content for;
 *   `foreign`: units it holds that we did not send; `removed`: units we sent that the site no
 *   longer holds. All paths, ours but for `foreign`.
 */
export function heldTokens({ sent, written, version = null, itemVersions = null, held: before = {}, unchanged = null }) {
  if (!sent || !written) return { version, itemVersions: null, held: [], kept: [], foreign: [], removed: [] }
  const prior = before && typeof before === 'object' ? before : {}
  const ours = siteItemsByKey(sent)
  const theirs = siteItemsByKey(written)
  const paths = pairedPaths(sent, written)
  const same = (key, a, b) =>
    key.startsWith('services:') ? sameServiceRow(a, b) : writtenAsSent(a, b) || writtenAsSent(cleanedRecord(a), b)
  const held = []
  const kept = []
  const foreign = []
  const items = {}
  for (const [theirKey, item] of theirs) {
    if (!item.uuid) continue
    const there = theirKey.startsWith('unit:') ? theirKey.slice('unit:'.length) : null
    const unit = there === null ? null : paths.get(there)
    const key = there === null ? theirKey : `unit:${unit}`
    const mine = ours.get(key)
    const now = itemVersions?.[item.uuid]
    const changedThere = Boolean(
      unchanged?.has(key) && prior[item.uuid] && now && now !== prior[item.uuid] && !(mine && writtenOnlyAsSent(mine.record, item.record))
    )
    if (mine && !changedThere && same(key, mine.record, item.record)) {
      if (unit) held.push(unit)
      const token = itemVersions?.[item.uuid] ?? prior[item.uuid]
      if (token) items[item.uuid] = token
      continue
    }
    if (there !== null) (mine ? kept : foreign).push(mine ? unit : there)
    if (prior[item.uuid]) items[item.uuid] = prior[item.uuid]
  }
  // By `$uuid`, since a page renamed or moved there is under another key and still held.
  const there = new Set([...theirs.values()].map((item) => item.uuid))
  const removed = []
  for (const [key, { uuid }] of ours) {
    if (!uuid || there.has(uuid)) continue
    if (prior[uuid]) items[uuid] = prior[uuid]
    if (key.startsWith('unit:')) removed.push(key.slice('unit:'.length))
  }
  // The site's own version says "this copy holds all of it", each page and section where the site has it
  // included. ⛔ Until 2026-12-28 it was banked over a unit kept for someone else, and outside git
  // `uniweb status` then said nothing had changed there.
  const behind = kept.length > 0 || movesBetween(arrangementOf(sent), arrangementOf(written)).length > 0
  return {
    version: foreign.length || removed.length || (itemVersions && behind) ? null : version,
    itemVersions: itemVersions ? items : null,
    held: held.sort(),
    kept: kept.sort(),
    foreign: foreign.sort(),
    removed: removed.sort()
  }
}

/**
 * The items a document states as this copy last synced them, by key (`siteItemsByKey`): each hashed as
 * `unitBases` holds it. One with no base is not among them — it is new, or was never banked.
 *
 * @param {object|null} doc - the site-content document a push sends
 * @param {{ local: object, items: object }} bases - `readUnitBases`, before the push re-bases them
 * @returns {Set<string>}
 */
export function statedAsLastSynced(doc, bases) {
  const out = new Set()
  if (!doc) return out
  for (const [path, hash] of Object.entries(computeUnitHashes(doc))) if (bases.local[path] === hash) out.add(`unit:${path}`)
  for (const [key, hash] of Object.entries(itemHashes(doc))) if (bases.items[key] === hash) out.add(key)
  return out
}

/**
 * The document a push sent, as the backend took it: each item it created with the `$uuid` it was given,
 * found where it was sent (`pairedPaths`). A copy; with no answer, the document as sent.
 */
function withIdentity(sent, written) {
  const stated = structuredClone(sent)
  if (!written) return stated
  const uuids = collectUnitUuids(written)
  const ours = {}
  for (const [there, path] of pairedPaths(sent, written)) if (uuids[there]) ours[path] = uuids[there]
  stampUnitUuids(stated, ours)
  return stated
}

/**
 * What the site has elsewhere than the push stated it, in words: once a push has landed, each is a page
 * or a section someone moved there and the push left alone.
 */
function movedApart(stated, written, { label }) {
  if (!stated || !written) return []
  const moves = movesBetween(arrangementOf(stated), arrangementOf(written))
  return describeMoves(nameMoves(moves, unitNames(stated, written)), { label })
}

/**
 * The versions a pull leaves this copy holding: one for every site-content item the
 * pulled document carries, in every Section but `secrets` (`siteItemsByKey`) — the
 * whole set, replacing what was held. A pull is how a copy sees the site, so an item
 * the site no longer has is forgotten, and the next push does not send its version.
 *
 * @param {object|null} doc - the pulled site-content document
 * @param {Object<string,string>|null} itemVersions - the pull manifest's `item_versions`
 * @returns {Object<string,string>|null} null when there is nothing to bank (no document, or
 *   an older backend that sends no item versions)
 */
export function pulledItemVersions(doc, itemVersions) {
  if (!doc || !itemVersions || typeof itemVersions !== 'object') return null
  const out = {}
  for (const { uuid } of siteItemsByKey(doc).values()) {
    if (uuid && typeof itemVersions[uuid] === 'string') out[uuid] = itemVersions[uuid]
  }
  return out
}

// The files a unit projects to, under the site's own roots — `site.yml::paths` can
// relocate `pages` and `layout`. `site.yml` stands for the `info` unit, which projects
// to three files.
//
// ⭐ A section unit's path names it by its id (`pages/about/about.md`), and the author's
// file may carry an ordering prefix or a child mark (`1-about.md`, `@about.md`), which a
// pull writes back into in place. So the unit is looked up as a pull finds it
// (`existingSectionFile`). ⛔ Until 2026-10-07 the id path was taken as the file, which
// names nothing for a numbered section (measured on the starter's `1-welcome.md`).
export function unitFilesOf(siteDir, unitPath) {
  if (unitPath === 'site.yml') return ['site.yml', 'theme.yml', 'head.html']
  let paths = {}
  try {
    paths = yaml.load(readFileSync(join(siteDir, 'site.yml'), 'utf8'))?.paths || {}
  } catch {
    /* no or unreadable site.yml — the defaults are right */
  }
  // A layout unit names its layout and area (`footer.md`, `default/header/1-alert.md`); the author may
  // keep it as `default/footer.md` or `default/header/0-alert.md`, where a pull writes it back
  // (`layoutUnitFile`). ⛔ Until 2026-10-08 it was looked up beside the unit's own path only.
  if (unitPath.startsWith('layout/')) {
    const base = join(siteDir, paths.layout || 'layout')
    return [relative(siteDir, layoutUnitFile(base, unitPath.slice('layout/'.length)))]
  }
  if (unitPath.startsWith('pages/')) {
    const rel = `${paths.pages || 'pages'}${unitPath.slice('pages'.length)}`
    if (!rel.endsWith('.md') || existsSync(join(siteDir, rel))) return [rel]
    const id = basename(rel, '.md')
    const found = existingSectionFile(join(siteDir, dirname(rel)), id, id, { child: true })
    return [found ? relative(siteDir, found) : rel]
  }
  return []
}

/** Unit paths → the files the author keeps them in, as a pull writes them back. */
export function filesOfUnits(siteDir, units) {
  return units.map((u) => (u === 'site.yml' ? 'site.yml' : unitFilesOf(siteDir, u)[0] ?? u))
}

// How many files a push names before it says how many more.
const MOVED_SHOWN = 12
// How many changed media files one of those lines names.
const MEDIA_SHOWN = 3

/** Which of the moved media (ref → address) a part of the document holds, as a phrase, or null. */
function mediaNamedIn(part, moved) {
  const text = JSON.stringify(part)
  const names = Object.entries(moved)
    .filter(([, address]) => text.includes(address))
    .map(([ref]) => basename(ref))
    .sort()
  if (!names.length) return null
  if (names.length === 1) return `${names[0]} changed`
  if (names.length > MEDIA_SHOWN) {
    return `${names.slice(0, MEDIA_SHOWN - 1).join(', ')} and ${names.length - MEDIA_SHOWN + 1} more changed`
  }
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)} changed`
}

/**
 * What a site-content push moved, file by file. The lane sends one entity, the site's whole
 * document, so the backend's `changed` flag counts to 1 however much moved. ⛔ Until 2026-11-01
 * that was all it said, and a publish of the hero and ten pages read `site-content: 1 changed`.
 *
 * ⭐ A file can be listed with nothing changed in it, because a push sends the DELIVERED document
 * (`readAppliedInjections`). A media file's serve address changes with the file, so a replaced
 * picture moves every unit that shows it, and a released foundation moves `site.yml`, through the
 * version it pins. Those lines say so, or someone checking git finds no change and no reason.
 *
 * @param {string} siteDir
 * @param {object} sent - the document this push sent
 * @param {Record<string,string>} base - each unit's hash at the last sync (`readUnitBases().local`)
 * @param {{ before?: object, now?: object }} [opts] - what the last push and this one applied to
 *   the document (`readAppliedInjections`, `pkg.applied`)
 * @returns {string[]} the lines to print
 */
export function describeContentMoved(siteDir, sent, base, { before = {}, now = {} } = {}) {
  // Nothing to compare with, so the backend's word is all there is.
  if (!Object.keys(base).length) return ['site-content: changed']
  const hashes = computeUnitHashes(sent)
  const units = Object.keys(hashes)
  const records = collectSiteUnits(sent)
  const moved = units.filter((u) => u in base && base[u] !== hashes[u])

  const addressWas = before.assetRewrite || {}
  const media = Object.fromEntries(
    Object.entries(now.assetRewrite || {}).filter(([ref, address]) => addressWas[ref] && addressWas[ref] !== address)
  )
  const pinWas = before.injectInfo?.foundation
  const pin = now.injectInfo?.foundation
  const aboutTheSite = [
    pinWas && pin && pin !== pinWas ? `foundation now ${pin}` : null,
    // `settings` is no unit, and what it names is written in site.yml, as `seo.image`.
    mediaNamedIn([sent.info, sent.settings], media)
  ].filter(Boolean)
  if (aboutTheSite.length && !moved.includes('site.yml')) moved.push('site.yml')

  const files = [
    ...filesOfUnits(siteDir, moved).map((f, i) => {
      const why = moved[i] === 'site.yml' ? aboutTheSite : [mediaNamedIn(records.get(moved[i]), media)].filter(Boolean)
      return why.length ? `${f} (${why.join(', ')})` : f
    }),
    ...filesOfUnits(siteDir, units.filter((u) => !(u in base))).map((f) => `${f} (new)`),
    ...filesOfUnits(siteDir, Object.keys(base).filter((u) => !(u in hashes))).map((f) => `${f} (removed)`)
  ].sort()
  // The document moved and no unit did: what moved is outside the pages (`contentChanges`).
  if (!files.length) return ["site-content: the site's settings changed, in a file such as site.yml, theme.yml or queries.yml"]
  return [
    `site-content: ${files.length} file${files.length === 1 ? '' : 's'} changed`,
    ...files.slice(0, MOVED_SHOWN).map((f) => `  ${f}`),
    ...(files.length > MOVED_SHOWN ? [`  … and ${files.length - MOVED_SHOWN} more`] : [])
  ]
}

// Pull the finalized entities out of the restore response. The backend returns
// `{ report: { finalized: [ { index, uuid, changed, document }, … ] } }` — each entry
// carries its position in the SUBMITTED sequence (`index`, the correlation key — `$id`
// is not echoed), the minted entity `uuid`, a `changed` flag, and the full `document`
// (verbatim stored content with every `$uuid` filled in). A couple of shapes are
// tolerated; only entries with a valid `index` + `uuid` are usable.
export function extractFinalized(payload) {
  const list = Array.isArray(payload?.report?.finalized)
    ? payload.report.finalized
    : Array.isArray(payload?.finalized)
      ? payload.finalized
      : Array.isArray(payload)
        ? payload
        : null
  if (!list) return null
  return list
    .map((d) => ({
      index: d?.index,
      uuid: d?.uuid ?? d?.document?.$uuid ?? null,
      changed: d?.changed,
      // Post-write optimistic-concurrency token, read back from the stored row.
      // Do not branch on `changed`: the backend pins "zero-write ⇒ version unmoved"
      // with a test, so a no-op resubmit returns the value we already hold. ⛔ But a
      // site-content push banks it only while the stored document holds nothing we
      // don't — see `heldTokens`, and what banking it unconditionally deleted.
      version: typeof d?.version === 'string' ? d.version : null,
      // Per-item post-write tokens, `{ recordUuid: <opaque> }` (backend `d7e46335`).
      // Same map shape and same key name the PULL manifest entry stamps, deliberately
      // — one kind of value, cached from whichever lane last handed it over, echoed
      // as `item_base_versions`. Absent on an older backend ⇒ null ⇒ the cached
      // tokens are left alone and gating degrades to the entity grain.
      itemVersions:
        d?.item_versions && typeof d.item_versions === 'object'
          ? d.item_versions
          : null,
      document: d?.document ?? null,
      // What a backend that cleans rich text at write removed from what was sent, each
      // `{ $uuid, field, path, rule }` — the key absent when nothing was (`uwx/cleaned.js`).
      ...(Array.isArray(d?.cleaned) && d.cleaned.length ? { cleaned: d.cleaned } : {})
    }))
    .filter((e) => Number.isInteger(e.index) && e.uuid)
}

// Pull the minted site-content uuid out of a CREATE response. The exact shape is an
// open backend item, so the extractor is deliberately tolerant of a bare
// `{ siteContentUuid }` / `{ $uuid }` / `{ uuid }`, or the same `report.finalized[]`
// envelope the update/folder lanes return (the site entity is submitted alone, so its
// minted uuid is the first finalized entry). Returns null if none is present.
export function extractMintedSiteUuid(payload) {
  // `POST /dev/site` (the empty-site create, which no command makes since 2026-11-09) answered
  // with the snake_case spelling;
  // the content-lane CREATE has historically used the others. Both are the same
  // identity — the uuid `/dev/site/content/pull/{uuid}` accepts.
  if (typeof payload?.site_content_uuid === 'string')
    return payload.site_content_uuid
  if (typeof payload?.siteContentUuid === 'string')
    return payload.siteContentUuid
  if (typeof payload?.$uuid === 'string') return payload.$uuid
  if (typeof payload?.uuid === 'string') return payload.uuid
  const finalized = extractFinalized(payload)
  if (finalized && finalized.length) {
    const site = finalized.find((f) => f.index === 0) || finalized[0]
    return site?.uuid ?? null
  }
  return null
}

// One-line summary from the authoritative per-entity `changed` flag (`false` = a true
// no-op). Falls back silently when the backend omits it.
function changedSummary(finalized) {
  const changed = finalized.filter((f) => f.changed === true).length
  const unchanged = finalized.filter((f) => f.changed === false).length
  const parts = []
  if (changed) parts.push(`${changed} changed`)
  if (unchanged) parts.push(`${unchanged} unchanged`)
  return parts.length ? parts.join(', ') : null
}

// Resolve a Model NOT defined by the local foundation by reading its declaration (the
// `@uniweb/data-schema` form) from the backend via the client. Cached per run; HTTP
// 404 → null (the emitter then says to register the foundation that defines it). The bearer is acquired lazily
// by the client, so a fully-local sync never authenticates.
//
// `offline` (set for `-o` / `--dry-run`, and for `status`) never touches the backend — an
// offline emit must never authenticate. It answers with the Models a push or a pull KEPT for
// this backend (`keptModels`), or null. ⭐ With `siteDir`, an online read keeps each Model it
// reads, per backend — so a clone, whose foundation is not in the project to declare them, can
// still compare offline. ⛔ Until 2026-09-26 nothing was kept, and `uniweb status` in a clone
// could not resolve a Model ("… could not be resolved").
//
// The resolver carries `offline`, so the emitter's "could not be resolved" says this run
// never asked the backend instead of saying the backend has no such Model
// (`@uniweb/build`'s `uwx/records.js::unresolvedExplicit`).
export function makeModelResolver({ client, offline = false, siteDir = null, backend = null }) {
  const origin = backend ?? client?.origin ?? null
  const kept = siteDir && origin ? keptModels(siteDir, origin) : {}
  const cache = new Map()
  const resolve = async (modelName) => {
    if (cache.has(modelName)) return cache.get(modelName)
    let decl
    if (offline) {
      decl = kept[modelName] ?? null
    } else {
      decl = await client.readDataSchema(modelName)
      if (decl && siteDir && origin) keepModels(siteDir, origin, { [modelName]: decl })
    }
    cache.set(modelName, decl)
    return decl
  }
  resolve.offline = Boolean(offline)
  return resolve
}

/**
 * The Models a push or a pull read from this backend, by name — kept in `.uniweb/backend-cache.json`
 * so an offline emit resolves what an online one did. Regenerable: losing them costs `status` its
 * comparison until the next push or pull, never a wrong answer.
 */
export function keptModels(siteDir, backend) {
  const models = readSyncCacheFile(siteDir, backend).models
  return models && typeof models === 'object' ? models : {}
}

/** Keep Models read from this backend, beside the ones already kept. */
export function keepModels(siteDir, backend, models) {
  if (!models || !Object.keys(models).length) return
  updateSyncCache(siteDir, backend, { models: { ...keptModels(siteDir, backend), ...models } })
}

// `.uniweb/backend-cache.json` — what a backend had and what we last sent it, so the
// next transfer can skip work. Gitignored, per clone, safe to delete.
//
// ⭐ **Everything here is regenerable and losing it never produces a WRONG result** —
// only a slower transfer or a round trip. That is the membership test; anything
// failing it belongs in `sync.json` (which is where the uuid maps went on
// 2026-09-20 — see `readItemUuids` below). ⚠️ One exception since 2026-10-07, and it
// is said where it lives: the item versions are what lets a push delete, so without
// them a dropped page is kept until the next pull (`readItemBaseVersions`).
//
// ⚠️ It was `sync-cache.json` and its header called it "a pure wire-efficiency
// cache — NOT identity, the minted `$uuid` lives in the source files". That was
// true of `hashes`, which it was written for, and the uuid maps were added later
// under the same sentence without anyone revisiting it. They were backend-minted
// identity in a cache, and the `queryUuids` docblock one screen below said so.
//
// ⛔ **Keyed by backend ORIGIN.** Every map describes ONE backend: hashes are what we
// last sent *to it*, base versions are the versions *it* had. Shared across backends
// they report every entity as changed against the second one.
function backendCachePath(siteDir) {
  return join(siteDir, '.uniweb', 'backend-cache.json')
}
function readCacheFile(siteDir) {
  try {
    const obj = JSON.parse(readFileSync(backendCachePath(siteDir), 'utf8'))
    return obj && typeof obj === 'object' && obj.backends ? obj : { backends: {} }
  } catch {
    return { backends: {} } // missing / unreadable → treat everything as changed
  }
}
const cacheKeyFor = (backend) => normalizeBackendOrigin(backend) || ''
function readSyncCacheFile(siteDir, backend) {
  const key = cacheKeyFor(backend)
  if (!key) return {}
  const section = readCacheFile(siteDir).backends[key]
  return section && typeof section === 'object' ? section : {}
}
// The cache holds several maps written on DIFFERENT events — content hashes and the
// injections that produced them on a successful push, base versions on push AND
// pull, unit hashes on push and pull — so every writer must preserve the ones it
// isn't touching. One merge point rather than a hand-rolled preserve per writer,
// because getting that wrong silently disarms whichever map got clobbered.
function updateSyncCache(siteDir, backend, patch) {
  const key = cacheKeyFor(backend)
  // ⛔ No backend, no cache. Writing under a blank key would pool every backend's
  // state into one section, which is the bug this keying exists to remove.
  if (!key) return
  const p = backendCachePath(siteDir)
  mkdirSync(dirname(p), { recursive: true })
  const file = readCacheFile(siteDir)
  file.backends[key] = { ...(file.backends[key] || {}), ...patch }
  const sorted = {}
  for (const k of Object.keys(file.backends).sort()) sorted[k] = file.backends[k]
  writeFileSync(p, JSON.stringify({ version: 1, backends: sorted }, null, 2) + '\n')
}
/**
 * Remove ONE backend's section from `.uniweb/backend-cache.json`. Every other
 * backend's section is untouched — which is the point of keying by origin.
 *
 * @returns {boolean} whether a section was removed
 */
export function forgetBackendCache(siteDir, backend) {
  const key = cacheKeyFor(backend)
  if (!key) return false
  const file = readCacheFile(siteDir)
  if (!file.backends[key]) return false
  delete file.backends[key]
  const p = backendCachePath(siteDir)
  // The last section gone ⇒ the file goes, as `sync.json` does in the same case.
  if (!Object.keys(file.backends).length) {
    unlinkSync(p)
    return true
  }
  const sorted = {}
  for (const k of Object.keys(file.backends).sort()) sorted[k] = file.backends[k]
  writeFileSync(p, JSON.stringify({ version: 1, backends: sorted }, null, 2) + '\n')
  return true
}

/**
 * Delete `.uniweb/backend-cache.json` outright — `uniweb forget --all`. Every section
 * describes a site the COPY does not own; the file is regenerable by definition.
 *
 * @returns {boolean} whether there was a file to remove
 */
export function forgetAllBackendCaches(siteDir) {
  const p = backendCachePath(siteDir)
  if (!existsSync(p)) return false
  unlinkSync(p)
  return true
}

const readMap = (siteDir, backend, key) => {
  const v = readSyncCacheFile(siteDir, backend)[key]
  return v && typeof v === 'object' ? v : {}
}

/**
 * Drop every cache map that describes a BACKEND site, when this clone is bound to
 * none. Returns the names dropped (empty when there was nothing to do).
 *
 * Five maps are keyed by *unit path* — item uuids (`sync.json`'s `items`) and, in
 * `.uniweb/backend-cache.json`, content hashes, the injections those hashes were
 * taken over, entity base versions and unit bases — and a unit path (`site.yml`,
 * `pages/about/about.md`) is the same string for every site. So nothing in them
 * self-invalidates when the site's uuid goes away: they keep describing the site
 * this folder used to be.
 *
 * Which was a state we ACTIVELY TOLD PEOPLE TO ENTER. Until 2026-09-21 the 404
 * guidance on a uuid-bound lane said to clear `$uuid` to re-publish as a new site —
 * the documented recovery after a site is deleted in the app. Following it left the
 * stale maps in place, and the next publish failed two ways:
 *
 *   - **item uuids** — the new site's document carried the OLD site's item
 *     identities, and the backend correctly refused: *"item uuid … is already
 *     stored on entity 156 — item uuids are globally unique; cross-entity move is
 *     not supported"*. A raw 400 for following our own advice.
 *   - **content hashes** — worse, because it is silent. Send-only-changed would
 *     skip every entity whose content had not changed since the OLD site's last
 *     push, so the NEW site would come up **missing exactly the content that did
 *     not change** — a partial site, published successfully, with nothing to
 *     indicate it.
 *
 * The guidance is `uniweb forget --server <url>` now, which removes the uuid and the
 * maps together, so following it no longer leads here.
 *
 * Call this BEFORE the site is created (`createSiteFromItsContent`), which mints a uuid and
 * would otherwise make the clone look bound before the check runs.
 */
/**
 * Drop the five remote-derived maps unconditionally, stamping the site they now
 * describe (or clearing the stamp when there is none). Shared by the pre-flight
 * guard and the `item_uuid_conflict` recovery — the guard decides WHETHER, this
 * decides WHAT, and they must not drift.
 */
export function clearRemoteSyncState(siteDir, backend, siteUuid = null) {
  const prior = readSyncCacheFile(siteDir, backend)
  const dropped = ['hashes', 'baseVersions', 'unitBases', 'applied'].filter(
    (k) => prior[k] && Object.keys(prior[k]).length
  )
  updateSyncCache(siteDir, backend, {
    hashes: {},
    baseVersions: {},
    unitBases: {},
    // Remote-derived like the rest, and doubly so: it holds the OLD site's asset
    // serve URLs. Surviving the drop, it would rewrite the new site's media to
    // bytes owned by the site this folder used to be.
    applied: {},
    folderUuid: null,
    heldEntries: [],
    siteUuid: siteUuid || null
  })
  // ⛔ THE IDENTITY MAPS ARE CLEARED WITH THE REST, and must be. They live in
  // `sync.json` now rather than the cache, but they describe the same dead site:
  // leaving them behind is what makes the backend refuse — "item uuid … is already
  // stored on entity N; cross-entity move is not supported" — on the very next push.
  // Two files, one invalidation.
  const identity = clearBackendSections(siteDir, backend, [
    'items',
    'queries',
    'folders'
  ])
  // Reported under the names the cache used, so the message a user sees is the same
  // one it always was.
  const NAMED = { items: 'itemUuids', queries: 'queryUuids', folders: 'folderItemUuids' }
  return [...dropped, ...identity.map((k) => NAMED[k])]
}

export function clearRemoteSyncStateIfUnbound(siteDir, backend) {
  // ⭐ "Bound" is a question about THIS backend: the identity is `sync.json`'s, keyed
  // by origin. A project bound on one backend and not another is an ordinary state
  // now, not a contradiction — which is why the stamp below still earns its keep even
  // though cross-backend confusion became unrepresentable. What it still catches is a
  // site DELETED on this backend and re-created: same origin, new uuid.
  const current = readBackendState(siteDir, backend).site?.uuid || null

  const prior = readSyncCacheFile(siteDir, backend)
  // ⛔ TWO FILES, ONE QUESTION. The cache holds the speed-ups and `sync.json` holds
  // the identity maps, but "is any of this describing a site this clone is not
  // working with?" is asked of BOTH — a clone whose only stale state is identity is
  // exactly the one the backend refuses on the next push.
  const identityPrior = {
    itemUuids: readItemUuids(siteDir, backend),
    queryUuids: readQueryUuids(siteDir, backend),
    folderItemUuids: readFolderItemUuids(siteDir, backend)
  }
  const REMOTE_MAPS = [
    'itemUuids',
    'hashes',
    'baseVersions',
    'unitBases',
    'applied'
  ]
  const lookup = { ...prior, ...identityPrior }
  const populated = REMOTE_MAPS.filter(
    (k) => lookup[k] && Object.keys(lookup[k]).length
  )
  if (!populated.length) {
    // Nothing to invalidate, but still stamp identity so a LATER divergence is
    // detectable. A cache that never records its site can only be checked by the
    // unbound rule, which misses the bound-but-wrong case below.
    if (current && prior.siteUuid !== current) {
      updateSyncCache(siteDir, backend, { siteUuid: current })
    }
    return []
  }

  // Two ways the maps can describe a site this clone is not working with:
  //
  //   1. UNBOUND — no site uuid for this backend, so there is no backend site for any
  //      of it to be about. This was the state the old "clear `$uuid` to re-publish
  //      as a new site" recovery put you in; `uniweb forget` clears the maps with it.
  //   2. BOUND TO A DIFFERENT SITE — this backend's site uuid names one site and the
  //      cache was written for another. Reachable in one step: the create mints a uuid and
  //      writes it BEFORE the push, so a push that then fails leaves exactly this.
  //      Without the identity stamp it is invisible, and every later publish fails
  //      the same way with no path out but deleting `.uniweb/` by hand.
  //
  // A cache with NO `siteUuid` and a bound site is left alone: that is every
  // pre-existing clone, and assuming it matches is right far more often than
  // wiping it would be.
  const stale =
    !current || (prior.siteUuid && prior.siteUuid !== current) ? populated : []
  if (!stale.length) {
    if (current && prior.siteUuid !== current) {
      updateSyncCache(siteDir, backend, { siteUuid: current })
    }
    return []
  }

  clearRemoteSyncState(siteDir, backend, current)
  return stale
}

export function readSyncCache(siteDir, backend) {
  return readMap(siteDir, backend, 'hashes')
}

/**
 * The hash-affecting injections the emit that produced those hashes applied, in the
 * exact shape `emitSyncPackages` takes back as opts.
 *
 * ⛔ **Only the ones nothing else records.** `assetIds` is deliberately NOT banked
 * here even though the emit applies it: this backend's `assets` in `sync.json` is
 * COMMITTED project state holding exactly that map (local ref → `{id, ext}`), written
 * by the same push, and a gitignored second copy would be a second thing to
 * disagree — the reason that map itself holds a fingerprint of a serve URL and never
 * the URL. It also has the worse lifetime of the
 * two: `clearRemoteSyncState` wipes this cache, and the committed map correctly
 * survives. ⇒ Bank what a reader cannot re-derive; re-derive the rest.
 *
 * ⛔ Read this whenever you re-emit to COMPARE against `hashes`. A push hashes the
 * DELIVERED document — local `/images/x.png` rewritten to the backend serve URL it
 * just uploaded to, `info.foundation` replaced by the version-pinned ref — and banks
 * that. An offline re-emit produces the AUTHORED document, which is a different
 * document, so it matches nothing and every entity reads as changed forever. That is
 * not hypothetical: it is what `uniweb status` did on any site with one local image
 * (backend↔framework, 2026-08-19) — `push` said "1 entity unchanged" and
 * `status --json` said `changed: 1`, from the same cache, seconds apart.
 *
 * ⭐ What is left is what only a backend round-trip produces — an asset **serve URL**
 * and a released foundation version — and `status` is offline by design (measured at
 * zero HTTP requests, a property the cross-client flows rely on). ⚠️ Note the serve
 * URL is REPLAYED, never composed: we re-use the string the host handed us, which is
 * a different act from reconstructing one, and the distinction is the same one that
 * keeps the asset map in `sync.json` to ids and a fingerprint. An asset genuinely new to the site has no recorded
 * mapping and still reads as changed, which is correct.
 */
export function readAppliedInjections(siteDir, backend) {
  return readMap(siteDir, backend, 'applied')
}

/**
 * ⭐ THE REGISTERED FOUNDATION A CLONE KEEPS. A site whose foundation is a catalog ref has no build of
 * it in the project, and the section types' `data:` it declares are what type a query named for a
 * data key — `team:` read as `@acme/member` (`typed_by_data_key`). Read once from the backend,
 * through the site, and kept under `.uniweb/` (`@uniweb/build`'s `registered-foundation.js`), where
 * the build, the push and the pull read it; a registered version never changes, so a kept copy is
 * never read again.
 *
 * Null when the foundation is not a catalog ref, the site is not on this backend yet, or the read
 * fails: nothing is then typed by it — a pull writes such a query's schema out, and a push sends
 * what that says — so both go on.
 */
export async function ensureRegisteredFoundation({ client, siteDir, siteUuid, ref }) {
  if (!parseCatalogRef(ref)) return null
  const kept = readRegisteredFoundation(siteDir, ref)
  if (kept) return kept
  const reply = siteUuid ? await client.readRegisteredFoundation(siteUuid, ref) : null
  if (!reply) return null
  // ⛔ ONLY WHAT WE READ — the section types. The reply carries more than we asked for, a serve
  // location among it, and a serve location is decided at publish and read from the response that
  // carries it, never kept. Until 2026-09-26 the whole reply was kept.
  const sectionTypes = { schema: reply.schema }
  writeRegisteredFoundation(siteDir, ref, sectionTypes)
  return sectionTypes
}

// The Sections whose declared keys a push reads before it sends an optional one.
const DEPLOYMENT_FIELD_LISTS = ['queryFields', 'pageFields', 'settingsFields']

/**
 * The keys this deployment's `queries`, page and `settings` Sections declare, as it says so itself —
 * `GET /dev/config` → `siteContent.queryFields` / `pageFields` / `settingsFields` — so a push sends
 * an optional key only to a deployment that takes it (`typed_by_data_key`; `og_title` and
 * `og_description`): one that does not declare a key refuses a push carrying it. Offline — a dry
 * run, `--output` — the lists the last push to this backend banked, so the package is the one that
 * push would build.
 *
 * Only the lists in hand are returned, as emit options: with none, nothing optional is sent, which
 * every deployment accepts.
 */
export async function deploymentFields({ client, siteDir, offline = false }) {
  const source = offline
    ? readAppliedInjections(siteDir, client.origin)
    : (await client.discover())?.siteContent
  const out = {}
  for (const name of DEPLOYMENT_FIELD_LISTS) if (Array.isArray(source?.[name])) out[name] = source[name]
  return out
}

/**
 * Bank the content hashes and the injections that produced them. ⛔ ONE call, both
 * maps: they describe the same document, so writing either alone leaves the cache
 * self-inconsistent — and the failure is silent, since a hash never says which
 * document it is of. `applied` is written even when empty, so it can never be a
 * leftover from an earlier push describing hashes it no longer matches.
 *
 * `assetIds` is dropped rather than stored — see readAppliedInjections: it has a
 * committed source of truth in `sync.json` (this backend's `assets`), and the reader
 * re-derives it there.
 */
export function writeSyncCache(siteDir, backend, hashes, applied) {
  const { assetIds: _inSyncJson, ...bankable } = applied || {}
  updateSyncCache(siteDir, backend, { hashes, applied: bankable })
}

/**
 * The push gate's optimistic-concurrency tokens: `{ <backend-uuid>: <version> }`.
 *
 * Lives beside the content hashes because it is the same kind of thing — "the
 * backend state this clone last agreed with" — and is already per-entity, which
 * the per-lane `pull-cache.json` (two ETags) is not. Gitignored, per-clone,
 * deletable: losing it leaves the next write no base to claim, which a pull
 * resolves — never a wrong-but-plausible token.
 *
 * Fed from BOTH directions, which is what makes the gate usable: `pull` records
 * each manifest entry's top-level `version` (`readPullVersions`), and every
 * successful push records the post-write `finalized[].version` the backend returns.
 * Without the push half a second consecutive push would be stale by construction
 * and refused.
 *
 * ⛔ Until 2026-10-16 this said `pull` records the manifest's `extra.version`. There is
 * no `extra` on the wire in either direction — the token rides beside `sha256` — and
 * building against that name disarms the gate without an error.
 */
export function readBaseVersions(siteDir, backend) {
  return readMap(siteDir, backend, 'baseVersions')
}

/**
 * Per-ITEM staleness tokens: `{ <item $uuid>: <opaque version> }` — one for every item
 * of the site-content entity this copy has seen.
 *
 * The entity token gates the whole document, so a stale base on any one record
 * refuses the entire push — which fires on the common case of two people editing
 * different sections and teaches them to reach for `--force`. These gate per item
 * instead. Same contract as the entity token: opaque, cached, echoed, never parsed.
 *
 * ⭐ AND THEY ARE WHAT LETS A PUSH DELETE (2026-10-07): the backend deletes only the
 * items a push holds a version for, so every one held is sent, present or dropped
 * (`withBaseVersion`). Hence the set is REPLACED, never merged — by a pull
 * (`pulledItemVersions`) and by a push of the site-content lane (`heldTokens`) — and
 * holds only items this copy has seen. ⚠️ The one thing losing this cache now costs that
 * is not a round trip: until the next pull, a page or section the files dropped is kept
 * on the site rather than deleted, since there is no version to send for it.
 * ⛔ *It was merged until then, across both lanes, for a push that sent only units.*
 */
export function readItemBaseVersions(siteDir, backend) {
  return readMap(siteDir, backend, 'itemBaseVersions')
}
/**
 * Replace the item versions this copy holds — a push's (`heldTokens`) or a pull's
 * (`pulledItemVersions`) whole set. ⛔ Not a merge: an item that left the set must
 * leave the map, or its version is sent again and asks the backend to delete it.
 */
export function writeItemBaseVersions(siteDir, backend, versions) {
  if (!versions || typeof versions !== 'object') return
  updateSyncCache(siteDir, backend, { itemBaseVersions: { ...versions } })
}
/**
 * ⭐ WHAT A PULL HELD — `{ <unit path>: <hash> }`: each page or section the app changed in a way its
 * files cannot say, where the files keep it, with what they said there at the pull
 * (`@uniweb/build`'s `held-units.js`). A push leaves out each whose files still say it, so the backend
 * keeps the app's version — it deletes only an item a push holds a version for, and a pull banks none
 * for these (`agreedVersions`) — and stops on one whose files changed since. REPLACED by every pull that
 * takes the site's content, and empty when it held nothing. Per copy, like every map here: a copy
 * without it has no base either, and a push refuses it until a pull records both (`untakenBase`).
 */
export function readHeldUnits(siteDir, backend) {
  return readMap(siteDir, backend, 'heldUnits')
}
/**
 * Record what a pull held: its units as the files keep them (`heldUnits`), and the `$uuid` of every
 * item it held (`heldItems`), by which a push tells a held page in the backend's document, where the
 * app may keep it under another path, from a change of someone else's.
 */
export function writeHeldUnits(siteDir, backend, held, items = []) {
  updateSyncCache(siteDir, backend, { heldUnits: { ...(held || {}) }, heldItems: [...new Set(items)].sort() })
}
export function readHeldItems(siteDir, backend) {
  const items = readSyncCacheFile(siteDir, backend).heldItems
  return Array.isArray(items) ? items : []
}

/**
 * What a pull held, as the files it wrote into keep it (`heldUnitsOf`): each held item's unit, and
 * every unit below a held page, by path, with the hash the files give it — the files' document before
 * any media is rewritten, as a push compares it. Found by the identity this copy held BEFORE the pull
 * (`itemUuids`), so a page the app moved is found where the files still keep it. Offline.
 *
 * @param {string} siteDir - the files the pull wrote into: the stand-in, in a repository
 * @param {string} backend
 * @param {{ held: Iterable<string>, itemUuids?: object, declarations?: Map, fields?: object }} opts
 * @returns {Promise<Object<string,string>>}
 */
export async function heldUnitBaseline(siteDir, backend, { held = [], itemUuids = {}, declarations = null, fields = null } = {}) {
  const uuids = [...held]
  if (!uuids.length) return {}
  const pkg = await comparisonEmit(siteDir, { backend, sendAll: true, declarations, fields, heldUnits: {}, extra: { unitHashes: true, itemUuids } })
  return heldUnitsOf({ hashes: pkg.unitHashes || {}, uuids: pkg.unitUuids || {}, held: uuids })
}

// A held unit's page, by its route: `pages/guide/install/page.yml` and `pages/guide/install/install.md`
// are both `/guide/install`.
function heldRoute(path) {
  const dir = /\/(page|folder)\.yml$/.test(path) ? path.replace(/\/(page|folder)\.yml$/, '') : path.slice(0, path.lastIndexOf('/'))
  return `/${dir.replace(/^pages\/?/, '')}`
}

/**
 * ⭐ A PAGE A PULL HELD WHOSE FILES CHANGED SINCE STOPS A PUSH: the app's version and the file's would
 * both claim it, and the push cannot keep the one without dropping the other (`heldChanged`,
 * `@uniweb/build`'s `held-units.js`). Shared by push and publish. Returns whether it stopped.
 */
export function refuseChangedHeld(pkg, { error, note }) {
  const routes = [...new Set((pkg?.heldChanged || []).map(heldRoute))]
  if (!routes.length) return false
  error(`${routes.length} page(s) changed in the app in a way their files cannot say, and changed in their files since the pull:`)
  for (const route of routes) note(`  ${route}`)
  note('Undo one of the two: the app\'s change, then pull, or the file\'s. `--force` sends the files\' version over the app\'s.')
  return true
}

/** The pages a push left out because a pull held them, said — they stay as the app has them. */
export function noteHeldLeftOut(pkg, { note }) {
  const routes = [...new Set((pkg?.heldLeftOut || []).map(heldRoute))]
  if (!routes.length) return
  note(`Left out: ${routes.length} page(s) a pull held, which stay as the app has them — their files cannot say its change (\`uniweb pull\` names why):`)
  for (const route of routes) note(`  ${route}`)
}

export function mergeItemBaseVersions(siteDir, backend, versions) {
  if (!versions || !Object.keys(versions).length) return
  // ⛔ The read names the backend. Without it the read keyed nothing, came back `{}`,
  // and this "merge" replaced the map with the last response — dropping the token
  // `heldTokens` withholds for a unit the backend kept for someone else, and with it
  // the precondition that refuses the next push of that unit (2026-09-23).
  updateSyncCache(siteDir, backend, {
    itemBaseVersions: { ...readItemBaseVersions(siteDir, backend), ...versions }
  })
}
export function mergeBaseVersions(siteDir, backend, versions) {
  if (!versions || !Object.keys(versions).length) return
  updateSyncCache(siteDir, backend, {
    baseVersions: { ...readBaseVersions(siteDir, backend), ...versions }
  })
}

/**
 * ⛔ A PUSH NEVER SENDS A FILE IN CONFLICT. Where git marks a file under the site unmerged — a
 * merge stopped on it, or uncommitted work a merge could not put back — the file holds markers,
 * and a push hands them to every author editing the site, then to its visitors once published.
 * Refused whatever the flags: `--force` overwrites the backend's changes, it never sends
 * markers. Returns the refusal, or null.
 *
 * ⛔ Until 2026-10-17 nothing checked it: a pull whose stash could not be put back exited 0,
 * and the push after it sent the markers [flows, measured against a real backend, 1.8.0].
 */
export function unsettledFiles(siteDir) {
  const repo = repoOf(siteDir)
  if (!repo) return null
  const paths = unmergedPaths(repo).filter((p) => !repo.prefix || p.startsWith(repo.prefix))
  if (!paths.length) return null
  return {
    headline: `Not pushed — ${paths.length} file(s) here are in conflict:`,
    lines: [
      ...paths.slice(0, 12).map((p) => `  ${p}`),
      ...(paths.length > 12 ? [`  … and ${paths.length - 12} more`] : []),
      'Settle each one and `git add` it, then push.'
    ]
  }
}

/**
 * Why a gated push must not go — or null when it may.
 *
 * ⛔ A PUSH CLAIMS A BASE ONLY WHILE ITS FILES HOLD IT. The versions it sends say "my content
 * descends from the backend's at these versions". In a repository they describe one commit,
 * the sync point this copy's last pull merged or its last push was made from
 * (`utils/sync-point.js`), and they are true of the files only while HEAD's history holds
 * it: a merge abandoned or a branch reset, and the push would put back what the backend's
 * newer content replaced.
 *
 * ⛔ AND A SITE THE BACKEND HAS, PUSHED WITH NO VERSIONS AT ALL, GOES OVER WHATEVER CHANGED
 * THERE — an entry without a token falls back to the `collision` policy, which the client
 * sends as `force`. Until 2026-10-17 that was a fresh clone's first push, or any copy whose
 * cache was gone.
 *
 * A push that creates the site has nothing to be stale against.
 *
 * @returns {null | { headline: string, lines: string[] }}
 */
export function untakenBase(siteDir, backend) {
  if (!readBackendState(siteDir, backend).site?.uuid) return null
  const held = Object.keys(readBaseVersions(siteDir, backend)).length > 0
  const repo = repoOf(siteDir)
  if (repo?.head) {
    const point = readSyncPoint(siteDir, backend)
    if (held && point && isAncestor(repo, point)) return null
    // A pull's merge waiting for its commit is not one abandoned: say which.
    if (held && point && mergeInProgress(repo)) {
      return {
        headline: 'Not pushed — a merge is in progress here.',
        lines: ['Finish it (`git commit`), then push — or abandon it (`git merge --abort`) and pull again.']
      }
    }
    return {
      headline: "Not pushed — your branch does not hold the backend content this copy last took.",
      // Never taken here — a fresh copy, or one brought from another repository — not lost.
      ...(point && held ? {} : { never: true }),
      lines: [
        point && held
          ? 'The pull or push it came from is not in your history — a merge abandoned, or the branch moved.'
          : 'This copy has not taken the site from this backend yet.',
        "Run `uniweb pull` to merge the backend's content with yours, then push.",
        'To push over it regardless, re-run with --force (this discards changes made there).'
      ]
    }
  }
  if (held) return null
  return {
    headline: 'Not pushed — this copy holds no record of the backend content it last took.',
    lines: [
      'A push now would go over whatever changed there.',
      "`uniweb pull` takes the backend's version over your files here, outside git; under git a pull merges instead.",
      'To push over it regardless, re-run with --force (this discards changes made there).'
    ]
  }
}

/**
 * A push that finds nothing to send has learned that the backend holds what this commit
 * sends — so the commit is a sync point, as the one a push is made from is
 * (`pushSyncPackages`). Kept only where HEAD holds the site's content as the files do: with
 * a change under the roots not committed, HEAD is not what was compared, and a base the
 * backend's content does not descend from would read a committed change the backend lacks
 * as its removal. Returns the commit kept, or null.
 *
 * ⛔ Until 2026-10-17 it kept nothing, so a paragraph re-wrapped and committed — which a push
 * calls "nothing to push", a plain newline being a space — was merged on the next pull from
 * the commit before it, and conflicted with an author's words typed into it since.
 */
export function holdUnchangedPush(siteDir, backend) {
  const repo = repoOf(siteDir)
  if (!repo?.head || !readBackendState(siteDir, backend).site?.uuid) return null
  if (!contentCommitted(repo, sentRoots(siteDir))) return null
  writeSyncPoint(siteDir, backend, repo.head)
  return repo.head
}

// What a push sends from the files — the site's content, its media (`public/`) and the mounted folders
// its repository holds — is `utils/site-roots.js`'s to say; re-exported for the readers that ask here.
export { sentRoots }

/**
 * ⛔ IN A REPOSITORY, A PUSH SENDS WHAT IS COMMITTED. The commit a push is made from is where
 * the next pull merges from — this copy's, and every copy the backend names it to — so what
 * the push sends must be what that commit holds. Returns the refusal, or null: outside a
 * repository nothing is kept to merge from.
 *
 * ⭐ A page folder mounted from elsewhere in the same repository (`paths: { pages/<segment> }`) is
 * one of `sentRoots`, so it is held to its commits like the site's pages. ⛔ Until 2026-11-04 no
 * mount was: its uncommitted edits went out with the push, which named HEAD (measured that day).
 * A mount that is a repository of its own is held to its commits by `mounts-before-sending.js`.
 *
 * ⛔ Until 2026-10-18 a push sent uncommitted edits on top of HEAD and recorded HEAD. Measured
 * against a real backend: an edit pushed that way and undone before the next pull came back
 * with it — exit 0, no conflict, reported as the backend's change. Every such push also had
 * the next pull commit those edits as the backend's, and conflict with one changed again.
 */
export function uncommittedContent(siteDir, { verb = 'push' } = {}) {
  const repo = repoOf(siteDir)
  if (!repo) return null
  const paths = uncommittedPaths(repo, sentRoots(siteDir))
  if (!paths?.length) return null
  const done = verb === 'publish' ? 'published' : 'pushed'
  // A merge waiting for its commit is finished with one, never by committing a part of it.
  if (mergeInProgress(repo)) {
    return {
      paths,
      merge: true,
      headline: `Not ${done} — a merge is in progress here.`,
      lines: [`Finish it (\`git commit\`), then ${verb} — or abandon it (\`git merge --abort\`) and pull again.`]
    }
  }
  // ⭐ A repository with no commit yet is still the one that will hold the site's history —
  // and holds none of it, so every file is listed as not committed. Said as that, not as
  // edits. ⛔ Not taken for a folder outside git: its first push would keep nothing to merge
  // from, and the pull after its first commit would read every difference as a conflict.
  if (!repo.head) {
    return {
      paths,
      headline: `Not ${done} — this repository has no commit yet, so none of the site's ${paths.length} file(s) is committed.`,
      lines: [
        `In a repository a ${verb} sends what you have committed, so a later pull can tell your changes from the backend's.`,
        `Commit the site, then ${verb} again — or re-run with --commit (and -m "…") to make that first commit.`
      ]
    }
  }
  return {
    paths,
    headline: `Not ${done} — ${paths.length} file(s) of the site are not committed:`,
    lines: [
      ...paths.slice(0, 12).map((p) => `  ${p}`),
      ...(paths.length > 12 ? [`  … and ${paths.length - 12} more`] : []),
      `In a repository a ${verb} sends what you have committed, so a later pull can tell your changes from the backend's.`,
      `Commit them, then ${verb} again — or re-run with --commit (and -m "…") to commit them first.`
    ]
  }
}

/**
 * Whether a publish may commit its record, `deploy.yml`: git holds it as it stands, or it isn't
 * there yet. A file holding the person's own edits stays theirs to commit.
 */
export function deployRecordAtRest(siteDir) {
  const repo = repoOf(siteDir)
  return Boolean(repo?.head) && uncommittedPaths(repo, ['deploy.yml'])?.length === 0
}

/** Says what `commitWriteBacks` committed, or that it could not. */
export function reportWriteBacks(made, { note }) {
  if (!made) return
  if (made.error) {
    note('! Could not commit what the push wrote into your files — commit them yourself:')
    for (const line of String(made.error).split('\n').slice(0, 4)) note(`  ${line}`)
    return
  }
  note(`Committed what the backend gave the site — ${made.paths.length} file(s), ${made.commit.slice(0, 7)}.`)
}

/**
 * `--commit`: the site's content committed as the files hold it — the person's own commit,
 * of what a push sends and nothing else they have staged.
 *
 * @returns {{ commit: string|null, paths?: string[] } | { error: string }}
 */
export function commitSiteContent(siteDir, { message }) {
  const repo = repoOf(siteDir)
  if (!repo) return { commit: null }
  if (mergeInProgress(repo)) return { error: 'A merge is in progress here — finish it (`git commit`) first.' }
  try {
    return commitRoots(repo, sentRoots(siteDir), { message }) || { commit: null }
  } catch (err) {
    return { error: gitError(err) }
  }
}

/**
 * ⭐ A PUSH COMMITS WHAT IT WROTE. It writes what the backend gave it into the site's files —
 * the ids it minted, into each new record's file and `sync.json` — and in a repository it
 * commits those writes as uniweb's own, as a pull's merge is. The content was committed
 * before it was sent, so what changed under the site since is the push's. That commit holds
 * what the backend now holds, so once every lane landed it is this copy's sync point.
 *
 * ⛔ Until 2026-10-18 they were left to the person to commit, and a project pushed once and
 * not committed after had no `sync.json` in the history its clones got.
 *
 * @param {string} siteDir
 * @param {string} backend
 * @param {object} [o]
 * @param {boolean} [o.complete] - every lane landed, so the commit is this copy's sync point
 * @param {string[]} [o.released] - what the release wrote into local code (`filesAReleaseWrites`)
 * @param {string[]} [o.only] - these files alone, for a pull or a publish's record: what else
 *   differs under the site is the person's, not a push's
 * @param {boolean} [o.published] - this is a publish's record, the step after its push's write-backs.
 *   It says so, since a log can't otherwise tell the two commits of one publish apart
 * @returns {{ commit: string, paths: string[] } | { error: string } | null}
 */
export function commitWriteBacks(siteDir, backend, { complete = false, released = [], only = null, published = false } = {}) {
  const repo = repoOf(siteDir)
  if (!repo?.head || mergeInProgress(repo)) return null
  let host = 'backend'
  try {
    host = new URL(backend).host
  } catch {
    /* the name only */
  }
  const identity = {
    GIT_AUTHOR_NAME: 'uniweb',
    GIT_AUTHOR_EMAIL: `sync@${host}`,
    GIT_COMMITTER_NAME: 'uniweb',
    GIT_COMMITTER_EMAIL: `sync@${host}`
  }
  try {
    // ⭐ Marked with the backend and the site, so a pull reads the commit a lane names through
    // it (`recordedAfter`, utils/sync-point.js): the ids written back are what the backend holds.
    const site = readBackendState(siteDir, backend).site?.uuid
    // In a repo of several sites, the log says which one moved.
    const named = repo.prefix ? repo.prefix.replace(/\/$/, '') : 'the site'
    const subject = published ? `Record the publish of ${named} on ${backend}` : `Record what ${backend} gave ${named}`
    const made = commitRoots(repo, only || [...sentRoots(siteDir), SYNC_STORE_FILE, ...released], {
      message: `${subject}${site ? `\n\n${RECORDED_TRAILER}: ${backend} ${site}` : ''}`,
      identity
    })
    if (made && complete) writeSyncPoint(siteDir, backend, made.commit)
    return made
  } catch (err) {
    return { error: gitError(err) }
  }
}

/**
 * Per-unit content hashes of the last synced state, kept in BOTH representations —
 * the bases for the file-level attribution shown after a staleness refusal
 * (`diffSiteUnits`). A unit is a projected file: a page's `page.yml`, each section
 * `.md`, each layout section.
 *
 * Two maps, not one, because our document and the backend's are not byte-comparable
 * (they carry fields we don't emit and their own key order). A hash from one side
 * compared against a base from the other differs for a unit nobody touched, so each
 * side gets a base in its own representation:
 *   `local`  ← our emitted document
 *   `remote` ← the backend's own copy (`finalized[].document`, or a pull)
 *
 * Replaced wholesale rather than merged: a unit that no longer exists is a unit with
 * no base, and a stale entry would attribute its next difference to the wrong side.
 *
 * Purely an explanation aid — losing either map costs detail in one message, never a
 * wrong push.
 */
/**
 * Per-item identity: `{ <unit path>: <backend $uuid> }`.
 *
 * The backend's reconcile matches a record by `$uuid`. `pages`, `page_sections` and
 * `layout_sections` are all `multi` sections, where a record WITHOUT a uuid is read
 * as new — inserted, with its stored counterpart deleted as host-only. So pushing
 * without this map replaces every page and section row on every push. The content
 * still lands, which is why it went unnoticed, but the app's per-item concurrency
 * handles are left pointing at rows that no longer exist.
 *
 * Cached here rather than written into `page.yml` / section frontmatter: identity is
 * a sync concern and author files should not carry sync uuids. Populated from
 * whatever the backend last told us — a pull, or a push response's
 * `finalized[].document`, which carries `$uuid` for every item at every nesting
 * level, so a push alone bootstraps it and no pull is required.
 *
 * Losing it (gitignored, per-clone) means the next push would be identity-blind,
 * which is why `push` repopulates it first — see `ensureItemUuids`. The backend also
 * refuses an all-blank `multi` section, so a producer that skips that step fails
 * loudly instead of quietly rebuilding the site's identity.
 */
export function readItemUuids(siteDir, backend) {
  return readBackendState(siteDir, backend).items || {}
}
/**
 * Placement identity for the site's `@uniweb/folder` — path chain → `$uuid`.
 *
 * Kept separate from `itemUuids` (which is site-content units) because they key
 * different trees: `pages/…/page.yml` there, `members/alice` here. One map with
 * two key languages is a map nobody can validate.
 */
export function readFolderItemUuids(siteDir, backend) {
  return readBackendState(siteDir, backend).folders || {}
}

/**
 * Collection-declaration identity: `{ <collection name>: <backend $uuid> }`.
 *
 * ⛔ THE THIRD MAP, AND EACH ONE EXISTS FOR THE SAME REASON. `itemUuids` is keyed by
 * the file an item projects to. Two kinds of item have no file of their own — a
 * folder's placements, and a collection DECLARATION (they all live in one
 * `collections/collections.yml`) — so a path-keyed map has no shape either could
 * occupy, and a push re-sends that whole section uuid-less.
 *
 * The backend refuses an all-blank section over stored items rather than applying it,
 * because applying it would insert every record fresh and delete every stored row —
 * content survives, identity does not. So `push` worked once and every push after was
 * refused. Measured 2026-08-29; collab framework↔backend.
 *
 * ⭐ Keyed by NAME, which the backend enforces unique within the section and uses as
 * its own join key. ⛔ Not `$id`: it holds the same string but is a payload-local
 * handle the backend skips on parse and never stores.
 */
export function readQueryUuids(siteDir, backend) {
  return readBackendState(siteDir, backend).queries || {}
}
// ⭐ THE THREE UUID MAPS LIVE IN `sync.json`, NOT THE CACHE (2026-09-20). They are
// backend-minted identity: without them a push re-sends a section uuid-less and the
// backend refuses an all-blank section over stored rows rather than replacing every
// one. A refusal is the good case; the bad one is duplication. Losing them costs a
// round trip, not a slow push — which is the line between the two files.
export function writeQueryUuids(siteDir, backend, map) {
  if (!map || !Object.keys(map).length) return
  updateBackendMap(siteDir, backend, 'queries', map)
}
/**
 * The query declarations' identity, by name, from a document the backend handed back (a pull's site
 * content, or the one a push stored): written WHOLE, so a query removed in the app leaves with its
 * `$uuid`, the last one included: a site with none carries no `queries`. ⛔ Until 2026-12-28 that one kept
 * its `$uuid`, and a query of its name was refused on every push after. A document that is not a whole
 * site's, with no `info`, says nothing about them.
 *
 * ⛔ Until 2026-11-13 it was merged, so a query removed in the app kept its `$uuid`, and a new one of the
 * same name took it on the next push: the failure `writeFolderPlacements` describes for a folder entry.
 *
 * ⭐ After a push, `stated` is the document it sent, and a query it states keeps the `$uuid` it was sent
 * with, whatever the site did to it (`writeItemUuidsFrom` says why).
 */
export function writeQueryUuidsFrom(siteDir, backend, doc, { stated = null } = {}) {
  if (!Array.isArray(doc?.queries) && !doc?.info) return
  setBackendMap(siteDir, backend, 'queries', { ...collectQueryUuids(stated), ...collectQueryUuids(doc) })
}
// Placements a recovery found missing, beside the ones this copy holds (`recoverRecordsIdentity`).
export function writeFolderItemUuids(siteDir, backend, map) {
  if (!map || !Object.keys(map).length) return
  updateBackendMap(siteDir, backend, 'folders', map)
}
/**
 * The placements of a folder the backend handed back — a pull's, or the one a push stored — written
 * WHOLE, as its record types are (`writeHeldTypes`), so they name exactly the entries it holds.
 *
 * ⛔ Until 2026-11-13 each answer was merged into the ones before, so an entry the app removed kept its
 * `$uuid` here, and the next push stamped it on the record's entry again, which the backend re-created:
 * a record an author had removed from the site in the app came back with a teammate's push from a copy
 * that still held its file (measured on a site, 2026-11-10). A removed entry's `$uuid` leaves with it
 * now, so a record whose file is brought back goes up in an entry of its own.
 *
 * ⭐ With what the folder's document says and no file can: which entity it is, and each place it gives a
 * record beside the one `records/folder.yml` holds (`readFolderTaken`).
 */
export function writeFolderPlacements(siteDir, backend, folderDoc) {
  // The place the files keep a record in stays theirs while the folder has it (`entryInFiles`).
  const banked = readFolderItemUuids(siteDir, backend)
  updateSyncCache(siteDir, backend, { folderUuid: folderDoc?.$uuid || null, heldEntries: collectHeldEntries(folderDoc, banked) })
  setBackendMap(siteDir, backend, 'folders', collectFolderItemUuids(folderDoc, banked))
}
/**
 * The site's folder as this copy last took it, for a push to state what it descends from: `folderUuid`,
 * by which its version is found among the ones this copy holds (`readBaseVersions`), and `heldEntries`,
 * the places the app gives a record that the files cannot say, which the push puts back as they were.
 *
 * ⛔ THE FOLDER IS THE POOL OF RECORDS ITS OWNER KEEPS IN THE APP, AND A PUSH REPLACES IT WHOLE. Its
 * version was banked from the start and never sent, since the document a push builds names no entity
 * and nothing said which one it was. So until 2026-12-28 a developer who had not pulled, and pushed or
 * published any record, took every record added in the app since off the live site, and moved and
 * renamed the others back, exit 0 (measured on a local backend).
 *
 * @returns {{ folderUuid: string|null, heldEntries: object[] }}
 */
export function readFolderTaken(siteDir, backend) {
  const { folderUuid, heldEntries } = readSyncCacheFile(siteDir, backend)
  return { folderUuid: folderUuid || null, heldEntries: Array.isArray(heldEntries) ? heldEntries : [] }
}
/**
 * ⛔ A PUSH SENDS THE SITE'S FOLDER ONLY WITH THE VERSION IT DESCENDS FROM. With none the backend has
 * nothing to compare, and replaces it: whatever the app added is off the site. So where this copy holds
 * no version of the folder, it is read once, and one of three things is so:
 *
 *   - it is the folder of a copy that last synced before 2026-12-28, which holds its version and not
 *     which entity it is: learned here, and the package goes again with it (`again`);
 *   - it holds nothing, as a new site's does: there is nothing to lose;
 *   - it holds records this copy never took, because a pull could not write them, or none was made since
 *     the first was added in the app: refused. So is a folder that cannot be read.
 *
 * Shared by push and publish. `--force` states the files' folder over the app's, and does not ask.
 *
 * @returns {Promise<{ again?: { folderUuid: string, heldEntries: object[] }, refusal?: { headline: string, lines: string[] } }>}
 */
export async function folderBase({ client, siteDir, pkg }) {
  const siteUuid = readBackendState(siteDir, client.origin).site?.uuid
  if (!pkg?.records || !siteUuid) return {}
  const versions = readBaseVersions(siteDir, client.origin)
  const known = readFolderTaken(siteDir, client.origin).folderUuid
  if (known && versions[known]) return {}

  const over = 'To push over it regardless, re-run with --force (this takes off the site every record your files do not hold).'
  let folderDoc = null
  try {
    const res = await client.pullFolder(siteUuid)
    if (res?.status === 404) return {}
    if (!res?.ok) throw new Error(`HTTP ${res?.status}`)
    const docs = entityDocsFromUwx(Buffer.from(await res.arrayBuffer()))
    folderDoc = docs.find((d) => d?.$schema === '@uniweb/folder') || null
  } catch (err) {
    return {
      refusal: {
        headline: "Not pushed — the site's folder of records could not be read, and a push replaces it whole.",
        lines: [String(err?.message ?? err), 'Push again in a moment.', over]
      }
    }
  }
  if (!folderDoc?.contents?.length) return {}
  if (folderDoc.$uuid && versions[folderDoc.$uuid]) {
    const taken = { folderUuid: folderDoc.$uuid, heldEntries: collectHeldEntries(folderDoc, readFolderItemUuids(siteDir, client.origin)) }
    updateSyncCache(siteDir, client.origin, taken)
    return { again: taken }
  }
  return {
    refusal: {
      headline: "Not pushed — the site's folder holds records this copy has not taken, and a push replaces it whole.",
      lines: ['Run `uniweb pull`, which brings them, or says which it cannot write and why. Then push.', over]
    }
  }
}
/**
 * What the backend holds each record as — its uuid → the data schema its folder entry names —
 * banked wherever placements are, from the same folder document. A push reads it to tell a record
 * whose file moved to another schema (`@uniweb/build`'s `heldTypes`), and sends that record as a
 * new one in the entry it had.
 *
 * ⭐ Written WHOLE, so it names exactly what the folder placed when the backend last handed it back.
 * That is what tells a push which records it took out of the folder: placed before, not after
 * (`retireUnplaced`). An entity keeps its schema for life, so the entries never go stale.
 *
 * @returns {{ before: Record<string,string>, after: Record<string,string> }}
 */
export function writeHeldTypes(siteDir, backend, folderDoc) {
  const after = collectFolderRecordTypes(folderDoc)
  const { prior } = setBackendMap(siteDir, backend, 'types', after)
  return { before: prior, after }
}

/**
 * Bank the records this push took out of the site's folder — moved to another schema, or their
 * files deleted — as `retired`, by uuid, from what the folder placed before the push and after it.
 * The backend keeps them, in no folder, until they are deleted (`utils/retired-records.js`). A
 * retired record placed again (a move undone) is dropped from the list.
 *
 * ⭐ ONLY THIS COPY'S OWN RECORDS. A record of another site's directory, mounted here
 * (`site.yml::paths`), is placed by reference to the entity its owner's push made. This copy never
 * sent it, and a pull leaves its file to the owner, so the `records` map, which every push and pull
 * writes for the records they carry, never holds it. Leaving the folder, it is the owner's to
 * retire. ⛔ Until 2026-11-08 it was retired here too, and one uuid the caller may not administer
 * refuses the whole delete before anything is deleted [backend, 2026-11-08].
 *
 * ⚠️ Nothing is known before a copy first banks its types, so a copy banked before 2026-11-04
 * retires nothing on its first push after that.
 *
 * ⭐ AND A MOVED RECORD'S OLD ENTITY IS THIS COPY'S TOO. A move sends the record anew, and the push
 * maps its own id to the new uuid before this runs, so the map no longer names the old one: the
 * caller passes what the map named before the push (`ownedBefore`). ⛔ Until 2026-11-11 it did not,
 * so no move retired anything, and the old records stayed in no folder with nothing offering to
 * delete them, though the move's note said a push would (measured on uniweb.io: two moves, twelve).
 *
 * @param {{ ownedBefore?: Iterable<string> }} [opts] - the uuids the `records` map named before this push
 * @returns {string[]} the uuids this push retired
 */
export function retireUnplaced(siteDir, backend, { before, after }, { ownedBefore = [] } = {}) {
  const state = readBackendState(siteDir, backend)
  const prior = state.retired || {}
  const own = new Set([...Object.values(state.records || {}), ...ownedBefore])
  const now = Object.fromEntries(Object.entries(prior).filter(([uuid]) => !(uuid in after)))
  const retired = Object.keys(before).filter((uuid) => !(uuid in after) && own.has(uuid))
  for (const uuid of retired) now[uuid] = before[uuid]
  setBackendMap(siteDir, backend, 'retired', now)
  return retired
}
export function writeItemUuids(siteDir, backend, map) {
  if (!map || !Object.keys(map).length) return
  updateBackendMap(siteDir, backend, 'items', map)
}
/**
 * The units' identity from a document the backend handed back (a pull's site content, or the one a push
 * stored), with the paths banked before for a unit it still holds: a page the app moved keeps, beside
 * its new path, the one its files have, which a push of that page needs while a pull holds it. A unit the
 * document no longer holds leaves with its `$uuid`.
 *
 * ⛔ Until 2026-11-13 each document was merged into the map, so a page or section removed in the app kept
 * its `$uuid` under its path, and a new one made at that path took it on the next push: the failure
 * `writeFolderPlacements` describes for a folder entry, where the backend re-created the removed row
 * under the old id. A document with no units leaves the map as it is.
 *
 * ⭐ A PUSH TAKES NOTHING OUT OF THE FILES, so after one a unit the site removed is still in them, and
 * keeps its `$uuid`: `stated` is the document the push sent. Named so, with the version held
 * (`heldTokens`), the next push states it as the last did, and the deletion stands; a pull, which takes it
 * out of the files, passes none. ⛔ From 2026-11-13 to 2026-12-28 it left the map after a push too, and
 * the next one sent the files' copy with no `$uuid`: a new page, where the owner had deleted it.
 *
 * ⭐ And a unit they state is named by the path they have it at, wherever the backend has it
 * (`pairedPaths`): a section added to a page the app has moved is at another path there, and named by that
 * one alone it would go up again as new at the next push.
 */
export function writeItemUuidsFrom(siteDir, backend, doc, { stated = null } = {}) {
  const now = stated ? underOurPaths(collectUnitUuids(doc), pairedPaths(stated, doc)) : collectUnitUuids(doc)
  if (!Object.keys(now).length) return
  const held = new Set([...Object.values(now), ...(stated ? Object.values(collectUnitUuids(stated)) : [])])
  const kept = Object.entries(readItemUuids(siteDir, backend)).filter(([, uuid]) => held.has(uuid))
  setBackendMap(siteDir, backend, 'items', { ...Object.fromEntries(kept), ...now })
}

/**
 * ⭐ AN ITEM IS NAMED ONCE, WHERE THE FILES HAVE IT. A page the app moved is named, while a pull writes it, by
 * its old path beside its new one (`writeItemUuidsFrom`), and only one a pull held stays at the old one. So
 * an item named at several keeps those the files had it at when this copy last synced.
 *
 * ⛔ Until 2026-12-28 the old path stayed for good, and a new page made there took the moved page's `$uuid`
 * beside it. Every push from then on was refused, `400`, "contains the same item uuid … twice", with
 * nothing but an edit of `sync.json` to end it (measured on a local backend, with uniweb 1.44.24). So a push
 * puts such a copy right too, before it reads the map.
 */
export function nameItemsWhereTheyAre(siteDir, backend) {
  const items = readItemUuids(siteDir, backend)
  const files = new Set([...Object.keys(readUnitBases(siteDir, backend).local), ...Object.keys(readHeldUnits(siteDir, backend))])
  const placed = new Set(Object.entries(items).filter(([path]) => files.has(path)).map(([, uuid]) => uuid))
  const kept = Object.entries(items).filter(([path, uuid]) => files.has(path) || !placed.has(uuid))
  if (kept.length < Object.keys(items).length) setBackendMap(siteDir, backend, 'items', Object.fromEntries(kept))
}

/**
 * The identity of each record's list items:
 * `{ <record $uuid>: { <place>: "<item $uuid> <fingerprint>" } }`.
 *
 * ⛔ THE FOURTH MAP, FOR THE SAME REASON AS THE OTHER THREE. An item of a record's `many`
 * section — or of a list nested in one, or of a tree's `$children` — is a `multi` row with no
 * file and no name, so neither a path-keyed map nor the record's own file can hold it. Sent
 * without it, the record is refused whole (`identity_required`), since applying it would
 * replace every stored item: measured 2026-09-25 on an edit of a talk's title. Banked per
 * record from a push's finalized documents (paired by place with what was sent) and from a
 * pull; matched on the next send by content, then by place (`@uniweb/build`'s
 * `record-items.js`). Each record's entry is replaced whole.
 */
export function readRecordItemUuids(siteDir, backend) {
  return readBackendState(siteDir, backend).recordItems || {}
}
export function writeRecordItemUuids(siteDir, backend, map) {
  if (!map || !Object.keys(map).length) return
  updateBackendMap(siteDir, backend, 'recordItems', map)
}

// The records' list items, banked from the documents the backend returned for them —
// `returned` by `$uuid` — paired by place with the lists as sent, which ride on each record's
// index entry (`lists`). A record keeps an entry only while it has list items, or had one.
function bankRecordItems(siteDir, backend, pairs) {
  const prior = readRecordItemUuids(siteDir, backend)
  const bank = {}
  for (const { uuid, lists, returned } of pairs) {
    if (!uuid || !lists || !returned) continue
    const items = harvestRecordItems(lists, returned)
    if (Object.keys(items).length || prior[uuid]) bank[uuid] = items
  }
  writeRecordItemUuids(siteDir, backend, bank)
  return Object.keys(bank).length
}

/**
 * Recover the list-item identity of records the backend holds and this copy never banked —
 * `uuids`, the emit's `recordItemIdentity.unbanked` — from the backend's own documents: one read
 * of the folder lane, and nothing written but `sync.json`. The send that follows matches their
 * items by place alone (`storedRecordItems`): what was sent before is unknown here.
 *
 * Best-effort, like `ensureItemUuids`: a failure leaves them unbanked, and the backend refuses
 * the send rather than replace their items.
 *
 * @returns {Promise<number>} how many records were recovered
 */
export async function recoverRecordItemUuids({ client, siteDir, uuids, note }) {
  const siteUuid = readBackendState(siteDir, client.origin).site?.uuid || null
  if (!siteUuid || !uuids?.length) return 0
  try {
    const res = await client.pullFolder(siteUuid)
    if (!res?.ok) return 0
    const wanted = new Set(uuids)
    const bank = {}
    for (const doc of entityDocsFromUwx(Buffer.from(await res.arrayBuffer()))) {
      if (wanted.has(doc?.$uuid)) bank[doc.$uuid] = storedRecordItems(doc)
    }
    writeRecordItemUuids(siteDir, client.origin, bank)
    const n = Object.keys(bank).length
    if (n) note?.(`Recovered the identity of the list items of ${n} record(s) from the backend.`)
    return n
  } catch {
    return 0
  }
}

/**
 * Recover the records lane's identity this copy lacks for the site it is bound to — which stored
 * record each of its records is (`records`), each placement's in the folder (`folders`), and the
 * list items of the records it matches (`recordItems`) — from one read of the backend's folder
 * lane. What the copy already holds is kept.
 *
 * ⛔ Until 2026-09-25 nothing recovered these, and a copy whose `sync.json` had lost them — a
 * blog site whose push was refused after its content landed, with an older CLI — was refused on
 * every push after: its folder sent three placements with no `$uuid` while three were stored
 * ("one section carries no item identity (section contents)"). Unrefused, its records would have
 * gone up with none, and the backend would have made a second entity of each.
 *
 * Reads only when the package names a record the map does not, or the folder map is empty; a
 * record new to the backend costs that read and finds nothing (`matchStoredRecords`).
 *
 * @param {object} params
 * @param {object[]} params.index - the records the package sends (`pkg.records.index`)
 * @returns {Promise<number>} how many records and placements were recovered
 */
export async function recoverRecordsIdentity({ client, siteDir, index, note }) {
  const state = readBackendState(siteDir, client.origin)
  const siteUuid = state.site?.uuid || null
  const recordMap = state.records || {}
  const records = (index || []).filter((e) => e?.ownId && e.model && e.slug)
  const folders = readFolderItemUuids(siteDir, client.origin)
  const unmapped = records.some((e) => !recordMap[e.ownId])
  if (!siteUuid || !records.length || (!unmapped && Object.keys(folders).length)) return 0
  try {
    const res = await client.pullFolder(siteUuid)
    if (!res?.ok) return 0
    const docs = entityDocsFromUwx(Buffer.from(await res.arrayBuffer()))
    const folderDoc = docs.find((d) => d?.$schema === '@uniweb/folder')
    if (!folderDoc) return 0
    const learned = matchStoredRecords({ index: records, recordMap, folderDoc })
    const matched = Object.keys(learned).length
    if (matched) {
      updateBackendMap(siteDir, client.origin, 'records', learned)
      const stored = new Map(docs.map((d) => [d?.$uuid, d]))
      const items = {}
      for (const theirs of Object.values(learned)) {
        const doc = stored.get(theirs)
        if (doc) items[theirs] = storedRecordItems(doc)
      }
      writeRecordItemUuids(siteDir, client.origin, items)
    }
    const placements = collectFolderItemUuids(folderDoc, folders)
    const missing = Object.fromEntries(Object.entries(placements).filter(([k]) => !folders[k]))
    writeFolderItemUuids(siteDir, client.origin, missing)
    writeHeldTypes(siteDir, client.origin, folderDoc)
    const placed = Object.keys(missing).length
    if (matched || placed) {
      note?.(`Recovered the identity of ${matched} record(s) and ${placed} folder placement(s) from the backend.`)
    }
    return matched + placed
  } catch {
    return 0
  }
}

/**
 * Read what the backend holds each of the site's records as, from its folder, and bank it
 * (`writeHeldTypes`). Called when a push was refused for a record changing type, which a copy
 * that had banked the types would have sent as a move. Best-effort, like
 * `recoverRecordsIdentity`.
 *
 * @returns {Promise<number>} how many records' types were learned
 */
export async function learnHeldTypes({ client, siteDir }) {
  const siteUuid = readBackendState(siteDir, client.origin).site?.uuid || null
  if (!siteUuid) return 0
  try {
    const res = await client.pullFolder(siteUuid)
    if (!res?.ok) return 0
    const docs = entityDocsFromUwx(Buffer.from(await res.arrayBuffer()))
    const folderDoc = docs.find((d) => d?.$schema === '@uniweb/folder')
    if (!folderDoc) return 0
    writeHeldTypes(siteDir, client.origin, folderDoc)
    return Object.keys(collectFolderRecordTypes(folderDoc)).length
  } catch {
    return 0
  }
}

/**
 * The workspace this site was created in on `backend` — its owner, as the create
 * answered it — in the header's form: `@handle`, a unit's bare uuid when that unit has
 * no handle, or null for the personal workspace (or no record).
 *
 * ⭐ A RECORD, NOT A ROUTE (2026-09-23). A command works in the workspace chosen with the
 * login (`workspace.js`); this says where the site was made, and routes nothing. (Until
 * then it was the workspace every request named, adopted from a `409` when stale.)
 *
 * Read from `backend`'s section of `sync.json`: `site.org` holds a handle, stored bare
 * and re-dressed with its `@`; `site.unit` holds a unit's uuid. At most one is set
 * (`writeSiteWorkspace`). ⛔ Two keys, because the `@` is the only thing telling the two
 * apart — our own handle grammar admits a uuid-shaped handle — and a bare value at rest
 * has lost it.
 *
 * @param {string} siteDir
 * @param {string} backend - the origin whose record to read
 * @returns {string|null}
 */
export function readSiteWorkspace(siteDir, backend) {
  const site = readBackendState(siteDir, backend).site || {}
  const org = typeof site.org === 'string' ? site.org.trim().replace(/^@/, '') : ''
  if (org) return `@${org}`
  const unit = typeof site.unit === 'string' ? site.unit.trim() : ''
  return unit || null
}

/**
 * Record the workspace this site was created in on `backend` — a handle in `site.org`
 * (bare), a handle-less unit in `site.unit`, clearing the other; null clears both (the
 * personal workspace, named by naming none). Returns what was recorded, in the header's
 * form.
 *
 * @param {string} siteDir
 * @param {string} backend
 * @param {string|null|undefined} workspace - `@handle`, a unit's uuid, or null
 * @returns {string|null}
 */
function writeSiteWorkspace(siteDir, backend, workspace) {
  const w = workspaceHeader(workspace)
  updateBackendState(siteDir, backend, {
    site: {
      org: w?.startsWith('@') ? w.slice(1) : undefined,
      unit: w && !w.startsWith('@') ? w : undefined
    }
  })
  return w
}

/**
 * Record the workspace a just-minted site was created under.
 *
 * Only what we were TOLD is recorded — the create's echo, else the workspace the
 * create named; a personal site has none, and guessing one would be worse than the
 * gap. Returns the recorded workspace for the caller's "here's what resolved" line,
 * or null when there is none.
 *
 * @param {string} siteDir
 * @param {string|null|undefined} owner - in the header's form, or null
 * @returns {string|null}
 */
function recordSiteWorkspace(siteDir, backend, owner) {
  try {
    return writeSiteWorkspace(siteDir, backend, owner)
  } catch {
    // The uuid is the load-bearing back-fill; losing the org note must never
    // fail a push that already succeeded on the backend.
    return null
  }
}

/**
 * A site create refused for space, as a sentence with the numbers — or null for any other problem.
 *
 * A site costs against its workspace's allowance before any content moves, so a create can be
 * refused for space with a typed `507` (`storage_quota_exceeded`, account capacity). `POST /dev/site`
 * did so; the content lane's create, the only one a push makes, did not when measured on a local
 * uniwebd on 2026-11-09. Said in either case, wherever the backend refuses.
 *
 * ⛔ Branch on `reason`, never on the status. `507` alone cannot be told from any other 507 and
 * carries none of the numbers a user needs, and `detail` is prose the backend may reword.
 *
 * ⚖️ The wording deliberately DIVERGES from the asset lane's on one point. There the allowance
 * belongs to the site's owner, who may not be the person pushing. Here there is no site yet, so the
 * only workspace in play is the one the site would be created in — one named with `--org` included.
 *
 * @param {object|null} p - the parsed problem document
 * @returns {string|null}
 */
export function describeStorageRefusal(p) {
  if (!p || typeof p !== 'object' || p.reason !== 'storage_quota_exceeded') return null
  const parts = []
  const used = humanBytes(p.used_bytes)
  const limit = humanBytes(p.limit_bytes)
  const needed = humanBytes(p.needed_bytes)
  if (used && limit) parts.push(`${used} of ${limit} used`)
  if (needed) parts.push(`a new site needs ${needed}`)
  return (
    'storage quota reached — the workspace this site would belong to has no room for it' +
    (parts.length ? ` (${parts.join('; ')})` : '') +
    '. Quota is returned by deleting a site or entity, not by editing content.'
  )
}

/**
 * The backend's refusals to ATTACH a foundation to a site, as what happened and what to
 * do next — or null for any other problem document.
 *
 * A site takes any version of a foundation it already uses, and a new one only from a
 * scope its author owns. The create, the first push and a push that changes the site's
 * foundation can each be refused:
 *
 *   `foundation_not_licensed`    not yours to attach. `templates` names the app
 *                                templates that carry it: start from one in the app,
 *                                then clone the site you made. With none, register a
 *                                foundation under a scope you own.
 *   `foundation_not_registered`  this backend has no such version.
 *
 * ⛔ Branch on `reason`, never on the status: a `403` is also a rejected credential, and
 * "log in again" is the wrong advice for a foundation that is not yours. ⚠️ Until
 * 2026-10-06 a push printed exactly that for this refusal, and the create printed the
 * reason's bare name.
 *
 * @param {object|null} problem - a parsed problem document
 * @returns {{ headline: string, steps: string[] } | null}
 */
export function describeAttachRefusal(problem) {
  if (!problem || typeof problem !== 'object') return null
  const named = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)

  if (problem.reason === 'foundation_not_licensed') {
    const pkg = named(problem.package) || 'This foundation'
    const templates = (Array.isArray(problem.templates) ? problem.templates : [])
      .map((t) => named(t?.name))
      .filter(Boolean)
    const SHOWN = 5
    const list =
      templates
        .slice(0, SHOWN)
        .map((n) => `“${n}”`)
        .join(', ') + (templates.length > SHOWN ? ` and ${templates.length - SHOWN} more` : '')
    const steps = templates.length
      ? [
          `Start from ${templates.length === 1 ? list : `one of ${list}`} in the app — ` +
            `${templates.length === 1 ? 'that template carries' : 'those templates carry'} it — ` +
            "then `uniweb clone <your site's uuid>`."
        ]
      : ['Register a foundation under a scope you own, and name it in site.yml.']
    return { headline: `${pkg} is not yours to attach.`, steps }
  }

  if (problem.reason === 'foundation_not_registered') {
    const f = named(problem.foundation) || 'The foundation this site names'
    return {
      headline: `${f} is not registered on this backend.`,
      steps: ['Register it here first (`uniweb register` in its directory), or name a version this backend has.']
    }
  }
  return null
}

/**
 * ⭐ A SITE'S FIRST PUSH CREATES IT FROM ITS CONTENT, before a byte is uploaded against it.
 *
 * The content lane's create (`POST /dev/site/content`) checks the content and creates the site in
 * one step: measured on a local uniwebd on 2026-11-09, a create it refused (`undeclared_type`) left
 * the workspace's sites as they were, and this copy recorded nothing. So a first push the backend
 * refuses leaves no site and no uploaded bytes behind, and the media go up only once the site exists
 * to own them: uploaded bytes are metered against an owning entity and freed by deleting it.
 *
 * ⛔ Until 2026-11-09 a first push with media, and every first publish, made an EMPTY site
 * (`POST /dev/site`) and uploaded to it before sending any content. A content push refused after
 * that left the site created and empty, and this copy, holding its uuid and no base, stopped the next
 * push until `--force` (`untakenBase`).
 *
 * The content goes up naming its media as written, by their local paths, and the records stay
 * behind: the caller uploads the media against the uuid this returns, then pushes again, which sends
 * the media's serve URLs and the records. No hash is banked here, so that push compares nothing
 * against this one and sends every entity as it is then.
 *
 * A no-op when this backend already holds the site (`sync.json`).
 *
 * @param {object} p
 * @param {import('./client.js').BackendClient} p.client
 * @param {string} p.siteDir
 * @param {() => Promise<object>} p.emit - the sync packages, built as the push sends them but
 *   without the media's serve URLs
 * @param {{ info: Function, note: Function, error: Function, dim?: Function }} p.report - as `pushSyncPackages` takes it
 * @returns {Promise<{ uuid: string|null, created: boolean, refused?: boolean, finalizedTotal: number, wrote: string[] }>}
 *   `uuid: null`: not created, and already said why; `refused`: the backend refused the content
 */
export async function createSiteFromItsContent({ client, siteDir, emit, report }) {
  const known = readBackendState(siteDir, client.origin).site?.uuid
  if (known) return { uuid: known, created: false, finalizedTotal: 0, wrote: [] }
  // A site's name is required to create it (`info.name`, a plain string). Said as the line of
  // site.yml to fix, before a create that would be refused.
  let name = null
  try {
    name = yaml.load(readFileSync(join(siteDir, 'site.yml'), 'utf8'))?.name ?? null
  } catch {
    /* unreadable site.yml — the emit says why */
  }
  if (typeof name !== 'string' || !name.trim()) {
    report.error('site.yml has no `name:`, which the backend requires to create a site: it is the site’s name in the app.')
    return { uuid: null, created: false, finalizedTotal: 0, wrote: [] }
  }
  let pkg
  try {
    pkg = await emit()
  } catch (err) {
    report.error(`Could not build the sync package: ${err.message}`)
    return { uuid: null, created: false, finalizedTotal: 0, wrote: [] }
  }
  report.note('The site is created from its content first; its media go up once the backend has taken it.')
  const result = await pushSyncPackages({ client, siteDir, pkg: { ...pkg, records: null, hashes: {} }, report })
  if (result.exitCode !== 0) {
    if (result.refused) report.note('The backend creates a site only with content it takes, so no site was created.')
    return { uuid: null, created: false, refused: Boolean(result.refused), finalizedTotal: 0, wrote: [] }
  }
  const uuid = result.boundSiteUuid || readBackendState(siteDir, client.origin).site?.uuid || null
  return { uuid, created: Boolean(uuid), finalizedTotal: result.finalizedTotal || 0, wrote: result.wrote || [] }
}

/**
 * Record and announce who owns a just-created site, from the backend's own echo.
 *
 * The echo reports what the site **is**; the workspace the create named
 * (`client.workspace`) is only what we asked for. They agree in the normal case and the
 * echo is the one to trust — it is read back off the created entity.
 *
 * ⚠️ `org: null` is MEANINGFUL (personal), not missing. An older backend omits the
 * key entirely, which is the only case that falls back to what we asked for.
 *
 * @returns {Promise<string|null>} the display handle recorded, or null for personal
 */
async function recordAndDescribeOwner({ client, siteDir, payload, note }) {
  const echoed = payload && 'org' in payload ? payload.org : undefined
  const owner =
    echoed === undefined
      ? client.workspace
      : typeof echoed === 'string'
        ? workspaceHandle(echoed)
        : null
  const org = recordSiteWorkspace(siteDir, client.origin, owner)

  // ⛔ No sync scope to record. It WAS `site.yml::$backend`, written here because this
  // function is the one place both create paths meet. The scope is now the KEY the
  // identity is stored under (`sync.json::backends.<origin>`), so recording it
  // separately would be recording the name of the drawer inside the drawer.
  note?.(
    org
      ? `Created the site on ${client.origin} under ${describeWorkspace(org)} — recorded in sync.json.`
      : `Created the site on ${client.origin}, owned personally — recorded in sync.json.`
  )

  // What the create echoed about this site's OWNER, and nothing beyond it.
  //
  // `hosts_free` is a property of the SCOPE — is this owner exempt? — and it is the only
  // billing fact the CLI holds. This used to JOIN it with `siteSubscriptionRequired`
  // from the discovery document, a property of the DEPLOYMENT. That leaf left the wire:
  // every deployment charges, so it read true everywhere and the join was testing a
  // constant.
  //
  // ⛔ AND THE WARNING WENT WITH IT — this is NOT a fallback to keying on the scope
  // alone, which is the exact thing the join existed to prevent. Whether a given publish
  // is charged is derived per-site at publish time, on a side the CLI cannot see, so any
  // prediction made here can only be approximately right and would go stale silently.
  // The backend's typed 402 (`reason: "no_subscription"`) is exact, per-site, and
  // arrives when it matters; `backend/payment-handoff.js` already turns it into a
  // checkout. Deciding whether payment is due is not the CLI's job.
  //
  // ⇒ What survives is the reassuring direction only, and only when it was stated:
  // `false` is an answer we deliberately do not speak to, and missing is not an answer
  // at all. Do not reintroduce a "you will be charged" line here.
  if (payload?.hosts_free === true) {
    note?.(
      'This owner is hosted free — publishing will not require a subscription.'
    )
  }
  return org
}

/**
 * Stop a push or publish before it sends anything, when a record cannot be sent as
 * written — the emit's `refusals` (`@uniweb/build`'s `recordsToEntities`).
 *
 * ⛔ Checked BEFORE the site is created or a byte uploaded, not only before the send:
 * both are writes of their own, which a refused records lane does not undo. (The lane
 * itself is one transaction on the backend since 2026-09-24, so a refusal there writes
 * nothing. Before that, a refused lane left the folder's entries and entities with no
 * data behind, and every later push of the site's records was refused — measured
 * 2026-09-23, from one record written by section.)
 *
 * @param {string[]|undefined} refusals
 * @param {{ error: (m: string) => void, note: (m: string) => void }} report
 * @returns {boolean} true when the caller must stop
 */
export function refuseUnsendableRecords(refusals, { error, note }) {
  if (!refusals?.length) return false
  const n = refusals.length
  error(
    `${n === 1 ? 'One item' : `${n} items`} cannot be pushed as written — no content was sent.`
  )
  for (const r of refusals) note(`  ${r}`)
  return true
}

/**
 * Guarantee we have per-item identity before an identity-bearing push.
 *
 * Fires only when the site HAS been pushed to this backend before (its uuid is in
 * `sync.json`) but that backend's item map there is empty. One read of the
 * backend's current document, recorded into that map — no content file is written,
 * and no `uniweb pull`. A first-ever push legitimately has nothing to fetch and is
 * left alone. (The map sat in the gitignored cache until 2026-09-20, so a fresh
 * `git clone` or a deleted `.uniweb/` was what emptied it; it is committed now.)
 *
 * ⚠️ A PARTIAL map is not this function's: it runs before the package is built, when
 * nothing yet says which items went without identity. `recoverUnbankedIdentity` runs
 * after, and fills in what is missing.
 *
 * @returns {Promise<Object<string,string>>} the map (possibly empty)
 */
export async function ensureItemUuids({ client, siteDir, note }) {
  nameItemsWhereTheyAre(siteDir, client.origin)
  const cached = readItemUuids(siteDir, client.origin)
  if (Object.keys(cached).length) return cached
  const stored = await storedSiteDocument({ client, siteDir })
  const harvested = stored ? collectUnitUuids(stored) : {}
  if (!Object.keys(harvested).length) return cached
  writeItemUuids(siteDir, client.origin, harvested)
  note?.(`Recovered identity for ${Object.keys(harvested).length} item(s) from the backend.`)
  return harvested
}

/**
 * The site's own document, as the backend holds it for the site this copy is bound to: one
 * read, which writes nothing here. Null when the copy is bound to no site there (a site never
 * pushed has no identity to recover, and nothing to lose, since every item is genuinely new)
 * or the read fails.
 *
 * Best-effort: a failure leaves the push identity-blind, which the backend refuses rather
 * than silently applying. Better to hit that than to guess.
 *
 * @returns {Promise<object|null>}
 */
async function storedSiteDocument({ client, siteDir }) {
  // The site to recover identity against — this backend's, from sync.json. It read
  // `site.yml::$uuid`, so after step 4 it found nothing and never recovered.
  const siteContentUuid = readBackendState(siteDir, client.origin).site?.uuid || null
  if (!siteContentUuid) return null
  try {
    const res = await client.pullSiteContent(siteContentUuid)
    return res?.ok ? entityDocFromUwx(Buffer.from(await res.arrayBuffer())) : null
  } catch {
    return null
  }
}

/**
 * Fill in the page and section identity this copy LACKS for the site it is bound to, from
 * the backend's own document. What the copy already holds is kept.
 *
 * ⛔ `ensureItemUuids` recovers only an EMPTY map, and a map can be partial: until
 * 2026-09-25 a push whose records were refused after its pages landed saved the pages'
 * identity nowhere (`pushSyncPackages`), leaving the map with `site.yml` alone. Every push
 * after that sent the pages with no `$uuid` while the backend held them, and was refused —
 * "one section carries no item identity (section pages)" — with nothing ever recovering it.
 *
 * @returns {Promise<number>} how many pages and sections were recovered
 */
export async function recoverItemUuids({ client, siteDir, note }) {
  const stored = await storedSiteDocument({ client, siteDir })
  return stored ? nameWhatTheSiteHas({ siteDir, backend: client.origin, stored, note }) : 0
}
function nameWhatTheSiteHas({ siteDir, backend, stored, note }) {
  const cached = readItemUuids(siteDir, backend)
  const harvested = collectUnitUuids(stored)
  // One this copy names at another path is a page the app moved: named already, where the files have it.
  const held = new Set(Object.values(cached))
  const missing = Object.entries(harvested).filter(([path, uuid]) => !cached[path] && !held.has(uuid))
  if (!missing.length) return 0
  writeItemUuids(siteDir, backend, Object.fromEntries(missing))
  note?.(`Recovered identity for ${missing.length} item(s) from the backend.`)
  return missing.length
}

/**
 * ⭐ A PAGE THE DEVELOPER RENAMED OR MOVED IS THE PAGE IT WAS: the `$uuid` of each one a package went out
 * without, by the path the files have it at now (`movedUnits`, which says how it is told), and said, since
 * someone who meant to replace a page would want to know.
 *
 * ⛔ Until 2026-12-29 it was known by its path alone, so a renamed directory went up as a new page and the
 * old one was deleted. Whoever had that page open in the app was answered `404` at the next save; and one the
 * owner had deleted came back under its new name, exit 0, nothing said.
 *
 * ⭐ Nothing is written here. `sync.json` names each item where the files had it at the last sync, which is
 * what a pull goes by, so it takes the new paths once the push has landed (`renamedSince`,
 * `settleSiteContent`). Written before a push that is then refused, the next pull would not know the page the
 * owner deleted for the one in the files, and would leave it there.
 *
 * @returns {Object<string,string>} path → `$uuid`
 */
function followMoves({ siteDir, backend, pkg, stored, note }) {
  const ours = sentSiteDocument(pkg)
  if (!ours) return {}
  const { local, remote } = readUnitBases(siteDir, backend)
  const { uuids, moved } = movedUnits(ours, stored, { items: readItemUuids(siteDir, backend), local, remote })
  const label = (at) => (at.endsWith('.md') ? unitFilesOf(siteDir, at)[0] ?? at : at)
  for (const { from, to } of moved.slice(0, MOVED_SHOWN)) note?.(`${from} is now ${label(to)}`)
  if (moved.length > MOVED_SHOWN) note?.(`… and ${moved.length - MOVED_SHOWN} more moved or renamed`)
  return uuids
}

/**
 * Where the files have a page or section now, by where they had it at the last sync, for each one the
 * document a push sends has at another path than `sync.json` names it at: old path → new.
 */
function renamedSince(doc, items) {
  const was = new Map(Object.entries(items).map(([path, uuid]) => [uuid, path]))
  const entries = Object.entries(doc ? collectUnitUuids(doc) : {})
  return new Map(entries.filter(([path, uuid]) => items[path] !== uuid && was.has(uuid)).map(([path, uuid]) => [was.get(uuid), path]))
}
const underNewPaths = (byPath, renamed) => Object.fromEntries(Object.entries(byPath).map(([path, value]) => [renamed.get(path) ?? path, value]))

/**
 * Recover the identity a package just built went out without, when the backend may hold it —
 * a page or section (`itemIdentity.unknown`), a record or a folder placement
 * (`recoverRecordsIdentity`), or a record's list items (`recordItemIdentity.unbanked`) — and say
 * what to build the package again with.
 *
 * A page added since the last push is also without identity, and costs one read that finds
 * nothing. That is the price of never sending as new an item the backend already holds, a page
 * whose directory was renamed among them (`followMoves`).
 *
 * @returns {Promise<object|null>} emit options to build the package again with, or null
 *   when nothing was recovered
 */
export async function recoverUnbankedIdentity({ client, siteDir, pkg, note }) {
  let again = null
  const stored = pkg?.itemIdentity?.unknown > 0 ? await storedSiteDocument({ client, siteDir }) : null
  if (stored) {
    const recovered = nameWhatTheSiteHas({ siteDir, backend: client.origin, stored, note })
    const moved = followMoves({ siteDir, backend: client.origin, pkg, stored, note })
    if (recovered || Object.keys(moved).length) {
      again = { ...again, itemUuids: { ...readItemUuids(siteDir, client.origin), ...moved } }
    }
  }
  // The records the package sends, and the folder placing them. The emit reads the `records`
  // map from sync.json itself, so it needs no option — only the build again.
  // Link records are matched as records are — by Model and name (`@uniweb/link`, `link-records.js`).
  const links = (pkg?.records?.links || []).map((l) => ({ ownId: l.ownId, model: LINK_MODEL, slug: l.slug }))
  if (await recoverRecordsIdentity({ client, siteDir, index: [...(pkg?.records?.index || []), ...links], note })) {
    again = {
      ...again,
      folderItemUuids: readFolderItemUuids(siteDir, client.origin),
      recordItemUuids: readRecordItemUuids(siteDir, client.origin)
    }
  }
  const unbanked = pkg?.recordItemIdentity?.unbanked
  if (unbanked?.length && (await recoverRecordItemUuids({ client, siteDir, uuids: unbanked, note }))) {
    again = { ...again, recordItemUuids: readRecordItemUuids(siteDir, client.origin) }
  }
  return again
}

/**
 * ⭐ A SOURCE EDIT IN A FILE KEEPS ITS TRANSLATION UNTIL SOMEONE REVIEWS IT, as one in the app does
 * (`keepEditedTranslations`), and the package goes again with it. The text it was made from is in the
 * document the push is about to change: one read, made only when a section this copy changed has a row
 * with no translation. What it finds goes into the translation files, where the next push reads it and a
 * person sees it, and `commitWriteBacks` commits it.
 *
 * Best-effort: with nothing read, the row falls back to the source as any row with no translation does.
 *
 * @returns {Promise<boolean>} whether to build the package again
 */
export async function keepTranslationsOfEdits({ client, siteDir, pkg, note }) {
  const uuid = readBackendState(siteDir, client.origin).site?.uuid
  const local = uuid && pkg?.siteContent ? entityDocFromUwx(pkg.siteContent.buffer) : null
  if (!local) return false
  const sourceLocale = documentSourceLocale(local)
  const synced = underNewPaths(readUnitBases(siteDir, client.origin).local, renamedSince(local, readItemUuids(siteDir, client.origin)))
  const changed = sectionsChangedSince(local, synced, sourceLocale)
  const current = documentRows(local, sourceLocale, (record) => changed.has(record))
  if (!rowsWantTranslation(siteDir, current, { sourceLocale })) return false
  try {
    const res = await client.pullSiteContent(uuid)
    if (!res?.ok) return false
    const stored = entityDocFromUwx(Buffer.from(await res.arrayBuffer()))
    if (!stored) return false
    const said = formatKeptTranslations(keepEditedTranslations(siteDir, documentRows(stored, sourceLocale, undefined, local), current, { sourceLocale }))
    for (const line of said) note(line)
    return said.length > 0
  } catch {
    return false
  }
}

/**
 * What each item of the site hashed to at the last sync: `local`, each unit as the files said it, and
 * `remote`, as the backend held it, both by the unit's path in the files; and `items`, the settings,
 * queries, services and extensions as the files said them, by key (`itemHashes`).
 *
 * ⭐ And `arrangement`, where the files had each page and section then (`arrangementOf`), or null in a copy
 * that has not synced since 2026-12-28. ⭐ THE FILES', NEVER THE BACKEND'S: a push that leaves a page where
 * the site's owner put it moves nothing here, so until a pull the files still have it where they did, and
 * the next push must read that as nobody here having moved it. Banked from the backend's answer it would
 * read as the developer's move, and undo the owner's.
 */
export function readUnitBases(siteDir, backend) {
  const v = readMap(siteDir, backend, 'unitBases')
  return { local: v.local || {}, remote: v.remote || {}, items: v.items || {}, arrangement: v.arrangement || null }
}
export function writeUnitBases(siteDir, backend, patch) {
  if (!patch) return
  updateSyncCache(siteDir, backend, {
    unitBases: { ...readUnitBases(siteDir, backend), ...patch }
  })
}
/** Each item of a site-content document that is no unit — its settings, a query — hashed, by its key. */
function itemHashes(doc) {
  const out = {}
  for (const [key, { record }] of siteItemsByKey(doc)) if (!key.startsWith('unit:')) out[key] = entityContentHash(record)
  return out
}

/**
 * Offline-probe how many of a site's entities differ from the last successful push.
 * Runs the SAME emit + send-only-changed diff `uniweb push` runs, but with an
 * OFFLINE Model resolver — no auth, no submit, no backend round-trip. Used by
 * `uniweb status` only. (It was also `uniweb publish`'s pre-flight back when publish
 * went live WITHOUT pushing and so had to warn about unpushed content; publish now
 * always pushes, which makes the warning moot.) Throws if the producer can't build
 * the sync packages (e.g. an unresolved data Model); callers report it.
 *
 * @param {string} siteDir
 * @returns {Promise<{ changed: number, unchanged: number, warnings: string[] }>}
 */
export async function probeUnpushed(siteDir, { backend = null, sendAll = false } = {}) {
  const priorHashes = readSyncCache(siteDir, backend)
  // Re-emit the document the last push HASHED, not the one the author wrote — see
  // readAppliedInjections. Two sources, on purpose:
  //   · BANKED — the serve URLs and pinned refs only a round-trip produces. Empty
  //     for a cache written before this was banked (and for a never-pushed site),
  //     which is the pre-fix behaviour and self-heals on the next push. It can never
  //     point at the wrong document: it is written with the hashes it belongs to.
  //   · RE-DERIVED — asset identity, from this backend's COMMITTED asset map in
  //     `sync.json`, which the same push wrote. Reading the live file rather than a
  //     snapshot is what makes a moved map (a teammate's push, a pull) read as
  //     changed instead of matching a copy of itself.
  //
  // ⛔ A site's `@/member` must resolve to the same `@scope/member` the push keyed its
  // hashes by, or every record of a `@/`-scoped query reads as changed forever — and
  // silently, since `@std/…` queries are absolute and settle while the others never
  // do (measured on matinee 2026-08-29: 4 changed right after a push). The scope is
  // the FOUNDATION's, which the emit reads itself, so both sides resolve alike.
  // ⚠️ Until 2026-09-23 this said the site's recorded ORG resolves it and must be
  // passed in — true before 2026-09-22, and read as a reason to pass it.
  const pkg = await comparisonEmit(siteDir, { backend, priorHashes, sendAll })
  const changed =
    (pkg.siteContent?.entityCount || 0) +
    (pkg.records?.entityCount || 0)
  return { changed, unchanged: pkg.skipped || 0, warnings: pkg.warnings || [] }
}

/**
 * The emit whose hashes are comparable with the banked ones — ONE definition.
 *
 * ⛔ EVERY DEFECT IN THIS AREA HAS BEEN A WRITER AND A READER DISAGREEING ABOUT
 * WHICH DOCUMENT A HASH DESCRIBES, so the option set that makes them agree must
 * have a single home. Assembled from three sources, each for a stated reason:
 *
 *   · BANKED     the injections the push applied before hashing — serve URLs and
 *                the pinned foundation ref, which only a round trip produces.
 *   · RE-DERIVED asset identity, from this backend's COMMITTED asset map in
 *                `sync.json`, so a moved map reads as changed rather than matching
 *                a copy of itself.
 *   · RECORDED   the collection identity a push stamps, so the document is the
 *                one a push builds. (A site's `@/x` resolves into its foundation's
 *                scope, which the emit reads itself — not the site's org, which this
 *                bullet named until 2026-09-23.)
 *                ⚠️ Identity is parity, not correctness: `entityContentHash` strips
 *                `$`-sigils, so a query's `$uuid` never moves a hash (measured
 *                2026-09-21). This read no backend from 2026-09-20 to 2026-09-21 —
 *                an empty map — which is why no `status` ever showed it, and why this
 *                bullet was then misread as naming a live defect.
 *
 * Offline by design — measured at zero HTTP requests, a property the cross-client
 * flows rely on.
 */
export async function comparisonEmit(
  siteDir,
  { backend = null, priorHashes = {}, sendAll = false, declarations = null, fields = null, heldUnits = undefined, extra = {} } = {}
) {
  const applied = readAppliedInjections(siteDir, backend)
  // ⛔ Per backend: an asset id is minted by one and means nothing to another, so a
  // comparison against the wrong one reports every media ref as changed. Absent is
  // honest rather than a default — no backend, no known ids.
  const assetIds = backend ? readBackendState(siteDir, backend).assets || {} : {}
  const queryUuids = readQueryUuids(siteDir, backend)
  return emitSyncPackages(siteDir, {
    backend,
    // Offline, always. A caller that has just read the Models from the backend — a pull —
    // may hand them in: the declarations a push would resolve, so the hashes still compare.
    // Without them a site whose foundation is not in the project (a clone's) resolves none
    // of its Models here, and nothing is banked.
    resolveModel: declarations
      ? async (name) => declarations.get(name) ?? null
      : makeModelResolver({ client: null, offline: true, siteDir, backend }),
    priorHashes,
    sendAll,
    ...applied,
    // The deployment's own answer (`deploymentFields`), when the caller has just read it, over what
    // the last push banked.
    ...(fields || {}),
    ...(Object.keys(queryUuids).length ? { queryUuids } : {}),
    ...(Object.keys(assetIds).length ? { assetIds } : {}),
    // What a pull held stays out of the comparison as it stays out of a push (`readHeldUnits`), so a
    // hash banked over it compares with the push's.
    heldUnits: heldUnits === undefined ? readHeldUnits(siteDir, backend) : heldUnits,
    // …and the records' other places in it, which a push states as the app has them (`readFolderTaken`).
    heldEntries: readFolderTaken(siteDir, backend).heldEntries,
    ...extra
    // ⛔ No `org`: a site's `@/x` refs resolve into its FOUNDATION's scope, which the
    // emit reads itself — the same read a push makes, so the hashes compare alike.
  })
}

/**
 * What a push would send from the files as they stand, every entity hashed — the same emit
 * the banked hashes are compared with (`comparisonEmit`) — or null when the files do not emit
 * (a key the build refuses, say). Two folders whose hashes agree say the same thing to the
 * backend, however their files are written: a pull with no common history reads that to leave
 * a file alone (`commands/pull.js`).
 *
 * @returns {Promise<Record<string,string>|null>}
 */
export async function entityHashes(siteDir, backend = null, { declarations, fields = null } = {}) {
  try {
    const pkg = await comparisonEmit(siteDir, { backend, sendAll: true, declarations, fields })
    return pkg.hashes || {}
  } catch {
    return null
  }
}

/**
 * Re-bank the send-only-changed hashes over the files as they NOW stand.
 *
 * ⛔ FOR A WRITER THAT REWRITES THE WORKING TREE — today, `uniweb pull`.
 *
 * A pull projects the backend's document into source files, and that projection is
 * canonical rather than byte-identical to what was there: it moves section ordering
 * out of filename prefixes (`1-hero.md` → `hero.md` plus an explicit `sections:`
 * list) and stamps each section's `id`. Lossless, and a different document.
 *
 * ⚠️ `pull` already knew this for the OTHER map — it clears the `local` unit base
 * because "what we would emit from them is not byte-identical to it, so the old
 * local base no longer describes anything". That reasoning was never carried to the
 * hashes, which were left STALE rather than unknown: the next `uniweb status`
 * reported the site as having unpushed content immediately after a pull, forever.
 * Measured on matinee 2026-08-29 — `push → pull` reported 1 changed of 8.
 *
 * ⭐ Re-banking is the correct answer rather than clearing, because after a pull the
 * on-disk state IS the agreed state: it came from the backend. A push with no edits
 * in between should send nothing, and clearing would make it send everything.
 *
 * @param {object} [opts]
 * @param {object|null} [opts.siteDoc] - the site-content document the pull took; with none, what
 *        was banked for the site's content stays
 * @param {object[]} [opts.recordDocs] - the record documents the pull took; their list items'
 *        identity is banked against the files just written (`readRecordItemUuids`)
 * @param {Map<string,object>} [opts.declarations] - the Models the pull read, by name — so a
 *        site whose foundation is not in the project (a clone's) can be re-banked offline
 * @param {boolean} [opts.contentAgreed] - false when the pull left some page as the files have it
 * @param {object|null} [opts.own] - what the files say more of than the backend holds, with what was
 *        banked for each (`ownReading`'s `banked`): left as it was, for the next push to send
 */
export async function rebankSyncHashes(siteDir, backend = null, { siteDoc = null, recordDocs, declarations, fields = null, contentAgreed = true, own = null } = {}) {
  // ⛔ With the keys this deployment's Sections take, when the caller has them (`deploymentFields`):
  // they shape the document the next push sends (`typed_by_data_key`, `og_title`), so a hash banked
  // without them marks a clone's first push as changed. Until 2026-09-26 a pull banked none.
  const pkg = await comparisonEmit(siteDir, { backend, sendAll: true, declarations, fields })
  // ⭐ And the local unit base, from what this copy would send for the content the pull took, so a
  // refusal after a pull can tell this copy's edits from the backend's. ⛔ Until 2026-10-30 a pull
  // left it empty, and the next refusal said "No record of your last sync" just after one.
  const sendsNow = siteDoc ? sentSiteDocument(pkg) : null
  if (sendsNow) {
    const held = collectSiteUnits(siteDoc)
    const uuids = collectUnitUuids(siteDoc)
    const local = computeUnitHashes(sendsNow)
    for (const path of Object.keys(local)) {
      const was = own?.units[uuids[path]]
      if (was) local[path] = was
      // ⛔ A page the files hold and the backend does not is still to send — one added to a mounted
      // folder since the last push, which the pull reads as it is now. Until 2026-12-20 it was banked
      // with the rest, and the next push said there was nothing to send.
      if (!held.has(path)) delete local[path]
      if (was || !held.has(path)) contentAgreed = false
    }
    if (Object.keys(own?.items || {}).length) contentAgreed = false
    // Where the files have each page and section now that the pull has written them, which is where the
    // app has it wherever they can say so.
    stampUnitUuids(sendsNow, readItemUuids(siteDir, backend))
    writeUnitBases(siteDir, backend, { local, items: { ...itemHashes(sendsNow), ...own?.items }, arrangement: arrangementOf(sendsNow) })
    nameItemsWhereTheyAre(siteDir, backend)
  }
  writeSyncCache(siteDir, backend, onlyWhatThePullTook(siteDir, backend, pkg, recordDocs, { contentTaken: Boolean(siteDoc), contentAgreed, own }), pkg.applied || {})
  // ⭐ And the identity of the records' list items, from the documents the pull just took:
  // the files it wrote hold the stored items in stored order, so the emit over them pairs
  // with each document item for item.
  if (recordDocs?.length) {
    const byUuid = new Map(recordDocs.filter((d) => d?.$uuid).map((d) => [d.$uuid, d]))
    const recordUuids = readBackendState(siteDir, backend).records || {}
    bankRecordItems(
      siteDir,
      backend,
      (pkg.records?.index || []).map((entry) => {
        const uuid = entry.ownId ? recordUuids[entry.ownId] : null
        return { uuid, lists: entry.lists, returned: uuid && !own?.records.has(uuid) ? byUuid.get(uuid) : null }
      })
    )
  }
  return Object.keys(pkg.hashes || {}).length
}

/**
 * The hashes a pull may bank: the tree's, except for what the pull did not take.
 *
 * ⛔ ONLY WHAT CAME FROM THE BACKEND IS AGREED. A record on disk that the backend did not
 * hand back — written since the last push, or one a push had refused — is not in sync
 * because a pull ran. Until 2026-09-26 it was banked with the rest, so every later push
 * skipped it and `uniweb status` said "in sync": a record written before a `uniweb sync`
 * (which pulls, then pushes) never reached the backend. One this backend never accepted —
 * no identity from it — is always sent: a hash it has banked can only be that mistake's.
 * One it did accept keeps what the last push banked. The folder keeps its hash too while
 * it places such a record. A pull that took no records (`--no-records`, a 304) leaves
 * every record's hash as it was, and one that took only records the site's content's. ⛔ Until
 * 2026-12-20 that one banked the site's content as the files say it now, so what a newer version reads
 * in them, or a page added to a mounted folder, was never sent.
 *
 * @param {object[]|undefined} recordDocs - the record documents the pull took
 */
function onlyWhatThePullTook(siteDir, backend, pkg, recordDocs, { contentTaken, contentAgreed, own }) {
  const hashes = { ...(pkg.hashes || {}) }
  const prior = readSyncCache(siteDir, backend)
  const keep = (key) => {
    if (Object.hasOwn(prior, key)) hashes[key] = prior[key]
    else delete hashes[key]
  }
  // ⭐ A site whose files do not hold some page as the backend does — a mounted page the app changed,
  // one held because its file cannot say the change, one the files say more of — is not agreed: its hash
  // is not banked, so the next push sends it, the folder winning where it is read-only and the gate
  // keeping a held page's.
  for (const key of Object.keys(hashes)) {
    if (!key.startsWith('@uniweb/site-content ')) continue
    if (!contentTaken) keep(key)
    else if (!contentAgreed) delete hashes[key]
  }
  const taken = new Set((recordDocs || []).map((d) => d?.$uuid).filter(Boolean))
  const recordUuids = readBackendState(siteDir, backend).records || {}
  let notTaken = 0
  for (const entry of pkg.records?.index || []) {
    if (entry.kind === 'folder') continue // the folder itself — held below while it places one
    const theirs = entry.ownId ? recordUuids[entry.ownId] : null
    const key = `${entry.model} ${entry.id}`
    if (theirs && taken.has(theirs)) {
      if (own?.records.has(theirs)) keep(key)
      continue
    }
    notTaken++
    if (theirs) keep(key)
    else delete hashes[key]
  }
  if (notTaken) for (const key of Object.keys(hashes)) if (key.startsWith('@uniweb/folder ')) keep(key)
  return hashes
}

/**
 * Re-bank the hashes of the records a push sent naming a record it created — `keys`,
 * the emit's `namesNew` — as the next push will hash them, and fingerprint their list
 * items the same way.
 *
 * ⭐ Such a record names its new record by `$ref`, and the backend stores the uuid it
 * mints. The next push names it by that uuid: the same reference, and another hash — so
 * the hash the push banked describes a document no later emit builds, and the next push
 * would send every one of these records again. Re-sending is not harmless: a record's
 * list-section items go without the identity a re-send needs (`identity_required`).
 *
 * ⚖️ Only these keys, over the hashes the push just banked: the site-content lane and
 * the folder are banked as that push sent them, and a caller's own emit options (a
 * publish that does not declare services) are not the comparison emit's.
 */
export async function rebankRecordHashes(siteDir, backend, keys) {
  if (!keys?.length) return
  const pkg = await comparisonEmit(siteDir, { backend, sendAll: true })
  const hashes = { ...readSyncCache(siteDir, backend) }
  for (const key of keys) if (pkg.hashes?.[key]) hashes[key] = pkg.hashes[key]
  writeSyncCache(siteDir, backend, hashes, readAppliedInjections(siteDir, backend))
  // Their list items too: an item that named a new record is fingerprinted anew, each uuid kept
  // at its place (`reprintRecordItems`) — or the next send finds it by place alone.
  const wanted = new Set(keys)
  const recordUuids = readBackendState(siteDir, backend).records || {}
  const bank = readRecordItemUuids(siteDir, backend)
  const reprinted = {}
  for (const entry of pkg.records?.index || []) {
    if (!wanted.has(`${entry.model} ${entry.id}`)) continue
    const uuid = entry.ownId ? recordUuids[entry.ownId] : null
    if (uuid && bank[uuid]) reprinted[uuid] = reprintRecordItems(bank[uuid], entry.lists)
  }
  writeRecordItemUuids(siteDir, backend, reprinted)
}

/**
 * What a push did with the site's `template:` intent — read from the backend's own
 * reply, never inferred from what we sent.
 *
 * The field is `template`, carrying `designated` or `undesignated`, and it is ABSENT
 * when the designation did not move (backend, 2026-09-23).
 *
 * ⛔ TWO STATES, NOT THREE — and silence means "unchanged", never "failed". A push that
 * asks to designate where the backend will not is REFUSED WHOLE, and that refusal
 * carries its own message (§6), so there is no asked-but-skipped state to print here.
 *
 * ⚠️ Backend named the field, not its nesting, so the top level and `report` are both
 * read; and an unrecognized value is printed verbatim rather than dropped, because a
 * state we do not know about rendering as SILENCE is the exact failure this line exists
 * to prevent.
 *
 * @param {object|null} payload - the parsed push/create response
 * @returns {string|null} the state as the backend spelled it
 */
export function templateOutcome(payload) {
  const v = payload?.template ?? payload?.report?.template
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/**
 * What a push wrote, when the backend refused its designation after writing the content — or null.
 *
 * ⭐ A push asking `template: true` is checked twice, before the write and after it, since the push
 * can change what a site made from the template would copy. A refusal at the second check
 * (`template_records_not_copyable`) carries `written`: the body a `200` on that push would have carried
 * about the write, `{ report, site }`, with no `template` [backend, 2026-12-08]. Present, the content
 * was written and is this push's reply; absent, nothing was written. ⛔ Before then the refusal carried
 * nothing of the write, so the CLI banked nothing, and the next push was refused as stale, naming the
 * author's own edit as changed on both sides (measured against a local backend, 2026-12-08).
 *
 * @param {object|null} problem - a parsed refusal
 * @returns {object|null} the reply the write would have had
 */
export function writtenDespiteRefusal(problem) {
  if (problem?.reason !== 'template_records_not_copyable') return null
  const written = problem.written
  return written && typeof written === 'object' && !Array.isArray(written) ? written : null
}

/**
 * The lines naming the records a site made from the template could not copy, each with the
 * backend's `detail`, which is written to be shown. The backend decides which records a copy takes
 * (a sample of what each page shows, not every record in the folder), so these name what it names
 * and count nothing.
 *
 * @param {object} problem - a `template_records_not_copyable` refusal
 * @returns {string[]}
 */
function notCopyableLines(problem) {
  return [
    problem.title || 'These records cannot be copied into a site made from this template:',
    ...(Array.isArray(problem.records) ? problem.records : []).map(
      (r) => `  ${r?.name ?? '(unnamed)'} — ${r?.detail || r?.reason || 'no reason given'}`
    )
  ]
}

/** The sentence for each state the backend can report. */
const TEMPLATE_SAID = {
  designated: 'The backend designated this site as a template.',
  undesignated: 'The backend undesignated this site — it is no longer a template.'
}

/**
 * Submit a site's emitted sync packages over both directional lanes, back-fill the
 * minted uuids, and persist the send-only-changed cache. The HTTP + file-write-back
 * half that `emitSyncPackages` (producer-pure) deliberately omits.
 *
 * @param {object} params
 * @param {object} params.client - BackendClient (carries the origin + the lane methods)
 * @param {string} params.siteDir - the site root (for $uuid write-back + the cache)
 * @param {object} params.pkg - the `emitSyncPackages` result
 *        ({ siteContent, collections, siteContentUuid, hashes })
 * @param {{info,note,error,dim?:Function}} params.report - injected logging
 * @returns {Promise<{ exitCode: number, boundSiteUuid?: string, finalizedTotal: number, wrote: string[], complete?: true }>}
 *   exitCode 1 on any lane failure (already reported, cache NOT persisted); 0 on success.
 *   `complete` once every lane with something to send has landed.
 */
export async function pushSyncPackages({
  client,
  siteDir,
  pkg,
  report
}) {
  const { siteContent, records, siteContentUuid, hashes, applied } = pkg
  const { info, note, error } = report
  const dim = report.dim || ((s) => s)

  const wrote = []
  let finalizedTotal = 0
  // Whether the backend answered a lane with a refusal, rather than the request failing on the way:
  // a refused create made no site (`createSiteFromItsContent`).
  let refused = false
  // Designations the backend refused after writing the content (`writtenDespiteRefusal`) — the
  // content landed, so they are said, and fail the push, once every lane has banked its write.
  const refusedAfterWrite = []
  // Records sent as drafts that the backend stored enabled — reported at the end.
  let draftsNotKept = []
  // ⭐ THE COMMIT THIS PUSH IS MADE FROM — sent with each lane, so the backend can name it on
  // a pull, and kept here as this copy's sync point once a lane lands: what the backend
  // holds descends from it (`utils/sync-point.js`). In a repository it is exactly what is
  // sent: a push sends only committed content (`uncommittedContent`). ⛔ Until 2026-10-18
  // uncommitted edits rode on top of it, and this said it "stays a safe base for them" — but
  // one undone before the next pull read as no change against it, and the pull put it back.
  const repo = repoOf(siteDir)
  const source = repo?.head || null

  // POST one lane via the client and parse the JSON response. `doRequest` is a thunk
  // returning the client's Response promise (so the "Pushing …" line prints before the
  // request fires). The client carries `collision=force` (last-push-wins) and names the
  // site's workspace. Returns the parsed payload, or null on any transport/HTTP/parse
  // failure (already reported).
  // `boundUuid` is set only for the lanes that address an EXISTING site by uuid
  // (content UPDATE, folder push) — never for the CREATE, which has no uuid to be
  // wrong about. It is what lets a 404 be read as "the site this clone is bound to
  // is gone" rather than "the route is missing". `sent` is the package the lane sends,
  // which a refusal for size measures.
  const postLane = async (
    label,
    doRequest,
    explainStale = async () => [],
    { boundUuid = null, reportTemplate = false, sent = null } = {}
  ) => {
    info(`Pushing ${label} to ${dim(client.origin)} …`)
    let res
    try {
      res = await doRequest()
    } catch (err) {
      error(describeRequestError(err, client.origin))
      if (!(err instanceof WorkspaceMismatchError))
        note('Is that the backend you meant? Switch with: uniweb login --server <url>')
      return null
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      // Two unrelated conflicts share HTTP 409, so branch on the machine-readable
      // `reason` — never on `detail`, which is prose the backend may reword.
      // A 401 is read too, for a session made for another of the backend's clients (below).
      // ⛔ Until 2026-11-11 it was not, so that refusal could never be told from any other 401.
      let problem = null
      if ((res.status === 409 || res.status === 400 || res.status === 401 || res.status === 403 || res.status === 413 || res.status === 422 || res.status === 507) && body) {
        try {
          problem = JSON.parse(body)
        } catch {
          /* not a problem document */
        }
      }
      // ⭐ A DESIGNATION REFUSED AFTER THE CONTENT WAS WRITTEN: the refusal carries what a `200`
      // would have said about the write, and that is this lane's reply. Every lane goes on and
      // banks what it wrote, as after a `200`, and the push fails at the end, where it says so.
      const writtenReply = writtenDespiteRefusal(problem)
      if (writtenReply) {
        refusedAfterWrite.push(problem)
        return writtenReply
      }
      refused = true
      // A foundation the site may not take (`foundation_not_licensed`, a 403) or that this
      // backend does not have (`foundation_not_registered`) — said, with what to do next.
      // Before the credential branch below, which a 403 would otherwise reach.
      const attach = describeAttachRefusal(problem)
      if (attach) {
        error(`${label} push refused — ${attach.headline}`)
        for (const step of attach.steps) note(step)
        return null
      }
      // A site the workspace has no room for (`storage_quota_exceeded`) — said with the numbers.
      const space = describeStorageRefusal(problem)
      if (space) {
        error(`${label} push refused — ${space}`)
        return null
      }
      // ⭐ A LINE OF `blueprint.yml` THE BACKEND REFUSES, such as a hook setting its check doesn't
      // read, which the early check leaves to it: named at its place in the file, in the backend's
      // words, on the create and the update alike. ⛔ Until 2026-11-30 it printed as the raw problem
      // document, cut at 800 characters.
      const blueprintLine = res.status === 400 ? refusedBlueprintLine(problem) : null
      if (blueprintLine) {
        error(`${label} push refused — ${blueprintLine}`)
        return null
      }
      // The package carried no identity for records the backend already stores, so
      // applying it would replace every one of them. `ensureItemUuids` is supposed
      // to make this unreachable, so reaching it means that recovery failed — say so
      // rather than surfacing a raw 400.
      // The cache is offering another site's item identities. Recoverable without
      // the user knowing what a sync cache is: the stale maps are unambiguously
      // wrong (they describe a different entity), so clear them and say re-run.
      //
      // Reachable only for a clone broken BEFORE the pre-flight guard existed —
      // an unstamped legacy cache on a bound site, which the guard deliberately
      // leaves alone rather than wiping every existing clone. This is the exit.
      if (problem?.reason === 'item_uuid_conflict') {
        const dropped = clearRemoteSyncState(siteDir, client.origin, boundUuid)
        error(
          `${label} push refused — this copy's sync cache is describing a different site.`
        )
        note('Nothing was written.')
        if (Number.isInteger(problem.stored_entity_id)) {
          note(
            `Item ${problem.item_uuid ?? '(unnamed)'} already belongs to entity ${problem.stored_entity_id}; this push is for entity ${problem.document_entity_id}.`
          )
        }
        if (dropped.length) {
          note(
            `Cleared the stale cache (${dropped.join(', ')}) — re-run the same command and it will push cleanly.`
          )
        } else {
          note(
            'The cache held nothing to clear, so this is not the usual cause — please report it.'
          )
        }
        return null
      }
      if (problem?.reason === 'identity_required') {
        // ⛔ THE REFUSAL IS PER-SECTION, NOT PER-PUSH, AND WE USED TO SAY OTHERWISE.
        //
        // The backend asks, of each section independently: is this section's ENTIRE
        // incoming record set uuid-less while the stored entity already has items in
        // it? So a push can carry correct identity for most of the document and still
        // be refused over one section it stamps none of — and the old wording ("this
        // copy has no record of the site's item identity", "the recovery … could not
        // reach the backend", "`uniweb pull` also restores it") was wrong on all
        // three counts in exactly that case: the copy has identity, no recovery was
        // attempted, and a pull changes nothing.
        //
        // ⭐ THE BACKEND ALREADY SENDS WHAT LOCATES IT — `section_id`,
        // `records_without_uuid`, `stored_items` — and this branch discarded every
        // one of them, so every refusal anyone collected was missing the only fields
        // that say WHERE. (Named by backend in collab framework↔backend,
        // 2026-08-28: "the offending section and both counts have been in the body of
        // every refusal you have collected".)
        const n = problem.records_without_uuid
        const stored = problem.stored_items
        // `section_name` landed backend-side 2026-08-28 (`90e7cd7e`), replacing an
        // i64 row id we could not resolve. The fallback stays for an older backend,
        // not because the swap is pending — it is done.
        const where = problem.section_name ?? problem.section_id
        error(
          `${label} push refused — one section carries no item identity` +
            (where === undefined ? '.' : ` (section ${where}).`)
        )
        if (Number.isInteger(n) && Number.isInteger(stored)) {
          note(
            `That section sent ${n} record(s), none carrying a \`$uuid\`, while ${stored} item(s) are already stored there.`
          )
        }
        note(
          'Nothing was written. Applying it would have replaced the identity of every stored item in that section.'
        )
        // ⚠️ Deliberately NOT "run `uniweb pull`". A pull re-harvests identity from
        // the backend's own document, so it fixes a LOST cache — and does nothing at
        // all when the cache is intact and one section simply has no entry in it,
        // which is the case this message now names. Suggesting it there sends the
        // user to re-fetch a map they already have.
        if (problem.detail) note(String(problem.detail))
        // ⭐ THE SITE'S FOLDER: one entry per record. A push finds an entry's `$uuid` by the record
        // it holds, or by its name when no other entry shares it, so an entry is new only when its
        // record is new to this backend AND its name is new. A record moved to another schema
        // keeps its entry while its file keeps its `$uuid` (`heldTypes`, `@uniweb/build`).
        // ⛔ Until 2026-11-04 this said a placement is new when its record is, and sent the author
        // to an empty folder first, which left the draft with no records. The refusal it answered
        // (2026-10-29) came from files renamed as they moved, with their `$uuid` lines deleted.
        if (label === 'records' && where === 'contents') {
          note(
            "That section is the site's folder, one entry per record. An entry is found by the record it holds, " +
              'or by its name, so records whose files lost their `$uuid` lines and were renamed come back as ' +
              'entries that are all new.'
          )
          note(
            "Put back each file's `$uuid` line (git has it), then push again: a record moved to another schema " +
              'then goes up as a new record, in the place the old one had.'
          )
          note(
            'To replace every record in the folder with new ones instead, push once with the records directory ' +
              'there and holding nothing at all (the push asks, then removes them), then put the records back.'
          )
        }
        return null
      }
      // ⭐ A RECORD KEEPS ITS TYPE. The backend refuses, before writing anything, a record sent with
      // its `$uuid` under another type (`type_changed`). A copy that knows what each record is held
      // as sends a moved one as a new record in the entry it had (`heldTypes`), so this refusal
      // means this copy had not banked that, as no copy had before 2026-11-04. Learn it from the
      // folder, and the next push sends the move.
      if (problem?.reason === 'type_changed') {
        error(`${label} push refused — a stored record would change its type.`)
        if (problem.detail) note(String(problem.detail))
        const learned = await learnHeldTypes({ client, siteDir })
        if (learned) {
          note(
            `This copy now knows the type the backend holds each of ${learned} record(s) as. Push again: a ` +
              'record moved to another schema then goes up as a new record, in the place the old one had in ' +
              "the site's folder, and the backend keeps the old one."
          )
        } else {
          note(
            'A record keeps its type, so a record moved to another schema goes up as a new one: delete the ' +
              '`$uuid` line from its file, keep its name for this push, then push again.'
          )
        }
        return null
      }
      if (problem?.reason === 'stale_base') {
        error(
          `${label} push refused — the backend has newer content than your last pull.`
        )
        // Page-level account, when we can get one. The gate is entity-grained, so
        // without this the user only learns "the document moved" and has no basis
        // for choosing between pulling and forcing.
        const detail = await explainStale(problem)
        for (const line of detail) note(line)
        // ⭐ Items no file path names — a service, a query — come named by their Section's
        // key (`stale_keys`, `{ section, key: { name } }`), so say them by name.
        const keyed = describeStaleKeys(problem.stale_keys)
        for (const line of keyed) note(line)
        if (!detail.length && !keyed.length) {
          const stale = Array.isArray(problem.stale_entities)
            ? problem.stale_entities
            : []
          if (stale.length) {
            note(
              `Changed upstream: ${stale.length} entit${stale.length === 1 ? 'y' : 'ies'} (${stale.join(', ')})`
            )
          }
        }
        note(
          'Nothing was written — the whole push was refused before any change.'
        )
        // Say what will actually work from HERE. Anyone hitting this has local work — it is
        // why they pushed. In a repository a pull merges it with the backend's, committed or
        // not; outside one a pull takes the backend's version over the files.
        if (repo) {
          note("Run `uniweb pull` to merge the backend's changes with yours, then push again.")
        } else {
          note(
            "Outside git, `uniweb pull` takes the backend's version over your files. Put the site under git and a pull merges instead."
          )
        }
        note(
          'To overwrite them anyway, re-run with --force (this discards the upstream edits).'
        )
        return null
      }
      error(`${label} push rejected: HTTP ${res.status} ${res.statusText}`)
      // A session made for another of the backend's clients says so, and names a sign-in. Any
      // other 401 is the credentials, as before; a typed 403 says its own cause (a plan's limit,
      // say), which is not the credentials.
      const anotherClient = await anotherClientsSessionLines(problem, {
        origin: client.origin,
        fromEnv: Boolean(process.env.UNIWEB_TOKEN)
      })
      if (anotherClient) {
        for (const line of anotherClient) note(line)
      } else if (res.status === 403 && typeof problem?.op === 'string' && typeof problem?.detail === 'string' && problem.detail) {
        // ⭐ A 403 NAMING THE OPERATION is the backend refusing this account an operation on the
        // site, which the credentials can't change: its `detail` says what to do. A push that would
        // change whether the site is a template, from an account that may edit the site but not
        // administer it, is refused so before anything is written [backend, 2026-12-08].
        note(problem.detail)
      } else if (res.status === 401 || (res.status === 403 && typeof problem?.reason !== 'string')) {
        note(
          "Credentials weren't accepted — log in again (`uniweb login --server <url>`), or check UNIWEB_TOKEN."
        )
      } else if (res.status === 404 && boundUuid) {
        // The clone is bound to a site the backend does not have. There is no CLI
        // verb that could have removed it — a site is deleted in the Uniweb app,
        // and that is what severs the sync — so the raw 404 leaves the user with
        // no idea that the fix is local and one line.
        //
        // ⛔ ORDER THESE TWO CAUSES, and put the RECOVERABLE one first. Until 2026-08-24
        // this branch named only the deletion and went straight to "clear `$uuid`" — and
        // that advice, followed for the OTHER cause, destroys a live binding: the site is
        // fine, you are simply pointed at the wrong backend, and clearing the uuid orphans
        // it. The uuid sent here is the one this project recorded for THIS origin
        // (sync.json), so another backend's uuid cannot reach it; what does is a site
        // this origin no longer has — deleted there, or a backend rebuilt at the same
        // address. Being logged in to a backend you did not mean is still the cheaper
        // thing to rule out, so it still comes first. (Until 2026-09-21 this paragraph
        // leaned on a scope check against `site.yml::$backend`; both were deleted on
        // 2026-09-20.)
        //
        // ⛔ The fix for a deletion was "clear `$uuid` from site.yml" until 2026-09-21 — a
        // key that left site.yml the day before, so the advice named nothing to clear.
        // The binding is this backend's section of sync.json, and `forget` drops it.
        note(
          `The backend at ${client.origin} has no site with uuid ${boundUuid}.`
        )
        note(
          'Two causes. Check the cheap one first: is this the backend the site lives on?'
        )
        note(
          `  wrong backend  →  uniweb login --server <the right one>   (nothing is lost)`
        )
        note(
          `  deleted there  →  uniweb forget --server ${client.origin}, then push again: it creates a NEW site`
        )
        note('Deleting this folder removes only your local copy, either way.')
      } else if (res.status === 413) {
        // ⭐ TWO LIMITS, ON TWO QUANTITIES, BOTH THE BACKEND'S (backend, 2026-10-23): the
        // request as sent, and the package as its entries inflate. A package refusal names its
        // limit (`package_too_large`, `limit` in bytes), so quote it beside what this package
        // inflates to. A request refusal names none, so say what was sent and quote no limit —
        // a copy of theirs here would be a second constant to drift. The package is already
        // Deflated (`createZip`), so there is no smaller form of it to retry with.
        if (problem?.reason === 'package_too_large') {
          const inflated = humanBytes(inflatedSizeOfUwx(sent))
          const limit = humanBytes(problem.limit)
          note(
            `${inflated ? `This push's content is ${inflated} uncompressed` : "This push's content is too large"} — more than the ${limit ? `${limit} ` : ''}the backend at ${client.origin} takes in one push.`
          )
        } else {
          const size = humanBytes(sent?.length)
          note(
            `${size ? `This push sent ${size}` : 'This push was too large'} — more than the backend at ${client.origin} accepts in one request.`
          )
        }
      } else if (problem?.reason === 'template_records_not_copyable' && Array.isArray(problem.records)) {
        // ⭐ A designation refused before the write — with no `written` (`writtenDespiteRefusal`) — is
        // the whole push refused, each record that could not be copied named (`notCopyableLines`).
        // Until 2026-09-28 this printed the raw problem document, cut at 800 characters.
        notCopyableLines(problem).forEach((line) => note(line))
        note('Nothing was written.')
        return null
      } else if (res.status === 409 && (problem?.title || problem?.detail)) {
        // ⛔ A 409 names its own cause — a reference the store refuses, a rule of the record's type,
        // an append-only section — so it is shown as the backend put it, not explained by us. Until
        // 2026-09-26 every one was explained as "this site's record structure is already established
        // … push it as a new site", a rule the backend no longer has, and it misled over a refused
        // reference. (`stale_base` and `item_uuid_conflict` have their own explanations, above.)
        note([problem.title, problem.detail].filter(Boolean).join(' — '))
        return null
      }
      // ⭐ A CREATE REFUSED FOR A REASON IT TYPES — a plan's limit, content the backend will not take —
      // is named, with the backend's own prose, rather than shown as its raw document. The create is the
      // lane with no site yet (`boundUuid`).
      if (!boundUuid && typeof problem?.reason === 'string') {
        note(
          `The backend refused the site create (${problem.reason})` +
            (typeof problem.detail === 'string' && problem.detail ? `: ${problem.detail}` : '.')
        )
        return null
      }
      if (body) note(body.slice(0, 800))
      return null
    }
    let payload
    try {
      payload = await res.json()
    } catch (err) {
      error(`Could not parse the ${label} response as JSON: ${err.message}`)
      return null
    }
    // The designation outcome rides on the site-content lanes only — the one place
    // the author's `template:` intent was sent.
    if (reportTemplate) {
      const state = templateOutcome(payload)
      if (state) {
        note(
          TEMPLATE_SAID[state] ||
            `The backend reported the template state as "${state}".`
        )
      }
    }
    return payload
  }

  // POST a lane that round-trips entity uuids (content UPDATE + the folder): parse the
  // finalized list (for record back-fill + the changed summary). Returns the finalized
  // array, or null on failure (already reported).
  const pushLane = async (label, doRequest, explainStale, opts) => {
    const payload = await postLane(label, doRequest, explainStale, opts)
    if (payload === null) return null
    const finalized = extractFinalized(payload)
    if (!finalized) {
      error(
        `The ${label} response carried no recognizable finalized list (expected report.finalized[] with index + uuid).`
      )
      note(JSON.stringify(payload).slice(0, 800))
      return null
    }
    const moved = opts?.describeMoved && finalized.some((f) => f.changed === true) ? opts.describeMoved() : null
    if (moved) moved.forEach((line) => note(line))
    else {
      const summary = changedSummary(finalized)
      if (summary) note(`${label}: ${summary}`)
    }
    return finalized
  }

  // Lane 1 — site-content (the site is born here; it must exist before its folder). A
  // known site uuid → UPDATE by uuid; none → CREATE (the backend mints + adopts the site
  // and returns its uuid, which we record in sync.json, under this backend).
  // `boundSiteUuid` carries the minted/known uuid forward to key the folder push.
  let boundSiteUuid = siteContentUuid
  // Post-write tokens harvested from every lane, persisted once at the end so a
  // partial push (lane 1 ok, lane 2 refused) still banks what actually landed —
  // otherwise the next attempt would re-send lane 1 with a base the backend has
  // already moved past, and refuse a push the user just made.
  const newVersions = {}
  // Per-item tokens from the SAME response — the site-content entity's, keyed by item
  // `$uuid`: the whole set this copy now holds (`heldTokens`), which replaces the one
  // it held. Null until that lane lands, which leaves the held set as it was.
  // ⛔ The records lane's are not kept: that lane is gated by its entity version, and
  // until 2026-10-07 they were merged into the same map, which was sent for nothing.
  //
  // ⛔ Both grains must be re-armed from the push, for one reason: a push writes,
  // so every token this clone holds for a record it just changed is now stale. Read
  // on pull only, push 2 classifies that record `pkg != base, host != base` and the
  // backend refuses it — a conflict naming records nobody else touched, on a second
  // push with no edit in between. And it is unrecoverable locally, because the
  // tokens are opaque by contract: a pull would be the only other source, and a
  // pull rewrites the working tree. That is precisely the `--force` habit the gate
  // exists to prevent. Returning the entity `version` on push was added to fix this
  // exact shape one grain up (see delivery-lane.md "Both feed directions are
  // load-bearing"); the item grain had the same hole until backend `d7e46335`
  // started echoing `item_versions` here.
  let heldItemVersions = null
  const harvest = (finalized) => {
    for (const f of finalized || []) {
      // NOT gated on `changed`: the backend pins "zero-write ⇒ version unmoved", so a
      // no-op resubmit hands back the value we already hold. (The site-content lane
      // filters first, `harvestSiteContent`.)
      if (f.uuid && f.version) newVersions[f.uuid] = f.version
    }
  }
  // Both grains land together, at every point the old code banked the entity one — and
  // with them the commit they describe.
  // ⛔ `point: false` where a lane was refused after another landed: the commit then describes
  // one lane and not the other, and as the base it would read what the refused lane lacks as
  // the backend's removal — measured, a pull after a push whose records were refused reverted
  // the record edits, exit 0. The versions of the lane that landed are still banked.
  const mergeHarvested = ({ point = true } = {}) => {
    mergeBaseVersions(siteDir, client.origin, newVersions)
    if (heldItemVersions) writeItemBaseVersions(siteDir, client.origin, heldItemVersions)
    if (point && source && (Object.keys(newVersions).length || heldItemVersions)) writeSyncPoint(siteDir, client.origin, source)
  }
  // ⛔ The site-content lane banks only the tokens for content this copy holds — the
  // document we sent against the one the backend stored (`heldTokens`, and the two
  // losses banking everything caused). What the backend kept for someone else is
  // collected here, to re-base attribution and to say so.
  const sentSiteDoc = siteContent ? entityDocFromUwx(siteContent.buffer) : null
  const notHeld = { kept: [], foreign: [], removed: [] }
  // What this copy last synced, by the paths its files have now: a page the developer renamed or moved since
  // is still under its old one there until this push lands (`followMoves`).
  const renamed = renamedSince(sentSiteDoc, readItemUuids(siteDir, client.origin))
  const unitBases = () => {
    const bases = readUnitBases(siteDir, client.origin)
    return { ...bases, local: underNewPaths(bases.local, renamed), remote: underNewPaths(bases.remote, renamed) }
  }
  // ⭐ WHAT THE BACKEND REMOVED, beside the file it came from. A backend that cleans each
  // rich-text write to the vocabulary answers what it took out of each item
  // (`finalized[].cleaned`). The push never writes the returned document over the file, so the
  // file still holds it, and only this says so — on every push that sends it again.
  let toldRemoved = false
  const reportRemovals = (removals) => {
    for (const r of removals) note(`! ${r.where}${r.locale ? ` (${r.locale})` : ''}: ${r.says}`)
    if (removals.length && !toldRemoved) {
      note('Your files still hold what the backend removed; a pull would write them without it.')
      toldRemoved = true
    }
  }
  const reportSiteContentRemovals = (finalized) =>
    reportRemovals(
      siteContentRemovals({ finalized, sent: sentSiteDoc }).map((r) => ({
        ...r,
        where: r.unit ? unitFilesOf(siteDir, r.unit)[0] || r.unit : 'the site'
      }))
    )
  const harvestSiteContent = (finalized) => {
    // Read before `settleSiteContent` moves the bases on to this push.
    const unchanged = statedAsLastSynced(sentSiteDoc, unitBases())
    for (const f of finalized || []) {
      const held = heldTokens({
        sent: sentSiteDoc,
        written: f.document,
        version: f.version,
        itemVersions: f.itemVersions,
        held: heldItemVersions ?? readItemBaseVersions(siteDir, client.origin),
        unchanged
      })
      harvest([{ ...f, version: held.version }])
      if (held.itemVersions) heldItemVersions = held.itemVersions
      for (const kind of Object.keys(notHeld)) notHeld[kind].push(...held[kind])
    }
  }
  // The backend's post-write copy of the site-content document, kept for the
  // remote-side unit base (see writeUnitBases).
  let siteFinalizedDoc = null
  // The document this push sent, with the `$uuid` of what it created in it (`withIdentity`).
  let stated = null
  // ⭐ WHAT THE SITE-CONTENT LANE LANDED IS SETTLED THE MOMENT IT LANDS — its query and item
  // identity, its unit bases and the files it now holds as synced — on either path to it.
  // ⛔ Until 2026-09-25 the item identity and the bases were settled at the END, after the
  // records lane, so a records lane that was refused returned before them: the pages were
  // stored, their identity was saved nowhere, and every later push sent them without it and
  // was refused — "one section carries no item identity (section pages)" — while the
  // queries, banked at once, were kept. And the queries were banked on the update path
  // only, so a site created with no media never saved theirs.
  const settleSiteContent = () => {
    if (renamed.size) setBackendMap(siteDir, client.origin, 'items', underNewPaths(readItemUuids(siteDir, client.origin), renamed))
    // ⭐ BANK COLLECTION-DECLARATION IDENTITY, the sibling of the folder's placements
    // below. These items have no file to back-fill into — they all come from one
    // `collections/collections.yml` — so the only place their `$uuid` can live is
    // `sync.json` (this backend's `queries` map), keyed by the name the backend enforces
    // unique. Without it every push after the first re-sends the whole `collections`
    // section uuid-less and is refused.
    if (siteFinalizedDoc) {
      writeQueryUuidsFrom(siteDir, client.origin, siteFinalizedDoc, { stated: sentSiteDoc })
      // ⭐ THE SERVICES THIS COPY NOW HOLDS, `{ name: $uuid }`: those the push stated and
      // those held before, as the site returned them (`heldServices`). A service added on
      // the site since this copy's last pull is left out — held, the next push would state
      // it off, switching off a service nobody here has seen. Replaced, not merged.
      // ⭐ AND THAT THE SITE HOLDS THE HIDING ITS STRICT `pages:` LISTS GIVE (`strictListsHide`, in
      // the committed `sync.json`, so a teammate's copy knows it too): each page such a list leaves
      // out is now out of every menu there, so from here on one the site shows is one the app
      // showed, which a pull adds to its list. A site pushed before 2026-12-06 holds those pages
      // shown, and a pull keeps them the list's (`@uniweb/build`'s `site-project.js::strictListPlan`).
      updateBackendState(siteDir, client.origin, {
        services: heldServices({
          written: siteFinalizedDoc.services,
          sent: Array.isArray(sentSiteDoc?.services) ? sentSiteDoc.services : [],
          prior: readBackendState(siteDir, client.origin).services
        }),
        strictListsHide: true
      })
    }
    // ⭐ WHAT A PULL HELD ENDS WHEN A PUSH SENDS THE FILES' VERSION. A push that left nothing out
    // (`heldLeftOut`) either held nothing or was forced, and then sent each held page's files over
    // the app's version: the site holds the files' version now, so nothing is left to keep out of the
    // next push, and the next pull records afresh what it holds. ⛔ Until 2026-11-05 a forced push left
    // `heldUnits` as the pull wrote them while banking a version for each page it sent, and the next
    // plain push left those pages out with their versions: a deletion.
    if (!(pkg.heldLeftOut || []).length && Object.keys(readHeldUnits(siteDir, client.origin)).length) {
      writeHeldUnits(siteDir, client.origin, {}, [])
    }
    // Re-base the page attribution: our emitted document and the backend's post-write
    // copy of it are the two sides' new agreed state.
    const patch = {}
    const ours = sentSiteDoc
    if (ours) Object.assign(patch, { local: computeUnitHashes(ours), items: itemHashes(ours) })
    // `finalized[].document` is the backend's own representation, read back from
    // the stored row — the only remote-side base a push can produce.
    const theirs = siteFinalizedDoc?.pages ? siteFinalizedDoc : null
    if (theirs) {
      const paths = ours ? pairedPaths(ours, theirs) : new Map()
      patch.remote = underOurPaths(computeUnitHashes(theirs), paths)
      // A unit the backend kept for someone else, holds and we do not, or no longer holds, is not
      // agreed state: its remote base stays where it was, so a refusal names it as changed, added or
      // removed upstream.
      const before = unitBases().remote
      for (const path of [...notHeld.kept, ...notHeld.foreign, ...notHeld.removed]) {
        if (before[path]) patch.remote[path] = before[path]
        else delete patch.remote[path]
      }
    }
    // Where the files had each page and section when this went, each one new to the backend by the id it
    // was just given.
    if (ours) stated = withIdentity(ours, theirs)
    if (stated) patch.arrangement = arrangementOf(stated)
    if (Object.keys(patch).length) writeUnitBases(siteDir, client.origin, patch)
    // The backend's post-write document carries `$uuid` per item at every nesting
    // level, so the push that just landed also re-arms identity for the next one.
    // An item that no longer exists must not keep a uuid that would re-target something
    // else, so a unit this push deleted leaves the map; one the site removed, and these files
    // still state, stays until a pull (`writeItemUuidsFrom`).
    if (theirs) writeItemUuidsFrom(siteDir, client.origin, theirs, { stated: sentSiteDoc })
    else {
      // ⛔ BANKING IS BEST-EFFORT AND ITS FAILURE USED TO BE SILENT — say it here,
      // because the cost lands two commands away and names something else.
      //
      // Without `finalized[0].document` (carrying `pages`) this push banks NO item
      // identity. The push still reports success. The next `push`/`publish` then
      // emits with no `$uuid` per item, and the backend refuses — correctly, since
      // silently re-identifying every stored row is far worse. But that refusal
      // reads as a stale-token or a producer bug, with nothing pointing back at the
      // push that failed to bank.
      //
      // ⚠️ We cannot tell WHY it is absent from here — a response shape that
      // changed, a lane that shipped nothing, a backend that does not echo the
      // document. Report the observable fact and let the operator carry it.
      note(
        'identity not banked: this push returned no post-write document, so no per-item ' +
          '$uuid was stored. The next push or publish will be identity-blind and the backend ' +
          'may refuse it. `uniweb pull` re-arms identity if that happens.'
      )
    }
  }
  if (siteContent) {
    if (siteContentUuid) {
      const finalized = await pushLane(
        'site-content',
        () =>
          client.updateSiteContent(siteContentUuid, siteContent.buffer, { source }),
        (problem) =>
          explainStaleSiteContent({
            client,
            siteDir,
            localBuffer: siteContent.buffer,
            uuid: siteContentUuid,
            bases: unitBases(),
            places: problem?.stale_places
          }),
        {
          boundUuid: siteContentUuid,
          reportTemplate: true,
          sent: siteContent.buffer,
          // Read before `settleSiteContent` moves the bases on to this push.
          describeMoved: sentSiteDoc
            ? () =>
                describeContentMoved(siteDir, sentSiteDoc, unitBases().local, {
                  // Still the last push's: this one banks its own when it ends.
                  before: readAppliedInjections(siteDir, client.origin),
                  now: applied
                })
            : null
        }
      )
      if (!finalized) {
        mergeHarvested()
        return { exitCode: 1, finalizedTotal, wrote }
      }
      harvestSiteContent(finalized)
      reportSiteContentRemovals(finalized)
      siteFinalizedDoc = finalized[0]?.document || null
      finalizedTotal += finalized.length
      settleSiteContent()
    } else {
      const payload = await postLane(
        'site-content',
        () => client.createSiteContent(siteContent.buffer, { source }),
        undefined,
        { reportTemplate: true, sent: siteContent.buffer }
      )
      if (payload === null) return { exitCode: 1, finalizedTotal, wrote, refused }
      const minted = extractMintedSiteUuid(payload)
      if (!minted) {
        error(
          'The create response carried no minted site-content uuid — cannot record the site identity or push its folder.'
        )
        note(JSON.stringify(payload).slice(0, 800))
        return { exitCode: 1, finalizedTotal, wrote }
      }
      writeSiteEntityUuid(siteDir, client.origin, minted)
      updateSyncCache(siteDir, client.origin, { siteUuid: minted })
      boundSiteUuid = minted
      wrote.push('recorded the site in sync.json')
      // The site is created here, by its content, on every first push and publish
      // (`createSiteFromItsContent`), so its owner is recorded here too. The backend
      // echoes `org`/`hosts_free` top-level, beside `report` and `site` (NOT beside
      // `finalized`, which lives at report.finalized).
      const createdOrg = await recordAndDescribeOwner({ client, siteDir, payload, note })
      if (createdOrg)
        wrote.push(`recorded its owner (${createdOrg}) in sync.json`)
      const createdFinalized = extractFinalized(payload)
      harvestSiteContent(createdFinalized)
      reportSiteContentRemovals(createdFinalized)
      siteFinalizedDoc = createdFinalized?.[0]?.document || null
      finalizedTotal += createdFinalized?.length ?? 1
      settleSiteContent()
    }
  }

  // Lane 2 — collections (the @uniweb/folder + the records it references), keyed by the
  // site-content uuid. On a brand-new site the backend creates the folder on this first
  // push. Records round-trip their own $uuid (back-filled into source files); the folder
  // itself has no uuid (the backend owns it).
  if (records) {
    if (!boundSiteUuid) {
      error(
        'Cannot push records — the site has no uuid yet. Push the site-content lane first.'
      )
      return { exitCode: 1, finalizedTotal, wrote }
    }
    const finalized = await pushLane(
      'records',
      () => client.pushFolder(boundSiteUuid, records.buffer, { source }),
      // Loaded when it is needed: it reads the backend as `uniweb status` does, from this module's state.
      async () => (await import('./app-changes.js')).explainStaleRecords({ client, siteDir }),
      { boundUuid: boundSiteUuid, sent: records.buffer }
    )
    if (!finalized) {
      mergeHarvested({ point: false })
      return { exitCode: 1, finalizedTotal, wrote }
    }
    harvest(finalized)
    reportRemovals(
      recordRemovals({ finalized, sent: submittedDocsFromUwx(records.buffer) }).map((r) => {
        const entry = records.index?.[r.index]
        const file = entry?.sourceFile
        return { ...r, where: file ? (isAbsolute(file) ? relative(siteDir, file) : file) : entry?.id || 'a record' }
      })
    )
    const bf = backfillEntityUuids({ index: records.index, finalized })
    // What the map named before this push updates it: a moved record's old entity, which the map
    // stops naming below, is still this copy's to retire (`retireUnplaced`).
    const ownedBefore = Object.values(readBackendState(siteDir, client.origin).records || {})
    // ⭐ Record which uuid THIS backend minted for each record, keyed by the record's
    // own id. The file keeps that own id; the next push to this backend sends the
    // mapped uuid, and a push to another backend sends none so that one mints its own.
    if (bf.mapped && Object.keys(bf.mapped).length) {
      updateBackendMap(siteDir, client.origin, 'records', bf.mapped)
    }
    for (const w of bf.warnings) note(`! ${w}`)
    for (const d of bf.deferred) note(`↷ ${d.id ?? `#${d.index}`}: ${d.reason}`)
    // ⭐ BANK THE RECORDS' LIST ITEMS: each item's `$uuid` in the document the backend returned,
    // paired by place with the lists as sent — so the next send of a record updates its items
    // rather than being refused for replacing them (`readRecordItemUuids`).
    bankRecordItems(
      siteDir,
      client.origin,
      finalized.map((f) => ({
        uuid: f?.uuid,
        lists: Number.isInteger(f?.index) ? records.index?.[f.index]?.lists : null,
        returned: f?.document
      }))
    )
    draftsNotKept = bf.notKeptAsDrafts || []
    if (bf.updated.length)
      wrote.push(`wrote ${bf.updated.length} record file(s)`)
    // ⭐ BANK THE FOLDER'S PLACEMENT IDENTITY. The records carry their own `$uuid`
    // in their source files and map it per backend (above); the folder's ITEMS have nowhere to
    // be written, so they are banked here from the document the backend just
    // returned.
    //
    // ⛔ Without this a `publish` after a `push` is refused: send-only-changed
    // skips the unchanged records and re-sends the folder ALONE, its `contents`
    // items carry no `$uuid`, and a `multi` item without one reads as new — so
    // the backend refuses rather than replacing every placement. Reproduced on a
    // live manor 2026-08-27; the identities were on the wire all along.
    //
    // ⭐ FOUND BY ITS `$schema`, as a pull finds it. A folder a push emptied comes back with no
    // `contents` at all, `{ $uuid, $schema }`, and read as holding none it clears what this copy
    // banked. ⛔ Until 2026-12-08 it was found by its `contents`, so an emptied folder was never
    // banked: the copy went on naming the records the push took out, and every later push asked to
    // remove them again and stopped without `--yes` (measured on a local backend that day).
    const folderDoc = finalized.find((f) => f?.document?.$schema === '@uniweb/folder')?.document
    if (folderDoc) {
      writeFolderPlacements(siteDir, client.origin, folderDoc)
      // What the folder places now, and so which records this push took out of it.
      retireUnplaced(siteDir, client.origin, writeHeldTypes(siteDir, client.origin, folderDoc), { ownedBefore })
      // ⭐ A LINK RECORD'S IDENTITY is its folder entry's `$uuid`, banked as a record's is: into
      // its file the first time, then mapped per backend (`link-records.js`, 2026-09-28).
      if (records.links?.length) {
        const lb = backfillLinkUuids({ links: records.links, folderDoc })
        if (Object.keys(lb.mapped).length) updateBackendMap(siteDir, client.origin, 'records', lb.mapped)
        for (const w of lb.warnings) note(`! ${w}`)
        if (lb.updated.length) wrote.push(`wrote ${lb.updated.length} link file(s)`)
      }
      // ⭐ …and a FILE RECORD's: a file cannot carry it, so it is banked per backend by the file's
      // path (`sync.json` `files`; `file-records.js`, 2026-09-28).
      if (records.files?.length) {
        const fb = bankedFileUuids({ files: records.files, folderDoc })
        if (Object.keys(fb).length) updateBackendMap(siteDir, client.origin, 'files', fb)
      }
    }
    finalizedTotal += finalized.length
  }

  // Persist the full content-hash map so the next push skips unchanged entities,
  // then bank the post-write tokens so the NEXT push carries a current base.
  // Entities absent from finalized[] (skipped, or not editable) keep their cached
  // value — absence is not invalidation.
  // ⭐ After a designation refused once the content was written, everything is banked as after a
  // `200` except the site-content's hashes: the next push sends the site's content again, and with
  // it `template: true`, which the backend checks again. Banked, the next push would skip it and
  // never ask.
  const banked = refusedAfterWrite.length
    ? Object.fromEntries(Object.entries(hashes || {}).filter(([key]) => !key.startsWith('@uniweb/site-content ')))
    : hashes
  writeSyncCache(siteDir, client.origin, banked, applied)
  // A record that named a record this push created is banked as the next push will send
  // it — by that record's uuid, which the back-fill above just recorded.
  if (records && pkg.namesNew?.length) {
    try {
      await rebankRecordHashes(siteDir, client.origin, pkg.namesNew)
    } catch (err) {
      note(`! Could not re-bank ${pkg.namesNew.length} record(s) that name a new record: ${err.message}. The next push sends them again.`)
    }
  }
  mergeHarvested()
  // (The site-content lane's own state was settled when it landed — `settleSiteContent`.)
  // What the backend holds that this copy doesn't. None of it was overwritten, and no
  // later push will overwrite it — but the files are behind until a pull.
  // A page a pull held is not one of these: the push left it out and said so (`noteHeldLeftOut`), and a pull
  // cannot take it, so naming it here asked for a pull that holds it again (measured 2026-11-05).
  const heldIds = new Set(readHeldItems(siteDir, client.origin))
  const heldAt = new Set(
    Object.entries(siteFinalizedDoc ? collectUnitUuids(siteFinalizedDoc) : {})
      .filter(([, uuid]) => heldIds.has(uuid))
      .map(([path]) => path)
  )
  // Named by the file it is in here, not by its id (`unitFilesOf`).
  const filesNamed = (units) => [...new Set(units.map((p) => (p === 'site.yml' ? p : unitFilesOf(siteDir, p)[0] || p)))].sort().join(', ')
  const othersChanged = [...notHeld.kept, ...notHeld.foreign].filter((p) => !heldAt.has(p))
  const othersMoved = movedApart(stated, siteFinalizedDoc, { label: (unit) => unitFilesOf(siteDir, unit)[0] ?? unit })
  if (othersChanged.length) note(`Changed on the backend by someone else, not in your files yet: ${filesNamed(othersChanged)}`)
  if (othersMoved.length) note(`Moved on the backend by someone else, not in your files yet: ${othersMoved.join('; ')}`)
  if (notHeld.removed.length) note(`Removed on the backend by someone else, still in your files: ${filesNamed(notHeld.removed)}`)
  if (othersChanged.length || othersMoved.length || notHeld.removed.length) {
    note('Take them with `uniweb refresh` (or `uniweb pull`). Until then, pushing leaves them as they are.')
  }
  // ⛔ A DESIGNATION REFUSED AFTER THE WRITE FAILS THE PUSH, here, for the reason a draft does
  // below: the content landed and is banked, and what the author asked for was not done, so a
  // publish must not go live on top of it.
  for (const problem of refusedAfterWrite) {
    error("This push's content was written, but the backend did not make the site a template.")
    notCopyableLines(problem).forEach((line) => note(line))
    note('The site is not a template. The next push asks again.')
  }
  // ⛔ A DRAFT THE BACKEND STORED ENABLED FAILS THE PUSH, and only here, after every
  // piece of sync state above is banked: the push itself happened, and the next one must
  // see it. What must not happen is a publish that goes live on top of it, which is why
  // the exit code carries it (publish stops on anything but 0). The files keep their
  // `draft: true` (see backfillEntityUuids).
  if (draftsNotKept.length) {
    const one = draftsNotKept.length === 1
    const shown = draftsNotKept.map((p) => (isAbsolute(p) ? relative(siteDir, p) : p))
    error(
      `This backend did not keep ${one ? 'a record' : `${shown.length} records`} as a draft, ` +
        `so ${one ? 'it' : 'they'} would be delivered once the site is published:\n  ` +
        shown.join('\n  ') +
        '\n  The backend does not support `draft: true` yet. Once it does, push again with --all.'
    )
    return { exitCode: 1, boundSiteUuid, finalizedTotal, wrote, complete: true }
  }
  return { exitCode: refusedAfterWrite.length ? 1 : 0, boundSiteUuid, finalizedTotal, wrote, complete: true }
}

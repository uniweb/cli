/**
 * uniweb pull — bring the backend's copy of a site back to canonical files.
 *
 * The read-side mirror of `uniweb push`. The project's identity on a backend — its
 * site-content uuid, in that backend's section of `sync.json` — keys BOTH pull lanes
 * (the backend owns the site's `@uniweb/folder` and resolves it from the site-content
 * uuid, so no file names the folder). It GETs the two lanes and projects
 * the returned documents back to files via the framework's projection layer
 * (`@uniweb/build/uwx`):
 *
 *   - content lane → `siteContentDocumentToProject` (site.yml/theme.yml/head.html,
 *     pages/**, layout/**), and
 *   - folder lane  → `recordsToProject` (the folder + record files).
 *
 * ⭐ IN A GIT REPOSITORY, A PULL IS A MERGE — of the backend's content, as a commit, into
 * the branch. The backend's documents are written onto the BASE: the newest sync point
 * the history holds, the last state of the site this history shares with the backend
 * (`utils/sync-point.js`). That happens in a stand-in, never in the working tree, so the
 * result differs from the base exactly where the backend changed something; it is
 * committed — a new sync point — and merged with git's own merge, whose merge base is
 * the base. So what either side added, changed, deleted or renamed is merged as git
 * merges it: edits to different parts of a file combine silently, only a genuine overlap
 * gets conflict markers (and a non-zero exit), and a file the base never had — a
 * teammate's new section, your uncommitted one — is never pruned. Uncommitted work is
 * stashed for the merge and put back (`--autostash`).
 *
 * ⛔ Until 2026-10-17 a pull here was a checkout that refused over uncommitted work, and
 * `--merge` three-way merged each file against the version this copy's last pull wrote —
 * a per-machine record, with HEAD where it had none. Committed work outside it was
 * lost: a teammate's new section pruned, a committed record edit overwritten, a fresh
 * clone's committed work reverted (`test/pull-merge-base.test.js`).
 *
 * A history with no sync point — a project synced before there were any, or one whose
 * sync merges were rebased away — merges with no base: a file both sides hold alike
 * merges without a word, and every difference is a conflict to settle. `--force` takes
 * the backend's version whole, and leaves a sync point.
 *
 * Outside a repository there is nothing to merge against: a pull reconciles the files to
 * the backend — section bodies rewritten, pages, sections and records the backend no longer
 * has DELETED (`--no-delete` keeps them; an empty or partial payload never wipes the tree) —
 * and asks first, unless nothing there is the author's (`pull-written.js`).
 *
 * `uniweb login && uniweb pull`. Run from a site, or a workspace with one site.
 *
 * Usage:
 *   uniweb pull                          GET both lanes; in git merge them, else write them
 *   uniweb pull --no-records             Pull pages only; skip the folder (records) lane
 *   uniweb pull --no-delete              Keep files with no backend item
 *   uniweb pull --force                  Take the backend's version, discarding local changes
 *   uniweb pull --dry-run                In git, name each file it would change (a YAML file's keys
 *                                        too, and whether this copy changed it too); write nothing
 *
 * The content + folder pull lanes are both keyed by the site's uuid on that backend
 *   (sync.json).
 * Backend: the one you are logged in to — UNIWEB_SERVER overrides it for a script
 *   (resolveBackendOrigin). Auth: UNIWEB_TOKEN  >  the stored session  >  `uniweb login`.
 *   No `--server` or `--token`: switching and signing in are `uniweb login`.
 *
 * A project that never pushed has no `$uuid` to pull by — pull is a no-op with a
 * clear message. The backend serves each lane as a `.uwx` (ZIP: `manifest.json` +
 * `entities/<uuid>.json`); `readPullDocuments` reads the entity files out of it, with
 * a tolerant JSON fallback (`extractDocument` / `splitRecordsPull`). Verified live
 * against the playground backend, 2026-06-17.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { join, dirname, relative, resolve, posix, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import yaml from 'js-yaml'
import { downloadMissingAssets, downloadFileRecords } from '../backend/asset-download.js'
import {
  readBackendState,
  siteContentDocumentToProject,
  dataBlockModels,
  siteDefaultSectionType,
  recordsToProject,
  readSiteFoundationDeclarations,
  siteSelfScope,
  readZip,
  computeUnitHashes,
  collectUnitUuids,
  arrangementOf,
  documentSchema
} from '@uniweb/build/uwx'
import {
  readWritten,
  recordWritten,
  isPullOutput
} from '../utils/pull-written.js'
import {
  makeModelResolver,
  ensureRegisteredFoundation,
  deploymentFields,
  entityHashes,
  rebankSyncHashes,
  readQueryUuids,
  writeQueryUuidsFrom,
  mergeBaseVersions,
  writeItemBaseVersions,
  pulledItemVersions,
  readItemUuids,
  writeHeldUnits,
  heldUnitBaseline,
  writeUnitBases,
  commitWriteBacks,
  reportWriteBacks,
  writeItemUuidsFrom,
  writeFolderPlacements,
  writeHeldTypes,
  readItemBaseVersions
} from '../backend/site-sync.js'
import { ownReading } from '../backend/own-reading.js'
import { resolveWorkspace } from '../backend/workspace.js'
import { siteRoots, sentRoots, laneRoots, unsentPaths, pageRoots, writableMounts, refusedMountLines, heldMountLines, levelsAboveRepository } from '../utils/site-roots.js'
import { sectionFilesNamedTwice, describeSectionsNamedTwice } from '@uniweb/build/site'
import {
  repoOf,
  mergeInProgress,
  unmergedPaths,
  ignoringRepo,
  isAncestor,
  historySyncPoint,
  movedFrom,
  siteTreeIn,
  madeOnto,
  baseFor,
  openStandIn,
  fileAt,
  mergeSyncPoint,
  mergeStopper,
  nestedBase,
  recordNestedPins,
  takeSyncPoint,
  strayFiles,
  bringStrays,
  addedFiles,
  placeAdded,
  clearRemovedPages,
  snapshotFiles,
  changedInFiles,
  filesDifferFrom,
  readSyncPoint,
  writeSyncPoint
} from '../utils/sync-point.js'
import { behindLines, mountedRepositories } from '../utils/mounted-repositories.js'
import { isNonInteractive } from '../utils/interactive.js'
import {
  BackendClient,
  describeRequestError,
  refusalDetail,
  SOURCE_HEADER,
  WorkspaceMismatchError
} from '../backend/client.js'
import { resolveSiteDir as defaultResolveSiteDir } from './deploy.js'
import { checkFlags } from '../utils/flag-guard.js'
import {
  syncedElsewhere
} from '../utils/site-identity.js'

const FOLDER_MODEL = '@uniweb/folder'

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  blue: '\x1b[36m'
}
// Looked up at each call, so a caller that captures the console captures these too — and
// silent while a probe runs (`probePull`), which answers by what it returns. What it would
// have said went wrong is kept (`quietErrors`), so a dry run whose probe stopped can say why.
let quiet = false
let quietErrors = []
const log = (...a) => quiet || console.log(...a)
const success = (m) => log(`${colors.green}✓${colors.reset} ${m}`)
const error = (m) => (quiet ? quietErrors.push(m) : console.error(`${colors.red}✗${colors.reset} ${m}`))
const info = (m) => log(`${colors.blue}→${colors.reset} ${m}`)
const note = (m) => log(`  ${colors.dim}${m}${colors.reset}`)

function flagValue(args, name) {
  const eq = args.find((a) => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const i = args.indexOf(name)
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith('-'))
    return args[i + 1]
  return null
}

// Whether this pull should fetch the asset bytes it does not have.
//
// Two levers, and they are deliberately not the same kind of thing:
//   - `site.yml::assets.download: false` — the PROJECT's standing choice. "We do
//     not keep the bytes here" is usually a property of a repo, not of a run, and
//     a property of a repo belongs in a file every clone reads.
//   - `--no-assets` — the RUN's override, for CI and one-off checkouts, where the
//     project's answer is right and this invocation is the exception.
//
// The flag can only turn fetching OFF. A project that declared `download: false`
// meant it, and a flag that could silently re-enable it would make the declared
// setting advisory.
function shouldFetchAssets(args, siteDir) {
  if (args.includes('--no-assets')) return false
  try {
    const cfg = yaml.load(readFileSync(join(siteDir, 'site.yml'), 'utf8'))
    if (cfg?.assets?.download === false) return false
  } catch {
    /* no site.yml, or unreadable — fetching is the default */
  }
  return true
}

// Read a top-level `$uuid:` scalar from a YAML file.
//
// ⛔ THREE STATES, AND COLLAPSING THEM TO `null` IS A LIE TO THE USER.
// This returned `null` on any throw, so a site.yml that EXISTS and carries a
// `$uuid:` line but does not PARSE was reported as "this project has no $uuid
// yet. Run `uniweb push` first." — advice that is wrong, and actively harmful
// on a cloned site, since `push` would send an empty tree at the uuid the file
// already holds.
//
// It is also invisible: the user greps the file, sees `$uuid:`, and disbelieves
// the CLI. The clone suite's own comment records an earlier round of exactly
// this ("an unquoted `@…` scalar matched a regex here while the file did not
// parse, and `pull` then found no `$uuid`") — that CAUSE was fixed by quoting
// the ref; the SYMPTOM stayed reachable by any other parse error.
// Re-surfaced 2026-09-18 by the backend lane, whose clone wrote a `$uuid:` and
// whose pull then said there was none.
//
// ⇒ Name the state. A missing file and a `$uuid`-less file are "no uuid"; a
// file that will not parse is an error with the parser's own message.
function readYamlUuid(filePath) {
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return { uuid: null } // no site.yml — genuinely nothing to pull
  }
  let obj
  try {
    obj = yaml.load(text)
  } catch (err) {
    return { uuid: null, unparsed: err.message.split('\n')[0] }
  }
  // Only whether site.yml parses. The uuid itself lives in sync.json now.
  return { uuid: null }
}

// Conditional-pull ETag cache (gitignored `.uniweb/pull-cache.json`): the last ETag
// seen per lane. The ETag is OPAQUE — cached and echoed verbatim in If-None-Match,
// never parsed or recomputed (the backend owns the hash; the client treats it as a
// token). A missing cache just means a full (unconditional) pull.
function pullCachePath(siteDir) {
  return join(siteDir, '.uniweb', 'pull-cache.json')
}
// ⛔ VERSION 2 DISOWNS EVERY ETAG A VERSION-1 PULL WROTE. Before 2026-09-23 a merge that
// kept a local file whole — every one, in the default layout — still cached the ETag of
// content it never took. Every later pull then answered 304 and the file never caught up.
// Ignoring those once costs one full pull. (In a repository an ETag is echoed only while
// the sync point it was banked with is in the history — see `cacheHolds` below.)
// ⛔ VERSION 3 DISOWNS THOSE OF A PULL THAT READ NOTHING OF `@`. Before 2026-10-31 a pull took a
// translation the app had flagged for current, and kept nothing of `@`. A site that has not moved
// since would answer 304, and its next push would remove what the app keeps there.
// ⛔ VERSION 4 DISOWNS THOSE OF A PULL THAT KEPT A REMOVED RECORD'S FILE. Before 2026-11-13 a pull took
// a folder without a record this copy had pushed, and left the record's file and its mapping, and the
// `$uuid` of the entry the app removed, which the next push stamped back on. A folder that has not
// moved since would answer 304, and neither would ever go (`recordsToProject`'s `prune`,
// `writeFolderPlacements`).
const PULL_CACHE_VERSION = 4
export function readPullCache(siteDir) {
  try {
    const obj = JSON.parse(readFileSync(pullCachePath(siteDir), 'utf8'))
    return obj && typeof obj === 'object' && obj.version >= PULL_CACHE_VERSION ? obj : {}
  } catch {
    return {}
  }
}

/**
 * Whether the ETags this copy banked still describe its files — the condition a
 * conditional GET is sent on. Outside git, always. In a repository, only while HEAD's
 * history holds the sync point they were banked with: a merge abandoned, a branch reset,
 * and the backend did not move but the files did. And only while that sync point holds the
 * site where it is now: after a move, a pull that heard 304 would never record the new path.
 *
 * One rule for both readers of the lanes — this pull and `uniweb status`, which asks the
 * same question without taking the answer.
 */
export function etagsHold(siteDir, origin, repo = repoOf(siteDir)) {
  if (!repo) return true
  const held = readSyncPoint(siteDir, origin)
  return Boolean(held && isAncestor(repo, held) && siteTreeIn(repo, held))
}
function writePullCache(siteDir, { content, folder }) {
  const p = pullCachePath(siteDir)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(
    p,
    JSON.stringify({ version: PULL_CACHE_VERSION, content, folder }, null, 2) + '\n'
  )
}

// Extract a single entity `$`-document from a pull response. Tolerant of a raw
// document, or a `{ document }` / `{ entity }` envelope. (Adjust at live e2e.)
export function extractDocument(payload) {
  if (!payload || typeof payload !== 'object') return null
  // ⛔ `$uuid` counts: every stored entity has one. Without it, a document naming no
  // `$schema` stopped being a document at all — it vanished from the pull, which then
  // reported "0 record(s)" and succeeded (2026-09-24, when `$model` left this test).
  if (payload.$schema || payload.$uuid || payload.$id || payload.info) return payload
  return payload.document || payload.entity || null
}

// Split a collections pull (the folder + the entities it references) into the
// folder document and the record documents. Tolerant of an array, an
// `{ entities }` / `{ documents }` list, or an explicit `{ folder, records }`.
export function splitRecordsPull(payload) {
  if (payload?.folder)
    return { folderDoc: payload.folder, recordDocs: payload.records || [] }
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.entities)
      ? payload.entities
      : Array.isArray(payload?.documents)
        ? payload.documents
        : null
  if (!list) return { folderDoc: null, recordDocs: [] }
  const docs = list.map(extractDocument).filter(Boolean)
  return {
    folderDoc: docs.find((d) => documentSchema(d) === FOLDER_MODEL) || null,
    recordDocs: docs.filter((d) => documentSchema(d) !== FOLDER_MODEL)
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Say why a pull did not place every record it was sent: a headline for an error
 * and the lines under it.
 *
 * ⛔ A data schema named by id, or not named at all, is said first, and instead of the
 * per-record reasons. The folder is found by its data schema's scoped name
 * (`splitRecordsPull`) and a record is placed in `records/<schema>/` by its data
 * schema's scoped name, so a response naming them by id — or naming none — places
 * nothing, and every record is then skipped as "not in the folder", which hides the
 * cause. Measured 2026-09-23: a backend answered the folder lane with ids for the
 * folder and every record, under the key `$schema` replaced (`$model`).
 *
 * @param {{ docs: object[], taken: number, skipped: object[] }} lane - every document
 *        the lane carried, how many records were written or already current, and the
 *        projection's skips
 * @returns {{ headline: string, lines: string[] }}
 */
export function describeUnplacedRecords({ docs, taken, skipped }) {
  const none = taken === 0
  const lead = none ? 'No record' : 'Not every record'
  const placedBy =
    "A record is placed in records/<schema>/ by its data schema's scoped name, so these cannot be placed."
  const byId = [
    ...new Set((docs || []).map((d) => documentSchema(d)).filter((m) => m && UUID_RE.test(m)))
  ]
  if (byId.length) {
    return {
      headline: `${lead} could be placed — the backend named their data schemas by id, not by scoped name.`,
      lines: [
        `Named by id: ${byId.slice(0, 3).join(', ')}${byId.length > 3 ? ', …' : ''}`,
        placedBy,
        'Your record files are unchanged.'
      ]
    }
  }
  const unnamed = (docs || []).filter((d) => !documentSchema(d)).length
  if (unnamed) {
    return {
      headline: `${lead} could be placed — ${unnamed} of the backend's documents name no data schema (\`$schema\`).`,
      lines: [placedBy, 'Your record files are unchanged.']
    }
  }
  const n = skipped.length
  return {
    headline: `${n} record${n === 1 ? '' : 's'} could not be placed — ${n === 1 ? 'its file is' : 'their files are'} unchanged.`,
    lines: skipped.map((s) => `↷ ${s.slug ?? s.uuid ?? '(record)'}: ${s.reason}`)
  }
}

// Read a pull lane's bytes into entity `$`-documents. The backend serves a `.uwx`
// (a ZIP of `manifest.json` + `entities/<uuid>.json`, each entry Stored or Deflate —
// `readZip` reads both); the entity files ARE the documents. Falls back to a JSON body (a raw doc, a `{document}`/`{entity}` envelope,
// or a list) so the lane survives a future envelope change. Returns an array (possibly
// empty).
/**
 * Each page directory of the site that holds a section in more than one file, said as the build says
 * it (`sectionFilesNamedTwice`, `@uniweb/build/site`).
 *
 * @param {string} siteDir
 * @returns {string[]}
 */
function sectionsNamedTwiceIn(siteDir) {
  const found = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const twice = sectionFilesNamedTwice(entries.filter((e) => e.isFile()).map((e) => e.name))
    if (twice.length) found.push(describeSectionsNamedTwice(relative(siteDir, dir).split(sep).join('/') || '.', twice))
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') walk(join(dir, e.name))
  }
  for (const root of pageRoots(siteDir)) walk(join(siteDir, root))
  return found
}

export function readPullDocuments(buf) {
  // `.uwx` ZIP — the local-file signature is "PK\x03\x04".
  if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) {
    const docs = []
    for (const [name, data] of readZip(buf)) {
      if (name === 'manifest.json' || !name.endsWith('.json')) continue
      try {
        docs.push(JSON.parse(data.toString('utf8')))
      } catch {
        /* skip a non-document entry */
      }
    }
    return docs
  }
  // JSON fallback — flatten any envelope splitRecordsPull understands into a
  // flat `$`-document list (a raw doc, a list, `{entities}`/`{documents}`, or
  // `{folder, records}`).
  let payload
  try {
    payload = JSON.parse(buf.toString('utf8'))
  } catch {
    return []
  }
  if (Array.isArray(payload))
    return payload.map(extractDocument).filter(Boolean)
  if (payload?.folder)
    return [payload.folder, ...(payload.records || [])].filter(Boolean)
  const list = Array.isArray(payload?.entities)
    ? payload.entities
    : Array.isArray(payload?.documents)
      ? payload.documents
      : null
  if (list) return list.map(extractDocument).filter(Boolean)
  const single = extractDocument(payload)
  return single ? [single] : []
}

// Read the per-entity optimistic-concurrency tokens out of a pull lane's manifest.
// The backend stamps each entity entry with a top-level `version` (opaque RFC3339);
// we cache it and echo it back as `base_version` on the next push, so a push
// against a base the backend has moved past is refused instead of silently
// overwriting. Returns a `{ <backend-uuid>: <version> }` map — empty for a JSON
// fallback body (no manifest ⇒ no tokens ⇒ that lane simply stays unconditional).
//
// TOP-LEVEL on the entry. The backend's `Entry::extra` is `#[serde(flatten)]`, so
// it never appears on the wire; reading `extra.version` finds nothing and silently
// leaves the gate disarmed (which is exactly what it did before 2026-07-26).
//
// Keyed by `entries[].uuid`, which on a PULL manifest is the real backend uuid.
// Note that is NOT symmetric with what we EMIT: on the push side that field is our
// `$id` handle, and the backend correlates our `base_version` via the body's
// `$uuid` instead. Same field name, different meaning by direction.
//
// This reads the SAME manifest.json that readPullDocuments deliberately skips:
// there the entity files are the payload, here the manifest is the index we were
// previously discarding.
export function readPullVersions(buf) {
  return readManifestTokens(buf).entity
}

/**
 * Per-ITEM staleness tokens: `{ <record $uuid>: <opaque version> }`, from the
 * entry's `item_versions`.
 *
 * The entity token can only say "something in this document moved"; these say
 * which records did, which is what lets two people editing different sections
 * both land instead of one being refused. Echoed back as `item_base_versions`.
 *
 * Keyed by record uuid rather than by our file path deliberately: the token then
 * joins to the body by the same identity the backend's reconcile uses, and a file
 * rename cannot silently re-target it. Absent for an entity with no items, and
 * absent from an older backend — both mean "no per-item precondition", fall back
 * to the entity grain.
 */
export function readPullItemVersions(buf) {
  return readManifestTokens(buf).item
}

// One manifest read for both grains — they arrive on the same entry and must not
// drift apart by being parsed in two places.
function readManifestTokens(buf) {
  const out = { entity: {}, item: {} }
  if (!(buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b)) return out
  for (const [name, data] of readZip(buf)) {
    if (name !== 'manifest.json') continue
    try {
      const manifest = JSON.parse(data.toString('utf8'))
      for (const entry of manifest?.entries || []) {
        if (entry?.uuid && typeof entry.version === 'string')
          out.entity[entry.uuid] = entry.version
        const items = entry?.item_versions
        if (items && typeof items === 'object') {
          for (const [uuid, v] of Object.entries(items)) {
            if (typeof v === 'string') out.item[uuid] = v
          }
        }
      }
    } catch {
      /* an unreadable manifest just means no tokens this pull */
    }
    break
  }
  return out
}

/**
 * @param {string[]} args
 * @param {object} [deps] - injectable seams for testing: `fetch` (default global
 *   fetch), `resolveSiteDir`, `getToken` (skip auth).
 */
// Every file under `roots` (site-relative paths, files or directories), site-relative.
function filesUnder(siteDir, roots) {
  const out = []
  const walk = (rel) => {
    const abs = join(siteDir, rel)
    let stat
    try {
      stat = statSync(abs)
    } catch {
      return
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(abs)) walk(join(rel, name))
    } else if (stat.isFile()) {
      out.push(rel)
    }
  }
  for (const root of roots) walk(root)
  return out
}

// ⭐ A VERSION IS BANKED FOR WHAT THE FILES TOOK, OR CHOSE NOT TO TAKE.
// - A page held because its files cannot say the app's change (`leftOut`) gets NO version: a push leaves
//   it out while its files still say what they said (`heldUnitBaseline`), and the backend keeps an item a
//   push holds no version for. ⛔ Until 2026-11-04 it kept the version this copy last agreed on, so a copy
//   that never agreed on one — a fresh clone, CI — banked the backend's, and its next push sent the file
//   over the app's edit; and a section the app added there was banked, so that push deleted it.
// - A page of a mount the pull cannot merge into, or of a route the files give two pages for
//   (`heldPages`), keeps the version this copy last agreed on, so the per-item gate keeps the backend's
//   copy while the file is unchanged and refuses a push that changed it. One this copy never agreed on
//   keeps the backend's: there is no agreement to hold.
export function agreedVersions(pulled, heldPages, prior, leftOut = []) {
  const out = { ...pulled }
  for (const { uuids } of heldPages || []) for (const u of uuids || []) if (prior?.[u]) out[u] = prior[u]
  for (const { uuids } of leftOut || []) for (const u of uuids || []) delete out[u]
  return out
}

// The pages a push leaves out while their files say what they said at the pull: every page the pull held
// for what its files cannot say. Not a route the files give two pages for, which no push can leave out
// of the two the files send.
export function leftOutOfPush(heldPages) {
  return (heldPages || []).filter(({ what }) => !(what || []).includes('two pages on one route'))
}

// The mounted pages the backend holds at another version than this copy last agreed on, by route.
export function mountedPagesMoved(mountedPages, pulled, prior) {
  return (mountedPages || [])
    .filter(({ uuids }) => (uuids || []).some((u) => prior?.[u] && pulled?.[u] && prior[u] !== pulled[u]))
    .map(({ route }) => route)
}

/**
 * Outside git, refuse a pull that would overwrite unsaved work. Returns a result object to
 * return from `pull`, or null to proceed.
 *
 * Nothing stands behind the tree there, so it asks — and in a non-interactive context
 * refuses rather than assume consent — unless nothing under pull's roots is the author's:
 * every file is one a pull, or the clone that made the site, wrote and nothing has changed
 * since (`pull-written.js`). ⛔ Until 2026-09-26 a fresh clone's own pull, which runs with no
 * terminal to ask, refused here, and `uniweb clone` could not finish.
 */
async function checkWorkingTree(siteDir, args) {
  const roots = siteRoots(siteDir, { media: false })
  const written = readWritten(siteDir)
  if (filesUnder(siteDir, roots).every((f) => isPullOutput(siteDir, f, written))) return null
  // A folder the repository around it ignores is outside git too — said as such, since a
  // repository is right there and "not in a repository" is not what the person sees.
  const ignoredBy = ignoringRepo(siteDir)
  if (isNonInteractive(args)) {
    error(
      ignoredBy
        ? 'Refusing to pull: this site is in a folder the repository around it ignores, so no repository holds it.'
        : 'Refusing to pull: this site is not in a git repository.'
    )
    note(
      'Pull rewrites pages, sections and layout from the backend and deletes what it no longer has.'
    )
    note(
      'Without version control there is no way back, and this session cannot ask.'
    )
    note(
      ignoredBy
        ? 'Re-run with --force to accept that, or give the site a repository of its own (`git init`, then commit) — there a pull merges.'
        : 'Re-run with --force to accept that, or put the site under git first — there a pull merges.'
    )
    return { exitCode: 1 }
  }
  const ok = await confirm(
    `Pull will overwrite ${roots.length} content location(s), and no git repository holds this site. Continue?`
  )
  if (!ok) {
    info('Nothing pulled.')
    return { exitCode: 0 }
  }
  return null
}

// The written-record helpers live in `utils/pull-written.js`: outside git they are how a
// pull tells its own output from the author's work (`checkWorkingTree`), and that module
// imports nothing of `@uniweb/build`.

// Minimal yes/no prompt; defaults to no, because the default must not destroy.
async function confirm(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const a = (await rl.question(`${question} [y/N] `)).trim().toLowerCase()
    return a === 'y' || a === 'yes'
  } finally {
    rl.close()
  }
}

// Read what a file holds, or null — to put it back if a merge cannot be made.
function bytesOf(path) {
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}
function restore(path, bytes) {
  if (bytes === null) rmSync(path, { force: true })
  else writeFileSync(path, bytes)
}

/**
 * ⭐ WITH NO COMMON HISTORY, A FILE THAT SAYS WHAT THE BACKEND HOLDS IS LEFT AS IT IS.
 *
 * A project copied into another repository leaves its sync points in the old history, so its
 * first pull merges two histories that share nothing: every file the projection rewrites is a
 * conflict, this copy's against the backend's. The writer already keeps an author's text where it
 * would write the same document (`project-writer.js`, "an unchanged body keeps the author's own
 * text"); what it rewrites, this tries once more, two ways. Every hash a push would send, with the
 * backend's file put in among this copy's (`entityHashes`): where none moves, the two say the
 * same. And the same asset written two ways, which a push sends as different data
 * (`sameButAssetForms`). Either way this copy's text goes into the backend's commit, and the merge
 * has nothing to settle there. A backend file that does not emit at all — a key the build
 * refuses — says something else, and stays the backend's.
 *
 * Measured 2026-10-26 on two sites copied out of their own repositories: six conflicts, three of
 * them content — a logo added in the app, a key the copy had renamed on both sites — and three
 * gallery records naming their images by URL where the backend's files name them by path.
 *
 * @returns {Promise<string[]>} the files left as this copy writes them
 */
async function keepWhatMeansTheSame({ standIn, repo, origin, declarations, fields }) {
  const dir = standIn.siteDir
  const ours = new Map()
  const theirs = new Map()
  for (const [status, path] of standIn.changes()) {
    if (status !== 'M') continue
    const head = fileAt(repo, 'HEAD', path)
    const now = bytesOf(join(dir, path))
    if (head && now) {
      ours.set(path, head)
      theirs.set(path, now)
    }
  }
  if (!ours.size) return []
  const opts = { ...(declarations?.size ? { declarations } : {}), fields }
  const kept = []
  try {
    // This copy's text everywhere: the files each backend one is tried among.
    for (const [path, bytes] of ours) writeFileSync(join(dir, path), bytes)
    const mine = await unsaid(() => entityHashes(dir, origin, opts))
    if (mine) {
      for (const [path, bytes] of theirs) {
        writeFileSync(join(dir, path), bytes)
        const tried = await unsaid(() => entityHashes(dir, origin, opts))
        if ((tried && sameHashes(tried, mine)) || sameButAssetForms(path, ours.get(path), bytes)) kept.push(path)
        writeFileSync(join(dir, path), ours.get(path))
      }
    }
  } finally {
    // The backend's text back wherever it says something else.
    for (const [path, bytes] of theirs) if (!kept.includes(path)) writeFileSync(join(dir, path), bytes)
  }
  return kept
}

// What `fn` comes to, with what it prints left out: an emit made to compare says nothing this pull means.
async function unsaid(fn) {
  const said = { warn: console.warn, log: console.log, info: console.info }
  console.warn = console.log = console.info = () => {}
  try {
    return await fn()
  } finally {
    Object.assign(console, said)
  }
}

function sameHashes(a, b) {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
}

/**
 * Two versions of a file that differ only in how they name the same assets: a URL to the
 * backend's copy (`https://…/assets/<sha256>/base.jpeg`) where the other has the site's own path
 * (`/assets/<sha256>.jpeg`). A push sends different data from each — a URL, an asset reference —
 * so the hashes differ, but the asset is one, by its content hash. This copy's text is kept: the
 * banked hash is its own, so a push leaves the file alone, and the next pull from this base writes
 * the backend's way (ours unchanged, theirs different). Measured 2026-10-26: three gallery records
 * an older pull had written with URLs.
 */
export function sameButAssetForms(path, a, b) {
  const asset = (s) => s.replace(/(?:https?:\/\/[^\s"'()]+)?\/assets\/([0-9a-f]{64})(?:\/[^\s"'()]*?)?(?:\.[A-Za-z0-9]+)?(?=[\s"'()]|$)/g, 'asset:$1')
  const read = (bytes) => {
    const text = bytes.toString('utf8')
    if (!/\.ya?ml$/.test(path)) return asset(text)
    try {
      return JSON.stringify(sortedDeep(yaml.load(text)), (_, v) => (typeof v === 'string' ? asset(v) : v))
    } catch {
      return asset(text)
    }
  }
  const [x, y] = [read(a), read(b)]
  return x === y && a.toString('utf8') !== b.toString('utf8')
}

function sortedDeep(v) {
  if (Array.isArray(v)) return v.map(sortedDeep)
  if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortedDeep(v[k])]))
  return v
}

// The sync point's subject line, and the merge's.
const pulledFrom = (origin) => `The site's content on ${origin}`
const mergedFrom = (origin) => `Merge the site's content from ${origin}`
const takenFrom = (origin) => `Take the site's content from ${origin}`

/**
 * What a pull would change in the files, and nothing more — for `uniweb status`.
 *
 * ⭐ THE PULL ITSELF, STOPPED BEFORE IT TAKES ANYTHING. The same requests, the same base,
 * the same projection onto it in a stand-in — so status and pull cannot disagree about
 * which files the backend changed: a section's translations (`locales/*.json`) and a
 * record's file are named as the pull would write them. It downloads no media, merges
 * nothing, commits nothing and banks nothing — no ETag, version, hash or sync point —
 * and prints nothing.
 *
 * Null when a probe cannot answer: outside git, where a pull writes into the files; in a
 * repository with no commit or no sync point to merge from; when a lane failed or the
 * workspace was refused. The caller then says what it can by other means.
 *
 * @param {string[]} [args] - the workspace flags only (`--org`, `--personal`)
 * @param {object} [deps] - as for `pull`; `getToken` keeps it from ever asking for a login
 * @returns {Promise<{ files: Array<[string, string]>, recordsNotPlaced: boolean, base?: string } | null>}
 *   `files` — `[status, path]`, status `A`, `M` or `D`, the path relative to the site;
 *   `base` — the commit the pull merges from, absent with `noBase`
 */
export async function probePull(args = [], deps = {}) {
  return (await probeWithReason(args, deps)).probe
}

/** `probePull`, and when it does not answer, the last thing the pull would have said went wrong. */
async function probeWithReason(args, deps) {
  quiet = true
  quietErrors = []
  try {
    const probe = (await pull(args, { ...deps, probe: true }))?.probe ?? null
    return { probe, reason: probe ? null : quietErrors.at(-1) ?? null }
  } finally {
    quiet = false
    quietErrors = []
  }
}

/**
 * In each YAML file a pull would change (`M`, in the site), the keys whose values it changes, read as
 * values: a key in a map the pull changes is named by its path (`services.search`), to three levels,
 * and a list as a whole. A file whose values are all the same is named with none.
 *
 * @param {Array<[string, string]>} files - the stand-in's `changes()`
 * @param {{ repo: object, rev: string, siteDir: string }} at - the commit the stand-in holds, and its site
 * @returns {Record<string, string[]>} path → the keys, for each file that has any
 */
function yamlKeysChanged(files, { repo, rev, siteDir }) {
  const out = {}
  for (const [status, path] of files) {
    if (status !== 'M' || !/\.ya?ml$/i.test(path) || path.startsWith('..')) continue
    try {
      const was = yaml.load(fileAt(repo, rev, path)?.toString('utf8') ?? '') ?? {}
      const now = yaml.load(readFileSync(join(siteDir, path), 'utf8')) ?? {}
      const keys = changedKeys(was, now)
      if (keys.length) out[path] = keys
    } catch {
      // A file that does not read is named with no keys.
    }
  }
  return out
}

/**
 * Of the files a pull would change, those this copy's commits changed too since `rev`, the sync point
 * the pull merges from: the pull merges each with the backend's, where a dry run could not show the result.
 * A file outside the site (a mounted folder's, `..`) is left out, as `yamlKeysChanged` leaves it.
 *
 * @param {object} repo
 * @param {string} rev - the sync point
 * @param {Array<[string, string]>} files - the stand-in's `changes()`
 * @returns {string[]} their paths, relative to the site
 */
function changedSince(repo, rev, files) {
  const same = (a, b) => (a === null || b === null ? a === b : a.equals(b))
  return files.filter(([, path]) => !path.startsWith('..') && !same(fileAt(repo, rev, path), fileAt(repo, repo.head, path))).map(([, path]) => path)
}

function changedKeys(was, now, at = '', depth = 0) {
  const plainMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!plainMap(was) || !plainMap(now)) return JSON.stringify(was) === JSON.stringify(now) ? [] : [at || '(the whole file)']
  const out = []
  for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
    const a = was[key]
    const b = now[key]
    if (JSON.stringify(sortedDeep(a)) === JSON.stringify(sortedDeep(b))) continue
    const path = at ? `${at}.${key}` : key
    if (depth < 2 && plainMap(a) && plainMap(b)) out.push(...changedKeys(a, b, path, depth + 1))
    else out.push(path)
  }
  return out
}

/** A dry run's account of the pull it stands for (`probePull`). */
function printPreview({ files, keys = {}, changedHereToo = [], noBase, recordsNotPlaced, itemsBehind = 0, mountedMoved = [], held = [] }, origin) {
  const from = `${colors.dim}${origin}${colors.reset}`
  if (!files.length) {
    info(`Dry run — a pull from ${from} would change no file.`)
    if (itemsBehind || mountedMoved.length || held.length) note('The backend moved with no file here to show it; the pull would record that (`uniweb status` says what moved).')
    return
  }
  info(`Dry run — a pull from ${from} would change ${files.length === 1 ? '1 file' : `${files.length} files`}:`)
  const both = new Set(changedHereToo)
  for (const [status, path] of files) {
    const what = status === 'A' ? ' (new)' : status === 'D' ? ' (removed)' : ''
    note(`${path}${what}${keys[path] ? ` — ${keys[path].join(', ')}` : ''}${both.has(path) ? ' (changed here too: the pull merges the two)' : ''}`)
  }
  if (both.size) note('A file changed in both places is merged, and the pull stops on any part changed both ways, for you to settle.')
  if (noBase) note('This copy has no sync point with the site, so these are the files that differ, either way.')
  if (recordsNotPlaced) note('Some records could not be placed in files; the pull says which, and why.')
}

export async function pull(args = [], deps = {}) {
  // See utils/flag-guard.js — an unrecognized flag is invisible to a literal scan, so
  // it silently keeps the default: a mistyped `--dry-run` would pull for real, and a
  // mistyped `--no-delete` would prune. *(This named `--backend` until 2026-10-16;
  // pull has taken no backend flag since 2026-09-21.)*
  const badFlag = checkFlags('pull', args)
  if (badFlag) {
    error(badFlag.message)
    return { exitCode: 2 }
  }
  const resolveSiteDir = deps.resolveSiteDir || defaultResolveSiteDir

  const dryRun = args.includes('--dry-run')
  const prune = !(args.includes('--no-delete') || args.includes('--no-prune')) // git-like by default
  const noRecords =
    args.includes('--no-records') || args.includes('--content-only')
  const force = args.includes('--force')

  const siteDir = await resolveSiteDir(args, 'pull')
  // ⛔ A probe (`probePull`) fetches no media: it says what changes, and takes nothing.
  const probe = Boolean(deps.probe)
  const fetchAssets = !probe && shouldFetchAssets(args, siteDir)

  // ⭐ IN A REPOSITORY A PULL MERGES; OUTSIDE ONE IT CHECKS OUT. A merge needs the state both
  // sides started from, and only a history holds one (`utils/sync-point.js`). Outside git
  // a pull rewrites the files, so work there that a pull did not write stops it.
  // ⭐ A repository with no commits holds no history either. Told to take the backend's version
  // whole (`--force`), as `uniweb clone`'s pull is, a pull checks out there as it does outside one,
  // and the clone then makes the repository's first commit (`commands/clone.js`, startHistory).
  // Not told, it stops below: the files there may be someone's work with no commit to go back to.
  // ⛔ Until 2026-12-06 it stopped either way, so a clone into an empty repository, such as a new
  // GitHub repository cloned or a directory after `git init`, never finished.
  const found = repoOf(siteDir)
  const repo = found?.head || !force ? found : null
  // A probe writes onto a commit in a stand-in, never into the files: with no repository,
  // or no commit to write onto, it has nothing to say.
  if (probe && !repo?.head) return { exitCode: 0, probe: null }
  // …and touching nothing here, it is not stopped by what a merge would be: a conflict or a
  // merge waiting is the caller's to report.
  if (repo && !dryRun && !probe) {
    if (!repo.head) {
      error('This repository has no commits yet, so there is nothing for a pull to merge into.')
      note('Commit the project, then pull.')
      return { exitCode: 1 }
    }
    if (mergeInProgress(repo)) {
      error('A merge is in progress here.')
      note('Finish it (`git commit`) or abandon it (`git merge --abort`), then pull.')
      return { exitCode: 1 }
    }
    const unsettled = unmergedPaths(repo)
    if (unsettled.length) {
      error(`${unsettled.length} file(s) here are in conflict:`)
      for (const p of unsettled.slice(0, 12)) note(`  ${p}`)
      note('Settle them first — `git status` says how — then pull.')
      return { exitCode: 1 }
    }
  } else if (!repo && !dryRun && !force) {
    const blocked = await checkWorkingTree(siteDir, args)
    if (blocked) return blocked
  }
  // ⭐ A MOUNT IS WRITTEN WHEREVER THIS COPY CAN MERGE IT, and its app edits held where it cannot
  // (`writableMounts`) — never undone. One written in the retired object form stops the pull before
  // anything is asked or taken, as it stops the build.
  const mounts = writableMounts(siteDir)
  if (mounts.refused.length) {
    error(`${mounts.refused.length === 1 ? 'A mount is' : `${mounts.refused.length} mounts are`} written in a form a pull no longer reads:`)
    if (probe) return { exitCode: 1, probe: null }
    for (const m of mounts.refused) for (const line of refusedMountLines(m)) note(line)
    return { exitCode: 1 }
  }
  // …and a submodule one is in merges too, so it is stopped by what would stop the site's merge.
  if (repo && !dryRun && !probe) {
    for (const m of mounts.submodules) {
      const where = `${m.at}, the submodule pages/${m.segment} is mounted from`
      if (mergeInProgress(m.repo)) {
        error(`A merge is in progress in ${where}.`)
        note('Finish it there (`git commit`) or abandon it (`git merge --abort`), then pull.')
        return { exitCode: 1 }
      }
      const unsettled = unmergedPaths(m.repo)
      if (unsettled.length) {
        error(`${unsettled.length} file(s) in ${where} are in conflict:`)
        for (const p of unsettled.slice(0, 12)) note(`  ${p}`)
        note('Settle them there first — `git status` says how — then pull.')
        return { exitCode: 1 }
      }
    }
  }
  // ⭐ THE BACKEND YOU ARE LOGGED IN TO is where this goes *[Diego, 2026-09-21]*, for every
  // backend verb (resolveBackendOrigin). Only UNIWEB_SERVER — the automation
  // override — outranks it, and nothing talks to a backend the user is not logged in to:
  // logged in nowhere, the origin is the default backend and the first request asks for
  // that login. ⛔ There is no `--server` here: switching is `uniweb login --server`.
  // ⛔ The project's own record — its synced backend, deploy.yml's default target — routes
  // NOTHING. For part of 2026-09-21 it answered a "logged in nowhere" tier, which cannot
  // be reached: *"We do not allow any communication with backend if the user is not
  // logged into a backend."*
  const client = new BackendClient({
    getToken: deps.getToken,
    fetchImpl: deps.fetch,
    args,
    command: 'Pulling'
  })
  // One reader of Models for the whole pull, so a Model is read once whichever lane asks first.
  // ⛔ A probe keeps none: a Model kept here is what a later offline emit resolves with, and a
  // probe takes nothing (`probePull`).
  const readModel = makeModelResolver({ client, siteDir: probe ? null : siteDir })

  // ⭐ No scope check any more — and none is needed. This project's identity on
  // `client.origin` is read from that origin's own section of sync.json, so a
  // wrong-backend pull cannot happen: it would find no uuid and stop below.

  // One identity per site per backend. Both lanes (content + folder) are keyed by it —
  // the backend resolves the site's `@uniweb/folder` from this uuid.
  const siteYmlPath = join(siteDir, 'site.yml')
  const identity = readYamlUuid(siteYmlPath)

  // A file that will not parse is an error, not an absence — see readYamlUuid.
  if (identity.unparsed) {
    error(`site.yml did not parse: ${identity.unparsed}`)
    note(siteYmlPath)
    note(
      'Nothing was read, so the $uuid in it (if any) was not seen. Fix the YAML and re-run.'
    )
    return { exitCode: 1 }
  }

  // ⛔ FROM sync.json, FOR THIS BACKEND. This read `identity.uuid` — site.yml's `$uuid`
  // — and kept doing so after step 4 moved the key, so EVERY pull of a synced project
  // answered "Nothing to pull — this project has no $uuid yet". site.yml is still
  // parsed above, because a file that will not parse is its own error.
  const siteContentUuid = readBackendState(siteDir, client.origin).site?.uuid || null

  if (!siteContentUuid) {
    // Following the login can land on a backend with no site for this project while it
    // has one elsewhere — say where, rather than only "push first", which would create a
    // second site. Not when UNIWEB_SERVER chose the backend: that is a decision.
    const known = !process.env.UNIWEB_SERVER
      ? syncedElsewhere(siteDir, client.origin)
      : null
    if (known) {
      info(`Nothing to pull — this project has no site on ${client.origin}.`)
      note(
        `Its ${known.length === 1 ? `site is on ${known[0]}` : `sites are on ${known.join(', ')}`}. To pull from there: uniweb login --server <url>`
      )
      return { exitCode: 0 }
    }
    info(
      `Nothing to pull — this project has not synced with ${client.origin} yet. Run \`uniweb push\` first.`
    )
    return { exitCode: 0 }
  }

  if (dryRun) {
    // ⭐ IN A REPOSITORY A DRY RUN IS THE PULL ITSELF, STOPPED BEFORE IT TAKES ANYTHING (`probePull`), as
    // `uniweb status` asks it: each file it would change, and in a YAML file the keys. ⛔ Until 2026-11-16
    // it said only "would pull content", and a pull that rewrote a whole `site.yml` to change its favicon
    // gave no sign of it beforehand (measured on a site, 2026-11-16).
    if (repo?.head && !probe) {
      const { probe: preview, reason } = await probeWithReason(args.filter((a) => a !== '--dry-run'), deps)
      if (preview) {
        printPreview(preview, client.origin)
        return { exitCode: 0 }
      }
      // ⛔ Not the lines below, which say only what a pull fetches: a preview that stopped is no
      // answer, and until 2026-11-16 "would pull content" stood in for one (a clone whose videos
      // git could not fetch, measured that day).
      error(`Dry run — could not tell what a pull from ${client.origin} would change, so nothing was pulled.`)
      if (reason) for (const line of String(reason).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 12)) note(line)
      return { exitCode: 1 }
    }
    info(
      `Dry run — would pull content from ${colors.dim}${client.origin}${colors.reset}`
    )
    if (!noRecords) info(`Dry run — would also pull records`)
    return { exitCode: 0 }
  }

  // The workspace this pull works in — the one chosen with the login, unless this
  // command names another (`workspace.js`). Resolved at the first request, not before:
  // a pull with nothing to pull never needs one. A site kept elsewhere stops it.
  const ws = await resolveWorkspace({ client, args })
  if (ws.refused) {
    error('This pull works in one workspace, and none is chosen.')
    note(ws.reason)
    return { exitCode: 2 }
  }
  client.setWorkspace(ws.workspace, { source: ws.source })

  // GET a pull lane via the client and return `{ docs, etag }` from its `.uwx` (ZIP)
  // body — `readPullDocuments` reads the entity files out of it (JSON fallback). A
  // conditional request whose ETag matches returns `{ notModified: true }` (304, empty
  // body). `doRequest` is a thunk returning the client's Response promise. 404 / any
  // failure → null (the lane is skipped, not fatal) — except a workspace mismatch,
  // `{ refused: true }`, which stops the pull: the other lane would only say it again.
  // A lane that answered 404 is named in `missing`, so a probe can tell a site with no
  // records lane from a lane that did not answer.
  const missing = new Set()
  const getDocs = async (label, doRequest) => {
    info(
      `Pulling ${colors.bright}${label}${colors.reset} from ${colors.dim}${client.origin}${colors.reset} …`
    )
    let res
    try {
      res = await doRequest()
    } catch (err) {
      error(describeRequestError(err, client.origin))
      if (err instanceof WorkspaceMismatchError) return { refused: true }
      note('Is that the backend you meant? Switch with: uniweb login --server <url>')
      return null
    }
    if (res.status === 404) {
      note(`${label}: not found (404) — it was deleted, or you lack access.`)
      missing.add(label)
      return null
    }
    if (res.status === 304) {
      note(`${label}: unchanged (304)`)
      return { notModified: true }
    }
    if (!res.ok) {
      error(`${label} pull failed: HTTP ${res.status} ${res.statusText}`)
      const detail = await refusalDetail(res)
      if (detail) note(detail)
      if (res.status === 401 || res.status === 403)
        note(
          "Credentials weren't accepted — log in again (`uniweb login --server <url>`), or check UNIWEB_TOKEN."
        )
      return null
    }
    try {
      const etag = res.headers?.get?.('etag') ?? null
      // ⭐ The commit the backend says this content last came from — a push's, which this
      // history may hold (`utils/sync-point.js`).
      const source = res.headers?.get?.(SOURCE_HEADER) ?? null
      const buf = Buffer.from(await res.arrayBuffer())
      const docs = readPullDocuments(buf)
      // The staleness tokens this lane carried, so the next push is gated against
      // the state we took. Banked by the caller once the content is taken — a lane the
      // files did not take must not have its token recorded as taken. A 304 carries
      // none, correctly: the tokens we hold are still current.
      return {
        docs,
        etag,
        source,
        versions: readPullVersions(buf),
        itemVersions: readPullItemVersions(buf)
      }
    } catch (err) {
      error(`Could not read the ${label} response: ${err.message}`)
      return null
    }
  }

  // Every file the projection writes — outside git, so the next pull can tell its own
  // output from the user's work (see readWritten).
  const wrote = []
  const removed = []
  let pages = 0
  let sections = 0
  let records = 0
  let deleted = 0
  // The records the app removed, which this pull removes from the files (`recordsToProject`'s `prune`).
  let recordsRemoved = []
  // Those the app gave another identifier, `[from, to]` each, whose files took it (`record-names.js`).
  let recordsRenamed = []
  // …and those it keeps in more places than the one a file can say (`collectHeldEntries`).
  let placedAgain = []
  // The pages a pull does not write — a mount's, a folder-mode `.md` page given what its file cannot
  // hold, a route the files give two pages for (`@uniweb/build`'s `page-files.js`). Said, since an app
  // edit to one does not come back; each `.md` page with what it could not hold.
  let leftAlone = 0
  // Its pages by outcome (`@uniweb/build`'s report): held at the version this copy last agreed on,
  // and a mount's, which the folder wins.
  let heldPages = []
  let mountedPages = []
  // A mount's own route the app renamed or removed, which `site.yml`'s `paths:` now says.
  let mountRoutes = []
  let mountedMoved = []
  // Set when the folder lane carried records this pull did not place — see the ⛔
  // where it is set.
  let recordsNotPlaced = null

  // Conditional-pull cache: the last ETag seen per lane (opaque token — cached and
  // echoed verbatim, never recomputed). Lives in the gitignored `.uniweb/`.
  //
  // ⛔ In a repository an ETag says "the backend has not moved since the content it came
  // with" — about the FILES only while that content is in their history. A merge
  // abandoned, a branch reset: the backend did not move, the files did. So it is echoed
  // only while the sync point it was banked with is.
  const cache = readPullCache(siteDir)
  const held = repo ? readSyncPoint(siteDir, client.origin) : null
  // The versions this copy agreed on before this pull — what a mount's held page keeps (`agreedVersions`).
  const priorVersions = readItemBaseVersions(siteDir, client.origin)
  // …and the identity it held, by the paths its files keep each item at: where a held page is found in
  // them though the app moved it (`heldUnitBaseline`). Read before the pull replaces it.
  const priorItems = readItemUuids(siteDir, client.origin)
  // …and the queries it had synced: one the site no longer has was removed in the app.
  const priorQueries = readQueryUuids(siteDir, client.origin)
  const cacheHolds = etagsHold(siteDir, client.origin, repo)
  let etagContent = cache.content
  let etagFolder = cache.folder

  // ⛔ `--force` IS UNCONDITIONAL. It means "take the backend's version over mine", and
  // an ETag answers a different question — whether the BACKEND moved, never whether
  // the files still hold what it sent. Echoed here, a `git checkout` followed by
  // `pull --force` got a 304 and left the checked-out files in place (2026-09-23).
  const conditional = !force && cacheHolds

  // Lane 1 — content → config + pages/** + layout/**. The .uwx carries a single
  // entity (the site-content document). A 304 (unchanged) leaves local files as-is.
  const content = await getDocs('content', () =>
    client.pullSiteContent(siteContentUuid, { etag: conditional ? etagContent : undefined })
  )
  if (content?.refused) return { exitCode: 1 }
  const siteDoc =
    content && !content.notModified && content.docs
      ? content.docs.find((d) => d?.info || documentSchema(d)) || content.docs[0] || null
      : null
  if (content?.etag) etagContent = content.etag

  // Lane 2 — folder → the folder + record files, keyed by the SAME site-content uuid
  // (the backend resolves the site's `@uniweb/folder` from it; the framework never
  // holds a folder uuid). A 304 leaves files as-is.
  let folderLane = null
  if (!noRecords) {
    folderLane = await getDocs('records', () =>
      client.pullFolder(siteContentUuid, { etag: conditional ? etagFolder : undefined })
    )
    if (folderLane?.refused) return { exitCode: 1 }
    if (folderLane?.etag) etagFolder = folderLane.etag
  }
  const folderTaken =
    folderLane && !folderLane.notModified && folderLane.docs?.length
      ? splitRecordsPull(folderLane.docs)
      : null
  const projected = Boolean(siteDoc) || Boolean(folderTaken)
  if (probe) {
    // A lane that did not answer is not knowing — a records lane the backend has none of
    // (404) is no records; both unchanged is nothing to take.
    if (!content || (!noRecords && !folderLane && !missing.has('records'))) {
      // A lane that failed said why (`getDocs`); a site the backend answers 404 for only noted it.
      if (missing.has('content')) error(`${client.origin} has no such site — it was deleted there, or you lack access.`)
      return { exitCode: 1, probe: null }
    }
    if (!projected) return { exitCode: 0, probe: { files: [], recordsNotPlaced: false } }
  }

  // ── What the project itself says, read before anything is written ──────────
  // The foundation, the Models and the scope come from the project as it is: in a
  // repository the content is written into a stand-in, where none of them is read.

  // ⛔ Do NOT overwrite a workspace project's `site.yml::foundation`.
  //
  // Same principle as restoring authored asset paths, and the same failure it prevents:
  // a round trip must not mangle what the author wrote. `publish` stamps the RELEASED,
  // version-pinned ref into `info.foundation` (delivery is version-pinned end to end),
  // so projecting the stored value back turns `foundation: src` into `@org/x@1.2.3` —
  // which the build then REFUSES to resolve, leaving the project unable to `build`,
  // `dev` or `export`. It stays publishable throughout, so nothing surfaces it.
  //
  // ⚖️ Only suppressed when the AUTHORED value resolves to a local foundation. A project
  // from `uniweb clone` has no local foundation on disk, and there the pinned ref is
  // exactly what site.yml should say — so this is a question about which project shape
  // we are writing into, not a blanket "never project it".
  //
  // Lazily imported: the resolver lives behind `@uniweb/build`'s root, which pulls the
  // vite chain, and this file deliberately imports only the `uwx` leaf. Reused rather
  // than reimplemented so "which foundation" cannot drift from what the build itself
  // resolves.
  let keepAuthoredFoundation = false
  let dataModel = null
  let sectionType
  // The Models the pulled site's queries name, as the push qualified them — the re-bank
  // resolves with them too.
  let pulledQueryModels = []
  if (siteDoc) {
    pulledQueryModels = (Array.isArray(siteDoc.queries) ? siteDoc.queries : [])
      .map((q) => q?.schema)
      .filter((s) => typeof s === 'string' && /^@[^/]+\//.test(s))
    try {
      const { resolveLocalFoundation } = await import(
        '../backend/foundation-bring-along.js'
      )
      const authored = yaml.load(readFileSync(siteYmlPath, 'utf8'))
      keepAuthoredFoundation = Boolean(resolveLocalFoundation(siteDir, authored))
    } catch {
      // No site.yml, unreadable, or nothing local — project the stored value, which is
      // the pre-existing behaviour and right for a fresh clone.
    }
    // A foundation named by catalog ref — a clone's: keep its registered version before the
    // queries are written, since its section types are what type a query named for a data key.
    if (!keepAuthoredFoundation) {
      await ensureRegisteredFoundation({ client, siteDir, siteUuid: siteContentUuid, ref: siteDoc?.info?.foundation })
    }
    // A translated data block is read back by what its section's type declares it is, as the
    // push translated it — after the registered foundation above, whose section types say it.
    dataModel = await dataBlockModels(siteDir)
    // The type a section that names none renders with — what the push filled in, and what a
    // section's file leaves out again. A clone's foundation is the one the document pins.
    sectionType = await siteDefaultSectionType(
      siteDir,
      keepAuthoredFoundation ? null : { foundation: siteDoc?.info?.foundation }
    )
  }
  // ⭐ THE SCOPE THE PULLED RECORDS AND QUERIES WERE QUALIFIED WITH — the pushed site's
  // FOUNDATION's: the scope of the pinned ref it carries (`info.foundation`), else the
  // local foundation's name. A push qualifies `@/x` with it, so this is what undoes it,
  // and a record lands back in `records/article/` rather than `records/acme/article/`.
  // ⛔ It was the site owner's org, from sync.json, until 2026-09-22; a foundation may be
  // registered under any org its author belongs to.
  const pinned = siteDoc?.info?.foundation
  const pullScope = projected
    ? await siteSelfScope(siteDir, pinned !== undefined ? { foundation: pinned } : {})
    : undefined
  // The record lane's Models, by name — resolved up front, so `recordsToProject` keeps its
  // synchronous contract. ⛔ NO QUERY CONFIG: a record's home is decided by what it IS —
  // its data schema (`documentSchema`) names the pool folder — not by any query that
  // happens to select it.
  const declByModel = new Map()
  if (folderTaken) {
    for (const model of [
      ...new Set(folderTaken.recordDocs.map((d) => documentSchema(d)).filter(Boolean))
    ]) {
      try {
        declByModel.set(model, await readModel(model))
      } catch (err) {
        note(`! could not resolve model ${model}: ${err.message}`)
      }
    }
  }
  // ⭐ The re-bank resolves with the Models this pull read, and those its queries name — a
  // query may name a schema no record uses yet. It is offline, and a site whose foundation
  // is not in the project (a clone's) resolves none of them otherwise: every template clone
  // said "could not re-bank" until 2026-09-25, and banked nothing.
  const declarations = new Map(declByModel)
  for (const model of pulledQueryModels) {
    if (declarations.has(model)) continue
    try {
      declarations.set(model, await readModel(model))
    } catch {
      // Unreadable here: the re-bank says so if it needs it.
    }
  }
  const fields = projected ? await deploymentFields({ client, siteDir }) : null

  // ── Where the backend's content is written ──────────────────────────────────
  // ⭐ In a repository, onto the BASE — the newest sync point HEAD's history holds — in a
  // stand-in, so the result differs from the base exactly where the backend changed
  // something. That result is committed, a new sync point, and merged: git's merge, with
  // the base as its merge base. `--force`, and a history with no sync point, write onto
  // HEAD instead: the first to take the backend's whole, the second so a file both sides
  // hold alike merges without a word.
  const roots = sentRoots(siteDir)
  let base = null
  let onto = null
  let standIn = null
  let siteMovedFrom = null
  // ⭐ Each writable mount in a submodule, merged in the submodule's own history from the commit the
  // site's base records for it (`nestedBase`). With no base there, it is filled from its checkout and
  // committed onto nothing, as the site is with none: a file both hold alike merges without a word.
  let nested = []
  if (repo && projected) {
    // The bases this copy knows of itself — then what the backend names, per lane.
    const known = [
      historySyncPoint(repo, { origin: client.origin, siteUuid: siteContentUuid }),
      held,
      // What a sync point the branch no longer holds — a merge abandoned — was made onto.
      ...madeOnto(repo, held, { origin: client.origin, siteUuid: siteContentUuid })
    ]
    const rootsOfLanes = laneRoots(siteDir)
    const taken = (lane) => lane && !lane.notModified && !lane.refused
    base = baseFor(repo, {
      known,
      // ⛔ What each lane the backend answered names is a base only where every lane holds it (`baseFor`).
      lanes: [
        ...(taken(content) ? [{ source: content.source, roots: rootsOfLanes.content }] : []),
        ...(taken(folderLane) ? [{ source: folderLane.source, roots: rootsOfLanes.records }] : [])
      ],
      origin: client.origin,
      siteUuid: siteContentUuid,
      // Files a push never sends: a commit that changed only those holds what the backend does.
      unsent: unsentPaths(siteDir)
    })
    // A probe with no base cannot tell the backend's changes from this copy's: onto HEAD, it says
    // what differs, and which way is the person's to read (`noBase`, below). ⛔ Until 2026-10-26
    // it said nothing at all, and status could not size a copied project's first pull.
    onto = force || !base ? repo.head : base
    // Why there is no base, when it is a move. Read now: the sync point this pull makes names the new path.
    if (!base) siteMovedFrom = movedFrom(repo, { origin: client.origin, siteUuid: siteContentUuid })
    nested = mounts.submodules.map((m) => {
      const own = force || !base ? null : nestedBase(repo, base, { at: m.at, sub: m.repo, roots: [m.root] })
      return { repo: m.repo, at: m.at, roots: [m.root], segment: m.segment, rev: force ? m.repo.head : own ?? m.repo.head, parent: force ? m.repo.head : own }
    })
    try {
      // As far above the repository as the site's paths reach, so a mount beside it resolves there too.
      standIn = openStandIn(repo, { roots, rev: onto, nested, above: levelsAboveRepository(siteDir, repo, onto) })
    } catch (err) {
      error(`Could not merge the site: ${err.message}.`)
      return { exitCode: 1 }
    }
  }
  const projDir = standIn ? standIn.siteDir : siteDir

  // The versions this copy holds after the pull: every site-content item the pulled
  // document carries (`pulledItemVersions`), banked below once the content is taken.
  let pulledVersions = null
  // The record documents this pull took — the re-bank pairs their list items with the files.
  let pulledRecordDocs = []
  let merge = { conflicted: [], changed: [] }
  let notTaken = false
  // The languages the backend holds text in that the site does not list: not written (`documentLanguages`).
  let outsideLanguages = []
  // A `blueprint.yml` the pull left as it was, and why (`@uniweb/build/uwx`, `writePulledBlueprint`).
  let blueprintKept = null
  // In a repository, each page's directory the app moved, by its path in the project: what git doesn't hold
  // follows it once the merge is made (`strayFiles`). And each one a page is no longer in (`clearRemovedPages`).
  let movedPages = []
  let removedPages = []
  // What the files say more of than the backend holds, with nothing changed there: written as they say it.
  let own = null
  try {
    if (base && !force) {
      own = await unsaid(() =>
        ownReading({
          siteDir: projDir,
          origin: client.origin,
          repo,
          base,
          siteDoc,
          recordDocs: folderTaken?.recordDocs,
          versions: { ...content?.itemVersions, ...folderLane?.versions },
          emit: { ...(declarations.size ? { declarations } : {}), fields }
        })
      )
    }
    if (siteDoc) {
      // Re-base the page attribution. The pulled document IS the backend's own
      // representation, so it becomes the remote base directly. We CLEAR the local
      // base rather than reuse it: our source files were just rewritten from this
      // document, and what we would emit from them is not byte-identical to it, so
      // the old local base no longer describes anything. The re-bank below sets it
      // from what we would emit; if that fails our side reports as unknown, which is
      // honest rather than wrong.
      writeUnitBases(projDir, client.origin, { remote: computeUnitHashes(siteDoc), local: {}, arrangement: arrangementOf(siteDoc) })
      pulledVersions = pulledItemVersions(siteDoc, content.itemVersions)
      // Per-item identity for the next push. Without it the backend reads our
      // records as new and re-mints every page and section row.
      // A unit the document no longer holds, removed in the app, leaves with its uuid.
      writeItemUuidsFrom(projDir, client.origin, siteDoc)
      // The collections section's identity has no file to live in either — same
      // reason, same remedy, keyed by name. A pull is the other route by which a
      // copy can recover it (see readQueryUuids).
      writeQueryUuidsFrom(projDir, client.origin, siteDoc)
      // Bring the media down BEFORE projecting: a newly-landed asset gains a map
      // entry, and the projection reads that map to put authored paths back. Run
      // after, and this pull's new assets would project as URLs and only restore
      // on the NEXT pull — a lag nobody would attribute to ordering.
      //
      // Declining is a project-level choice (`site.yml::assets.download: false`)
      // with a per-run override (`--no-assets`), because "we do not want the
      // bytes" is usually a property of the project and only sometimes of the
      // invocation (CI). Either way the content keeps its URL and still renders.
      if (fetchAssets) {
        const dl = await downloadMissingAssets({
          document: siteDoc,
          siteDir: projDir,
          origin: client.origin,
          onProgress: (m) => note(`  ${m}`),
          warn: (m) => note(`! ${m}`),
          // The mounts this pull writes into, as for the pages: a picture beside a mounted page is
          // found in the mounted folder, and one missing from it lands there only when it is one.
          writable: mounts.writable
        })
        if (dl.downloaded.length) {
          note(`Assets        : ${dl.downloaded.length} downloaded`)
        }
        if (dl.failed.length) {
          note(
            `Assets        : ${dl.failed.length} could not be fetched — content keeps their URL`
          )
        }
      }
      // ⭐ WHAT THE SITE'S FOUNDATION DECLARES, read from its source where it is local, as the build
      // reads it (`readSiteFoundationDeclarations`): a copy whose foundation has not been built — every
      // fresh clone — still knows which data key types which folder. ⛔ Until 2026-11-11 the pull read a
      // built `dist/` only, and such a copy wrote a typed folder's records again in their type's folder.
      const foundationDeclared = await readSiteFoundationDeclarations(projDir)
      const report = siteContentDocumentToProject({
        document: own?.siteDoc ?? siteDoc,
        siteRoot: projDir,
        foundation: foundationDeclared,
        // Which backend's asset ids to read back as the author's own paths. Without
        // it a pull leaves every image pointing at a backend route.
        backend: client.origin,
        prune,
        keepAuthoredFoundation,
        // So a query's `@acme/member` comes back as the author's `@/member`.
        scope: pullScope,
        dataModel,
        sectionType,
        // The mounts it may write into, each one the site declares writable (above).
        writableMounts: mounts.writable,
        // The keys this deployment's page Section takes: `subroutes` is the pull's to remove only where it is one.
        pageFields: fields?.pageFields ?? null,
        settingsFields: fields?.settingsFields ?? null,
        // Where each page was before this pull, read before its identity merged the pulled document's
        // in (`writeItemUuidsFrom`, above): a page the app moved is found where the files keep it.
        priorItems,
        priorQueries
      })
      if (standIn) {
        movedPages = report.renamed.map(({ from, to }) => ({ from: standIn.inProject(from), to: standIn.inProject(to) }))
        // Another page may have the directory by now.
        removedPages = report.pagesRemoved.filter((p) => !existsSync(p)).map(standIn.inProject)
      }
      wrote.push(...report.pages, ...report.sections, ...report.layout)
      removed.push(
        ...(report.deleted || []),
        ...(report.renamed || []).map((r) => r.from)
      )
      pages += report.pages.length
      sections += report.sections.length
      deleted += report.deleted.length
      leftAlone += report.leftAlone?.length || 0
      heldPages = report.held || []
      mountedPages = report.mountedPages || []
      mountRoutes = report.mountRoutes || []
      mountedMoved = mountedPagesMoved(mountedPages, pulledVersions, priorVersions)
      outsideLanguages = report.outsideLanguages || []
      blueprintKept = report.config?.blueprint?.file === 'kept' ? report.config.blueprint.note : null
      // ⭐ WHAT IT HELD, AS THE FILES KEEP IT — where each held page is in the files it wrote into, the
      // stand-in in a repository, and what they say there — for a push to leave out while they still
      // say it (`readHeldUnits`). Replaced by each pull that takes the site's content. In the stand-in's
      // cache, which comes back to the site with the others.
      try {
        const held = leftOutOfPush(heldPages).flatMap((h) => h.uuids || [])
        writeHeldUnits(projDir, client.origin, await heldUnitBaseline(projDir, client.origin, {
          held,
          // Where the files keep each item now, over where the backend keeps it — the same place but for a
          // page the pull held, and the one a `sync.json` without items still has.
          itemUuids: { ...collectUnitUuids(siteDoc), ...report.items },
          ...(declarations.size ? { declarations } : {}),
          fields
        }), held)
      } catch (err) {
        // The files did not emit: neither will a push from them, which this pull leaves to say why.
        writeHeldUnits(projDir, client.origin, {})
        note(`! could not record the pages this pull held: ${err.message}`)
      }
    }

    if (folderTaken) {
      const { folderDoc, recordDocs } = folderTaken
      pulledRecordDocs = recordDocs
      const report = recordsToProject({
        folderDoc,
        recordDocs: own?.recordDocs ?? recordDocs,
        siteRoot: projDir,
        opts: {
          // Whose record map to read and extend.
          backend: client.origin,
          resolveDeclaration: (name) => declByModel.get(name) || null,
          // The scope a model's `@/x` was qualified with, so `@acme/article` is placed
          // back in `records/article/` — see `pullScope`.
          scope: pullScope,
          // What the foundation declares, read again now the site's content (its `site.yml`) is in.
          foundation: await readSiteFoundationDeclarations(projDir),
          // ⭐ A record the app removed is removed here, as a page is: onto the stand-in in a
          // repository, where git merges it, and where this pull's outside-git consent says so.
          // `--no-delete` keeps its file, as it keeps a page's.
          prune
        }
      })
      recordsRemoved = (report.removed || []).map((p) => relative(projDir, p).split(sep).join('/'))
      removed.push(...(report.removed || []))
      // ⭐ A record given another identifier in the app: its file moved, as a renamed page's does.
      recordsRenamed = report.renamed.map(({ from, to }) => [from, to].map((p) => relative(projDir, p).split(sep).join('/')))
      wrote.push(...report.renamed.map(({ to }) => to))
      removed.push(...report.renamed.map(({ from }) => from))
      placedAgain = report.placedAgain
      // ⭐ THE FOLDER'S PLACEMENT IDENTITY, from the folder this pull took — as a push banks
      // it from the folder it sent. ⛔ Only a push banked it until 2026-09-25, so a copy that
      // had never pushed (every clone) sent its first folder with its placements uuid-less,
      // and the backend refused that push (`identity_required`, section `contents`) —
      // measured on a template clone's first edit.
      // Whole, so an entry the app removed leaves with it (`writeFolderPlacements`).
      if (folderDoc) writeFolderPlacements(projDir, client.origin, folderDoc)
      // …and what each record is held as, so a push can tell a record whose file moved schema.
      if (folderDoc) writeHeldTypes(projDir, client.origin, folderDoc)
      // The folder's organization, `folder.yml` in the records directory — named as
      // the author would write it (`records/folder.yml`, or under `paths.records`).
      if (report.records === 'updated') {
        info(`Wrote ${report.recordsFile}`)
        wrote.push(resolve(projDir, report.recordsFile))
      } else if (report.records === 'removed') {
        // The backend's folder has no sub-folders, and the file holds nothing else.
        info(`Removed ${report.recordsFile} — the folder has no sub-folders`)
        removed.push(resolve(projDir, report.recordsFile))
      }
      records += report.placed.length + report.updated.length
      // ⭐ Another site's records, mounted (`site.yml::paths`): read where they are, and left as the
      // owner's files hold them, since a pull of this site writes nothing there.
      if (report.leftToOwner?.length) {
        note(`  ${report.leftToOwner.length} record(s) are mounted from another site (site.yml paths:) and left as its files hold them`)
      }
      // ⭐ A FILE RECORD'S BYTES (`@uniweb/file`, 2026-09-28): fetched to where `folder.yml` now
      // places each one, as media are fetched. A file that did not arrive is a record not taken —
      // reported, and the pull fails below as it does for any, so the next one fetches it again.
      if (report.fileDownloads?.length && !probe) {
        const got = await downloadFileRecords({
          downloads: report.fileDownloads,
          siteDir: projDir,
          origin: client.origin,
          onProgress: (m) => note(`  ${m}`),
          warn: (m) => note(`! ${m}`)
        })
        records += got.downloaded.length
        wrote.push(...got.downloaded)
        if (got.failed.length) {
          report.skipped.push(
            ...got.failed.map((path) => ({ slug: relative(projDir, path), reason: 'its file could not be fetched' }))
          )
        }
      }
      // ⛔ A PULL THAT DID NOT PLACE A RECORD HAS NOT TAKEN THE BACKEND'S RECORDS.
      // Until 2026-09-23 each skip was a dim note, the pull said "✓ Pulled … 0
      // record(s)" and exited 0, and it banked the lane's ETag and tokens. So the next
      // pull would hear 304 and never retry, and a `refresh && push` would go on to
      // push — and a push sends the folder whole (`utils/records-guard.js`), so the
      // skipped records would leave it. It is an error now, the lane is not recorded
      // as taken (below), and the exit is non-zero (the end).
      if (report.skipped.length) {
        recordsNotPlaced = describeUnplacedRecords({
          docs: folderLane.docs,
          taken: report.placed.length + report.updated.length + report.unchanged.length + (report.leftToOwner?.length || 0),
          skipped: report.skipped
        })
        error(recordsNotPlaced.headline)
        for (const line of recordsNotPlaced.lines) note(`  ${line}`)
      }
      for (const w of report.warnings) note(`! ${w}`)
    }

    // ⭐ With no common history, each file that says what the backend holds is left as this copy
    // writes it (`keepWhatMeansTheSame`): only a difference in content is a conflict.
    if (standIn && !base && !force) {
      merge.keptAsWritten = await keepWhatMeansTheSame({ standIn, repo, origin: client.origin, declarations, fields })
    }

    // ⭐ A PROBE STOPS HERE, the stand-in holding what this pull would take: what differs
    // from the base is what the backend changed — or, with no base, what differs at all, which
    // way unknown (`noBase`). Nothing is banked; `finally` closes it.
    if (probe) {
      // The items the backend holds at another version than this copy last saw. With no file to
      // show for them, it is a page a pull does not write (a mounted folder's), or a push from
      // another copy these files already hold; either way a push from here may be refused.
      const seen = readItemBaseVersions(siteDir, client.origin)
      const itemsBehind = Object.entries(content?.itemVersions || {}).filter(([uuid, v]) => seen[uuid] && seen[uuid] !== v).length
      const files = standIn.changes()
      return {
        exitCode: 0,
        probe: {
          files,
          // In a YAML file the pull would change, the keys whose values it changes (`changedKeys`).
          keys: yamlKeysChanged(files, { repo, rev: onto, siteDir: standIn.siteDir }),
          // Of those, the files this copy changed too since the sync point: the pull merges the two, and
          // stops on a part changed both ways. ⛔ Until 2026-11-16 a dry run named such a file as one the
          // pull "would change", and the pull then stopped on it (measured that day on a site's copy).
          changedHereToo: base ? changedSince(repo, onto, files) : [],
          itemsBehind,
          // By route: the mounted pages the backend moved, which the next push puts back, and the pages
          // held because their files cannot say what the app made of them.
          mountedMoved,
          held: heldPages.map(({ route, what }) => ({ route, what })),
          recordsNotPlaced: Boolean(recordsNotPlaced),
          // The commit the pull merges from: where the files and the backend last held the same, which
          // status counts what waits to be pushed from when another copy has pushed since this one synced.
          ...(base ? { base } : { noBase: true, movedFrom: siteMovedFrom })
        }
      }
    }

    // Outside git: what this pull wrote, so the next one can tell its own output from the
    // author's work. Config files are rewritten every pull whether or not they changed;
    // include the ones the projector owns so a pull-then-pull doesn't trip on them either.
    if (!repo) {
      recordWritten(
        siteDir,
        [
          ...wrote,
          // The records folder's `folder.yml` is in `wrote` when this pull wrote it.
          ...['site.yml', 'theme.yml', 'head.html', 'queries.yml'].map((f) =>
            join(siteDir, f)
          )
        ],
        removed
      )
    }

    // ⛔ RE-BANK THE SEND-ONLY-CHANGED HASHES OVER WHAT THE BACKEND HOLDS.
    //
    // The projection is canonical, not byte-identical to what was on disk: it moves
    // section ordering out of filename prefixes (`1-hero.md` → `hero.md` plus an
    // explicit `sections:` list) and stamps each section's `id`. Lossless, and a
    // different document — which is exactly why the `local` unit base is cleared above.
    //
    // ⚠️ That same reasoning was never carried to the hashes, so they were left STALE
    // rather than unknown, and `uniweb status` reported unpushed content immediately
    // after a pull, permanently. Measured on matinee 2026-08-29: push → pull reported
    // 1 changed of 8, with nothing edited in between.
    //
    // ⭐ Over the backend's content — the stand-in's, in a repository — never over local
    // work merged into it: a hash banked for an edit says it is already pushed.
    //
    // Best-effort: a failure here costs an unnecessary re-send on the next push, never
    // wrong content, and must not fail a pull whose content is already taken.
    if (projected) {
      try {
        await rebankSyncHashes(projDir, client.origin, {
          siteDoc,
          recordDocs: pulledRecordDocs,
          ...(declarations.size ? { declarations } : {}),
          fields,
          contentAgreed: !heldPages.length && !mountedMoved.length,
          own: own?.banked
        })
      } catch (err) {
        note(`! could not re-bank the sync cache: ${err.message}`)
        note('  The next push will re-send content that is already current.')
      }
    }

    // ── In a repository: commit the backend's content, and merge it ──────────
    if (standIn) {
      const syncFile = join(siteDir, 'sync.json')
      const cacheFile = join(siteDir, '.uniweb', 'backend-cache.json')
      const before = { sync: bytesOf(syncFile), cache: bytesOf(cacheFile) }
      // The files as the person left them, before this pull writes anything back: whether a merge
      // sets work of theirs aside. ⛔ Until 2026-11-13 it was judged after the write-back below, so a
      // pull that changed `sync.json` (a page added or removed in the app) said "your uncommitted
      // changes come back" to someone who had none.
      const asTheyLeftThem = snapshotFiles(repo)
      // What this copy keeps, taken back from the stand-in: the identity the backend minted
      // (`sync.json`, before the merge, so a merge's stash carries it) and its caches.
      const syncNow = bytesOf(join(projDir, 'sync.json'))
      if (syncNow && !(before.sync && syncNow.equals(before.sync))) writeFileSync(syncFile, syncNow)
      const cacheNow = bytesOf(join(projDir, '.uniweb', 'backend-cache.json'))
      if (cacheNow) {
        mkdirSync(dirname(cacheFile), { recursive: true })
        writeFileSync(cacheFile, cacheNow)
      }
      // ⭐ A history with no sync point gets one even when nothing differs, so the next pull
      // has a base; so does `--force`.
      const made = standIn.commit({
        parent: base,
        subject: pulledFrom(client.origin),
        origin: client.origin,
        siteUuid: siteContentUuid,
        always: force || !base
      })
      // The commit that holds the backend's content as the files would — the base itself when
      // they hold the same.
      merge.theirs = made.commit || base
      if (!made.commit) {
        // The backend holds what the base holds: nothing to merge.
        writeSyncPoint(siteDir, client.origin, base)
      } else {
        // The files as they are, to tell what the pull changes in them from what they held.
        const files = snapshotFiles(repo)
        // ⭐ EVERY REPOSITORY'S MERGE IS CHECKED BEFORE ANY IS MADE — each writable mount's submodule,
        // then the site's: one that cannot take its merge leaves every other as it was. Then each
        // submodule's is made, then the site's, whose commit records the one made in each.
        const subs = (made.nested || [])
          .filter((n) => n.commit)
          .map((n) => ({ ...n, segment: nested.find((x) => x.at === n.at)?.segment, before: n.repo.head, files: snapshotFiles(n.repo) }))
        let result = null
        if (!force) {
          for (const n of subs) {
            const stopped = mergeStopper(n.repo, n.commit)
            if (stopped) {
              result = { ...stopped, where: n.at }
              break
            }
          }
          if (!result) result = mergeStopper(repo, made.commit, { roots })
        }
        // What git doesn't hold in each directory that moves, listed while it is there, and what was added to one,
        // or to a deleted page's, since the base.
        const strays = result ? [] : strayFiles(movedPages)
        const added = result || force ? [] : addedFiles(repo, base, movedPages, removedPages)
        for (const n of subs) n.added = result || force ? [] : addedFiles(n.repo, nested.find((x) => x.at === n.at)?.rev ?? null, movedPages, removedPages)
        if (!result) {
          for (const n of subs) {
            n.result = force
              ? takeSyncPoint(n.repo, n.commit, { roots: n.roots, message: 'Take the edits made in the app' })
              : mergeSyncPoint(n.repo, n.commit, { message: 'Merge the edits made in the app' })
            if (!n.result.ok) {
              result = { ...n.result, where: n.at }
              break
            }
          }
        }
        if (!result) {
          result = force
            ? takeSyncPoint(repo, made.commit, { roots, message: takenFrom(client.origin) })
            : mergeSyncPoint(repo, made.commit, { message: mergedFrom(client.origin), roots })
        }
        // A path in a submodule, as the person reads it: from the site's folder.
        const fromSite = (p) => posix.relative(repo.path === '.' ? '.' : repo.path, p) || '.'
        const there = result.where ? ` in ${fromSite(result.where)}, a submodule a writable mount is in` : ''
        const named = (p) => (result.where ? fromSite(posix.join(result.where, p)) : p)
        if (!result.ok) {
          // ⛔ A merge that could not be made took nothing: the files are as they were, and
          // nothing of this pull is recorded as taken.
          notTaken = true
          restore(syncFile, before.sync)
          restore(cacheFile, before.cache)
          if (result.reason === 'untracked') {
            error(`Not merged — the backend's content would overwrite ${result.paths.length} file(s)${there} that are not committed:`)
            for (const p of result.paths.slice(0, 12)) note(`  ${named(p)}`)
            if (result.paths.length > 12) note(`  … and ${result.paths.length - 12} more`)
            note('Commit them, or move them aside, then pull again.')
          } else if (result.reason === 'merge-in-progress') {
            error(`A merge is in progress${there || ' here'}.`)
            note('Finish it (`git commit`) or abandon it (`git merge --abort`), then pull.')
          } else if (result.reason === 'unmerged') {
            error(`${result.paths.length} file(s)${there || ' here'} are in conflict:`)
            for (const p of result.paths.slice(0, 12)) note(`  ${named(p)}`)
            note('Settle them first — `git status` says how — then pull.')
          } else {
            error(`Could not merge the backend's content${there}:`)
            for (const line of String(result.detail).split('\n').slice(0, 8)) note(`  ${line}`)
          }
        } else {
          merge.conflicted = result.conflicted || []
          merge.stashKept = Boolean(result.stashKept)
          // ⭐ Each new file where its page is, in every repository, before anything is said of the merge.
          const elsewhere = [
            ...subs.flatMap((n) => placeAdded(n.repo, n.added, { before: n.before, theirs: n.commit })),
            ...placeAdded(repo, added, { before: repo.head, theirs: made.commit })
          ]
          // ⭐ Each submodule's merge, recorded as the site's pin (`recordNestedPins`).
          if (subs.length) {
            const recorded = recordNestedPins(
              repo,
              subs.map((n) => ({ at: n.at, repo: n.repo, conflicted: n.result.conflicted || [] })),
              { message: (at, head) => `${repo.path}: ${at} at ${head.slice(0, 7)}, with the edits made in the app` }
            )
            if (recorded.error) note(`! The site's pin of a submodule is not recorded: ${recorded.error}`)
            const siteNow = unmergedPaths(repo)
            if (recorded.concluded && siteNow.length) merge.stashKept = true
            merge.conflicted = [...siteNow, ...subs.flatMap((n) => (n.result.conflicted || []).map((p) => posix.join(n.at, p)))]
            merge.nested = subs.map((n) => ({
              at: n.at,
              segment: n.segment,
              files: n.files,
              before: n.before,
              repo: n.repo,
              conflicted: n.result.conflicted || [],
              stashKept: Boolean(n.result.stashKept),
              pin: recorded.pins.find((p) => p.at === n.at)
            }))
          }
          // Whether work of the person's was set aside for the merge: the files as they left them,
          // against HEAD. The identity this pull wrote back is its own, and comes back with the rest.
          merge.setAside = asTheyLeftThem !== repo.head
          merge.noBase = !force && !base
          merge.movedFrom = merge.noBase ? siteMovedFrom : null
          merge.changed = changedInFiles(repo, {
            from: repo.head,
            files,
            roots,
            staged: merge.conflicted.length > 0 && !merge.stashKept,
            skip: merge.conflicted
          })
          // …and what each submodule's merge changed in its folders, from the site's folder.
          for (const n of merge.nested || []) {
            const changed = changedInFiles(n.repo, { from: n.before, files: n.files, staged: n.conflicted.length > 0 && !n.stashKept, skip: n.conflicted })
            merge.changed.push(...changed.map(([st, p]) => [st, fromSite(posix.join(n.at, p))]))
          }
          writeSyncPoint(siteDir, client.origin, made.commit)
          // ⭐ And what git doesn't hold follows the page its owner moved. (A file the system keeps there for
          // itself, `.DS_Store`, goes too, with nothing to say of it.)
          const { brought, left } = bringStrays(strays)
          const asRead = (p) => fromSite(relative(repo.top, p).split(sep).join('/'))
          const said = (paths) => paths.map(asRead).filter((p) => !posix.basename(p).startsWith('.'))
          merge.changed.push(...said(brought).map((p) => ['R', p]))
          merge.leftBehind = said([...elsewhere, ...left])
          const inConflict = merge.conflicted.map((p) => join(repo.top, p))
          merge.stillThere = clearRemovedPages(removedPages.filter((dir) => !inConflict.some((p) => p.startsWith(dir + sep)))).map(asRead)
        }
      }
      // ⭐ What this pull wrote where the repository ignores it travels in no commit — media
      // in a folder kept out of git — so it is placed where the files lack it, once the
      // content is taken. Never over a file they have.
      if (!notTaken) {
        const placed = standIn.placeIgnored()
        if (placed.length) {
          note(`Placed ${placed.length} file(s) the repository ignores, which no commit carries:`)
          for (const p of placed.slice(0, 12)) note(`  ${p}`)
          if (placed.length > 12) note(`  … and ${placed.length - 12} more`)
        }
      }
      standIn.close()
      standIn = null
      // ⭐ And the identity it wrote, `sync.json`, as a push commits it: one new section in the app
      // changes it. ⛔ Until 2026-10-30 a pull that brought one left the file changed, until the next push.
      if (!notTaken && !merge.conflicted.length) {
        const recorded = commitWriteBacks(siteDir, client.origin, { only: ['sync.json'] })
        if (recorded?.error) reportWriteBacks(recorded, { note })
      }
    }
  } finally {
    standIn?.close()
  }

  // ⛔ THE TOKENS AND ETAGS SAY "THIS COPY HOLDS THE BACKEND'S VERSION" — so they are
  // banked only once the content is taken: written, merged, or in conflict for a person to
  // settle. In a repository they describe the sync point recorded above, and a push uses
  // them only while HEAD holds it (`untakenBase`, backend/site-sync.js). Measured
  // 2026-09-23, both, when they were banked for content a merge did not take: a push that
  // quietly put back a heading another writer had replaced, and pulls answered 304 forever.
  if (!notTaken) {
    for (const lane of [content, folderLane]) {
      if (!lane || lane.notModified || lane.refused) continue
      // Records this pull did not place were not taken, so neither is their lane.
      if (lane === folderLane && recordsNotPlaced) continue
      mergeBaseVersions(siteDir, client.origin, lane.versions)
    }
    // ⭐ The site-content items' versions REPLACE what this copy held: a pull is how it
    // sees the site, and a version kept for an item the site no longer has would be sent
    // again, asking the backend to delete it. The folder lane's are not kept — that lane
    // is gated by its entity versions, the folder's among them (`readFolderTaken`). (Both were merged into one map until 2026-10-07.)
    if (pulledVersions && content && !content.notModified && !content.refused) {
      // ⭐ Held where the files cannot take the app's change: a page they cannot say, and each page of a
      // mount the pull could not write. ⛔ Until 2026-11-04 a mount's took the backend's version, and the
      // next push put the folder's back over the app's edit.
      const leftOut = leftOutOfPush(heldPages)
      const keptAt = [...heldPages.filter((h) => !leftOut.includes(h)), ...mountedPages]
      writeItemBaseVersions(siteDir, client.origin, agreedVersions(pulledVersions, keptAt, priorVersions, leftOut))
    }
    // Persist the ETags so the next pull is conditional (304 when unchanged). The
    // folder's is DROPPED when records were not placed, so the next pull fetches
    // them again rather than hearing 304 about a state it never took.
    writePullCache(siteDir, {
      content: etagContent,
      folder: recordsNotPlaced ? null : etagFolder
    })
  }
  if (recordsNotPlaced) {
    note('Records not recorded as taken — the next pull fetches them again.')
  }

  const summary =
    `Pulled — ${pages} page(s), ${sections} section(s), ${records} record(s)` +
    (deleted ? `, ${deleted} deleted` : '') +
    (recordsRemoved.length ? `, ${recordsRemoved.length} record(s) removed in the app` : '')
  if (notTaken || recordsNotPlaced) info(summary)
  else success(summary)
  // ⭐ Each record the app removed, by its file: one a person meant to keep is brought back by restoring
  // the file and pushing it, when it goes up as a new record.
  for (const p of recordsRemoved.slice(0, 12)) note(`  removed in the app: ${p}`)
  if (recordsRemoved.length > 12) note(`  … and ${recordsRemoved.length - 12} more`)
  // Outside git, where no merge lists what it changed.
  if (!repo) {
    for (const [from, to] of recordsRenamed.slice(0, 12)) note(`  given another identifier in the app: ${from} → ${to}`)
    if (recordsRenamed.length > 12) note(`  … and ${recordsRenamed.length - 12} more`)
  }
  // ⭐ Said, since the files show a record in one place where the app shows it in more (`collectHeldEntries`).
  for (const { path, name, at } of placedAgain.slice(0, 12)) {
    note(`  ${path || name}: the app also keeps it ${at ? `in ${at}` : 'at the top of the folder'}. folder.yml places a record once, so your files don't say so, and a push leaves it as it is.`)
  }
  if (placedAgain.length > 12) note(`  … and ${placedAgain.length - 12} more in several places`)
  // ⭐ Said, since it edits `site.yml`: the route is the mount's key there, and its local folder.
  if (!notTaken) {
    for (const { from, to } of mountRoutes) {
      note(
        to
          ? `The app renamed /${from}, a mounted route, to /${to}: \`paths:\` in site.yml says pages/${to} now, and its local folder moved with it. The mounted folder is as it was.`
          : `The app removed /${from}, a mounted route: it is gone from \`paths:\` in site.yml, with its local folder. The mounted folder is as it was.`
      )
    }
  }
  if (leftAlone) {
    note(
      `Left as written: ${leftAlone} page(s) a pull cannot write — in a mounted folder it cannot merge into, what an atomic-parent cannot hold, or two pages on one route. ` +
        "An edit made to one in the app is held: kept on the backend, not undone by a push while the page's file is unchanged, and a push that changed it stops."
    )
    if (mountedMoved.length) {
      note(`Held: ${mountedMoved.length} mounted page(s) changed in the app, which their folder cannot take:`)
      for (const route of mountedMoved) note(`  /${route}`)
      for (const m of mounts.held) for (const line of heldMountLines(m)) note(line)
    }
    if (heldPages.length) {
      note(
        `Held: ${heldPages.length} page(s) whose files cannot say what the app made of them. The site keeps the app's version and the files keep theirs; ` +
          'a push leaves it, and one that changes such a page is refused. Undo it in the app, and pull again.'
      )
      for (const { route, what } of heldPages) note(`  /${route}: ${what.join(', ')}`)
    }
    // ⭐ A mounted folder's pages are as current as its repository, which no pull moves.
    for (const line of await behindLines(siteDir)) note(line)
  }
  // ⭐ Said, since the file and the site now differ: the file is the author's, and the next push sends it.
  if (blueprintKept) note(blueprintKept)
  // ⭐ Said, because the text is not in a translation file: one would make the language the site's,
  // and the next publish would ask to serve it (`uwx/source-locale.js`). It is kept for the push to
  // send back (`locales/_kept.json`), since a language removed in the app keeps its translations.
  if (outsideLanguages.length) {
    info(
      `The app holds text in ${outsideLanguages.join(', ')}, which this site does not list among its languages, ` +
        'so it is not published. It is kept, and your translation files leave it out.'
    )
    note('To use it, add the language in the app (Site ▸ Languages), then pull again.')
  }
  if (repo && !notTaken) {
    if (merge.movedFrom) note(`The site's folder moved from ${merge.movedFrom}. This pull records where it is now.`)
    // ⭐ What the pull changed in the files — not the backend's content against the base,
    // which also lists what the files already held (`changedInFiles`).
    if (projected && merge.changed.length) {
      info(
        force
          ? `Took ${client.origin}'s version of ${merge.changed.length} file(s):`
          : `Merged ${merge.changed.length} change(s) from ${client.origin}:`
      )
      const label = { A: 'added', M: 'changed', D: 'removed', R: 'renamed' }
      for (const [s, p] of merge.changed.slice(0, 12)) note(`  ${label[s] || s} ${p}`)
      if (merge.changed.length > 12) note(`  … and ${merge.changed.length - 12} more`)
      if (force) note('What they held is in the commit before this one (`git diff HEAD^1 HEAD`), unless it was never committed.')
      // ⭐ Said, since no commit changed them: `uniweb status` counts them as waiting to be pushed.
      if (own) {
        note(`${own.files.length} file(s) here hold what it does not have yet — \`uniweb push\` sends them:`)
        for (const p of own.files.slice(0, 12)) note(`  ${p}`)
        if (own.files.length > 12) note(`  … and ${own.files.length - 12} more`)
      }
    } else if (!merge.conflicted.length) {
      // ⛔ Nothing changed in the files is not the files holding what the backend has: what
      // this copy changed since the base, the backend lacks. Until 2026-10-18 it said they
      // held it either way — measured over a revert the backend did not have yet.
      // …and what its files say more of, with no change to show for it (`ownReading`).
      const changed = merge.theirs ? filesDifferFrom(repo, merge.theirs, roots, unsentPaths(siteDir)) : []
      const ahead = [...new Set([...changed, ...(own?.files ?? [])])]
      if (!ahead.length) note(`Your files already hold what ${client.origin} has.`)
      else {
        note(`Nothing new from ${client.origin}. ${ahead.length} file(s) here hold changes it does not have yet — \`uniweb push\` sends them:`)
        for (const p of ahead.slice(0, 12)) note(`  ${p}`)
        if (ahead.length > 12) note(`  … and ${ahead.length - 12} more`)
      }
    }
    if (merge.leftBehind?.length) {
      note(`${merge.leftBehind.length} file(s) of yours are not where their page is now — another file has the name there, or the system would not move it:`)
      for (const p of merge.leftBehind.slice(0, 12)) note(`  ${p}`)
      if (merge.leftBehind.length > 12) note(`  … and ${merge.leftBehind.length - 12} more`)
    }
    if (merge.keptAsWritten?.length) {
      note(`${merge.keptAsWritten.length} file(s) differ from ${client.origin}'s only in how they are written, and are left as they are:`)
      for (const p of merge.keptAsWritten.slice(0, 12)) note(`  ${repo.prefix}${p}`)
      if (merge.keptAsWritten.length > 12) note(`  … and ${merge.keptAsWritten.length - 12} more`)
    }
    // ⛔ ONE SECTION, ONE FILE. Each side adding a section under its own name — `1-lost.md` here, the
    // backend's `lost.md` — merges without a conflict, and the page would show it twice (2026-11-12).
    merge.namedTwice = sectionsNamedTwiceIn(siteDir)
    if (merge.namedTwice.length) {
      error(`${merge.namedTwice.length} page(s) hold a section in two files, which the merge left side by side:`)
      for (const line of merge.namedTwice) note(`  ${line}`)
      note('A number orders a section and never names it, so each pair is one section. Keep one file of each, then `git commit`.')
    }
    // ⛔ A PAGE ITS OWNER DELETED COMES BACK WITH WHAT IS LEFT IN ITS DIRECTORY, and git sees no conflict in a
    // file one side added to a directory the other removed.
    if (merge.stillThere?.length) {
      error(`The app deleted a page whose directory still holds ${merge.stillThere.length} file(s) of yours:`)
      for (const p of merge.stillThere.slice(0, 12)) note(`  ${p}`)
      if (merge.stillThere.length > 12) note(`  … and ${merge.stillThere.length - 12} more`)
      note('Every directory under pages/ is a page, so the next push would make a new one of it. Move or delete it — or push, to bring the page back with what is there.')
    }
    if (merge.conflicted.length) {
      error(`${merge.conflicted.length} file(s) have conflicts to resolve:`)
      for (const f of merge.conflicted) note(`  ${f}`)
      if (merge.stashKept) {
        // The merge is made; what clashed is the uncommitted work put back over it.
        note('Your uncommitted changes there overlap what the pull brought.')
        note('Settle the markers and `git add` each file, then `git stash drop` — git kept those changes in the stash as well.')
      } else {
        if (merge.noBase) {
          note(
            merge.movedFrom
              ? `No commit in this history holds the site where it is now, so nothing tells`
              : `No commit in this history is one ${client.origin}'s content came from, so nothing tells`
          )
          note("your changes from the backend's: each file that says something else is a conflict, yours against the backend's.")
          note('Once this merge is committed, later pulls merge from it.')
        }
        note(
          `Settle them and \`git add\` each, then \`git commit\` to finish the merge${merge.setAside ? ' — your uncommitted changes come back with it' : ''}.`
        )
      }
    }
    // ⭐ A SUBMODULE'S NEW COMMITS ARE ITS OWN REPOSITORY'S, which no push of the site sends: its remote
    // must hold them before the site's remote holds the commit that names them, or a clone of the site
    // cannot check it out. The pull pushes neither; it says what to push, in that order.
    if (merge.nested?.length) {
      const surveyed = await mountedRepositories(siteDir)
      for (const n of merge.nested) {
        const dir = posix.relative(repo.path === '.' ? '.' : repo.path, n.at) || '.'
        // Each command as it runs from here.
        const abs = join(repo.top, n.at)
        const rel = relative(process.cwd(), abs) || '.'
        const here = rel.length <= abs.length ? rel : abs
        if (n.conflicted.length) {
          note(`${dir} is a submodule: settle its conflicts and commit there, then record it here (\`git add ${here}\`) and commit.`)
          continue
        }
        const follows = surveyed.find((m) => m.segment === n.segment)?.follows
        // The branch: its remote's own default when `.gitmodules` names none — what this checkout
        // recorded of it, so nothing is asked of the remote.
        let branch = follows?.branch ?? null
        if (follows && !branch) {
          try {
            branch = execFileSync('git', ['symbolic-ref', '--short', '-q', `refs/remotes/${follows.remote}/HEAD`], { cwd: join(repo.top, n.at), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().replace(`${follows.remote}/`, '') || null
          } catch {
            branch = null
          }
        }
        const push = !follows
          ? null
          : follows.upstream
            ? `git -C ${here} push`
            : `git -C ${here} push ${follows.remote} HEAD:${branch ?? '<branch>'}`
        note(
          `${dir} is a submodule, and the app's edits are a commit in it, which its remote does not hold yet: push it there before you push this repository` +
            (push ? ` — \`${push}\`.` : '.')
        )
      }
    }
  }
  // Unresolved conflicts are a non-zero exit, the way a conflicted `git merge` is.
  // The pull itself worked; there is work left for a human. This is what makes a
  // chained `uniweb pull && uniweb push` safe by construction — without it, the
  // obvious one-liner pushes conflict markers into live content.
  // Records it could not place are the same: the pull ran, and what it was sent is not
  // all in the files — a chained push must not go on as if it were. And a merge that
  // could not be made took nothing.
  return {
    exitCode: merge.conflicted.length || merge.namedTwice?.length || merge.stillThere?.length || recordsNotPlaced || notTaken ? 1 : 0,
    merge
  }
}

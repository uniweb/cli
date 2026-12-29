/**
 * uniweb push — push a site to the backend over its two directional lanes:
 *   - content lane → `@uniweb/site-content` (the static half: pages, sections,
 *     layout, theme, foundation ref, extensions, collection decls);
 *   - folder lane → one `@uniweb/folder` + the collection-record entities it
 *     references (the dynamic half; the `$ref` closure rides together).
 *
 * Each entity is an entity-content document (`$id` + `$schema` + sections). The site's
 * identity on a backend is its site-content uuid, in that backend's section of
 * `sync.json`. A first push to a backend has none — it CREATEs the site (uuid-less),
 * the backend mints + adopts it and returns the new uuid, which `push` records in
 * `sync.json`. Later pushes
 * UPDATE by that uuid. The folder lane is keyed by the SAME site-content uuid —
 * the backend owns the site's `@uniweb/folder`, so the framework never holds a
 * folder uuid. Records still round-trip their own `$uuid`
 * (back-filled into their source files). site-content items carry a per-item `$uuid`
 * too, stamped at emit from `sync.json` rather than from author files — without
 * it the backend reads every record as new and recreates every page and section row.
 * Push-only, and gated on the backend's per-entity `version`
 * (see "Pushes are GATED by default" below); `--force` restores last-push-wins.
 *
 * Order: content first (CREATE or UPDATE — the site must exist before its folder),
 * then the folder, keyed by the site's uuid. On a brand-new site the backend creates
 * the folder on its first folder push for that uuid.
 *
 * `uniweb login && uniweb push`. Run from a site, or a workspace with one site.
 *
 * Usage:
 *   uniweb push                          Bring the foundation along, push both lanes,
 *                                        back-fill $uuid
 *   uniweb push --org @org               Work in @org for this push, instead of the
 *   uniweb push --personal               workspace chosen at `uniweb login` (or your
 *                                        personal workspace). A site this push creates
 *                                        is created — owned — there; a site the backend
 *                                        keeps in another workspace stops the push.
 *   uniweb push --dry-run                Report what would be pushed; submit nothing
 *   uniweb push -o out.uwx               Write the .uwx file(s) per lane; submit nothing
 *   uniweb push --foundation <dir>       Use this local foundation for the Model schema
 *   uniweb push --all                    Send every record (bypass the changed-only cache)
 *   uniweb push --force                  Overwrite upstream changes (drop the staleness gate)
 *   uniweb push --commit [-m <message>]  In a repository, commit the site's content first —
 *                                        a push there sends only what is committed
 *   uniweb push --no-release             Send content against the foundation already
 *                                        released; release nothing
 *   uniweb push --bump                   Release above a newer registered version
 *
 * Pushes are GATED by default: each entity carries the backend `version` this clone
 * last saw (a top-level `base_version` on the manifest entry), and the backend refuses the whole package
 * atomically — before any write — if its stored version has moved. That prevents a
 * developer who hasn't pulled from silently destroying an app author's edits (the
 * backend's reconcile deletes items absent from the package, so an author's NEW page
 * would be hard-deleted). `--force` omits the token and restores last-push-wins.
 *
 * Backend: the one you are logged in to — UNIWEB_SERVER overrides it for a script
 *   (resolveBackendOrigin). Auth: UNIWEB_TOKEN  >  the stored session  >  `uniweb login`.
 *   No `--server` or `--token`: switching and signing in are `uniweb login`.
 *
 * The two-lane SUBMISSION (POST both lanes, back-fill uuids, persist the
 * send-only-changed cache) lives in `../backend/site-sync.js` so `uniweb publish`
 * (the composite path) reuses the exact same logic. This command owns flag parsing,
 * the emit, and the `-o`/`--dry-run` preview.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import yaml from 'js-yaml'
import { emitSyncPackages, readBackendState } from '@uniweb/build/uwx'
import { findSiteCopies, describeSiteCopies } from '../utils/site-copies.js'
import { uploadSiteMedia, describeAssetRefusal } from '../backend/site-media.js'
import { updateBackendMap, carryServed, SYNC_STORE_FILE } from '@uniweb/build/uwx'
import { BackendClient, BackendUnreachableError } from '../backend/client.js'
import { resolveSiteDir } from './deploy.js'
import { refuseIfContentDoesNotConform } from '../utils/conformance.js'
import { checkFlags } from '../utils/flag-guard.js'
import {
  syncedElsewhere,
  describeSyncedElsewhere
} from '../utils/site-identity.js'
import { confirm, isNonInteractive } from '../utils/interactive.js'
import { announceServices, foundationSupports } from '../backend/service-request.js'
import { guardEmptyRecords, noteFolderLeftAlone, noteMovedRecords } from '../utils/records-guard.js'
import { settleRetiredRecords } from '../utils/retired-records.js'
import { bringFoundationAlong, filesAReleaseWrites } from '../backend/foundation-bring-along.js'
import { repoOf } from '../utils/sync-point.js'
import {
  makeModelResolver,
  readSyncCache,
  readBaseVersions,
  readItemBaseVersions,
  readUnitBases,
  readHeldUnits,
  refuseChangedHeld,
  noteHeldLeftOut,
  readItemUuids,
  readFolderItemUuids,
  readFolderTaken,
  readQueryUuids,
  readRecordItemUuids,
  deploymentFields,
  ensureRegisteredFoundation,
  recoverUnbankedIdentity,
  folderBase,
  ensureItemUuids,
  refuseUnsendableRecords,
  createSiteFromItsContent,
  clearRemoteSyncStateIfUnbound,
  untakenBase,
  keepTranslationsOfEdits,
  unsettledFiles,
  commitWriteBacks,
  reportWriteBacks,
  holdUnchangedPush,
  pushSyncPackages,
  readSiteWorkspace,
  sentSiteDocument
} from '../backend/site-sync.js'
import { sendsBlueprint, sentBlueprintNote } from '../backend/blueprint-reach.js'
import { commitBeforeSending } from '../backend/commit-before-sending.js'
import { mountsBeforeSending } from '../backend/mounts-before-sending.js'
import { resolveWorkspace, describeWorkspace, previewWorkspace, SOURCE_LABEL } from '../backend/workspace.js'

// Re-exported for downstream importers (pull.js, push.test.js) that read these
// helpers from this module — their canonical home is now ../backend/site-sync.js.
export {
  extractMintedSiteUuid,
  makeModelResolver
} from '../backend/site-sync.js'

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[36m'
}
const log = console.log
const success = (m) => log(`${colors.green}✓${colors.reset} ${m}`)
const error = (m) => console.error(`${colors.red}✗${colors.reset} ${m}`)
const info = (m) => log(`${colors.blue}→${colors.reset} ${m}`)
const note = (m) => log(`  ${colors.dim}${m}${colors.reset}`)
const warn = (m) => log(`${colors.yellow}\u26a0${colors.reset} ${m}`)

function flagValue(args, name) {
  const eq = args.find((a) => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const i = args.indexOf(name)
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith('-'))
    return args[i + 1]
  return null
}

export async function push(args = [], deps = {}) {
  // An unrecognized flag is invisible to a literal scan, so it silently keeps the
  // default — a mistyped `--dry-run` would push for real. A backend flag or `--token`
  // is refused too, naming `uniweb login` (`utils/flag-guard.js`). *(This named
  // `--backend` as the example until 2026-10-16; push has taken no backend flag since
  // 2026-09-21.)*
  //
  // `sync` validates the UNION of its two halves' flags and forwards raw argv, so a
  // legal `uniweb sync --no-git` would be rejected here. It passes `skipFlagCheck`.
  if (!deps.skipFlagCheck) {
    const bad = checkFlags('push', args)
    if (bad) {
      error(bad.message)
      return { exitCode: 2 }
    }
  }
  const dryRun = args.includes('--dry-run')
  const output = flagValue(args, '-o') || flagValue(args, '--output')
  const foundationDir = flagValue(args, '--foundation')
  const sendAll = args.includes('--all') // bypass the send-only-changed cache
  // --force drops the optimistic-concurrency precondition, making the push
  // unconditional (the backend then falls back to its `collision` policy). It is
  // deliberately NOT "send collision=force": when a base_version is present the
  // backend consults it and never looks at `collision`, so forcing has to mean
  // OMITTING the token — the HTTP If-Match idiom.
  const force = args.includes('--force')

  const siteDir = await resolveSiteDir(args, 'push')

  // ⭐ A GATE, before anything is sent: the backend checks these records against the
  // schemas this push registers, so one that does not conform would be refused on
  // arrival or lose a value on the way. See utils/conformance.js.
  if (await refuseIfContentDoesNotConform(siteDir, { args })) return { exitCode: 1 }
  // ⭐ THE BACKEND YOU ARE LOGGED IN TO is where this goes *[Diego, 2026-09-21]*, for every
  // backend verb (resolveBackendOrigin). Only UNIWEB_SERVER — the automation
  // override — outranks it, and nothing talks to a backend the user is not logged in to:
  // logged in nowhere, the origin is the default backend and the first request asks for
  // that login. ⛔ There is no `--server` here: switching is `uniweb login --server`.
  // ⛔ The project's own record — its synced backend, deploy.yml's default target — routes
  // NOTHING. For part of 2026-09-21 it answered a "logged in nowhere" tier, which cannot
  // be reached: *"We do not allow any communication with backend if the user is not
  // logged into a backend."*
  // One front door. The bearer is resolved lazily on first need (a non-local Model
  // read during the build, or the submit). Offline emit (--dry-run / -o) is fully
  // offline: it never submits, and its Model resolver never reads from the backend
  // (the `offline` flag below), so it never authenticates — even when a collection
  // references a Model the local foundation doesn't define.
  const client = new BackendClient({
    args,
    command: 'Syncing'
  })

  // ⛔ A COPY OF ANOTHER PROJECT — before anything is sent. A plain directory copy
  // carries sync.json, so it holds the ORIGINAL's site on this backend and its push
  // would update that site (see utils/site-copies.js for why the signal is exact).
  // Refused, not warned: a warning printed while the push goes ahead is printed over
  // the damage. Runs after the client so it checks the RESOLVED origin.
  //
  // ⚠️ NOT for `-o`, which is a LOCAL EMIT and reaches no backend at all — there is no
  // site for it to update, and refusing would break an operation this command keeps
  // offline (the `!output && !dryRun` guards below are the same rule).
  //
  // `--dry-run` IS checked, and the asymmetry is the point: a dry run previews a real
  // push, so when that push would be refused, saying so is the honest preview.
  //
  // *(This spot held the backend SCOPE CHECK, `assertSiteBackendScope`, until
  // 2026-09-20 — deleted when identity became per-backend and a foreign backend's
  // uuids stopped being reachable at all.)*
  if (!output) {
    const copies = findSiteCopies(siteDir, client.origin)
    if (copies.length) {
      const said = describeSiteCopies(copies, client.origin, 'push')
      error(said.headline)
      for (const line of said.lines) note(line)
      return { exitCode: 1 }
    }
  }

  // ⛔ A GATED PUSH CLAIMS A BASE ONLY WHILE THE FILES HOLD IT (`untakenBase`) — said before
  // anything reaches the backend, the foundation's release included. A dry run previews it;
  // `-o` reaches no backend, and `--force` drops the gate. ⛔ *Until 2026-10-17 it ran after
  // the bring-along, so a refused push could release a local foundation first.*
  // ⛔ Never a file in conflict — whatever the flags (`unsettledFiles`).
  const unsettled = unsettledFiles(siteDir)
  if (unsettled) {
    error(unsettled.headline)
    for (const line of unsettled.lines) note(line)
    return { exitCode: 1 }
  }
  // ⛔ Pages mounted from a repository of their own go only as current: a pull never writes
  // into one, so the backend's gate cannot keep older ones from replacing newer
  // (`backend/mounts-before-sending.js`). `--mounts-as-is` sends them as they are.
  // ⛔ In a repository a push sends what is committed (`uncommittedContent`), whatever the
  // flags but `-o`, which sends nothing. `--commit` commits it first; a dry run says it would.
  if (!output) {
    const said = { success, info, error, note }
    const mounted = await mountsBeforeSending(siteDir, args, { verb: 'push', dryRun, say: said })
    if (mounted) return mounted
    const stop = commitBeforeSending(siteDir, args, { verb: 'push', dryRun, say: said })
    if (stop) return stop
  }
  if (!output && !force) {
    const untaken = untakenBase(siteDir, client.origin)
    if (untaken) {
      error(untaken.headline)
      for (const line of untaken.lines) note(line)
      return { exitCode: 1 }
    }
  }

  // ⚠️ Logged in to a backend where this project has no site, while it has one
  // elsewhere: following the login CREATES a second site. Say so before the owner
  // question, which otherwise arrives with no reason attached. Not for `-o` (nothing is
  // created) and not when UNIWEB_SERVER chose the backend — that is a decision.
  if (!output && !process.env.UNIWEB_SERVER) {
    const known = syncedElsewhere(siteDir, client.origin)
    if (known) {
      const [headline, ...rest] = describeSyncedElsewhere(known, client.origin, 'push')
      info(headline)
      for (const line of rest) note(line)
    }
  }

  // ⭐ THE WORKSPACE THIS PUSH WORKS IN — the one chosen with the login, unless this
  // command names another (`workspace.js`). Resolved before any lane runs: a site this
  // push creates is created in it, and a site the backend keeps elsewhere is refused.
  const ws = await resolveWorkspace({ client, args, offline: !!output || dryRun })
  if (ws.refused) {
    error('This push works in one workspace, and none is chosen.')
    note(ws.reason)
    return { exitCode: 2 }
  }

  // Bring the foundation along — BEFORE any asset upload, because an upload is
  // chargeable and a push that aborts after one has spent the user's money for
  // nothing.
  //
  // ⭐ Why push and not just publish. [Diego, 2026-08-19] — *"A published site can
  // only reference a registered foundation … In fact, not even a push can, because
  // we can't preview the site in the frontend in that case."* Push is the
  // collaboration verb: a teammate opens the site in the visual app right after,
  // and the app can only render against foundation code the backend can serve. So
  // storing an unregistered ref does not merely defer a problem to publish — it
  // hands the teammate a site that cannot render, which is where they meet it.
  //
  // `fnd.ref` is the pinned `@scope/name@version`, stamped onto the wire below.
  // That also makes push and publish agree about the document they emit; until now
  // push sent the authored string and publish sent the pinned ref, so the two saw
  // each other's pushes as changes.
  const siteYml = (() => {
    try {
      return yaml.load(readFileSync(join(siteDir, 'site.yml'), 'utf8')) || {}
    } catch {
      return {}
    }
  })()
  const say = {
    ok: success,
    info,
    warn,
    err: error,
    dim: note
  }
  // What the release may write into local code, for the push to commit with what it writes.
  const released = output || dryRun ? [] : await filesAReleaseWrites(siteDir, siteYml)
  let fnd = { ref: null }
  try {
    fnd = await bringFoundationAlong({
      client,
      siteDir,
      siteYml,
      args,
      say,
      confirm,
      commits: released,
      cliBin: process.argv[1],
      // An offline emit reports what it WOULD do and touches no network; the ref
      // still comes back (read from the foundation's package.json) so the preview
      // matches what a real push sends — EXCEPT for a foundation never yet
      // registered, which has no scope to form a ref from until the first release
      // writes one. See the dry-run branch in foundation-bring-along.js.
      dryRun: !!output || dryRun,
      verb: 'push'
    })
  } catch (err) {
    // A backend that did not answer is said as that — not as a release that failed.
    if (err instanceof BackendUnreachableError) {
      error(err.message)
      note('Nothing was released or sent. Check that the backend is running, then re-run `uniweb push`.')
      return { exitCode: 1 }
    }
    // A scope you are not a member of is said as that, with the ways on (`explainReleaseFailure`).
    error(err.notMember ? err.message : `Foundation release failed: ${err.message}`)
    for (const line of err.notMember ? err.ways : ['Nothing was sent. Settle what the release said above, then re-run `uniweb push`.']) note(line)
    return { exitCode: 1 }
  }
  if (!fnd.proceed) return { exitCode: 1 }

  // ⭐ Every site request names the workspace; a site outside it stops the push
  // (`WorkspaceMismatchError`). A site this push creates is created in it — said first.
  client.setWorkspace(ws.workspace, { source: ws.source })
  if (ws.source !== 'offline' && !readBackendState(siteDir, client.origin).site?.uuid) {
    note(`This push creates the site in ${describeWorkspace(ws.workspace)} (${SOURCE_LABEL[ws.source]}).`)
  }

  // Build BOTH directional packages (the producer side). Each carries its own
  // `index` — the per-entity source-file map for back-fill, correlated by submission
  // position. Non-local Models are fetched from the registry on demand. `priorHashes`
  // (the .uniweb push-cache) drives "send only changed" across both lanes; --all bypasses.
  // ⛔ DROP STALE REMOTE STATE FIRST — this must precede the hash read below, and it
  // did not until 2026-08-19.
  //
  // The guard itself is right and its docblock names this exact outcome: on a copy
  // whose site uuid went without the maps — which our own guidance to clear `$uuid`
  // led to, until 2026-09-21; `uniweb forget` takes both now — send-only-changed would
  // "skip every entity whose content had not changed since the OLD site's last push,
  // so the NEW site would come up missing exactly the content that did not change."
  // It was defeated twice over:
  //
  //   · it ran AFTER `readSyncCache`, so the emit still diffed against the old
  //     site's hashes even though the file on disk had just been emptied;
  //   · it sat inside `if (mediaRefs.length)`, so a site with no local images never
  //     reached it at all.
  //
  // Measured 2026-08-19 against a live uniwebd: clearing `$uuid` and pushing created
  // the new site and pulled back **0 pages, 0 sections**. Successful exit, empty site,
  // nothing to indicate it — the failure the guard was written to prevent.
  //
  // Still skipped for an offline emit: `-o` / `--dry-run` must not mutate project state.
  if (!output && !dryRun) {
    const dropped = clearRemoteSyncStateIfUnbound(siteDir, client.origin)
    if (dropped.length) {
      note(
        `Cleared stale sync state from a previous site (${dropped.join(', ')}).`
      )
    }
  }
  // Local media rides the SAME asset lane `publish` uses, before the content that names it.
  //
  // Push is the collaboration verb: a teammate opens the site in the visual app
  // right after it. Content that still points at `/images/hero.png` — bytes the
  // backend never received — shows them a broken image, which is precisely what
  // push exists to avoid. `publish` uploaded and rewrote; push dropped
  // `localAssets` on the floor.
  //
  // ⭐ A SITE'S FIRST PUSH IS THE EXCEPTION, and the reason is the same metering. Bytes need an
  // owner to be freed, and until 2026-11-09 the owner was an empty site made for them, so a
  // content push the backend refused left that site behind, empty, and this copy unable to push
  // without `--force`. Now the site is created FROM ITS CONTENT (`createSiteFromItsContent`):
  // the backend takes the content or creates nothing, the media go up once it has, and the
  // content goes again with their serve URLs, seconds later, on a site nobody has opened yet.
  // So a refused first push leaves no site and no bytes. A later push still uploads before
  // its content, and bytes it sent stay on the site's books if the content is then refused.
  //
  // The probe emit runs WITHOUT `priorHashes`, so it surfaces every local ref
  // rather than only the changed ones. That is not waste — the lane is
  // content-addressed with a `present` skip-list, so unchanged bytes are a no-op
  // PUT. It is also what makes the storage rule fall out of the mechanism instead
  // of needing a special case: a content-only push adds no new stored content, so
  // a quota has nothing to refuse. Only a push that genuinely ADDS bytes can be
  // blocked.
  //
  // Two claims live here and only ONE is a guarantee, per the backend's asset
  // accounting model:
  //   - "moves zero bytes" is the COMMON CASE, not a property. `present` is an
  //     optimization: a failed presence probe degrades to all-absent, so unchanged
  //     bytes may be re-PUT. It is never a false positive, so skipping stays safe.
  //   - "is never refused for storage" IS a property, because metering is
  //     IDEMPOTENT per (workspace, asset) and recorded at PLAN time. Presenting an
  //     asset already on this workspace's books charges nothing, so a push that
  //     changes only content meters nothing and cannot be refused.
  //
  // ⚠️ "unchanged bytes skip the transfer" is TRUE. "…and are therefore FREE" is
  // NOT — do not write it into a message, a summary, or a comment. Every upload is
  // chargeable; deduplication is the backend's storage optimization, not the user's
  // discount, so an asset another workspace already uploaded comes back
  // `present: true`, never PUTs, and is STILL charged to this one. What is free is
  // copying URLs around (duplicating a site, a snapshot, a backup).
  //
  // Consequently `needed_bytes` = "assets not yet on this workspace's books", which
  // can be NON-ZERO with zero transfers — so a push can print no `↑` line at all and
  // still be refused. A refusal message must talk about assets new to the workspace,
  // never "the files being uploaded", and must not size itself from what moved.
  //
  // Two framings were proposed and WITHDRAWN in-channel; do not reintroduce either:
  // "charged on distinct stored content", and "the quota fails open on a
  // presence-probe failure" (retired — `needed_bytes` reads the ledger, not the
  // probe, so the property no longer depends on that error path behaving).
  //
  // It also has to be this emit that carries `assetRewrite` below: the push cache
  // stores hashes of the REWRITTEN content, so the emit compared against it must
  // rewrite too, or every entity reads as changed forever.
  // ⛔ AN EMPTY RECORDS DIRECTORY REMOVES. It is the one path where an ordinary act
  // is destructive — a directory emptied by accident, or kept with only a
  // placeholder — so the count is reported and confirmed before anything is sent.
  // The format stays honest; the asking happens here.
  if (!dryRun) {
    const guard = await guardEmptyRecords({ siteDir, backend: client.origin, args, warn, note })
    if (!guard.ok) return { exitCode: 1 }
  }

  // The keys this deployment's Sections take (`deploymentFields`) — read before the media probe,
  // which says which files go up: a key sent only where it is taken can name one (`touch_icon`).
  // ⛔ Until 2026-10-28 the probe went without them, so a touch icon was sent as the site path it
  // was written as, and never uploaded.
  const fields = await deploymentFields({
    client,
    siteDir,
    offline: Boolean(output) || dryRun
  })

  let assetRewrite = null
  let assetIds = null
  const resolveModel = makeModelResolver({ client, offline: Boolean(output) || dryRun, siteDir })
  // ⭐ THE PACKAGE AS THIS PUSH SENDS IT, read from this copy's state when it is built. A site's
  // first push builds it twice, to create the site and again once the media went up, and the
  // identity, bases and hashes the first one banks are what the second one sends.
  const emitOptionsNow = async () => ({
    backend: client.origin,
    // Placement identity for the folder — see writeFolderItemUuids.
    folderItemUuids: readFolderItemUuids(siteDir, client.origin),
    // Identity for the `queries` section — see readQueryUuids. Keyed by
    // name, because a declaration has no file for a path-keyed map to hold.
    queryUuids: readQueryUuids(siteDir, client.origin),
    // The keys this deployment's Sections take — see deploymentFields.
    ...fields,
    // Identity for the records' list items — see readRecordItemUuids.
    recordItemUuids: readRecordItemUuids(siteDir, client.origin),
    ...(foundationDir ? { foundationDir } : {}),
    resolveModel,
    priorHashes: readSyncCache(siteDir, client.origin),
    sendAll,
    // Per-item identity, without which the backend reads every record as new and recreates
    // every page and section row. An offline preview (`-o` / `--dry-run`) still stamps from the
    // CACHE, a local read, so the emitted `.uwx` is faithful to what a push would send; only the
    // network RECOVERY is skipped. `ensureItemUuids` mints nothing: on a first push, with no site
    // uuid for this backend, it returns at once.
    itemUuids: output || dryRun ? readItemUuids(siteDir, client.origin) : await ensureItemUuids({ client, siteDir, note }),
    // The PINNED foundation ref from the bring-along above, stamped over the
    // authored `site.yml` string. Delivery is version-pinned end to end, so an
    // unpinned local name on the wire names code no host can serve. Absent when
    // the site already references a registry ref or URL — then site.yml's own
    // value rides verbatim. The create of a site carries it too, since it is this emit.
    ...(fnd.ref ? { injectInfo: { foundation: fnd.ref } } : {}),
    // Both grains are dropped together by --force: one flag, one meaning,
    // no partial-force mode.
    ...(force
      ? {}
      : {
          baseVersions: readBaseVersions(siteDir, client.origin),
          itemBaseVersions: readItemBaseVersions(siteDir, client.origin),
          // Where this copy's files had each page and section at its last sync, so the backend moves only
          // what they moved since (`readUnitBases`).
          baseArrangement: readUnitBases(siteDir, client.origin).arrangement,
          // ⭐ What a pull held is left out while its files still say what they said, so the backend
          // keeps the app's version (`readHeldUnits`). `--force` sends it with everything else.
          heldUnits: readHeldUnits(siteDir, client.origin),
          // ⭐ Which entity the site's folder is, so its version goes too, and the places the app gives a
          // record that the files cannot say (`readFolderTaken`).
          ...readFolderTaken(siteDir, client.origin)
        }),
    ...(assetRewrite ? { assetRewrite } : {}),
    ...(assetIds ? { assetIds } : {})
  })
  const report = {
    info,
    note,
    error,
    dim: (s) => `${colors.dim}${s}${colors.reset}`
  }
  // What creating the site sent, when this push created it (`createSiteFromItsContent`).
  let created = null
  if (!output && !dryRun) {
    let mediaRefs = []
    // The pictures other software fetches (favicon, touch icon, card, social images): uploaded as they are.
    let outsideRefs = new Set()
    let refusals = []
    let held = null
    try {
      const probe = await emitSyncPackages(siteDir, {
        backend: client.origin,
        ...fields,
        // Placement identity for the folder — see writeFolderItemUuids.
        folderItemUuids: readFolderItemUuids(siteDir, client.origin),
        ...(foundationDir ? { foundationDir } : {}),
        resolveModel,
        // What a pull held, for a page that changed since to stop the push before anything goes up.
        ...(force ? {} : { heldUnits: readHeldUnits(siteDir, client.origin) })
      })
      // Site-root media, and each file record's file (`@uniweb/file` — `{ ref, path, contentType }`).
      mediaRefs = [...(probe.localAssets || []), ...(probe.localFiles || [])]
      outsideRefs = new Set(probe.outsideAssets || [])
      refusals = probe.refusals || []
      held = probe
    } catch (err) {
      error(`Could not scan the site for local media: ${err.message}`)
      return { exitCode: 2 }
    }
    // A record the backend would refuse stops the push HERE — before the site is
    // created or a byte uploaded, not merely before the send (`refuseUnsendableRecords`).
    if (refuseUnsendableRecords(refusals, { error, note })) return { exitCode: 1 }
    // …and so does a page a pull held whose files changed since (`refuseChangedHeld`).
    if (refuseChangedHeld(held, { error, note })) return { exitCode: 1 }
    if (mediaRefs.length) {
      // The site has to exist before its bytes do — an upload with no owning entity is
      // charged and cannot be freed, because freeing means deleting the owner. A site's
      // first push creates it from its content, so a push the backend refuses leaves no site
      // and no bytes (`createSiteFromItsContent`); a no-op once `sync.json` holds this
      // backend's site uuid.
      const site = await createSiteFromItsContent({
        client,
        siteDir,
        emit: async () => emitSyncPackages(siteDir, await emitOptionsNow()),
        report
      })
      if (!site.uuid) {
        note('No media was uploaded.')
        reportWriteBacks(commitWriteBacks(siteDir, client.origin, { complete: false, released }), { note })
        return { exitCode: 1 }
      }
      if (site.created) created = site
      // What a first push has sent by now, when the media then fail: said, since it is not nothing.
      const sentSoFar = () =>
        site.created &&
        note('The site was created with its content, which names its media by their local paths until a push uploads them.')
      info('Uploading media…')
      try {
        const { map, ids, served, failed } = await uploadSiteMedia(
          client,
          siteDir,
          mediaRefs,
          {
            siteUuid: site.uuid,
            onProgress: (m) => note(`  ${m}`),
            warn: (m) => note(`! ${m}`),
            // What each picture was stored as, so an unchanged one is not prepared again.
            recorded: readBackendState(siteDir, client.origin).assets || {},
            keepFormat: outsideRefs
          }
        )
        // Bytes that did not land must not be pushed around: the content would go
        // up still naming the local path, so the teammate sees the broken image
        // this whole change exists to prevent, and the only trace is a warning. A
        // missing FILE is a different thing — already broken before us, warned by
        // the uploader, and not worth blocking a push over.
        if (failed.length) {
          error(
            `${failed.length} asset(s) failed to upload — ${site.created ? 'nothing else was pushed.' : 'nothing was pushed.'}`
          )
          for (const f of failed) note(`  ${f.path} (HTTP ${f.status})`)
          sentSoFar()
          reportWriteBacks(commitWriteBacks(siteDir, client.origin, { complete: false, released }), { note })
          return { exitCode: 1 }
        }
        if (Object.keys(map).length) assetRewrite = map
        if (Object.keys(ids).length) assetIds = ids
        note(
          `${Object.keys(map).length}/${mediaRefs.length - served.length} media ref(s) → serve URL`
        )
        // Record identity in the COMMITTED map. Merge, never replace: this push
        // carries only the refs its content touched.
        const rec = updateBackendMap(siteDir, client.origin, 'assets', ids, carryServed)
        if (rec.written) {
          // In a repository the push commits it (`commitWriteBacks`).
          note(
            `${SYNC_STORE_FILE}: ${rec.added.length} asset(s) added, ${rec.changed.length} changed` +
              (repoOf(siteDir) ? '' : ' — commit it')
          )
        }
      } catch (err) {
        // Typed plan refusals get their own account. Note the storage one must not
        // be phrased from what moved — see describeAssetRefusal's rule 1; a push can
        // print no `↑` line at all and still be refused.
        const refusal = describeAssetRefusal(err)
        if (refusal) {
          error(refusal.headline)
          for (const line of refusal.notes) note(line)
        } else {
          error(`Media upload failed: ${err.message}`)
        }
        sentSoFar()
        reportWriteBacks(commitWriteBacks(siteDir, client.origin, { complete: false, released }), { note })
        return { exitCode: 1 }
      }
    }
  }

  // A foundation named by catalog ref — a clone's: its kept registered version types a query named
  // for a data key (`ensureRegisteredFoundation`). Offline, only what is already kept.
  if (!output && !dryRun) {
    await ensureRegisteredFoundation({
      client,
      siteDir,
      siteUuid: readBackendState(siteDir, client.origin).site?.uuid,
      ref: siteYml?.foundation
    })
  }
  // ⭐ THE SERVICES `site.yml` ASKS FOR are stated by the emit — the file's, and off for
  // each held one it no longer lists (`statedServices`) — and the backend decides per
  // service. Said here: what the file asks that will not be sent as written.
  announceServices({ siteYml, say: { warn }, supports: await foundationSupports(siteDir, siteYml) })
  const emitOptions = await emitOptionsNow()
  let pkg
  let base = {}
  try {
    pkg = await emitSyncPackages(siteDir, emitOptions)
    // A page, section or record list item the backend holds and this copy has no identity
    // for — a map left partial, or a record pushed before its items were banked — is refused
    // if sent without it. Recover it from the backend, and build the package again with it.
    const again =
      output || dryRun ? null : await recoverUnbankedIdentity({ client, siteDir, pkg, note })
    if (again) pkg = await emitSyncPackages(siteDir, { ...emitOptions, ...again })
    if (!output && !dryRun && (await keepTranslationsOfEdits({ client, siteDir, pkg, note }))) {
      pkg = await emitSyncPackages(siteDir, { ...emitOptions, ...again })
    }
    // ⭐ The folder of records goes with the version this copy last took of it (`folderBase`).
    if (!output && !dryRun && !force) base = await folderBase({ client, siteDir, pkg })
    if (base.again) pkg = await emitSyncPackages(siteDir, { ...emitOptions, ...again, ...base.again })
  } catch (err) {
    error(`Could not build the sync package: ${err.message}`)
    return { exitCode: 2 }
  }
  const { siteContent, records, siteContentUuid, warnings, skipped } = pkg
  log('')
  for (const w of warnings) note(`! ${w}`)
  // A folder this push leaves alone while the backend's still holds records — said, since an author
  // who took the records out expects them gone (`noteFolderLeftAlone`).
  await noteFolderLeftAlone({ pkg, siteDir, backend: client.origin, note })
  // Records whose files moved to another data schema go up as new records in the entries they had.
  noteMovedRecords({ pkg, siteDir, note })
  // The same stop for the paths the probe above does not run on — `-o` and
  // `--dry-run` say what a push would do, and a push would stop here.
  if (refuseUnsendableRecords(pkg.refusals, { error, note })) return { exitCode: 1 }
  if (refuseChangedHeld(pkg, { error, note })) return { exitCode: 1 }
  if (base.refusal) {
    error(base.refusal.headline)
    for (const line of base.refusal.lines) note(line)
    return { exitCode: 1 }
  }
  noteHeldLeftOut(pkg, { note })

  const totalEntities =
    (siteContent?.entityCount || 0) + (records?.entityCount || 0)

  // Nothing changed since the last push — the backend is already up to date.
  if (totalEntities === 0) {
    success(
      `Nothing to push — ${skipped} entit${skipped === 1 ? 'y' : 'ies'} unchanged since the last push.`
    )
    // ⭐ And so the backend holds what this commit sends: it is where the next pull merges
    // from (`holdUnchangedPush`). Not for a preview, which keeps nothing.
    if (!output && !dryRun) {
      holdUnchangedPush(siteDir, client.origin)
      // What it recorded on the way — a media map, an identity recovered — is committed too.
      reportWriteBacks(commitWriteBacks(siteDir, client.origin, { released }), { note })
      // ⭐ An earlier push's retired records too, which is what "push again with --yes" is for
      // (`settleRetiredRecords`). ⛔ Until 2026-11-10 this returned first, and that line did nothing.
      await settleRetiredRecords({ client, siteDir, args, say: { ok: success, dim: note, warn: note } })
    }
    return { exitCode: 0 }
  }
  if (siteContent)
    info(
      `${colors.bright}site-content${colors.reset} → ${siteContent.models.join(', ')}`
    )
  if (records) {
    const n = records.entityCount
    info(
      `${colors.bright}records${colors.reset} (${n} entit${n === 1 ? 'y' : 'ies'}) → ${records.models.join(', ')}`
    )
  }
  if (skipped) note(`${skipped} unchanged, skipped`)

  // Preview paths — no submit, no auth. Two lanes → up to two files / two routes.
  if (output) {
    const base = output.replace(/\.uwx$/, '')
    if (siteContent)
      writeFileSync(resolve(`${base}.site-content.uwx`), siteContent.buffer)
    if (records)
      writeFileSync(resolve(`${base}.records.uwx`), records.buffer)
    const lanes = [
      siteContent && 'site-content',
      records && 'records'
    ].filter(Boolean)
    success(`Wrote ${lanes.join(' + ')} .uwx — not submitted`)
    return { exitCode: 0 }
  }
  if (dryRun) {
    if (siteContent) {
      const verb = siteContentUuid ? 'update' : 'create'
      info(
        `Dry run — would ${verb} content at ${colors.dim}${client.origin}${colors.reset}`
      )
    }
    if (records) {
      info(
        `Dry run — would push the folder at ${colors.dim}${client.origin}${colors.reset}`
      )
    }
    const siteUuid = readBackendState(siteDir, client.origin).site?.uuid
    const preview = previewWorkspace(ws, siteUuid ? readSiteWorkspace(siteDir, client.origin) : null, 'push')
    note(`Workspace: ${preview.workspace}`)
    if (preview.warning) warn(preview.warning)
    return { exitCode: 0 }
  }

  // ⭐ A CHANGED BLUEPRINT REACHES NO BACKEND ALREADY STARTED FROM THE SITE: said once the push lands,
  // judged by the site's status before anything is sent (`backend/blueprint-reach.js`). Asked only
  // when the push sends a blueprint, to a site the backend holds.
  const sent = sentSiteDocument(pkg)?.services ?? null
  const boundUuid = readBackendState(siteDir, client.origin).site?.uuid
  const blueprintNote =
    boundUuid && sendsBlueprint(sent)
      ? sentBlueprintNote({ status: await client.siteStatus(boundUuid).catch(() => null), sent })
      : null

  // Submit both lanes, back-fill the minted uuids, and persist the send-only-changed
  // cache. Shared with `uniweb publish` via ../backend/site-sync.js.
  const result = await pushSyncPackages({ client, siteDir, pkg, report })
  // What the push wrote into the files is committed, whatever became of the lanes.
  const written = commitWriteBacks(siteDir, client.origin, { complete: result.complete, released })
  if (result.exitCode !== 0) {
    reportWriteBacks(written, { note })
    return { exitCode: result.exitCode }
  }
  // A first push created the site before this, so what that sent counts too.
  const total = (created?.finalizedTotal || 0) + result.finalizedTotal
  const wrote = [...(created?.wrote || []), ...result.wrote]
  success(`Pushed ${total} entit${total === 1 ? 'y' : 'ies'}` + (wrote.length ? ` — ${wrote.join(', ')}` : ''))
  if (blueprintNote) {
    warn(blueprintNote[0])
    for (const line of blueprintNote.slice(1)) note(line)
  }
  reportWriteBacks(written, { note })
  // ⭐ The records this push took out of the site's folder are off the live site already (it reads
  // its folder as it stands): offer to delete them from the backend (ruled 2026-11-04).
  await settleRetiredRecords({ client, siteDir, args, say: { ok: success, dim: note, warn: note } })
  return { exitCode: 0 }
}

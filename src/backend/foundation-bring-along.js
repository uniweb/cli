/**
 * Bring-the-foundation-along — the freshness loop `uniweb publish` AND `uniweb
 * push` run before handing a site to a backend (shipping-model.md §4).
 *
 * A publish must never ship a site pointing at stale or missing foundation code
 * (the footgun: a site goes live referencing a version the catalog doesn't
 * have). So when the site references a LOCAL foundation, the verb fingerprints it
 * and reconciles with the catalog (§4):
 *
 *   | version not yet registered      | release it                            |
 *   | registered, code unchanged      | skip the release (digest match)       |
 *   | registered, code CHANGED        | release it under the next version     |
 *   | a NEWER one of its major exists | stop — `--bump` releases above it     |
 *
 * ⭐ **Changed code is released by default** *[Diego, 2026-09-24]*. A site whose project
 * holds its own foundation is a content+code bundle — *"a developer is used to code
 * going with the site, so they don't think of bumping the code of a site"* — and the
 * version there decides nothing: the only site reading it is the one being pushed.
 * Since a registered version is immutable, the change goes under the next version
 * above the registered one, written into the package's `package.json` first. ⛔ This
 * reverses the version-bump release gate of 2026-06-23, whose reasoning — a deliberate,
 * npm-style release — fits a foundation other sites use as a product; those sites pin
 * a catalog ref and never reach this code. Its author's demo site, which names it by
 * path, does — and gets the same default, by ruling [Diego, 2026-09-24]. The release is
 * always the next patch, and every release of a major reaches every site on it at the
 * site's next publish, so a change a site's owner should agree to, a redesign or a
 * removal, needs the next major set in `package.json` by hand.
 *
 * ⛔ **A NEWER registered version of its major still stops it.** It was released from
 * another copy of the project, whose code this one may not have, and releasing above it
 * would make the older code the newest — the code twin of push's content staleness gate.
 * `--bump` releases above it anyway; `--no-release` ships the content bound to it. A newer
 * MAJOR stops nothing: old majors stay open, so a copy on `1.x` releases `1.x` versions
 * while `2.x` moves on (`registeredFor`).
 *
 * The freshness signal is the backend-stored, framework-computed digest (§4.1):
 * no local state, multi-machine-safe. When the site references a published
 * registry ref or a URL there's nothing to bring along. When the backend
 * doesn't expose the stored digest yet, the compare DEGRADES to "ask" (same
 * posture as `uniweb status` on a 404).
 *
 * "Release" here is literally `uniweb register` run in the foundation directory
 * — same build-if-stale → the types its libraries define → schema submit → code
 * upload → digest the standalone verb does, so there is exactly one
 * foundation-release path. A library's types reach the registry this way: a change
 * to one changes the foundation's built schema, which the digest folds in, so the
 * foundation is released, and its register sends them first.
 *
 * ⭐ **`push` runs it too, and for a reason publish's framing does not cover.**
 * [Diego, 2026-08-19] — *"A published site can only reference a registered
 * foundation … In fact, not even a push can, because we can't preview the site in
 * the frontend in that case."* A push is the collaboration verb: a teammate opens
 * the site in the visual app straight after, and the app can only render it against
 * foundation code the backend can serve. So an unregistered ref is not merely a
 * publish-time problem — it is a broken preview, which is where a teammate actually
 * meets it. `verb` names the caller in the messages so the fix the user is told to
 * run is the command they ran.
 */

import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'

import {
  detectFoundationType,
  isExtensionUrl,
  readFoundationName,
  checkFoundationName,
  findSiteExtension
} from '@uniweb/build'
import { computeFoundationDigest } from '../utils/code-upload.js'
import { isNonInteractive } from '../utils/interactive.js'
import { readOrgFlag } from '../utils/args.js'
import { repoOf, uncommittedPaths } from '../utils/sync-point.js'
import { belongsToScope } from '../utils/registry-orgs.js'
import { writeJsonPreservingStyle } from '../utils/json-file.js'
import {
  compareSemverPrecedence,
  nextVersionAbove,
  parseSemver
} from '../utils/semver-precedence.js'
import { versionToPass } from '../utils/major-line.js'

/**
 * Resolve the site's LOCAL foundation — the one publish should bring along — or
 * null when the site references a published registry ref / URL (the catalog
 * already has it; nothing to do). Uses the SAME resolver the build uses
 * (`detectFoundationType`), so "which foundation" never drifts between them.
 *
 * Its catalog name is `foundationScopedName(dir)` — a separate, async read, because
 * the name lives in `main.js`, which is loaded rather than parsed.
 *
 * @param {string} siteDir
 * @param {object} siteYml - parsed site.yml
 * @returns {{ dir: string, version: string|null }|null}
 */
export function resolveLocalFoundation(siteDir, siteYml) {
  const decl = siteYml?.foundation
  if (!decl) return null
  let info
  try {
    info = detectFoundationType(decl, siteDir)
  } catch {
    // Unresolved declaration — the site build will surface the canonical
    // error; bring-along simply has nothing local to act on.
    return null
  }
  if (!info || info.type !== 'local' || !info.path) return null
  return { dir: info.path, version: readPkgField(info.path, 'version') }
}

/**
 * The site's LOCAL extensions — the ones publish must bring along. An extension IS
 * a foundation (same build, same output), so it is declared and resolved the same
 * way and goes through the SAME resolver, for the same reason `resolveLocalFoundation`
 * does: "which code" must never drift between the build and the publish.
 *
 * A declaration that resolves to a URL or a catalog ref yields nothing local — the
 * host already serves that code. Only workspace-local extensions need releasing.
 *
 * @param {string} siteDir
 * @param {object} siteYml - parsed site.yml
 * @returns {Array<{ decl: string, dir: string, version: string|null }>}
 *   `decl` is the authored declaration, which is the wire entry's `$id` — the key
 *   publish stamps the pinned ref back onto.
 */
export function resolveLocalExtensions(siteDir, siteYml) {
  const list = siteYml?.extensions
  if (!Array.isArray(list)) return []
  const out = []
  for (const entry of list) {
    // Only the name/ref form can be local; an explicit `url` never is.
    const decl =
      entry && typeof entry === 'object'
        ? entry.ref || entry.name || null
        : typeof entry === 'string'
          ? entry
          : null
    if (!decl || isExtensionUrl(decl)) continue
    // Resolved as the primary foundation is — and, where that finds nothing, where
    // extensions live: the rule the build follows for a site-relative extension
    // (`findSiteExtension`), which looks in `extensions/<name>/` and in the folders
    // above the site. It takes a plain name only, so a catalog ref stays not local.
    // ⛔ Until 2026-10-13 only the first: a site naming the `extensions` template's
    // own `extensions/effects` — as publish's refusal of `/effects/entry.js`
    // advises — released nothing and sent an unpinned ref the host cannot serve.
    let dir = null
    try {
      const info = detectFoundationType(decl, siteDir)
      if (info?.type === 'local' && info.path) dir = info.path
    } catch {
      // Not a foundation's shape — tried as an extension below.
    }
    dir ??= findSiteExtension(decl, siteDir)
    // Still nothing: the site build surfaces the canonical error; nothing local.
    if (!dir) continue
    out.push({ decl, dir, version: readPkgField(dir, 'version') })
  }
  return out
}


/**
 * ⭐ WHAT A RELEASE WRITES, A PUSH COMMITS (`commitWriteBacks`). Bringing local code along writes
 * into it: the scope it registered under into its name (`main.js`), the next version into its
 * `package.json`. These are those files, relative to the site, where git holds them as they
 * stand. Asked before the release, so a file holding the person's own edits stays theirs to commit.
 *
 * ⛔ Until 2026-10-30 they were left out, so a first push, even with `--commit`, left the project
 * with `main.js` changed. Measured from a fresh scaffold, on every template tried.
 *
 * @param {string} siteDir
 * @param {object} siteYml - parsed site.yml
 * @returns {Promise<string[]>}
 */
export async function filesAReleaseWrites(siteDir, siteYml) {
  const repo = repoOf(siteDir)
  if (!repo?.head) return []
  const local = [resolveLocalFoundation(siteDir, siteYml), ...resolveLocalExtensions(siteDir, siteYml)].filter(Boolean)
  const files = []
  for (const { dir } of local) {
    const main = await readFoundationName(dir).then((r) => r.mainFile, () => null)
    if (main) files.push(main)
    files.push(join(dir, 'package.json'))
  }
  return files.map((file) => relative(siteDir, file)).filter((file) => uncommittedPaths(repo, [file])?.length === 0)
}

/**
 * The foundation's scoped catalog name (`@org/name`): its name — `main.js`'s
 * `name`, else package.json's, the one rule the build reads for the schema
 * `register` submits (`readFoundationName`). ⭐ The scope is part of that name
 * (2026-09-22), so a scoped name IS the catalog name. Null otherwise; the caller
 * then treats the foundation as unreleased, and `register` — which it runs to
 * release — is where a missing scope is chosen and written into the name, and a
 * missing name is asked for.
 *
 * ⛔ A NAME THAT CANNOT REGISTER IS NULL, not looked up. `src` and `foundation`
 * name a folder (`checkFoundationName`); looking one up would find some other
 * project's `@org/src` — the very collision refusing them prevents.
 *
 * ⛔ A BARE NAME IS NULL too: it has not registered, since `register` writes the scope
 * it registers under into the name. Until 2026-09-22 this joined a bare name with
 * `package.json::uniweb.scope`; that key is refused now (`readFoundationName` throws,
 * so a leftover reads as unreleased here and `register` says what to write instead).
 * *(This read package.json alone until 2026-09-21 — `uniweb.id`, else `name` — and
 * so named a foundation differently from the build whenever `main.js` named it.)*
 *
 * @param {string} dir - the foundation package
 * @returns {Promise<string|null>}
 */
export async function foundationScopedName(dir) {
  let name
  try {
    ;({ name } = await readFoundationName(dir))
  } catch {
    return null
  }
  if (checkFoundationName(name)) return null
  return name.startsWith('@') ? name : null
}

function readPkgField(dir, field) {
  try {
    return (
      JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))?.[field] ||
      null
    )
  } catch {
    return null
  }
}

// Set the package's version, changing nothing else in the file — its key order,
// indentation and trailing newline stay as they were, so the diff is one line.
function writePkgVersion(dir, version) {
  const path = join(dir, 'package.json')
  const src = readFileSync(path, 'utf8')
  writeJsonPreservingStyle(path, { ...JSON.parse(src), version }, src)
}

// What travels to the spawned `uniweb register` on the command line: --non-interactive,
// and the WORKSPACE this command names (`--org` / `--personal`). The BACKEND travels in
// the child's environment (releaseFoundation), and the SESSION is the shared session
// file — or UNIWEB_TOKEN, which the child inherits. The backend commands take no
// backend flag (`--server` is the login's) and no `--token`.
//
// ⭐ The workspace travels because a bare name registers under the workspace the command
// works in *[Diego, 2026-10-06]*, and a workspace named on this command is this command's
// alone: the child cannot read it from the session. One chosen at the login, or in
// UNIWEB_WORKSPACE, reaches the child on its own.
export function forwardedFlags(args) {
  const out = []
  if (isNonInteractive(args)) out.push('--non-interactive')
  const org = readOrgFlag(args)
  if (org) out.push('--org', org)
  else if (args.includes('--personal')) out.push('--personal')
  return out
}

/**
 * Decide + (maybe) act on the site's local foundation before go-live.
 *
 * @param {object} o
 * @param {import('./client.js').BackendClient} o.client
 * @param {string} o.siteDir
 * @param {object} o.siteYml
 * @param {string[]} o.args
 * @param {object} o.say - { ok, info, warn, err, dim } reporters
 * @param {(q: string, def?: boolean) => Promise<boolean>} o.confirm
 * @param {string} o.cliBin - the CLI entry (process.argv[1]) to re-spawn
 * @param {boolean} [o.dryRun]
 * @returns {Promise<{ released: boolean, proceed: boolean, ref: string|null }>}
 *   proceed:false → the caller should abort the publish (user declined). `ref`
 *   is the pinned `@scope/name@version` to stamp on the pushed site — read AFTER
 *   any release, so it reflects the released version + the scope register
 *   derived. Delivery is version-pinned end-to-end (the gateway serves a
 *   foundation only by a concrete version, no latest-resolution at serve time —
 *   collab framework↔backend), so an unversioned local ref MUST be pinned
 *   on the wire or the live site points at code the gateway can't serve. null
 *   when the site already references a registry ref / URL (no override needed)
 *   or no scoped ref can be formed.
 */
/**
 * What the registry holds that a local version is weighed against, or null when the name is
 * not registered (or the backend could not say). A push, a publish and `uniweb status` read
 * it the same way.
 *
 * ⭐ WEIGHED AGAINST ITS OWN MAJOR. The registry orders versions within their major and leaves
 * old majors open (backend, 2026-12-06), so `toPass` is the registered version the local one
 * must pass to be new (`utils/major-line.js`): the newest of its major, else the newest
 * registered, for a version that opens a major (`opens`) or when the backend cannot say what a
 * major holds. It is also the version a run that releases nothing binds the site to.
 *
 * @param {{ readFoundationLatest: Function, readFoundationMajor: Function }} client
 * @param {string} scopedName
 * @param {string|null} version - the local version
 * @returns {Promise<{ toPass: object, opens: boolean }|null>}
 */
export async function registeredFor(client, scopedName, version) {
  const reg = await client.readFoundationLatest(scopedName)
  if (!reg?.latest_version) return null
  const major = parseSemver(version)?.major
  const line = major === undefined ? null : await client.readFoundationMajor(scopedName, major)
  const toPass = versionToPass(version, line, { version: reg.latest_version, digest: reg.digest })
  return { toPass, opens: Boolean(line) && !line.newest_release }
}

/** How a message names the version to pass: the newest of the local version's major, or the newest registered. */
function passPhrase(toPass) {
  return toPass.major === null
    ? `registered latest is ${toPass.version}`
    : `the newest ${toPass.major}.x version registered is ${toPass.version}`
}

export async function bringFoundationAlong({
  client,
  siteDir,
  siteYml,
  args,
  say,
  confirm,
  cliBin,
  dryRun = false,
  verb = 'publish',
  commits = [],
  scopeForBareName
}) {
  const local = resolveLocalFoundation(siteDir, siteYml)
  if (!local) {
    // Published registry ref / URL — the catalog (or the URL host) already
    // serves the code, and site.yml already pins the version. Nothing to bring
    // along, and no ref override (forward the site.yml ref verbatim).
    return { released: false, proceed: true, ref: null }
  }
  return bringLocalCodeAlong({
    client,
    local,
    kind: 'foundation',
    args,
    say,
    confirm,
    cliBin,
    dryRun,
    verb,
    committed: commits.includes(relative(siteDir, join(local.dir, 'package.json'))),
    scopeForBareName
  })
}

/**
 * Bring ONE piece of local code along — the primary foundation or one extension.
 * Identical logic for both because an extension is a foundation; `kind` only names
 * it in the messages.
 *
 * @param {object} o
 * @param {{dir: string, version: string|null}} o.local
 * @param {'foundation'|'extension'} o.kind
 * @param {boolean} [o.committed] - the push commits this package's package.json (`filesAReleaseWrites`)
 * @returns {Promise<{ released: boolean, proceed: boolean, ref: string|null, bumped?: string }>}
 *   `bumped` is the version written into package.json when changed code was released
 *   under the next version.
 */
async function bringLocalCodeAlong({
  client,
  local,
  kind,
  args,
  say,
  confirm,
  cliBin,
  dryRun = false,
  verb = 'publish',
  committed = false,
  // The scope a bare name registers under; tests hand one in (`register.js::deriveScopeFromLogin`).
  scopeForBareName = async (client, args) =>
    (await import('../commands/register.js')).deriveScopeFromLogin(client, args, { quiet: true })
}) {
  const Kind = kind === 'extension' ? 'Extension ' : 'Foundation'
  let scopedName = await foundationScopedName(local.dir)
  // A name with no scope yet (it has never registered) is still a name: say it. ⛔ Until
  // 2026-10-06 the label fell back to the KIND, and the line read "Releasing the foundation
  // foundation@0.1.0".
  const bareName = scopedName
    ? null
    : await readFoundationName(local.dir).then((r) => (r?.name && !checkFoundationName(r.name) ? r.name : null), () => null)
  const shown = scopedName || bareName
  const label =
    shown || local.version
      ? `${shown || kind}${local.version ? `@${local.version}` : ''}`
      : `the local ${kind}`
  const skipPrompts =
    args.includes('--yes') ||
    args.includes('--force') ||
    args.includes('--no-verify')

  // `--no-release`: ship the site against the code that is ALREADY released, and do
  // not release the local changes.
  //
  // The intent is ordinary and had no name until 2026-08-19 — a developer edits
  // content and a component in one sitting, and wants the copy fix live without
  // shipping a half-finished component. Until now the way to get it was `--yes`,
  // which means "do not ask me": the behaviour was reachable only as a side effect of
  // a confirmation-skipper, which is discovery by accident.
  //
  // ⛔ It skips the RELEASE, never the REGISTRATION REQUIREMENT. A site referencing a
  // foundation no deployment can resolve cannot be opened in the app at all, so where
  // this flag cannot be honoured it REFUSES rather than doing the opposite of what it
  // says (see the `!reg` branch).
  const noRelease = args.includes('--no-release')

  // `--bump`: when the registry holds a version NEWER than the local one, release the
  // local code above it instead of stopping. That is all it does — changed code under
  // the registered version is released without it, and unchanged code never is — so a
  // script can pass it on every run.
  const bump = args.includes('--bump')

  if (bump && noRelease) {
    say.err(
      '`--bump` releases your local changes and `--no-release` ships without them — pass one of the two.'
    )
    return { released: false, proceed: false, refused: true, ref: null }
  }

  // The pinned ref to stamp on the pushed site — read at RETURN time (after any
  // release), so it reflects the released version, the scope register derived and
  // the name it asked for. null when no scoped ref can be formed (then the site.yml
  // ref is forwarded).
  const pinnedRef = async () => {
    const s = (await foundationScopedName(local.dir)) || scopedName
    const v = readPkgField(local.dir, 'version')
    return s && v ? `${s}@${v}` : null
  }

  // Dry-run reports the intent WITHOUT touching the network — it must not force
  // a login (the digest read is auth-gated). The real run does the compare.
  if (dryRun) {
    // ⛔ Until 2026-12-07 a preview with `--no-release` also said it would release, which the real
    // run never does with it: it keeps a registered version, or refuses where there is none.
    say.dim(
      noRelease
        ? `${Kind}  : ${label} — local; nothing released (\`--no-release\`): the site binds to a version already registered`
        : `${Kind}  : ${label} — local; would release if changed or not yet registered`
    )
    // The ref still comes back where one can be formed: it is read from the
    // foundation's own files, so it costs no network, and an offline preview that
    // omitted it would emit a document the real run would not — the one thing `-o`
    // exists to avoid.
    //
    // ⚠️ It is null for a foundation that has NEVER been registered and carries no
    // scope (a fresh scaffold), because the scope is what `register` writes into its
    // name (`settleFoundationScope`) — and for one with no name of its own (`src`),
    // which `register` asks for. So the preview shows the authored value there, and the
    // first real push — which releases, and so acquires both — sends the pinned ref
    // instead. That gap is unavoidable offline: before the first release there is
    // no registered name to name.
    return { released: false, proceed: true, ref: await pinnedRef() }
  }

  // ⭐ A name with no scope yet registers under the scope the release derives from the login
  // (`register`, `settleFoundationScope`), so the catalog is asked under that same name. ⛔ Until
  // 2026-11-24 a bare name was never looked up: a foundation registered from a copy whose name lost
  // its scope (or never kept it) read as "never released", `--no-release` refused, and a release of
  // changed code went out under the registered version and was refused (`version_content_changed`)
  // instead of under the next one (a kit trial, measured by its agent).
  if (!scopedName && bareName && client) {
    const scope = await scopeForBareName(client, args).catch(() => null)
    if (scope) scopedName = `${scope}/${bareName}`
  }

  // Ask the catalog what it has. Null → not registered (or the backend can't
  // answer / no scoped name to look up) → release.
  const registered = scopedName ? await registeredFor(client, scopedName, local.version) : null

  // Every release below goes through here, so a refusal for a scope you are not a member
  // of is said as that, with the ways on (`explainReleaseFailure`).
  const release = async () => {
    try {
      return releaseFoundation(local, args, cliBin, say, client?.origin)
    } catch (err) {
      const reg = registered ? { latest_version: registered.toPass.version } : null
      throw await explainReleaseFailure(err, { client, local, reg, verb })
    }
  }

  if (!registered) {
    // ⛔ Nothing to bind to. Releasing anyway would be the opposite of what was asked,
    // and shipping anyway would leave a site the app cannot open — so stop and say so.
    if (noRelease) {
      say.err(
        `--no-release, but ${label} has never been released — there is no registered version to bind to.`
      )
      say.dim(
        `A site referencing an unreleased ${kind} cannot be opened in the app, so this cannot be skipped.`
      )
      say.dim(`Drop \`--no-release\` to release it now.`)
      return { released: false, proceed: false, refused: true, ref: null }
    }
    say.info(`Releasing the ${kind} ${label} (not yet registered)…`)
    return {
      released: await release(),
      proceed: true,
      ref: await pinnedRef()
    }
  }

  // ⭐ WEIGHED AGAINST ITS OWN MAJOR (`registeredFor`): `toPass` is the registered version
  // this copy's must pass to be new, and the one a run that releases nothing binds the site
  // to. ⛔ Until 2026-12-06 both were the newest version of any major: a fix to
  // `1.x` after `2.0.0` stopped as "a release this copy does not have", `--bump` released
  // the `1.x` code as `2.0.1`, and `--no-release` bound the site to `2.0.0`.
  const { toPass, opens } = registered
  // The ref for a run that releases NOTHING — the version the catalog actually holds,
  // which is not always the local one. ⚠️ `pinnedRef()` reads the LOCAL package.json,
  // so on a bumped-but-unreleased foundation it names a version nobody can serve. Any
  // branch that skips a release must bind to this instead.
  const heldRef = scopedName ? `${scopedName}@${toPass.version}` : null

  // The next version above the registered one, three numbers — what changed code is
  // released under when the local version is taken. Null only when the registry answers
  // with something that is not a version, and then there is nothing to count up from.
  const bumpTo = nextVersionAbove(toPass.version)

  // Write it into package.json, then release. `register` rebuilds on its own when the
  // built schema's version no longer matches package.json, so the release carries it.
  // `optOut` names `--no-release` for a release nobody asked for by flag.
  //
  // ⚖️ A failed release leaves the new version in the file, and that is the useful
  // state: the next run finds a local version above the registered one and releases
  // it, with nothing to redo.
  const releaseAsNext = async (why, { optOut = false } = {}) => {
    if (!bumpTo) {
      say.err(
        `Cannot release ${label} under a new version: the registered ${toPass.version} is not a version to count up from.`
      )
      say.dim(
        `Nothing was sent. Set a version above it in the ${kind}'s package.json, then re-run \`uniweb ${verb}\`; or \`uniweb ${verb} --no-release\` sends content bound to the released ${toPass.version}.`
      )
      return { released: false, proceed: false, refused: true, ref: null }
    }
    writePkgVersion(local.dir, bumpTo)
    say.info(`Releasing the ${kind} ${scopedName || kind} as ${bumpTo} — ${why}…`)
    const released = await release()
    say.dim(`The ${kind}'s package.json now says ${bumpTo}${committed ? '' : ' — commit it'}.`)
    if (optOut) say.dim('To send content without releasing code, pass `--no-release`.')
    return { released, proceed: true, bumped: bumpTo, ref: await pinnedRef() }
  }

  // Registered — fingerprint the local build and compare. Build first so the
  // digest reflects current source (idempotent: a no-op when already fresh).
  buildFoundation(local, cliBin)
  const localDigest = computeFoundationDigest(join(local.dir, 'dist'))

  if (toPass.digest && localDigest && toPass.digest === localDigest) {
    say.dim(
      `${Kind}  : ${label} — unchanged since release (digest matches); nothing to release.`
    )
    return { released: false, proceed: true, ref: await pinnedRef() }
  }

  // A different version locally.
  if (local.version && local.version !== toPass.version) {
    const order = compareSemverPrecedence(local.version, toPass.version)
    // Equal in precedence (build metadata apart) is the registered version itself, and
    // is treated as it, below.
    if (order !== 0) {
      if (noRelease) {
        // ⚠️ Bind to the REGISTERED version, not the local one. `pinnedRef()` would
        // return the bumped-but-unreleased `local.version` here — a ref no deployment
        // can serve, which is the very failure this flag must not create.
        say.info(
          `Keeping the released ${kind} ${toPass.version} — local ${local.version} not released (\`--no-release\`).`
        )
        return { released: false, proceed: true, ref: heldRef }
      }

      // ⛔ OLDER than the registered latest: that version was released from another
      // copy of the project, and this one may not have its code. Releasing above it
      // would make this code the newest and bind the site to it — a teammate's release
      // undone by a push that never saw it. So it stops, and names the ways on.
      //
      // Until 2026-09-24 it was submitted, the registry deciding: it took a version it
      // already held with this very code (a resume), and refused anything else. Only
      // the digest of the version to pass is read, and the digest folds in the version,
      // so "this code, under an older version" cannot be told apart from here.
      if (order === -1) {
        if (bump) {
          say.warn(
            `The registry holds ${toPass.version}, newer than your ${label} — releasing your code above it (\`--bump\`). If ${toPass.version} is someone else's release, its changes are not in yours.`
          )
          return releaseAsNext(`above the registered ${toPass.version}`)
        }
        say.err(
          `The registry holds ${kind} ${scopedName || kind} ${toPass.version}, newer than your ${local.version} — a release this copy does not have.`
        )
        say.dim(
          `Nothing was sent. Pull the change that released it, then re-run \`uniweb ${verb}\`; or:`
        )
        if (bumpTo) {
          say.dim(`  • \`uniweb ${verb} --bump\` — releases your code as ${bumpTo}, above it`)
        }
        say.dim(
          `  • \`uniweb ${verb} --no-release\` — sends content bound to the released ${toPass.version}`
        )
        return { released: false, proceed: false, refused: true, ref: null }
      }

      // Newer than what it must pass — a new version, released as it stands. Not a version
      // at all (`order === null`): nothing to compare, so the same, and `register` refuses
      // it, as it refuses a label (`1.0.0-beta.1`), saying what to write instead.
      say.info(
        order === null
          ? `Releasing the ${kind} ${label} (registered latest is ${toPass.version})…`
          : opens
            ? `Releasing the ${kind} ${label}, the first of a new major (registered latest is ${toPass.version}) — other sites stay on theirs until they name ${parseSemver(local.version).major}.x…`
            : `Releasing the ${kind} ${label} (new version; ${passPhrase(toPass)})…`
      )
      return {
        released: await release(),
        proceed: true,
        ref: await pinnedRef()
      }
    }
  }

  // The registered version — but the digest differs, or the backend can't confirm it.
  if (!toPass.digest) {
    // Degrade: the backend doesn't return the stored digest yet, so we can't
    // be sure the registered version matches local. Offer to re-deliver.
    if (noRelease) {
      say.info(
        `Keeping the released ${kind} ${toPass.version} — nothing released (\`--no-release\`).`
      )
      return { released: false, proceed: true, ref: heldRef }
    }
    say.warn(
      `Can't verify the registered ${label} matches your local copy (backend returned no digest).`
    )
    if (skipPrompts || isNonInteractive(args)) {
      // ⚖️ Not released: nothing says the code changed, and releasing on no evidence
      // would mint a version on every push against such a backend.
      say.dim(
        `Proceeding without re-releasing — to release a change, set a higher version in the ${kind}'s package.json.`
      )
      return { released: false, proceed: true, ref: await pinnedRef() }
    }
    const reRelease = await confirm(
      `Re-release ${label} to be sure its code is current?`,
      false
    )
    if (reRelease)
      return {
        released: await release(),
        proceed: true,
        ref: await pinnedRef()
      }
    return { released: false, proceed: true, ref: await pinnedRef() }
  }

  // The code changed and the version did not. A registered version is immutable, so
  // the change is released under the next one.
  if (noRelease) {
    say.info(
      `Keeping the released ${kind} ${toPass.version} — your local changes are not released (\`--no-release\`).`
    )
    return { released: false, proceed: true, ref: heldRef }
  }

  // ⭐ RELEASED BY DEFAULT — for a person and an agent alike, with no question.
  //
  // Until 2026-09-24 this stopped: a terminal was asked, a run without one refused, and
  // `--yes` shipped the REGISTERED code. That guarded against a site bound to code that
  // was not the working tree's — which is exactly what releasing prevents: the site is
  // bound to the code just released, as it is to the content pushed with it. `--yes`
  // has nothing left to consent to here, and a question whose answer is nearly always
  // yes teaches people to stop reading it.
  return releaseAsNext(`its code changed since ${toPass.version} was registered`, {
    optOut: true
  })
}

/**
 * A step this command runs as a process of its own, which prints why it stops. What a failed one
 * throws back names only that, never its command line: ⛔ until 2026-11-10 a refused release ended
 * on "Foundation release failed: Command failed: node /<absolute path>/index.js register
 * --non-interactive --org @acme", which reads as a command to run.
 */
function runStep(argv, options, what) {
  try {
    execFileSync('node', argv, options)
  } catch (err) {
    if (typeof err?.status !== 'number') throw err
    throw Object.assign(new Error(`${what} stopped, as it says above`), { status: err.status })
  }
}

// Build the foundation so its dist/ can be fingerprinted. Idempotent — the
// foundation build no-ops when already fresh.
function buildFoundation(local, cliBin) {
  runStep([cliBin, 'build', '--target', 'foundation'], {
    cwd: local.dir,
    stdio: 'inherit',
    // A step of this command, so the build skips the next-step hints meant for
    // someone who ran `uniweb build` themselves.
    env: { ...process.env, UNIWEB_BUILD_STEP: '1' }
  }, 'its build (`uniweb build`)')
}

// Release = `uniweb register` in the foundation directory (the one foundation
// release path). Returns true on success; throws to the caller on failure so
// publish stops before going live with missing code.
function releaseFoundation(local, args, cliBin, say, origin) {
  console.log('')
  // ⭐ Pinned to the parent's backend through the environment, so the release lands
  // where the publish goes by construction — not because two processes happen to read
  // the same session file the same way.
  runStep([cliBin, 'register', ...forwardedFlags(args)], {
    cwd: local.dir,
    stdio: 'inherit',
    env: origin ? { ...process.env, UNIWEB_SERVER: origin } : process.env
  }, '`uniweb register`')
  console.log('')
  return true
}

/**
 * A failed release, explained when the cause is a scope you are not a member of
 * *[Diego, 2026-10-06]* — or the error as it came.
 *
 * The scope is the one in the foundation's name: `register` writes a bare name's scope
 * before it submits, so a refused release leaves the name scoped. When the orgs read
 * says the account is neither that scope's owner nor a member of its org, the error
 * says so (`notMember`) and carries the ways on (`ways`): `--no-release`, where a
 * released version exists to send the content against, and a member releasing it.
 * Its message is what the refusal means for the push — nothing was sent — since the
 * `register` it ran has just printed the refusal itself, membership and the registry's
 * own sentence included (measured against a local backend, 2026-10-06: HTTP 400, no
 * typed reason).
 *
 * ⛔ The registry decides membership; this only names it after a refusal, and passes
 * the error through whenever it cannot tell.
 *
 * @param {Error} err - the release's failure
 * @param {object} o
 * @param {import('./client.js').BackendClient} o.client
 * @param {{ dir: string }} o.local
 * @param {{ latest_version?: string }|null} o.reg - the catalog's answer for this name
 * @param {string} o.verb - `push` or `publish`, for the ways on
 * @returns {Promise<Error>}
 */
export async function explainReleaseFailure(err, { client, local, reg, verb }) {
  const name = await foundationScopedName(local.dir).catch(() => null)
  const scope = name ? name.split('/')[0] : null
  if (!scope || typeof client?.fetchOrgs !== 'function') return err
  const member = belongsToScope(scope, await client.fetchOrgs().catch(() => null))
  if (member !== false) return err
  const explained = new Error(`${name} was not released, so nothing was sent.`)
  explained.notMember = true
  explained.ways = reg?.latest_version
    ? [
        `Send the content against the released ${reg.latest_version}: \`uniweb ${verb} --no-release\`.`,
        `Or ask a member of ${scope} to release it.`
      ]
    : [`Ask a member of ${scope} to release it.`]
  return explained
}

/**
 * Bring the site's LOCAL extensions along — the exact parallel of
 * `bringFoundationAlong`, run for each workspace-local extension.
 *
 * An extension is a foundation, so it gets a foundation's freshness guarantee:
 * released when unregistered or newly versioned, skipped on a digest match, and
 * never silently shipped stale. Before this, a site could go live against a stale
 * extension with nothing noticing — the primary was covered and the rest were not.
 *
 * @param {object} o - same shape as bringFoundationAlong
 * @returns {Promise<{ proceed: boolean, released: number, pins: Object<string,string> }>}
 *   `pins` maps each authored declaration (the wire entry's `$id`) → the pinned
 *   `@scope/name@version`, for `emitSyncPackages({ injectExtensions })`. Delivery is
 *   version-pinned, so an unpinned local name on the wire points at code the host
 *   cannot serve — the same reason the primary's ref is stamped.
 */
export async function bringExtensionsAlong({
  client,
  siteDir,
  siteYml,
  args,
  say,
  confirm,
  cliBin,
  dryRun = false,
  commits = []
}) {
  const locals = resolveLocalExtensions(siteDir, siteYml)
  const pins = {}
  let released = 0
  for (const local of locals) {
    const r = await bringLocalCodeAlong({
      client,
      local,
      kind: 'extension',
      args,
      say,
      confirm,
      cliBin,
      dryRun,
      committed: commits.includes(relative(siteDir, join(local.dir, 'package.json')))
    })
    // A declined prompt aborts the whole publish, exactly as it does for the
    // primary — a site live against half its code is worse than not shipping.
    if (!r.proceed) return { proceed: false, released, pins: {} }
    if (r.released) released += 1
    if (r.ref) pins[local.decl] = r.ref
  }
  return { proceed: true, released, pins }
}

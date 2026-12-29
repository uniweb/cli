/**
 * uniweb status — what to know before working on a site, and what to run about it.
 *
 * ⭐ THE ONE QUESTION AN AGENT ASKS IN A PROJECT OTHERS EDIT. Authors change a synced site in
 * the app at any time, teammates push to git, and Uniweb releases often — and nothing else
 * in the CLI says so before a command is refused. So status checks each of them, and ends
 * with the steps to take, in an order that works when followed from the top
 * (`utils/status-next.js`):
 *
 *   git      conflicts, a merge waiting, the site's content and the project's other files
 *            not committed, the git remote
 *   app      the session, the site, what changed on the backend since this copy last
 *            synced, what is not pushed, whether the draft is live, who has the site open,
 *            the foundation
 *   uniweb   a newer release
 *   health   doctor's findings
 *   dev      the dev server
 *
 * ⛔ READ-ONLY, AND IT NEVER PROMPTS. It signs nobody in — with no session it says how — and
 * writes nothing a later command reads as taken: no ETag, version, hash or sync point
 * (`probePull`, `backend/app-changes.js`). It writes the user-level npm cache `update` and
 * `--version` keep, and — for a foundation named by catalog ref — the registered version's
 * section types a pull keeps, which never change. A check it could not make is `unknown`,
 * never `ok`.
 *
 * ⛔ THE GUARDS ARE THE VERBS' OWN. Where status says a push would be refused, it says so
 * from the function the push calls (`unsettledFiles`, `uncommittedContent`, `untakenBase`),
 * so the two cannot drift.
 *
 * ⭐ AN UPDATE IS NOT AN ALARM [Diego, 2026-10-26]: "most 'breaking' changes don't break a
 * project, so we don't want to worry agents unnecessarily." A newer release is named with
 * the one way to take it, the same for every release; none is called breaking.
 *
 * Usage:
 *   uniweb status              every check
 *   uniweb status --offline    only what this machine knows — no request at all
 *   uniweb status --json       one JSON document (`schema: 1`)
 *   --org @x / --personal      the workspace to ask the backend in, for this command only
 *
 * ⛔ Until 2026-10-26 a bare status was offline, `--remote` asked the backend, and `--json`
 * was `{ synced, uuid, foundation, changed, unchanged, remote }`. `--remote` is refused now
 * (`utils/flag-guard.js`).
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path'
import yaml from 'js-yaml'

import {
  filesOfUnits,
  probeUnpushed,
  readItemUuids,
  readSiteWorkspace,
  sentRoots,
  uncommittedContent,
  unitFilesOf,
  unsettledFiles,
  untakenBase
} from '../backend/site-sync.js'
import { describeWorkspace, resolveWorkspace, SOURCE_LABEL } from '../backend/workspace.js'
import { BackendClient, resolveBackendOrigin } from '../backend/client.js'
import { readAppChanges } from '../backend/app-changes.js'
import { liveAddress } from '../backend/live-address.js'
import { blueprintCheck } from '../backend/blueprint-reach.js'
import { probePull } from './pull.js'
import { readOrgFlag } from '../utils/args.js'
import { listSyncedBackends, readBackendState } from '@uniweb/build/uwx'
import { resolveLocalFoundation, foundationScopedName, registeredFor } from '../backend/foundation-bring-along.js'
import { computeFoundationDigest } from '../utils/code-upload.js'
import { compareSemverPrecedence, isFoundationVersion, parseSemver } from '../utils/semver-precedence.js'
import { deliveredClause } from '../utils/delivered-foundation.js'
import { checkFlags } from '../utils/flag-guard.js'
import { isExpired, readRegistryAuth } from '../utils/registry-auth.js'
import {
  filesDifferFrom,
  ignoringRepo,
  isAncestor,
  mergeInProgress,
  readSyncPoint,
  repoOf,
  siteTreeIn,
  unmergedPaths
} from '../utils/sync-point.js'
import { submoduleMountRoots, writableMounts, refusedMountLines, heldMountLines, unsentPaths } from '../utils/site-roots.js'
import { aheadBehind, remoteMoved, upstreamOf } from '../utils/git.js'
import { mountedRepositories, askRemote, standing, mountName, short } from '../utils/mounted-repositories.js'
import { getLatestVersion, isBehind } from '../utils/update-check.js'
import { syncedElsewhere } from '../utils/site-identity.js'
import { DEFAULT_BACKEND_ORIGIN } from '../utils/config.js'
import { classifyPackage, findSites, findWorkspaceRoot, isWorkspaceRoot } from '../utils/workspace.js'
import { siteAround } from '../utils/pick-site.js'
import { getCliVersion } from '../versions.js'
import { planNext } from '../utils/status-next.js'
import { AD_PLATFORMS } from '../backend/ad-platforms.js'
import {
  campaignDeliveries,
  connectionOf,
  deliveryOf,
  indexPromotion,
  reasonWords,
  shortIds,
  stateCounts,
  whyNot
} from '../backend/promote-drafts.js'

const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m'
}

/** What the document's version says: a reader keyed on it never reads another shape. */
export const STATUS_SCHEMA = 1

// What an item that this copy has not synced is called — by its Section on the site.
const ITEM_KIND = { pages: 'a page', page_sections: 'a section', layout_sections: 'a layout section' }

/**
 * Who has the site open in the app right now, and on what — the status's `editors`
 * (backend, since 2026-10-13), as lines a developer can follow up on. Each tab's item is
 * named by the file it is in this copy, and by its kind and route when this copy has not
 * synced it (`fileByItemUuid`).
 *
 * ⛔ Two ways not to read it. `changed_at` is the item's last change by ANYONE — this
 * author, another, a push — so it says when the item last changed, never what this
 * person did. And it is presence, not a lock: nothing refuses or warns a push over it.
 *
 * @param {object[]} editors - `[{ person: { uuid, handle, brief }, tabs: [{ page, item }] }]`
 * @param {object} [opts]
 * @param {(uuid: string) => string|null} [opts.fileOf] - an item's file in this copy
 * @param {number} [opts.now] - for "3 min ago"
 * @returns {{ person: string, tabs: string[] }[]} a tab with nothing open is left out
 */
export function describeEditors(editors, { fileOf = () => null, now = Date.now() } = {}) {
  return editors.map((editor) => ({
    person: personLabel(editor?.person),
    tabs: (editor?.tabs || []).map((tab) => tabLabel(tab, fileOf, now)).filter(Boolean)
  }))
}

function personLabel(person) {
  const name = person?.brief?.display_name
  const handle = person?.handle ? `@${person.handle}` : null
  if (name && handle) return `${name} (${handle})`
  return name || handle || `someone (${person?.uuid || 'unnamed'})`
}

function tabLabel(tab, fileOf, now) {
  const item = tab?.item
  if (!item?.uuid) return null
  const route = tab.page?.route || null
  const file = fileOf(item.uuid)
  const what = file
    ? `${file}${route ? ` (${route})` : ''}`
    : `${ITEM_KIND[item.section] || 'an item'} not in this copy${route ? ` (${route})` : ''}`
  const when = sinceLabel(item.changed_at, now)
  return when ? `${what} · changed ${when}` : what
}

function sinceLabel(iso, now) {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  const min = Math.floor(Math.max(0, now - t) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(h / 24)
  return `${d} day${d === 1 ? '' : 's'} ago`
}

/**
 * An item's file in this copy, from its uuid: `sync.json` keeps each unit's uuid on
 * `backend` by its path (`items`, banked from every push and pull), and `unitFilesOf`
 * finds the file the author keeps it in (`1-hero.md` for `hero.md`). Null for an item
 * this copy has not synced — one added in the app since its last pull.
 */
export function fileByItemUuid(siteDir, backend) {
  const unitOf = new Map(
    Object.entries(readItemUuids(siteDir, backend)).map(([unit, uuid]) => [String(uuid).toLowerCase(), unit])
  )
  return (uuid) => {
    const unit = unitOf.get(String(uuid).toLowerCase())
    return unit ? (unitFilesOf(siteDir, unit)[0] ?? unit) : null
  }
}

// ─── reading the project ────────────────────────────────────────────────────

function readSiteYml(siteDir) {
  const p = join(siteDir, 'site.yml')
  if (!existsSync(p)) return {}
  try {
    return yaml.load(readFileSync(p, 'utf8')) || {}
  } catch {
    return {}
  }
}

/**
 * The site this status is about — never asked for: a status prompts for nothing. A site
 * folder is its own; the folder you stand in may mean one (`siteAround`); a workspace with
 * one site, that one; with several, none, and the caller names them.
 */
async function findSite(cwd) {
  if ((await classifyPackage(cwd)) === 'site') return { siteDir: cwd }
  const root = findWorkspaceRoot(cwd)
  if (!root) return { none: true }
  const sites = await findSites(root)
  const here = siteAround(sites, root, cwd)
  if (here) return { siteDir: resolve(root, here) }
  if (sites.length === 1) return { siteDir: resolve(root, sites[0]) }
  return sites.length ? { several: sites, root } : { none: true, root }
}

/**
 * The `uniweb` this project runs: the copy installed in it, else the version its
 * `package.json` names, else this CLI's own.
 */
function projectUniweb(siteDir) {
  const root = findWorkspaceRoot(siteDir) || siteDir
  try {
    const v = JSON.parse(readFileSync(join(root, 'node_modules', 'uniweb', 'package.json'), 'utf8')).version
    if (typeof v === 'string') return v
  } catch {
    // not installed
  }
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const spec = pkg.devDependencies?.uniweb || pkg.dependencies?.uniweb
    const m = typeof spec === 'string' ? spec.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/) : null
    if (m) return m[0]
  } catch {
    // no package.json
  }
  return getCliVersion()
}

function foundationRef(siteYml) {
  const f = siteYml.foundation
  if (!f) return null
  return typeof f === 'string' ? f : f.ref || null
}

// A versioned registry ref `@org/name@1.2.3` → its scoped name and pinned version.
function splitFoundationRef(fnd) {
  if (!fnd || fnd[0] !== '@') return { scope: null, version: null }
  const at = fnd.lastIndexOf('@')
  return at > 0 ? { scope: fnd.slice(0, at), version: fnd.slice(at + 1) } : { scope: null, version: null }
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// ─── the checks ─────────────────────────────────────────────────────────────

/**
 * The project's files that git holds changes to and that are not the site's content — a
 * dependency update, the foundation's source, `deploy.yml`, `AGENTS.md` — relative to the
 * site, as every file list here is. The project is the workspace the site is in, or the site
 * without one; a folder in it that is a workspace of its own is a project of its own.
 *
 * ⭐ A PUSH SENDS ONLY THE CONTENT, SO NOTHING STOPS FOR THESE. A teammate builds what git
 * holds, and a push or publish releases a changed foundation from the files as they are: left
 * uncommitted, an update or a foundation change is in this copy only, and in a release no
 * commit holds. ⛔ Until 2026-10-26 status said "Nothing to do" over an `uniweb update` it
 * had not seen committed.
 *
 * @returns {string[]|null} null when git could not be asked
 */
function otherUncommitted(siteDir, repo, mountedTops = []) {
  const root = findWorkspaceRoot(siteDir) || siteDir
  // Only the repository's part of it: a workspace above the repository's top is read from there.
  const scope = relative(repo.top, root).startsWith('..') ? repo.top : root
  let out
  try {
    out = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=normal', '--', scope], {
      cwd: repo.top,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024
    })
  } catch {
    return null
  }
  const parts = out.split('\0').filter(Boolean)
  const paths = []
  for (let i = 0; i < parts.length; i++) {
    paths.push(parts[i].slice(3))
    if (/[RC]/.test(parts[i].slice(0, 2))) paths.push(parts[++i]) // a rename's source follows it
  }
  const content = sentRoots(siteDir).map((r) => join(siteDir, r))
  const isContent = (abs) => content.some((r) => abs === r || abs.startsWith(r + sep))
  const isDir = (p) => {
    try {
      return statSync(p).isDirectory()
    } catch {
      return false
    }
  }
  // A folder from the file up to the project's root that is a workspace of its own.
  const inOwnProject = (abs) => {
    for (let d = isDir(abs) ? abs : dirname(abs); d !== scope && d.startsWith(scope + sep); d = dirname(d)) {
      if (isWorkspaceRoot(d)) return true
    }
    return false
  }
  return [...new Set(paths)]
    .map((p) => join(repo.top, p.replace(/\/$/, '')))
    // ⭐ A mounted submodule's own state is `git.mounts`' to say: committing a checkout that is
    // behind its pin would undo the commit that moved it.
    .filter((abs) => !isContent(abs) && !inOwnProject(abs) && !mountedTops.some((t) => abs === t || abs.startsWith(t + sep)))
    .map((abs) => relative(siteDir, abs) || '.')
}

// ⭐ What waits to be pushed is read under the roots a push sends from — a mounted folder the site's
// repository holds among them (`sentRoots`) — and the submodules that hold a mounted folder, whose
// pin reads as changed when it moves (`submoduleMountRoots`, `utils/site-roots.js`). A mount outside
// this repository has no commit to compare with, and is left out. ⛔ Until 2026-10-31 `status` read
// the site's own folder alone: it said "nothing waiting" over four commits of mounted docs, and the
// push that followed sent them.

/**
 * Git: conflicts, a merge waiting, what is not committed, and the git remote.
 * @returns {Promise<{ checks: object[], proposals: object[], localFiles: string[]|null }>}
 */
async function gitChecks(siteDir, { offline, origin, mounts = [] }) {
  const checks = []
  const proposals = []
  const repo = repoOf(siteDir)
  if (!repo) {
    const ignored = Boolean(ignoringRepo(siteDir))
    checks.push({
      id: 'git.repo',
      state: 'skipped',
      summary: ignored
        ? 'The git repository around this folder ignores it, so a pull here takes the backend\'s version over your files, asking first.'
        : 'Not a git repository, so a pull here takes the backend\'s version over your files, asking first.'
    })
    return { checks, proposals, localFiles: null, repo: false }
  }
  checks.push({ id: 'git.repo', state: 'ok', summary: `In the git repository at ${repo.top}.`, quiet: true })

  if (unsettledFiles(siteDir)) {
    const files = unmergedPaths(repo).filter((p) => !repo.prefix || p.startsWith(repo.prefix))
    checks.push({
      id: 'git.conflicts',
      state: 'blocking',
      summary: `${count(files.length, 'file')} here ${files.length === 1 ? 'is' : 'are'} in conflict.`,
      files,
      blocks: ['push', 'publish', 'pull', 'refresh']
    })
    proposals.push({ step: 'conflicts', command: null, why: `settle the conflict markers in ${count(files.length, 'file')}, then \`git add\` each` })
  } else {
    checks.push({ id: 'git.conflicts', state: 'ok', summary: 'Nothing in conflict.', quiet: true })
  }

  const merging = mergeInProgress(repo)
  checks.push(
    merging
      ? { id: 'git.merge', state: 'blocking', summary: 'A merge is waiting for its commit.', blocks: ['push', 'publish', 'pull', 'refresh'] }
      : { id: 'git.merge', state: 'ok', summary: 'No merge in progress.', quiet: true }
  )
  if (merging) proposals.push({ step: 'merge', command: 'git commit', why: 'finish the merge in progress' })

  const uncommitted = merging ? null : uncommittedContent(siteDir, { verb: 'push' })
  const n = uncommitted?.paths.length || 0
  checks.push(
    uncommitted
      ? {
          id: 'git.uncommitted',
          state: 'attention',
          summary: repo.head
            ? `${n} of the site's files ${n === 1 ? 'is' : 'are'} not committed — in git a push sends what is committed.`
            : 'This repository has no commit yet — in git a push sends what is committed.',
          files: uncommitted.paths,
          blocks: ['push', 'publish']
        }
      : { id: 'git.uncommitted', state: 'ok', summary: "The site's content is committed." }
  )

  // What else in the project is not committed — a merge holds it until its commit, and a
  // repository with no commit yet has said so above.
  const mountedTops = mounts.filter((m) => m.submodule).map((m) => join(m.siteTop, m.submodule.path))
  const others = merging || !repo.head ? null : otherUncommitted(siteDir, repo, mountedTops)
  if (others?.length) {
    const n = others.length
    const fnd = resolveLocalFoundation(siteDir, readSiteYml(siteDir))
    const ofFoundation = fnd && others.some((f) => {
      const abs = resolve(siteDir, f)
      return abs === fnd.dir || abs.startsWith(fnd.dir + sep)
    })
    checks.push({
      id: 'git.other',
      state: 'attention',
      summary: `${count(n, 'other file')} here ${n === 1 ? 'is' : 'are'} not committed — a push sends only the site's content, and your team builds what git holds.`,
      files: others,
      lines: ofFoundation ? ["The foundation's files are among them: when a push or publish releases it, it is built from these files as they are, so commit them first."] : []
    })
    proposals.push({ step: 'commit', command: null, why: `commit the ${count(n, 'other file')} here: \`git add\` ${n === 1 ? 'it' : 'them'}, then \`git commit -m "<what changed>"\``, ask: true })
  } else if (others) {
    checks.push({ id: 'git.other', state: 'ok', summary: 'Nothing else here is uncommitted.', quiet: true })
  }

  // What this copy changed since its last sync, file by file — while its branch holds the
  // sync point that sync recorded, with the site where it is now. ⛔ Compared from before the
  // site's folder moved, every file read as changed: "124 files hold changes" on a clean site.
  let localFiles = null
  const point = readSyncPoint(siteDir, origin)
  if (repo.head && point && isAncestor(repo, point) && siteTreeIn(repo, point)) {
    localFiles = filesSince(siteDir, repo, point)
  }

  const upstream = upstreamOf(siteDir)
  if (!upstream) {
    checks.push({ id: 'git.remote', state: 'skipped', summary: 'No upstream branch to compare with.' })
  } else {
    const counts = aheadBehind(siteDir) || { ahead: 0, behind: 0 }
    let moved = null
    let asked = false
    if (offline) {
      moved = counts.behind > 0
    } else {
      const answer = await remoteMoved(siteDir)
      if (answer) {
        moved = answer.moved
        asked = true
      }
    }
    const parts = []
    if (moved) parts.push(`${upstream.remote} has commits this branch does not${asked ? '' : ' (as of the last fetch)'}.`)
    if (counts.ahead) parts.push(`${count(counts.ahead, 'commit')} here ${counts.ahead === 1 ? 'is' : 'are'} not on ${upstream.tracking}.`)
    if (moved === null) {
      checks.push({
        id: 'git.remote',
        state: 'unknown',
        summary: `Could not ask ${upstream.remote} for new commits — no network, or it needs a sign-in.`,
        lines: parts,
        detail: { ...counts, upstream: upstream.tracking }
      })
    } else {
      checks.push({
        id: 'git.remote',
        state: parts.length ? 'attention' : 'ok',
        summary: parts.length ? parts.join(' ') : `Up to date with ${upstream.tracking}${asked ? '' : ' (as of the last fetch)'}.`,
        detail: { ...counts, upstream: upstream.tracking }
      })
    }
    if (moved) proposals.push({ step: 'refresh', command: 'npx uniweb refresh', why: "take your teammates' commits" })
    if (counts.ahead) proposals.push({ step: 'gitpush', command: 'git push', why: `share ${count(counts.ahead, 'commit')} with your team`, ask: true })
  }
  return { checks, proposals, localFiles, uncommitted: Boolean(uncommitted), merging, repo: Boolean(repo.head) }
}

/**
 * The page folders this site mounts from a repository of their own, and where each one stands:
 * a submodule's checkout against the commit this repository records, the changes in it that no
 * commit holds, and, unless `--offline`, the branch it follows on its remote, asked with
 * `git ls-remote`, which fetches nothing (`utils/mounted-repositories.js`). A pull never writes
 * into a mount, so this is where a person hears that one is behind, and a push or publish stops
 * on one that is not current (`backend/mounts-before-sending.js`).
 */
async function mountChecks(mounts, { offline }) {
  if (!mounts.length) return { checks: [], proposals: [] }
  const proposals = []
  const rows = []
  const lines = []
  let attention = 0
  let unknown = 0
  let blocking = false
  for (const m of mounts) {
    const name = mountName(m)
    const where = m.submodule?.path ?? m.dir
    const label = m.follows?.label ?? null
    const recorded = short(m.submodule?.recorded)
    const said = []
    let stuck = false // a push stops on it
    let takes = false // `refresh` takes it
    let needs = false // anything said but "could not ask"
    let asked = false
    if (m.pin === 'missing') {
      said.push(`${name} is a submodule that is not checked out.`)
      stuck = takes = needs = true
    } else if (m.pin === 'behind') {
      said.push(`${name} is checked out at ${short(m.head)}, behind the ${recorded} this repository records — a \`git pull\` moved it, and the checkout stayed.`)
      stuck = takes = needs = true
    } else if (m.pin === 'ahead') {
      said.push(`${name} is checked out at ${short(m.head)}, ahead of the ${recorded} this repository records.`)
      stuck = needs = true
      proposals.push({ step: 'commit', command: null, why: `commit ${where} at ${short(m.head)} here: \`git commit -m "<what changed>" -- ${where}\`, or push with --commit`, ask: true })
    } else if (m.pin === 'diverged') {
      said.push(`${name} is checked out at ${short(m.head)}, which is not on the line of the ${recorded} this repository records.`)
      stuck = needs = true
    }
    if (m.edits.length) {
      said.push(`${name} has ${count(m.edits.length, 'uncommitted change')}, which a push would send as ${m.edits.length === 1 ? 'it is' : 'they are'}.`)
      stuck = needs = true
      proposals.push({ step: 'commit', command: null, why: `commit or discard the ${count(m.edits.length, 'change')} in ${where}, whose pages a push sends as they are on disk`, ask: true })
    }
    let s = null
    let branch = m.follows?.branch ?? null
    if (!offline && m.top && m.follows) {
      const answer = await askRemote(m)
      if (!answer) {
        said.push(`${name}: could not ask ${label} for newer commits — no network, or it needs a sign-in.`)
        unknown++
      } else {
        asked = true
        branch = answer.branch
        s = standing(m, answer.tip)
        const on = branch ? ` on ${branch}` : ''
        if (s === 'newer' || s === 'unheld') {
          said.push(`${name}: ${label} has newer commits${on}.`)
          takes = needs = true
          // A commit not held here can only be read once fetched; in a whole repository it changes the folder.
          if (s === 'newer' || !m.prefix) stuck = true
        } else if (s === 'ahead') {
          said.push(`${name} has commits ${label} does not — push them there, so the rest of your team can take them.`)
          needs = true
          proposals.push({ step: 'gitpush', command: null, why: `push the commits in ${where} to ${label}`, ask: true })
        } else if (s === 'diverged') {
          const pinned = m.submodule ? `, or name the branch it follows in .gitmodules (\`submodule.${m.submodule.name ?? m.submodule.path}.branch\`)` : ''
          said.push(`${name} and ${label}${on} have each moved — bring them together there${pinned}.`)
          stuck = needs = true
        }
      }
    }
    if (takes) proposals.push({ step: 'refresh', command: 'npx uniweb refresh', why: `take the latest of ${name}` })
    if (!said.length) {
      said.push(
        !m.follows
          ? `${name} has no remote, so there is nothing newer to take.`
          : asked
            ? `${name} is at the latest of ${label}${branch ? ` (${branch})` : ''}.`
            : `${name} is at ${short(m.head)}${m.pin === 'same' ? ', the commit this repository records' : ''}; ${label} was not asked (--offline).`
      )
    }
    if (needs) attention++
    if (stuck) blocking = true
    lines.push(...said)
    rows.push({
      segment: m.segment,
      dir: m.dir,
      submodule: m.submodule?.path ?? null,
      head: m.head,
      recorded: m.submodule?.recorded ?? null,
      pin: m.pin,
      edits: m.edits.length,
      remote: label,
      branch,
      standing: s
    })
  }
  const several = mounts.length > 1
  const state = attention ? 'attention' : unknown ? 'unknown' : 'ok'
  return {
    checks: [
      {
        id: 'git.mounts',
        state,
        summary: several
          ? `${count(mounts.length, 'page folder')} come from repositories of their own${attention ? `: ${attention} ${attention === 1 ? 'needs' : 'need'} attention.` : '.'}`
          : lines[0],
        lines: several ? lines : lines.slice(1),
        ...(blocking ? { blocks: ['push', 'publish'] } : {}),
        detail: { mounts: rows }
      }
    ],
    proposals
  }
}

/**
 * The session for `origin`, read and never asked for: UNIWEB_TOKEN, else the stored one.
 * @returns {Promise<{ token: string, handle: string|null } | { expired: true } | null>}
 */
async function sessionFor(origin) {
  if (process.env.UNIWEB_TOKEN) return { token: process.env.UNIWEB_TOKEN, handle: null }
  const stored = await readRegistryAuth(origin)
  if (!stored?.token) return null
  if (isExpired(stored)) return { expired: true }
  return { token: stored.token, handle: stored.handle || stored.username || null }
}

/**
 * The sign-in an agent runs: on this backend — a bare login goes to the default one — and in
 * the workspace the site was created in, when this copy knows it.
 */
function loginCommand(siteDir, origin, uuid) {
  const server = origin === DEFAULT_BACKEND_ORIGIN ? '' : ` --server ${origin}`
  if (!uuid) return `npx uniweb login --browser${server}`
  const ws = readSiteWorkspace(siteDir, origin)
  return `npx uniweb login --browser${server} ${ws ? `--org ${ws}` : '--personal'}`
}

/**
 * The app: what the backend holds of this site, against this copy.
 * @returns {Promise<{ checks: object[], proposals: object[], backend: object }>}
 */
async function appChecks(siteDir, siteYml, { offline, args, git }) {
  const checks = []
  const proposals = []
  const origin = resolveBackendOrigin()
  const uuid = readBackendState(siteDir, origin).site?.uuid || null
  const backend = { origin, workspace: null }

  // ── What this machine knows ──
  const base = git.merging ? null : untakenBase(siteDir, origin)
  if (base) {
    checks.push({
      id: 'app.base',
      state: 'blocking',
      // ⛔ Not "does not hold what this copy last took" for a copy that took nothing here — a fresh
      // copy, or a project brought from another repository, whose sync points stayed there.
      summary: base.never
        ? 'This copy has not taken the site from the backend yet: a push waits until a pull has merged its content.'
        : base.headline.replace(/^Not pushed — /, '').replace(/^./, (ch) => ch.toUpperCase()),
      blocks: ['push', 'publish']
    })
    proposals.push({ step: 'pull', command: 'npx uniweb pull', why: "merge the backend's content with yours" })
  }

  // What this copy holds that the backend lacks: by file, from the sync point, in git; else
  // the send-only-changed probe a push runs, which counts entities.
  let unpushedFiles = null
  let unpushed = false
  if (!uuid) {
    const elsewhere = process.env.UNIWEB_SERVER ? null : syncedElsewhere(siteDir, origin)
    checks.push(
      elsewhere
        ? {
            id: 'app.site',
            state: 'attention',
            summary: `This project's site is on ${elsewhere.join(', ')}, not on ${origin}, where you are signed in.`,
            lines: [`To work with it there: npx uniweb login --server ${elsewhere[0]}`]
          }
        : { id: 'app.unpushed', state: 'skipped', summary: `Not in the app on ${origin} yet — \`npx uniweb push\` puts it there.` }
    )
  } else if (git.localFiles) {
    unpushedFiles = git.localFiles
    unpushed = unpushedFiles.length > 0
    checks.push(unpushedCheck(unpushedFiles))
  } else if (base?.never && git.repo) {
    // ⛔ A copy that took nothing here has no record of what it last sent, so every entity would
    // count as unsent — "holds changes" is a guess, and a push step before the pull it needs.
    checks.push({
      id: 'app.unpushed',
      state: 'unknown',
      summary: "What this copy holds that the backend lacks is known once a pull has merged the site's content here."
    })
  } else {
    try {
      const probe = await probeUnpushed(siteDir, { backend: origin })
      unpushed = probe.changed > 0
      checks.push({
        id: 'app.unpushed',
        state: unpushed ? 'attention' : 'ok',
        summary: unpushed ? 'This copy holds changes the backend does not have yet.' : 'Nothing waiting to be pushed.',
        detail: { entities: probe.changed, unchanged: probe.unchanged }
      })
    } catch (err) {
      checks.push({ id: 'app.unpushed', state: 'unknown', summary: `Could not tell what is not pushed: ${err.message}` })
    }
  }
  if (uuid && (unpushed || git.uncommitted)) proposals.push(pushProposal(git))

  if (offline) {
    checks.push({ id: 'app.session', state: 'skipped', summary: 'The backend was not asked (--offline).' })
    return { checks, proposals, backend }
  }

  // ── What the backend says ──
  const session = await sessionFor(origin)
  if (!session || session.expired) {
    if (!uuid) {
      checks.push({ id: 'app.session', state: 'skipped', summary: `Not signed in to ${origin} — needed to bring the site into the app.` })
    } else {
      checks.push({
        id: 'app.session',
        state: 'unknown',
        summary: session?.expired
          ? `The session on ${origin} has expired, so nothing there was checked.`
          : `Not signed in to ${origin}, so nothing there was checked.`
      })
      proposals.push({ step: 'login', command: loginCommand(siteDir, origin, uuid), why: `sign in, so the backend can be checked` })
    }
    return { checks, proposals, backend }
  }

  const client = new BackendClient({ token: session.token, args, command: 'Status' })
  const ws = await resolveWorkspace({ client, args }).catch((err) => ({ refused: true, reason: err.message }))
  if (ws.refused) {
    checks.push({
      id: 'app.session',
      state: 'blocking',
      summary: `Signed in to ${origin}, with no workspace chosen.`,
      lines: String(ws.reason || '').split('\n').map((l) => l.trim()).filter(Boolean),
      blocks: ['push', 'publish', 'pull']
    })
    proposals.push({
      step: 'login',
      command: uuid && readSiteWorkspace(siteDir, origin) ? `npx uniweb login --org ${readSiteWorkspace(siteDir, origin)}` : null,
      why: 'choose the workspace to work in — the person decides which',
      ask: true
    })
    return { checks, proposals, backend }
  }
  client.setWorkspace(ws.workspace, { source: ws.source })
  backend.workspace = ws.workspace
  checks.push({
    id: 'app.session',
    state: 'ok',
    summary: `Signed in to ${origin}${session.handle ? ` as @${String(session.handle).replace(/^@/, '')}` : ''}, working in ${describeWorkspace(ws.workspace)} (${SOURCE_LABEL[ws.source] || ws.source}).`
  })

  // ⭐ WHAT CHANGED ON THE BACKEND, AS A PULL WOULD TAKE IT. In a repository, the pull itself,
  // stopped before it takes anything (`probePull`): the files it would change, translations
  // and records included — with no sync point in this history, the files that differ, which way
  // unknown (`noBaseChanges`). Outside git, the backend's units against this copy's last sync
  // (`backend/app-changes.js`).
  const readChanges = async () => {
    if (git.repo) {
      const org = readOrgFlag(args)
      const probed = await probePull([...(org ? ['--org', org] : []), ...(args.includes('--personal') ? ['--personal'] : [])], {
        resolveSiteDir: async () => siteDir,
        getToken: async () => session.token
      })
      if (probed) return { probe: probed }
    }
    return readAppChanges({ client, siteDir, siteUuid: uuid })
  }
  // The site's state is read once; the foundation check reads what a publish delivers from it.
  const siteState = uuid ? client.siteState(uuid) : null
  const [state, changes, foundation, promotion] = await Promise.all([
    siteState,
    uuid ? readChanges().catch((err) => ({ error: err })) : null,
    foundationCheck(siteDir, siteYml, client, siteState).catch(() => null),
    uuid ? client.readPromotion(uuid).catch(() => null) : null
  ])

  if (state) {
    // ⭐ `site_state` is the backend's word on this site — `live`, `gone` or `unknown` —
    // for a script that decides on it: `gone` only when the backend says it holds no such
    // site, never for a failure to reach it (`client.siteState`).
    const detail = { site_state: state.state }
    if (state.status === 401) {
      checks.push({ id: 'app.site', state: 'unknown', summary: `${origin} did not accept the session — sign in again.`, detail })
      proposals.push({ step: 'login', command: loginCommand(siteDir, origin, uuid), why: 'sign in again' })
    } else if (state.state === 'gone') {
      checks.push({
        id: 'app.site',
        state: 'blocking',
        summary: `${origin} has no site ${uuid} — it was deleted there, or the backend was rebuilt.`,
        lines: [`To push this as a new site: npx uniweb forget --server ${origin}, then npx uniweb push.`],
        blocks: ['push', 'publish', 'pull'],
        detail
      })
    } else if (state.state === 'live' && state.status === 409) {
      checks.push({
        id: 'app.site',
        state: 'blocking',
        summary: 'The site is kept in another workspace.',
        lines: state.detail ? [state.detail] : [],
        blocks: ['push', 'publish', 'pull'],
        detail: { ...detail, workspace: state.workspace ?? null }
      })
      if (state.workspace) proposals.push({ step: 'login', command: `npx uniweb login --org ${state.workspace}`, why: `work in ${state.workspace}, where the site is`, ask: true })
    } else if (state.state === 'live') {
      checks.push({ id: 'app.site', state: 'ok', summary: `The site is in the app on ${origin}.`, quiet: true, detail })
    } else {
      checks.push({ id: 'app.site', state: 'unknown', summary: `Could not tell whether ${origin} holds this site${state.detail ? ` (${state.detail})` : ''}.`, detail })
    }
  }

  // ⭐ WHAT WAITS TO BE PUSHED, FROM WHERE THE PULL WOULD MERGE. This copy's own sync point is
  // the last time THIS copy took or sent the site. When another copy has pushed since, the
  // backend holds what that push sent, and the pull's base — the commit the backend names, read
  // through the push's record of it (`baseFor`) — is where the files and the backend last held
  // the same. ⛔ Until 2026-12-20 this counted from this copy's own sync point alone, so a copy
  // that had last synced before a teammate's pushes read "129 files here hold changes the
  // backend does not have yet" for a site nobody here had changed, and proposed a push.
  const pullBase = changes?.probe?.base
  if (pullBase && git.localFiles && pullBase !== readSyncPoint(siteDir, origin)) {
    const repo = repoOf(siteDir)
    if (repo?.head && isAncestor(repo, pullBase) && siteTreeIn(repo, pullBase)) {
      unpushedFiles = filesSince(siteDir, repo, pullBase)
      unpushed = unpushedFiles.length > 0
      const was = checks.findIndex((c) => c.id === 'app.unpushed')
      if (was >= 0) checks[was] = unpushedCheck(unpushedFiles)
      const at = proposals.findIndex((p) => p.step === 'push')
      if (at >= 0 && !unpushed && !git.uncommitted) proposals.splice(at, 1)
      if (at < 0 && unpushed) proposals.push(pushProposal(git))
    }
  }

  // A site kept in another workspace refuses every read of it from this one.
  const elsewhere = state?.state === 'live' && state.status === 409
  if (changes) checks.push(...changeChecks(siteDir, changes, unpushedFiles, proposals, { elsewhere }))

  const site = state?.site
  if (site) {
    // ⭐ WHERE THE SITE IS LIVE IS THE BACKEND'S TO SAY, never deploy.yml's: a receipt is
    // what this copy published, and a publish from the app or another copy does not move it.
    // It is where visitors go: the custom domain while one is active (`liveAddress`).
    // ⛔ Both addresses outlive an unpublish (`client.siteStatus`), so the one shown is said
    // as where the site WAS live when it is not live now — never as where it is.
    const url = liveAddress(site.visitor_url, site.last_published_url)
    const when = site.last_published_at ? sinceLabel(site.last_published_at, Date.now()) : null
    const at = `${url ? ` at ${url}` : ''}${when ? `, published ${when}` : ''}`
    const detail = {
      published: Boolean(site.published),
      url,
      published_at: site.last_published_at ?? null,
      draft_dirty: Boolean(site.draft_dirty),
      foundation: site.last_published_foundation ?? null,
      runtime: site.last_published_runtime ?? null
    }
    if (!site.published) {
      checks.push({
        id: 'app.live',
        state: 'attention',
        summary: `On ${cloudName(origin)}, not live yet.`,
        lines: url ? [`It was live at ${url} before.`] : [],
        detail
      })
      proposals.push({ step: 'publish', command: 'npx uniweb publish', why: 'take the site live — the person decides, and it may ask for payment', ask: true })
    } else if (site.draft_dirty) {
      checks.push({ id: 'app.live', state: 'attention', summary: `Live on ${cloudName(origin)}${at} — the app holds changes that are not live yet.`, detail })
      proposals.push({ step: 'publish', command: 'npx uniweb publish', why: 'make those changes live — the person decides', ask: true })
    } else {
      checks.push({ id: 'app.live', state: 'ok', summary: `Live on ${cloudName(origin)}${at}, with the latest content.`, detail })
    }
    // An array is the backend's answer, `[]` included; no key is a backend that does not
    // say, and then neither do we.
    if (Array.isArray(site.editors)) {
      const people = describeEditors(site.editors, { fileOf: fileByItemUuid(siteDir, origin) })
      // One person is named once, in the summary; several, on each of their tabs.
      const who = (p) => (people.length === 1 ? '' : `${p.person}: `)
      checks.push(
        people.length
          ? {
              id: 'app.editors',
              state: 'attention',
              summary: `Open in the app now: ${people.map((p) => p.person).join(', ')}.`,
              lines: people.flatMap((p) => (p.tabs.length ? p.tabs.map((t) => `${who(p)}${t}`) : [`${who(p)}nothing open`])),
              detail: { editors: site.editors }
            }
          : { id: 'app.editors', state: 'ok', summary: 'Nobody has the site open in the app.', detail: { editors: [] } }
      )
    }
  }
  if (foundation) checks.push(foundation)
  if (site && !elsewhere) {
    const promote = await promoteChecks(client, uuid, promotion)
    checks.push(...promote.checks)
    proposals.push(...promote.proposals)
  }
  return { checks, proposals, backend, site: site ?? null }
}

/**
 * `promote.*` — the site's Promote, once the site has used it: what only the person can do (an
 * account to reconnect or hand on, Promote to turn on where its ads were paused), the steps that
 * get it found, the posts that failed and the ones going out this week, and what each running
 * campaign spent. `uniweb promote status` says the rest.
 *
 * Nothing is said for a backend that has no Promote, or a site that never used it; a read that
 * failed otherwise is `unknown`.
 *
 * @param {object} client
 * @param {string} uuid - the site
 * @param {Response|null} res - the promotion read, made beside the site's other reads
 */
async function promoteChecks(client, uuid, res, { now = Date.now() } = {}) {
  // A 403 is someone who can only view the site: Promote is shown to those who can edit it.
  if (!res || res.status === 404 || res.status === 403) return { checks: [], proposals: [] }
  if (!res.ok) {
    return { checks: [{ id: 'promote.site', state: 'unknown', summary: `Could not read the site's Promote: HTTP ${res.status}.` }], proposals: [] }
  }
  const promotion = (await res.json().catch(() => null))?.promotion ?? null
  if (!promotion) return { checks: [], proposals: [] }
  const index = indexPromotion(promotion)
  const ids = shortIds(index.items.map((i) => i.uuid))
  const checks = []
  const proposals = []

  // ── Getting found: each step's reading ──
  const steps = index.top('getting_found').filter((s) => s.data?.skipped !== true)
  if (steps.length) {
    const reading = (s) => index.child('getting_found/reading', s.uuid)?.data ?? null
    const todo = steps.filter((s) => reading(s)?.state !== 'done')
    checks.push({
      id: 'promote.found',
      state: todo.length ? 'attention' : 'ok',
      summary: todo.length
        ? `Getting found: ${todo.map((s) => `${s.data?.step} ${{ todo: 'to do' }[reading(s)?.state] ?? reading(s)?.state ?? 'not checked'}`).join(', ')}.`
        : `Getting found: ${steps.map((s) => s.data?.step).join(', ')} done.`,
      lines: todo.length ? ['`npx uniweb promote check <step>` checks one again.'] : [],
      detail: { steps: steps.map((s) => ({ step: s.data?.step ?? null, reading: reading(s) })) }
    })
  }

  // ── The accounts it goes out through: the person's to reconnect or hand on ──
  const accounts = index.top('networks').map((n) => ({ network: n.data?.network, use: n.data?.use, ...connectionOf(n.data?.connection) }))
  const stuck = accounts.filter((a) => a.state === 'needs_reconnect' || a.state === 'stopped')
  if (accounts.length) {
    checks.push({
      id: 'promote.accounts',
      state: stuck.length ? 'attention' : 'ok',
      summary: stuck.length
        ? `${count(stuck.length, 'account')} the site goes out through ${stuck.length === 1 ? 'needs' : 'need'} its person.`
        : `Goes out through ${accounts.map((a) => `${a.network} (${a.use})`).join(', ')}.`,
      lines: stuck.map((a) => `${a.network} “${a.name ?? a.handle ?? a.uuid}”: ${a.state === 'stopped' ? 'stopped — its person left; an admin hands it on' : 'needs reconnecting'}`),
      detail: { accounts }
    })
    for (const a of stuck) {
      proposals.push({
        step: 'promote',
        command: null,
        why: a.state === 'stopped'
          ? `the ${a.network} account “${a.name ?? a.handle ?? a.uuid}” stopped when its person left: an admin of the workspace hands it on, in the app`
          : `the ${a.network} account “${a.name ?? a.handle ?? a.uuid}” needs reconnecting: its person does it, in the app`,
        ask: true
      })
    }
  }

  // ── Posts: what failed, and what goes out this week ──
  const posts = index.top('posts').map((p) => ({ item: p, delivery: deliveryOf(index, p) }))
  if (posts.length) {
    const weekAhead = now + 7 * 86400000
    const failed = posts.filter((p) => p.delivery?.status === 'failed' || p.delivery?.status === 'refused')
    const soon = posts
      .filter((p) => p.delivery?.status === 'scheduled' && Date.parse(p.item.data?.send_at) <= weekAhead)
      .sort((a, b) => Date.parse(a.item.data?.send_at) - Date.parse(b.item.data?.send_at))
    const network = (p) => index.byUuid.get(p.item.data?.via)?.data?.network ?? 'its network'
    // Every state the posts are in, a network's review included, so no post goes uncounted.
    const tally = stateCounts(posts.map((p) => p.delivery?.status)).map(([state, n]) => `${n} ${state}`)
    checks.push({
      id: 'promote.posts',
      state: failed.length ? 'attention' : 'ok',
      summary: `Posts: ${tally.join(' · ')}.`,
      lines: [
        ...failed.map((p) => `${ids.get(p.item.uuid)} ${p.delivery.status} on ${network(p)}: ${whyNot(p.delivery) ?? 'no reason given'}`),
        ...soon.map((p) => `${ids.get(p.item.uuid)} goes out on ${network(p)} at ${p.item.data.send_at}`)
      ],
      detail: {
        failed: failed.map((p) => ({ id: p.item.uuid, reason: p.delivery.reason ?? null })),
        scheduled: soon.map((p) => ({ id: p.item.uuid, send_at: p.item.data.send_at }))
      }
    })
    if (failed.some((p) => p.delivery?.reason === 'promote_off')) {
      proposals.push({ step: 'promote', command: null, why: 'a scheduled post failed because the site has no Promote: it comes with the site\'s Analytics, which the person turns on in the app', ask: true })
    }
  }

  // ── Campaigns: what runs, and what it spent ──
  const campaigns = index.top('campaigns').map((x) => ({ item: x, deliveries: campaignDeliveries(index, x) }))
  if (campaigns.length) {
    const running = campaigns.filter((x) => x.deliveries.some((d) => d.status === 'active'))
    const spent = await Promise.all(
      running.map(async (x) => {
        const r = await client.campaignSpend(uuid, x.item.uuid).catch(() => null)
        return r?.ok ? ((await r.json().catch(() => null))?.spend ?? null) : null
      })
    )
    const offPaused = campaigns.some((x) => x.deliveries.some((d) => d.status === 'paused' && d.reason === 'promote_off'))
    const attention = campaigns.filter((x) => x.deliveries.some((d) => d.status === 'attention'))
    const lines = running.map((x, i) => `“${x.item.data?.name ?? ids.get(x.item.uuid)}” running — ${spendWords(spent[i])}`)
    for (const x of attention) {
      for (const d of x.deliveries.filter((d) => d.status === 'attention')) {
        lines.push(`“${x.item.data?.name ?? ids.get(x.item.uuid)}” waits in an ad account: ${reasonWords(d.reason)}${d.detail ? ` — ${d.detail}` : ''}`)
      }
    }
    if (offPaused) lines.push('Its ads were paused because the site has no Promote.')
    checks.push({
      id: 'promote.campaigns',
      state: attention.length || offPaused ? 'attention' : 'ok',
      summary: `Campaigns: ${running.length} running, ${campaigns.length - running.length} not.`,
      lines,
      detail: {
        running: running.map((x, i) => ({ id: x.item.uuid, name: x.item.data?.name ?? null, spend: spent[i] }))
      }
    })
    if (offPaused) {
      proposals.push({ step: 'promote', command: null, why: 'the site\'s ads were paused because it has no Promote: it comes with the site\'s Analytics, which the person turns on in the app', ask: true })
    }
  }
  return { checks, proposals }
}

/**
 * What a campaign spent, from the days the network last reported: the latest day and the one
 * before it, each per currency. A day not reported is unknown, never zero.
 */
function spendWords(rows) {
  if (!Array.isArray(rows) || !rows.length) return 'no spend reported yet'
  const days = [...new Set(rows.map((r) => r.day).filter(Boolean))].sort()
  const on = (day) => {
    const cents = {}
    for (const r of rows.filter((x) => x.day === day)) {
      const n = Math.round(Number(r.amount) * 100)
      if (r.currency && Number.isFinite(n)) cents[r.currency] = (cents[r.currency] ?? 0) + n
    }
    return Object.entries(cents).map(([cur, n]) => `${(n / 100).toFixed(2)} ${cur}`).join(' + ') || 'unknown'
  }
  const last = days[days.length - 1]
  const before = days[days.length - 2]
  return before ? `${on(before)} on ${before}, ${on(last)} on ${last} so far` : `${on(last)} on ${last}`
}

/** The name a backend's hosting goes by: Uniweb Cloud on the default backend, its origin elsewhere. */
const cloudName = (origin) => (origin === DEFAULT_BACKEND_ORIGIN ? 'Uniweb Cloud' : origin)

/**
 * The files a push sends that differ from `rev`, a commit that held what the backend held.
 * ⛔ Not the files a push never sends, which no backend can lack: a refreshed translation list was
 * counted among "changes the backend does not have yet" until 2026-11-13.
 */
function filesSince(siteDir, repo, rev) {
  return filesDifferFrom(repo, rev, [...sentRoots(siteDir), ...submoduleMountRoots(siteDir)], unsentPaths(siteDir))
}

/** `app.unpushed`, by file. */
function unpushedCheck(files) {
  return files.length
    ? {
        id: 'app.unpushed',
        state: 'attention',
        summary: `${count(files.length, 'file')} here ${files.length === 1 ? 'holds' : 'hold'} changes the backend does not have yet.`,
        files
      }
    : { id: 'app.unpushed', state: 'ok', summary: 'Nothing waiting to be pushed.' }
}

/** The push step, committing first what is not committed. */
function pushProposal(git) {
  return {
    step: 'push',
    command: git.uncommitted ? 'npx uniweb push --commit -m "<what you changed>"' : 'npx uniweb push',
    why: git.uncommitted ? 'commit your changes and send them to the app' : 'send your changes to the app'
  }
}

const CHANGE = { A: 'added', M: 'changed', D: 'removed' }

/** `app.changes`: what moved on the backend, and where it meets what moved here. */
function changeChecks(siteDir, changes, unpushedFiles, proposals, { elsewhere = false } = {}) {
  // ⭐ A REFUSAL IS SAID ONCE. `app.site` says where the site is kept and how to work there;
  // the reads here are refused for that reason. ⛔ Until 2026-10-26 this repeated the refusal.
  const unread = { id: 'app.changes', state: 'unknown', summary: 'Could not tell what changed on the backend while the site is kept in another workspace.' }
  if (changes.error) {
    if (elsewhere) return [unread]
    return [{ id: 'app.changes', state: 'unknown', summary: `Could not read the site from the backend: ${changes.error.message}` }]
  }
  if (changes.probe) return probedChanges(changes.probe, unpushedFiles, proposals)
  const { content, records } = changes
  const unknown = [content, records].filter((l) => l.state === 'unknown')
  const files = [
    ...filesOfUnits(siteDir, [...content.changed, ...content.removed]),
    ...content.added.map((u) => `${u} (new)`)
  ]
  const lines = []
  if (content.moved?.length) lines.push(`moved: ${content.moved.join('; ')}`)
  if (content.outsideUnits) lines.push("the site's settings — its services, languages or queries")
  if (records.changed.length) lines.push(`records changed: ${records.changed.join(', ')}`)
  if (records.added.length) lines.push(`records added: ${records.added.join(', ')}`)
  if (records.removed) lines.push(`${count(records.removed, 'record')} removed`)
  if (records.folder) lines.push('the records\' sub-folders (folder.yml)')
  const moved = files.length + lines.length
  if (!moved) {
    if (unknown.length && elsewhere) return [unread]
    // Each reason without its own full stop: the sentence ends once.
    const reasons = [...new Set(unknown.map((l) => String(l.detail).replace(/\.+$/, '')))]
    return [
      unknown.length
        ? { id: 'app.changes', state: 'unknown', summary: `Could not tell what changed on the backend: ${reasons.join('; ')}.` }
        : { id: 'app.changes', state: 'ok', summary: 'Nothing changed on the backend since this copy last synced.', detail: { source: 'units' } }
    ]
  }
  // Where the backend's changes meet this copy's: a push of those is refused until a pull
  // merges them — `diffSiteUnits`' "changed on both sides".
  const overlap = unpushedFiles?.length ? files.filter((f) => unpushedFiles.includes(f)) : []
  const n = files.length + (content.moved?.length || 0) + content.outsideUnits + records.changed.length + records.added.length + records.removed + records.folder
  proposals.push({ step: 'pull', command: 'npx uniweb pull', why: `take the ${count(n, 'change')} made on the backend` })
  return [
    {
      id: 'app.changes',
      state: overlap.length ? 'blocking' : 'attention',
      summary:
        `${count(n, 'change')} on the backend since this copy last synced — in the app, or pushed from another copy.` +
        (overlap.length ? ` You changed ${count(overlap.length, 'of those files', 'of those files')} here too.` : ''),
      files,
      lines,
      ...(overlap.length ? { blocks: ['push', 'publish'] } : {}),
      detail: {
        source: 'units',
        content: { state: content.state, changed: content.changed, added: content.added, removed: content.removed, moved: content.moved, outsideUnits: content.outsideUnits },
        records: { state: records.state, changed: records.changed, added: records.added, removed: records.removed, folder: records.folder },
        ...(overlap.length ? { overlap } : {}),
        ...(unknown.length ? { unknown: unknown.map((l) => l.detail) } : {})
      }
    }
  ]
}

/**
 * `app.changes` from the pull's own answer (`probePull`): the files it would change, each
 * as the pull would write it.
 */
function probedChanges({ files: list, recordsNotPlaced, noBase, movedFrom, itemsBehind = 0, mountedMoved = [], held = [] }, unpushedFiles, proposals) {
  if (noBase && movedFrom) {
    if (!proposals.some((p) => p.step === 'pull')) {
      proposals.push({ step: 'pull', command: 'npx uniweb pull', why: 'record where the site is now' })
    }
    return noBaseChanges(list, recordsNotPlaced, movedFrom)
  }
  if (noBase) return noBaseChanges(list, recordsNotPlaced)
  // ⛔ Until 2026-10-31 this said nothing changed, and the push that followed was refused: the
  // backend held newer versions of a mounted folder's pages, which a pull does not write.
  if (!list.length && (itemsBehind || mountedMoved.length || held.length)) {
    proposals.push({ step: 'pull', command: 'npx uniweb pull', why: 'record what moved on the backend' })
    // ⭐ Named, page by page, where the pull can say which (`mountedMoved`, `held`): a mounted page the
    // app changed, which the next push puts back, and a page whose file cannot say what the app made of it.
    const named = [
      mountedMoved.length && `${count(mountedMoved.length, 'mounted page')} changed in the app, which the next push puts back: ${mountedMoved.map((r) => `/${r}`).join(', ')}`,
      held.length && `${count(held.length, 'page')} whose files cannot say what the app made of them, kept on the site as the app has them: ${held.map((h) => `/${h.route}`).join(', ')}`,
    ].filter(Boolean)
    return [
      {
        id: 'app.changes',
        state: 'attention',
        summary: named.length
          ? `The backend moved with no file here to show it — ${named.join('; ')}. A pull changes no file and records that.`
          : 'The backend moved with no file here to show it: a push from another copy, or pages from a mounted folder. A pull changes no file and records that, and a push before it may be refused.',
        detail: { source: 'pull', files: [], itemsBehind, mountedMoved, held }
      }
    ]
  }
  if (!list.length) {
    return [{ id: 'app.changes', state: 'ok', summary: 'Nothing changed on the backend since this copy last synced.', detail: { source: 'pull', files: [] } }]
  }
  const paths = list.map(([, p]) => p)
  const files = list.map(([s, p]) => (s === 'A' ? `${p} (new)` : s === 'D' ? `${p} (removed)` : p))
  // Where the backend's changes meet this copy's: the pull merges them, and a push of those
  // before it is refused.
  const overlap = unpushedFiles?.length ? paths.filter((p) => unpushedFiles.includes(p)) : []
  const n = list.length
  proposals.push({ step: 'pull', command: 'npx uniweb pull', why: `take the ${count(n, 'file')} changed on the backend` })
  return [
    {
      id: 'app.changes',
      state: overlap.length ? 'blocking' : 'attention',
      summary:
        `${count(n, 'file')} changed on the backend since this copy last synced — in the app, or pushed from another copy.` +
        (overlap.length ? ` You changed ${count(overlap.length, 'of those files', 'of those files')} here too.` : ''),
      files,
      lines: recordsNotPlaced ? ['Some records could not be placed in files — `npx uniweb pull` says which, and why.'] : [],
      ...(overlap.length ? { blocks: ['push', 'publish'] } : {}),
      detail: {
        source: 'pull',
        files: list.map(([s, p]) => ({ path: p, change: CHANGE[s] || s })),
        ...(overlap.length ? { overlap } : {})
      }
    }
  ]
}

/**
 * `app.changes` for a copy whose history shares no commit with the site's content — a project
 * brought into another repository, whose sync points stayed in the old one. What differs is
 * said, which way unknown: the first pull makes each such file a conflict, yours against the
 * backend's, and records where the two meet; one that says what the backend holds, written
 * another way, it leaves alone, and it is not listed (`keepWhatMeansTheSame`, `commands/pull.js`).
 * The pull itself is `app.base`'s step.
 */
function noBaseChanges(list, recordsNotPlaced, movedFrom = null) {
  const differ = list.filter(([s]) => s === 'M').map(([, p]) => p)
  const added = list.filter(([s]) => s === 'A').map(([, p]) => p)
  const lines = []
  if (added.length) lines.push(`${count(added.length, 'file')} only the backend has — the pull adds ${added.length === 1 ? 'it' : 'them'}.`)
  if (recordsNotPlaced) lines.push('Some records could not be placed in files — `npx uniweb pull` says which, and why.')
  return [
    {
      id: 'app.changes',
      state: 'attention',
      summary: movedFrom
        ? differ.length
          ? `The site's folder moved from ${movedFrom} since it last synced. ${count(differ.length, 'file')} here ${differ.length === 1 ? 'says' : 'say'} something else than the backend, and the next pull makes ${differ.length === 1 ? 'it a conflict' : 'each a conflict'} to settle, yours against the backend's.`
          : `The site's folder moved from ${movedFrom} since it last synced, and its files say what the backend holds: the next pull records where it is now, with nothing to settle.`
        : differ.length
          ? `This copy shares no history with the site's content on the backend — brought from another repository, most likely. ${count(differ.length, 'file')} here ${differ.length === 1 ? 'says' : 'say'} something else, and the first pull makes ${differ.length === 1 ? 'it a conflict' : 'each a conflict'} to settle, yours against the backend's.`
          : "This copy shares no history with the site's content on the backend, and its files say what the site holds: the first pull records where they meet, with nothing to settle.",
      files: differ,
      lines,
      detail: { source: 'pull', noBase: true, files: list.map(([s, p]) => ({ path: p, change: CHANGE[s] || s })) }
    }
  ]
}

/**
 * `app.foundation`: the local foundation against its registered version — what the next
 * push or publish does with it (`backend/foundation-bring-along.js`). For a foundation the site
 * names by catalog ref, what a publish delivers of it (`catalogFoundationCheck`).
 */
async function foundationCheck(siteDir, siteYml, client, siteState = null) {
  const fnd = foundationRef(siteYml)
  const { scope: fndScope, version: fndVersion } = splitFoundationRef(fnd)
  const local = resolveLocalFoundation(siteDir, siteYml)
  const name = (local && (await foundationScopedName(local.dir))) || fndScope
  if (!name) return null
  if (local?.dir) return localFoundationCheck(local, name, client)
  const latest = await client.readFoundationLatest(name)
  if (!latest?.latest_version) return null
  if (!fndVersion) return null
  const site = siteState ? (await Promise.resolve(siteState).catch(() => null))?.site : null
  return catalogFoundationCheck({
    named: fnd,
    latest: latest.latest_version,
    publishFoundations: site?.publish_foundations,
    live: site?.published ? site.last_published_foundation : null
  })
}

/**
 * `app.foundation` for a foundation in the project: what the next push or publish does with it,
 * weighed as they weigh it, against its own major (`registeredFor`). A newer major registered stops
 * nothing, since old majors stay open; a newer version of its own major stops both.
 *
 * @param {{ dir: string, version: string|null }} local
 * @param {string} name - its scoped name
 * @param {{ readFoundationLatest: Function, readFoundationMajor: Function }} client
 */
export async function localFoundationCheck(local, name, client) {
  const registered = await registeredFor(client, name, local.version)
  if (!registered) return null
  const { toPass, opens } = registered
  const order = compareSemverPrecedence(local.version, toPass.version)
  if (order === -1) {
    return {
      id: 'app.foundation',
      state: 'blocking',
      summary: `The registry holds foundation ${toPass.version}, newer than your ${local.version} — a push or publish stops until you pull that change, or pass --bump to release yours above it.`,
      blocks: ['push', 'publish']
    }
  }
  // A version a push releases as it stands must be three numbers: `register` refuses any other.
  // (A pull or `--bump`, above, replaces the version, and changed code under the registered one
  // goes out as the next, three numbers too.)
  if (local.version !== toPass.version && order !== 0 && !isFoundationVersion(local.version)) {
    return {
      id: 'app.foundation',
      state: 'blocking',
      summary: `The foundation's version, ${local.version}, is not three numbers: a push or publish stops until its package.json names one, major.minor.patch.`,
      blocks: ['push', 'publish']
    }
  }
  if (order === 1) {
    return {
      id: 'app.foundation',
      state: 'attention',
      summary: opens
        ? `The foundation's ${local.version} opens a new major: the next push or publish releases it, and other sites stay on theirs until they name ${parseSemver(local.version).major}.x.`
        : `The foundation's ${local.version} is not registered yet: the next push or publish releases it.`
    }
  }
  // The registered version itself (build metadata apart): its code decides.
  const dist = join(local.dir, 'dist')
  const digest = toPass.digest && existsSync(dist) ? computeFoundationDigest(dist) : null
  if (!digest) return null // not built, or the registry keeps no digest: nothing to compare
  if (digest === toPass.digest) return { id: 'app.foundation', state: 'ok', summary: 'The foundation matches its registered version.' }
  return { id: 'app.foundation', state: 'attention', summary: "The foundation's code changed since it was registered — the next push or publish releases it as the next version." }
}

/**
 * What status says of a foundation the site names by catalog ref, as a clone's is.
 *
 * ⭐ WHAT A PUBLISH DELIVERS IS THE BACKEND'S CHOICE, READ, NEVER WORKED OUT HERE
 * (`utils/delivered-foundation.js`). The site's status names that choice for each foundation the
 * backend's copy of the site names (`publish_foundations`): the newest version of the named major.
 * What status adds is why a newer version registered is not that choice, each reason from the rule
 * the choice follows: another major waits for `site.yml` to name it, and a version is delivered
 * once its code is stored. Where the
 * status names no choice (a backend that does not report one, or a version its copy of the site
 * doesn't name yet), status says what is registered and nothing more.
 *
 * @param {object} p
 * @param {string} p.named - the `@scope/name@version` site.yml names
 * @param {string|null} p.latest - the newest version registered, of any major
 * @param {Array<{ named: string, delivered: string }>|undefined} p.publishFoundations
 * @param {string|null|undefined} p.live - what the last publish delivered, while the site is live
 */
export function catalogFoundationCheck({ named, latest, publishFoundations, live }) {
  const version = (ref) => splitFoundationRef(ref).version
  const namedVersion = version(named)
  const choice = Array.isArray(publishFoundations) ? publishFoundations.find((f) => f?.named === named) : null
  const delivers = typeof choice?.delivered === 'string' ? version(choice.delivered) : null
  const liveVersion = live ? version(live) : null
  const check = (state, summary, lines = []) => ({
    id: 'app.foundation',
    state,
    summary,
    ...(lines.length ? { lines } : {}),
    detail: { named, delivers: choice?.delivered ?? null, live: live ?? null, latest: latest ?? null }
  })

  // No choice to read: what is registered, and nothing about what a publish does with it.
  if (!delivers) {
    return latest && latest !== namedVersion
      ? check('attention', `A newer version of the foundation (${latest}) is registered than the one the site names (${namedVersion}).`)
      : check('ok', `The site names the latest version of its foundation (${namedVersion}).`)
  }
  const why = deliveredClause(named, choice.delivered)
  const follows = why ? `A publish delivers ${delivers}, ${why}.` : null
  const moves = liveVersion && liveVersion !== delivers ? `The live site runs ${liveVersion} of the foundation; its next publish delivers ${delivers}.` : null
  const lines = [follows, moves].filter(Boolean)

  const n = parseSemver(namedVersion)
  const l = parseSemver(latest)
  if (n && l && compareSemverPrecedence(delivers, latest) === -1) {
    if (l.major > n.major) {
      return check('attention', `A newer major of the foundation (${latest}) is registered: the site moves to it only when site.yml names it.`, lines)
    }
    return check('attention', `A publish delivers ${latest} once its code is stored, and ${delivers} until then.`, lines)
  }
  if (moves) return check('attention', moves, follows ? [follows] : [])
  if (follows) return check('ok', follows)
  return check('ok', `The site names the latest version of its foundation (${namedVersion}).`)
}

/**
 * What moves a project to a newer Uniweb. `--yes` because an agent has no terminal to answer the
 * prompt, and the docs are why it can't wait: they describe the latest release.
 */
const LATEST_UPDATE = {
  step: 'update',
  latest: true,
  command: 'npx uniweb@latest update --yes',
  why: 'bring the project and its AGENTS.md up to date, since the docs describe the latest release — then build, and look at the pages'
}

/** `uniweb.version`: a newer Uniweb, named the same way for every release. */
async function versionCheck(siteDir, { offline }) {
  const runs = projectUniweb(siteDir)
  if (offline) return { checks: [{ id: 'uniweb.version', state: 'skipped', summary: `This project runs Uniweb ${runs}; npm was not asked (--offline).` }], proposals: [] }
  const latest = await getLatestVersion({ allowNetwork: true, timeoutMs: 2000, maxAgeMs: 60 * 60 * 1000 })
  if (!latest) return { checks: [{ id: 'uniweb.version', state: 'unknown', summary: `This project runs Uniweb ${runs}; npm did not answer, so a newer release is not known.` }], proposals: [] }
  if (!isBehind(runs, latest)) {
    return { checks: [{ id: 'uniweb.version', state: 'ok', summary: `Uniweb ${runs}, the latest.`, detail: { runs, latest } }], proposals: [] }
  }
  return {
    checks: [{ id: 'uniweb.version', state: 'attention', summary: `Uniweb ${latest} is out; this project runs ${runs}.`, detail: { runs, latest } }],
    proposals: [LATEST_UPDATE]
  }
}

// Doctor's findings `uniweb update` answers: the project's dependencies, or its AGENTS.md,
// behind the CLI it runs.
const UPDATE_FINDINGS = new Set(['deps-behind-cli', 'agents-md-missing', 'agents-md-unstamped', 'agents-md-outdated'])

/**
 * `health.doctor`: doctor's findings, read without printing them.
 *
 * ⚠️ doctor measures the project against the CLI that RUNS it. Run by a newer CLI than the
 * project's (`npx uniweb@latest status`), its dependency and AGENTS.md findings are against
 * that newer one — which the project's own `uniweb update` does not know — so the step that
 * answers them is the newer CLI's.
 */
async function doctorCheck(siteDir) {
  try {
    const { doctor } = await import('./doctor.js')
    const res = await doctor([], { quiet: true })
    const open = (res.issues || []).filter((i) => !i.fixed && (i.type === 'error' || i.type === 'warn'))
    if (!open.length) return { checks: [{ id: 'health.doctor', state: 'ok', summary: 'doctor: every check passes.' }], proposals: [] }
    const ids = [...new Set(open.map((i) => i.id).filter(Boolean))]
    const parts = [res.errors && count(res.errors, 'error'), res.warnings && count(res.warnings, 'warning')].filter(Boolean)
    const proposals = []
    if (open.some((i) => UPDATE_FINDINGS.has(i.id))) {
      const newer = isBehind(projectUniweb(siteDir), getCliVersion())
      proposals.push(
        newer
          ? LATEST_UPDATE
          : { step: 'update', command: 'npx uniweb update', why: "align the dependencies and AGENTS.md with this project's Uniweb" }
      )
    }
    const rest = open.filter((i) => !UPDATE_FINDINGS.has(i.id))
    if (rest.length) proposals.push({ step: 'doctor', command: 'npx uniweb doctor', why: `read its ${count(rest.length, 'finding')} — \`--fix\` repairs what it can` })
    return {
      checks: [
        {
          id: 'health.doctor',
          state: 'attention',
          summary: `doctor: ${parts.join(', ')}${ids.length ? ` (${ids.join(', ')})` : ''}.`,
          detail: { errors: res.errors, warnings: res.warnings, issues: open.map(({ id, type, message }) => ({ id: id ?? null, type, message })) }
        }
      ],
      proposals
    }
  } catch (err) {
    return { checks: [{ id: 'health.doctor', state: 'unknown', summary: `doctor did not finish: ${err.message}` }], proposals: [] }
  }
}

/**
 * `dev.server`: the site's dev server, confirmed by asking it — and the command that starts it
 * for this site. In a workspace with several, a bare `uniweb dev` starts the first one found
 * (`commands/dev.js`), which may not be this one.
 */
async function devCheck(siteDir, { offline, sites = [] }) {
  const root = findWorkspaceRoot(siteDir) || siteDir
  const mine = sites.find((s) => resolve(root, s.path) === resolve(siteDir))
  const first = sites[0]
  const command = sites.length > 1 && mine && first !== mine ? `npx uniweb dev ${mine.name}` : 'npx uniweb dev'
  const note = command === 'npx uniweb dev' ? '' : ` (a bare \`uniweb dev\` starts ${first.name})`
  if (offline) return { id: 'dev.server', state: 'skipped', summary: `The dev server was not asked (--offline); \`${command}\` starts it${note}.`, detail: { command } }
  try {
    const { runningDevServer } = await import('@uniweb/build/site')
    const running = await runningDevServer(siteDir, { timeout: 1000 })
    return running
      ? { id: 'dev.server', state: 'ok', summary: `The dev server is running at ${running.url}.`, detail: { url: running.url, command } }
      : { id: 'dev.server', state: 'skipped', summary: `The dev server is not running — \`${command}\` starts it${note}.`, detail: { command } }
  } catch (err) {
    return { id: 'dev.server', state: 'unknown', summary: `Could not ask the dev server: ${err.message}`, detail: { command } }
  }
}

// ─── the project ────────────────────────────────────────────────────────────

/**
 * The workspace, as its wiring says: the sites and foundations its globs hold, by the build's
 * classifier (`utils/discover.js`), and the globs themselves.
 *
 * ⛔ NO LAYOUT NAME. "Single", "segregated" and the rest are conventions — the globs and the
 * wiring are the truth — and a name guessed from folders is wrong where a workspace mixes them.
 */
async function workspaceFacts(root) {
  const [{ discoverSites, discoverFoundations }, { readWorkspaceConfig }, { isExtensionPackage }] = await Promise.all([
    import('../utils/discover.js'),
    import('../utils/config.js'),
    import('@uniweb/build')
  ])
  const [sites, packages, config] = await Promise.all([
    discoverSites(root),
    discoverFoundations(root),
    readWorkspaceConfig(root).catch(() => ({ packages: [] }))
  ])
  const extension = (f) => {
    try {
      return isExtensionPackage(join(root, f.path))
    } catch {
      return false
    }
  }
  return {
    root,
    patterns: Array.isArray(config.packages) ? config.packages : [],
    sites,
    foundations: packages.filter((f) => !extension(f)),
    extensions: packages.filter(extension)
  }
}

function workspaceLine(ws) {
  const { sites, foundations, extensions, patterns } = ws
  if (sites.length === 1 && foundations.length === 1 && !extensions.length) {
    return `One site and one foundation in this workspace: ${sites[0].path}/ and ${foundations[0].path}/.`
  }
  const parts = [count(sites.length, 'site'), count(foundations.length, 'foundation')]
  if (extensions.length) parts.push(count(extensions.length, 'extension'))
  const from = patterns.length ? `, from ${list(patterns)}` : ''
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)} in this workspace${from}.`
}

/**
 * ⭐ THE LIBRARY `cwd` IS IN, when it is one: a package of the workspace that is neither a site nor a
 * foundation, and that a foundation or an extension of the workspace bundles (`librariesOf`, the one
 * rule). With the foundations that bundle it and the sites each serves, which is what a change in it
 * reaches. Null for anything else, which `status` answers as before.
 */
async function libraryAround(cwd) {
  const root = findWorkspaceRoot(cwd)
  if (!root) return null
  let dir = resolve(cwd)
  while (!existsSync(join(dir, 'package.json')) && dir !== root && dirname(dir) !== dir) dir = dirname(dir)
  if (dir === resolve(root) || !existsSync(join(dir, 'package.json'))) return null
  if (await classifyPackage(dir)) return null
  const { librariesOf } = await import('@uniweb/build')
  let real = dir
  try {
    real = realpathSync(dir)
  } catch {
    // as it is
  }
  const ws = await workspaceFacts(root)
  const bundling = [
    ...ws.foundations.map((f) => ({ ...f, extension: false })),
    ...ws.extensions.map((f) => ({ ...f, extension: true }))
  ].filter((f) => librariesOf(resolve(root, f.path)).some((lib) => lib.dir === real))
  if (!bundling.length) return null
  let name = basename(dir)
  try {
    name = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name || name
  } catch {
    // named for its folder
  }
  const foundations = []
  for (const f of bundling) {
    const abs = resolve(root, f.path)
    const sites = []
    for (const site of ws.sites) {
      const siteDir = resolve(root, site.path)
      const yml = readSiteYml(siteDir)
      if (f.extension) {
        const exts = await extensionsOf(siteDir, yml, root)
        if (exts.some((e) => e.kind === 'local' && resolve(root, e.path) === abs)) sites.push(site.path)
      } else {
        const fnd = await foundationOf(siteDir, yml, root)
        if (fnd.kind === 'local' && fnd.abs === abs) sites.push(site.path)
      }
    }
    foundations.push({ name: f.name, path: f.path, extension: f.extension, sites })
  }
  return { root, path: relative(root, dir) || '.', name, foundations }
}

/** `status` in a library: what bundles it, and so what a change in it reaches. */
function libraryOverview(lib, { json }) {
  const { path, name, foundations } = lib
  const kinds = foundations.some((f) => f.extension) ? 'foundations and extensions' : 'foundations'
  const summary = `${name} — a library in ${path}/, bundled by ${count(foundations.length, foundations.some((f) => f.extension) ? 'package' : 'foundation')}`
  const sites = [...new Set(foundations.flatMap((f) => f.sites))]
  const reach =
    'A change here reaches each of those sites when its foundation next builds, and a hosted site when its foundation releases again (`uniweb publish` from the site).'
  if (json) {
    console.log(
      JSON.stringify({
        schema: STATUS_SCHEMA,
        uniweb: getCliVersion(),
        scope: 'library',
        summary,
        library: { name, path },
        foundations,
        sites,
        checks: [],
        next: []
      })
    )
    return { exitCode: 0 }
  }
  const out = ['', `${c.bold}${summary}${c.reset}`, '']
  for (const f of foundations) {
    const what = `${f.extension ? 'extension' : 'foundation'} ${f.name} (${f.path}/)`
    out.push(`  ${what} — ${f.sites.length ? `${f.sites.length === 1 ? 'site' : 'sites'} ${f.sites.join(', ')}` : 'no site in this workspace'}`)
  }
  out.push('', sites.length ? reach : `No site in this workspace uses those ${kinds} yet.`, '')
  console.log(out.join('\n'))
  return { exitCode: 0 }
}

/**
 * A site's foundation, as the build finds it — the one resolver (`detectFoundationType`), so
 * what status names is what the build would build. A catalog ref, which a build refuses, is
 * named as one.
 */
async function foundationOf(siteDir, siteYml, root) {
  const declared = siteYml?.foundation
  if (!declared) return { kind: 'none' }
  const name = typeof declared === 'string' ? declared : declared.ref || declared.name || declared.url || null
  const [{ detectFoundationType }, { parseCatalogRef }] = await Promise.all([import('@uniweb/build'), import('@uniweb/build/uwx')])
  if (parseCatalogRef(name)) return { kind: 'catalog', name, ref: name }
  try {
    const found = detectFoundationType(declared, siteDir)
    if (found.type === 'local') return { kind: 'local', name: found.name, path: relative(root, found.path) || '.', abs: resolve(found.path) }
    return { kind: 'url', name, url: found.url }
  } catch (err) {
    return { kind: 'unresolved', name, error: String(err?.message || err).split('\n')[0] }
  }
}

/** A site's extensions, each where it is found: a folder here, the catalog, or a URL. */
async function extensionsOf(siteDir, siteYml, root) {
  const declared = Array.isArray(siteYml?.extensions) ? siteYml.extensions : []
  if (!declared.length) return []
  const [{ findSiteExtension, extensionNameOf }, { parseCatalogRef }] = await Promise.all([import('@uniweb/build'), import('@uniweb/build/uwx')])
  return declared.map((entry) => {
    const value = entry && typeof entry === 'object' ? entry.url || entry.ref || entry.name : entry
    if (typeof value !== 'string' || !value) return { value: String(value), kind: 'unresolved' }
    if (parseCatalogRef(value)) return { value, kind: 'catalog' }
    if (/^https?:\/\//.test(value)) return { value, kind: 'url' }
    // A site-relative URL names an extension by its first segment; a bare name is that name.
    const name = value.startsWith('/') ? extensionNameOf(value, siteYml.base)?.name : value
    const dir = name ? findSiteExtension(name, siteDir) : null
    return dir ? { value, kind: 'local', name, path: relative(root, dir) || '.' } : { value, kind: 'unresolved', name: name ?? null }
  })
}

/**
 * `project.*`: where this site sits — the workspace's sites and foundations, the foundation it
 * is built with and what else uses it, its extensions, pages it takes from outside its folder,
 * and the languages it is written in. All from files: no request.
 */
async function projectChecks(siteDir, siteYml) {
  const inWorkspace = Boolean(findWorkspaceRoot(siteDir))
  const root = findWorkspaceRoot(siteDir) || siteDir
  const ws = await workspaceFacts(root)
  const checks = []
  checks.push({
    id: 'project.workspace',
    state: 'ok',
    summary: inWorkspace ? workspaceLine(ws) : 'This site is on its own, in no workspace.',
    detail: { patterns: ws.patterns, sites: ws.sites, foundations: ws.foundations, extensions: ws.extensions }
  })

  // ⭐ The foundation, and what a change to it reaches: every site that resolves to the same one.
  const fnd = await foundationOf(siteDir, siteYml, root)
  const here = resolve(siteDir)
  const sharedWith = []
  if (fnd.kind === 'local') {
    for (const s of ws.sites) {
      const dir = resolve(root, s.path)
      if (dir === here) continue
      const other = await foundationOf(dir, readSiteYml(dir), root)
      if (other.kind === 'local' && other.abs === fnd.abs) sharedWith.push(s.path)
    }
  }
  const extensions = await extensionsOf(siteDir, siteYml, root)
  let summary
  let state = 'ok'
  if (fnd.kind === 'local') {
    summary =
      `Foundation ${fnd.name}, in ${fnd.path}/ — its source is here` +
      (sharedWith.length
        ? `, and ${sharedWith.length === 1 ? 'another site uses' : `${sharedWith.length} other sites use`} it too: ${sharedWith.join(', ')} — a change to a section type changes ${sharedWith.length === 1 ? 'it' : 'them'} as well.`
        : ws.sites.length > 1 ? '; no other site here uses it.' : '.')
  } else if (fnd.kind === 'catalog') {
    summary = `Foundation ${fnd.ref}, from the catalog — its source is not in this workspace; work within the section types it offers.`
  } else if (fnd.kind === 'url') {
    summary = `Foundation loaded from ${fnd.url} — its source is not in this workspace; work within the section types it offers.`
  } else if (fnd.kind === 'unresolved') {
    state = 'attention'
    summary = `site.yml names the foundation \`${fnd.name}\`, which does not resolve: ${fnd.error}`
  } else {
    state = 'attention'
    summary = 'site.yml names no foundation.'
  }
  const extensionLines = extensions.map((e) =>
    e.kind === 'local'
      ? `Extension ${e.name}, in ${e.path}/ — its source is here.`
      : e.kind === 'catalog'
        ? `Extension ${e.value}, from the catalog — its source is not in this workspace.`
        : e.kind === 'url'
          ? `Extension loaded from ${e.value} — its source is not in this workspace.`
          : `Extension \`${e.value}\` names ${e.name ? `\`${e.name}\`, which no folder here holds` : 'nothing this site can find'}.`
  )
  if (extensions.some((e) => e.kind === 'unresolved')) state = 'attention'
  // And the libraries it bundles (`librariesOf`): a change in one reaches this site too.
  let libraries = []
  if (fnd.kind === 'local') {
    const { librariesOf } = await import('@uniweb/build')
    libraries = librariesOf(fnd.abs).map((lib) => ({ name: lib.name, path: relative(root, lib.dir) || '.' }))
  }
  const libraryLines = libraries.map((lib) => `Library ${lib.name}, in ${lib.path}/ — the foundation bundles it, so a change there reaches this site too.`)
  checks.push({
    id: 'project.foundation',
    state,
    summary,
    lines: [...extensionLines, ...libraryLines],
    detail: {
      kind: fnd.kind,
      name: fnd.name ?? null,
      path: fnd.path ?? null,
      url: fnd.url ?? null,
      editable: fnd.kind === 'local',
      sharedWith,
      extensions: extensions.map(({ value, kind, name, path }) => ({ value, kind, name: name ?? null, path: path ?? null })),
      libraries
    }
  })

  // ⭐ Pages from outside the site's folder (`paths:` mounts, by the build's own rule): a pull writes the
  // app's edits into each one this copy can merge, and holds them for any other (`writableMounts`,
  // `uwx/page-files.js`); one in its own repository is edited there.
  const { mountEntriesOf } = await import('@uniweb/build/site')
  const siteRepo = repoOf(siteDir)?.top ?? null
  const { writable, held, refused } = writableMounts(siteDir)
  const mounts = mountEntriesOf(siteYml?.paths).map(([segment, dir]) => {
    const abs = resolve(siteDir, String(dir))
    const exists = existsSync(abs)
    const top = exists ? repoOf(abs)?.top ?? null : null
    const repository = !exists ? null : !top ? 'none' : top === siteRepo ? 'same' : 'other'
    return { segment, dir: String(dir), exists, repository, writable: writable.includes(segment), held: held.some((h) => h.segment === segment) }
  })
  const mountLine = (m) =>
    !m.exists
      ? `pages/${m.segment} names ${m.dir}, which does not exist.`
      : m.held
        ? `pages/${m.segment} comes from ${m.dir}, which a pull cannot merge into — it holds the app's edits to those pages.`
        : m.repository === 'other'
          ? `pages/${m.segment} comes from ${m.dir}, its own git repository — a pull writes the app's edits there as commits, which you push there before this repository.`
          : `pages/${m.segment} comes from ${m.dir}, outside pages/ — a pull writes the app's edits into it.`
  checks.push(
    mounts.length
      ? {
          id: 'project.mounts',
          state: mounts.some((m) => !m.exists) || refused.length ? 'attention' : 'ok',
          summary: mounts.length === 1 ? mountLine(mounts[0]) : `${count(mounts.length, 'page folder')} come from outside pages/.`,
          lines: [...(mounts.length === 1 ? [] : mounts.map(mountLine)), ...refused.flatMap(refusedMountLines), ...held.flatMap(heldMountLines)],
          detail: { mounts }
        }
      : { id: 'project.mounts', state: 'skipped', summary: "All the site's pages are in its own folder.", quiet: true, detail: { mounts: [] } }
  )

  // The languages, by core's own rules: the one the files are written in, and the rest.
  const { normalizeLanguageList, resolveDefaultLocale, isWildcardLanguages } = await import('@uniweb/core/locale-config')
  const source = resolveDefaultLocale(siteYml || {})
  const wildcard = isWildcardLanguages(siteYml?.languages)
  const translations = normalizeLanguageList(siteYml?.languages).filter((code) => code !== source && code !== '*')
  checks.push(
    translations.length || wildcard
      ? {
          id: 'project.languages',
          state: 'ok',
          summary:
            `Written in ${source}, and translated into ${wildcard ? 'every language in locales/' : translations.join(', ')} — ` +
            `a text you change in ${source} needs translating again.`,
          // `i18n sync` reads the pages and the records from their files, so no build comes first.
          lines: ['After a change: `npx uniweb i18n sync`, and `npx uniweb i18n status` lists what is left.'],
          detail: { source, translations, wildcard }
        }
      : { id: 'project.languages', state: 'ok', summary: `One language: ${source}.`, detail: { source, translations: [], wildcard: false } }
  )
  return { checks, ws }
}

// ─── where the site is hosted ───────────────────────────────────────────────

/** A host adapter's name as people know it (`S3 + CloudFront`), or its id. */
async function hostTitle(host) {
  try {
    const { getAdapter } = await import('@uniweb/build/hosts')
    return getAdapter(host)?.display?.title || host
  } catch {
    return host
  }
}

/**
 * The CI workflow `uniweb add ci` writes for `host`, when it deploys this site: its file,
 * and the branches whose pushes run it. A workspace with several sites deploys one per
 * workflow, which names that site's build output.
 */
function ciWorkflow(repo, host) {
  const rel = `.github/workflows/deploy-${host}.yml`
  let text
  try {
    text = readFileSync(join(repo.top, rel), 'utf8')
  } catch {
    return null
  }
  if (repo.path !== '.' && !text.includes(`${repo.path}/dist`)) return null
  let branches = []
  try {
    const doc = yaml.load(text)
    branches = (doc?.on ?? doc?.[true])?.push?.branches ?? []
  } catch {
    // unreadable: the branches are not known
  }
  return { file: rel, branches: Array.isArray(branches) && branches.length ? branches.map(String) : [] }
}

/** The commits since `sha` that changed the site's files — null when this branch does not hold `sha`. */
function siteCommitsSince(repo, sha, siteDir) {
  try {
    if (!isAncestor(repo, sha)) return null
    const roots = sentRoots(siteDir).map((r) => posix.normalize(`${repo.prefix}${r}`))
    const out = execFileSync('git', ['rev-list', '--count', `${sha}..HEAD`, '--', ...roots], {
      cwd: repo.top,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return Number(out.trim())
  } catch {
    return null
  }
}

/**
 * `hosting.deploys`: where else the site is deployed — `deploy.yml`'s targets on hosts that
 * are not a backend — each by CI on every push, or by hand, and how far behind a
 * hand-deployed one is.
 *
 * ⛔ FROM THIS COPY'S FILES ONLY. A host's own state is not asked, and a receipt
 * (`deploys:`) says what this copy deployed — never what another copy, or a CI run, did.
 */
async function deployChecks(siteDir) {
  let deployYml
  try {
    const { loadDeployYml } = await import('@uniweb/build/site')
    deployYml = await loadDeployYml(siteDir)
  } catch (err) {
    return { checks: [{ id: 'hosting.deploys', state: 'unknown', summary: `deploy.yml could not be read: ${err.message}` }], proposals: [], targets: [] }
  }
  const all = deployYml?.targets && typeof deployYml.targets === 'object' ? deployYml.targets : {}
  const names = Object.keys(all)
  const defaultName = deployYml?.default ?? (names.length === 1 ? names[0] : null)
  const elsewhere = Object.entries(all).filter(([, t]) => t && typeof t === 'object' && t.host && t.host !== 'uniweb')
  if (!elsewhere.length) {
    return { checks: [{ id: 'hosting.deploys', state: 'skipped', summary: 'Deployed to no host but a backend.', quiet: true }], proposals: [], targets: [] }
  }
  const repo = repoOf(siteDir)
  const proposals = []
  const targets = []
  const lines = []
  let attention = false
  for (const [name, t] of elsewhere) {
    const title = await hostTitle(t.host)
    const ci = repo?.head ? ciWorkflow(repo, t.host) : null
    const receipt = deployYml.deploys?.[name] || null
    const retired = !receipt && deployYml.lastDeploy?.[name] ? deployYml.lastDeploy[name] : null
    const behind = receipt?.git?.sha && repo?.head ? siteCommitsSince(repo, receipt.git.sha, siteDir) : null
    const when = receipt?.at ? sinceLabel(receipt.at, Date.now()) : null
    let how
    if (ci) {
      how = `deployed by CI on every push${ci.branches.length ? ` to ${ci.branches.join(' or ')}` : ''} (${ci.file})`
    } else if (receipt) {
      how =
        `deployed by hand, last ${when ?? 'at an unknown time'}${receipt.url ? ` to ${receipt.url}` : ''}` +
        (behind > 0 ? ` — the site changed in ${count(behind, 'commit')} since` : behind === 0 ? ', and the site has not changed since' : '')
      if (behind > 0) {
        attention = true
        proposals.push({ step: 'deploy', command: `npx uniweb deploy --target ${name}`, why: `update ${title}, ${count(behind, 'commit')} behind`, ask: true })
      }
    } else if (retired) {
      attention = true
      how = `its last deploy (${String(retired.at ?? '').slice(0, 10) || 'undated'}) is under \`lastDeploy:\`, which nothing reads — \`npx uniweb doctor --fix deploy-yml-retired-key\` moves it`
    } else {
      how = 'never deployed from this copy'
    }
    lines.push(`${title} — target \`${name}\`${name === defaultName ? ', the one a bare `uniweb deploy` uses' : ''}: ${how}`)
    targets.push({
      name,
      host: t.host,
      title,
      default: name === defaultName,
      deployed: Boolean(ci || receipt || retired),
      ci: ci ? { file: ci.file, branches: ci.branches } : null,
      last: receipt ? { at: receipt.at ?? null, sha: receipt.git?.sha ?? null, url: receipt.url ?? null } : null,
      behind,
      ...(retired ? { retired: true } : {})
    })
  }
  // ⭐ A TARGET IS A DESTINATION, NOT A DEPLOY. Only CI or a receipt says the site went there;
  // a target with neither is named as what it is. ⛔ Until 2026-10-26 every target was "Also
  // deployed to", and the status opened with it — on a project copied from a repository whose
  // CI deployed it, after the site had moved to Uniweb Cloud.
  const deployed = targets.filter((t) => t.deployed)
  const never = targets.filter((t) => !t.deployed)
  const parts = []
  if (deployed.length) parts.push(`Also deployed to ${deployed.map((t) => t.title).join(' and ')}.`)
  if (never.length) {
    parts.push(`deploy.yml names ${never.map((t) => t.title).join(' and ')}, never deployed from this copy.`)
    attention = true
    lines.push(
      'A target never deployed from here is a host the site has not gone to yet, or one it left — when it left, remove the target from deploy.yml, and `default:` when it names it.'
    )
  }
  return {
    checks: [
      {
        id: 'hosting.deploys',
        state: attention ? 'attention' : 'ok',
        summary: parts.join(' '),
        lines,
        detail: { targets }
      }
    ],
    proposals,
    targets
  }
}

/**
 * `hosting.workflows`: GitHub Actions workflows between this site and the top of its
 * repository — a project's own `.github/workflows` — which GitHub never runs: it runs the
 * repository's top-level workflows alone, so these are files, not CI.
 *
 * ⭐ A project copied into another repository brings its `.github/` along (`uniweb add ci`
 * writes one). Measured 2026-10-26 on a repository of client projects: a site that had moved to
 * Uniweb Cloud still carried the GitHub Pages workflow that used to deploy it.
 */
function workflowsCheck(siteDir) {
  const repo = repoOf(siteDir)
  if (!repo) return null
  const found = []
  for (let d = siteDir; d !== repo.top && d.startsWith(repo.top + sep); d = dirname(d)) {
    const dir = join(d, '.github', 'workflows')
    let names
    try {
      names = readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))
    } catch {
      continue
    }
    for (const n of names.sort()) found.push(relative(siteDir, join(dir, n)))
  }
  if (!found.length) return { id: 'hosting.workflows', state: 'ok', summary: 'No workflow here that GitHub would not run.', quiet: true }
  const n = found.length
  return {
    id: 'hosting.workflows',
    state: 'attention',
    summary: `${count(n, 'workflow')} here never ${n === 1 ? 'runs' : 'run'}: GitHub runs workflows only from the top of the repository, ${relative(siteDir, join(repo.top, '.github', 'workflows'))}.`,
    files: found,
    lines: ['Most likely left from the repository this project came from. When the site no longer deploys that way, the folder can go — ask the person first.']
  }
}

const list = (names) => names.map((n) => `\`${n}\``).join(', ')

/**
 * Asked for, and never among what a publish reports delivering (`last_published_services`):
 * a host loads Google's tag, so nothing answers at an address and nothing is sold; and `x` and
 * `meta` reach the host in the site's credentials map, which that list never names [backend,
 * 2026-11-03]. By that comparison each would read "not live yet" for ever, and send an agent back
 * to publish. A row changed since the last publish still says so, as `draft_dirty`.
 */
const NOT_REPORTED_AS_LIVE = new Set(['google', ...AD_PLATFORMS])

/**
 * `app.services`: what `site.yml` asks for, beside what the backend holds — the request it
 * stored, and what the last publish delivered (`last_published_services`). Comparing the
 * file with those is how to tell it is stale, by the backend's own contract.
 *
 * ⛔ A request is never said as what the site has: what is live is the backend's to say.
 *
 * And `hosting.blueprint` after it, for a site whose backend has started: a changed
 * `blueprint.yml` no longer reaches that backend (`backend/blueprint-reach.js`).
 */
async function servicesCheck({ siteDir, siteYml, site }) {
  const { readServicesRequest } = await import('@uniweb/build/uwx')
  const { foundationSupports, serviceNotes } = await import('../backend/service-request.js')
  // ⚠️ Two shapes, as the backend sends them (measured 2026-10-26 on uniweb.app): the stored
  // request is rows (`{ name, enabled? }`), what the last publish delivered is names. A reader
  // of rows alone reads every live service as none.
  const on = (entries) =>
    (Array.isArray(entries) ? entries : [])
      .map((e) => (typeof e === 'string' ? e : e && typeof e.name === 'string' && e.enabled !== false ? e.name : null))
      .filter(Boolean)
  const asks = readServicesRequest(siteYml.services) || []
  const asked = on(asks)
  const lines = serviceNotes({ siteYml, supports: await foundationSupports(siteDir, siteYml) })
  const proposals = []
  if (!site) {
    return {
      checks: [
        {
          id: 'app.services',
          state: lines.length ? 'attention' : 'ok',
          summary: asked.length ? `site.yml asks for ${list(asked)}.` : 'site.yml asks for no services.',
          lines,
          detail: { asked, requested: null, live: null }
        }
      ],
      proposals
    }
  }
  const live = on(site.last_published_services)
  const requested = on(site.services)
  const waiting = requested.filter((n) => !live.includes(n) && !NOT_REPORTED_AS_LIVE.has(n))
  if (waiting.length && site.published) {
    lines.push(`Requested, not live yet: ${list(waiting)} — publishing makes ${waiting.length === 1 ? 'it' : 'them'} live, and may ask for payment.`)
    proposals.push({ step: 'publish', command: 'npx uniweb publish', why: 'make those changes live — the person decides', ask: true })
  }
  const unsent = asked.filter((n) => !requested.includes(n))
  if (unsent.length) lines.push(`site.yml asks for ${list(unsent)}, which the backend does not hold yet — the next push sends the request.`)
  const offHere = asks.filter((a) => a.enabled === false && live.includes(a.name)).map((a) => a.name)
  if (offHere.length) {
    lines.push(`site.yml turns off ${list(offHere)}, which the live site has — a request the owner settles; a paid service stays on until its subscription changes.`)
  }
  // `hosting.blueprint`: once the site's backend has started, a changed blueprint.yml no longer reaches it.
  const blueprint = await blueprintCheck({ siteDir, status: site })
  return {
    checks: [
      {
        id: 'app.services',
        state: lines.length ? 'attention' : 'ok',
        summary: live.length ? `Services on the live site: ${list(live)}.` : site.published ? 'No services on the live site.' : 'No services live — the site is not.',
        lines,
        detail: { asked, requested, live }
      },
      ...(blueprint ? [blueprint] : [])
    ],
    proposals
  }
}

/** What the site is, in one line: where it is synced, and where it is live. */
function summaryLine({ name, synced, live, targets, origin }) {
  const parts = [synced.length ? `synced with ${synced.join(' and ')}` : 'not synced with a backend']
  if (live?.published) parts.push(`live on ${cloudName(origin)}${live.url ? ` at ${live.url}` : ''}`)
  else if (live) parts.push(`not live on ${cloudName(origin)} yet`)
  const deployed = targets.filter((t) => t.deployed)
  if (deployed.length) parts.push(`${live?.published ? 'also deployed' : 'deployed'} to ${deployed.map((t) => t.title).join(' and ')}`)
  else if (!synced.length) parts.push('not hosted anywhere yet')
  return `${name} — ${parts.join(' · ')}`
}

// ─── the command ────────────────────────────────────────────────────────────

const GROUPS = [
  ['project', 'Project'],
  ['git', 'Git'],
  ['app', 'App'],
  ['hosting', 'Hosting'],
  ['promote', 'Promote'],
  ['uniweb', 'Uniweb'],
  ['health', 'Health'],
  ['dev', 'Dev server']
]

// Where a check is shown: where the site is live, and what it serves, are its hosting —
// `app.live` and `app.services` kept their ids, which the document had before the group.
const groupOf = (id) => (id === 'app.live' || id === 'app.services' || id.startsWith('hosting.') ? 'hosting' : id.split('.')[0])

const ICON = {
  ok: `${c.green}✓${c.reset}`,
  attention: `${c.cyan}→${c.reset}`,
  blocking: `${c.red}✗${c.reset}`,
  unknown: `${c.yellow}?${c.reset}`,
  skipped: `${c.dim}·${c.reset}`
}

function render({ summary, backend, checks, next, neverShipped }) {
  const out = ['']
  out.push(`${c.bold}${summary}${c.reset}`)
  for (const [prefix, title] of GROUPS) {
    const group = checks.filter((k) => groupOf(k.id) === prefix && !(k.quiet && (k.state === 'ok' || k.state === 'skipped')))
    if (!group.length) continue
    out.push('')
    out.push(prefix === 'app' ? `${c.bold}${title}${c.reset} ${c.dim}— ${backend.origin}${c.reset}` : `${c.bold}${title}${c.reset}`)
    for (const k of group) {
      out.push(`  ${ICON[k.state]} ${k.state === 'skipped' ? `${c.dim}${k.summary}${c.reset}` : k.summary}`)
      const files = k.files || []
      for (const f of files.slice(0, 12)) out.push(`      ${c.dim}${f}${c.reset}`)
      if (files.length > 12) out.push(`      ${c.dim}… and ${files.length - 12} more${c.reset}`)
      for (const l of k.lines || []) out.push(`      ${c.dim}${l}${c.reset}`)
    }
  }
  out.push('')
  if (!next.length) {
    out.push(`${ICON.ok} ${c.bold}Nothing to do.${c.reset}`)
  } else {
    out.push(`${c.bold}Next${c.reset}`)
    next.forEach((s, i) => {
      const ask = s.ask ? `${c.yellow}ask the person first —${c.reset} ` : ''
      if (s.command) {
        out.push(`  ${i + 1}. ${c.cyan}${s.command}${c.reset}`)
        out.push(`     ${ask}${c.dim}${s.why}${c.reset}`)
      } else {
        out.push(`  ${i + 1}. ${ask}${s.why}`)
      }
    })
  }
  if (neverShipped) {
    out.push('')
    out.push(`First time shipping this project? ${c.cyan}npx uniweb guide ship${c.reset}`)
  }
  const unknown = checks.filter((k) => k.state === 'unknown').map((k) => k.id)
  if (unknown.length) {
    out.push('')
    out.push(`${c.dim}Not known: ${unknown.join(', ')} — see above.${c.reset}`)
  }
  out.push('')
  return out.join('\n')
}

/**
 * At a workspace with several sites: what each one is — synced where, deployed where, built
 * with which foundation, with pages from where, in how many languages — from its files alone,
 * and the way to one site's checks. Nothing is asked of a backend: what changed in the app is
 * a site's question.
 */
async function workspaceOverview(root, { json }) {
  const ws = await workspaceFacts(root)
  const { mountEntriesOf } = await import('@uniweb/build/site')
  const { normalizeLanguageList } = await import('@uniweb/core/locale-config')
  const sites = []
  for (const s of ws.sites) {
    const dir = resolve(root, s.path)
    const yml = readSiteYml(dir)
    const synced = listSyncedBackends(dir).filter((o) => readBackendState(dir, o).site?.uuid)
    const { targets } = await deployChecks(dir)
    const fnd = await foundationOf(dir, yml, root)
    const siteRepo = repoOf(dir)?.top ?? null
    const mounts = mountEntriesOf(yml.paths).map(([segment, d]) => {
      const abs = resolve(dir, String(d))
      const top = existsSync(abs) ? repoOf(abs)?.top ?? null : null
      return { segment, dir: String(d), repository: !existsSync(abs) ? null : !top ? 'none' : top === siteRepo ? 'same' : 'other' }
    })
    const languages = normalizeLanguageList(yml.languages)
    const parts = [synced.length ? `synced with ${synced.join(' and ')}` : 'not synced']
    const deployed = targets.filter((t) => t.deployed)
    if (deployed.length) parts.push(`deployed to ${deployed.map((t) => t.title).join(' and ')}`)
    parts.push(
      fnd.kind === 'local'
        ? `foundation ${fnd.name}`
        : fnd.kind === 'catalog' || fnd.kind === 'url'
          ? `foundation ${fnd.name}, not in this workspace`
          : `foundation ${fnd.name ? `\`${fnd.name}\`, unresolved` : 'not named'}`
    )
    for (const m of mounts) parts.push(`pages/${m.segment} from ${m.dir}${m.repository === 'other' ? ', its own repository' : ''}`)
    if (languages.length > 1) parts.push(`${languages.length} languages`)
    sites.push({
      path: s.path,
      name: s.name,
      summary: `${s.path} — ${parts.join(' · ')}`,
      synced,
      deploys: targets.map(({ name, host, title, default: isDefault, deployed: was, ci }) => ({ name, host, title, default: isDefault, deployed: was, ci })),
      foundation: { kind: fnd.kind, name: fnd.name ?? null, path: fnd.path ?? null },
      mounts,
      languages
    })
  }
  // The repository the workspace is in, as far as this machine knows — no remote is asked.
  const repo = repoOf(root)
  let git = null
  if (repo?.head) {
    let uncommitted = 0
    try {
      uncommitted = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split('\n')
        .filter(Boolean).length
    } catch {
      uncommitted = 0
    }
    git = { uncommitted, ...(aheadBehind(root) || {}), upstream: upstreamOf(root)?.tracking ?? null }
  }
  const summary = `${basename(root)} — ${workspaceLine(ws).replace(/\.$/, '')}`
  const first = ws.sites[0]
  if (json) {
    console.log(
      JSON.stringify({
        schema: STATUS_SCHEMA,
        uniweb: getCliVersion(),
        scope: 'workspace',
        summary,
        workspace: { patterns: ws.patterns, sites: ws.sites, foundations: ws.foundations, extensions: ws.extensions },
        sites,
        git,
        checks: [],
        next: [{ command: null, why: "run `npx uniweb status` in a site's folder for its checks — what changed in the app, in git, and where it is hosted", ask: false }]
      })
    )
    return { exitCode: 0 }
  }
  const out = ['', `${c.bold}${summary}${c.reset}`, '']
  for (const s of sites) out.push(`  ${s.summary}`)
  if (git) {
    const said = [git.uncommitted ? `${count(git.uncommitted, 'file')} not committed` : 'all committed']
    if (git.upstream) said.push(git.ahead || git.behind ? `${git.ahead} ahead of, ${git.behind} behind ${git.upstream} as of the last fetch` : `level with ${git.upstream} as of the last fetch`)
    out.push('', `${c.dim}Git: ${said.join(' · ')}${c.reset}`)
  }
  out.push('', `A bare \`uniweb dev\` starts ${first.name}. For one site's checks — what changed in the app, in git, and where it is hosted — run status in its folder, for example:`)
  out.push(`  ${c.cyan}cd ${first.path} && npx uniweb status${c.reset}`, '')
  console.log(out.join('\n'))
  return { exitCode: 0 }
}

export async function status(args = []) {
  // See utils/flag-guard.js — an unrecognized flag is invisible to a literal scan.
  // Straight to stderr: this is a usage error, so it must not be mistaken for the
  // status document even under --json.
  const badFlag = checkFlags('status', args)
  if (badFlag) {
    console.error(`${c.red}✗${c.reset} ${badFlag.message}`)
    return { exitCode: 2 }
  }
  const json = args.includes('--json')
  const offline = args.includes('--offline')

  // In a library, what bundles it: its foundations and their sites.
  const library = await libraryAround(process.cwd())
  if (library) return libraryOverview(library, { json })

  const found = await findSite(process.cwd())
  if (!found.siteDir) {
    // ⭐ A WORKSPACE OF SEVERAL SITES IS ANSWERED, not refused: what each one is, from its
    // files, and the way to one site's checks.
    if (found.several?.length) return workspaceOverview(found.root, { json })
    if (json) console.log(JSON.stringify({ schema: STATUS_SCHEMA, scope: null, error: 'no-site' }))
    else if (!findWorkspaceRoot(process.cwd()) && existsSync(join(process.cwd(), 'package.json'))) {
      // A package in no workspace's folder: a library beside the workspace, say, whose workspace
      // can't be found from here, since it is listed there and points nowhere back.
      console.error(`${c.red}✗${c.reset} No Uniweb site here, and no workspace above this folder.`)
      console.error(
        `  For a library beside a workspace, run status in that workspace: a site's status names the libraries its foundation bundles.`
      )
    } else console.error(`${c.red}✗${c.reset} No Uniweb site here. Run status from a site, or a project with one site.`)
    return { exitCode: 2 }
  }
  const siteDir = found.siteDir
  const siteYml = readSiteYml(siteDir)
  const origin = resolveBackendOrigin()

  // ⭐ Under --json, stdout carries the document and nothing else: whatever a check's
  // helpers say on the way goes to stderr.
  const saved = { log: console.log, info: console.info, warn: console.warn }
  if (json) console.log = console.info = console.warn = (...a) => console.error(...a)
  let project, git, mounted, app, version, health, dev, deploys, services
  try {
    const mounts = await mountedRepositories(siteDir)
    ;[project, git, mounted] = await Promise.all([
      projectChecks(siteDir, siteYml),
      gitChecks(siteDir, { offline, origin, mounts }),
      mountChecks(mounts, { offline })
    ])
    ;[app, version, health, dev, deploys] = await Promise.all([
      appChecks(siteDir, siteYml, { offline, args, git }),
      versionCheck(siteDir, { offline }),
      doctorCheck(siteDir),
      devCheck(siteDir, { offline, sites: project.ws.sites }),
      deployChecks(siteDir)
    ])
    services = await servicesCheck({ siteDir, siteYml, site: app.site })
  } finally {
    Object.assign(console, saved)
  }
  const workflows = workflowsCheck(siteDir)
  const checks = [
    ...project.checks,
    ...git.checks,
    ...mounted.checks,
    ...app.checks,
    ...deploys.checks,
    ...(workflows ? [workflows] : []),
    ...services.checks,
    ...version.checks,
    ...health.checks,
    dev
  ]
  const next = planNext([...git.proposals, ...mounted.proposals, ...app.proposals, ...deploys.proposals, ...services.proposals, ...version.proposals, ...health.proposals])

  const root = findWorkspaceRoot(siteDir) || siteDir
  const site = relative(root, siteDir) || '.'
  // What the site is, before what to do about it: the backends it is synced with — every one
  // this copy holds a site on, custom servers included — and where it is live.
  const synced = listSyncedBackends(siteDir).filter((o) => readBackendState(siteDir, o).site?.uuid)
  const summary = summaryLine({
    name: typeof siteYml.name === 'string' && siteYml.name ? siteYml.name : site === '.' ? 'This site' : site,
    synced,
    live: checks.find((k) => k.id === 'app.live')?.detail ?? null,
    targets: deploys.targets,
    origin: app.backend.origin
  })
  if (json) {
    console.log(
      JSON.stringify({
        schema: STATUS_SCHEMA,
        uniweb: getCliVersion(),
        scope: 'site',
        summary,
        site,
        backend: app.backend.origin,
        workspace: app.backend.workspace,
        synced,
        offline,
        checks: checks.map(({ quiet, id, state, summary, blocks = [], ...rest }) => ({ id, state, summary, blocks, ...rest })),
        next
      })
    )
    return { exitCode: 0 }
  }
  // Nowhere yet: no site on a backend and no deploy on a host.
  const neverShipped = !synced.length && !deploys.targets.some((t) => t.deployed)
  console.log(render({ summary, backend: app.backend, checks, next, neverShipped }))
  return { exitCode: 0 }
}

export default status

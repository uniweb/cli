/**
 * uniweb clone <site-uuid> — materialize a backend site as a local file project.
 *
 * The "git clone" of the site-content remote model (see
 * the site-content remote model): the backend is the remote, a
 * file project is a working clone. `clone` is the create-side sibling of
 * `uniweb pull`/`uniweb push` — it bootstraps a brand-new project from a site that
 * already lives in the backend (typically authored in the visual app).
 *
 * What it does, and a key constraint: clone runs from a GLOBAL install before any
 * project exists, so it must NOT statically import `@uniweb/build` (that would crash
 * `npx uniweb clone`, same reason utils/workspace.js loads the classifier lazily).
 * So clone does the minimum itself and delegates the heavy lifting:
 *
 *   1. read the site-content document via the backend client — pull the `foundation`
 *      ref out of that one document (no `@uniweb/build` needed for a read);
 *   2. scaffold the HARNESS — a full Vite site package whose foundation is
 *      REFERENCED (runtime-loaded), no local foundation sibling (scaffoldSite with
 *      foundationRef and no foundationPath) + AGENTS.md + deps pinned to this CLI's
 *      version matrix; placement reuses create (new workspace / in-place) and add's
 *      resolver (into an existing workspace, any shape);
 *   3. seed the site's identity on that backend — its section of `sync.json` (plain
 *      JSON, written with no dependencies).
 *      The folder is pulled by this same uuid, so there is no separate folder uuid to
 *      seed;
 *   4. install, then delegate the projection to the project-local `uniweb pull` (which
 *      resolves the now-installed project-local `@uniweb/build`; clone forwards
 *      `--no-records` to it when set).
 *
 * Sites are private — authenticate with `uniweb login` first; the session carries
 * identity + the backend origin. There is no `--foundation` flag: the site carries
 * its foundation ref and clone honors it verbatim (switching a site's foundation is a
 * deliberate, high-risk operation, never a clone convenience).
 *
 * Usage:
 *   uniweb login
 *   uniweb clone <site-uuid> [name|.]    New workspace (or `.` in-place / a site in
 *                                        the current workspace when run inside one)
 *   uniweb clone <uuid> --path sites     A parent folder: the site in sites/<name>, or in
 *                                        sites/ itself with no name
 *   uniweb clone <uuid> --project docs   Co-located docs/site
 *   uniweb clone <uuid> --no-records Pull pages only; skip records
 *   uniweb clone <uuid> --no-git     Do not start a git repository for the new project
 *   uniweb clone <uuid> --org @org       Work in @org for this clone, instead of the
 *                                        workspace chosen at `uniweb login`. A site in
 *                                        another workspace stops it.
 *
 * Backend: via BackendClient (the site-content pull lane). Origin from
 *   UNIWEB_SERVER  >  the local default (internal dev overrides;
 *   not the user-facing path — `uniweb login` determines the origin).
 * Auth:  UNIWEB_TOKEN  >  the stored session  >  `uniweb login`. No `--token` (retired
 *   from the backend commands 2026-09-21).
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve, basename, dirname } from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'
import { scaffoldWorkspace, scaffoldSite } from '../utils/scaffold.js'
import { resolvePlacement, projectConflictLines, SITE_KIND } from '../utils/placement.js'
import { findWorkspaceRoot } from '../utils/workspace.js'
import { registerWorkspacePackage } from '../utils/config.js'
import { detectWorkspacePm, installCmd } from '../utils/pm.js'
import { BackendClient, describeRequestError, refusalDetail } from '../backend/client.js'
import { resolveWorkspace } from '../backend/workspace.js'
import { isNonInteractive, getCliPrefix } from '../utils/interactive.js'
import { extractFoundationRef } from '../utils/site-content-refs.js'
import { readUwxDocuments } from '../utils/uwx-read.js'
import { checkFlags } from '../utils/flag-guard.js'
import { positionalsOf } from '../utils/args.js'
import { repoOf, writeSyncPoint, SYNC_TRAILER, SITE_TRAILER } from '../utils/sync-point.js'

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[36m',
  cyan: '\x1b[36m'
}
const log = console.log
const success = (m) => log(`${colors.green}✓${colors.reset} ${m}`)
const error = (m) => console.error(`${colors.red}✗${colors.reset} ${m}`)
const info = (m) => log(`${colors.blue}→${colors.reset} ${m}`)
const note = (m) => log(`  ${colors.dim}${m}${colors.reset}`)

// The flags whose value is the token after them, so that value is never the uuid or the name.
const VALUED = ['--path', '--project', '--org']

function flagValue(args, name) {
  const eq = args.find((a) => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const i = args.indexOf(name)
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith('-'))
    return args[i + 1]
  return null
}

function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

// The data schema a site's own document names (`$schema`, as the push writes it).
const SITE_MODEL = '@uniweb/site-content'

// Tolerant single-entity document extraction (mirrors pull.js; duplicated rather
// than imported because pull.js statically imports @uniweb/build).
export function extractDocument(payload) {
  if (!payload || typeof payload !== 'object') return null
  if (payload.$schema || payload.$uuid || payload.$id || payload.info) return payload
  return payload.document || payload.entity || null
}

// Unwrap a possibly-localized scalar (a `{ <locale>: value }` map) to a plain string.
function unwrapScalar(v) {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object') {
    const first = Object.values(v).find((x) => typeof x === 'string')
    if (first) return first
  }
  return null
}

/**
 * Read the seeds clone needs out of a site-content `$`-document:
 *  - foundationRef: the `foundation` ref (a URL or our `@ns/name@ver`) — written
 *    verbatim into site.yml so the runtime loads it as a federated module;
 *  - name: a display name for the new project.
 *
 * No folder uuid is read: the site holds one identity (its site-content uuid), and
 * the folder is pulled by that same uuid — the framework never holds a folder uuid.
 */
export function extractCloneSeeds(document) {
  const info = document?.info || {}
  return {
    foundationRef: extractFoundationRef(info, document),
    name: unwrapScalar(info.name) ?? unwrapScalar(document?.name) ?? null
  }
}

// Seed `sync.json` with the identity this clone was pulled by.
//
// ⛔ **Dependency-free on purpose, and this has bitten before.** `clone` runs BEFORE
// `pnpm install`, so `@uniweb/build`'s store is not on disk yet. The previous version
// of this recorded the scope through a lazy `import('@uniweb/build/uwx')` whose
// failure branch returned null and wrote NOTHING — so a fresh clone recorded nothing
// essentially always, and the next command stopped dead complaining about a backend
// the user had named on the command line. Measured by the backend lane 2026-09-18:
// 0.48.5 recorded it, 0.57.0 did not.
//
// ⭐ JSON needs no parser, which is most of why the store is JSON rather than YAML —
// `site.yml`'s equivalent needed a hand-rolled dependency-free WRITER for exactly
// this. The store stays the one writer everywhere else; this seeds a fresh file.
// `test/clone.test.js` covers it end to end with `skipInstall: true`.
function seedSyncJson(siteDir, origin, uuid) {
  const file = join(siteDir, 'sync.json')
  let doc = { version: 1, backends: {} }
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.backends && typeof parsed.backends === 'object') doc = parsed
    } catch {
      /* unreadable — a fresh clone's file is ours to write */
    }
  }
  const key = new URL(origin).origin
  // ⛔ No workspace: a command works in the one chosen with the login, and the clone
  // does not know which workspace OWNS the site — it may read it from a parent.
  doc.backends[key] = {
    ...(doc.backends[key] || {}),
    site: { ...(doc.backends[key]?.site || {}), uuid }
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(doc, null, 2) + '\n')
}

/**
 * Start the new project's history at a sync point — the site as the backend has it.
 *
 * ⭐ Like `uniweb create`, a clone puts its project under git unless a repository already
 * holds it — one it is inside, in a folder that repository does not ignore (`repoOf`); and
 * its first commit holds the site as the backend has it, marked so a pull merges from it
 * (`utils/sync-point.js`). Inside a repository with a history the clone's pull already left
 * one, in the commit that took the site.
 *
 * ⭐ A repository with no commits yet (a new GitHub repository cloned, a directory after
 * `git init`) holds the project but has no history, so the clone's pull checked out there
 * (`commands/pull.js`), and the clone makes the repository's first commit as it does in one it
 * starts. It commits the project's own files only, so anything else staged there stays staged,
 * and names the site by its path from the repository's top, which is how a pull reads it.
 */
function startHistory({ projectDir, siteDir, origin, siteUuid }) {
  const git = (args, input) =>
    execFileSync('git', args, {
      cwd: projectDir,
      encoding: 'utf8',
      input,
      stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe']
    })
  try {
    git(['--version'])
  } catch {
    return // no git here: the project works without one, and a pull checks out
  }
  const found = repoOf(projectDir)
  if (found?.head) return
  try {
    if (!found) git(['init', '-q'])
    git(['add', '-A', '--', '.'])
    const repo = repoOf(siteDir)
    if (!repo) throw new Error('the repository does not hold the site')
    const siteTree = git(repo.path === '.' ? ['write-tree'] : ['write-tree', `--prefix=${repo.path}/`]).trim()
    git(
      ['commit', '-q', '-F', '-', '--', '.'],
      `Clone the site from ${origin}\n\n${SYNC_TRAILER}: ${origin} ${siteUuid}\n${SITE_TRAILER}: ${repo.path}:${siteTree}\n`
    )
    writeSyncPoint(siteDir, origin, git(['rev-parse', 'HEAD']).trim())
    success(
      found
        ? 'The repository here had no commits: its first is the site as the backend has it'
        : 'Git repository initialized, its first commit the site as the backend has it'
    )
  } catch (err) {
    const why = err?.stderr ? String(err.stderr).trim().split('\n')[0] : err?.message
    note(
      `! ${found ? 'The repository here has no commits, and making its first' : 'A git repository was started, but its first commit'} failed${why ? `: ${why}` : ''}.`
    )
    note('  Commit the project before your first `uniweb pull`, so the pull has something to merge into.')
  }
}

// Build the package-manager argv to run the project-local `uniweb pull`.
function pullExecArgv(pm, extra) {
  // npm needs `exec --` to forward flags to the binary; pnpm/yarn don't.
  if (pm === 'npm') return ['exec', '--', 'uniweb', 'pull', ...extra]
  return ['exec', 'uniweb', 'pull', ...extra]
}

/**
 * @param {string[]} args
 * @param {object} [deps] - injectable seams for testing:
 *   fetch, getToken, skipInstall, skipPull, runInstall(projectDir, pm),
 *   runPull(siteDir, pm, extraArgs).
 */
export async function clone(args = [], deps = {}) {
  // See utils/flag-guard.js — an unrecognized flag is invisible to a
  // literal scan, so it silently keeps the default (production, for --backend).
  const badFlag = checkFlags('clone', args)
  if (badFlag) {
    error(badFlag.message)
    return { exitCode: 2 }
  }
  const positionals = positionalsOf(args, VALUED)
  const siteUuid = positionals[0]
  const target = positionals[1] || null // [name|.]

  if (!siteUuid) {
    error('Missing site uuid.')
    log(
      `\nUsage: ${getCliPrefix()} clone <site-uuid> [name|.] [--path <dir>] [--project <name>] [--no-records]`
    )
    log(
      `${colors.dim}Sites are private — run \`uniweb login\` first.${colors.reset}`
    )
    return { exitCode: 2 }
  }

  const noRecords =
    args.includes('--no-records') || args.includes('--content-only')
  const pathFlag = flagValue(args, '--path')
  const projectFlag = flagValue(args, '--project')
  const client = new BackendClient({
    getToken: deps.getToken,
    fetchImpl: deps.fetch,
    args,
    command: 'Cloning'
  })
  // The workspace this clone works in — the login's, unless this command names another
  // (`workspace.js`). A site the backend keeps elsewhere stops it, naming how to switch.
  const ws = await resolveWorkspace({ client, args })
  if (ws.refused) {
    error('This clone works in one workspace, and none is chosen.')
    note(ws.reason)
    return { exitCode: 2 }
  }
  client.setWorkspace(ws.workspace, { source: ws.source })

  // 1. GET the site-content document.
  //
  // ⛔ The body is a `.uwx` ZIP, not JSON — `application/vnd.uniweb.exchange.
  // entity+zip`, on `content` and `folder` pulls alike. This used to call
  // `res.json()`, which failed on the ZIP magic and reported *"Could not reach
  // the backend: Unexpected token 'P'"* — blaming the network for a body we had
  // received intact and mis-read. Decode with the local reader: this command runs
  // before a project exists, so `@uniweb/build/uwx`'s `readZip` is out of reach
  // (see `utils/uwx-read.js`).
  info(
    `Reading site ${colors.bright}${siteUuid}${colors.reset} from ${colors.dim}${client.origin}${colors.reset} …`
  )
  let documents
  try {
    const res = await client.pullSiteContent(siteUuid)
    if (res.status === 404) {
      error(`Site not found (404) — check the uuid, or you lack access.`)
      return { exitCode: 1 }
    }
    if (!res.ok) {
      error(`Could not read the site: HTTP ${res.status} ${res.statusText}`)
      const detail = await refusalDetail(res)
      if (detail) note(detail)
      if (res.status === 401 || res.status === 403)
        note('Run `uniweb login` first.')
      return { exitCode: 1 }
    }
    documents = readUwxDocuments(Buffer.from(await res.arrayBuffer()))
  } catch (err) {
    error(describeRequestError(err, client.origin))
    return { exitCode: 1 }
  }

  const document =
    documents.map(extractDocument).find(Boolean) || null
  if (!document) {
    error('The site-content response carried no recognizable document.')
    return { exitCode: 1 }
  }
  const { foundationRef, name: siteDisplayName } = extractCloneSeeds(document)
  // ⛔ An id that names another entity — a record's, say — comes back as that entity. Say
  // so, rather than ask for a foundation and a name it could never have: only where it
  // names another data schema AND carries neither, so a site is never turned away.
  const named = typeof document.$schema === 'string' ? document.$schema : null
  if (named && named !== SITE_MODEL && !foundationRef && !siteDisplayName) {
    error(`${siteUuid} is not a site on ${client.origin} — it is a ${named} entity.`)
    note('`uniweb clone` takes a site\'s id: `uniweb site list` shows each site with its id.')
    return { exitCode: 1 }
  }
  if (!foundationRef) {
    note(
      '! The pulled site declares no foundation ref — set `foundation:` in site.yml after clone.'
    )
  }

  // 2. Resolve placement (one verb, context-aware).
  const cwd = deps.cwd || process.cwd()
  const inPlace = target === '.'
  const existingRoot = inPlace ? null : findWorkspaceRoot(cwd)

  let projectDir // the package-manager root (for install)
  let siteDir // where the site package lands
  let sitePkgName
  let workspaceName
  let isNewWorkspace
  let placement = null

  if (inPlace) {
    isNewWorkspace = true
    projectDir = cwd
    workspaceName = slugify(basename(cwd)) || 'site'
    siteDir = join(projectDir, 'site')
    sitePkgName = 'site'
  } else if (existingRoot) {
    isNewWorkspace = false
    projectDir = existingRoot
    placement = resolvePlacement(
      existingRoot,
      target,
      { path: pathFlag, project: projectFlag },
      SITE_KIND
    )
    // `--project` names the folder itself, so a name or `--path` beside it is refused.
    if (placement.projectConflict) {
      const [first, ...rest] = projectConflictLines(
        'site',
        target,
        { path: pathFlag, project: projectFlag },
        `${getCliPrefix()} clone ${siteUuid}`
      )
      error(first)
      for (const line of rest) note(line)
      return { exitCode: 1 }
    }
    if (placement.outsideRoot) {
      error(`A site's folder must be inside the workspace: ${placement.outsideRoot}`)
      note(
        `The workspace root is ${existingRoot}. A package outside it cannot be a ` +
          `workspace member — the directory and the manifests would disagree.`
      )
      return { exitCode: 1 }
    }
    siteDir = join(existingRoot, placement.relativePath)
    sitePkgName = placement.packageName
    workspaceName = sitePkgName
  } else {
    isNewWorkspace = true
    workspaceName = target || slugify(siteDisplayName) || null
    if (!workspaceName) {
      error(
        'Could not derive a project name from the site. Pass one: `uniweb clone <uuid> <name>`.'
      )
      return { exitCode: 2 }
    }
    if (!/^[a-z0-9-]+$/.test(workspaceName)) {
      error(
        `Invalid project name "${workspaceName}" — use lowercase letters, numbers, and hyphens.`
      )
      return { exitCode: 2 }
    }
    projectDir = resolve(cwd, workspaceName)
    siteDir = join(projectDir, 'site')
    sitePkgName = 'site'
  }

  // Conflict guards.
  if (isNewWorkspace && !inPlace && existsSync(projectDir)) {
    error(`Directory already exists: ${workspaceName}`)
    return { exitCode: 1 }
  }
  if (existsSync(join(siteDir, 'site.yml'))) {
    error(`A site already exists at ${siteDir} — refusing to overwrite.`)
    return { exitCode: 1 }
  }

  // 3. Scaffold the harness (ref-only site: foundationRef, no foundationPath).
  const onProgress = (m) => note(m)
  const siteContext = {
    name: sitePkgName,
    projectName: workspaceName,
    ...(foundationRef ? { foundationRef } : {})
  }

  if (isNewWorkspace) {
    info(`Scaffolding ${colors.bright}${workspaceName}${colors.reset} …`)
    await scaffoldWorkspace(
      projectDir,
      {
        projectName: workspaceName,
        workspaceGlobs: ['site'],
        packages: [{ path: 'site', site: true }],
        cloned: true,
        scripts: { dev: 'uniweb dev', build: 'uniweb build' }
      },
      { onProgress }
    )
    await scaffoldSite(siteDir, siteContext, { onProgress })
  } else {
    info(
      `Adding site ${colors.bright}${sitePkgName}${colors.reset} to the workspace at ${colors.dim}${placement.relativePath}/${colors.reset} …`
    )
    await scaffoldSite(siteDir, siteContext, { onProgress })
    await registerWorkspacePackage(existingRoot, placement.relativePath)
  }

  // 4. Seed the identity this clone was pulled by, under the backend that minted it.
  // The folder is pulled by the same uuid (the backend resolves the site's
  // @uniweb/folder from it), so there is no separate folder uuid to seed.
  //
  // ⭐ The backend is the KEY, not a separate note. `clone` was the sharpest case for
  // the old `$backend`: the uuid came from whoever we read and nothing on disk said
  // so, and a teammate who pulled while logged in elsewhere sent it to the wrong
  // backend. Stored under the origin, that cannot be expressed.
  seedSyncJson(siteDir, client.origin, siteUuid)
  success(
    `Scaffolded the site harness${foundationRef ? ` (foundation: ${foundationRef})` : ''}.`
  )
  note(`Bound to ${client.origin} (recorded in sync.json).`)

  // 5. Install, then delegate the projection to the project-local `uniweb pull`.
  const pm = detectWorkspacePm(projectDir) || 'pnpm'

  if (deps.skipInstall) {
    note('Skipping install (test mode).')
  } else if (deps.runInstall) {
    await deps.runInstall(projectDir, pm)
  } else {
    info(`Installing dependencies (${installCmd(pm)}) …`)
    const r = spawnSync(pm, ['install'], { cwd: projectDir, stdio: 'inherit' })
    if (r.status !== 0) {
      error(
        `Install failed. Once it succeeds, run \`uniweb pull\` from ${siteDir} to fetch the content.`
      )
      return { exitCode: 1 }
    }
  }

  // ⭐ The delegated pull takes the backend's version whole (`--force`): every file under
  // what it writes is one this clone scaffolded seconds ago — the site directory is new
  // (refused above when it is not) — so there is nothing of the author's to protect.
  // ⛔ Until 2026-10-17 clone recorded its scaffold as pull output instead, so the pull's
  // guard let it through; a pull inside a repository merges now, and has no such guard.
  const pullExtra = ['--force']
  if (noRecords) pullExtra.push('--no-records')
  // The workspace this clone was told to work in: the pull is another process, and asks the same
  // question. ⛔ Until 2026-09-26 it was not told, so it used the login's — or, with none chosen,
  // refused: "none is chosen". A workspace from the login or the environment reaches it by itself.
  const orgFlag = flagValue(args, '--org')
  if (orgFlag) pullExtra.push('--org', orgFlag)
  if (args.includes('--personal')) pullExtra.push('--personal')

  if (deps.skipPull) {
    note('Skipping pull (test mode).')
  } else if (deps.runPull) {
    await deps.runPull(siteDir, pm, pullExtra)
  } else {
    info('Pulling content …')
    const r = spawnSync(pm, pullExecArgv(pm, pullExtra), {
      cwd: siteDir,
      stdio: 'inherit'
    })
    if (r.status !== 0) {
      error(
        `Content pull failed. Fix the issue, then run \`uniweb pull\` from ${siteDir}.`
      )
      return { exitCode: 1 }
    }
  }

  if (!deps.skipGit && !args.includes('--no-git')) {
    startHistory({ projectDir, siteDir, origin: client.origin, siteUuid })
  }

  log('')
  success(
    `Cloned site into ${colors.bright}${isNewWorkspace && !inPlace ? workspaceName : siteDir}${colors.reset}`
  )
  if (isNewWorkspace && !inPlace) {
    log(
      `\nNext: ${colors.cyan}cd ${workspaceName} && uniweb dev${colors.reset}`
    )
  } else {
    log(`\nNext: ${colors.cyan}uniweb dev${colors.reset}`)
  }
  return { exitCode: 0 }
}

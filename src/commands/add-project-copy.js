/**
 * `uniweb add project <name> --from <path>` — a new project from a copy of one in this workspace.
 *
 * A project is a foundation and the site composed with it. The copy is a new site, which its first
 * push creates, and a new foundation, which its first release registers, so the copy is made as
 * `cp -R` and `uniweb forget --all` would make it, and then given names of its own:
 *
 *   - the files of the foundation and the site, without `node_modules`, `dist` or `.git`;
 *   - none of the original site's own state: `sync.json`, `deploy.yml` and `.uniweb/` (its backend
 *     cache, its dev server's record, what its pulls wrote) stay behind, by the rule a project made
 *     from a template follows (`INHERITED_STATE`);
 *   - the foundation's `name` in `main.js` becomes the project's, in the original's scope
 *     (`@acme/marketing` → `@acme/marketing-v2`): a copy of the source under the same name would
 *     release into the original's line of versions;
 *   - the packages are `<name>-src` and `<name>-site`, as `add project` names them, and the site's
 *     dependency and `foundation:` name the copy's foundation;
 *   - a `file:` dependency on anything outside the project still reaches it from the new place.
 *
 * What the copy can't carry is said, not guessed at: secrets belong to the original's site, a site
 * that asks for the `backend` service gets an Application Engine of its own, and the data schemas
 * the foundation owns are named by its scope, so the two foundations share them.
 *
 * `--from` already takes a template. A path to a directory with no `template.json` was refused as
 * a template, so it now names a project; a bare name stays a template's.
 */

import { existsSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { cp, readFile, writeFile, rm } from 'node:fs/promises'
import { join, relative, resolve, isAbsolute, sep } from 'node:path'
import { homedir } from 'node:os'
import yaml from 'js-yaml'
import { readFoundationName, detectFoundationType } from '@uniweb/build'
import { discoverFoundations, discoverSites } from '../utils/discover.js'
import { normalizeFoundationName, writeFoundationName, topLevelNameKeyEnd } from '../utils/foundation-name.js'
import { INHERITED_STATE } from '../utils/scaffold.js'

/** What a copy leaves behind, at any depth of a package. */
const NOT_COPIED = new Set(['node_modules', 'dist', '.git'])

/** A `--from` value the template resolver reads as a local path. */
export function isPathLike(value) {
  return /^(\.{1,2}\/|\/|~)/.test(value) || value === '.' || value === '..'
}

/**
 * What `--from` names: a project of this workspace to copy, or a template.
 *
 * A path to a directory with no `template.json` is a project — the template resolver refuses such
 * a directory, so no `--from` that worked before means something new. Everything else is a
 * template's, as it was; `note` says when a bare name is also a project directory here.
 *
 * @param {string} from - the `--from` value
 * @param {string} cwd
 * @returns {{ kind: 'project', dir: string } | { kind: 'missing', dir: string } | { kind: 'template', note?: string }}
 */
export function sourceOfFrom(from, cwd) {
  if (isPathLike(from)) {
    const dir = resolve(cwd, from.startsWith('~') ? from.replace(/^~/, homedir()) : from)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return { kind: 'missing', dir }
    if (!existsSync(join(dir, 'template.json'))) return { kind: 'project', dir }
    return { kind: 'template' }
  }
  const here = join(cwd, from)
  if (existsSync(join(here, 'site')) || existsSync(join(here, 'src')) || existsSync(join(here, 'site.yml'))) {
    return {
      kind: 'template',
      note: `Using the template '${from}'. To copy the project in ${from}/, write --from ./${from}`
    }
  }
  return { kind: 'template' }
}

const inside = (dir, path) => {
  const rel = relative(dir, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Which site and foundation a copy of `fromDir` takes: its one site, and the foundation that site
 * is composed with, which must be in `fromDir` too.
 *
 * @returns {Promise<{ site: { name: string, path: string }, foundation: { name: string, path: string } } | { refused: string }>}
 */
export async function projectIn(rootDir, fromDir) {
  const label = relative(process.cwd(), fromDir) || '.'
  if (!inside(rootDir, fromDir)) {
    return { refused: `${label} is outside this workspace. Copy a project of the workspace you run this in.` }
  }
  const under = (p) => inside(fromDir, join(rootDir, p.path))
  const sites = (await discoverSites(rootDir)).filter(under)
  if (sites.length === 0) {
    return { refused: `${label} holds no site of this workspace, so there is no project to copy.` }
  }
  if (sites.length > 1) {
    return {
      refused:
        `${label} holds ${sites.length} sites (${sites.map((s) => s.path).join(', ')}). ` +
        'A project copy takes one site and its foundation: give the directory of one project.'
    }
  }
  const site = sites[0]
  const siteDir = join(rootDir, site.path)
  let declared
  try {
    declared = yaml.load(readFileSync(join(siteDir, 'site.yml'), 'utf8'))?.foundation
  } catch {
    declared = undefined
  }
  if (!declared || typeof declared !== 'string') {
    return { refused: `${site.path}/site.yml names no foundation, so there is no project to copy.` }
  }
  let found
  try {
    found = detectFoundationType(declared, siteDir)
  } catch (err) {
    return { refused: `${site.path}/site.yml's foundation, ${declared}, doesn't resolve: ${err.message.split('\n')[0]}` }
  }
  if (found.type !== 'local' || !found.path) {
    return {
      refused:
        `The site in ${site.path} uses ${declared}, a foundation that isn't in this workspace. ` +
        'A project copy holds its own foundation: copy the site directory instead (see "Redesigning a Live Site" in the docs).'
    }
  }
  const foundationDir = resolve(found.path)
  if (!inside(fromDir, foundationDir)) {
    return {
      refused:
        `The site in ${site.path} uses the foundation in ${relative(process.cwd(), foundationDir)}, outside ${label}. ` +
        'Give the directory that holds both.'
    }
  }
  const foundation = (await discoverFoundations(rootDir)).find(
    (f) => resolve(rootDir, f.path) === foundationDir
  ) || { name: null, path: relative(rootDir, foundationDir) }
  return { site, foundation }
}

/**
 * The name the copy's foundation registers as: the project's, in the original's scope.
 *
 * @param {string|null} original - what the original registers as (`@acme/marketing`, `marketing`)
 * @param {Array<string|null>} candidates - unscoped, first unclaimed wins
 * @param {Set<string>} taken - unscoped names the workspace's foundations register as
 */
export function copyFoundationName(original, candidates, taken) {
  const scope = /^(@[^/]+)\//.exec(original || '')?.[1] || null
  const bare = candidates.find((c) => c && !taken.has(c)) || null
  if (!bare) return null
  return scope ? `${scope}/${bare}` : bare
}

/**
 * Rewrite a package's `file:`/`link:` dependencies for its new place: one into the copied project
 * goes where that part was copied to, any other still reaches the same directory.
 *
 * @param {object} deps
 * @param {{ from: string, to: string }} pkg - the package's original and new directories
 * @param {Array<{ from: string, to: string }>} moved - the project's parts, original → copy
 */
export function rewireLocalDeps(deps, pkg, moved) {
  if (!deps) return deps
  const out = {}
  for (const [name, spec] of Object.entries(deps)) {
    const m = typeof spec === 'string' && /^(file:|link:)(.+)$/.exec(spec)
    if (!m) {
      out[name] = spec
      continue
    }
    const target = resolve(pkg.from, m[2])
    const part = moved.find((p) => inside(p.from, target))
    const where = part ? join(part.to, relative(part.from, target)) : target
    let rel = relative(pkg.to, where).split(sep).join('/') || '.'
    if (!rel.startsWith('.')) rel = `./${rel}`
    out[name] = `${m[1]}${rel}`
  }
  return out
}

/** Rename a dependency key in place, keeping the object's order. */
function renameKey(obj, from, to) {
  if (!obj || !(from in obj)) return obj
  const out = {}
  for (const [k, v] of Object.entries(obj)) out[k === from ? to : k] = v
  return out
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}
async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n')
}

/**
 * Point `site.yml`'s top-level `foundation:` at the copy's foundation, keeping the line's quoting
 * and the rest of the file as written. Null when no such line names `from`.
 */
export function rewriteSiteFoundation(text, from, to) {
  const re = /^foundation:(\s*)(['"]?)([^'"\n#]+?)\2(\s*(?:#.*)?)$/m
  const m = re.exec(text)
  if (!m || m[3].trim() !== from) return null
  return text.replace(re, `foundation:${m[1]}${m[2]}${to}${m[2]}${m[4]}`)
}

/**
 * Copy the project in `fromDir` to `<rootDir>/<name>`, as a new site and a new foundation.
 *
 * @param {string} rootDir - the workspace root
 * @param {string} name - the new project's name: its directory, and its packages' prefix
 * @param {string} fromDir - absolute
 * @param {{ existingNames: Set<string>, taken: Set<string>, dryRun?: boolean }} opts - the
 *   workspace's package names, the unscoped names its foundations register as, and whether to write
 * @returns {Promise<{ ok: true, plan: object } | { ok: false, reason: string }>}
 */
export async function copyProject(rootDir, name, fromDir, { existingNames, taken, dryRun = false }) {
  const found = await projectIn(rootDir, fromDir)
  if (found.refused) return { ok: false, reason: found.refused }

  const projectDir = join(rootDir, name)
  if (existsSync(projectDir)) return { ok: false, reason: `Directory already exists: ${name}/` }

  const srcFrom = join(rootDir, found.foundation.path)
  const siteFrom = join(rootDir, found.site.path)
  const srcTo = join(projectDir, 'src')
  const siteTo = join(projectDir, 'site')

  const foundationPkg = `${name}-src`
  const sitePkg = `${name}-site`
  for (const pkg of [foundationPkg, sitePkg]) {
    if (existingNames.has(pkg)) {
      return { ok: false, reason: `Package name '${pkg}' already exists in this workspace.` }
    }
  }

  let originalName = null
  try {
    originalName = (await readFoundationName(srcFrom)).name || null
  } catch {
    originalName = null
  }
  const registryName = copyFoundationName(
    originalName,
    [normalizeFoundationName(name), normalizeFoundationName(foundationPkg)],
    taken
  )
  if (!registryName) {
    return {
      ok: false,
      reason: `Every name for the copy's foundation is taken in this workspace (${name}, ${foundationPkg}): choose another project name.`
    }
  }

  const srcPkgJson = await readJson(join(srcFrom, 'package.json'))
  const sitePkgJson = await readJson(join(siteFrom, 'package.json'))
  const oldFoundationPkg = srcPkgJson.name
  const synced = existsSync(join(siteFrom, 'sync.json'))
  const siteYml = await readFile(join(siteFrom, 'site.yml'), 'utf8')
  const siteConfig = yaml.load(siteYml) || {}
  const declared = siteConfig.foundation
  const services = siteConfig.services && typeof siteConfig.services === 'object' ? siteConfig.services : {}

  const plan = {
    from: { foundation: found.foundation.path, site: found.site.path },
    to: { foundation: relative(rootDir, srcTo), site: relative(rootDir, siteTo) },
    packages: { foundation: foundationPkg, site: sitePkg },
    foundationName: { from: originalName, to: registryName },
    synced,
    asksForBackend: Boolean(services.backend)
  }
  if (dryRun) return { ok: true, plan }

  // ⭐ The site's own state stays behind, `.uniweb/` whole, never copied and then deleted: a copy
  // made while the original's `uniweb dev` runs would otherwise hold that server's record, and its
  // `uniweb dev --stop` would stop the original's server.
  const keep = (root, { site = false } = {}) => (path) => {
    const segs = relative(root, path).split(sep)
    return !segs.some((seg) => NOT_COPIED.has(seg)) && !(site && INHERITED_STATE.has(segs[0]))
  }
  await cp(srcFrom, srcTo, { recursive: true, verbatimSymlinks: true, filter: keep(srcFrom) })
  await cp(siteFrom, siteTo, { recursive: true, verbatimSymlinks: true, filter: keep(siteFrom, { site: true }) })

  // The foundation's name: the literal main.js holds, else a name where it had none.
  const mainFile = join(srcTo, 'main.js')
  const mainText = existsSync(mainFile) ? readFileSync(mainFile, 'utf8') : ''
  const named = originalName && topLevelNameKeyEnd(mainText) !== -1
  const wrote = writeFoundationName(mainFile, registryName, named ? { replace: originalName } : {})
  if (!wrote.ok) {
    // Nothing half-made stays behind: the copy is only a copy once it has a name of its own.
    await rm(projectDir, { recursive: true, force: true })
    return { ok: false, reason: `${relative(rootDir, join(srcFrom, 'main.js'))}: ${wrote.reason}, so the copy can't be given a name of its own. Nothing was copied.` }
  }

  const moved = [
    { from: srcFrom, to: srcTo },
    { from: siteFrom, to: siteTo }
  ]
  srcPkgJson.name = foundationPkg
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    srcPkgJson[key] = rewireLocalDeps(srcPkgJson[key], { from: srcFrom, to: srcTo }, moved)
  }
  await writeJson(join(srcTo, 'package.json'), stripUndefined(srcPkgJson))

  sitePkgJson.name = sitePkg
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    sitePkgJson[key] = rewireLocalDeps(sitePkgJson[key], { from: siteFrom, to: siteTo }, moved)
    if (oldFoundationPkg) {
      sitePkgJson[key] = renameKey(sitePkgJson[key], oldFoundationPkg, foundationPkg)
    }
  }
  await writeJson(join(siteTo, 'package.json'), stripUndefined(sitePkgJson))

  // `foundation:` names the original's package by its dependency: it names the copy's now. Any
  // other spelling (a sibling directory's name) finds the copy's foundation as it found the original.
  const rewritten = oldFoundationPkg ? rewriteSiteFoundation(siteYml, oldFoundationPkg, foundationPkg) : null
  if (rewritten !== null) writeFileSync(join(siteTo, 'site.yml'), rewritten)
  let resolvesToCopy = false
  try {
    const now = rewritten !== null ? foundationPkg : declared
    resolvesToCopy = resolve(detectFoundationType(now, siteTo).path || '') === resolve(srcTo)
  } catch {
    resolvesToCopy = false
  }
  plan.resolvesToCopy = resolvesToCopy

  return { ok: true, plan }
}

function stripUndefined(obj) {
  for (const k of Object.keys(obj)) if (obj[k] === undefined) delete obj[k]
  return obj
}

/** The workspace's taken foundation names, unscoped — what `register` would collide on. */
export async function takenFoundationNames(rootDir) {
  const taken = new Set()
  for (const f of await discoverFoundations(rootDir)) {
    try {
      const { name } = await readFoundationName(join(rootDir, f.path))
      if (name) taken.add(name.replace(/^@[^/]+\//, ''))
    } catch {
      // An unreadable main.js claims no name here; the build reports it.
    }
  }
  return taken
}


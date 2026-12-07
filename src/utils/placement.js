import { isAbsolute, relative, resolve, sep } from 'node:path'

/**
 * Package placement resolution — shared by `add` and `clone`.
 *
 * Kept dependency-free (no `@uniweb/build`, no fs) on purpose: `clone` imports
 * it and must run from a global install before any project — anything that
 * statically pulls in `@uniweb/build` would crash `npx uniweb@latest clone`
 * (the same reason `utils/workspace.js` loads the classifier lazily).
 */

// `--path` is documented as a folder INSIDE the workspace, and every consumer of
// the result treats it that way: the caller does `join(rootDir, relativePath)`
// while the workspace manifests get `relativePath` verbatim. An ABSOLUTE path
// silently satisfies neither — `join('/ws', '/tmp/x')` is `/ws/tmp/x`, so the
// directory is created in one place while `package.json::workspaces` and
// `pnpm-workspace.yaml` record `/tmp/x`. The two disagree, and the manifests are
// committed files carrying a path that exists on exactly one machine.
//
// Measured 2026-09-18 on a `clone --path <abs>`: the site landed under
// `<workspace>/tmp/<dir>/clonetest/` and both manifests gained the absolute string.
//
// So: accept an absolute path when it names a folder inside the root (people type
// one, and it is unambiguous), by rewriting it to the root-relative form every
// consumer already expects. Refuse it when it escapes — a workspace package cannot
// live outside its workspace, and guessing which half the user meant is how you get
// the split above.
function normalizeParent(given, rootDir) {
  const trimmed = String(given).replace(/\/+$/, '')
  if (!isAbsolute(trimmed)) return { relative: trimmed }
  const rel = relative(rootDir || '', trimmed)
  if (!rel || rel === '..' || rel.startsWith('../')) return { outsideRoot: true, given: trimmed }
  return { relative: rel.split(sep).join('/') }
}

/**
 * The folder a package is to be made in, as the root-relative path every consumer expects — or
 * `outsideRoot` when it is not inside the workspace. ⛔ Until 2026-11-09 only `--path` was
 * checked, and a name naming a path was taken as written: `add foundation /tmp/x` made
 * `<workspace>/tmp/x/` while both manifests recorded `/tmp/x` (the split above), and
 * `add foundation ../x` made a package outside the workspace and listed `../x`.
 */
function insideRoot(rootDir, path) {
  if (!rootDir) return { relativePath: path }
  // Trailing slashes off, but never the whole of `/`, which would be read as no path at all.
  const trimmed = String(path).replace(/(.)\/+$/, '$1')
  const rel = relative(rootDir, resolve(rootDir, trimmed))
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { outsideRoot: trimmed, relativePath: null, packageName: null }
  return { relativePath: rel.split(sep).join('/') }
}

/** Foundation placement defaults (folder `src/`, package `src`). */
export const FOUNDATION_KIND = {
  defaultDir: 'src',
  defaultPkg: 'src',
  projectSub: 'src'
}

/** Site placement defaults (folder `site/`, package `site`). */
export const SITE_KIND = {
  defaultDir: 'site',
  defaultPkg: 'site',
  projectSub: 'site'
}

/**
 * Extension placement: no defaults — `add extension` always has a name, or a
 * `--path` naming the folder, so neither a default folder nor the co-located
 * `--project` form is reached. ⛔ Until 2026-10-08 an extension went to
 * `extensions/<name>/` whatever was asked, `--path` named the folder itself
 * rather than the one it goes in, and the workspace glob added was always
 * `extensions/*` — so `--path elsewhere/fx` made a package pnpm never saw.
 */
export const EXTENSION_KIND = {
  defaultDir: null,
  defaultPkg: null,
  projectSub: null
}

/**
 * Library placement: as an extension's, no defaults. A library always has a name, or a `--path`
 * naming its folder, and belongs to no one project, so `--project` places none.
 */
export const LIBRARY_KIND = {
  defaultDir: null,
  defaultPkg: null,
  projectSub: null
}

/**
 * Resolve where a foundation or site should be placed, given the user's input.
 *
 * The rule: **the user names a folder, and we create exactly that folder.**
 * No silent nesting under `foundations/` / `sites/`, no inferring layout from
 * pre-existing globs. The framework doesn't require any particular folder
 * structure (the build classifies packages by their contents, not their
 * location), so the CLI shouldn't impose one.
 *
 * Resolution priority (foundation example, same shape for site):
 *
 *   1. `--path <dir>`                   → a parent folder: the package's is
 *                                          `<dir>/<name>`. With no name, it is
 *                                          `<dir>` itself, and the package is
 *                                          named for its last segment.
 *   2. `name` contains `/`              → treat as a path (e.g., `foundations/ui`).
 *                                          Folder = the path, package name =
 *                                          the last segment.
 *   3. `name` (no slash)                → folder = `<name>/`, package name = `<name>`.
 *   4. `--project <project>`            → folder = `<project>/<defaultSub>` and
 *                                          package name = `<project>-<defaultSub>`
 *                                          (the co-located convention; only this
 *                                          one uses the `-src` / `-site` suffix).
 *   5. (no input)                       → folder = `<defaultDir>/`, package name
 *                                          = `<defaultPkg>` (`src/` + `src`
 *                                          for foundations; `site/` + `site` for
 *                                          sites).
 *
 * @param {string} rootDir
 * @param {string|null} name - Either a bare name or a path-with-slash.
 * @param {{ path?: string, project?: string }} opts
 * @param {{ defaultDir: string, defaultPkg: string, projectSub: string }} kind
 * @returns {{ relativePath: string, packageName: string }}
 */
export function resolvePlacement(rootDir, name, opts, kind) {
  // 0. `--project` names the folder itself (rule 4), so a name or a `--path` beside it
  //    names a second one: refused, never ignored (`projectConflictLines`).
  if (opts.project && (name || opts.path)) {
    return { projectConflict: true, relativePath: null, packageName: null }
  }

  // 1. --path is a PARENT directory. The folder is `<path>/<name>` if a
  //    name was given, or `<path>` itself if not (the path's last segment
  //    is then taken as the package name).
  if (opts.path) {
    const parent = normalizeParent(opts.path, rootDir)
    // ⛔ With the name: `--path /abs/libs ui` is `/abs/libs/ui`, as it is inside the root. Until
    // 2026-11-10 the name was dropped here, and `add library` wired `/abs/libs` itself.
    if (parent.outsideRoot) return { outsideRoot: name ? `${parent.given}/${name}`.replace(/\/+/g, '/') : parent.given, relativePath: null, packageName: null }
    const dir = parent.relative
    if (name) {
      const last = name.split('/').filter(Boolean).pop()
      const at = insideRoot(rootDir, `${dir}/${name}`.replace(/\/+/g, '/'))
      return at.outsideRoot ? at : { relativePath: at.relativePath, packageName: last }
    }
    const lastSegment = dir.split('/').filter(Boolean).pop() || dir
    const at = insideRoot(rootDir, dir)
    return at.outsideRoot ? at : { relativePath: at.relativePath, packageName: lastSegment }
  }

  // 2. name contains a slash → treat as a path.
  if (name && name.includes('/')) {
    const at = insideRoot(rootDir, name)
    if (at.outsideRoot) return at
    const lastSegment = at.relativePath.split('/').filter(Boolean).pop()
    return {
      relativePath: at.relativePath,
      packageName: lastSegment
    }
  }

  // 3. Bare name.
  if (name) {
    const at = insideRoot(rootDir, name)
    if (at.outsideRoot) return at
    return {
      relativePath: name,
      packageName: name
    }
  }

  // 4. --project (co-located convention with -src / -site suffix).
  if (opts.project) {
    return {
      relativePath: `${opts.project}/${kind.projectSub}`,
      packageName: `${opts.project}-${kind.projectSub}`
    }
  }

  // 5. Default placement.
  return {
    relativePath: kind.defaultDir,
    packageName: kind.defaultPkg
  }
}

/**
 * What to say when `--project` came with a name or a `--path` — the first line an
 * error, the rest the commands that do what was meant.
 *
 * `--project <p>` is the co-located shorthand: it places a project's one foundation
 * at `<p>/src/` and its one site at `<p>/site/`, and names nothing else. A name beside
 * it asks for a different folder, which naming the folder says plainly.
 * ⛔ Until 2026-10-13 the name won without a word: `add site fitness --project
 * memberships` created `fitness/` at the workspace root.
 *
 * @param {'foundation'|'site'|'extension'} kind
 * @param {string|null} name - the name given, if any
 * @param {{ project: string, path?: string }} opts
 * @param {string} command - how to run the verb: `uniweb add site`, `uniweb clone <uuid>`
 * @returns {string[]}
 */
export function projectConflictLines(kind, name, opts, command) {
  const p = opts.project
  if (!name) {
    return [
      `--project and --path both name the folder — use one.`,
      `  ${command} --project ${p}      ${kind === 'site' ? `${p}/site/` : `${p}/src/`}`,
      `  ${command} --path ${opts.path}`
    ]
  }
  if (kind === 'extension') {
    return [
      `--project places a project's foundation or site; an extension goes in the folder you name.`,
      `  ${command} ${p}/extensions/${name}`
    ]
  }
  if (kind === 'site') {
    return [
      `--project ${p} places the project's one site, at ${p}/site/, and takes no name.`,
      `For a site named "${name}" in ${p}, name its folder — a project with several sites keeps them in ${p}/sites/:`,
      `  ${command} ${p}/sites/${name}`,
      `Or the project's one site:`,
      `  ${command} --project ${p}`
    ]
  }
  return [
    `--project ${p} places the project's foundation, at ${p}/src/, and takes no name.`,
    `For a foundation named "${name}" in ${p}, name its folder:`,
    `  ${command} ${p}/${name}`,
    `Or the project's foundation:`,
    `  ${command} --project ${p}`
  ]
}

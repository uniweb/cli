/**
 * Scaffolding Utilities
 *
 * Shared scaffolding functions used by both `create` and `add` commands.
 * Each function scaffolds a single package from its package template.
 */

import fs from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import Handlebars from 'handlebars'
import {
  copyTemplateDirectory,
  enumerateTemplateOutputs,
  registerVersions
} from '../templates/processor.js'
import { getVersionsForTemplates, getCliVersion } from '../versions.js'
import { writeJsonPreservingStyleAsync } from './json-file.js'
import { raiseFloorTo } from '../engine/floor.js'
import { generateAgentsContent } from './agents-stamp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const TEMPLATES_DIR = join(__dirname, '..', '..', 'templates')
const STARTER_DIR = join(__dirname, '..', '..', 'starter')

/**
 * Scaffold a workspace root from the workspace package template
 *
 * @param {string} targetDir - Target directory
 * @param {Object} context - Template context
 * @param {string} context.projectName - Workspace/project name
 * @param {string[]} context.workspaceGlobs - Workspace glob patterns
 * @param {Object} context.scripts - Root package.json scripts
 * @param {Array<{ path: string, foundation?: boolean, extension?: boolean, site?: boolean }>} context.packages -
 *   The packages the project starts with, each by its folder and kind, for the README's
 *   table. `[]` for a blank workspace, which the README tells how to grow.
 * @param {boolean} [context.cloned] - The project is a `uniweb clone` of a site in the app
 * @param {Object} [options] - Processing options
 */
export async function scaffoldWorkspace(targetDir, context, options = {}) {
  registerVersions(getVersionsForTemplates())

  // Skip pnpm-workspace.yaml for blank workspaces (no packages yet).
  // The `add` command creates it on demand (registerWorkspacePackage), from this template.
  // Without this, pnpm fails with ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND
  // because an empty packages: [] makes pnpm search parent directories.
  const skip = context.workspaceGlobs?.length ? [] : ['pnpm-workspace.yaml']

  // AGENTS.md comes from the one writer `update` uses too, so `create` and `update` can't differ.
  context = { ...context, cliVersion: getCliVersion(), agentsContent: generateAgentsContent() }

  const templatePath = join(TEMPLATES_DIR, 'workspace')
  await copyTemplateDirectory(templatePath, targetDir, context, {
    onProgress: options.onProgress,
    onWarning: options.onWarning,
    skip
  })
}

/**
 * Return the relative paths the workspace template would write into the
 * project root, given the same skip rules `scaffoldWorkspace` applies.
 * Used by the in-place create flow (`uniweb create .`) to detect conflicts
 * before any I/O begins.
 *
 * Only the workspace template's outputs are enumerated. The foundation,
 * site, and starter stages write into newly-created subdirectories
 * (`src/`, `site/`) that don't pre-exist in a target like a fresh GitHub
 * clone, so they can't conflict.
 *
 * @param {Object} [options]
 * @param {boolean} [options.blank] - True when scaffolding a blank workspace
 *   (no packages yet) — skips `pnpm-workspace.yaml`, mirroring scaffoldWorkspace.
 * @returns {Promise<string[]>}
 */
export async function getWorkspaceTemplateOutputs({ blank = false } = {}) {
  const skip = blank ? ['pnpm-workspace.yaml'] : []
  const templatePath = join(TEMPLATES_DIR, 'workspace')
  return enumerateTemplateOutputs(templatePath, { skip })
}

/**
 * Scaffold a foundation from the foundation package template.
 *
 * @param {string} targetDir
 * @param {Object} context - Template context
 * @param {string} context.name - Package name — workspace plumbing (`src`, `docs-src`)
 * @param {string} [context.registryName] - The foundation's own name, written to
 *   main.js's `name`: what it registers as (`@org/<name>`). Omitted when none can be
 *   made, and `uniweb register` asks for one
 * @param {string} context.projectName - Workspace name
 * @param {boolean} [context.isExtension]
 */
export async function scaffoldFoundation(targetDir, context, options = {}) {
  registerVersions(getVersionsForTemplates())

  const templatePath = join(TEMPLATES_DIR, 'foundation')
  await copyTemplateDirectory(templatePath, targetDir, context, {
    onProgress: options.onProgress,
    onWarning: options.onWarning
  })
}

/**
 * Scaffold a site from the site package template
 *
 * Two shapes, by whether a local foundation is wired:
 *  - Local foundation (the default for `create`/`add site`): pass
 *    `foundationName` + `foundationPath` (a `file:` spec) and the site's
 *    package.json gets that dependency.
 *  - Referenced foundation (no local sibling — what `uniweb clone` uses):
 *    OMIT `foundationName`/`foundationPath` and set `foundationRef` to a
 *    registry ref (`@ns/name@ver`) or URL. No `file:` dependency is written;
 *    `site.yml::foundation` carries the ref and the runtime loads it as a
 *    federated module (runtime mode). Deps still pin to the CLI version
 *    matrix via the template's `{{version}}` helper.
 *
 * @param {string} targetDir - Target directory for the site
 * @param {Object} context - Template context
 * @param {string} context.name - Package name
 * @param {string} context.projectName - Workspace name
 * @param {string} [context.foundationName] - Local foundation package name (omit for a referenced foundation)
 * @param {string} [context.foundationPath] - Relative file: path to a local foundation (omit for a referenced foundation)
 * @param {string} [context.foundationRef] - Foundation ref written to site.yml (a local package name, a registry ref, or a URL)
 * @param {Object} [options] - Processing options
 */
export async function scaffoldSite(targetDir, context, options = {}) {
  registerVersions(getVersionsForTemplates())

  const templatePath = join(TEMPLATES_DIR, 'site')
  // A ref is written as a YAML scalar, not pasted as text: a scoped ref
  // (`@acme/base@1.0.0`, `@acme/marketing`) starts with `@`, which plain YAML
  // reserves, so the file would not parse — and every reader that swallows
  // the parse error then reports the site as having no `$uuid`. js-yaml quotes
  // only when needed, so `src` stays `src`. Rendered with `{{{ }}}`, because
  // Handlebars' HTML escaping would also rewrite a URL's `&` and `=`.
  const siteContext = context.foundationRef
    ? { ...context, foundationRefYaml: yaml.dump(context.foundationRef, { lineWidth: -1 }).trim() }
    : context
  await copyTemplateDirectory(templatePath, targetDir, siteContext, {
    onProgress: options.onProgress,
    onWarning: options.onWarning
  })
}

/**
 * Apply content overlay from a content directory onto a target
 *
 * Content files overwrite scaffolded defaults. Structural files
 * (package.json, vite.config.js, entry.js, index.html) are NOT overwritten.
 *
 * Note: a foundation's `main.js` (the user-authored declarations file) is
 * NOT structural — templates legitimately provide their own `main.js` to
 * override the empty scaffold default. The site's `entry.js` (formerly
 * `main.js`) IS structural — the boilerplate `start({...})` is identical
 * across all sites and shouldn't be overwritten.
 *
 * @param {string} contentDir - Source content directory (e.g., starter/foundation/)
 * @param {string} targetDir - Target directory to overlay onto
 * @param {Object} context - Handlebars context for .hbs files
 * @param {Object} [options] - Processing options
 */
export async function applyContent(
  contentDir,
  targetDir,
  context,
  options = {}
) {
  if (!existsSync(contentDir)) return

  registerVersions(getVersionsForTemplates())

  // Structural files that content should never overwrite
  const STRUCTURAL_FILES = new Set([
    'package.json',
    'vite.config.js',
    'entry.js',
    'index.html',
    '.gitignore'
  ])

  // Config files that should be merged, not overwritten: for each listed
  // key, when the scaffolded version's value is used.
  //
  //   foundation  ALWAYS — the CLI resolved it for this project, and a
  //               content template cannot know it.
  //   name        ONLY WHEN THE TEMPLATE SETS NONE. A template's own name is
  //               the default name of a site made from it — the same thing
  //               cloning a template in an app gives — so a literal
  //               `name: Product Launch` survives, and the project name fills
  //               in for a template with no name, or only the
  //               `{{projectName}}` placeholder.
  const MERGE_FILES = {
    'site.yml': [
      ['name', 'when-template-has-none'],
      ['foundation', 'always']
    ]
  }

  await copyContentRecursive(
    contentDir,
    targetDir,
    context,
    STRUCTURAL_FILES,
    MERGE_FILES,
    options,
    0
  )
}

/**
 * What a project records about where IT synced and deployed — a site's identity on
 * each backend, its deploy targets and history, and the local caches of both. A new
 * project made from a template owns none of it: carried over, its first push would
 * update the template's own site. A copy of a project (`add project --from`) leaves the
 * same behind, `.uniweb/` whole: everything in it is that site's or this machine's, its
 * dev server's record included, whose token stops the original's server. Matched at the
 * top of a content directory, where a site keeps them.
 */
export const INHERITED_STATE = new Set(['sync.json', 'deploy.yml', '.uniweb'])

/**
 * Recursively copy content files, skipping structural files.
 *
 * `depth` is tracked so the project-state names (INHERITED_STATE) are
 * skipped only at the top of the content directory.
 */
async function copyContentRecursive(
  sourceDir,
  targetDir,
  context,
  structuralFiles,
  mergeFiles,
  options,
  depth = 0
) {
  await fs.mkdir(targetDir, { recursive: true })

  const entries = readdirSync(sourceDir, { withFileTypes: true })

  for (const entry of entries) {
    const sourcePath = join(sourceDir, entry.name)

    if (entry.isDirectory()) {
      if (depth === 0 && INHERITED_STATE.has(entry.name)) continue
      const targetSubDir = join(targetDir, entry.name)
      await copyContentRecursive(
        sourcePath,
        targetSubDir,
        context,
        structuralFiles,
        mergeFiles,
        options,
        depth + 1
      )
    } else {
      // Determine the output filename (strip .hbs extension)
      const outputName = entry.name.endsWith('.hbs')
        ? entry.name.slice(0, -4)
        : entry.name

      // Skip structural files
      if (structuralFiles.has(outputName)) continue
      if (depth === 0 && INHERITED_STATE.has(outputName)) continue

      const targetPath = join(targetDir, outputName)

      // Get new content (process .hbs or read as-is)
      let newContent
      if (entry.name.endsWith('.hbs')) {
        const Handlebars = (await import('handlebars')).default
        const raw = await fs.readFile(sourcePath, 'utf-8')
        const template = Handlebars.compile(raw)
        newContent = template(context)
      }

      // Merge config files instead of overwriting.
      //
      // The "merge" here is narrow: take the content template's output
      // as the source of truth (so comments, formatting, and the full
      // educational structure of the content template survive) and
      // override only the specific top-level keys listed in
      // preserveKeys with the values from the already-scaffolded base
      // file (so the resolved foundation ref is never replaced by whatever
      // the content template hardcoded, and a project name fills in for a
      // template that names nothing).
      //
      // Earlier versions of this code parsed both files through
      // js-yaml, merged the objects, and re-emitted the result via
      // yaml.dump() — which stripped every comment and blank line on
      // the way through. For templates like `cv/site/site.yml.hbs`
      // whose comments are the template's educational payload, that
      // was devastating. The line-level override below preserves the
      // content template's text verbatim except for the preserved keys.
      const preserveKeys = mergeFiles[outputName]
      if (preserveKeys && existsSync(targetPath)) {
        const existingContent = await fs.readFile(targetPath, 'utf-8')
        const existing = yaml.load(existingContent) || {}
        let merged = newContent ?? (await fs.readFile(sourcePath, 'utf-8'))

        for (const [key, when] of preserveKeys) {
          if (existing[key] === undefined) continue
          const baseLine = matchTopLevelLine(existingContent, key)
          if (!baseLine) continue
          // If the new content carries the key, replace its line with
          // the scaffolded value — unless the key only fills in, and the
          // template set a value of its own. Otherwise insert the line —
          // older content templates (notably `docs/site/site.yml.hbs`) omit
          // `foundation:` entirely, and dropping it leaves the site without a
          // foundation ref so the entry's `import '#foundation/styles'` fails
          // at build time.
          if (matchTopLevelLine(merged, key)) {
            if (when === 'when-template-has-none' && hasOwnValue(merged, key)) {
              continue
            }
            merged = replaceTopLevelLine(merged, key, baseLine)
          } else {
            merged = insertTopLevelLine(merged, baseLine)
          }
        }

        await fs.writeFile(targetPath, merged)
      } else if (newContent !== undefined) {
        await fs.writeFile(targetPath, newContent)
      } else {
        // Copy as-is
        await fs.copyFile(sourcePath, targetPath)
      }

      if (options.onProgress) {
        options.onProgress(`Creating ${outputName}`)
      }
    }
  }
}

/**
 * Apply the built-in starter content
 *
 * The starter ships its foundation content under `cli/starter/foundation/`
 * (a description of the *kind* of content), and is applied into whatever
 * folder the workspace uses for the foundation package — which is `src/`
 * in the current single-foundation layout, not `foundation/`. Callers
 * can override via options when scaffolding multi-foundation workspaces.
 *
 * @param {string} projectDir - Root project directory
 * @param {Object} context - Template context
 * @param {Object} [options] - Processing options
 * @param {string} [options.foundationDir] - Foundation directory name (default: 'src')
 * @param {string} [options.siteDir] - Site directory name (default: 'site')
 */
export async function applyStarter(projectDir, context, options = {}) {
  const foundationDir = options.foundationDir || 'src'
  const siteDir = options.siteDir || 'site'

  // Apply foundation starter content
  const foundationContentDir = join(STARTER_DIR, 'foundation')
  const foundationTargetDir = join(projectDir, foundationDir)
  await applyContent(
    foundationContentDir,
    foundationTargetDir,
    context,
    options
  )

  // Apply site starter content
  const siteContentDir = join(STARTER_DIR, 'site')
  const siteTargetDir = join(projectDir, siteDir)
  await applyContent(siteContentDir, siteTargetDir, context, options)
}

/**
 * Escape a string for safe inclusion in a RegExp literal. Used by the
 * site.yml line-level merge path.
 */
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whether a content template sets `key` to a value of its own: a non-empty
 * string that is not an unrendered `{{placeholder}}` (a plain `site.yml`, not
 * `.hbs`, is copied without rendering). Content that does not parse counts as
 * setting nothing, so the scaffolded value fills in, as it always did.
 */
function hasOwnValue(content, key) {
  let value
  try {
    value = (yaml.load(content) || {})[key]
  } catch {
    return false
  }
  return typeof value === 'string' && value.trim() !== '' && !value.includes('{{')
}

/**
 * Find the verbatim text of a single-line top-level YAML entry like
 * `name: foo bar` or `foundation: my-foundation`. Returns the matched
 * line (including any inline comment) or null if the key isn't present.
 * Multi-line values (block scalars, nested maps) are deliberately
 * unsupported — the merge path only uses this for simple scalar keys.
 */
function matchTopLevelLine(content, key) {
  const match = content.match(new RegExp(`^${escapeRegex(key)}:.*$`, 'm'))
  return match ? match[0] : null
}

/**
 * Replace the verbatim text of a single-line top-level YAML entry.
 * Returns the content unchanged if the key isn't present. See
 * matchTopLevelLine for scope.
 */
function replaceTopLevelLine(content, key, replacement) {
  return content.replace(
    new RegExp(`^${escapeRegex(key)}:.*$`, 'm'),
    () => replacement
  )
}

/**
 * Insert a top-level YAML line into a content string.
 *
 * Used by the merge path when the content template omits a key that
 * the scaffolded base file declared (e.g. an older `site.yml.hbs` with
 * no `foundation:` line). Inserts immediately after the `name:` line
 * if one exists — that's the conventional position for site
 * configuration — and otherwise prepends to the file. The original
 * trailing newline (or lack thereof) of the file is preserved.
 */
function insertTopLevelLine(content, line) {
  const nameMatch = content.match(/^name:.*$/m)
  if (nameMatch) {
    const idx = nameMatch.index + nameMatch[0].length
    return content.slice(0, idx) + '\n' + line + content.slice(idx)
  }
  return line + '\n' + content
}

/**
 * Resolve a dependency version string from a template.json entry.
 *
 * Template authors can either hardcode a concrete spec (`"^0.2.1"`) or
 * use the same `{{version}}` Handlebars helper that `package.json.hbs`
 * uses (`"{{version \"@uniweb/press\"}}"`). The helper is populated
 * earlier in the scaffold flow via `registerVersions()`, so by the time
 * this runs `versionData` already holds the current on-disk versions
 * of every `@uniweb/*` package.
 *
 * Plain strings without `{{…}}` pass through untouched. Strings that
 * fail to compile (rare — e.g. malformed mustache) fall back to the
 * original literal so a bad template.json doesn't break scaffolding.
 */
function resolveDependencyVersion(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue.includes('{{')) {
    return rawValue
  }
  try {
    return Handlebars.compile(rawValue)({})
  } catch {
    return rawValue
  }
}

/**
 * Put what a template's `template.json` says of a package into the package.json scaffolded for it:
 * the dependencies it adds, by the package's name or else its type, and, for a foundation, the oldest
 * Application Engine release the template's code works with (`engine`, `"1.12"`).
 *
 * ⭐ THE FLOOR IS THE TEMPLATE'S TO STATE. `uniweb dev` raises it to the engine it registers on, which
 * says only what the code was run against: a template that needs a newer engine than the developer's
 * was given 1.5 as its floor, on 2026-12-22, by the engine that had just refused its blueprint. With
 * the template's own floor the engine refuses the registration, naming both releases.
 *
 * @param {string} packageDir
 * @param {object} metadata - the template's, as `validateTemplate` returns it
 * @param {{ type: string, name?: string }} pkg
 */
export async function applyTemplateMetadata(packageDir, metadata, { type, name }) {
  const deps = metadata.dependencies?.[name] || metadata.dependencies?.[type]
  if (deps) await mergeTemplateDependencies(join(packageDir, 'package.json'), deps)
  if (type === 'foundation' && metadata.engine) raiseFloorTo(packageDir, metadata.engine)
}

/**
 * Merge additional dependencies from a content template into a scaffolded package.json
 *
 * Reads the package.json at the given path, adds any deps not already present
 * (in either dependencies or devDependencies), and writes it back.
 *
 * Each version string in `deps` is first processed through the shared
 * Handlebars pipeline so template.json entries can reference live
 * workspace versions via `{{version "@uniweb/press"}}` instead of
 * hardcoding a spec that goes stale on the next publish.
 *
 * @param {string} packageJsonPath - Absolute path to package.json
 * @param {Object} deps - Dependencies to merge (name → version spec)
 */
export async function mergeTemplateDependencies(packageJsonPath, deps) {
  if (!deps || Object.keys(deps).length === 0) return
  const src = await fs.readFile(packageJsonPath, 'utf-8')
  const pkg = JSON.parse(src)
  if (!pkg.dependencies) pkg.dependencies = {}
  for (const [name, version] of Object.entries(deps)) {
    if (!pkg.dependencies[name] && !pkg.devDependencies?.[name]) {
      pkg.dependencies[name] = resolveDependencyVersion(version)
    }
  }
  await writeJsonPreservingStyleAsync(packageJsonPath, pkg, src)
}

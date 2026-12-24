/**
 * Add Command
 *
 * Adds foundations, sites, extensions, libraries, section types, or co-located projects to an existing workspace.
 *
 * Usage:
 *   uniweb add project [name] [--from <template>]
 *   uniweb add project <name> --from <path> [--dry-run]   (a copy of a project in this workspace)
 *   uniweb add foundation [name] [--from <template>] [--path <dir>] [--project <name>]
 *   uniweb add site [name] [--from <template>] [--foundation <name>] [--path <dir>] [--project <name>]
 *   uniweb add extension [name] [--from <template>] [--site <name>] [--path <dir>]
 *   uniweb add library <name> [--foundation <a>,<b>] [--schemas] [--scope <@org>] [--path <dir>]
 *   uniweb add section <name> [--foundation <name>]
 *   uniweb add section <name> --library <name> [--foundation <a>,<b>]
 *   uniweb add version <name> [--in <folder>] [--label <text>] [--keep-in-search] [--dry-run] [--site <name>]
 */

import { existsSync, realpathSync } from 'node:fs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, relative, basename, isAbsolute } from 'node:path'
import prompts from 'prompts'
import yaml from 'js-yaml'
import {
  resolveFoundationSrcPath,
  readFoundationName,
  findSiteExtension
} from '@uniweb/build'
import {
  scaffoldFoundation,
  scaffoldSite,
  applyContent,
  applyStarter,
  applyTemplateMetadata
} from '../utils/scaffold.js'
import {
  resolvePlacement,
  projectConflictLines,
  SITE_KIND,
  FOUNDATION_KIND,
  EXTENSION_KIND
} from '../utils/placement.js'
import { registerWorkspacePackage, addRootScripts } from '../utils/config.js'
import { discoverFoundations, discoverSites } from '../utils/discover.js'
import { generateStarter, reportStarter } from './starter.js'
import { addLibrary } from './add-library.js'
import { sourceOfFrom, copyProject, takenFoundationNames } from './add-project-copy.js'
import { addLibrarySection } from './add-library-section.js'
import { bareSectionFile, writeSection } from '../utils/section-files.js'
import {
  validatePackageName,
  getExistingPackageNames,
  resolveUniqueName
} from '../utils/names.js'
import { findWorkspaceRoot } from '../utils/workspace.js'
import { repoOf } from '../utils/sync-point.js'
import {
  normalizeFoundationName,
  ensureFoundationName,
  reservedScopeIn
} from '../utils/foundation-name.js'
import {
  detectPackageManager,
  detectWorkspacePm,
  detectInstalledPnpmVersion,
  filterCmd,
  installCmd,
  pmToInstall
} from '../utils/pm.js'
import {
  isNonInteractive,
  getCliPrefix,
  stripNonInteractiveFlag,
  formatOptions
} from '../utils/interactive.js'
import { resolveTemplate } from '../templates/index.js'
import { validateTemplate } from '../templates/validator.js'
import {
  getVersionsForTemplates,
  declaredPnpmVersion,
  resolveCiPnpmVersion,
  resolveCiNodeVersion
} from '../versions.js'

// Colors for terminal output
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m'
}

// Porcelain (`--json`) mode: stdout carries ONLY the JSON, so every human line
// diverts to stderr — the convention `register.js` already follows and
// `families.js` states ("stdout carries JSON and nothing else, so it pipes").
//
// ⛔ It is set per run rather than only when true, because a module-level flag
// that is only ever turned ON leaks into the next call in the same process —
// which is every call in the test suite.
let jsonMode = false
export function setAddJsonMode(on) {
  jsonMode = Boolean(on)
}

function log(message) {
  if (jsonMode) console.error(message)
  else console.log(message)
}
function success(message) {
  log(`${colors.green}✓${colors.reset} ${message}`)
}
function error(message) {
  console.error(`${colors.red}✗${colors.reset} ${message}`)
}
function info(message) {
  log(`${colors.dim}${message}${colors.reset}`)
}

/**
 * Parse add command arguments
 */
function parseArgs(args) {
  const result = {
    subcommand: args[0], // foundation, site, extension, ci, …
    name: null,
    path: null,
    project: null,
    foundation: null,
    site: null,
    from: null,
    host: null,
    force: false,
    domain: null,
    // `add ci` only: what the workflow publishes ('site' | 'foundation'),
    // the name to register under on the host, and whether to also
    // scaffold PR-preview workflows.
    target: null,
    projectName: null,
    previews: true,
    // `add section` only: generate starter content for the section type from
    // its `content:` declaration, and which preset's params to frontmatter it
    // with. `--write` sends the markdown to a file instead of stdout.
    starter: false,
    preset: null,
    write: null,
    json: false,
    // `add version` only.
    in: null,
    label: null,
    keepInSearch: false,
    dryRun: false,
    // `add library` only: a `schemas/` folder for data types, and the scope they are named under.
    schemas: false,
    scope: null,
    // `add section` only: the library the section type goes in, which the foundations pass on.
    library: null
  }

  // Booleans (no value) consumed up-front so the value-flag loop below
  // doesn't accidentally swallow the next positional.
  const BOOLEAN_FLAGS = new Set(['--force', '--no-previews', '--starter', '--json', '--keep-in-search', '--dry-run', '--schemas'])

  // Value flags, mapped to their result key. Both spellings are accepted:
  // `--host github-pages` and `--host=github-pages`.
  //
  // The `=` form used to be dropped silently — every branch matched on an
  // exact `args[i] === '--flag'`, so `--host=github-pages` fell through
  // and left `host` null. It went unnoticed because `add ci` defaulted to
  // github-pages when no host was given, making the one command our docs
  // print (`uniweb add ci --host=github-pages`) appear to work while
  // actually ignoring the flag. Requiring a real host surfaced it.
  const VALUE_FLAGS = {
    '--path': 'path',
    '--project': 'project',
    '--foundation': 'foundation',
    '--site': 'site',
    '--from': 'from',
    '--host': 'host',
    '--domain': 'domain',
    '--target': 'target',
    '--project-name': 'projectName',
    '--preset': 'preset',
    '--write': 'write',
    '--in': 'in',
    '--label': 'label',
    '--scope': 'scope',
    '--library': 'library'
  }

  /** Split `--flag=value` into [flag, value]; `--flag` into [flag, null]. */
  const splitFlag = (arg) => {
    const eq = arg.indexOf('=')
    return eq === -1 ? [arg, null] : [arg.slice(0, eq), arg.slice(eq + 1)]
  }

  // Find positional name (first arg after subcommand that's not a flag).
  for (let i = 1; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const [flag, inlineValue] = splitFlag(args[i])
      // Only skip the next arg when the value is genuinely separate.
      // Previously an `=`-form flag also consumed the following arg,
      // which could swallow the positional name.
      if (!BOOLEAN_FLAGS.has(flag) && inlineValue === null) i++
      continue
    }
    if (!result.name) {
      result.name = args[i]
    }
  }

  // Parse flags
  for (let i = 1; i < args.length; i++) {
    const [flag, inlineValue] = splitFlag(args[i])
    const key = VALUE_FLAGS[flag]
    if (key) {
      if (inlineValue !== null) {
        result[key] = inlineValue
      } else if (args[i + 1] !== undefined && !args[i + 1].startsWith('--')) {
        result[key] = args[++i]
      }
    } else if (flag === '--force') {
      result.force = true
    } else if (flag === '--no-previews') {
      result.previews = false
    } else if (flag === '--starter') {
      result.starter = true
    } else if (flag === '--json') {
      result.json = true
    } else if (flag === '--keep-in-search') {
      result.keepInSearch = true
    } else if (flag === '--dry-run') {
      result.dryRun = true
    } else if (flag === '--schemas') {
      result.schemas = true
    }
  }
  // `--library` with no name after it would otherwise read as no flag, and put the section in a
  // foundation instead.
  if (result.library === null && args.some((a) => a === '--library' || a === '--library=')) result.library = ''

  return result
}

/**
 * Main add command handler
 */
export async function add(rawArgs) {
  const nonInteractive = isNonInteractive(rawArgs)
  const args = stripNonInteractiveFlag(rawArgs)

  const prefix = getCliPrefix()

  // Find workspace root
  const rootDir = findWorkspaceRoot()
  if (!rootDir) {
    error(
      'Not in a Uniweb workspace. Run this command from a project directory.'
    )
    error('Use "uniweb create" to create a new project first.')
    process.exit(1)
  }

  // Interactive subcommand chooser when no args given
  let parsed
  if (!args.length || (args[0] && args[0].startsWith('--'))) {
    if (nonInteractive) {
      error(`Missing subcommand.\n`)
      log(
        formatOptions([
          {
            label: 'project',
            description: 'Co-located foundation + site pair'
          },
          {
            label: 'foundation',
            description: 'Component system for content authors'
          },
          { label: 'site', description: 'Content site' },
          { label: 'extension', description: 'Additional component package' },
          { label: 'library', description: 'Components and data types foundations share' },
          { label: 'section', description: 'Section type in a foundation' },
          { label: 'version', description: 'Freeze a site\'s docs as an older version' },
          {
            label: 'ci',
            description: 'CI deploy workflow for a host (e.g., GitHub Pages)'
          }
        ])
      )
      log('')
      log(
        `Usage: ${prefix} add <project|foundation|site|extension|library|section|ci> [name]`
      )
      process.exit(1)
    }

    const response = await prompts(
      {
        type: 'select',
        name: 'subcommand',
        message: 'What would you like to add?',
        choices: [
          {
            title: 'Project',
            value: 'project',
            description: 'Co-located foundation + site pair'
          },
          {
            title: 'Foundation',
            value: 'foundation',
            description: 'Component system for content authors'
          },
          { title: 'Site', value: 'site', description: 'Content site' },
          {
            title: 'Extension',
            value: 'extension',
            description: 'Additional component package'
          },
          {
            title: 'Library',
            value: 'library',
            description: 'Components and data types foundations share'
          },
          {
            title: 'Section',
            value: 'section',
            description: 'Section type in a foundation'
          },
          {
            title: 'CI workflow',
            value: 'ci',
            description: 'Deploy workflow for a host (e.g., GitHub Pages)'
          },
          {
            title: 'Version',
            value: 'version',
            description: 'Freeze a site\'s docs as an older version'
          }
        ]
      },
      {
        onCancel: () => {
          log('\nCancelled.')
          process.exit(0)
        }
      }
    )
    parsed = parseArgs([response.subcommand, ...args])
  } else {
    parsed = parseArgs(args)
  }

  // ⛔ A FOUNDATION NAMED UNDER THE RESERVED SCOPE IS REFUSED before anything is placed
  // [Diego, 2026-10-23]. The name read as `@scope/name` would otherwise be a folder
  // path, and the foundation named `name` — the scope dropped in silence.
  const reserved = ['project', 'foundation', 'extension'].includes(parsed.subcommand)
    ? reservedScopeIn(parsed.name)
    : null
  if (reserved) {
    error(`${reserved.problem}.`)
    log(
      `Add it without the scope — ${colors.cyan}${prefix} add ${parsed.subcommand} ${reserved.bare}${colors.reset} — and ` +
        `${colors.cyan}${prefix} register${colors.reset} gives it the scope of the workspace you work in.`
    )
    process.exit(1)
  }

  // Read root package.json for project name
  const rootPkg = JSON.parse(
    await readFile(join(rootDir, 'package.json'), 'utf-8').catch(() => '{}')
  )
  // ⭐ The project a package is part of: the one `--project` names — the folder it goes in,
  // `<project>/src` or `<project>/site` — else the workspace, by its root package's name. ⛔ Until
  // 2026-11-08 it was always the workspace's, so `add foundation --project shop` in a workspace of
  // projects described the foundation as "<workspace> foundation", and a site added so was named and
  // titled for the workspace.
  const projectName = parsed.project || rootPkg.name || 'my-project'

  // What this workspace installs with is a property of the repo (its lockfile), not of how the
  // CLI happened to be launched: `npx uniweb add` in a pnpm workspace wrote `npm -w` root scripts
  // and said `npm install`. The invocation decides only when there's no lockfile to read.
  const pm = detectWorkspacePm(rootDir) || detectPackageManager()

  switch (parsed.subcommand) {
    case 'project':
      await addProject(rootDir, projectName, parsed, pm)
      break
    case 'foundation':
      await addFoundation(rootDir, projectName, parsed, pm)
      break
    case 'site':
      await addSite(rootDir, projectName, parsed, pm)
      break
    case 'extension':
      await addExtension(rootDir, projectName, parsed, pm)
      break
    case 'library':
      await addLibrary(rootDir, projectName, parsed)
      break
    case 'section':
      await addSection(rootDir, parsed)
      break
    case 'ci':
      await addCi(rootDir, parsed, pm)
      break
    case 'version':
      await addVersionOfDocs(rootDir, parsed)
      break
    default:
      error(`Unknown subcommand: ${parsed.subcommand}`)
      log(
        `Valid subcommands: project, foundation, site, extension, library, section, ci, version`
      )
      process.exit(1)
  }
}

/**
 * Add a foundation to the workspace
 */
async function addFoundation(rootDir, projectName, opts, pm = 'pnpm') {
  const name = opts.name
  const existingNames = await getExistingPackageNames(rootDir)

  // Resolve placement first (path + package name) so we have everything we
  // need to validate before scaffolding. Note: `name` here may be a bare
  // name (`ui`) or a path (`foundations/ui`); resolvePlacement handles
  // both. Format validation runs on the derived package name below, not
  // on the raw input — slashes in the input are intentional path syntax.
  const placement = resolvePlacement(rootDir, name, opts, FOUNDATION_KIND)
  refuseProjectConflict(placement, 'foundation', name, opts)
  if (placement.outsideRoot) {
    error(`A package's folder must be inside the workspace: ${placement.outsideRoot}`)
    log('')
    log(`The workspace root is ${colors.bright}${rootDir}${colors.reset}.`)
    log(`A package outside it cannot be a workspace member.`)
    process.exit(1)
  }
  const { relativePath } = placement
  let { packageName } = placement
  const fullPath = join(rootDir, relativePath)

  // The foundation's own name — what it registers as, written to main.js — is
  // the name asked for, before any workspace suffix below; with `--project`, the
  // project's, which its package's `-src` is only the workspace's suffix to; with
  // none (`src`), the workspace's. ⛔ Until 2026-11-08 `--project shop` named the
  // foundation `shop-src`.
  const askedName = opts.project
    ? normalizeFoundationName(opts.project)
    : normalizeFoundationName(packageName) || normalizeFoundationName(projectName)

  // Validate the derived package name (format + reserved-name check). The
  // auto-derived `src` default is grandfathered in (`src` IS reserved
  // but `src` is the convention for "the package that lives in src/").
  if (packageName !== 'src') {
    const valid = validatePackageName(packageName)
    if (valid !== true) {
      error(valid)
      process.exit(1)
    }
  }

  // Collision check 1: target folder already exists.
  if (existsSync(fullPath)) {
    error(
      `Cannot create foundation: ${colors.bright}${relativePath}/${colors.reset} already exists.`
    )
    log('')
    log(`Pick a different name, or pass --path to choose a different folder:`)
    log(
      `  ${colors.cyan}${getCliPrefix()} add foundation <name>${colors.reset}`
    )
    log(
      `  ${colors.cyan}${getCliPrefix()} add foundation <name> --path <parent-dir>${colors.reset}`
    )
    process.exit(1)
  }

  // Collision check 2: a package with the same name already exists somewhere
  // in the workspace.
  //
  // Cross-role collisions auto-resolve. If a *site* already owns this name,
  // suffix the foundation with `-src` (matching the `add project` and
  // `add extension` precedents). The site keeps its name; the foundation
  // gets a self-documenting suffix that says "this is the source code for
  // the site that owns this name." Same-role collisions stay an error —
  // two foundations with the same name is a real "be more specific"
  // situation, not a disambiguation case.
  if (existingNames.has(packageName)) {
    const sites = await discoverSites(rootDir)
    const isSiteCollision = sites.some((s) => s.name === packageName)
    if (isSiteCollision) {
      const suffixed = `${packageName}-src`
      if (existingNames.has(suffixed)) {
        error(
          `Cannot create foundation: both ${colors.bright}${packageName}${colors.reset} and ${colors.bright}${suffixed}${colors.reset} are taken in this workspace.`
        )
        log(`Pick a different name:`)
        log(
          `  ${colors.cyan}${getCliPrefix()} add foundation <other-name>${colors.reset}`
        )
        process.exit(1)
      }
      info(
        `Package "${packageName}" is taken by a site; using "${suffixed}" for this foundation.`
      )
      packageName = suffixed
    } else {
      error(
        `Cannot create foundation: a foundation named ${colors.bright}${packageName}${colors.reset} already exists in this workspace.`
      )
      log(`Pick a different name:`)
      log(
        `  ${colors.cyan}${getCliPrefix()} add foundation <other-name>${colors.reset}`
      )
      process.exit(1)
    }
  }

  // Scaffold
  const registryName = await unclaimedFoundationName(rootDir, [
    askedName,
    normalizeFoundationName(packageName)
  ])
  await scaffoldFoundation(
    fullPath,
    {
      name: packageName,
      registryName,
      projectName,
      isExtension: false
    },
    {
      onProgress: (msg) => info(`  ${msg}`)
    }
  )

  // Apply template content if --from specified. Its main.js replaces the
  // scaffolded one, so the name is given again unless the template names it.
  if (opts.from) {
    await applyFromTemplate(opts.from, 'foundation', fullPath, projectName)
    ensureFoundationName(fullPath, registryName)
  }

  // Register the package by its exact path — unless a pattern the workspace lists
  // already covers it (`foundations/*`, `*/src`), which leaves the file as it is.
  // No glob inference: a pattern is the user's to write.
  await registerWorkspacePackage(rootDir, relativePath)

  // A foundation adds no site: at most a `build` the workspace lacks.
  const scriptsAdded = await addRootScripts(rootDir, [], await discoverSites(rootDir), pm)

  success(
    `Created foundation ${colors.bright}${packageName}${colors.reset} at ${relativePath}/`
  )
  reportRootScripts(scriptsAdded)
  log('')
  log(`Next: ${colors.cyan}${installCmd(pmToInstall(rootDir))}${colors.reset}`)
}

/** Say which root scripts an `add` wrote, since the root `package.json` is the workspace's. */
function reportRootScripts(added) {
  if (added.length) log(`  ${colors.dim}Root package.json: added ${added.join(', ')}${colors.reset}`)
}

/**
 * Stop when `--project` came with a name or a `--path` — it names the folder itself,
 * so the two disagree. Refused, never ignored (`projectConflictLines`).
 */
function refuseProjectConflict(placement, kind, name, opts) {
  if (!placement.projectConflict) return
  const [first, ...rest] = projectConflictLines(kind, name, opts, `${getCliPrefix()} add ${kind}`)
  error(first)
  for (const line of rest) log(line)
  process.exit(1)
}

/**
 * Add a site to the workspace
 */
async function addSite(rootDir, projectName, opts, pm = 'pnpm') {
  const name = opts.name
  const existingNames = await getExistingPackageNames(rootDir)

  // Resolve placement first (path + package name); see notes in addFoundation.
  const placement = resolvePlacement(rootDir, name, opts, SITE_KIND)
  refuseProjectConflict(placement, 'site', name, opts)
  if (placement.outsideRoot) {
    error(`A package's folder must be inside the workspace: ${placement.outsideRoot}`)
    log('')
    log(`The workspace root is ${colors.bright}${rootDir}${colors.reset}.`)
    log(`A package outside it cannot be a workspace member.`)
    process.exit(1)
  }
  const { relativePath } = placement
  let siteName = placement.packageName
  const fullPath = join(rootDir, relativePath)

  // Validate the package name (skip for the auto-derived 'site' default).
  if (siteName !== 'site') {
    const valid = validatePackageName(siteName)
    if (valid !== true) {
      error(valid)
      process.exit(1)
    }
  }

  // Collision check 1: target folder exists.
  if (existsSync(fullPath)) {
    error(
      `Cannot create site: ${colors.bright}${relativePath}/${colors.reset} already exists.`
    )
    log('')
    log(`Pick a different name, or pass --path to choose a different folder:`)
    log(`  ${colors.cyan}${getCliPrefix()} add site <name>${colors.reset}`)
    log(
      `  ${colors.cyan}${getCliPrefix()} add site <name> --path <parent-dir>${colors.reset}`
    )
    process.exit(1)
  }

  // Collision check 2: cross-role collisions auto-resolve with `-site`
  // suffix; same-role collisions error. See the symmetric logic in
  // addFoundation for the rationale.
  if (existingNames.has(siteName)) {
    const foundations = await discoverFoundations(rootDir)
    const isFoundationCollision = foundations.some((f) => f.name === siteName)
    if (isFoundationCollision) {
      const suffixed = `${siteName}-site`
      if (existingNames.has(suffixed)) {
        error(
          `Cannot create site: both ${colors.bright}${siteName}${colors.reset} and ${colors.bright}${suffixed}${colors.reset} are taken in this workspace.`
        )
        log(`Pick a different name:`)
        log(
          `  ${colors.cyan}${getCliPrefix()} add site <other-name>${colors.reset}`
        )
        process.exit(1)
      }
      info(
        `Package "${siteName}" is taken by a foundation; using "${suffixed}" for this site.`
      )
      siteName = suffixed
    } else {
      error(
        `Cannot create site: a site named ${colors.bright}${siteName}${colors.reset} already exists in this workspace.`
      )
      log(`Pick a different name:`)
      log(
        `  ${colors.cyan}${getCliPrefix()} add site <other-name>${colors.reset}`
      )
      process.exit(1)
    }
  }

  // Resolve foundation
  const foundation = await resolveFoundation(rootDir, opts.foundation)

  if (foundation) {
    // Compute relative path from site to foundation
    const foundationPath = computeFoundationPath(relativePath, foundation.path)

    // Scaffold
    await scaffoldSite(
      fullPath,
      {
        name: siteName,
        projectName,
        foundationName: foundation.name,
        foundationPath,
        foundationRef: foundation.name
      },
      {
        onProgress: (msg) => info(`  ${msg}`)
      }
    )
  } else {
    // No foundation — scaffold without wiring
    await scaffoldSite(
      fullPath,
      {
        name: siteName,
        projectName,
        foundationName: '',
        foundationPath: ''
      },
      {
        onProgress: (msg) => info(`  ${msg}`)
      }
    )
    log(
      `  ${colors.yellow}⚠ No foundation wired. Add one later with: uniweb add foundation${colors.reset}`
    )
  }

  // Apply template content if --from specified
  if (opts.from) {
    await applyFromTemplate(opts.from, 'site', fullPath, projectName)
  }

  // Register the package by exact path, unless a listed pattern covers it already.
  await registerWorkspacePackage(rootDir, relativePath)

  // The new site's scripts, and nothing else (discovered after registration, so it is listed)
  const sites = await discoverSites(rootDir)
  let added = sites.find((s) => s.path === relativePath)
  if (!added) sites.push((added = { name: siteName, path: relativePath }))
  const scriptsAdded = await addRootScripts(rootDir, [added], sites, pm)

  if (foundation) {
    success(
      `Created site ${colors.bright}${siteName}${colors.reset} at ${relativePath}/ → foundation '${foundation.name}'`
    )
  } else {
    success(
      `Created site ${colors.bright}${siteName}${colors.reset} at ${relativePath}/`
    )
  }
  reportRootScripts(scriptsAdded)
  log('')
  log(
    `Next: ${colors.cyan}${installCmd(pmToInstall(rootDir))} && uniweb dev ${siteName}${colors.reset}`
  )
  if (!opts.from) {
    log('')
    log(
      `${colors.dim}To add your first page, create ${relativePath}/pages/home/page.yml and a .md file.${colors.reset}`
    )
    log(
      `${colors.dim}Or use --from to start with template content: uniweb add site --from starter${colors.reset}`
    )
  }
}

/**
 * Add an extension to the workspace
 */
async function addExtension(rootDir, projectName, opts, pm = 'pnpm') {
  let name = opts.name
  const existingNames = await getExistingPackageNames(rootDir)

  // A name is asked for unless one is given, or `--path` names the folder.
  if (!name && !opts.path) {
    if (isNonInteractive(process.argv)) {
      error(`Missing extension name.\n`)
      log(`Usage: ${getCliPrefix()} add extension <name>`)
      process.exit(1)
    }

    const response = await prompts(
      {
        type: 'text',
        name: 'name',
        message: 'Extension name:',
        validate: (value) => validatePackageName(value)
      },
      {
        onCancel: () => {
          log('\nCancelled.')
          process.exit(0)
        }
      }
    )
    name = response.name
  }

  // ⭐ Placed by the rule `add foundation` follows (utils/placement.js): the folder
  // you name is the folder created — `effects` → effects/, `extensions/effects` →
  // extensions/effects/ — and `--path` is the folder it goes in.
  const placement = resolvePlacement(rootDir, name, opts, EXTENSION_KIND)
  refuseProjectConflict(placement, 'extension', name, opts)
  if (placement.outsideRoot) {
    error(`A package's folder must be inside the workspace: ${placement.outsideRoot}`)
    log('')
    log(`The workspace root is ${colors.bright}${rootDir}${colors.reset}.`)
    log(`A package outside it cannot be a workspace member.`)
    process.exit(1)
  }
  const { relativePath } = placement
  // The extension's own name: the last segment of the folder.
  name = placement.packageName

  // Reject reserved names (format + reserved check only — collisions handled at package name level)
  const valid = validatePackageName(name)
  if (valid !== true) {
    error(valid)
    process.exit(1)
  }

  // Auto-suffix package name if it collides with an existing package
  const extensionPackageName = existingNames.has(name)
    ? resolveUniqueName(name, '-ext', existingNames)
    : name

  const fullPath = join(rootDir, relativePath)

  if (existsSync(fullPath)) {
    error(
      `Cannot create extension: ${colors.bright}${relativePath}/${colors.reset} already exists.`
    )
    log('')
    log(`Pick a different name, or pass --path to choose a different folder.`)
    process.exit(1)
  }

  // Scaffold foundation with extension flag. Its name — what it registers as —
  // is the one asked for, not the package's suffixed one, unless a foundation in
  // the workspace already registers as that.
  const registryName = await unclaimedFoundationName(rootDir, [
    normalizeFoundationName(name),
    normalizeFoundationName(extensionPackageName)
  ])
  await scaffoldFoundation(
    fullPath,
    {
      name: extensionPackageName,
      registryName,
      projectName,
      isExtension: true
    },
    {
      onProgress: (msg) => info(`  ${msg}`)
    }
  )

  // Apply template content if --from specified
  if (opts.from) {
    await applyFromTemplate(opts.from, 'extension', fullPath, projectName)
    ensureFoundationName(fullPath, registryName)
  }

  // Register the folder it is in, as add foundation does
  await registerWorkspacePackage(rootDir, relativePath)

  // Wire extension to site:
  //   - --site <name>: explicit, wire it.
  //   - exactly one site: silent auto-wire (intent is unambiguous).
  //   - multiple sites, interactive: single-select prompt (extensions are
  //     typically per-site specialization — pick which site).
  //   - multiple sites, non-interactive: don't wire silently. Print a
  //     warning so the user/agent knows wiring is pending, and exit 0
  //     (the extension itself is fine).
  //   - no sites: print a note and exit 0.
  // ⭐ And only when that site can load it (extensionUnreachable): an entry the
  // build cannot serve would build with a warning and 404 at runtime.
  let wiredSite = null
  let unwiredReason = null
  let target = null
  const sites = await discoverSites(rootDir)
  if (opts.site) {
    target = sites.find((s) => s.name === opts.site) || null
    if (!target) {
      unwiredReason = `Could not find site '${opts.site}' to wire this extension to. Available: ${sites.map((s) => s.name).join(', ') || 'none'}.`
    }
  } else if (sites.length === 1) {
    target = sites[0]
  } else if (sites.length > 1) {
    if (isNonInteractive(process.argv)) {
      unwiredReason = `Multiple sites in workspace; extension not wired. Re-run with --site <name>, or edit <site>/site.yml::extensions: manually.`
    } else {
      const sortedSites = [...sites].sort((a, b) =>
        a.name.localeCompare(b.name)
      )
      const response = await prompts(
        {
          type: 'select',
          name: 'site',
          message: 'Which site is this extension for?',
          choices: sortedSites.map((s) => ({
            title: s.name,
            description: s.path,
            value: s.name
          }))
        },
        {
          onCancel: () => {
            log('\nCancelled.')
            process.exit(0)
          }
        }
      )
      target = sites.find((s) => s.name === response.site) || null
    }
  } else {
    unwiredReason = `No site in this workspace yet. Wire this extension into a site's site.yml::extensions: once you create one.`
  }
  if (target) {
    unwiredReason = extensionUnreachable(rootDir, target, name, fullPath)
    if (!unwiredReason) {
      wiredSite = await wireExtensionToSite(rootDir, target.name, relativePath)
    }
  }

  // An extension adds no site, so the list read above stands: at most a `build` the workspace lacks.
  const scriptsAdded = await addRootScripts(rootDir, [], sites, pm)

  let msg = `Created extension '${name}' at ${relativePath}/`
  if (wiredSite) {
    msg += ` → wired to site '${wiredSite}'`
  }
  success(msg)
  if (unwiredReason) {
    log(`  ${colors.yellow}⚠ ${unwiredReason}${colors.reset}`)
  }
  reportRootScripts(scriptsAdded)
  log('')
  log(`Next: ${colors.cyan}${installCmd(pmToInstall(rootDir))}${colors.reset}`)
}

/**
 * Add a co-located foundation + site pair to the workspace
 */
async function addProject(rootDir, projectName, opts, pm = 'pnpm') {
  let name = opts.name
  const existingNames = await getExistingPackageNames(rootDir)

  // Validate name format
  if (name) {
    const valid = validatePackageName(name)
    if (valid !== true) {
      error(valid)
      process.exit(1)
    }
  }

  // Interactive name prompt when name not provided
  if (!name) {
    if (isNonInteractive(process.argv)) {
      error(`Missing project name.\n`)
      log(`Usage: ${getCliPrefix()} add project <name>`)
      process.exit(1)
    }

    const response = await prompts(
      {
        type: 'text',
        name: 'name',
        message: 'Project name:',
        validate: (value) => validatePackageName(value)
      },
      {
        onCancel: () => {
          log('\nCancelled.')
          process.exit(0)
        }
      }
    )
    name = response.name
  }

  // Check directory doesn't already exist
  const projectDir = join(rootDir, name)
  if (existsSync(projectDir)) {
    error(`Directory already exists: ${name}/`)
    process.exit(1)
  }

  // Compute package names. Co-located projects use the `-src` / `-site`
  // suffix convention so package names are unique within the workspace.
  // The folder structure inside the project is `src/` + `site/`, mirroring
  // the single-project default layout.
  const foundationPkgName = `${name}-src`
  const sitePkgName = `${name}-site`

  // Check package name collisions
  for (const pkgName of [foundationPkgName, sitePkgName]) {
    if (existingNames.has(pkgName)) {
      error(`Package name '${pkgName}' already exists in this workspace.`)
      process.exit(1)
    }
  }

  // `--from <path>` to a project of this workspace makes a copy of it, not a project from a template.
  if (opts.from) {
    const source = sourceOfFrom(opts.from, process.cwd())
    if (source.kind === 'missing') {
      error(`No directory at ${opts.from}. Give --from the path of a project in this workspace (./marketing), or a template.`)
      process.exit(1)
    }
    if (source.kind === 'project') {
      await addProjectFromCopy(rootDir, name, source.dir, opts, pm, existingNames)
      return
    }
    if (source.note) info(source.note)
  }

  const progressCb = (msg) => info(`  ${msg}`)

  // Scaffold foundation (folder: src/, package name: <project>-src, name — what
  // it registers as — <project>)
  info(`Creating foundation: ${foundationPkgName}...`)
  const registryName = await unclaimedFoundationName(rootDir, [
    normalizeFoundationName(name),
    normalizeFoundationName(foundationPkgName)
  ])
  await scaffoldFoundation(
    join(projectDir, 'src'),
    {
      name: foundationPkgName,
      registryName,
      projectName: name,
      isExtension: false
    },
    { onProgress: progressCb }
  )

  // Scaffold site
  info(`Creating site: ${sitePkgName}...`)
  await scaffoldSite(
    join(projectDir, 'site'),
    {
      name: sitePkgName,
      projectName: name,
      foundationName: foundationPkgName,
      foundationPath: 'file:../src',
      foundationRef: foundationPkgName
    },
    { onProgress: progressCb }
  )

  // Apply template content if --from specified
  if (opts.from) {
    await applyFromTemplate(
      opts.from,
      'foundation',
      join(projectDir, 'src'),
      name
    )
    ensureFoundationName(join(projectDir, 'src'), registryName)
    await applyFromTemplate(
      opts.from,
      'site',
      join(projectDir, 'site'),
      name
    )
  }

  // The co-located patterns — each added only if what it lists is not covered yet
  // (a workspace listing `*/src` and `*/sites/*` keeps its file as it is for `src/`).
  await registerWorkspacePackage(rootDir, `${name}/src`, { entry: '*/src' })
  await registerWorkspacePackage(rootDir, `${name}/site`, { entry: '*/site' })

  // The new site's scripts, and nothing else
  const sites = await discoverSites(rootDir)
  let added = sites.find((s) => s.path === `${name}/site`)
  if (!added) sites.push((added = { name: sitePkgName, path: `${name}/site` }))
  const scriptsAdded = await addRootScripts(rootDir, [added], sites, pm)

  success(`Created project '${name}' at ${name}/`)
  log(
    `  ${colors.dim}Foundation: ${name}/src/ (${foundationPkgName})${colors.reset}`
  )
  log(`  ${colors.dim}Site: ${name}/site/ (${sitePkgName})${colors.reset}`)
  reportRootScripts(scriptsAdded)
  log('')
  log(
    `Next: ${colors.cyan}${installCmd(pmToInstall(rootDir))} && uniweb dev ${sitePkgName}${colors.reset}`
  )
}

/**
 * `add project <name> --from <path>`: a new project from a copy of one in this workspace — a new site
 * at its first push and a new foundation at its first release (`./add-project-copy.js`).
 */
async function addProjectFromCopy(rootDir, name, fromDir, opts, pm, existingNames) {
  const from = relative(process.cwd(), fromDir) || '.'
  const result = await copyProject(rootDir, name, fromDir, {
    existingNames,
    taken: await takenFoundationNames(rootDir),
    dryRun: opts.dryRun
  })
  if (!result.ok) {
    error(result.reason)
    process.exit(1)
  }
  const { plan } = result
  const scope = /^(@[^/]+)\//.exec(plan.foundationName.to)?.[1]
  let scriptsAdded = null

  if (opts.dryRun) {
    info(`Would create project '${name}' at ${name}/, a copy of ${from}/ (dry run: nothing written)`)
  } else {
    await registerWorkspacePackage(rootDir, `${name}/src`, { entry: '*/src' })
    await registerWorkspacePackage(rootDir, `${name}/site`, { entry: '*/site' })
    const sites = await discoverSites(rootDir)
    let added = sites.find((s) => s.path === `${name}/site`)
    if (!added) sites.push((added = { name: plan.packages.site, path: `${name}/site` }))
    scriptsAdded = await addRootScripts(rootDir, [added], sites, pm)
    success(`Created project '${name}' at ${name}/, a copy of ${from}/`)
  }
  log(`  ${colors.dim}Foundation: ${plan.to.foundation}/ (${plan.packages.foundation}), a new foundation named ${plan.foundationName.to}${colors.reset}`)
  log(`  ${colors.dim}Site: ${plan.to.site}/ (${plan.packages.site}), a new site at its first push${colors.reset}`)
  log(`  ${colors.dim}Not copied: the original's sync.json, deploy.yml and .uniweb/ (its caches and dev server record), node_modules and dist${colors.reset}`)
  if (scriptsAdded) reportRootScripts(scriptsAdded)
  if (!opts.dryRun && !plan.resolvesToCopy) {
    log(`${colors.yellow}!${colors.reset} The copied site.yml doesn't name the copy's foundation: set \`foundation: ${plan.packages.foundation}\` in ${plan.to.site}/site.yml.`)
  }
  log('')
  if (plan.synced) {
    log(`The copy holds ${plan.from.site}/ as its files are here. If the site was edited in Uniweb App since your last \`uniweb pull\` there, pull it and copy again.`)
    log(`Secrets belong to the original's site: set each again in the new one (\`uniweb site secret\`) before it publishes.`)
  }
  if (plan.asksForBackend) {
    log(`The site asks for the \`backend\` service: its first publish gives it an Application Engine of its own, without the original's members or their data.`)
  }
  log(`The data schemas the foundation owns are named by its scope${scope ? ` (${scope})` : ''}, not by the foundation, so both foundations share them.`)
  log('')
  log(
    opts.dryRun
      ? `To make it: ${colors.cyan}uniweb add project ${name} --from ${opts.from}${colors.reset}`
      : `Next: ${colors.cyan}${installCmd(pmToInstall(rootDir))} && cd ${name}/site && uniweb push${colors.reset}`
  )
}

/**
 * Resolve which foundation to wire a site to
 */
async function resolveFoundation(rootDir, foundationFlag) {
  const foundations = await discoverFoundations(rootDir)

  if (foundationFlag) {
    // Find by name
    const found = foundations.find((f) => f.name === foundationFlag)
    if (found) return found

    // Not found — could be a URL or new foundation
    error(`Foundation '${foundationFlag}' not found in workspace.`)
    log(
      `Available foundations: ${foundations.map((f) => f.name).join(', ') || 'none'}`
    )
    process.exit(1)
  }

  if (foundations.length === 0) {
    return null
  }

  if (foundations.length === 1) {
    info(`Using foundation: ${foundations[0].name}`)
    return foundations[0]
  }

  // Multiple foundations — prompt (or fail in non-interactive mode)
  if (isNonInteractive(process.argv)) {
    error(`Multiple foundations found. Specify which to use:\n`)
    log(
      formatOptions(
        foundations.map((f) => ({
          label: f.name,
          description: f.path
        }))
      )
    )
    log('')
    log(`Usage: ${getCliPrefix()} add site <name> --foundation <name>`)
    process.exit(1)
  }

  const response = await prompts(
    {
      type: 'select',
      name: 'foundation',
      message: 'Which foundation should this site use?',
      choices: foundations.map((f) => ({
        title: f.name,
        description: f.path,
        value: f
      }))
    },
    {
      onCancel: () => {
        log('\nCancelled.')
        process.exit(0)
      }
    }
  )

  return response.foundation
}

/**
 * Compute the file: path from site to foundation
 */
function computeFoundationPath(sitePath, foundationPath) {
  // Compute relative path from site dir to foundation dir
  const rel = relative(sitePath, foundationPath)
  return `file:${rel}`
}

/**
 * The first of `candidates` that no foundation or extension in the workspace
 * registers as — null when each is taken or missing, and `uniweb register` asks.
 *
 * A package name is kept unique by suffixing (`ui-ext`), but what a package
 * REGISTERS as is its main.js name: two foundations named `ui` in one workspace
 * would both register `@org/ui`, and the second would land on the first's
 * version. Compared without scope, so `@acme/ui` counts as `ui`.
 *
 * @param {string} rootDir
 * @param {Array<string|null>} candidates
 * @returns {Promise<string|null>}
 */
async function unclaimedFoundationName(rootDir, candidates) {
  const taken = new Set()
  for (const f of await discoverFoundations(rootDir)) {
    try {
      const { name } = await readFoundationName(join(rootDir, f.path))
      if (name) taken.add(name.replace(/^@[^/]+\//, ''))
    } catch {
      // An unreadable main.js — the build reports it; it claims no name here.
    }
  }
  return candidates.find((c) => c && !taken.has(c)) || null
}

/**
 * Apply content from a template to a scaffolded package
 *
 * @param {string} templateId - Template identifier (official name, local path, npm, github)
 * @param {string} packageType - 'foundation', 'site', or 'extension'
 * @param {string} targetDir - Absolute path to the scaffolded package
 * @param {string} projectName - Project name for template context
 */
async function applyFromTemplate(
  templateId,
  packageType,
  targetDir,
  projectName
) {
  info(`Resolving template: ${templateId}...`)

  const resolved = await resolveTemplate(templateId, {
    onProgress: (msg) => info(`  ${msg}`)
  })

  try {
    const metadata = await validateTemplate(resolved.path)

    // Look in contentDirs for matching package type
    const match =
      metadata.contentDirs.find((d) => d.type === packageType) ||
      metadata.contentDirs.find((d) => d.name === packageType)
    const contentDir = match ? match.dir : null

    if (contentDir) {
      info(`Applying ${metadata.name} content...`)
      await applyContent(
        contentDir,
        targetDir,
        {
          projectName,
          versions: getVersionsForTemplates()
        },
        { onProgress: (msg) => info(`  ${msg}`) }
      )

      await applyTemplateMetadata(targetDir, metadata, { type: packageType, name: match.name })

      // If site content applied, inform about expected section types
      if (packageType === 'site' && metadata.components) {
        log('')
        info(
          `This template expects section types: ${metadata.components.join(', ')}`
        )
        info(`Make sure your foundation provides them.`)
      }
    } else {
      info(
        `Template '${metadata.name}' has no ${packageType} content to apply.`
      )
    }
  } finally {
    if (resolved.cleanup) await resolved.cleanup()
  }
}

/**
 * Why `site` cannot load the extension just made at `extensionDir` — or null when
 * it can. A site loads `/<name>/entry.js` from the folder `@uniweb/build` finds for
 * `<name>` (`findSiteExtension`): `<name>/` or `extensions/<name>/`, in the folder
 * the site is in or one above it, up to the workspace root. The build, prerender
 * and the dev server follow that rule, so `add` asks it rather than restating it.
 *
 * ⛔ Until 2026-10-13 this was a copy of the rule, judged from the workspace root
 * while the build looked only in the folder the site is in — so a site at
 * `sites/main` was wired to `extensions/effects`, and its build could not find it.
 *
 * @param {string} rootDir
 * @param {{ name: string, path: string }} site - `path` relative to `rootDir`
 * @param {string} name - the extension's folder name: its URL's first segment
 * @param {string} extensionDir - absolute
 * @returns {string|null}
 */
function extensionUnreachable(rootDir, site, name, extensionDir) {
  const found = findSiteExtension(name, join(rootDir, site.path))
  if (found && realpathSync(found) === realpathSync(extensionDir)) return null
  const here = relative(rootDir, extensionDir)
  if (found) {
    return (
      `Site '${site.name}' would load the nearer extension named '${name}', at ` +
      `${relative(rootDir, found)}/ — not ${here}/. Rename one of them.`
    )
  }
  return (
    `A site loads a workspace extension from /${name}/entry.js, which the build finds in ` +
    `${name}/ or extensions/${name}/ in the folder the site is in or a folder above it, up to ` +
    `the workspace root. For ${site.path}/ that is not ${here}/: move the folder there, or list a ` +
    `URL where the built extension is served under ${site.path}/site.yml::extensions:.`
  )
}

/**
 * Wire an extension URL to a site's site.yml
 */
async function wireExtensionToSite(rootDir, siteName, extensionFolder) {
  // Find the site directory
  const sites = await discoverSites(rootDir)
  const site = sites.find((s) => s.name === siteName)
  if (!site) {
    info(`Could not find site '${siteName}' to wire extension.`)
    return null
  }

  const siteYmlPath = join(rootDir, site.path, 'site.yml')
  if (!existsSync(siteYmlPath)) {
    info(`No site.yml found at ${site.path}`)
    return null
  }

  try {
    const content = await readFile(siteYmlPath, 'utf-8')
    const config = yaml.load(content) || {}

    // ⭐ The site loads it from its own origin at `/<name>/entry.js`, `<name>`
    // being the extension's folder: the build finds that extension by name
    // (`@uniweb/build`, findSiteExtension — the caller has checked it finds THIS
    // one), copies its build into the site's output there, and prerender and the
    // dev server load it from the same place — the form the `extensions`
    // template declares.
    // ⛔ Until 2026-10-08 this wrote `/<folder>/dist/entry.js`, which that lookup
    // reads as an extension named after the folder's FIRST segment —
    // `/extensions/effects/dist/entry.js` as one named `extensions` — so the
    // build warned it found no build, and the site 404'd on the file.
    const extensionUrl = `/${basename(extensionFolder)}/entry.js`
    if (!config.extensions) {
      config.extensions = []
    }
    if (!config.extensions.includes(extensionUrl)) {
      config.extensions.push(extensionUrl)
    }

    await writeFile(
      siteYmlPath,
      yaml.dump(config, { flowLevel: -1, quotingType: "'" })
    )
    return siteName
  } catch (err) {
    info(`Warning: Could not update site.yml: ${err.message}`)
    return null
  }
}

/**
 * Add a section type to a foundation, or with `--library`, to a library its foundations pass it on from
 */
async function addSection(rootDir, opts) {
  setAddJsonMode(opts.json)
  if (opts.library === '') {
    error(`--library takes the library's folder or name: ${getCliPrefix()} add section <Name> --library libraries/ui`)
    process.exit(1)
  }
  let name = opts.name

  // Interactive name prompt when not provided
  if (!name) {
    if (isNonInteractive(process.argv)) {
      error(`Missing section name.\n`)
      log(`Usage: ${getCliPrefix()} add section <Name>`)
      log(`\nSection names use PascalCase: Hero, FeatureGrid, CallToAction`)
      process.exit(1)
    }

    const response = await prompts(
      {
        type: 'text',
        name: 'name',
        message: 'Section name (PascalCase):',
        validate: (value) =>
          /^[A-Z][a-zA-Z0-9]*$/.test(value) ||
          'Use PascalCase: Hero, FeatureGrid, CallToAction'
      },
      {
        onCancel: () => {
          log('\nCancelled.')
          process.exit(0)
        }
      }
    )
    name = response.name
  }

  // Validate PascalCase
  if (!/^[A-Z][a-zA-Z0-9]*$/.test(name)) {
    error(
      `Section name must be PascalCase (e.g., Hero, FeatureGrid, CallToAction).`
    )
    process.exit(1)
  }

  // In a library: the type is the library's, and each foundation passes it on.
  if (opts.library) {
    const { sectionDir, starterResult } = await addLibrarySection(rootDir, { ...opts, name })
    if (opts.starter) await printStarter({ name, sectionDir, opts, scaffolded: !!starterResult })
    return
  }

  // Find the foundation
  const foundations = await discoverFoundations(rootDir)
  let foundation

  if (foundations.length === 0) {
    error('No foundation found in this workspace.')
    log(`Create one first: ${getCliPrefix()} add foundation`)
    process.exit(1)
  } else if (foundations.length === 1) {
    foundation = foundations[0]
  } else if (opts.foundation) {
    foundation = foundations.find((f) => f.name === opts.foundation)
    if (!foundation) {
      error(`Foundation '${opts.foundation}' not found.`)
      log(`Available: ${foundations.map((f) => f.name).join(', ')}`)
      process.exit(1)
    }
  } else if (isNonInteractive(process.argv)) {
    error(`Multiple foundations found. Specify which to use:\n`)
    log(
      formatOptions(
        foundations.map((f) => ({ label: f.name, description: f.path }))
      )
    )
    log('')
    log(`Usage: ${getCliPrefix()} add section ${name} --foundation <name>`)
    process.exit(1)
  } else {
    const response = await prompts(
      {
        type: 'select',
        name: 'foundation',
        message: 'Which foundation?',
        choices: foundations.map((f) => ({
          title: f.name,
          description: f.path,
          value: f
        }))
      },
      {
        onCancel: () => {
          log('\nCancelled.')
          process.exit(0)
        }
      }
    )
    foundation = response.foundation
  }

  // Resolve sections directory — source root comes from package.json::main
  // (works for both nested `src/` layouts and flat layouts).
  const foundationDir = join(rootDir, foundation.path)
  const foundationSrc = resolveFoundationSrcPath(foundationDir)
  const sectionsDir = join(foundationSrc, 'sections')
  const sectionDir = join(sectionsDir, name)
  const relSectionPath = relative(foundationDir, sectionDir)

  // ⭐ `--starter` ON AN EXISTING SECTION IS NOT AN ERROR. The flag asks one
  // question — *what content would an author start this section with?* — and a
  // section type that already exists is the case where it has a real `content:`
  // declaration to answer from. Refusing here would make the flag testable only
  // against stubs, which is the one case where the answer is least interesting.
  // Nothing is scaffolded and nothing is overwritten on this path.
  if (existsSync(sectionDir)) {
    if (opts.starter) {
      await printStarter({ name, sectionDir, opts, scaffolded: false })
      return
    }
    error(
      `Section '${name}' already exists at ${foundation.path}/${relSectionPath}/`
    )
    log(`  ${colors.dim}--starter generates starter content for it without touching the files.${colors.reset}`)
    process.exit(1)
  }

  const bare = bareSectionFile(sectionDir)
  if (bare) {
    error(`Section '${name}' already exists at ${foundation.path}/${relative(foundationDir, bare)}`)
    process.exit(1)
  }

  // Create section directory and files. In an extension that keeps its classes to its sections, as `add
  // extension` writes it, a section type puts that class on its outermost element, or has no styles.
  const { classesKeptTo } = await import('@uniweb/build')
  const within = /^\.([\w-]+)$/.exec(classesKeptTo?.(join(foundationSrc, 'styles.css')) ?? '')?.[1]
  const starterResult = await writeSection({ name, sectionDir, starter: opts.starter, within })

  success(`Created section '${name}' at ${foundation.path}/${relSectionPath}/`)
  log(
    `  ${colors.dim}index.jsx${colors.reset}  — component (customize the JSX)`
  )
  log(
    `  ${colors.dim}meta.js${colors.reset}    — metadata (add content expectations, params, presets)`
  )
  if (foundations.length === 1) {
    log('')
    log(
      `${colors.dim}The dev server will pick it up automatically.${colors.reset}`
    )
  }
  log('')
  log(`Before editing it: ${colors.cyan}${getCliPrefix()} guide foundation${colors.reset}`)

  if (starterResult) await printStarter({ name, sectionDir, opts, scaffolded: true })
}

/**
 * Print a section type's starter content, from the `meta.js` in `sectionDir`. For a type just
 * scaffolded (`scaffolded`), it is generated again against the declaration just written, so what is
 * printed is what the section's own `meta.js` now asks for rather than the family's guess: the two
 * agree here, and saying it from the file keeps them so.
 */
async function printStarter({ name, sectionDir, opts, scaffolded }) {
  const { markdown, result } = await generateStarter({
    name,
    sectionDir,
    preset: opts.preset,
    json: opts.json,
    write: opts.write,
  })
  if (opts.json) return
  if (scaffolded) {
    log('')
    log(`${colors.dim}Starter content for a page section:${colors.reset}`)
  }
  if (!opts.write) log('\n' + markdown.trimEnd())
  reportStarter(result, { write: opts.write })
  if (!scaffolded) return
  // The stub component reads three elements. The declaration may name more, because it comes from
  // the family rather than from the stub: say so, rather than leave a developer wondering why half
  // the content they were just handed renders as nothing.
  const stubReads = new Set(['title', 'paragraphs', 'links'])
  const unread = Object.keys(result.content).filter((slot) => !stubReads.has(slot))
  if (unread.length) {
    log(
      `  ${colors.dim}index.jsx reads title, paragraphs and links — extend it for: ${unread.join(', ')}${colors.reset}`
    )
    log('')
  }
}

/**
 * Add a CI deploy workflow for a host adapter.
 *
 * Wires through the host-adapter registry: each adapter optionally
 * exports `initCi({ rootDir, site, packageManager, nodeVersion, pnpmVersion })`
 * returning `{ files, postInstructions }`. The CLI handles file writes,
 * --force overwrite, and consistent output. Today only github-pages
 * implements initCi; the registry's other adapters (cloudflare-pages,
 * vercel, s3-cloudfront, generic-static) error out with a clear message
 * and can plug in later.
 */
async function addCi(rootDir, opts, pm = 'pnpm') {
  // ⛔ A PROJECT THAT IS A FOLDER OF A LARGER REPOSITORY gets no workflow: GitHub runs workflows
  // only from a repository's top, and this writes into the project's own `.github/`, where it
  // would never run. Refused rather than written, for now [Diego, 2026-10-26: "refuse for now"] —
  // measured on a repository of client projects, one of which carried a GitHub Pages workflow
  // from its old repository that had not run since it moved.
  const repo = repoOf(rootDir)
  if (repo?.prefix) {
    error(`Not added: this project is the folder ${repo.path} of the repository at ${repo.top}.`)
    log(`  GitHub runs workflows only from the top of a repository (${relative(rootDir, join(repo.top, '.github', 'workflows'))}/),`)
    log(`  so one written in this project's own .github/ would never run.`)
    log(`  Deploy from a repository of its own, or by hand from here: uniweb deploy --host=<adapter>.`)
    process.exit(1)
  }

  // Lazy-load the host registry so the CLI doesn't pay this import on
  // every add invocation.
  let getAdapter, listAdapters
  try {
    ;({ getAdapter, listAdapters } = await import('@uniweb/build/hosts'))
  } catch (err) {
    // ⛔ Keep the reason. A bare `catch {}` here printed one line for three
    // different failures — the package is absent, the `./hosts` subpath is
    // not exported by the installed version, or the module threw while
    // evaluating — and they have different remedies.
    error(`Failed to load the host adapter registry from @uniweb/build/hosts.`)
    error(`  ${err.message}`)
    if (err.code === 'ERR_MODULE_NOT_FOUND') {
      error(`  Install the workspace's dependencies, or upgrade @uniweb/build.`)
    }
    process.exit(1)
  }

  // What the workflow publishes. 'foundation' scaffolds the versioned
  // distribution path (foundations/<name>/<version>/entry.js) — the free
  // alternative to the catalog for a foundation product. Resolved BEFORE
  // the host, because it narrows which hosts are even eligible.
  const target = opts.target || 'site'
  if (!['site', 'foundation'].includes(target)) {
    error(`Unknown --target '${target}'. Expected 'site' or 'foundation'.`)
    process.exit(1)
  }

  // Every adapter that can scaffold CI for this target. Derived from
  // capability, never a hardcoded list — an adapter that grows an initCi
  // shows up here with no edit to this file.
  const ciHosts = listAdapters()
    .map((name) => getAdapter(name))
    .filter((a) => typeof a.initCi === 'function')
    .filter((a) =>
      target === 'foundation' ? a.display?.foundationCi === true : true
    )
    .sort((a, b) => (a.display?.order ?? 999) - (b.display?.order ?? 999))

  if (ciHosts.length === 0) {
    error(`No host can scaffold CI for a ${target}.`)
    process.exit(1)
  }

  let host = opts.host
  if (!host) {
    if (ciHosts.length === 1) {
      host = ciHosts[0].name
    } else if (isNonInteractive(process.argv)) {
      error('`uniweb add ci` needs a host.')
      log(`Available: ${ciHosts.map((a) => a.name).join(', ')}`)
      process.exit(1)
    } else {
      const choice = await prompts(
        {
          type: 'select',
          name: 'host',
          message: 'Which host should the workflow deploy to?',
          choices: ciHosts.map((a) => ({
            title:
              `${a.display?.title || a.name} · ${a.display?.qualifier || ''}`
                .trim()
                .replace(/ ·\s*$/, ''),
            description: a.display?.summary,
            value: a.name
          }))
        },
        {
          onCancel: () => {
            log('\nCancelled.')
            process.exit(0)
          }
        }
      )
      host = choice.host
    }
  }

  let adapter
  try {
    adapter = getAdapter(host)
  } catch (err) {
    error(err.message)
    process.exit(1)
  }

  if (typeof adapter.initCi !== 'function') {
    error(`Host '${host}' does not provide a CI workflow.`)
    log(`Hosts that do: ${ciHosts.map((a) => a.name).join(', ')}`)
    log(
      `Others are dashboard-driven — connect the repo in the host's UI instead.`
    )
    process.exit(1)
  }

  // Guard the explicit-host case. Without this, `--host netlify --target
  // foundation` would call an initCi that ignores `target` and silently
  // scaffold a SITE workflow — the wrong artifact, with no error.
  if (target === 'foundation' && adapter.display?.foundationCi !== true) {
    error(`Host '${host}' cannot publish a foundation.`)
    log(`Hosts that can: ${ciHosts.map((a) => a.name).join(', ')}`)
    log('')
    log('Foundation publishing needs permanent versioned URLs, which the')
    log('gh-pages branch layout provides. Other hosts overwrite on deploy.')
    process.exit(1)
  }

  if (target === 'foundation') {
    return addFoundationCi(rootDir, { ...opts, host }, adapter, pm)
  }

  // Validate --domain (lightweight: must look like a hostname). The
  // adapter decides what to do with it; today only github-pages uses
  // it (writes a CNAME, switches UNIWEB_BASE to root).
  if (opts.domain && !isLikelyDomain(opts.domain)) {
    error(`Invalid --domain value: '${opts.domain}'`)
    log(
      `Expected a bare hostname (e.g., 'mysite.com' or 'docs.mysite.com'). No scheme, no path.`
    )
    process.exit(1)
  }

  // If --domain wasn't passed, fall back to whatever's already in
  // deploy.yml's targets.<host>.domain. Lets re-running `add ci` (e.g.,
  // to refresh the workflow after a CLI upgrade) keep the domain
  // without the user re-typing it.
  const { loadDeployYml } = await import('@uniweb/build/site')
  let resolvedDomain = opts.domain

  // Resolve site: --site flag, single site auto, prompt, or error.
  const sites = await discoverSites(rootDir)
  if (sites.length === 0) {
    error(
      'No site found in this workspace. Add one with `uniweb add site` first.'
    )
    process.exit(1)
  }

  let site
  if (opts.site) {
    site = sites.find((s) => s.name === opts.site)
    if (!site) {
      error(`Site '${opts.site}' not found.`)
      log(`Available sites: ${sites.map((s) => s.name).join(', ')}`)
      process.exit(1)
    }
  } else if (sites.length === 1) {
    site = sites[0]
  } else if (isNonInteractive(process.argv)) {
    error(`Multiple sites in workspace. Specify --site <name>.`)
    log(`Available sites: ${sites.map((s) => s.name).join(', ')}`)
    process.exit(1)
  } else {
    const sortedSites = [...sites].sort((a, b) => a.name.localeCompare(b.name))
    const response = await prompts(
      {
        type: 'select',
        name: 'site',
        message: 'Which site should the workflow build?',
        choices: sortedSites.map((s) => ({
          title: s.name,
          description: s.path,
          value: s
        }))
      },
      {
        onCancel: () => {
          log('\nCancelled.')
          process.exit(0)
        }
      }
    )
    site = response.site
  }

  // Read node version from root package.json engines.node if pinned;
  // otherwise default to 22, the framework's own floor (>=22.12).
  const rootPkg = JSON.parse(
    await readFile(join(rootDir, 'package.json'), 'utf-8').catch(() => '{}')
  )
  const { nodeVersion, pnpmVersion } = ciToolchain(rootDir, rootPkg, pm)

  const siteDir = join(rootDir, site.path)
  if (!resolvedDomain) {
    try {
      const deployYml = await loadDeployYml(siteDir)
      const remembered = deployYml?.targets?.[host]?.domain
      if (remembered && isLikelyDomain(remembered)) {
        resolvedDomain = remembered
        info(`Using domain '${remembered}' from deploy.yml.`)
      }
    } catch {
      // Malformed deploy.yml — surface elsewhere; don't block add ci.
    }
  }

  const result = await adapter.initCi({
    rootDir,
    site,
    target: 'site',
    packageManager: pm,
    nodeVersion,
    pnpmVersion,
    domain: resolvedDomain,
    previews: opts.previews !== false,
    projectName: resolveHostProjectName(
      rootDir,
      rootPkg,
      site,
      sites.length,
      opts
    )
  })

  await writeCiFiles(rootDir, result.files, opts.force)

  // Persist the adapter's target config into deploy.yml so the user's
  // intent (host + adapter-specific fields like `domain`) is remembered
  // across CLI upgrades and re-runs. github-pages deploys via GHA, not
  // via `uniweb deploy`, so without this its config would never reach
  // deploy.yml. The writer:
  //   - scaffolds a fresh deploy.yml on first call (this target is the
  //     default), or
  //   - merges into an existing targets.<targetName> without touching
  //     `default`, `autoSave`, or other targets.
  if (result.targetConfig) {
    try {
      const { recordTarget } = await import('@uniweb/build/site')
      const writeResult = await recordTarget(siteDir, {
        targetName: host,
        targetConfig: result.targetConfig
      })
      success(
        writeResult.action === 'scaffold'
          ? `Wrote ${relative(rootDir, writeResult.path)} (default target: ${host})`
          : `Updated ${relative(rootDir, writeResult.path)} (target: ${host})`
      )
    } catch (err) {
      // deploy.yml persistence is best-effort: the workflow + CNAME
      // are the load-bearing artifacts. Print a warning and continue.
      info(`Warning: could not update deploy.yml: ${err.message}`)
    }
  }

  if (result.postInstructions?.length) {
    log('')
    log(`${colors.bright}Next steps:${colors.reset}`)
    for (const line of result.postInstructions) {
      log(line ? `  ${line}` : '')
    }
  }
}

/**
 * `uniweb add version v2`: freeze a site's docs as a version beside them. What it does to the copy
 * is `@uniweb/build`'s (`site/add-version.js`); here it's only which site, and saying what happened.
 */
async function addVersionOfDocs(rootDir, opts) {
  setAddJsonMode(opts.json)
  const prefix = getCliPrefix()

  if (!opts.name) {
    error('Missing the version\'s name.\n')
    log(`Usage: ${prefix} add version v2 [--in <folder>] [--label "2.x"]`)
    process.exit(1)
  }

  const sites = await discoverSites(rootDir)
  const here = sites.find((site) => {
    const inSite = relative(join(rootDir, site.path), process.cwd())
    return !inSite.startsWith('..') && !isAbsolute(inSite)
  })
  const site = opts.site ? sites.find((s) => s.name === opts.site) : (here ?? (sites.length === 1 ? sites[0] : null))
  if (!site) {
    error(opts.site ? `Could not find site '${opts.site}'.` : 'Multiple sites in this workspace. Say which one.\n')
    log(formatOptions(sites.map((s) => ({ label: s.name, description: s.path }))))
    log('')
    log(`Usage: ${prefix} add version ${opts.name} --site <name>`)
    process.exit(1)
  }

  const { addVersion } = await import('@uniweb/build/site')
  let report
  try {
    report = await addVersion(join(rootDir, site.path), {
      name: opts.name,
      folder: opts.in ?? undefined,
      label: opts.label ?? undefined,
      keepInSearch: opts.keepInSearch,
      dryRun: opts.dryRun
    })
  } catch (err) {
    error(err.message)
    process.exit(1)
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  const pageWord = report.pages === 1 ? 'page' : 'pages'
  const where = `pages/${report.folder}`
  success(
    `${opts.dryRun ? 'Would freeze' : 'Froze'} ${report.pages} ${pageWord} of ${colors.cyan}${where}${colors.reset} as ${colors.cyan}${report.path}${colors.reset}, at ${colors.cyan}${report.route}${colors.reset}`
  )
  log(`  ${report.links} ${report.links === 1 ? 'link leads' : 'links lead'} to the copy now. Links in code samples are as written.`)
  if (report.ids) log(`  ${report.ids} page ${report.ids === 1 ? 'id' : 'ids'} left out of the copy: ids stay with the latest pages.`)
  log(
    report.keptOutOfSearch
      ? `  Kept out of search engines, and in the site's own search. To open it to them, remove \`noindex\` from its page.yml.`
      : `  Open to search engines, like the rest of the site.`
  )
  for (const note of report.notes) log(`  ${note}`)
  if (!opts.dryRun) {
    log('')
    log(`${colors.bright}Next:${colors.reset} keep writing in ${where}, which is still the latest. A foundation shows versions with useVersion.`)
  }
}

/**
 * The name to register this site under on the host (Cloudflare Pages
 * project, etc.).
 *
 * The site package is very often called literally `site` — the scaffold's
 * default — which makes a terrible project name on a shared host. So:
 * an explicit `--project-name` wins; otherwise prefer the workspace's own
 * name (usually the repo name) when the site's name is one of the generic
 * scaffold defaults; suffix with the site name only when the workspace
 * holds more than one site and they'd otherwise collide.
 */
const GENERIC_SITE_NAMES = new Set(['site', 'sites', 'www', 'web', 'app'])

/**
 * Public URL segment for a foundation published to GitHub Pages.
 *
 * Same problem as the site project name, and it matters more here:
 * this segment is baked into a PERMANENT url that consuming sites pin
 * (`foundations/<name>/<version>/entry.js`), so `src` — the single-project
 * scaffold's directory *and* package name — would be a poor forever-name.
 * Prefer a meaningful package/directory name; fall back to the workspace
 * name; disambiguate only when several foundations would collide.
 */
const GENERIC_FOUNDATION_NAMES = new Set([
  'src',
  'foundation',
  'foundations',
  'lib'
])

function resolveFoundationPublicNames(rootDir, rootPkg, foundations) {
  const workspaceName = stripScope(rootPkg?.name) || basename(rootDir)

  return foundations.map((f, i) => {
    const pkgName = stripScope(f.name)
    const dirName = basename(f.path)
    const candidate = !GENERIC_FOUNDATION_NAMES.has(pkgName)
      ? pkgName
      : !GENERIC_FOUNDATION_NAMES.has(dirName)
        ? dirName
        : foundations.length > 1
          ? `${workspaceName}-${i + 1}`
          : workspaceName
    return { name: candidate, path: f.path }
  })
}

function resolveHostProjectName(rootDir, rootPkg, site, siteCount, opts) {
  if (opts.projectName) return opts.projectName

  const workspaceName = stripScope(rootPkg?.name) || basename(rootDir)
  const siteName = stripScope(site.name)

  if (!GENERIC_SITE_NAMES.has(siteName)) return siteName
  if (siteCount > 1) return `${workspaceName}-${siteName}`
  return workspaceName
}

function stripScope(name) {
  if (!name || typeof name !== 'string') return null
  return name.startsWith('@') ? name.split('/').pop() : name
}

/**
 * The toolchain a generated workflow installs, which is the project's own: its
 * Node floor, raised if its pnpm needs more, and the pnpm major that installed it.
 * `pnpmVersion` is null when package.json names the pnpm: the workflow then says
 * nothing about it, since the action reads it there (`declaredPnpmVersion`).
 */
function ciToolchain(rootDir, rootPkg, pm) {
  const declared = declaredPnpmVersion(rootPkg)
  const installed = detectInstalledPnpmVersion(rootDir)
  const major = resolveCiPnpmVersion(rootPkg, installed)
  const nodeVersion = resolveCiNodeVersion(rootPkg.engines?.node, pm, major)
  reportCiToolchain({
    pm,
    pnpmVersion: declared ?? major,
    nodeVersion,
    source: declared ? 'declared' : installed ? 'installed' : 'fallback'
  })
  return { nodeVersion, pnpmVersion: declared ? null : major }
}

/**
 * Print the toolchain the generated workflow will install, and where each
 * part came from.
 *
 * These values are resolved rather than stated whenever the project is
 * silent, and a silent resolution is what let a broken pnpm/Node pairing
 * ship unnoticed. Naming the source matters too: "we read this from your
 * install" invites a different reaction than "we guessed", and only the
 * latter needs an override hint.
 */
function reportCiToolchain({ pm, pnpmVersion, nodeVersion, source }) {
  if (pm !== 'pnpm') {
    info(`CI will use ${pm} + Node ${nodeVersion}`)
    return
  }
  const origin =
    {
      declared: ' (package.json names it)',
      installed: ' (matching your install)',
      fallback: ' (no pnpm detected — using the default)'
    }[source] ?? ''
  info(`CI will use pnpm ${pnpmVersion} + Node ${nodeVersion}${origin}`)
  if (source === 'fallback') {
    info(
      `Pin with "packageManager": "pnpm@<version>" in package.json to choose a major.`
    )
  }
}

/**
 * Write scaffolded CI files. Refuses to overwrite without --force so
 * re-running doesn't silently clobber edits the user made to a workflow.
 */
async function writeCiFiles(rootDir, files, force) {
  for (const file of files) {
    const fullPath = join(rootDir, file.path)
    if (existsSync(fullPath) && !force) {
      error(`File already exists: ${file.path}`)
      log(`Re-run with --force to overwrite.`)
      process.exit(1)
    }
    await mkdir(join(fullPath, '..'), { recursive: true })
    await writeFile(fullPath, file.content)
    success(`Wrote ${file.path}`)
  }
}

/**
 * `uniweb add ci --target foundation` — scaffold the workflow that
 * publishes built foundations at permanent versioned URLs.
 *
 * This is the free distribution path for a foundation product: sites
 * reference `https://<user>.github.io/<repo>/foundations/<name>/<ver>/entry.js`
 * from site.yml. No catalog, no propagation, no license gating — but no
 * cost either, and the URLs never break.
 *
 * Unlike the site path there is no deploy.yml to write: deploy.yml
 * records where a *site* is deployed, and a foundation isn't a site.
 */
async function addFoundationCi(rootDir, opts, adapter, pm) {
  const all = await discoverFoundations(rootDir)
  if (all.length === 0) {
    error('No foundation found in this workspace.')
    log('Add one with `uniweb add foundation` first.')
    process.exit(1)
  }

  // --foundation <name> narrows to one; otherwise publish them all,
  // which is what a multi-foundation repo almost always wants (each gets
  // its own versioned directory, so there's no collision).
  let foundations = all
  if (opts.foundation) {
    const match = all.find(
      (f) => f.name === opts.foundation || basename(f.path) === opts.foundation
    )
    if (!match) {
      error(`Foundation '${opts.foundation}' not found.`)
      log(`Available: ${all.map((f) => f.name).join(', ')}`)
      process.exit(1)
    }
    foundations = [match]
  }

  const rootPkg = JSON.parse(
    await readFile(join(rootDir, 'package.json'), 'utf-8').catch(() => '{}')
  )
  const { nodeVersion, pnpmVersion } = ciToolchain(rootDir, rootPkg, pm)

  let result
  try {
    result = await adapter.initCi({
      rootDir,
      foundations: resolveFoundationPublicNames(rootDir, rootPkg, foundations),
      target: 'foundation',
      packageManager: pm,
      nodeVersion,
      pnpmVersion
    })
  } catch (err) {
    error(err.message)
    process.exit(1)
  }

  await writeCiFiles(rootDir, result.files, opts.force)

  if (result.postInstructions?.length) {
    log('')
    log(`${colors.bright}Next steps:${colors.reset}`)
    for (const line of result.postInstructions) {
      log(line ? `  ${line}` : '')
    }
  }
}

function isLikelyDomain(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253)
    return false
  // Reject schemes, paths, ports, whitespace, leading/trailing dots/hyphens.
  // Each label is 1–63 chars of [a-z0-9-], no leading/trailing hyphen.
  // The TLD must be at least 2 characters of letters.
  return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(
    value
  )
}

function parseNodeMajor(engines) {
  if (!engines) return null
  const match = String(engines).match(/(\d+)/)
  return match ? match[1] : null
}


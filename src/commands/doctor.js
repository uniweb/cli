/**
 * uniweb doctor - Diagnose project configuration issues
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
  mkdirSync,
  rmSync
} from 'node:fs'
import { join, resolve, dirname, relative, isAbsolute, sep } from 'node:path'
import yaml from 'js-yaml'
import {
  resolveFoundationSrcPath,
  classifyPackage,
  isExtensionPackage as buildIsExtensionPackage,
  extensionNameOf,
  findSiteExtension,
  detectFoundationType
} from '@uniweb/build'
import {
  loadDeployYml,
  AGENTS_KEYS,
  originOf,
  refuseUnreadableAddress,
  collectSiteContent,
  resolveAssetPath,
  findPublicFavicon
} from '@uniweb/build/site'
import { listAdapters } from '@uniweb/build/hosts'
import { RUNTIME_KEYS, writeSiteConfig, readBlueprint, refuseUnreadableBlueprint, blueprintWarnings, mappingMisfits, siteDeclaredTypes, siteSelfScope, BLUEPRINT_FILE, parseCatalogRef, listSyncedBackends, readBackendState } from '@uniweb/build/uwx'
import { getCliVersion } from '../versions.js'
import { readAgentsVersion } from '../utils/agents-stamp.js'
import { writeJsonPreservingStyle } from '../utils/json-file.js'
import { surveyWorkspaceDeps } from '../utils/dep-survey.js'
import { discoverFoundations, discoverSites } from '../utils/discover.js'
import { siteAround } from '../utils/pick-site.js'
import { workspaceTypesDefinedTwice } from '../utils/workspace-types.js'
import { findVideoTools } from '../backend/prepare-video.js'
import { editWorkspaceFilePackages } from '../utils/workspace-packages.js'
import { findWorkspaceRoot } from '../utils/workspace.js'
import { ignoredByRepo } from '../utils/git.js'
import { DATA_DIR } from '@uniweb/core/data-paths'
import { FAMILIES, resolveFamily } from '@uniweb/schemas/families'
import { suggestFamily } from '@uniweb/schemas/family-aliases'

/**
 * Parse the `--fix [<issue-id>]` flag.
 *
 * Returns:
 *   null         — no auto-fix requested.
 *   'all'        — fix every auto-fixable issue.
 *   '<issue-id>' — fix only issues with this id.
 */
function parseFixFlag(args) {
  const idx = args.indexOf('--fix')
  if (idx === -1) return null
  const next = args[idx + 1]
  if (!next || next.startsWith('--')) return 'all'
  return next
}

// ANSI colors
const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[36m'
}

// Where the report goes: the terminal — whatever `console.log` is when a line is printed —
// or nowhere while another command reads the findings (`doctor(args, { quiet: true })`,
// `uniweb status`).
const toConsole = (...args) => console.log(...args)
let print = toConsole
const success = (msg) => print(`${colors.green}✓${colors.reset} ${msg}`)
const warn = (msg) => print(`${colors.yellow}⚠${colors.reset} ${msg}`)
const error = (msg) => print(`${colors.red}✗${colors.reset} ${msg}`)
const info = (msg) => print(`${colors.blue}→${colors.reset} ${msg}`)
const log = (...args) => print(...args)

/**
 * Check if a directory is a site
 */
function isSite(dir) {
  // Use the canonical classifier; also accept legacy `site.yaml`
  // (the classifier only recognizes `.yml` and `.document.yml`).
  return classifyPackage(dir) === 'site' || existsSync(join(dir, 'site.yaml'))
}

/**
 * Check if a directory is a foundation
 */
function isFoundation(dir) {
  return classifyPackage(dir) === 'foundation'
}

/**
 * Load a foundation's built schema.json.
 *
 * ⛔ THE PATH IS `dist/meta/schema.json`, and it read `dist/schema.json` from
 * 2026-02-06 until 2026-09-15 — a file the build has never written. So this
 * returned `null` every time, and its one caller (the extension `vars`/layouts
 * warning) could
 * not fire at all.
 *
 * ⭐ THE CLASS IS WORTH MORE THAN THE BUG: a wrong PATH returns empty, it does
 * not throw. `existsSync` said no, the function returned `null`, every caller
 * used `?.` and skipped — and a check that never fires looks exactly like a
 * codebase with nothing to report.
 */
function loadSchemaJson(dir) {
  const schemaPath = join(dir, 'dist', 'meta', 'schema.json')
  if (!existsSync(schemaPath)) return null
  try {
    return JSON.parse(readFileSync(schemaPath, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Check if a foundation is an extension (via schema.json or foundation.js)
 */
function isExtensionPackage(dir) {
  return buildIsExtensionPackage(dir)
}

/**
 * Load package.json from a directory
 */
function loadPackageJson(dir) {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Load site.yml from a directory
 */
function loadSiteYml(dir) {
  const ymlPath = join(dir, 'site.yml')
  const yamlPath = join(dir, 'site.yaml')
  const configPath = existsSync(ymlPath)
    ? ymlPath
    : existsSync(yamlPath)
      ? yamlPath
      : null
  if (!configPath) return null
  try {
    return yaml.load(readFileSync(configPath, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Diagnose the compiled-collection output directory.
 *
 * `public/<DATA_DIR>/` holds what the build compiles from `records/`, and
 * nothing else — `records/` is the only supported way to provide structured
 * data. Two consequences, both checked here:
 *
 * 1. **The mapping is a bijection.** Every entry should be backed by a
 *    declared collection. An entry that isn't is stale — most often a
 *    collection removed from `site.yml`, whose compiled records stay on disk
 *    and keep being deployed. The build reconciles *within* a collection it
 *    still knows about; it cannot reconcile one it has never heard of, which
 *    is exactly the case that needs a declaration to compare against.
 *
 * 2. **It should not be committed.** It is generated into the source tree
 *    rather than `dist/`, so without an ignore rule it looks permanent, gets
 *    committed, and then looks like something you may edit. That is how
 *    hand-authored files ended up there in the first place.
 */
/**
 * Whether any component source under `dir` matches `pattern`.
 *
 * Only the directories a foundation puts components in, and never
 * `node_modules` — this answers "did the developer write this", so a match
 * inside a dependency is the wrong answer.
 */
/**
 * Does this foundation render kit's <Prose> or <Article> — under its own name or an alias?
 *
 * The JSX tag alone missed `import { Article as ArticleBody } from '@uniweb/kit'`, which
 * renders `<ArticleBody>`: two official templates shipped that way with no prose styles
 * until 2026-09-29. So the import counts too. (The foundation build checks the same thing
 * from its module graph, which no alias can hide from.)
 *
 * @param {string} dir - the foundation's source directory
 * @returns {boolean}
 */
export function rendersKitProse(dir) {
  return (
    sourceMatches(dir, /<(Prose|Article)\b/) ||
    sourceMatches(dir, /import\s*\{[^}]*\b(Prose|Article)\b[^}]*\}\s*from\s*['"]@uniweb\/kit['"]/)
  )
}

/**
 * Does a stylesheet load Tailwind Typography itself? A line commented out loads
 * nothing. ⛔ Until 2026-10-19 one was read as loaded, so the first step of
 * removing the plugin drew a warning to remove it.
 */
export function loadsTypographyPlugin(styles) {
  const css = String(styles || '').replace(/\/\*[\s\S]*?\*\//g, '')
  return /@plugin\s+["']@tailwindcss\/typography["']/.test(css)
}

/**
 * Tailwind Typography's palette modifiers and `prose-invert`, wherever a
 * foundation's source names one in a class list — `dark:prose-invert` included,
 * and marked important either way (`!prose-invert`, `prose-invert!`). Comments
 * are skipped, since a comment warning against one names it too. What it reads
 * is the source's text, so the same word in a sentence a component renders is
 * read as a class as well.
 *
 * @returns {{ file: string, modifiers: string[] }[]}
 */
export function inertProseModifiers(dir) {
  const MODIFIER =
    /(?:^|[\s"'`:!])(prose-(?:gray|slate|zinc|neutral|stone|invert|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose))(?=$|[\s"'`!])/gm
  const found = []
  forEachSourceFile(dir, (text, file) => {
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    const modifiers = [...new Set([...code.matchAll(MODIFIER)].map((m) => m[1]))]
    if (modifiers.length) found.push({ file, modifiers })
  })
  return found
}

function sourceMatches(dir, pattern) {
  let found = false
  forEachSourceFile(dir, (text) => {
    // `pattern` may carry /g, whose lastIndex persists across .test() calls —
    // reset so a second file is not silently skipped.
    pattern.lastIndex = 0
    if (pattern.test(text)) found = true
  })
  return found
}

/**
 * Read every component source file under `dir`, handing each one's text to `fn`.
 *
 * Same roots and same exclusions as `sourceMatches` (which is built on this):
 * only where a foundation puts components, never `node_modules`, because the
 * question is always "did the developer write this".
 */
function forEachSourceFile(dir, fn) {
  const roots = ['sections', 'layouts', 'components', 'utils']
  const walk = (d, depth = 0) => {
    if (depth > 6) return
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const p = join(d, entry.name)
      if (entry.isDirectory()) {
        walk(p, depth + 1)
      } else if (/\.(jsx?|tsx?)$/.test(entry.name)) {
        try {
          fn(readFileSync(p, 'utf8'), relative(dir, p))
        } catch {
          // unreadable file — not this check's problem to report
        }
      }
    }
  }
  for (const r of roots) walk(join(dir, r))
}

// A fenced data block tagged `form`, in any of the serialization formats the
// parser accepts for one. Matched on the info string only — the body is the
// author's business.
//
// No whitespace is allowed around the colon, because the parser allows none:
// `processCodeInfo` in @uniweb/content-reader does a bare `info.split(':')` and
// trims neither half, so ```` ```yaml: form ```` yields the tag `" form"` and
// lands at `content.data[" form"]`. Matching it here would warn about a block
// that is not a form.
const FORM_BLOCK = /^\s*`{3,}\s*(?:yaml|yml|json):form\b/m

/**
 * Find the content files declaring a form, so we can tell whether having no
 * submission destination matters for this site.
 *
 * Scans the page tree and layout only. A form is authored where it renders, and
 * widening this to collections would trade a slower check for cases that do not
 * occur.
 */
export function findFormContent(sitePath, siteYml) {
  const roots = [
    siteYml?.paths?.pages ? join(sitePath, siteYml.paths.pages) : join(sitePath, 'pages'),
    join(sitePath, 'layout')
  ]
  const found = []

  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return // absent or unreadable — not this check's problem to report
    }
    for (const entry of entries) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(p)
      } else if (entry.name.endsWith('.md')) {
        try {
          if (FORM_BLOCK.test(readFileSync(p, 'utf8'))) found.push(relative(sitePath, p))
        } catch {
          // unreadable file — skip
        }
      }
    }
  }

  for (const root of roots) walk(root)
  return found
}

/**
 * A misspelled key in `agents:` is silent everywhere else, forever.
 *
 * The block reaches a backend as **opaque JSON** — measured 2026-08-13, and it
 * is the right design: the vocabulary is the framework's, and a backend that
 * validated it would be inventing our language. The cost is that nothing
 * downstream can object. A host receives `expectedOrgins`, stores it, forwards
 * it, and enforces nothing; the author sees a configured site and gets no
 * check. **This is the only lane that can catch it.**
 *
 * ⛔ Severity is deliberate. It is a `warning` for an unknown key generally,
 * but the failure it prevents is worst for the keys that RESTRICT something —
 * an author who writes `expectedOrgins` believes they asked for a check they
 * did not get. A key that silently does nothing is the recurring wart of this
 * block: `exclude`'s glob spelling excludes nothing, and a carried key nobody
 * reads enforces nothing.
 *
 * `agents: false` turns the capability off in one word and is not an object —
 * flagging its absence of keys would be nonsense.
 *
 * ⭐ **An `expectedOrigins` entry that names no origin matches nothing**, and that is silent
 * too. `app.example.com`, with no scheme, reads as no origin, so a list of only such entries
 * declines every third-party caller. The entry is read by the rule the host checks by
 * (`originOf`, `@uniweb/projections`).
 */
export function checkAgentsBlock({ siteName, siteYml, issues }) {
  const agents = siteYml?.agents
  if (agents === undefined || agents === false) return
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) {
    const id = 'agents-not-an-object'
    issues.push({
      id,
      type: 'warn',
      site: siteName,
      message: `site.yml: \`agents:\` should be a map of options, or \`false\` to turn it off`
    })
    warn(`[${id}] ${siteName}: \`agents:\` is neither a map of options nor \`false\`.`)
    return
  }

  checkExpectedOrigins({ siteName, agents, issues })

  const known = new Set(AGENTS_KEYS)
  const unknown = Object.keys(agents).filter((k) => !known.has(k))
  if (unknown.length === 0) return

  const id = 'agents-unknown-key'
  issues.push({
    id,
    type: 'warn',
    site: siteName,
    message: `site.yml: \`agents:\` has ${unknown.length === 1 ? 'an unknown key' : 'unknown keys'}: ${unknown.join(', ')}`
  })
  warn(
    `[${id}] ${siteName}: \`agents:\` ${unknown.length === 1 ? 'key' : 'keys'} ${unknown
      .map((k) => `'${k}'`)
      .join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not recognized.`
  )
  for (const key of unknown) {
    const near = nearestKnownKey(key, known)
    if (near) log(`    ${colors.dim}'${key}' — did you mean ${colors.reset}${colors.green}${near}${colors.reset}${colors.dim}?${colors.reset}`)
  }
  log(
    `    ${colors.dim}Nothing downstream will reject it: the block is forwarded to the host as opaque data,${colors.reset}`
  )
  log(
    `    ${colors.dim}so an unrecognized key is carried and never acted on. Known: ${AGENTS_KEYS.join(', ')}.${colors.reset}`
  )
}

/** `agents.expectedOrigins` entries that name no origin, each named. */
function checkExpectedOrigins({ siteName, agents, issues }) {
  const declared = agents.expectedOrigins
  if (declared === undefined || declared === null) return
  const unreadable = (Array.isArray(declared) ? declared : [declared]).filter((entry) => originOf(entry) === null)
  if (unreadable.length === 0) return
  const id = 'agents-origin-unreadable'
  const shown = unreadable.map((entry) => `'${String(entry)}'`).join(', ')
  issues.push({
    id,
    type: 'warn',
    site: siteName,
    message: `site.yml: \`agents.expectedOrigins\` ${unreadable.length === 1 ? 'entry' : 'entries'} ${shown} name${unreadable.length === 1 ? 's' : ''} no origin, so ${unreadable.length === 1 ? 'it matches' : 'they match'} nothing`
  })
  warn(`[${id}] ${siteName}: \`agents.expectedOrigins\` ${unreadable.length === 1 ? 'entry' : 'entries'} ${shown} name${unreadable.length === 1 ? 's' : ''} no origin.`)
  log(`    ${colors.dim}Write each as an http(s) URL with its scheme, e.g. https://app.example.com. An entry that names no origin matches nothing.${colors.reset}`)
}

/**
 * The closest known key within a small edit distance, or null.
 *
 * Suggestions are capped at distance 3 rather than "closest wins": on a
 * six-word vocabulary an uncapped nearest-match confidently proposes `index`
 * for `origins`, and a wrong suggestion is worse than none — it sends the
 * author to change a line that was not their mistake.
 */
function nearestKnownKey(input, known) {
  let best = null
  let bestScore = Infinity
  for (const candidate of known) {
    const score = editDistance(input.toLowerCase(), candidate.toLowerCase())
    if (score < bestScore) {
      bestScore = score
      best = candidate
    }
  }
  return bestScore <= 3 ? best : null
}

/**
 * The options `services.tracking` has a reader for — the build's list, which also
 * decides what a push sends the host as its settings (`RUNTIME_KEYS`, `@uniweb/build`).
 * ⛔ *Until 2026-10-06 doctor kept a copy of its own, which had drifted: it lacked
 * `emit` and `flushIntervalMs`, which `wireTracker` reads.*
 */
const TRACKING_KEYS = RUNTIME_KEYS.tracking

/**
 * Spellings that read as an ATTEMPT to require consent but do not require it.
 *
 * `consentRequired` is `options.consent === 'required'` — an exact match — so
 * every one of these silently means *no gate*. That is the one field in this
 * block where a silent no-op has a consequence beyond a missing metric.
 *
 * ⚖️ Deliberately not "anything that is not `required`": `consent: none` is a
 * documented, useful value — it is how a site overrides a gate its **host**
 * declared, under the per-key tier fill. Flagging that would flag correct code.
 */
const CONSENT_NEAR_MISSES = new Set(['require', 'requires', 'required.', 'true', 'yes', 'on', '1'])

/**
 * `services.tracking` — flag the keys and values that are carried and never acted on.
 *
 * A key the site's tracking does not read goes to the host as a setting, and the
 * rest is resolved at render, so nothing downstream rejects a mistake in it. Every error here therefore fails
 * the same way: **silently, at a visitor's browser, as an absence** — which is
 * also exactly what a site that configured nothing looks like. There is no
 * symptom to notice and nothing to grep for.
 *
 * ⭐ That is the whole argument for checking it at `doctor` time: it is the only
 * moment in the chain where a person who can fix it is looking at it.
 *
 * An address, `true` or `false` carries no options — there is nothing in it to be
 * wrong.
 */
/**
 * `uniweb doctor` — is `package.json` behind what the build derived?
 *
 * A host offers services (`config.services.<name>`); a foundation has to render
 * something against one, or an operator who provisioned it gets nothing and no
 * error. `uniweb.supports` states which ones a foundation honours, and it rides
 * to the registry as `info.supports` (`build/src/uwx/registry-package.js`).
 *
 * ## ⭐ THE BUILD ALREADY ANSWERED THIS — so read its answer, do not re-derive
 *
 * `@uniweb/build` derives the set from the post-tree-shake module graph and
 * writes it to `dist/meta/schema.json`'s `_self.supports`
 * (`build/src/foundation/derive-supports.js`). That value is what publishes,
 * with or without this check, so the foundation is already correct on the wire.
 *
 * ⛔ **What was here before was a regex over `sections/`, `layouts/` and
 * `components/`, and it did not work.** It knew four spellings and
 * `useFormSubmit()` — the official submit gate — was not one, so it was silent
 * on `templates/services`, the template written to demonstrate the feature. Its
 * test could not find that, because the fixture was a source string written to
 * match the regex. ⇒ **Do not reintroduce a second, weaker derivation here.**
 * There is one, it runs in the build, and this reads it.
 *
 * ## So what is left for `doctor` to say
 *
 * Only that the FILE disagrees with the artifact. Nothing is broken when it
 * does — but `uniweb.supports` is the one place a human can add a service the
 * graph cannot see (a computed name), so a developer who never sees the derived
 * set never learns the key exists, and never adds the one thing only they know.
 *
 * `--fix` writes the derived names in, where they land in a diff the developer
 * reads. ⛔ The build never does this itself: rewriting source on every build is
 * a surprise, and the artifact needs no help.
 *
 * Silent when the foundation has not been built — nothing has been measured, so
 * there is nothing to compare and a guess would be worse than quiet.
 */
export async function checkFoundationSupports({
  foundationName,
  folderName,
  foundationDir,
  pkg,
  issues,
  shouldFix,
  fixed,
}) {
  const schemaPath = join(foundationDir, 'dist', 'meta', 'schema.json')
  if (!existsSync(schemaPath)) return

  let derived
  try {
    derived = JSON.parse(readFileSync(schemaPath, 'utf8'))?._self?.supports
  } catch {
    return // unreadable or malformed build output — not this check's to report
  }
  // Absent means the build saw a computed name with nothing declared, so it
  // reported UNKNOWN rather than a partial set (it publishes only a complete
  // one) and named what it found itself. There is no list here to compare.
  if (!Array.isArray(derived) || derived.length === 0) return

  const declared = pkg?.uniweb?.supports
  const hasDeclaration = Array.isArray(declared)
  const missing = derived.filter((name) => !hasDeclaration || !declared.includes(name)).sort()
  if (missing.length === 0) return

  const id = 'foundation-supports-incomplete'
  const list = missing.join(', ')
  const merged = [...new Set([...(hasDeclaration ? declared : []), ...derived])].sort()

  if (shouldFix?.(id)) {
    const pkgPath = join(foundationDir, 'package.json')
    try {
      const src = readFileSync(pkgPath, 'utf8')
      const parsed = JSON.parse(src)
      parsed.uniweb = { ...(parsed.uniweb || {}), supports: merged }
      writeJsonPreservingStyle(pkgPath, parsed, src)
      fixed?.(`${folderName}/package.json now declares uniweb.supports: ${merged.join(', ')}`)
      return
    } catch (e) {
      // Fall through to the warning — a failed write must not read as fixed.
      warn(`[${id}] could not write ${folderName}/package.json: ${e.message}`)
    }
  }

  // A note, not a warning: nothing is broken (above), and `uniweb status` asks for a read of each warning.
  issues.push({
    id,
    type: 'info',
    foundation: foundationName,
    message: hasDeclaration
      ? `${foundationName} builds against ${list} but does not declare ${missing.length === 1 ? 'it' : 'them'} in uniweb.supports`
      : `${foundationName} builds against ${list} but declares no uniweb.supports`,
    details: { derived, declared: hasDeclaration ? declared : null },
    fixable: true,
  })

  info(`[${id}] ${foundationName} builds against ${list}, not in ${folderName}/package.json`)
  log(`    The build already publishes ${colors.dim}${derived.join(', ')}${colors.reset}, so nothing is missing on the wire.`)
  log(`    Declaring it matters when a service is named by a computed value — the`)
  log(`    build cannot see those, and yours is the only place they can be added.`)
  log(`    ${colors.dim}uniweb doctor --fix ${id}${colors.reset}`)
}

/**
 * Every section type's standard family — what it resolved to, and HOW.
 *
 * ⭐ THIS IS WHERE THE TAXONOMY IS ACTUALLY LEARNED. Nobody reads a word list in
 * advance; they read the warning that names their own component and proposes the
 * edit. A foundation developer sees their own picker here before an author does.
 *
 * ⛔ AN UNRECOGNIZED NAME IS NOT AN ERROR, and this check must never imply it is.
 * A foundation with its own vocabulary is a supported choice: the section falls
 * back to a generic illustration and nothing breaks. What is reported is the
 * OPPORTUNITY — and only where there is a concrete suggestion to act on.
 *
 * ⚠️ READS THE BUILT `schema.json`, so it says nothing before a build. That is
 * deliberate: schema.json is what a picker actually receives, and inferring from
 * unbuilt source would report on a state no consumer sees.
 */
export function checkSectionFamilies({
  foundationName,
  folderName,
  foundationDir,
  issues,
  shouldFixExplicitly,
  fixed,
}) {
  const schema = loadSchemaJson(foundationDir)
  if (!schema) return

  const familyIds = FAMILIES.map((f) => f.id)
  const sections = Object.entries(schema)
    .filter(([key, value]) => !key.startsWith('_') && key !== 'dataSchemas' && value && typeof value === 'object')
    .map(([name, entry]) => ({ name, entry, ...resolveFamily({ name, family: entry.family }) }))

  if (sections.length === 0) return

  const declared = sections.filter((s) => s.source === 'declared')
  const byName = sections.filter((s) => s.source === 'name')
  const misses = sections.filter((s) => !s.id)

  info(
    `${folderName}: ${sections.length - misses.length}/${sections.length} sections have a standard family ` +
      `${colors.dim}(${declared.length} declared, ${byName.length} from the name)${colors.reset}`
  )

  // ── a `family:` that names nothing we know ────────────────────────────────
  const bogus = misses.filter((s) => s.unknown)
  for (const s of bogus) {
    const id = 'section-family-unknown'
    const near = suggestFamily(s.unknown, familyIds)
    issues.push({
      id,
      type: 'warn',
      foundation: foundationName,
      message: `${s.name} declares family '${s.unknown}', which is not a standard family`,
    })
    warn(`[${id}] ${folderName}/${s.name}: family '${s.unknown}' is not a standard family`)
    if (near.id) log(`    Did you mean ${colors.blue}${near.id}${colors.reset}?`)
    log(`    ${colors.dim}An unrecognized value is legal — it falls back to a generic illustration.${colors.reset}`)
    log(`    ${colors.dim}uniweb families${colors.reset}`)
  }

  // ── a name we do not know, WITH something to suggest ──────────────────────
  const undeclared = misses.filter((s) => !s.unknown)
  const proposals = undeclared
    .map((s) => ({ ...s, suggestion: suggestFamily(s.name, familyIds) }))
    .filter((s) => s.suggestion.id || s.suggestion.ambiguous)
  if (proposals.length === 0) return

  const id = 'section-family-unrecognized'
  const writable = proposals.filter((p) => p.suggestion.fixable && p.suggestion.id)

  // ⛔ EXPLICIT ID ONLY — never a bare `--fix`. Every id below is a GUESS from a
  // table that exists here, rather than in the resolver, precisely so a person
  // approves it. A bare `--fix` writing them would put the silent-wrong-guess
  // failure back, one directory deeper.
  if (shouldFixExplicitly?.(id) && writable.length > 0) {
    const srcDir = resolveFoundationSrcPath(foundationDir)
    for (const p of writable) {
      const metaPath = join(srcDir, p.entry.path || '', 'meta.js')
      const written = writeFamilyIntoMeta(metaPath, p.suggestion.id)
      if (written) fixed?.(`${folderName}/${p.entry.path}/meta.js now declares family: '${p.suggestion.id}'`)
      else warn(`[${id}] could not write ${p.name}'s meta.js — add \`family: '${p.suggestion.id}'\` by hand`)
    }
    return
  }

  issues.push({
    id,
    type: 'info',
    foundation: foundationName,
    message: `${proposals.length} section(s) in ${foundationName} could declare a standard family`,
    details: proposals.map((p) => ({ name: p.name, suggested: p.suggestion.id, via: p.suggestion.via })),
    fixable: writable.length > 0,
  })

  info(`[${id}] ${folderName}: ${proposals.length} section(s) have no standard family`)
  const width = Math.max(...proposals.map((p) => p.name.length))
  for (const p of proposals) {
    const { id: hit, via, ambiguous } = p.suggestion
    if (ambiguous) {
      log(`    ${p.name.padEnd(width)}  ${colors.dim}ambiguous — ${ambiguous}${colors.reset}`)
    } else {
      const how = via === 'near' ? 'possible typo' : via === 'suffix' ? 'name + shape suffix' : 'known alias'
      log(`    ${p.name.padEnd(width)}  → ${colors.blue}${hit}${colors.reset} ${colors.dim}(${how})${colors.reset}`)
    }
  }
  log(`    ${colors.dim}Nothing is broken — an unrecognized name falls back to a generic illustration.${colors.reset}`)
  if (writable.length > 0) {
    log(`    ${colors.dim}uniweb doctor --fix ${id}${colors.reset} ${colors.dim}— writes ${writable.length} \`family:\` line(s). Read the diff: these are guesses.${colors.reset}`)
  }
}

/**
 * The foundation's default section type — what renders a section that names none — said for every
 * foundation, as a fact: declared, the fallback, or none [Diego, 2026-11-05: "It can list the default
 * section type and show if there is none"].
 *
 * The rule is core's (`@uniweb/core/section-type`): the foundation's `defaultSection`, else `Section`.
 * ⭐ `Section` is only a legacy fallback: the name every foundation was once expected to provide. The
 * runtime ships no component by that name, so where the foundation has no type by it, a section that
 * names no type shows "Component not found" where an author composes it.
 *
 * ⛔ "None" IS NOT A WARNING. Many vocabularies have no natural default (Hero, Features, …), and their
 * sections each name a type — 32 of 56 workspace foundations, measured 2026-11-05, with no site of theirs
 * leaving a section without one. Warning there would be noise, and would push an arbitrary default. Only
 * a declared `defaultSection` that names no type is a mistake, and warned. Here rather than in the build,
 * which would print it on every build while a developer works [Diego, 2026-11-05].
 *
 * The suggestion, for none or a mistake: the type a mistyped name meant, else the foundation's only type
 * in the `article` or `rich-text` family, declared or by its name (`resolveFamily`). ⚠️ Reads the built
 * `schema.json`, as `checkSectionFamilies` does, so it says nothing before a build.
 *
 * @returns {{ type: string|null, declared: boolean, exists: boolean }|null} null with no built schema
 */
export function checkDefaultSection({ foundationName, folderName, foundationDir, issues }) {
  const schema = loadSchemaJson(foundationDir)
  if (!schema) return null
  const types = Object.keys(schema).filter((key) => !key.startsWith('_') && key !== 'dataSchemas' && schema[key] && typeof schema[key] === 'object')
  if (types.length === 0) return null

  const named = schema._self?.defaultSection
  const declared = typeof named === 'string' && named !== ''
  const fallback = declared ? named : 'Section'
  const exists = types.includes(fallback)
  if (exists) {
    info(
      `${folderName}: default section type ${fallback} ` +
        (declared ? `${colors.dim}(defaultSection in main.js)${colors.reset}` : `${colors.dim}(the fallback: main.js declares no defaultSection)${colors.reset}`)
    )
    if (!declared) log(`    ${colors.dim}Declare defaultSection in main.js to choose it by name.${colors.reset}`)
    return { type: fallback, declared, exists }
  }

  const prose = types.filter((name) => ['article', 'rich-text'].includes(resolveFamily({ name, family: schema[name]?.family }).id))
  const meant = declared ? types.find((name) => name.toLowerCase() === named.toLowerCase()) : null
  const suggestion = meant || (prose.length === 1 ? prose[0] : null)
  const proposal = suggestion ? `defaultSection: '${suggestion}' in main.js would make ${suggestion} the default.` : null
  if (declared) {
    const id = 'default-section-missing'
    const message = `defaultSection names '${named}', which is not a section type of this foundation`
    issues.push({ id, type: 'warn', foundation: foundationName, message, ...(suggestion ? { suggested: suggestion } : {}) })
    warn(`[${id}] ${folderName}: ${message}`)
    log(`    A section that names no type shows "Component not found" where an author composes it, unless an extension the site adds provides ${named}.`)
    if (proposal) log(`    ${colors.blue}${proposal}${colors.reset}`)
    return { type: null, declared, exists }
  }
  issues.push({ id: 'default-section-none', type: 'info', foundation: foundationName, message: 'no default section type: each section names its own', ...(suggestion ? { suggested: suggestion } : {}) })
  info(`${folderName}: no default section type ${colors.dim}(each section names its own; one that names none shows "Component not found")${colors.reset}`)
  if (proposal) log(`    ${colors.dim}${proposal}${colors.reset}`)
  return { type: null, declared, exists }
}

/**
 * The section types an editor would offer only for their area, and leave out of a page's sections,
 * if they named it — those whose family is `header` or `footer`, declared or by their name — with
 * the `area:` each could say: suggested, never applied.
 *
 * `area` is a placement, beside `inset` (`describePlacement`, `@uniweb/schemas/component`): a type
 * meant for the layout areas it names (`area: 'header'`), or for any (`area: true`), offered where an
 * author fills one and left out of a page's sections. The suggestion names the area the family is
 * named for, the header's or the footer's, unless every layout of the foundation declares its `areas`
 * and none is called that; then it is `true`.
 * ⭐ A family is a claim about a type's shape, not about where it goes, so it never places a type on its
 * own: it is only why doctor asks [Diego, 2026-11-05: "maybe a family that makes it predictable that they
 * are layout only components. or some mix of that"]. Only `header` and `footer`: a `toc` or a `pathways`
 * type is as often a page's own section. A type that says `area` or `section` either way has decided.
 *
 * @returns {Array<{ type: string, area: string|true }>} the types suggested, each with its `area:`;
 *   [] with no built schema
 */
export function checkAreaTypes({ foundationName, folderName, foundationDir, issues }) {
  const schema = loadSchemaJson(foundationDir)
  if (!schema) return []
  // The areas its layouts declare, and with no default layout (`_self.defaultLayout`) the header and the
  // footer the runtime's built-in layout draws, which a page that names no layout renders with.
  const layouts = Object.values(schema._layouts || {})
  const declared = layouts.length > 0 && layouts.every((layout) => Array.isArray(layout?.areas))
    ? new Set([...layouts.flatMap((layout) => layout.areas), ...(schema._self?.defaultLayout ? [] : ['header', 'footer'])])
    : null
  const suggested = Object.entries(schema)
    .filter(([key, entry]) => !key.startsWith('_') && key !== 'dataSchemas' && entry && typeof entry === 'object')
    .filter(([, entry]) => entry.area === undefined && entry.section === undefined && entry.inset !== true)
    .map(([name, entry]) => ({ type: name, family: resolveFamily({ name, family: entry.family }).id }))
    .filter(({ family }) => family === 'header' || family === 'footer')
    .map(({ type, family }) => ({ type, area: !declared || declared.has(family) ? family : true }))
  if (suggested.length === 0) return []
  const spell = ({ area }) => (area === true ? 'area: true' : `area: '${area}'`)
  const say = (paint) =>
    suggested.map((s, i) => `${s.type}${i === 0 ? ' could say' : ''} ${paint(spell(s))}`).join(', ')
  issues.push({ id: 'section-area-suggested', type: 'info', foundation: foundationName, message: say((s) => s), details: suggested })
  info(`${folderName}: ${say((s) => `${colors.blue}${s}${colors.reset}`)} in meta.js`)
  log(`    ${colors.dim}A type meant only for a layout area (a header, a footer, a side panel) names it, and an editor offers it there, not among a page's sections; area: true is any area. With section: true beside it, it is offered for both; section: true alone says it is a page's.${colors.reset}`)
  return suggested
}

/**
 * Insert `family: '<id>'` as the first key of a meta.js default export.
 *
 * ⛔ REFUSES ANYTHING IT DOES NOT RECOGNIZE. A meta.js is hand-written source,
 * and a half-understood rewrite of someone's file is far worse than telling them
 * to add one line. A `false` return is reported as "could not write", never as
 * fixed.
 */
function writeFamilyIntoMeta(metaPath, familyId) {
  if (!existsSync(metaPath)) return false
  try {
    const src = readFileSync(metaPath, 'utf8')
    if (/^\s*family\s*:/m.test(src)) return false // already has one — never overwrite
    const m = src.match(/export\s+default\s*\{[ \t]*\r?\n/)
    if (!m) return false
    const at = m.index + m[0].length
    const indent = src.slice(at).match(/^([ \t]+)/)?.[1] ?? '  '
    writeFileSync(metaPath, `${src.slice(0, at)}${indent}family: '${familyId}',\n${src.slice(at)}`)
    return true
  } catch {
    return false
  }
}

/**
 * `category:` and `purpose:` were retired when `family:` landed.
 *
 * ⚖️ INFO, NOT A WARNING. Both are inert — nothing in the build, the runtime or
 * the wire has ever read either — so a foundation carrying one is not broken and
 * does not need to hurry. It is worth saying once, because a developer who sees
 * `category:` in a neighbour's meta.js will reasonably copy it.
 */
export function checkRetiredMetaKeys({ foundationName, folderName, foundationDir, issues }) {
  const schema = loadSchemaJson(foundationDir)
  if (!schema) return
  const stale = Object.entries(schema)
    .filter(([key, v]) => !key.startsWith('_') && key !== 'dataSchemas' && v && typeof v === 'object')
    .filter(([, v]) => v.category !== undefined || v.purpose !== undefined)
  if (stale.length === 0) return

  const id = 'section-retired-meta-key'
  const keys = [...new Set(stale.flatMap(([, v]) => [
    v.category !== undefined ? 'category' : null,
    v.purpose !== undefined ? 'purpose' : null,
  ].filter(Boolean)))]
  issues.push({
    id,
    type: 'info',
    foundation: foundationName,
    message: `${stale.length} section(s) still declare ${keys.join(' / ')}`,
  })
  info(
    `[${id}] ${folderName}: ${stale.length} section(s) still declare ` +
      `${colors.dim}${keys.join(' / ')}${colors.reset} — retired, and read by nothing`
  )
  log(`    ${colors.dim}\`family:\` replaced them. Removing them changes no behaviour.${colors.reset}`)
}

/**
 * The gates kit exposes for a host service, and the field that IS the gate.
 *
 * Each hook returns a boolean saying whether the site actually has the service.
 * A component that ignores it draws a control the visitor cannot use — a search
 * box that searches nothing, a form whose answers have nowhere to go.
 */
const SERVICE_GATES = [
  { hook: 'useFormSubmit', gate: 'canSubmit', alt: 'isSubmitEnabled', draws: 'a form' },
  { hook: 'useSearch', gate: 'isEnabled', alt: 'isSearchEnabled', draws: 'a search control' },
  { hook: 'useSearchIndex', gate: 'isEnabled', alt: 'isSearchEnabled', draws: 'a search control' },
  // Returns everything `useSearch` does, `isEnabled` included, so it gates the
  // same way. It was missing from this list until the hook was renamed out of
  // `useSearchWithIntent` — the kind of gap a list of names grows quietly.
  { hook: 'useSearchPrefetch', gate: 'isEnabled', alt: 'isSearchEnabled', draws: 'a search control' },
]

/**
 * `uniweb doctor` — a control drawn for a service the site may not have.
 *
 * `resolveService` answers with an address or nothing, and nothing is a normal
 * state: the operator did not provision that service. ⭐ **The rule is that a
 * control for a service the site does not have must not be drawn** — no error,
 * no apology, no explanatory string (there is deliberately none to show, since
 * any wording would be ours to invent, in one language, for a visitor with no
 * stake in it). The hooks hand you a boolean for exactly this, and a component
 * that never reads it renders something permanently dead.
 *
 * ## ⚖️ WHY A REGEX IS ACCEPTABLE HERE, HAVING JUST BEEN REJECTED NEXT DOOR
 *
 * `checkFoundationSupports` above no longer scans source, because deriving
 * *which services a foundation reaches* requires following calls through
 * `@uniweb/kit` into `@uniweb/core`, and a missed match there silently costs a
 * capability on the wire. This question is a different shape:
 *
 *   - it is **local to one file** — the hook call and its gate are in the same
 *     component, in the developer's own source, with no indirection to follow;
 *   - the gate names are **fixed by kit's API**, not inferred — with one caveat
 *     that used to be a live false negative: `isEnabled` is a hook's returned
 *     field AND, until 2026-09-10, an `@uniweb/api` export. A component holding
 *     both read as gated. `@uniweb/kit`'s `is<Service>Enabled()` predicates are
 *     unique per subject, so `alt` below is matched instead and the collision
 *     cannot recur;
 *   - it only ever **warns**, and changes no artifact. A miss costs a missing
 *     warning, which is the safe direction.
 *
 * ⛔ Its limits, stated rather than discovered: a component that gates in its
 * parent reads as ungated here, and one that destructures the gate without
 * using it reads as gated. Both are warnings about a real smell either way, and
 * neither can produce a wrong artifact.
 */
/**
 * A site whose package is named for a folder holding other packages. npm reads `-w <x>` as a
 * package's name and also as a parent folder, so `npm -w marketing run preview` runs the script of
 * every package in `marketing/`, the foundation first, and its dev server never gives way to the
 * site's. `uniweb dev` targets the site by folder; a script written by hand does not.
 */
export function checkSiteNameIsAFolder({ siteName, sitePath, packagePaths, issues }) {
  if (!siteName || siteName.includes('/')) return
  const others = [...new Set(packagePaths)].filter((p) => p !== sitePath && p.startsWith(`${siteName}/`))
  if (others.length === 0) return
  const id = 'site-name-is-a-folder'
  issues.push({ id, type: 'warn', site: siteName, message: `${siteName} is named for a folder holding other packages` })
  warn(`[${id}] The site package ${siteName} has the name of a folder holding ${others.join(', ')}`)
  log(`    npm reads \`npm -w ${siteName}\` as every package in ${siteName}/, so a script using it runs theirs too, before the site's.`)
  log(`    Name the package ${siteName}-site, as \`uniweb add project\` does, and update the scripts that name it.`)
}

/**
 * The `@source` lines of a foundation's stylesheet that find nothing (`staleSources`, `@uniweb/build`).
 * Loaded here, not with this file's imports: a project may hold a build older than this CLI.
 */
export async function checkStaleSources({ foundationName, srcDir, issues }) {
  const { staleSources, staleSourceNote } = await import('@uniweb/build')
  const stale = staleSources?.(join(srcDir, 'styles.css')) || []
  if (stale.length === 0) return
  const id = 'stale-source'
  issues.push({ id, type: 'warn', foundation: foundationName, message: `${foundationName} has a @source that finds nothing` })
  warn(`[${id}] ${foundationName} has a @source that finds nothing, so its CSS is missing every class that was only there`)
  for (const line of stale) log(`    @source "${line.source}"  (${staleSourceNote(line)})`)
  log(`    Paths are relative to styles.css.`)
}

/**
 * Code in a foundation that writes classes no `@source` reads (`unreadFolders`, `@uniweb/build`).
 * Loaded here for the same reason. A project a template or an older scaffold started keeps its
 * stylesheet through `uniweb update`, so this is how it hears.
 */
export async function checkUnreadFolders({ foundationName, srcDir, issues }) {
  const { unreadFolders } = await import('@uniweb/build')
  const unread = unreadFolders?.(join(srcDir, 'styles.css')) || []
  if (unread.length === 0) return
  const id = 'unread-folder'
  issues.push({ id, type: 'warn', foundation: foundationName, message: `${foundationName} writes classes where styles.css names no @source` })
  warn(`[${id}] ${foundationName} writes classes where styles.css names no @source, so a site build and \`uniweb dev\` miss any class only used there`)
  log(`    Have Tailwind read the whole foundation, and no folder can be left out — in styles.css:`)
  log(`      @import "tailwindcss" source("./");`)
  log(`    Or add:`)
  for (const { line } of unread) log(`      ${line}`)
}

/**
 * A library the foundation bundles whose classes no `@source` reads (`unreadLibraries`, `@uniweb/build`):
 * missing from the foundation's own CSS, which a hosted site loads with it, and from a site build's.
 * Loaded here for the same reason.
 */
export async function checkUnreadLibraries({ foundationName, srcDir, foundationDir, issues }) {
  const { unreadLibraries, copiedLibraries, copiedLibrariesWarning } = await import('@uniweb/build')
  // ⛔ A check that throws stops nothing: until 2026-11-10 an unreadable folder in a library ended
  // doctor here, every later check skipped.
  let unread = []
  try {
    unread = unreadLibraries?.(join(srcDir, 'styles.css'), foundationDir) || []
  } catch {
    unread = []
  }
  // A library the package manager installed as a copy, which a change to its folder doesn't reach.
  let copied = []
  try {
    copied = copiedLibraries?.(foundationDir) || []
  } catch {
    copied = []
  }
  if (copied.length) {
    const id = 'copied-library'
    const named = copied.map(({ name }) => name).join(', ')
    issues.push({ id, type: 'warn', foundation: foundationName, message: `${foundationName} bundles ${named}, installed as a copy` })
    warn(`[${id}] ${copiedLibrariesWarning(copied, findWorkspaceRoot(foundationDir) || undefined).replace(/^\[uniweb\] /, '')}`)
  }
  if (unread.length === 0) return
  const id = 'unread-library'
  const named = unread.map(({ name }) => name).join(', ')
  issues.push({ id, type: 'warn', foundation: foundationName, message: `${foundationName} bundles ${named}, whose classes its styles.css does not read` })
  warn(`[${id}] ${foundationName} bundles ${named}, whose classes its styles.css does not read, so they are missing from its CSS and from its sites'`)
  // A library another library depends on is read from that one's stylesheet (`to`).
  for (const to of [...new Set(unread.map((u) => u.to ?? null))].sort((a, b) => Number(!!a) - Number(!!b))) {
    log(`    Add to ${to ? `${to}'s ` : ''}styles.css:`)
    for (const { line } of unread.filter((u) => (u.to ?? null) === to)) log(`      ${line}`)
  }
}

/**
 * Source with its comments removed.
 *
 * ⚠️ MEASURED, NOT PRECAUTIONARY. The first cut of this check searched the raw
 * text, and passed on `templates/services` with the gate deliberately deleted
 * from the code — because the component's JSDoc still said `canSubmit`. Prose
 * about a gate is not a gate.
 *
 * ⛔ Whole-line and block comments only, deliberately. A line that begins with
 * `//` or `*` is unambiguously a comment, so stripping it can never remove real
 * code; hunting trailing comments would mean deciding whether a `//` sits
 * inside a string, and getting that wrong deletes code and invents a warning.
 * The residue is that a gate named ONLY in a trailing comment still reads as
 * used, which is a missed warning — the safe direction.
 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
}

export function checkUngatedServiceControls({ foundationName, folderName, srcDir, issues }) {
  const found = []

  forEachSourceFile(srcDir, (raw, file) => {
    const text = stripComments(raw)
    for (const { hook, gate, alt, draws } of SERVICE_GATES) {
      // A call, not merely an import: re-exporting a hook is not drawing with it.
      if (!new RegExp(`\\b${hook}\\s*\\(`).test(text)) continue
      // Either the hook's own returned field, or kit's standalone predicate for
      // the same service — both are the gate, and a component that reads one
      // does not need the other.
      if (new RegExp(`\\b${gate}\\b`).test(text)) continue
      if (alt && new RegExp(`\\b${alt}\\s*\\(`).test(text)) continue
      found.push({ file, hook, gate, alt, draws })
    }
  })

  if (found.length === 0) return

  const id = 'ungated-service-control'
  for (const f of found) {
    issues.push({
      id,
      type: 'warn',
      foundation: foundationName,
      message: `${foundationName}/${f.file} calls ${f.hook}() without reading ${f.gate}`,
      details: f,
    })
    warn(`[${id}] ${folderName}/${f.file} calls ${f.hook}() and never reads ${f.gate}`)
    log(`    It draws ${f.draws} even on a site with no such service, where the`)
    log(`    control cannot work. Gate on it instead:`)
    log(`      ${colors.dim}const { ${f.gate} } = ${f.hook}(…)${colors.reset}`)
    log(`      ${colors.dim}if (!${f.gate}) return null${colors.reset}`)
    if (f.alt) log(`    ${colors.dim}…or ${f.alt}() from @uniweb/kit, which needs no hook.${colors.reset}`)
  }
}

export function checkTrackingBlock({ siteName, siteYml, issues }) {
  const tracking = siteYml?.services?.tracking
  if (tracking === undefined || tracking === null || typeof tracking === 'boolean') return
  if (typeof tracking === 'string') return

  if (typeof tracking !== 'object' || Array.isArray(tracking)) {
    const id = 'tracking-not-an-object'
    issues.push({
      id,
      type: 'warn',
      site: siteName,
      message: `site.yml: \`services.tracking\` should be true, false, an address, or a map of options`
    })
    warn(`[${id}] ${siteName}: \`services.tracking\` is neither true, false, an address nor a map of options.`)
    return
  }

  const known = new Set(TRACKING_KEYS)
  const unknown = Object.keys(tracking).filter((k) => !known.has(k))
  if (unknown.length > 0) {
    const id = 'tracking-unknown-key'
    issues.push({
      id,
      type: 'warn',
      site: siteName,
      message: `site.yml: \`services.tracking\` has ${unknown.length === 1 ? 'an unknown key' : 'unknown keys'}: ${unknown.join(', ')}`
    })
    warn(
      `[${id}] ${siteName}: \`services.tracking\` ${unknown.length === 1 ? 'key' : 'keys'} ${unknown
        .map((k) => `'${k}'`)
        .join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not recognized.`
    )
    for (const key of unknown) {
      const near = nearestKnownKey(key, known)
      if (near) log(`    ${colors.dim}'${key}' — did you mean ${colors.reset}${colors.green}${near}${colors.reset}${colors.dim}?${colors.reset}`)
    }
    log(
      `    ${colors.dim}Not an option the site's tracking reads — sent to your host as a setting. Known: ${TRACKING_KEYS.join(', ')}.${colors.reset}`
    )
  }

  // `consent` is exact-matched against 'required'. A near miss is not a typo
  // with a cosmetic cost — it is a consent gate the author believes they asked
  // for and did not get.
  if ('consent' in tracking) {
    const value = tracking.consent
    const spelling = value === null || value === undefined ? '' : String(value).trim().toLowerCase()

    // ⛔ The gate test is against the RAW value, because the runtime's is:
    // `options.consent === 'required'`, exact and case-sensitive. Lowercasing
    // before this comparison made `Required` look correct to the checker — the
    // check stopped testing the thing it was written to catch. The normalized
    // spelling is only for deciding whether a wrong value reads as an ATTEMPT.
    const gateIsOn = value === 'required'
    const looksIntended =
      spelling === '' || spelling === 'required' || CONSENT_NEAR_MISSES.has(spelling)

    if (!gateIsOn && looksIntended) {
      const id = 'tracking-consent-not-required'
      const shown = spelling === '' ? 'an empty value' : `\`${String(value)}\``
      issues.push({
        id,
        type: 'warn',
        site: siteName,
        message: `site.yml: \`services.tracking.consent\` is ${shown} — only the exact value \`required\` turns the gate on`
      })
      warn(`[${id}] ${siteName}: \`services.tracking.consent\` is ${shown}; the gate is OFF.`)
      log(
        `    ${colors.dim}Only \`consent: required\` holds events until a visitor answers. Anything else${colors.reset}`
      )
      log(
        `    ${colors.dim}sends immediately — including a blank value, which YAML reads as null.${colors.reset}`
      )
    }
  }

  // An entry that yields no URL is dropped by the loader without a sound.
  const declared = tracking.scripts
  if (declared !== undefined) {
    const list = Array.isArray(declared) ? declared : [declared]
    const bad = list.filter(
      (e) => !(typeof e === 'string' ? e.trim() : typeof e?.src === 'string' && e.src.trim())
    )
    if (bad.length > 0) {
      const id = 'tracking-script-without-url'
      issues.push({
        id,
        type: 'warn',
        site: siteName,
        message: `site.yml: \`services.tracking.scripts\` has ${bad.length} ${bad.length === 1 ? 'entry' : 'entries'} with no URL`
      })
      warn(
        `[${id}] ${siteName}: ${bad.length} \`services.tracking.scripts\` ${bad.length === 1 ? 'entry has' : 'entries have'} no URL and will not load.`
      )
      log(
        `    ${colors.dim}An entry is a URL, or an object with a \`src\`. Anything else is dropped silently.${colors.reset}`
      )
    }
  }
}

/** Levenshtein distance, iterative two-row form. */
function editDistance(a, b) {
  if (a === b) return 0
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        prev[j] + 1,
        row[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      )
    }
    prev = row
  }
  return prev[b.length]
}

/**
 * A site whose content declares a form needs somewhere to send it.
 *
 * Two things can supply that: `services.submit` in site.yml — asking the host for
 * form handling, or naming the site's own — or the host at serve time. Doctor can
 * only see the first — so it warns only when *nothing* could plausibly supply one:
 * no entry, and no deploy target that would put a host in the picture. On a site
 * bound to a host, an absent entry can be the correct configuration, and warning
 * there would nag exactly the people who got it right.
 *
 * The consequence of being wrong in the other direction is what justifies the
 * check at all: a form with no destination is not drawn, which is easy to ship
 * without noticing.
 */
export async function checkFormSubmitTarget({ sitePath, siteName, siteYml, issues }) {
  if (siteYml?.services?.submit) return

  const forms = findFormContent(sitePath, siteYml)
  if (forms.length === 0) return

  // A configured deploy target means a host is in the picture and may supply a
  // destination we cannot see from here.
  let deployYml = null
  try {
    deployYml = await loadDeployYml(sitePath)
  } catch {
    // malformed deploy.yml is reported by its own check; treat as absent here
  }
  if (deployYml?.targets && Object.keys(deployYml.targets).length > 0) return

  const id = 'form-without-submit-target'
  const n = forms.length
  issues.push({
    id,
    type: 'warn',
    site: siteName,
    message: `${n} content file${n === 1 ? '' : 's'} declare${n === 1 ? 's' : ''} a form, but no submission destination is configured`
  })
  warn(`[${id}] ${n} content file${n === 1 ? '' : 's'} declare${n === 1 ? 's' : ''} a form with nowhere to send it`)
  for (const f of forms.slice(0, 5)) log(`    • ${f}`)
  if (n > 5) log(`    ${colors.dim}…and ${n - 5} more${colors.reset}`)
  log(
    `    Ask your host for form handling — ${colors.green}services: { submit: true }${colors.reset} — or name your own: ${colors.green}services: { submit: https://… }${colors.reset}.`
  )
  log(
    `    ${colors.dim}A host that handles submissions supplies one itself — this check is skipped once a deploy target is configured.${colors.reset}`
  )
}

/** The host a site's default deploy target names (`deploy.yml`), or null. */
function defaultDeployHost(deployYml) {
  const targets = deployYml?.targets || {}
  const names = Object.keys(targets)
  const name = deployYml?.default || (names.length === 1 ? names[0] : null)
  return name ? targets[name]?.host || name : null
}

/** Hosts that state where they serve a site — so it needs no `seo.origin` of its own. */
const ADDRESS_STATING_HOSTS = new Set(['uniweb', 'netlify', 'vercel'])

/** Whether a Uniweb backend keeps this site: one pushed from here, or cloned from there. */
const keptOnABackend = (sitePath) => listSyncedBackends(sitePath).some((origin) => readBackendState(sitePath, origin).site?.uuid)

/**
 * Where the site lives — what every absolute URL it states is made on: a page's canonical and
 * `og:url`, its `sitemap.xml`, its agent index's links (`@uniweb/build`'s `site/site-address.js`).
 * A host may state it: Netlify and Vercel at build, a Uniweb host when it serves the site, GitHub
 * Pages through the workflow `uniweb add ci` writes. Otherwise `seo.origin` does. ⛔ Until
 * 2026-10-25 this asked for `seo.baseUrl` — which, once set, gave every page the home page's
 * canonical — and named only the agent index.
 */
export async function checkSiteAddress({ sitePath, siteName, siteYml, workspaceDir, issues }) {
  try {
    refuseUnreadableAddress(siteYml, 'site.yml')
  } catch (err) {
    const id = 'site-address-config'
    const message = err.message.replace(/^\[uniweb\] /, '')
    issues.push({ id, type: 'error', site: siteName, message })
    error(`[${id}] ${message}`)
    return
  }
  if (siteYml?.seo?.origin) return

  let deployYml = null
  try {
    deployYml = await loadDeployYml(sitePath)
  } catch {
    // malformed deploy.yml is reported by its own check; treat as absent here
  }
  const host = defaultDeployHost(deployYml)
  if (ADDRESS_STATING_HOSTS.has(host)) return
  // ⭐ A site a Uniweb backend keeps goes live there unless it names another host, and may have been published from the
  // app, which leaves no `deploy.yml` here. `seo.origin` is read by a static build alone. ⛔ Until 2027-01-01 a site
  // just cloned was asked for one.
  if (!host && keptOnABackend(sitePath)) return

  const without = 'Without one, no page states a canonical URL, no sitemap.xml is written, and llms.txt links and the image a link preview shows (og:image) are root-relative.'
  if (host === 'github-pages') {
    const workflowPath = join(workspaceDir, '.github', 'workflows', 'deploy-github-pages.yml')
    const workflow = existsSync(workflowPath) ? readFileSync(workflowPath, 'utf8') : null
    if (workflow?.includes('UNIWEB_ORIGIN')) return
    if (workflow) {
      const id = 'site-address-from-github'
      issues.push({
        id,
        type: 'warn',
        site: siteName,
        message: "The GitHub Pages workflow does not hand the build the address GitHub serves the site at"
      })
      warn(`[${id}] GitHub Pages states where it serves this site, but the workflow predates reading it`)
      log(`    Regenerate it: ${colors.green}uniweb add ci --host=github-pages --force${colors.reset} — or set ${colors.green}seo.origin${colors.reset} in site.yml`)
      log(`    ${colors.dim}${without}${colors.reset}`)
      return
    }
  }

  // ⭐ A warning once a host is named that does not state it. With none named yet the site may well
  // go to one that does, so it is a note. ⛔ Until 2026-10-30 every new project got the warning,
  // and an agent told to read it had no address to give but an invented one.
  const id = 'site-address-unknown'
  issues.push({
    id,
    type: host ? 'warn' : 'info',
    site: siteName,
    message: 'The site states no address: no canonical URLs, no sitemap.xml, a root-relative llms.txt and og:image'
  })
  ;(host ? warn : info)(`[${id}] Nothing states where this site is served`)
  log(`    Set ${colors.green}seo.origin${colors.reset} in site.yml — the origin it is served from, e.g. https://example.com`)
  log(`    ${colors.dim}A host that states it needs none: Uniweb, Netlify, Vercel, and the GitHub Pages workflow \`uniweb add ci\` writes.${colors.reset}`)
  log(`    ${colors.dim}${without}${colors.reset}`)
}

/**
 * `blueprint.yml` — how a backend started from the site begins. What a build and a push would refuse
 * is an error; a line a backend would leave out — a type none of the site's foundations declares — a
 * warning, as the push says it; and a blueprint whose types could not be checked here, a note saying
 * why, since a clean report would otherwise read as checked.
 */
export async function checkBlueprint({ sitePath, siteName, siteYml, issues }) {
  let blueprint
  try {
    blueprint = readBlueprint(sitePath)
    refuseUnreadableBlueprint(blueprint, { siteYml })
  } catch (err) {
    const id = 'blueprint-unreadable'
    const message = err.message.replace(/^\[uniweb\] /, '')
    issues.push({ id, type: 'error', site: siteName, message })
    error(`[${id}] ${message}`)
    return
  }
  if (!blueprint) return
  const scope = await siteSelfScope(sitePath)
  const declared = await siteDeclaredTypes(sitePath, siteYml, { scope })
  // A line whose mapping doesn't fit its channel is one a build and a push refuse: an error here.
  for (const line of mappingMisfits(blueprint, { scope, fits: declared.fits })) {
    const id = 'blueprint-mapping-misfit'
    const message = `${BLUEPRINT_FILE}: ${line}`
    issues.push({ id, type: 'error', site: siteName, message })
    error(`[${id}] ${message}`)
  }
  for (const line of blueprintWarnings(blueprint, { scope, declared })) {
    const id = 'blueprint-leaves-out'
    issues.push({ id, type: 'warn', site: siteName, message: line })
    warn(`[${id}] ${line}`)
  }
  const namesTypes = ['access', 'publicQueries', 'store', 'integrations'].some((key) => blueprint[key] && Object.keys(blueprint[key]).length)
  if (namesTypes && !declared.types) {
    const id = 'blueprint-types-unchecked'
    const message = `${BLUEPRINT_FILE}: its types were not checked against the site's foundations — ${declared.unread.join('; ')}`
    issues.push({ id, type: 'info', site: siteName, message })
    info(`[${id}] ${message}`)
  }
}

// What a link preview draws, from the platforms' own pages, read 2026-10-27. Facebook
// (developers.facebook.com/docs/sharing/webmasters/images): 1.91:1 shows the whole image, at least
// 1200×630 for high-resolution screens and 600×315 for a large card, 8 MB at most. LinkedIn
// (linkedin.com/help/linkedin/answer/a521928): 1.91:1, at least 1200×627, 5 MB at most, and a
// thumbnail for an image under 401 px wide.
const CARD = { width: 1200, height: 630, ratio: 1.91 }
const CARD_LARGE = { width: 600, height: 315 }
const CARD_MAX_BYTES = 5 * 1024 * 1024
// The formats link previews draw. SVG is not among them: X's card rules exclude it by name.
const CARD_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif'])
// No search engine or preview publishes one length; their snippets commonly end near this.
const DESCRIPTION_SHOWN = 160

/** A path into the site's own files (`/images/card.jpg`), not an address of its own. */
const isSitePath = (v) => typeof v === 'string' && v.startsWith('/') && !v.startsWith('//')

/** `/x` → the file under the site's public/ that serves it, or null when there is none. */
function siteFile(sitePath, ref) {
  let resolved
  try {
    ;({ resolved } = resolveAssetPath(ref, join(sitePath, 'site.yml'), sitePath))
  } catch (err) {
    // A file in assets/, which no longer serves a `/x` — the build says how to move it.
    if (err?.code === 'ASSETS_FOLDER_RETIRED') return null
    throw err
  }
  return resolved && existsSync(resolved) ? resolved : null
}

/** Up to `n` items, then how many more. */
function listSome(items, n = 5) {
  for (const item of items.slice(0, n)) log(`    • ${item}`)
  if (items.length > n) log(`    ${colors.dim}…and ${items.length - n} more${colors.reset}`)
}

/** A site's local video references: `/x.mp4`, `./x.mov` and the like, in its pages, layout and records. */
function localVideoRefs(sitePath) {
  const refs = new Set()
  const ref = /(?:\]\(|:\s*['"]?|\s)(\.{0,2}\/(?!\/)[^\s)'"\]]+\.(?:mp4|m4v|mov|webm))\b/gi
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(md|ya?ml|json)$/.test(entry.name)) {
        for (const match of readFileSync(path, 'utf8').matchAll(ref)) refs.add(match[1])
      }
    }
  }
  for (const dir of ['pages', 'layout', 'records']) walk(join(sitePath, dir))
  return [...refs]
}

/**
 * Whether a push can make the site's videos smaller. `uniweb push` and `uniweb publish` prepare a
 * video a page plays with this machine's `ffmpeg`, when it has `libx264`; with none, a video goes up
 * as it is, without its location. Said only where the site has videos, and only when there is no
 * such `ffmpeg`: the CLI ships no encoder [Diego, 2026-11-12: "Clearly we are not going to ship
 * ffmpeg inside the CLI. That's out of the question. The cli help or `doctor` command can suggest
 * installing it, and it can check if it's already available and use it."].
 *
 * @param {{ sitePath: string, siteName: string, issues: object[], tools?: object|null }} options
 *   `tools`: what `findVideoTools` found, for a test to say
 */
export async function checkVideoTools({ sitePath, siteName, issues, tools }) {
  const videos = localVideoRefs(sitePath)
  if (videos.length === 0) return
  const found = tools === undefined ? await findVideoTools() : tools
  if (found) return
  const id = 'video-encoder-none'
  const n = videos.length
  const message = `A push uploads this site's ${n === 1 ? 'video' : `${n} videos`} as ${n === 1 ? 'it is' : 'they are'}: this machine has no ffmpeg with libx264`
  issues.push({ id, type: 'info', site: siteName, message })
  info(`[${id}] ${message}`)
  log(`    Install ffmpeg (on a Mac: ${colors.green}brew install ffmpeg${colors.reset}), and a push makes a new or changed video smaller before it goes up: H.264 at most 1920 on its long edge, about 5 Mbps at 1080p. A video already stored stays as it is.`)
}

/**
 * What a link to the site shows. A chat, a feed or a search result draws a card from a page's head
 * tags (`Page#getHeadMeta`): its image — the page's `seo.image`, else the site's — its title and its
 * description. Nothing fails when they are wrong; a shared link just looks it, and only the source
 * says why: whether the image is there, its size and format, and the text.
 *
 * Read from the build's own collect (`collectSiteContent`), so the pages are the ones the site
 * publishes — drafts dropped, the home page found by the site's own rule — and a page.yml the build
 * cannot parse is reported as that, never as a page with no description. A page made from a record
 * (`[slug]`) takes its image and title from the record, which no file here describes, so it is left
 * out. An image at an address of its own is left alone: doctor reads files, it fetches nothing.
 *
 * `route` checks that one page, by the same rules: the page a post or an ad links to
 * (`uniweb promote check <route>`), whose card a network draws from its head.
 */
export async function checkLinkPreviews({ sitePath, siteName, issues, route = null }) {
  let content
  let failure = null
  // The collect reports its progress on the console; this report is doctor's.
  const { log: consoleLog, warn: consoleWarn } = console
  console.log = console.warn = () => {}
  try {
    content = await collectSiteContent(sitePath, { dropUnpublished: true, strict: true })
  } catch (err) {
    failure = err
  } finally {
    console.log = consoleLog
    console.warn = consoleWarn
  }
  if (failure) {
    const id = 'site-content-unreadable'
    const [first, ...rest] = String(failure.message)
      .replace(/^\[content-collector\] /, '')
      .replaceAll(`${sitePath}/`, '')
      .split('\n')
    issues.push({ id, type: 'error', site: siteName, message: first })
    error(`[${id}] ${first}`)
    for (const line of rest) if (line.trim()) log(`    ${colors.dim}${line}${colors.reset}`)
    log(`    ${colors.dim}\`uniweb build\` stops on the same thing. Link previews were not checked.${colors.reset}`)
    return
  }

  // A folder with no content of its own only redirects (to its first page), so a link never lands on it.
  let pages = (content.pages || []).filter((p) => !p.isDynamic && p.hasContent !== false)
  if (route !== null) {
    const key = (r) => String(r).replace(/\/+$/, '') || '/'
    pages = pages.filter((p) => key(p.route) === key(route))
    if (pages.length === 0) {
      const id = 'page-unknown'
      issues.push({ id, type: 'warn', site: siteName, message: `The site's files have no page ${route}` })
      warn(`[${id}] The site's files have no page ${route}, or it only leads to the page under it`)
      return
    }
  }
  if (pages.length === 0) return
  const site = content.config || {}
  const siteImage = site.seo?.image || null

  // ── The image ──────────────────────────────────────────────────────────────
  const without = pages.filter((p) => !(p.seo?.image || siteImage))
  if (without.length > 0) {
    const id = 'share-image-none'
    const n = without.length
    const message = route
      ? `Links to ${route} show no image`
      : n === pages.length ? 'Links to this site show no image' : `Links to ${n} page${n === 1 ? '' : 's'} show no image`
    issues.push({ id, type: 'info', site: siteName, message })
    info(`[${id}] ${message}`)
    if (without.length < pages.length) listSome(without.map((p) => p.route))
    if (route) log(`    Give it ${colors.green}seo.image${colors.reset} in its page.yml, a card of its own — or set one in site.yml, which every page without one shows. A ${CARD.width}×${CARD.height} JPEG or PNG fills a card.`)
    else log(`    Set ${colors.green}seo.image${colors.reset} in site.yml — every page without one of its own shows it. A ${CARD.width}×${CARD.height} JPEG or PNG fills a card; ${colors.green}uniweb snapshot --share${colors.reset} makes one from the site.`)
  }

  // Each image once, with the pages that show it.
  const shownBy = new Map()
  for (const page of pages) {
    const image = page.seo?.image || siteImage
    if (!isSitePath(image)) continue
    if (!shownBy.has(image)) shownBy.set(image, [])
    shownBy.get(image).push(page.route)
  }
  let readImageSize = null
  for (const [image, routes] of shownBy) {
    const shownOn = route ?? (routes.length === pages.length ? 'every page' : routes.length === 1 ? routes[0] : `${routes.length} pages`)
    const file = siteFile(sitePath, image)
    if (!file) {
      const id = 'share-image-missing'
      issues.push({ id, type: 'warn', site: siteName, message: `${image}, the image a link to ${shownOn} shows, is not in public/` })
      warn(`[${id}] ${image} is not in public/ — a link to ${shownOn} shows no image`)
      continue
    }
    readImageSize ??= (await import('@uniweb/build/images')).readImageSize
    const size = await readImageSize(file)
    const bytes = statSync(file).size
    if (!size || !CARD_FORMATS.has(size.format)) {
      const id = 'share-image-format'
      const what = !size
        ? 'could not be read as an image'
        : size.format === 'svg'
          ? 'is an SVG, which link previews do not draw'
          : `is ${size.format.toUpperCase()}, which not every link preview draws`
      issues.push({ id, type: 'warn', site: siteName, message: `${image} ${what}` })
      warn(`[${id}] ${image}, the image a link to ${shownOn} shows, ${what}`)
      log(`    Link previews draw a JPEG, PNG, WebP or GIF; a ${CARD.width}×${CARD.height} JPEG or PNG is the safe choice.`)
      continue
    }
    if (bytes > CARD_MAX_BYTES) {
      const id = 'share-image-heavy'
      const mb = (bytes / 1024 / 1024).toFixed(1)
      issues.push({ id, type: 'warn', site: siteName, message: `${image} is ${mb} MB; LinkedIn takes 5 MB at most` })
      warn(`[${id}] ${image} is ${mb} MB — LinkedIn draws no image over 5 MB`)
      log(`    A ${CARD.width}×${CARD.height} JPEG is usually well under 1 MB.`)
    }
    const { width, height } = size
    const ratio = width / height
    const advice =
      width < CARD_LARGE.width || height < CARD_LARGE.height
        ? `under ${CARD_LARGE.width}×${CARD_LARGE.height}, previews draw it as a thumbnail, not a full card`
        : Math.abs(ratio - CARD.ratio) / CARD.ratio > 0.1
          ? `${ratio.toFixed(2)}:1 — previews crop it to ${CARD.ratio}:1`
          : width < CARD.width
            ? `high-resolution screens draw it soft`
            : null
    if (advice) {
      const id = 'share-image-shape'
      issues.push({ id, type: 'info', site: siteName, message: `${image} is ${width}×${height}: ${advice}` })
      info(`[${id}] ${image} is ${width}×${height}: ${advice}`)
      log(`    Link previews draw ${CARD.ratio}:1 — ${CARD.width}×${CARD.height} fills one, whole and sharp.`)
    }
  }

  // ── The description ────────────────────────────────────────────────────────
  // What the page states (`Page#getHeadMeta`): its own, or for the home page the site's. A page
  // marked `noindex` is left out — it asks search engines not to list it at all.
  const described = pages
    .filter((p) => !p.seo?.noindex)
    .map((p) => ({ route: p.route, text: (p.description || (p.route === '/' ? site.description : '') || '').trim() }))
  const undescribed = described.filter((p) => !p.text)
  if (undescribed.length > 0) {
    const id = 'page-description-none'
    const n = undescribed.length
    issues.push({ id, type: 'info', site: siteName, message: `${n} page${n === 1 ? ' states' : 's state'} no description` })
    info(`[${id}] ${n} page${n === 1 ? ' states' : 's state'} no description — search results and link previews pick their own text, or show none`)
    listSome(undescribed.map((p) => p.route))
    log(`    Give each a ${colors.green}description:${colors.reset} in its page.yml, or the frontmatter of a page that is one file — a sentence or two, under ${DESCRIPTION_SHOWN} characters.`)
  }
  const long = described.filter((p) => p.text.length > DESCRIPTION_SHOWN)
  if (long.length > 0) {
    const id = 'page-description-long'
    const n = long.length
    issues.push({ id, type: 'info', site: siteName, message: `${n} description${n === 1 ? ' runs' : 's run'} past ${DESCRIPTION_SHOWN} characters` })
    info(`[${id}] ${n} description${n === 1 ? ' runs' : 's run'} past ${DESCRIPTION_SHOWN} characters — search results and link previews cut ${n === 1 ? 'it' : 'them'} short`)
    listSome(long.map((p) => `${p.route} ${colors.dim}(${p.text.length})${colors.reset}`))
  }
}

/**
 * The tab icon. A static build links `site.yml`'s `favicon:`, else the favicon its public folder
 * holds (`findPublicFavicon`); a Uniweb host's pages link only the one `favicon:` names, and only
 * that file is uploaded. So a site whose icon is found rather than named has one on a static host
 * and none on a Uniweb host — every site made from a template that ships `public/favicon.svg`
 * before 2026-10-27, when the templates started naming it.
 */
export async function checkFavicon({ sitePath, siteName, siteYml, issues, shouldFix, fixed: reportFixed }) {
  const named = typeof siteYml?.favicon === 'string' ? siteYml.favicon.trim() : ''
  if (named) {
    if (!isSitePath(named) || siteFile(sitePath, named)) return
    const id = 'favicon-missing'
    issues.push({ id, type: 'warn', site: siteName, message: `favicon: ${named} is not in public/` })
    warn(`[${id}] favicon: ${named} is not in public/ — every page links an icon that is not there`)
    return
  }

  const found = findPublicFavicon(join(sitePath, 'public'))
  if (!found) return
  const id = 'favicon-unnamed'
  const value = `/${found}`
  const issue = {
    id,
    type: 'info',
    site: siteName,
    message: `public/${found} is not named in site.yml, so a Uniweb host's pages do not link it`,
    fixable: true
  }
  issues.push(issue)
  info(`[${id}] public/${found} is not named in site.yml — a static build links it, a Uniweb host's pages do not`)
  if (shouldFix?.(id)) {
    try {
      writeSiteConfig(sitePath, { favicon: value })
      issue.fixed = true
      reportFixed?.(`site.yml now names favicon: ${value}`)
      return
    } catch (err) {
      warn(`[${id}] could not write site.yml: ${err.message}`)
    }
  }
  log(`    Add ${colors.green}favicon: ${value}${colors.reset} to site.yml — ${colors.dim}uniweb doctor --fix ${id}${colors.reset}`)
}

// The icon iOS puts on a home screen, from Apple's guidance (the archived Safari Web Content Guide,
// read 2026-10-27): a PNG — an SVG favicon is not used — 180×180 for the largest iPhone screens,
// with no transparency, which iOS draws black. A page that links none, iOS asks the site's root for
// `/apple-touch-icon.png`.
const TOUCH_ICON_SIZE = 180
const TOUCH_ICON_FILE = 'apple-touch-icon.png'

/**
 * The touch icon: `site.yml`'s `touchIcon:`. A static build links the one it names, and a push
 * sends that file and no other, so a Uniweb host has none the site does not name — not even the
 * `/apple-touch-icon.png` iOS asks a static host for. A named one is measured: a PNG, square, at
 * least 180×180, every pixel opaque.
 */
export async function checkTouchIcon({ sitePath, siteName, siteYml, issues, shouldFix, fixed: reportFixed }) {
  const named = typeof siteYml?.touchIcon === 'string' ? siteYml.touchIcon.trim() : ''
  if (!named) {
    if (!existsSync(join(sitePath, 'public', TOUCH_ICON_FILE))) {
      const id = 'touch-icon-none'
      issues.push({ id, type: 'info', site: siteName, message: 'site.yml names no touch icon, the icon iOS puts on a home screen' })
      info(`[${id}] site.yml names no touch icon — the icon iOS puts on a home screen and Safari shows on its start page`)
      log(`    Add a ${TOUCH_ICON_SIZE}×${TOUCH_ICON_SIZE} PNG with no transparency to public/ and name it: ${colors.green}touchIcon: /touch-icon.png${colors.reset}`)
      return
    }
    const id = 'touch-icon-unnamed'
    const value = `/${TOUCH_ICON_FILE}`
    const issue = {
      id,
      type: 'info',
      site: siteName,
      message: `public/${TOUCH_ICON_FILE} is not named in site.yml, so a Uniweb host has no touch icon`,
      fixable: true
    }
    issues.push(issue)
    info(`[${id}] public/${TOUCH_ICON_FILE} is not named in site.yml — iOS finds it on a static host, but a Uniweb host is never sent it`)
    if (shouldFix?.(id)) {
      try {
        writeSiteConfig(sitePath, { touchIcon: value })
        issue.fixed = true
        reportFixed?.(`site.yml now names touchIcon: ${value}`)
        return
      } catch (err) {
        warn(`[${id}] could not write site.yml: ${err.message}`)
      }
    }
    log(`    Add ${colors.green}touchIcon: ${value}${colors.reset} to site.yml — ${colors.dim}uniweb doctor --fix ${id}${colors.reset}`)
    return
  }

  if (!isSitePath(named)) return
  const file = siteFile(sitePath, named)
  if (!file) {
    const id = 'touch-icon-missing'
    issues.push({ id, type: 'warn', site: siteName, message: `touchIcon: ${named} is not in public/` })
    warn(`[${id}] touchIcon: ${named} is not in public/ — every page links an icon that is not there`)
    return
  }
  const { readImageSize, isImageOpaque } = await import('@uniweb/build/images')
  const size = await readImageSize(file)
  if (!size || size.format !== 'png') {
    const id = 'touch-icon-format'
    const what = !size ? 'could not be read as an image' : `is ${size.format.toUpperCase()}, not a PNG`
    issues.push({ id, type: 'warn', site: siteName, message: `touchIcon: ${named} ${what}` })
    warn(`[${id}] touchIcon: ${named} ${what} — iOS takes a PNG`)
    return
  }
  if ((await isImageOpaque(file)) === false) {
    const id = 'touch-icon-transparent'
    issues.push({ id, type: 'warn', site: siteName, message: `touchIcon: ${named} has transparent pixels, which iOS draws black` })
    warn(`[${id}] touchIcon: ${named} has transparent pixels — iOS draws them black`)
    log(`    Give the icon a background of its own.`)
  }
  const { width, height } = size
  const advice =
    width !== height
      ? 'not square, as a touch icon is'
      : width < TOUCH_ICON_SIZE
        ? `under ${TOUCH_ICON_SIZE}×${TOUCH_ICON_SIZE}, iPhone screens draw it soft`
        : null
  if (advice) {
    const id = 'touch-icon-shape'
    issues.push({ id, type: 'info', site: siteName, message: `touchIcon: ${named} is ${width}×${height}: ${advice}` })
    info(`[${id}] touchIcon: ${named} is ${width}×${height}: ${advice}`)
    log(`    A ${TOUCH_ICON_SIZE}×${TOUCH_ICON_SIZE} PNG is the size iOS asks for.`)
  }
}

/** The bare map in `queries.yml`, or `{}` when there is none. */
function readQueriesYml(sitePath) {
  try {
    const doc = yaml.load(readFileSync(join(sitePath, 'queries.yml'), 'utf8'))
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {}
  } catch {
    return {}
  }
}

export function checkGeneratedDataDir({ sitePath, siteName, siteYml, issues, shouldFix, fixed }) {
  const dataDir = join(sitePath, 'public', DATA_DIR)
  // ⚠️ THE QUERIES, not the pool. `public/<DATA_DIR>/x.json` is a query's
  // MATERIALIZATION — one file per named query — so the bijection is with the
  // declared queries, never with the schema folders under `records/`.
  //
  // ⛔ BOTH HOMES, or this reports every compiled file as an orphan. A site that
  // keeps its queries in `queries.yml` has none in `site.yml`, and reading one
  // file would turn the whole check into a false positive — the loudest possible
  // failure for a check whose job is to find stale output.
  //
  // Read directly rather than through `resolveQueriesConfig`: this pass is
  // synchronous, and it needs the NAMES rather than resolved declarations.
  const declared = new Set([
    ...Object.keys(siteYml.queries || {}),
    ...Object.keys(readQueriesYml(sitePath))
  ])

  if (existsSync(dataDir)) {
    // A query `x` owns `x.json` (its list) and `x/` (its records' own files).
    // Anything else is unaccounted for.
    const orphans = readdirSync(dataDir, { withFileTypes: true })
      .filter((entry) => {
        const name = entry.isDirectory()
          ? entry.name
          : entry.name.replace(/\.json$/i, '')
        return !declared.has(name)
      })
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))

    if (orphans.length > 0) {
      const id = 'orphaned-query-output'
      issues.push({
        id,
        type: 'warn',
        site: siteName,
        message: `${orphans.length} entr${orphans.length === 1 ? 'y' : 'ies'} in public/${DATA_DIR}/ with no declared query`
      })
      warn(`[${id}] Stale output in public/${DATA_DIR}/: ${orphans.join(', ')}`)
      log(
        `    No query produces ${orphans.length === 1 ? 'it' : 'these'}. ` +
        `${orphans.length === 1 ? 'It is' : 'They are'} still served and deployed.`
      )
      if (shouldFix(id)) {
        for (const entry of orphans) {
          rmSync(join(dataDir, entry.replace(/\/$/, '')), { recursive: true, force: true })
        }
        fixed(`removed ${orphans.length} stale entr${orphans.length === 1 ? 'y' : 'ies'} from public/${DATA_DIR}/`)
      } else {
        log(`    ${colors.dim}Run \`uniweb doctor --fix ${id}\` to remove ${orphans.length === 1 ? 'it' : 'them'}.${colors.reset}`)
      }
    }
  }

  // The ignore rule. Checked whether or not the directory exists yet — the
  // point is to have it in place *before* the first build writes there.
  //
  // ⭐ ASKED OF GIT when a repository holds the site (`ignoredByRepo`): git reads every
  // rule, a workspace's root `.gitignore` naming `site/public/data/` among them, and only
  // it can say whether the build's files would be committed. Outside a repository nothing
  // is committed yet, and the site's own `.gitignore` is read for the rule `--fix` writes.
  // ⛔ Until 2026-10-25 that file was read in a repository too, so a rule in the root
  // `.gitignore` was reported as missing.
  const gitignorePath = join(sitePath, '.gitignore')
  const rule = `public/${DATA_DIR}/`
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : null
  const covered =
    // Any file the build writes there: `x.json` is a query's list.
    ignoredByRepo(sitePath, `${rule}x.json`) ??
    (existing !== null &&
      existing
        .split('\n')
        .map((line) => line.trim().replace(/\/$/, ''))
        .includes(rule.replace(/\/$/, '')))

  if (!covered) {
    const id = 'generated-data-not-ignored'
    issues.push({
      id,
      type: 'warn',
      site: siteName,
      message: `public/${DATA_DIR}/ is generated but not gitignored`
    })
    warn(`[${id}] public/${DATA_DIR}/ is build output but not gitignored`)
    log(`    Committing it means a diff on every build, and it invites editing what the build overwrites.`)
    if (shouldFix(id)) {
      const body = existing === null ? '' : existing.replace(/\n*$/, '\n')
      writeFileSync(
        gitignorePath,
        `${body}\n# Compiled query results — generated from records/ + queries.yml\n${rule}\n`
      )
      fixed(`added ${rule} to ${gitignorePath}`)
      if (existsSync(dataDir)) {
        log(`    ${colors.dim}Already-committed files need \`git rm -r --cached public/${DATA_DIR}\`.${colors.reset}`)
      }
    } else {
      log(`    ${colors.dim}Run \`uniweb doctor --fix ${id}\` to add it.${colors.reset}`)
    }
  }
}

/**
 * Main doctor command
 */
/**
 * @param {string[]} [args]
 * @param {{ quiet?: boolean }} [opts] - `quiet`: print nothing, for a command that reads the
 *   findings (`uniweb status`). Without `--fix` doctor writes nothing, so a quiet run is a
 *   read.
 * @returns {Promise<{ issues: object[], errors: number, warnings: number, fixed: number }>}
 */
/**
 * ⭐ WHAT DOCTOR CHECKS IS WHERE YOU STAND, by the rule `dev` and `status` read the folder you stand in
 * (`pick-site.js::siteAround`): in a site, that site and what it is built from, its foundation and its
 * extensions; in a foundation, the site beside it when that site is built from it, else that foundation;
 * elsewhere, the whole workspace. ⛔ Until 2026-11-08 the site beside a foundation was checked whatever
 * it was built from, so in `shop/src` beside a site on another foundation, nothing checked `shop/src`.
 * ⛔ Until 2026-11-08 only the sites were narrowed: run in one site, doctor reported on every foundation
 * in the workspace before the site's own checks, which were hard to find among them.
 *
 * @returns {{ site?: object, foundation?: object, sites: object[], foundations: object[], extensions: object[] } | null}
 *   null for the whole workspace
 */
export function doctorFocus({ workspaceDir, projectDir, allSites, foundations, extensions }) {
  const inside = (dir) => {
    const rel = relative(dir, projectDir)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }
  const foundation = foundations.find((f) => inside(f.path))
  const extension = extensions.find((e) => inside(e.path))
  const standingIn = foundation || extension
  const here = siteAround(allSites.map((s) => relative(workspaceDir, s.path)), workspaceDir, projectDir)
  if (here) {
    const site = allSites.find((s) => relative(workspaceDir, s.path) === here)
    const used = siteBuiltFrom(site.path)
    // In a foundation the site beside it isn't built from, you mean the foundation.
    if (!standingIn || used.has(realOf(standingIn.path))) {
      const isUsed = (f) => used.has(realOf(f.path))
      return { site, sites: [site], foundations: foundations.filter(isUsed), extensions: extensions.filter(isUsed) }
    }
  }
  if (!standingIn) return null
  return {
    foundation: foundation || extension,
    sites: [],
    foundations: foundation ? [foundation] : [],
    extensions: extension ? [extension] : []
  }
}

/**
 * A data schema two packages of the workspace each define under one scope — a copy, where using the
 * registered type by its full name was enough. Any foundation or site may use any registered data
 * schema; its scope is a namespace, so that names never collide, and never limits who uses it. So a
 * copy is a second definition of the one type `@acme/member` names, and the two come apart the first
 * time one is edited. A recommendation, never a failure: registering either is the registry's to judge.
 *
 * @param {{ workspaceDir: string, checkedDirs: string[]|null, issues: object[] }} ctx - `checkedDirs`,
 *   the packages checked (`doctorFocus`); null for every one
 */
export async function checkTypesDefinedTwice({ workspaceDir, checkedDirs, issues }) {
  let twice
  try {
    twice = await workspaceTypesDefinedTwice(workspaceDir)
  } catch {
    return
  }
  const checked = (file) => !checkedDirs || checkedDirs.some((dir) => {
    const rel = relative(realOf(dir), file)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  })
  for (const t of twice.filter((t) => t.files.some(checked))) {
    const id = 'type-defined-twice'
    issues.push({
      id,
      type: 'info',
      message: `${t.ref} is defined ${t.files.length} times in the workspace${t.differ ? ', differently' : ''}`,
      files: t.files.map((f) => relative(workspaceDir, f))
    })
    info(`[${id}] ${t.ref} is defined in ${t.files.length} places${t.differ ? ', and they differ' : ''}`)
    for (const f of t.files) log(`    ${relative(workspaceDir, f)}`)
    log(
      `    Any foundation can use a data schema by its full name, so keep one definition and name it in full in the ` +
        `others (${colors.green}${t.ref}${colors.reset}): in this workspace their build finds its file, with nothing to configure.`
    )
  }
}

// The folders a site is built from, by the build's own rules: its foundation (`detectFoundationType`)
// and each extension it names, as a site-relative URL or a local name (`findSiteExtension`).
function siteBuiltFrom(sitePath) {
  const used = new Set()
  const siteYml = loadSiteYml(sitePath)
  try {
    const found = detectFoundationType(siteYml?.foundation, sitePath)
    if (found?.type === 'local' && found.path) used.add(realOf(found.path))
  } catch {
    // A foundation the build cannot find: the site's own checks name it.
  }
  for (const entry of Array.isArray(siteYml?.extensions) ? siteYml.extensions : []) {
    const url = typeof entry === 'string' ? entry : entry?.url
    const name = extensionNameOf(url)?.name ?? (typeof url === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(url) ? url : null)
    const dir = name ? findSiteExtension(name, sitePath) : null
    if (dir) used.add(realOf(dir))
  }
  return used
}

function realOf(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * A site's foundation when none of the workspace's answers to its name, as the build reads it (`detectFoundationType`): a
 * released version, one loaded by its address, or a folder outside the workspace. `{ where }` says which; `{ reason }` is the
 * resolver's own, for a name nothing answers to.
 */
function foundationElsewhere(declared, sitePath) {
  // A build refuses a released version, and a site synced with a backend names one all the same.
  if (parseCatalogRef(declared)) return { where: "a released version; its source isn't in this workspace" }
  try {
    const found = detectFoundationType(declared, sitePath)
    return { where: found.type === 'url' ? 'loaded from its address' : `in ${relative(sitePath, found.path)}` }
  } catch (err) {
    return { reason: String(err?.message || err) }
  }
}

export async function doctor(args = [], { quiet = false } = {}) {
  const before = print
  print = quiet ? () => {} : toConsole
  try {
    return await runDoctor(args)
  } finally {
    print = before
  }
}

async function runDoctor(args = []) {
  log('')
  log(`${colors.blue}${colors.bright}Uniweb Doctor${colors.reset}`)
  log(`${colors.dim}Checking project configuration...${colors.reset}`)

  // Auto-fix mode. `--fix` alone fixes every recoverable issue;
  // `--fix <issue-id>` targets one. Per-issue fix logic lives next to
  // each diagnostic below so the rewrite happens with full context.
  const fixFlag = parseFixFlag(args)
  const shouldFix = (id) => fixFlag === 'all' || fixFlag === id
  // ⛔ SOME FIXES MUST NOT RIDE A BARE `--fix`. A fix derived from a GUESS — the
  // family aliases, which exist in the CLI precisely so a human approves each
  // one — becomes a silent write the moment `--fix` alone applies it, which is
  // the failure the guess was moved here to avoid. Those checks ask for the id.
  const shouldFixExplicitly = (id) => fixFlag === id
  const fixed = (msg) =>
    print(`  ${colors.green}↳ Fixed:${colors.reset} ${msg}`)

  const projectDir = resolve(process.cwd())

  // Find workspace root via the canonical primitive (recognizes
  // pnpm-workspace.yaml or package.json::workspaces).
  const workspaceDir = findWorkspaceRoot(projectDir)

  if (!workspaceDir) {
    error('Not in a Uniweb workspace')
    log(
      `${colors.dim}Run this command from your project root or a site/foundation directory.${colors.reset}`
    )
    // Returned, not exited, so a command reading the findings gets them; the CLI exits 1 on
    // an error either way.
    return {
      issues: [{ id: 'not-a-workspace', type: 'error', message: 'Not in a Uniweb workspace' }],
      errors: 1,
      warnings: 0,
      fixed: 0
    }
  }

  log('')
  info(`Workspace: ${workspaceDir}`)

  // Workspace manifest sync — keep `pnpm-workspace.yaml::packages` and
  // `package.json::workspaces` aligned. The CLI writes both on every
  // mutation (see registerWorkspacePackage in utils/config.js), but a user who
  // manually edits one can introduce drift. Drift breaks projects that
  // switch package managers (pnpm-workspace.yaml is pnpm-only;
  // package.json::workspaces is what npm and yarn read).
  const issues = []
  const ymlPath = join(workspaceDir, 'pnpm-workspace.yaml')
  if (existsSync(ymlPath)) {
    let ymlPackages = []
    try {
      ymlPackages = yaml.load(readFileSync(ymlPath, 'utf8'))?.packages || []
    } catch {
      // Malformed yaml — flag separately
      issues.push({
        id: 'workspace-yaml-malformed',
        type: 'error',
        message: 'pnpm-workspace.yaml is malformed and could not be parsed.'
      })
      error('pnpm-workspace.yaml is malformed and could not be parsed.')
    }
    const rootPkg = loadPackageJson(workspaceDir)
    const pkgWorkspaces = Array.isArray(rootPkg?.workspaces)
      ? rootPkg.workspaces
      : []
    const ymlSet = new Set(ymlPackages)
    const pkgSet = new Set(pkgWorkspaces)
    const onlyInYml = [...ymlSet].filter((g) => !pkgSet.has(g))
    const onlyInPkg = [...pkgSet].filter((g) => !ymlSet.has(g))
    if (onlyInYml.length || onlyInPkg.length) {
      const issue = {
        id: 'workspace-manifests-out-of-sync',
        type: 'warn',
        message: `pnpm-workspace.yaml and package.json::workspaces declare different package globs.`,
        details: { onlyInYml, onlyInPkg }
      }
      issues.push(issue)
      warn(
        `[workspace-manifests-out-of-sync] pnpm-workspace.yaml and package.json::workspaces are out of sync:`
      )
      if (onlyInYml.length)
        log(`    only in pnpm-workspace.yaml:        ${onlyInYml.join(', ')}`)
      if (onlyInPkg.length)
        log(`    only in package.json::workspaces:    ${onlyInPkg.join(', ')}`)
      if (shouldFix('workspace-manifests-out-of-sync')) {
        // Canonical resolution: each manifest gains what only the other lists. The
        // yaml is edited in place — its comments and every other key stay.
        // ⛔ Until 2026-10-13 it was rewritten as `{ packages: union }`, deleting
        // `onlyBuiltDependencies` and `allowBuilds` with the comments that explain them.
        const nextYml = editWorkspaceFilePackages(readFileSync(ymlPath, 'utf8'), (list) => [
          ...list,
          ...onlyInPkg
        ])
        if (nextYml == null) {
          warn(
            `Could not edit the packages: list in pnpm-workspace.yaml in place, and it is not rewritten whole. Add ${onlyInPkg.join(', ')} to it by hand.`
          )
        } else {
          writeFileSync(ymlPath, nextYml)
          const rootPkgPath = join(workspaceDir, 'package.json')
          const rootPkgSrc = readFileSync(rootPkgPath, 'utf-8')
          const rootPkg = JSON.parse(rootPkgSrc)
          rootPkg.workspaces = [...pkgWorkspaces, ...onlyInYml]
          writeJsonPreservingStyle(rootPkgPath, rootPkg, rootPkgSrc)
          issue.fixed = true
          fixed(`both manifests now list [${[...ymlPackages, ...onlyInPkg].join(', ')}]`)
        }
      } else {
        log(
          `  ${colors.dim}Pick one set of globs and copy it to the other manifest. The two should always match — pnpm reads pnpm-workspace.yaml, npm/yarn read package.json::workspaces.${colors.reset}`
        )
      }
    }
  }

  // Discover foundations + sites via the canonical workspace globs.
  // Doctor used to walk fixed paths (`foundation/`, `foundations/*`) which
  // missed the default-path `src/` shape that Thread D made canonical.
  // Using the same primitives every other command uses keeps doctor in
  // step with whatever layout the workspace has.
  const discovered = await discoverFoundations(workspaceDir)
  const foundations = []
  const extensions = []
  for (const f of discovered) {
    const fullPath = join(workspaceDir, f.path)
    // From the workspace root: in a workspace of projects, every foundation's folder is `src`.
    const entry = { path: fullPath, name: f.name, folderName: f.path }
    if (buildIsExtensionPackage(fullPath)) {
      extensions.push(entry)
    } else {
      foundations.push(entry)
    }
  }

  // Discover sites via the canonical workspace globs (same rationale as
  // foundations above: respects whatever layout the user chose).
  const allSites = (await discoverSites(workspaceDir)).map((s) => ({
    path: join(workspaceDir, s.path),
    name: s.name
  }))
  // ⭐ What is checked is where you stand (`doctorFocus`): the site you're in and what it is built from,
  // the foundation you're in, or — from anywhere else — the whole workspace.
  const focus = doctorFocus({ workspaceDir, projectDir, allSites, foundations, extensions })
  const checkedFoundations = focus ? focus.foundations : foundations
  const checkedExtensions = focus ? focus.extensions : extensions
  const sites = focus ? focus.sites : allSites
  if (focus) {
    const builtFrom = [...checkedFoundations, ...checkedExtensions].map((f) => relative(workspaceDir, f.path))
    log('')
    info(
      focus.site
        ? `Checking the site here, ${relative(workspaceDir, focus.site.path)}` +
            (builtFrom.length ? `, and what it is built from: ${builtFrom.join(', ')}.` : '.')
        : `Checking the foundation here, ${relative(workspaceDir, focus.foundation.path)}.`
    )
    log(`  ${colors.dim}Run this from ${workspaceDir} for all ${allSites.length} site(s) and ${foundations.length + extensions.length} foundation(s).${colors.reset}`)
  }

  if (checkedFoundations.length === 0) {
    // No fault in itself: a site may name a released version, and its own checks say when a name leads nowhere.
    if (!focus) info('No foundation in this workspace')
  } else {
    success(`Found ${checkedFoundations.length} foundation(s):`)
    for (const f of checkedFoundations) {
      const nameMismatch =
        f.name !== f.folderName
          ? ` ${colors.dim}(folder: ${f.folderName}/)${colors.reset}`
          : ''
      log(`    • ${f.name}${nameMismatch}`)
    }
  }

  // Prose without the tokens — a silent, total loss of styling.
  //
  // `@uniweb/kit/prose-tokens.css` is kit's prose layer, which answers to the
  // site's theme.yml. A foundation that writes `prose` (or renders
  // <Prose>/<Article>, which emit it) and does NOT import that file gets the
  // class and no rules behind it: correct markup, zero styling, and nothing
  // reported anywhere. Measured 2026-07-30 on a foundation missing only the
  // rules — every paragraph `margin-top: 0px`, no warning from Vite, Tailwind or
  // the browser. (Then the rules were Tailwind Typography's; kit's own since
  // 2026-10-19.)
  //
  // kit closes this for anyone who imports the file; this closes it for anyone
  // who does not, which is the case kit cannot reach.
  for (const f of checkedFoundations) {
    // `f.path` is already absolute (built above with join(workspaceDir, …)).
    // ⛔ The stylesheet is where the foundation's source is. Until 2026-10-31 this read the
    // package root, so a foundation with `src/` inside its package was never checked.
    const stylesPath = join(resolveFoundationSrcPath(f.path), 'styles.css')
    if (!existsSync(stylesPath)) continue

    const styles = readFileSync(stylesPath, 'utf8')
    if (styles.includes('@uniweb/kit/prose-tokens.css')) continue
    // Tailwind Typography styles `prose` too, so this prose is not unstyled.
    if (loadsTypographyPlugin(styles)) continue

    // Does anything here actually ask for prose? Either the class in the
    // stylesheet, or kit's components, which render it.
    const usesProseComponent = rendersKitProse(resolveFoundationSrcPath(f.path))
    const usesProseClass = /(^|[\s"'`])prose(\s|["'`]|$)/m.test(styles)

    if (!usesProseClass && !usesProseComponent) continue

    const id = 'prose-without-tokens'
    const reason = usesProseComponent
      ? 'renders <Prose> or <Article>'
      : 'uses the `prose` class'
    issues.push({
      id,
      type: 'warn',
      foundation: f.name,
      message: `${f.name} ${reason} but does not import prose-tokens.css`
    })
    warn(`[${id}] ${f.name} ${reason}, with no prose styling behind it`)
    log(
      `    kit's prose layer supplies the rules and it is not imported, so the ` +
      `markup is correct and completely unstyled — silently.`
    )
    log(`    Add to ${relative(workspaceDir, stylesPath)}:`)
    log(`      ${colors.dim}@import "@uniweb/kit/prose-tokens.css";${colors.reset}`)
  }

  // A `@source` that finds nothing: the build succeeds and the CSS is short every class that was
  // only there. The build says so too; here it reaches `uniweb status`.
  for (const f of checkedFoundations) {
    await checkStaleSources({ foundationName: f.name, srcDir: resolveFoundationSrcPath(f.path), issues })
    await checkUnreadFolders({ foundationName: f.name, srcDir: resolveFoundationSrcPath(f.path), issues })
    await checkUnreadLibraries({ foundationName: f.name, srcDir: resolveFoundationSrcPath(f.path), foundationDir: f.path, issues })
  }

  // A modifier kit's prose layer does not have — `prose-slate`, `prose-invert`
  // and the rest of Tailwind Typography's palettes. Since 2026-10-19 the layer
  // takes every color from the section's theme tokens, so a class list still
  // naming one styles nothing and says a design the page does not have.
  // Only where the foundation imports kit's layer and does not load the plugin
  // itself — with its own `@plugin`, the modifier still means what it says.
  for (const f of checkedFoundations) {
    const stylesPath = join(resolveFoundationSrcPath(f.path), 'styles.css')
    if (!existsSync(stylesPath)) continue
    const styles = readFileSync(stylesPath, 'utf8')
    if (!styles.includes('@uniweb/kit/prose-tokens.css')) continue
    if (loadsTypographyPlugin(styles)) {
      // Both: the plugin's rules sit in a layer above kit's and win, so prose is
      // the plugin's again — its own greys, and none of the --prose-* variables.
      const id = 'prose-plugin-alongside'
      issues.push({
        id,
        type: 'warn',
        foundation: f.name,
        message: `${f.name} loads Tailwind Typography as well as kit's prose layer`
      })
      warn(`[${id}] ${f.name} loads Tailwind Typography as well as kit's prose layer`)
      log(
        `    The plugin's rules sit above kit's and win: prose takes the plugin's greys, not the ` +
        `theme's colors, and the --prose-* variables reach nothing.`
      )
      log(`    Remove the @plugin line from ${relative(workspaceDir, stylesPath)} to use kit's layer alone.`)
      continue
    }

    const found = inertProseModifiers(resolveFoundationSrcPath(f.path))
    if (found.length === 0) continue

    const id = 'prose-modifier-inert'
    const names = [...new Set(found.flatMap((x) => x.modifiers))]
    issues.push({
      id,
      type: 'warn',
      foundation: f.name,
      message: `${f.name} names ${names.join(', ')}, which kit's prose layer does not have`
    })
    warn(`[${id}] ${f.name} names ${names.join(', ')} — they no longer do anything`)
    for (const { file, modifiers } of found.slice(0, 6)) log(`    ${file}: ${modifiers.join(', ')}`)
    log(
      `    Prose takes its colors from the section's theme tokens, so it already follows ` +
      `theme.yml and the visitor's scheme. Remove these; to change what prose looks like, ` +
      `set the theme's colors, or the --prose-* variables.`
    )
  }

  // ⛔ SAY WHEN A CHECK DID NOT RUN. Every foundation check below reads the
  // BUILT `dist/meta/schema.json` — what a consumer actually receives — and
  // returns silently when there is none. In a workspace with a site, "Foundation
  // not built yet" turns up later under that site; in a FOUNDATION-ONLY
  // workspace, which is the normal shape when a foundation is the product, it
  // never does. The report then looks clean because nothing ran.
  //
  // That is the same class as the `dist/schema.json` path bug (a check that
  // never fires is indistinguishable from a codebase with nothing to report),
  // so it is named here rather than left to be rediscovered.
  for (const f of checkedFoundations) {
    if (!loadSchemaJson(f.path)) {
      info(
        `${f.folderName}: not built, so nothing was checked here ` +
          `${colors.dim}(services, section families, retired keys)${colors.reset}`
      )
      log(`    ${colors.dim}Run \`uniweb build\` in ${f.folderName}, then doctor again.${colors.reset}`)
    }
  }

  // ── uniweb.supports — the services this foundation says it is built against ──
  for (const f of checkedFoundations) {
    await checkFoundationSupports({
      foundationName: f.name,
      folderName: f.folderName,
      foundationDir: f.path,
      pkg: loadPackageJson(f.path),
      issues,
      shouldFix,
      fixed
    })
    checkUngatedServiceControls({
      foundationName: f.name,
      folderName: f.folderName,
      srcDir: resolveFoundationSrcPath(f.path),
      issues
    })
    checkSectionFamilies({
      foundationName: f.name,
      folderName: f.folderName,
      foundationDir: f.path,
      issues,
      shouldFixExplicitly,
      fixed
    })
    // A foundation's own default — not an extension's, whose types join a site's primary foundation.
    checkDefaultSection({
      foundationName: f.name,
      folderName: f.folderName,
      foundationDir: f.path,
      issues
    })
    checkAreaTypes({
      foundationName: f.name,
      folderName: f.folderName,
      foundationDir: f.path,
      issues
    })
    checkRetiredMetaKeys({
      foundationName: f.name,
      folderName: f.folderName,
      foundationDir: f.path,
      issues
    })
  }

  // Extensions carry `uniweb.supports` too — same key, same field, and a site's
  // answer is the union across its primary foundation and its extensions. The
  // regex-era check looked at foundations only, so an extension that drew a
  // search box was never asked about one.
  for (const e of checkedExtensions) {
    await checkFoundationSupports({
      foundationName: e.name,
      folderName: e.folderName,
      foundationDir: e.path,
      pkg: loadPackageJson(e.path),
      issues,
      shouldFix,
      fixed
    })
    checkUngatedServiceControls({
      foundationName: e.name,
      folderName: e.folderName,
      srcDir: resolveFoundationSrcPath(e.path),
      issues
    })
    // An extension contributes section types by URL and lands in the same
    // picker, so its sections need a family for exactly the same reason.
    checkSectionFamilies({
      foundationName: e.name,
      folderName: e.folderName,
      foundationDir: e.path,
      issues,
      shouldFixExplicitly,
      fixed
    })
    checkAreaTypes({
      foundationName: e.name,
      folderName: e.folderName,
      foundationDir: e.path,
      issues
    })
    checkRetiredMetaKeys({
      foundationName: e.name,
      folderName: e.folderName,
      foundationDir: e.path,
      issues
    })
  }

  // A data schema two packages here each keep a file for, among those checked: one full name is one
  // type, so the second file is a copy.
  await checkTypesDefinedTwice({
    workspaceDir,
    checkedDirs: focus ? [...checkedFoundations, ...checkedExtensions].map((f) => f.path) : null,
    issues
  })

  if (checkedExtensions.length > 0) {
    log('')
    success(`Found ${checkedExtensions.length} extension(s):`)
    for (const e of checkedExtensions) {
      const nameMismatch =
        e.name !== e.folderName
          ? ` ${colors.dim}(folder: ${e.folderName}/)${colors.reset}`
          : ''
      log(`    • ${e.name}${nameMismatch}`)
    }
  }

  // The sites checked were chosen with the foundations (`doctorFocus`, above).
  if (sites.length === 0) {
    // In a foundation, its sites are checked from where each one is, or from the workspace root.
    if (!focus) warn('No sites found')
  } else {
    log('')
    success(`Found ${sites.length} site(s):`)
    for (const s of sites) {
      log(`    • ${s.name}`)
      checkSiteNameIsAFolder({
        siteName: s.name,
        sitePath: relative(workspaceDir, s.path),
        packagePaths: [...discovered.map((f) => f.path), ...allSites.map((o) => relative(workspaceDir, o.path))],
        issues
      })
    }
  }

  // Check each site (issues array was declared earlier alongside the
  // workspace-manifest-sync check).
  for (const site of sites) {
    const siteName = site.name
    const sitePath = site.path
    const siteYml = loadSiteYml(sitePath)
    const sitePkg = loadPackageJson(sitePath)

    log('')
    info(`Checking site: ${siteName}`)

    if (!siteYml) {
      issues.push({
        type: 'error',
        site: siteName,
        message: 'Missing site.yml'
      })
      error('Missing site.yml')
      continue
    }

    if (!sitePkg) {
      issues.push({
        type: 'error',
        site: siteName,
        message: 'Missing package.json'
      })
      error('Missing package.json')
      continue
    }

    await checkSiteAddress({ sitePath, siteName, siteYml, workspaceDir, issues })
    // What a link to the site shows, its tab icon, and its home-screen icon.
    await checkLinkPreviews({ sitePath, siteName, issues })
    await checkFavicon({ sitePath, siteName, siteYml, issues, shouldFix, fixed })
    await checkTouchIcon({ sitePath, siteName, siteYml, issues, shouldFix, fixed })
    // Whether a push can make its videos smaller.
    await checkVideoTools({ sitePath, siteName, issues })

    // Forms need a destination, and having none is only visible on the page.
    await checkFormSubmitTarget({ sitePath, siteName, siteYml, issues })
    checkAgentsBlock({ siteName, siteYml, issues })
    checkTrackingBlock({ siteName, siteYml, issues })
    // How a backend started from the site begins: what a push would refuse, and what a backend would leave out.
    await checkBlueprint({ sitePath, siteName, siteYml, issues })

    // `public/<DATA_DIR>/` is the build's output directory and nothing else —
    // `records/` is the only supported way to provide structured data. That makes the mapping a bijection: every entry there should be backed
    // by a declared QUERY, so anything else is stale, and identifiable.
    //
    // It matters because the directory is written into the source tree rather
    // than dist/, so what lands there persists and gets deployed. A collection
    // removed from site.yml leaves its compiled records behind — visible to
    // anyone who knows the URL, listed by nothing.
    checkGeneratedDataDir({
      sitePath,
      siteName,
      siteYml,
      issues,
      shouldFix,
      fixed
    })

    const declared = siteYml.foundation
    const foundationName = declared && typeof declared === 'object' ? declared.name || declared.url : declared
    if (!foundationName) {
      warn('No foundation specified in site.yml (using runtime loading?)')
      continue
    }

    // Check if foundation name matches a known foundation
    const matchingFoundation = foundations.find(
      (f) => f.name === foundationName
    )

    if (!matchingFoundation) {
      // Check if it might match a folder name instead
      const folderMatch = foundations.find(
        (f) => f.folderName === foundationName
      )
      if (folderMatch) {
        const issue = {
          id: 'foundation-name-mismatch',
          type: 'error',
          site: siteName,
          message: `Foundation mismatch: site.yml uses folder name "${foundationName}" instead of package name "${folderMatch.name}"`
        }
        issues.push(issue)
        error(`[foundation-name-mismatch] Foundation mismatch:`)
        log(
          `    site.yml says: ${colors.yellow}foundation: ${foundationName}${colors.reset}`
        )
        log(
          `    This matches the folder name, but the package name is: ${colors.green}${folderMatch.name}${colors.reset}`
        )
        if (shouldFix('foundation-name-mismatch')) {
          const siteYmlPath = join(sitePath, 'site.yml')
          const updated = { ...siteYml, foundation: folderMatch.name }
          writeFileSync(
            siteYmlPath,
            yaml.dump(updated, { flowLevel: -1, quotingType: "'" })
          )
          issue.fixed = true
          fixed(
            `${relative(workspaceDir, siteYmlPath)} now references "${folderMatch.name}"`
          )
        } else {
          log('')
          log(`  ${colors.dim}To fix, update site.yml:${colors.reset}`)
          log(`    foundation: ${folderMatch.name}`)
        }
        continue
      }

      // ⛔ Until 2027-01-01 only the workspace's own were known here, so a site naming a released version, as one cloned
      // from the app does, failed this check as soon as it was made.
      const { where, reason } = foundationElsewhere(declared, sitePath)
      if (where) {
        success(`Foundation reference: ${foundationName} (${where})`)
        continue
      }

      issues.push({
        type: 'error',
        site: siteName,
        message: `Foundation "${foundationName}" not found`
      })
      error(`Foundation "${foundationName}" not found`)
      if (foundations.length) {
        log('')
        log(`  ${colors.dim}Available foundations:${colors.reset}`)
        for (const f of foundations) {
          log(`    • ${f.name} (${f.folderName}/)`)
        }
      }
      log('')
      for (const line of reason.split('\n')) log(`  ${colors.dim}${line}${colors.reset}`)
      continue
    }

    success(`Foundation reference: ${foundationName}`)

    // Check package.json dependency
    const deps = { ...sitePkg.dependencies, ...sitePkg.devDependencies }
    const depValue = deps[foundationName]

    if (!depValue) {
      const issue = {
        id: 'missing-foundation-dep',
        type: 'error',
        site: siteName,
        message: `Missing dependency "${foundationName}" in package.json`
      }
      issues.push(issue)
      error(
        `[missing-foundation-dep] Missing dependency "${foundationName}" in package.json`
      )
      const expectedPath = `file:${relative(sitePath, matchingFoundation.path)}`
      if (shouldFix('missing-foundation-dep')) {
        const sitePkgPath = join(sitePath, 'package.json')
        const updatedPkg = { ...sitePkg }
        updatedPkg.dependencies = {
          ...(updatedPkg.dependencies || {}),
          [foundationName]: expectedPath
        }
        writeJsonPreservingStyle(sitePkgPath, updatedPkg)
        issue.fixed = true
        fixed(
          `added "${foundationName}": "${expectedPath}" to ${relative(workspaceDir, sitePkgPath)}`
        )
      } else {
        log('')
        log(
          `  ${colors.dim}Add to site's package.json dependencies:${colors.reset}`
        )
        log(`    "${foundationName}": "${expectedPath}"`)
      }
      continue
    }

    if (depValue.startsWith('file:')) {
      const depPath = join(sitePath, depValue.slice(5))
      if (!existsSync(depPath)) {
        const issue = {
          id: 'stale-file-path',
          type: 'error',
          site: siteName,
          message: `Dependency path doesn't exist: ${depValue}`
        }
        issues.push(issue)
        error(`[stale-file-path] Dependency path doesn't exist: ${depValue}`)
        const expectedPath = `file:${relative(sitePath, matchingFoundation.path)}`
        if (shouldFix('stale-file-path')) {
          const sitePkgPath = join(sitePath, 'package.json')
          const updatedPkg = { ...sitePkg }
          updatedPkg.dependencies = {
            ...(updatedPkg.dependencies || {}),
            [foundationName]: expectedPath
          }
          writeJsonPreservingStyle(sitePkgPath, updatedPkg)
          issue.fixed = true
          fixed(
            `updated "${foundationName}" to "${expectedPath}" in ${relative(workspaceDir, sitePkgPath)}`
          )
        } else {
          log('')
          log(`  ${colors.dim}Update site's package.json:${colors.reset}`)
          log(`    "${foundationName}": "${expectedPath}"`)
        }
        continue
      }
      success(`Dependency path: ${depValue}`)
    } else {
      success(`Dependency: ${depValue} (npm package)`)
    }

    // Check if foundation is built
    const foundationDist = join(matchingFoundation.path, 'dist', 'entry.js')
    if (!existsSync(foundationDist)) {
      issues.push({
        type: 'warn',
        site: siteName,
        message: `Foundation not built: ${matchingFoundation.name}`
      })
      warn(`Foundation not built yet`)
      log(`  ${colors.dim}Run: uniweb build${colors.reset}`)
    } else {
      success(`Foundation built: dist/entry.js exists`)
    }
  }

  // Check extensions: those `doctorFocus` chose, as with the foundations above.
  for (const ext of checkedExtensions) {
    log('')
    info(`Checking extension: ${ext.name}`)

    // An extension is a package that declares `extension: true` — that is how it
    // was told apart from the foundations above, wherever its folder is. (A check
    // here that it declares it could never fail, and was removed 2026-10-08.)
    success(`Extension identity: extension: true`)

    // Check for vars or layouts
    const schema = loadSchemaJson(ext.path)

    if (schema?._self?.vars && Object.keys(schema._self.vars).length > 0) {
      issues.push({
        type: 'warn',
        message: `Extension "${ext.name}" declares theme variables (vars). Extensions don't define theme variables.`
      })
      warn(`Extension declares vars — these won't take effect`)
    }

    if (schema?._layouts && Object.keys(schema._layouts).length > 0) {
      issues.push({
        type: 'warn',
        message: `Extension "${ext.name}" provides layouts. Extensions don't provide layouts.`
      })
      warn(`Extension provides layouts — these won't take effect`)
    }

    // Check if built
    const extensionDist = join(ext.path, 'dist', 'entry.js')
    if (!existsSync(extensionDist)) {
      issues.push({
        type: 'warn',
        message: `Extension not built: ${ext.name}`
      })
      warn(`Extension not built yet`)
      log(`  ${colors.dim}Run: uniweb build${colors.reset}`)
    } else {
      success(`Extension built: dist/entry.js exists`)
    }
  }

  // Check if any foundation with extension: true is wired as a primary foundation
  for (const f of foundations) {
    if (isExtensionPackage(f.path)) {
      const sitesUsingAsPrimary = sites.filter((s) => {
        const siteYml = loadSiteYml(s.path)
        return siteYml?.foundation === f.name
      })
      for (const site of sitesUsingAsPrimary) {
        issues.push({
          type: 'warn',
          site: site.name,
          message: `Foundation "${f.name}" declares extension: true but is wired as the primary foundation. It should be in extensions: instead.`
        })
        warn(
          `"${f.name}" is an extension but used as primary foundation in site "${site.name}"`
        )
        log(
          `  ${colors.dim}Move it to extensions: in site.yml instead of foundation:${colors.reset}`
        )
      }
    }
  }

  // Validate site-relative extension URLs in site.yml — by the rule the build
  // follows to copy the extension into the site (`findSiteExtension`, from
  // `@uniweb/build`), so doctor reports what the build will do. ⛔ Until
  // 2026-10-13 doctor parsed the URL itself and matched any workspace extension
  // of that name, wherever it was, so it passed a site whose build could not
  // find its extension.
  for (const site of sites) {
    const siteYml = loadSiteYml(site.path)
    if (!siteYml?.extensions || !Array.isArray(siteYml.extensions)) continue

    for (const entry of siteYml.extensions) {
      const url = typeof entry === 'string' ? entry : entry?.url
      // Remote URLs and catalog refs are not the site's to serve.
      const named = extensionNameOf(url)
      if (!named) continue

      const dir = findSiteExtension(named.name, site.path)
      if (!dir) {
        const message = `site.yml lists ${url}, and no workspace extension named '${named.name}' is where the site looks: ${named.name}/ or extensions/${named.name}/, in the folder the site is in or a folder above it, up to the workspace root. The build cannot copy it, and the site will 404 on it.`
        issues.push({ type: 'warn', site: site.name, message })
        warn(`[${site.name}] ${message}`)
      } else if (!existsSync(join(dir, 'dist', named.rest))) {
        const message = `Extension '${named.name}' (${relative(workspaceDir, dir)}/) referenced in site.yml is not built`
        issues.push({ type: 'warn', site: site.name, message })
        warn(`[${site.name}] ${message}`)
      }
    }
  }

  // ─── Deploy configuration ────────────────────────────────────
  // Sanity-check deploy.yml shape and surface common drift between
  // deploy.yml, site.yml, and the artifacts the CLI generates.
  // Failures here would otherwise only surface at deploy / first GHA
  // run, where the feedback loop is slower.
  log('')
  info('Checking deploy configuration...')
  const knownAdapters = new Set(listAdapters())
  for (const site of sites) {
    const sitePath = site.path
    const siteName = site.name
    const deployYmlPath = join(sitePath, 'deploy.yml')
    if (!existsSync(deployYmlPath)) continue

    let deployYml
    try {
      deployYml = await loadDeployYml(sitePath)
    } catch (err) {
      // `saveDeploys:` holding a value of the retired `autoSave:` — the key renamed by hand, its
      // value kept (measured 2026-10-26 on a copied project) — is the retired key's to repair.
      let kept = null
      try {
        const v = yaml.load(readFileSync(deployYmlPath, 'utf8'))?.saveDeploys
        kept = v === 'lastDeploy' || v === 'off' ? v : null
      } catch {
        kept = null
      }
      if (kept) {
        const id = 'deploy-yml-retired-key'
        const issue = { id, type: 'error', site: siteName, message: `deploy.yml has \`saveDeploys: ${kept}\`, a value of the retired \`autoSave:\`` }
        issues.push(issue)
        error(`[${id}] ${siteName}: deploy.yml has \`saveDeploys: ${kept}\` — a value of the retired \`autoSave:\`, where \`saveDeploys\` is true or false.`)
        log(
          `    ${colors.dim}${kept === 'off' ? '`autoSave: off` is `saveDeploys: false`.' : '`autoSave: lastDeploy` is what happens anyway — deploys are recorded — so the line goes.'}${colors.reset}`
        )
        if (shouldFix(id)) {
          try {
            const { retireDeployYmlKeys } = await import('@uniweb/build/site')
            if (await retireDeployYmlKeys(sitePath)) {
              issue.fixed = true
              fixed(`${relative(workspaceDir, deployYmlPath)}: ${kept === 'off' ? 'wrote `saveDeploys: false`' : 'removed `saveDeploys: lastDeploy`'}`)
            }
          } catch (fixErr) {
            warn(`[${id}] could not rewrite ${relative(workspaceDir, deployYmlPath)}: ${fixErr.message}`)
          }
        } else {
          log(`    ${colors.dim}Run \`uniweb doctor --fix ${id}\` to write what it meant, keeping your comments.${colors.reset}`)
        }
        continue
      }
      issues.push({
        id: 'deploy-yml-malformed',
        type: 'error',
        site: siteName,
        message: `deploy.yml is malformed: ${err.message}`
      })
      error(
        `[deploy-yml-malformed] ${relative(workspaceDir, deployYmlPath)}: ${err.message}`
      )
      continue
    }
    if (!deployYml) continue

    const targets = deployYml.targets || {}
    const targetNames = Object.keys(targets)

    // default: must reference a real target.
    if (deployYml.default && !targets[deployYml.default]) {
      issues.push({
        id: 'deploy-yml-default-unknown-target',
        type: 'error',
        site: siteName,
        message: `deploy.yml: default '${deployYml.default}' is not in targets (known: ${targetNames.join(', ') || '(none)'})`
      })
      error(
        `[deploy-yml-default-unknown-target] ${siteName}: default '${deployYml.default}' is not declared under \`targets:\`.`
      )
      log(
        `    ${colors.dim}Add it to targets: or change default: to one of: ${targetNames.join(', ') || '(none)'}.${colors.reset}`
      )
    }

    // Each target must have a host, and host should be a known adapter.
    for (const [name, cfg] of Object.entries(targets)) {
      if (!cfg || typeof cfg !== 'object') continue
      if (!cfg.host) {
        issues.push({
          id: 'deploy-yml-target-missing-host',
          type: 'error',
          site: siteName,
          message: `deploy.yml: targets.${name} is missing \`host\``
        })
        error(
          `[deploy-yml-target-missing-host] ${siteName}: targets.${name} has no \`host\` field.`
        )
        continue
      }
      // 'uniweb' is the platform default and isn't in the static-host
      // adapter registry; treat it as known.
      if (cfg.host !== 'uniweb' && !knownAdapters.has(cfg.host)) {
        issues.push({
          id: 'deploy-yml-unknown-host',
          type: 'warn',
          site: siteName,
          message: `deploy.yml: targets.${name}.host '${cfg.host}' is not a known adapter`
        })
        warn(
          `[deploy-yml-unknown-host] ${siteName}: targets.${name}.host: '${cfg.host}' is not a known built-in adapter.`
        )
        log(
          `    ${colors.dim}Known: ${[...knownAdapters].sort().join(', ')}, plus 'uniweb'.${colors.reset}`
        )
      }
    }

    // ⛔ The keys retired on 2026-09-20 read as nothing, without a word: a deploy recorded
    // under `lastDeploy:` is one `uniweb status` cannot see, and `autoSave: off` is ignored,
    // so deploys are recorded after all. A renamed key returns empty; it does not fail.
    const retired = ['lastDeploy', 'autoSave'].filter((k) => deployYml[k] !== undefined)
    if (retired.length) {
      const id = 'deploy-yml-retired-key'
      const issue = {
        id,
        type: 'warn',
        site: siteName,
        message: `deploy.yml uses ${retired.map((k) => `\`${k}:\``).join(' and ')}, which the CLI no longer reads`
      }
      issues.push(issue)
      warn(`[${id}] ${siteName}: deploy.yml uses ${retired.map((k) => `\`${k}:\``).join(' and ')}, which the CLI no longer reads.`)
      const lost = []
      if (deployYml.lastDeploy && typeof deployYml.lastDeploy === 'object') {
        const names = Object.keys(deployYml.lastDeploy).filter((n) => !deployYml.deploys?.[n])
        if (names.length) lost.push(`the last deploy of ${names.map((n) => `\`${n}\``).join(', ')} is recorded only there, where nothing sees it`)
      }
      if (String(deployYml.autoSave) === 'off') lost.push('`autoSave: off` is ignored, so deploys are recorded')
      // What each one means now — said by value, not as a rename: "`autoSave:` is `saveDeploys:`"
      // read as one, and a copy came back holding `saveDeploys: lastDeploy` (2026-10-26).
      const means = {
        lastDeploy: '`lastDeploy:` is `deploys:` now',
        autoSave: '`autoSave:` goes — `autoSave: off` is `saveDeploys: false`, and `autoSave: lastDeploy` is what happens anyway'
      }
      log(`    ${colors.dim}${retired.map((k) => means[k]).join('; ')}${lost.length ? ` — ${lost.join('; ')}` : ''}.${colors.reset}`)
      if (shouldFix(id)) {
        try {
          const { retireDeployYmlKeys } = await import('@uniweb/build/site')
          const done = await retireDeployYmlKeys(sitePath)
          if (done) {
            issue.fixed = true
            fixed(
              `${relative(workspaceDir, deployYmlPath)}: ${[
                done.moved.length && `moved ${done.moved.join(', ')} to \`deploys:\``,
                done.saveDeploys === false && 'wrote `saveDeploys: false`',
                'removed the old keys'
              ]
                .filter(Boolean)
                .join(', ')}`
            )
          }
        } catch (err) {
          warn(`[${id}] could not rewrite ${relative(workspaceDir, deployYmlPath)}: ${err.message}`)
        }
      } else {
        log(`    ${colors.dim}Run \`uniweb doctor --fix ${id}\` to move them, keeping your comments.${colors.reset}`)
      }
    }

    // github-pages-specific: if a target has `domain`, `site/public/CNAME`
    // should exist with that value. Vite copies public/ into dist/, and
    // GH Pages reads dist/CNAME on each deploy to keep the custom domain
    // configured. A drift here means a deploy will silently lose the
    // custom domain.
    const cnamePath = join(sitePath, 'public', 'CNAME')
    const ghTarget = Object.entries(targets).find(
      ([, c]) => c?.host === 'github-pages'
    )
    if (ghTarget) {
      const [ghName, ghCfg] = ghTarget
      if (ghCfg.domain) {
        const expected = String(ghCfg.domain).trim()
        let actual = null
        if (existsSync(cnamePath)) {
          try {
            actual = readFileSync(cnamePath, 'utf8').trim()
          } catch {
            actual = null
          }
        }
        if (actual !== expected) {
          const issue = {
            id: 'github-pages-cname-mismatch',
            type: 'warn',
            site: siteName,
            message:
              actual === null
                ? `deploy.yml: targets.${ghName}.domain is '${expected}' but ${relative(workspaceDir, cnamePath)} is missing`
                : `deploy.yml: targets.${ghName}.domain is '${expected}' but ${relative(workspaceDir, cnamePath)} contains '${actual}'`
          }
          issues.push(issue)
          warn(`[github-pages-cname-mismatch] ${siteName}: ${issue.message}`)
          if (shouldFix('github-pages-cname-mismatch')) {
            const dir = dirname(cnamePath)
            if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
            writeFileSync(cnamePath, expected + '\n')
            issue.fixed = true
            fixed(`wrote ${relative(workspaceDir, cnamePath)} = ${expected}`)
          } else {
            log(
              `    ${colors.dim}Re-run \`uniweb add ci --domain ${expected} --force\` (or pass --fix to write CNAME from deploy.yml).${colors.reset}`
            )
          }
        }
      } else if (existsSync(cnamePath)) {
        // CNAME exists but the github-pages target has no `domain` set —
        // either deploy.yml was edited and lost the domain, or someone
        // hand-authored CNAME without setting the target.
        let actual = ''
        try {
          actual = readFileSync(cnamePath, 'utf8').trim()
        } catch {
          // ignore
        }
        issues.push({
          id: 'github-pages-cname-orphan',
          type: 'warn',
          site: siteName,
          message: `${relative(workspaceDir, cnamePath)} exists ('${actual}') but deploy.yml's github-pages target has no \`domain\``
        })
        warn(
          `[github-pages-cname-orphan] ${siteName}: ${relative(workspaceDir, cnamePath)} exists ('${actual}') but the github-pages target has no \`domain\` set.`
        )
        log(
          `    ${colors.dim}Either add \`domain: ${actual}\` to targets.${ghName}, or delete the CNAME if you no longer want a custom domain.${colors.reset}`
        )
      }
    }

    // site.yml::base + a generated GH Pages workflow → the workflow
    // sets UNIWEB_BASE at build time, which beats site.yml::base
    // (site/config.js precedence: explicit > UNIWEB_BASE > site.yml).
    // Not an error — site.yml's value is just dormant for that target —
    // but worth flagging so the user knows the value isn't taking effect.
    const siteYml = loadSiteYml(sitePath)
    const workflowPath = join(
      workspaceDir,
      '.github/workflows/deploy-github-pages.yml'
    )
    if (siteYml?.base && existsSync(workflowPath) && ghTarget) {
      issues.push({
        id: 'site-base-overridden-by-workflow',
        type: 'warn',
        site: siteName,
        message: `site.yml::base ('${siteYml.base}') is dormant — the GH Pages workflow sets UNIWEB_BASE at build time, which takes precedence`
      })
      warn(
        `[site-base-overridden-by-workflow] ${siteName}: site.yml has \`base: ${siteYml.base}\`, but the GH Pages workflow sets UNIWEB_BASE.`
      )
      log(
        `    ${colors.dim}site.yml::base is the fallback when no UNIWEB_BASE env var is set. The workflow always sets it, so this value is ignored on GH Pages deploys.${colors.reset}`
      )
      log(
        `    ${colors.dim}If the GH Pages deploy is the only target, you can remove \`base:\` from site.yml. Otherwise leave it — it still applies to other deploy targets.${colors.reset}`
      )
    }
  }

  const cliVersion = getCliVersion()

  // Check that the @uniweb/* deps, and the tools the build runs on, are aligned with the running CLI
  log('')
  const depSurvey = await surveyWorkspaceDeps(workspaceDir)
  const behindDeps = depSurvey.rows.filter((r) => r.status === 'behind')
  if (behindDeps.length > 0) {
    const names = [...new Set(behindDeps.map((r) => r.name))].sort()
    warn(
      `${behindDeps.length} workspace dep declaration${behindDeps.length === 1 ? '' : 's'} lag the CLI (v${cliVersion}): ${names.join(', ')}`
    )
    info(`Run: uniweb update`)
    issues.push({
      id: 'deps-behind-cli',
      type: 'warn',
      message: `${behindDeps.length} dep declaration(s) behind CLI v${cliVersion}: ${names.join(', ')}`
    })
  } else if (depSurvey.anyAhead) {
    success(`@uniweb/* deps and build tools are aligned or ahead of the CLI (v${cliVersion})`)
  } else {
    success(`@uniweb/* deps and build tools are aligned with the CLI (v${cliVersion})`)
  }

  // Check AGENTS.md freshness
  log('')
  const agentsPath = join(workspaceDir, 'AGENTS.md')
  const agentsVersion = readAgentsVersion(agentsPath)

  if (!existsSync(agentsPath)) {
    warn('AGENTS.md not found')
    info(`Run: uniweb update`)
    issues.push({ id: 'agents-md-missing', type: 'warn', message: 'AGENTS.md not found' })
  } else if (!agentsVersion) {
    // No stamp — manually created or pre-stamp version
    warn('AGENTS.md has no version stamp (may be outdated)')
    info(`Run: uniweb update`)
    issues.push({ id: 'agents-md-unstamped', type: 'warn', message: 'AGENTS.md has no version stamp' })
  } else if (agentsVersion !== cliVersion) {
    warn(`AGENTS.md is outdated (v${agentsVersion} → v${cliVersion})`)
    info(`Run: uniweb update`)
    issues.push({
      id: 'agents-md-outdated',
      type: 'warn',
      message: `AGENTS.md outdated (v${agentsVersion} → v${cliVersion})`
    })
  } else {
    success(`AGENTS.md is up to date (v${cliVersion})`)
  }

  // Summary
  log('')
  log('─'.repeat(50))

  // Fixed issues no longer count toward errors/warnings — they're
  // resolved during this run. Exit code is based on what remains.
  const errors = issues.filter((i) => i.type === 'error' && !i.fixed)
  const warnings = issues.filter((i) => i.type === 'warn' && !i.fixed)
  const fixedCount = issues.filter((i) => i.fixed).length
  // Recommendations (→) fail nothing, but the summary should not read as though there were none.
  const recommendations = issues.filter((i) => i.type === 'info' && !i.fixed).length
  const recommended = recommendations
    ? `${colors.dim}${recommendations} recommendation${recommendations === 1 ? '' : 's'} above (→)${colors.reset}`
    : null

  if (errors.length === 0 && warnings.length === 0 && fixedCount === 0) {
    log('')
    log(`${colors.green}${colors.bright}All checks passed!${colors.reset}`)
    if (recommended) log(recommended)
    log('')
  } else {
    log('')
    if (fixedCount > 0) {
      log(`${colors.green}${fixedCount} issue(s) fixed${colors.reset}`)
    }
    if (errors.length > 0) {
      log(`${colors.red}${errors.length} error(s) remaining${colors.reset}`)
    }
    if (warnings.length > 0) {
      log(
        `${colors.yellow}${warnings.length} warning(s) remaining${colors.reset}`
      )
    }
    if (fixFlag && (errors.length > 0 || warnings.length > 0)) {
      log(
        `${colors.dim}Some issues were not auto-fixable. See the diagnostics above.${colors.reset}`
      )
    }
    if (recommended) log(recommended)
    log('')
  }

  return {
    issues,
    errors: errors.length,
    warnings: warnings.length,
    fixed: fixedCount
  }
}

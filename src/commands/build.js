/**
 * Build Command
 *
 * Builds foundations with schema generation, or sites.
 *
 * Two site build pipelines are available, but they're INTERNAL vocabulary
 * after Phase 2 of the CLI ergonomics overhaul. Users see `uniweb publish`
 * (Uniweb hosting — runtime-linked), `uniweb deploy --host` (third-party host)
 * and `uniweb export` (self-contained bundle); the build command itself just
 * dispatches to whichever pipeline the caller requested.
 *
 *   --bundle (internal; called by `uniweb deploy --host` / `uniweb export`)
 *     Full vite + post-vite pipeline. Produces a static-host JS bundle
 *     (`dist/index.html`, the JS and CSS in `dist/assets/`, `_importmap/*` when
 *     a foundation or an extension loads by URL, `_pages/*` for split mode,
 *     sitemap/robots, each language's search index, llms.txt and page
 *     markdown, prerendered HTML when configured). The foundation is
 *     statically inlined when site.yml names a
 *     workspace-local one (the self-contained case), and loaded by URL when
 *     it names a URL, or under VITE_FOUNDATION_MODE=runtime. A catalog ref
 *     (`@org/name@version`) is refused (`detectFoundationType`).
 *
 *   --link (internal; called by `uniweb publish`)
 *     Data-only pipeline. No vite, no media processing, no compiled query
 *     files. Emits `dist/site-content.json` (with full sections) and
 *     `dist/<lang>/site-content.json` per non-default locale. `publish` reads
 *     one thing back, the languages to make live: it sends the content and the
 *     records over the sync wire, from source, and uploads media from the
 *     site's own files. What it sends carries no JS, so a bundle would be dead
 *     weight.
 *
 *     ⛔ *Until 2026-10-19 this said a registry ref was loaded by URL, that
 *     --link emitted "ONLY what Uniweb hosting needs", and that "the backend
 *     stitches runtime + foundation per request".*
 *
 * Bare `uniweb build` for a site defaults to --bundle (the historical
 * behavior). This is mostly useful for inspecting the build output during
 * development; for shipping, use `uniweb publish` (Uniweb hosting) or
 * `uniweb deploy --host` / `uniweb export` (third-party / self-contained).
 *
 * Usage:
 *   uniweb build                    # Build current directory (sites default to --bundle)
 *   uniweb build --target foundation # Explicitly build as foundation; at a workspace's root, its foundations alone
 *   uniweb build --target site       # Explicitly build as site; at a workspace's root, its sites alone
 *   uniweb build --prerender         # Force pre-rendering
 *   uniweb build --no-prerender      # Skip pre-rendering
 *   uniweb build --host <name>       # Pick the host adapter for this build's
 *                                      postBuild step (e.g. cloudflare-pages,
 *                                      s3-cloudfront, github-pages,
 *                                      generic-static). Default: cloudflare-pages.
 *
 * Internal flags:
 *   --link              # Data-only pipeline (Uniweb hosting; called by `uniweb publish`)
 *   --bundle            # Full vite pipeline (third-party / self-contained; deploy --host / export)
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve, join, dirname, basename, relative } from 'node:path'
import { runRelayed } from '../utils/closed-reader.js'
import { writeFile, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'

// Import build utilities from @uniweb/build
import {
  generateEntryPoint,
  discoverComponents,
  resolveFoundationSrcPath,
  classifyPackage,
  isExtensionPackage,
  detectFoundationType
} from '@uniweb/build'
import { readSiteConfig } from '@uniweb/build/site'
import { isWorkspaceRoot, workspacePackages } from '../utils/workspace-packages.js'
import { newerInput } from '../utils/foundation-freshness.js'
import { oneBuildAtATime } from '../utils/one-build-at-a-time.js'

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

function log(message) {
  console.log(message)
}

function success(message) {
  console.log(`${colors.green}✓${colors.reset} ${message}`)
}

function error(message) {
  console.error(`${colors.red}✗${colors.reset} ${message}`)
}

function info(message) {
  console.log(`${colors.cyan}→${colors.reset} ${message}`)
}

function warn(message) {
  console.log(`${colors.yellow}⚠${colors.reset} ${message}`)
}

/**
 * Detect project type based on directory contents: a list of workspace packages
 * (pnpm-workspace.yaml or package.json) makes a workspace; else `classifyPackage`,
 * in `@uniweb/build`, says whether it is a foundation or a site.
 */
function detectProjectType(projectDir) {
  // Workspace check FIRST. A workspace root often co-exists with leaf-
  // package signals (the `src/` foundation lives inside it), so asking
  // the leaf classifier about a workspace root could yield 'foundation'
  // by coincidence. A list of workspace packages is unambiguous.
  if (isWorkspaceRoot(projectDir)) return 'workspace'

  // Foundation vs site: delegate to the canonical classifier in @uniweb/build.
  const kind = classifyPackage(projectDir)
  if (kind) return kind

  return null
}

/**
 * Run a command, and throw if it fails
 */
async function runCommand(command, args, cwd) {
  // No shell: the command is node and a script path, which needs none — and a shell
  // splits a path with a space in it. (Node warns DEP0190 on args passed with one.)
  const code = await runRelayed(command, args, { cwd })
  if (code !== 0) throw new Error(`Command failed with exit code ${code}`)
}

/**
 * Resolve the project's local Vite binary.
 *
 * We intentionally do NOT fall back to `npx vite`: npx resolves through npm's
 * global cache, which may hold a stale Vite version (e.g. Vite 5 ignores
 * lib.fileName for CSS and always emits style.css). Using the project's local
 * Vite guarantees the version declared in package.json is the one that runs.
 *
 * @param {string} projectDir
 * @returns {string} Absolute path to the vite CLI entry
 */
function resolveLocalVite(projectDir) {
  const require = createRequire(join(projectDir, 'package.json'))
  let pkgJsonPath
  try {
    pkgJsonPath = require.resolve('vite/package.json')
  } catch {
    throw new Error(
      `Vite is not installed in ${projectDir}.\n` +
        `Run \`pnpm install\` (or npm/yarn install) in the project before building.`
    )
  }
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.vite
  if (!binRel) {
    throw new Error(`Could not find vite bin entry in ${pkgJsonPath}`)
  }
  return join(dirname(pkgJsonPath), binRel)
}

/**
 * Run the project's local Vite with the given args.
 * @param {string} projectDir
 * @param {string[]} args - e.g. ['build']
 */
async function runLocalVite(projectDir, args) {
  const viteBin = resolveLocalVite(projectDir)
  await runCommand(process.execPath, [viteBin, ...args], projectDir)
}

/** Say whose build this one waits for, as `oneBuildAtATime` does when there is one. */
function waitingFor(projectDir) {
  return ({ pid }) =>
    info(`${basename(projectDir)} is being built${pid ? ` by process ${pid}` : ''} — waiting for that to end`)
}

/**
 * Build a foundation, in its turn
 */
function buildFoundation(projectDir) {
  return oneBuildAtATime(projectDir, () => runFoundationBuild(projectDir), { onWait: waitingFor(projectDir) })
}

async function runFoundationBuild(projectDir) {
  const srcDir = resolveFoundationSrcPath(projectDir)

  info('Building foundation...')

  // 1. Discover section types
  log('')
  info('Discovering section types...')
  const components = await discoverComponents(srcDir)
  const componentNames = Object.keys(components)

  // ⭐ A foundation with no section types yet builds — the state
  // `create --template none` makes on purpose, and one `uniweb dev` and
  // @uniweb/build's entry generation already accept. ⛔ Until 2026-10-08 this
  // stopped the build, saying section types belonged in `components/[Name]/`
  // with a meta.js — where they lived in January — so a fresh `none` project
  // failed its first build, pointed at the wrong folder.
  if (componentNames.length === 0) {
    const sectionsDir = relative(process.cwd(), join(srcDir, 'sections')) || 'sections'
    warn(`No section types yet: ${sectionsDir}/ is empty.`)
    log(
      `  ${colors.dim}Add one: ${colors.reset}uniweb add section Hero${colors.dim} — a PascalCase file or folder there is one.${colors.reset}`
    )
  } else {
    const n = componentNames.length
    success(`Found ${n} section type${n === 1 ? '' : 's'}: ${componentNames.join(', ')}`)
  }

  // 2. Generate entry point
  log('')
  info('Generating entry point...')
  const entryPath = join(srcDir, '_entry.generated.js')
  await generateEntryPoint(srcDir, entryPath)
  success('Generated _entry.generated.js')

  // 3. Build with Vite
  log('')
  info('Running Vite build...')

  // Check if vite.config.js uses the generated entry
  // For now, just run the standard vite build
  await runLocalVite(projectDir, ['build'])

  // Vite's foundation plugin generates dist/meta/schema.json
  // and processes preview images during the build.

  success('Vite build complete')

  // Summary
  log('')
  log(`${colors.green}${colors.bright}Build complete!${colors.reset}`)

  // The next step is for someone who ran `uniweb build` — not for a push or publish
  // that builds the foundation as one of its own steps (UNIWEB_BUILD_STEP).
  if (process.env.UNIWEB_BUILD_STEP) return
  log('')
  log(`${colors.bright}Share with clients:${colors.reset}`)
  log(
    `  ${colors.bright}uniweb register${colors.reset}             Release your foundation to the catalog (alias: uniweb release)`
  )
}

/**
 * Ensure a local foundation's `dist/entry.js` is current.
 *
 * Bundle mode reads a local foundation from disk (vite imports it, prerender
 * loads dist/entry.js for SSG), so the foundation must be built and current.
 * Otherwise the verb fails with "Foundation not found at .../dist/entry.js" or
 * silently ships stale artifacts. (Link mode does NOT read the built foundation
 * — it forwards only the `foundation:` ref to the backend and ships no
 * foundation code — so buildSiteLink does not call this.)
 *
 * `buildWorkspace()` already cascades when invoked from a workspace root,
 * but verbs invoked from a site directory (`uniweb build` in `sites/x/`,
 * `uniweb deploy`, `uniweb export`) used to skip the cascade and rely on
 * the user having pre-built the foundation. That broke fresh checkouts
 * where the foundation has never been built locally.
 *
 * This helper is idempotent: when the workspace-root cascade has already
 * run, the freshness check sees a current `dist/entry.js` and returns
 * without rebuilding. So calling it inside `buildSite()` does not
 * double-build under `buildWorkspace()`.
 *
 * Freshness: a built artifact (`dist/entry.js` or the legacy `dist/foundation.js`)
 * exists, and nothing its build reads has changed since: the foundation's sources,
 * those of every library it bundles, and the packages installed for it (`newerInput`,
 * `utils/foundation-freshness.js`, the rule `register` follows too). It is judged in the foundation's turn
 * (`oneBuildAtATime`): while someone else is building it, `dist/` is half
 * written, and once they are done there is nothing left to build.
 *
 * Both artifact names are accepted because the foundation build emitter
 * was renamed `dist/foundation.js → dist/entry.js` in `@uniweb/build`
 * v0.14.3. A foundation built with an older @uniweb/build still produces
 * the legacy name; we don't want the cascade to keep rebuilding such a
 * foundation forever just because the new name is missing.
 */
export function ensureFoundationFresh(foundationDir, label = 'foundation') {
  return oneBuildAtATime(foundationDir, () => bringUpToDate(foundationDir, label), {
    onWait: waitingFor(foundationDir)
  })
}

async function bringUpToDate(foundationDir, label) {
  const distArtifact = findFoundationDistArtifact(foundationDir)

  if (!distArtifact) {
    info(
      `Local ${label} not built yet — building ${basename(foundationDir)} first`
    )
    log('')
    await runFoundationBuild(foundationDir)
    log('')
    return { built: true, reason: 'missing' }
  }

  const newer = newerInput(foundationDir, statSync(distArtifact).mtimeMs)

  if (newer) {
    info(
      newer.installed
        ? `The installed packages changed — rebuilding ${basename(foundationDir)}`
        : newer.library
          ? `${newer.library}, a library it bundles, changed — rebuilding ${basename(foundationDir)}`
          : `Local ${label} sources changed — rebuilding ${basename(foundationDir)}`
    )
    log('')
    await runFoundationBuild(foundationDir)
    log('')
    return { built: true, reason: 'stale' }
  }

  return { built: false, reason: 'fresh' }
}

/**
 * Locate the foundation's built entry artifact. Returns the path of the
 * first match, or null when neither file exists. Prefers the current
 * name (`dist/entry.js`) over the legacy one (`dist/foundation.js`).
 */
function findFoundationDistArtifact(foundationDir) {
  for (const name of ['entry.js', 'foundation.js']) {
    const p = join(foundationDir, 'dist', name)
    if (existsSync(p)) return p
  }
  return null
}

/**
 * Load site i18n configuration
 *
 * Resolves locales from config:
 * - undefined → all available locales (from locales/*.json)
 * - '*' → explicitly all available locales
 * - ['es', 'fr'] → only those specific locales
 */
async function loadI18nConfig(projectDir, siteConfig = null) {
  const config = siteConfig || readSiteConfig(projectDir)

  const localesDir = config.i18n?.localesDir || 'locales'
  const localesPath = join(projectDir, localesDir)

  // The site's locales (undefined/'*' → all available, array → specific), with
  // two filters, by the rule the bundle uses to decide whose files to process
  // (`localesToBuild`):
  // - Publish: build outputs are visitor artifacts. With an explicit
  //   `publishLanguages:`, only listed locales get dist/{locale}/ content,
  //   per-locale HTML, hreflang, and translated collections. Draft locales
  //   stay previewable in dev, which doesn't run this path. Intersecting the
  //   DISK-resolved list also covers wildcard (`languages: '*'`) sites.
  // - ⛔ The default locale is the root tree, not `dist/<default>/`. An explicit
  //   `languages: [en, fr]` resolves verbatim — default included — so the DECLARED
  //   form (the one the contract tells authors to use) minted a duplicate copy of
  //   every page, while the wildcard form did not. Dropping it keeps content,
  //   per-locale HTML and translated records agreeing on one set.
  const { localesToBuild } = await import('@uniweb/build/i18n')
  const { locales, skipped, defaultLocale } = localesToBuild(config, localesPath)
  if (skipped.length > 0) {
    info(`Skipping non-publishable locale(s): ${skipped.join(', ')} (not in publishLanguages)`)
  }

  if (locales.length === 0) return null

  return {
    defaultLocale,
    locales,
    localesDir
  }
}

/**
 * Build every configured language but the default: its records, its content, and — on the bundle
 * lane — its search index, llms.txt and page markdown, in that order (`buildLocalizedSite`). The link
 * lane builds its content alone (`records: false`).
 *
 * ⛔ Until 2026-10-25 each lane ran content, then records, here in two copies, and a language's
 * search index was written in the content step, before its records were translated.
 */
async function buildLocalizedSite(projectDir, i18nConfig, { projections = false, records = true } = {}) {
  const { buildLocalizedSite } = await import('@uniweb/build/i18n')
  return buildLocalizedSite(projectDir, {
    locales: i18nConfig.locales,
    localesDir: i18nConfig.localesDir,
    outputDir: join(projectDir, 'dist'),
    projections,
    records
  })
}

/** What `buildLocalizedSite` wrote, per language. */
function reportLocalizedSite(built) {
  const locales = Object.keys(built.content)
  success(`Generated ${locales.length} locale(s)`)
  for (const locale of locales) {
    log(`  ${colors.dim}dist/${locale}/site-content.json${colors.reset}`)
    const files = built.projections[locale] || []
    for (const file of files) {
      if (file.kind === 'search') log(`  ${colors.dim}dist/${file.fileName} (${file.count} entries)${colors.reset}`)
      if (file.kind === 'index') log(`  ${colors.dim}dist/${file.fileName}${colors.reset}`)
    }
    const markdown = files.filter((file) => file.kind === 'markdown').length
    if (markdown) log(`  ${colors.dim}dist/${locale}/ — ${markdown} page markdown projections${colors.reset}`)
  }
  const translated = Object.values(built.records).filter((outputs) => Object.keys(outputs).length > 0).length
  if (translated > 0) success(`Translated records for ${translated} locale(s)`)
}

/**
 * Generate index.html for each locale with hreflang tags
 *
 * ⭐ A LANGUAGE'S SHELL CARRIES ITS CONTENT AS THE DEFAULT ONE'S DOES: written by the one rule every
 * shell's data is (`@uniweb/core/data-script`), every `<` escaped. The prerender then replaces it
 * with each page's own, up to its closing tag. ⛔ Until 2026-11-11 this pasted the language's whole
 * `site-content.json` in, pretty-printed and unescaped, so a `</script>` in any page's text (a
 * code block showing an analytics tag) closed it early: the prerender's swap stopped there, and every
 * page of that language kept the rest of the site as text, after a script that threw.
 *
 * Exported for its test (`test/localized-shell.test.js`).
 */
export async function generateLocalizedHtml(projectDir, i18nConfig) {
  const { readFile, writeFile, mkdir } = await import('node:fs/promises')
  const { jsonForScript } = await import('@uniweb/core/data-script')
  const distDir = join(projectDir, 'dist')
  const baseHtmlPath = join(distDir, 'index.html')

  if (!existsSync(baseHtmlPath)) {
    return
  }

  let baseHtml = await readFile(baseHtmlPath, 'utf-8')

  // Build hreflang tags
  const hreflangTags = i18nConfig.locales
    .map(
      (locale) =>
        `<link rel="alternate" hreflang="${locale}" href="/${locale}/" />`
    )
    .join('\n    ')

  const defaultHreflang = `<link rel="alternate" hreflang="x-default" href="/" />`
  const allHreflangTags = `${hreflangTags}\n    ${defaultHreflang}`

  // Add hreflang to base HTML (for default locale)
  if (!baseHtml.includes('hreflang')) {
    baseHtml = baseHtml.replace('</head>', () => `    ${allHreflangTags}\n  </head>`)
    await writeFile(baseHtmlPath, baseHtml)
  }

  // Generate index.html for each locale
  for (const locale of i18nConfig.locales) {
    const localeDir = join(distDir, locale)
    await mkdir(localeDir, { recursive: true })

    // Read locale-specific site-content.json
    const localeContentPath = join(localeDir, 'site-content.json')
    let localeHtml = baseHtml

    // The language this page is in, as `<html lang>`: only its value changes, so the shell's other
    // attributes (its scheme class, a developer's own) stay. ⛔ Until 2026-11-11 every attribute
    // written before `lang` went with it, so a language's shell could lose the class that sets its
    // site's dark look.
    localeHtml = localeHtml.replace(/(<html\b[^>]*?\slang=")[^"]*"/, (_, start) => `${start}${locale}"`)
    if (!localeHtml.includes('lang=')) {
      localeHtml = localeHtml.replace('<html', `<html lang="${locale}"`)
    }

    // The language's content in place of the default one's, if the shell carries content. A
    // replacer function, since `$$` or `$&` in the content is text, not a pattern.
    if (existsSync(localeContentPath)) {
      const localeContent = JSON.parse(await readFile(localeContentPath, 'utf-8'))
      localeHtml = localeHtml.replace(
        /<script[^>]*id="__SITE_CONTENT__"[^>]*>[\s\S]*?<\/script>/,
        () => `<script type="application/json" id="__SITE_CONTENT__">${jsonForScript(localeContent)}</script>`
      )
    }

    await writeFile(join(localeDir, 'index.html'), localeHtml)
  }
}

/**
 * The site's local foundation folder — what `site.yml::foundation` names, found by
 * the build's one resolver (`detectFoundationType`, `@uniweb/build`) — or null
 * when the foundation is a URL or a catalog ref, or does not resolve.
 *
 * Best-effort on purpose: the site's own build resolves the same declaration
 * through the same function and raises the canonical error, so null here only
 * skips what needs a local foundation — the freshness cascade, prerender's
 * import, link mode's theme defaults.
 *
 * ⛔ Until 2026-10-13 this file held two copies of that resolver, weaker in
 * different ways: one checked a same-named folder beside the site before the
 * site's `file:` dep and took any folder, so a site named like its foundation
 * resolved to itself; the other looked in `foundations/<name>` only when the
 * site sat in a folder called `sites`, then fell back to `../foundation`
 * whatever the site declared.
 *
 * @param {string} projectDir - the site's folder
 * @param {object|null} [siteConfig] - its `site.yml`, when already read
 * @returns {string|null}
 */
function resolveFoundationDir(projectDir, siteConfig) {
  const cfg = siteConfig || readSiteConfig(projectDir)
  try {
    const info = detectFoundationType(cfg?.foundation, projectDir)
    return info.type === 'local' ? info.path : null
  } catch {
    return null
  }
}

/**
 * Build a site in link mode — data only, no vite. `uniweb publish` runs it.
 *
 * Emits:
 *   dist/site-content.json (full sections inlined)
 *   dist/<lang>/site-content.json per non-default locale
 *
 * `publish` reads one thing back: the languages to make live. The content and
 * the records go over the sync wire, read from source, and the site's media is
 * uploaded from the site's own files.
 *
 * Does NOT emit HTML, JS, CSS, source maps, _importmap chunks, processed media
 * (dist/assets/), or static-host extras (sitemap, robots, search-index,
 * llms.txt, page markdown, _pages/*), in any language — `publish` reads none
 * of them. ⛔ *It processed media into dist/assets/ — WebP copies, video
 * posters, PDF thumbnails — until 2026-10-19, and until 2026-10-25 wrote the
 * default language's llms.txt and page markdown, and each other language's
 * search index.*
 *
 * The `buildLocalizedSite` step is the call bundle mode makes post-vite,
 * without the projections and the records, so multi-locale sites get identical
 * per-locale content in either mode (dist/<lang>/site-content.json). A push
 * sends each record in every language; a host's records service answers its
 * queries, so this mode compiles no query files (dist/<lang>/data/).
 *
 * History: when `deploy` uploaded `dist/site-content.json` to a backend, it
 * read the bundle pipeline's copy, which prerender rewrites into a lightweight
 * manifest (sections stripped) when split-content is active — and the host
 * that received it mis-detected split and served blank pages. Routing deploy
 * through this path, which skips prerender and keeps full sections, fixed it.
 *
 * ⛔ *Until 2026-10-19 this said it emitted "exactly what `uniweb publish`
 * ships to Uniweb hosting", and described what the worker does with it.*
 */
async function buildSiteLink(projectDir, options = {}) {
  const { siteConfig = null } = options

  info('Building site (link mode)...')

  const { buildSiteData } = await import('@uniweb/build/site')
  const distDir = join(projectDir, 'dist')

  // Resolve the local foundation path so collectSiteContent can pick up the
  // defaults of the theme variables it declares (its `main.js` `vars`). When
  // the foundation is purely a registry ref (no local sibling), this stays
  // null and theme defaults come from theme.yml only.
  const foundationDir = resolveFoundationDir(projectDir, siteConfig)

  // Link mode does NOT (re)build the foundation. It reads only the
  // foundation's SOURCE declarations (passed as foundationPath below) for
  // theme defaults, and ships NO foundation code — the site names its
  // foundation by registered version. (Bundle mode is the one that needs a
  // current dist/entry.js — see buildSite — so the ensureFoundationFresh
  // cascade lives there, not here.)

  await buildSiteData({
    siteRoot: projectDir,
    distDir,
    foundationPath: foundationDir
  })
  success(`Wrote ${join('dist', 'site-content.json')}`)

  // Per-locale variants — the call bundle mode makes post-vite, without the
  // projections: a host derives its own. Both modes produce identical
  // `dist/<lang>/site-content.json` outputs, and `publish` reads which
  // languages were built from them.
  const i18nConfig = await loadI18nConfig(projectDir, siteConfig)
  if (i18nConfig && i18nConfig.locales.length > 0) {
    log('')
    info(`Building localized content for: ${i18nConfig.locales.join(', ')}`)
    try {
      reportLocalizedSite(await buildLocalizedSite(projectDir, i18nConfig, { records: false }))
    } catch (err) {
      error(`i18n build failed: ${err.message}`)
      if (process.env.UNIWEB_DEBUG) console.error(err.stack)
      log(`${colors.yellow}Continuing without localized content${colors.reset}`)
    }
  }

  log('')
  log(
    `${colors.green}${colors.bright}Build complete (link mode)${colors.reset}`
  )
}

/**
 * Whether a site's build writes each page's HTML: it does, unless the site says `build: prerender: false`.
 * `--prerender` and `--no-prerender` decide over the site.
 *
 * ⛔ Until uniweb 1.44.20 only a site that wrote `prerender: true` had its pages, where the docs called it
 * the default: without that line a static site was one HTML file, and nothing said so.
 */
export function prerenders(siteConfig, { prerenderFlag = false, noPrerenderFlag = false } = {}) {
  if (noPrerenderFlag) return false
  return prerenderFlag || siteConfig?.build?.prerender !== false
}

/**
 * Build a site, in its turn: from its foundation to its last page, since each step
 * after Vite's writes into the same `dist/`.
 */
function buildSite(projectDir, options = {}) {
  return oneBuildAtATime(projectDir, () => runSiteBuild(projectDir, options), { onWait: waitingFor(projectDir) })
}

async function runSiteBuild(projectDir, options) {
  const {
    prerender = false,
    foundationDir,
    siteConfig = null,
    host = null
  } = options

  info('Building site...')

  // Cascade: bundle mode imports the foundation through vite, and (when
  // prerender is on) loads dist/entry.js for SSG. A local foundation must
  // therefore be current. Idempotent under buildWorkspace() — when the
  // workspace cascade has already built it, the freshness check no-ops.
  if (foundationDir) await ensureFoundationFresh(foundationDir)

  // Run vite build for sites
  await runLocalVite(projectDir, ['build'])

  success('Site build complete')

  // Check for i18n configuration
  const i18nConfig = await loadI18nConfig(projectDir, siteConfig)

  if (i18nConfig && i18nConfig.locales.length > 0) {
    log('')
    info(`Building localized content for: ${i18nConfig.locales.join(', ')}`)

    try {
      // Each language's records, then its content, then its search index, llms.txt and page
      // markdown, made from both.
      const built = await buildLocalizedSite(projectDir, i18nConfig, { projections: true })

      // Generate locale-specific index.html files
      await generateLocalizedHtml(projectDir, i18nConfig)

      reportLocalizedSite(built)
    } catch (err) {
      // ⛔ Until 2026-11-02 this said "Continuing without localized content" and the build ended
      // complete and exit 0, with every page of every other language missing.
      error(`Couldn't build the site's other languages: ${err.message}`)
      if (process.env.UNIWEB_DEBUG) {
        console.error(err.stack)
      }
      process.exit(1)
    }
  }

  // Pre-render if requested
  if (prerender) {
    log('')
    info('Pre-rendering pages to static HTML (SSG)...')

    try {
      const { prerenderSite } = await import('@uniweb/build/prerender')

      const result = await prerenderSite(projectDir, {
        // `undefined`, not null, when there is none: prerenderSite skips a URL or
        // catalog foundation before it reads this, and defaults it otherwise.
        foundationDir:
          foundationDir || resolveFoundationDir(projectDir, siteConfig) || undefined,
        host,
        onProgress: (msg) => log(`  ${colors.dim}${msg}${colors.reset}`)
      })

      success(
        `Pre-rendered ${result.pages} page${result.pages !== 1 ? 's' : ''} to static HTML`
      )
      if (result.skipped?.length > 0) {
        log(
          `${colors.yellow}${result.skipped.length} page${result.skipped.length !== 1 ? 's' : ''} left to render in the browser: ${result.skipped.join(', ')}${colors.reset}`
        )
      }

      // Summary
      log('')
      log(`${colors.green}${colors.bright}SSG Build complete!${colors.reset}`)
      log('')
      log(`Output:`)
      for (const file of result.files) {
        const relativePath = file.replace(projectDir + '/', '')
        log(`  ${colors.dim}${relativePath}${colors.reset}`)
      }
    } catch (err) {
      error(`Pre-rendering failed: ${err.message}`)

      // Provide helpful guidance for common errors
      if (err.message.includes('Foundation not found')) {
        log('')
        log(`${colors.yellow}This usually means:${colors.reset}`)
        log(
          `  1. The foundation hasn't been built yet (run foundation build first)`
        )
        log(`  2. The foundation name in site.yml doesn't match your setup`)
        log('')
        log(`${colors.dim}Check that:${colors.reset}`)
        log(
          `  • site.yml 'foundation:' matches the package name in your foundation's package.json`
        )
        log(
          `  • site's package.json has a dependency pointing to the correct foundation path`
        )
        log(
          `  • The foundation's dist/entry.js exists (build the foundation first)`
        )
      }

      if (process.env.UNIWEB_DEBUG) {
        console.error(err.stack)
      }
      process.exit(1)
    }
  }

  showNextSteps(false, true)
}

/**
 * Check if a directory is a foundation
 */
function isFoundation(dir) {
  return classifyPackage(dir) === 'foundation'
}

/**
 * Check if a foundation directory declares extension: true in its
 * authored declarations file (main.js or legacy foundation.js).
 */
function isExtensionDir(dir) {
  return isExtensionPackage(dir)
}

/**
 * Check if a directory is a site
 */
function isSite(dir) {
  return classifyPackage(dir) === 'site'
}

/**
 * Discover workspace packages based on workspace config (pnpm-workspace.yaml globs)
 */
async function discoverWorkspacePackages(workspaceDir) {
  const foundations = []
  const extensions = []
  const sites = []

  // The workspace's packages as pnpm reads its patterns — each folder once. Named
  // by their path: in a workspace of projects every foundation's folder is `src`.
  for (const dir of workspacePackages(workspaceDir)) {
    const fullPath = join(workspaceDir, dir)
    const name = dir

    if (isFoundation(fullPath)) {
      if (isExtensionDir(fullPath)) {
        extensions.push({ name, path: fullPath })
      } else {
        foundations.push({ name, path: fullPath })
      }
    } else if (isSite(fullPath)) {
      sites.push({ name, path: fullPath })
    }
  }

  return { foundations, extensions, sites }
}

/**
 * Build all packages in a workspace
 */
async function buildWorkspace(workspaceDir, options = {}) {
  const { prerenderFlag, noPrerenderFlag, host = null, only = null } = options

  log(`${colors.cyan}${colors.bright}Building workspace...${colors.reset}`)
  log('')

  const { foundations, extensions, sites } =
    await discoverWorkspacePackages(workspaceDir)

  if (
    foundations.length === 0 &&
    extensions.length === 0 &&
    sites.length === 0
  ) {
    error('No foundations, extensions, or sites found in workspace')
    log('')
    log('Packages are the folders pnpm-workspace.yaml lists. Add one with:')
    log('  uniweb add foundation [folder]    (src/ when none is named)')
    log('  uniweb add site [folder]          (site/ when none is named)')
    log('  uniweb add extension <folder>')
    process.exit(1)
  }

  // `--target foundation` or `--target site` at the root: those packages alone. An extension is a foundation.
  if (only === 'site') foundations.length = extensions.length = 0
  if (only === 'foundation') sites.length = 0
  if (only && foundations.length + extensions.length + sites.length === 0) {
    error(`No ${only} in this workspace`)
    log(`Add one with: uniweb add ${only}`)
    process.exit(1)
  }

  // Each package's build is a step of this one, which says what next once, at its end.
  const step = process.env.UNIWEB_BUILD_STEP
  process.env.UNIWEB_BUILD_STEP = 'workspace'
  try {
    // Build foundations first (sites depend on them)
    for (const foundation of foundations) {
      log(`${colors.bright}[${foundation.name}]${colors.reset}`)
      await buildFoundation(foundation.path)
      log('')
    }

    // Build extensions (they are foundations, but logged distinctly)
    for (const extension of extensions) {
      const label = isExtensionDir(extension.path) ? 'extension' : 'foundation'
      log(
        `${colors.bright}[${extension.name}]${colors.reset} ${colors.dim}(${label})${colors.reset}`
      )
      await buildFoundation(extension.path)
      log('')
    }

    // Build sites
    for (const site of sites) {
      log(`${colors.bright}[${site.name}]${colors.reset}`)

      const siteConfig = readSiteConfig(site.path)
      const prerender = prerenders(siteConfig, { prerenderFlag, noPrerenderFlag })

      // Resolve foundation directory for this site
      const foundationDir = resolveFoundationDir(site.path, siteConfig)

      await buildSite(site.path, { prerender, foundationDir, siteConfig, host })
      log('')
    }
  } finally {
    if (step === undefined) delete process.env.UNIWEB_BUILD_STEP
    else process.env.UNIWEB_BUILD_STEP = step
  }

  // Summary
  const totalBuilt = foundations.length + extensions.length + sites.length
  const parts = []
  if (foundations.length > 0) parts.push(`${foundations.length} foundation(s)`)
  if (extensions.length > 0) parts.push(`${extensions.length} extension(s)`)
  if (sites.length > 0) parts.push(`${sites.length} site(s)`)

  log(`${colors.green}${colors.bright}Workspace build complete!${colors.reset}`)
  log('')
  log(`Built ${parts.join(', ')}`)

  showNextSteps(foundations.length > 0, sites.length > 0)
}

/**
 * What next, for someone who ran `uniweb build`: not when the build is a step of something else
 * (UNIWEB_BUILD_STEP), which says what comes next itself.
 */
function showNextSteps(hasFoundations, hasSites) {
  if (process.env.UNIWEB_BUILD_STEP) return
  if (hasFoundations) {
    log('')
    log(`${colors.bright}Share with clients:${colors.reset}`)
    log(
      `  ${colors.bright}uniweb register${colors.reset}             Release your foundation to the catalog (alias: uniweb release)`
    )
  }
  if (hasSites) {
    log('')
    log(`${colors.bright}Ship a site:${colors.reset}`)
    log(
      `  ${colors.bright}uniweb publish${colors.reset}            Uniweb Cloud, recommended: live data, visual editing (paid)`
    )
    log(
      `  ${colors.bright}uniweb deploy${colors.reset}             A static host such as Cloudflare Pages (asks where, then remembers)`
    )
    log(
      `  ${colors.bright}uniweb add ci --host${colors.reset}=…    Deploy to a static host on every push (adds PR previews)`
    )
    log(
      `  Or upload ${colors.cyan}dist/${colors.reset} (\`uniweb export\`) to any other host`
    )
  }
}

/**
 * Main build command handler
 */
export async function build(args = []) {
  const projectDir = process.cwd()

  // Parse arguments
  let targetType = null
  const targetIndex = args.indexOf('--target')
  if (targetIndex !== -1 && args[targetIndex + 1]) {
    targetType = args[targetIndex + 1]
    if (!['foundation', 'site'].includes(targetType)) {
      error(`Invalid target: ${targetType}`)
      log('Valid targets: foundation, site')
      process.exit(1)
    }
  }

  // Check for --prerender / --no-prerender flags
  const prerenderFlag = args.includes('--prerender')
  const noPrerenderFlag = args.includes('--no-prerender')

  // Internal flags — called by `uniweb publish` (always --link) and
  // `uniweb deploy --host` / `uniweb export` (always --bundle). After Phase 2
  // of the CLI ergonomics overhaul, users don't see these flags directly; they
  // pick the verb (publish vs deploy vs export) and the corresponding
  // pipeline runs. Bare `uniweb build` for a site defaults to --bundle
  // (mostly used during development to inspect the vite output).
  const linkFlag = args.includes('--link')
  const bundleFlag = args.includes('--bundle')
  if (linkFlag && bundleFlag) {
    error(
      'Cannot pass both --link and --bundle (they select different build pipelines)'
    )
    process.exit(1)
  }

  // ⛔ Until 2026-12-20 the help and the docs offered `--platform <name>`, which nothing read: a
  // build asked for one host was made for the default one, and said nothing.
  if (args.some((arg) => arg === '--platform' || arg.startsWith('--platform='))) {
    error('`uniweb build` has no `--platform`: name the host with `--host <name>`, such as `--host vercel`.')
    process.exit(1)
  }

  // Check for --foundation-dir flag (for prerendering)
  let foundationDir = null
  const foundationDirIndex = args.indexOf('--foundation-dir')
  if (foundationDirIndex !== -1 && args[foundationDirIndex + 1]) {
    foundationDir = resolve(args[foundationDirIndex + 1])
  }

  // --host names the host adapter for this build's prerender step.
  // Default = 'cloudflare-pages' (resolved inside prerender.js, via the
  // registry). Build does not read deploy.yml; that is the deploy
  // orchestrator's job.
  //
  // `--host` with no value → interactive picker (errors in CI / non-TTY).
  const { readFlagValue } = await import('../utils/args.js')
  const hostFlag = readFlagValue(args, '--host')
  let host = null
  if (hostFlag === null) {
    const { promptForHost } = await import('../utils/host-prompt.js')
    try {
      host = await promptForHost({ args })
    } catch (err) {
      error(err.message)
      process.exit(1)
    }
  } else if (typeof hostFlag === 'string') {
    host = hostFlag
  }

  // Auto-detect project type if not specified
  if (!targetType) {
    targetType = detectProjectType(projectDir)

    if (!targetType) {
      error('Could not detect project type')
      log(
        'Use --target foundation or --target site, or run from workspace root'
      )
      process.exit(1)
    }

    if (targetType !== 'workspace') {
      info(`Detected project type: ${targetType}`)
    }
  }

  // `--target` at a workspace's root names which of its packages to build. Read as a statement about the root itself, it
  // built the root as a foundation, and Vite stopped at an index.html nobody had heard of.
  const workspace = targetType === 'workspace' || isWorkspaceRoot(projectDir)

  // Validate prerender flags are only used with site/workspace target
  if ((prerenderFlag || noPrerenderFlag) && targetType === 'foundation') {
    error(
      '--prerender/--no-prerender can only be used with site or workspace builds'
    )
    process.exit(1)
  }

  // Validate --link / --bundle are only used with site target.
  // (Foundation builds have no equivalent split — they always produce
  // dist/entry.js + schema.json regardless of how a downstream
  // site consumes the result.)
  if ((linkFlag || bundleFlag) && targetType === 'foundation') {
    error('--link and --bundle apply to site builds only')
    process.exit(1)
  }

  // Run appropriate build
  try {
    if (workspace) {
      const only = targetType === 'workspace' ? null : targetType
      await buildWorkspace(projectDir, { prerenderFlag, noPrerenderFlag, host, only })
    } else if (targetType === 'foundation') {
      await buildFoundation(projectDir)
    } else {
      // For sites, read config to determine prerender default
      const siteConfig = readSiteConfig(projectDir)

      // Link mode: data-only pipeline, no vite — what `publish` sends a
      // backend carries no JS, so no bundle is built. See `buildSiteLink`
      // above, and `@uniweb/build`'s `src/site/build-site-data.js`, for what
      // is emitted (and what isn't).
      if (linkFlag) {
        if (prerenderFlag) {
          error(
            '--prerender does not apply to link mode (no static HTML is produced)'
          )
          process.exit(1)
        }
        await buildSiteLink(projectDir, { siteConfig })
        return
      }

      // Bundle mode (default for sites, or explicit --bundle).
      const prerender = prerenders(siteConfig, { prerenderFlag, noPrerenderFlag })

      // If `--foundation-dir` wasn't passed, resolve the local foundation
      // from site.yml + package.json. Required so buildSite() can cascade
      // to the local foundation when the user runs `uniweb build` from a
      // site dir on a fresh checkout where dist/ doesn't exist yet.
      const resolvedFoundationDir =
        foundationDir || resolveFoundationDir(projectDir, siteConfig)

      await buildSite(projectDir, {
        prerender,
        foundationDir: resolvedFoundationDir,
        siteConfig,
        host
      })
    }
  } catch (err) {
    error(err.message)
    process.exit(1)
  }
}

export default build

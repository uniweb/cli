/**
 * i18n CLI Commands
 *
 * Commands for managing site content internationalization.
 *
 * Usage:
 *   uniweb i18n extract             Extract/update translatable strings (default)
 *   uniweb i18n generate [locales]  Generate starter locale files from manifest
 *   uniweb i18n status              Show translation coverage per locale
 *   uniweb i18n words               Sections that leave out their type's own words
 *   uniweb i18n --target <path>     Specify site directory explicitly
 *
 * Aliases: sync → extract, init → generate
 *
 * When run from workspace root, auto-detects sites. If multiple exist,
 * prompts for selection.
 */

import { resolve, join, dirname, basename, relative, posix } from 'node:path'
import { existsSync } from 'node:fs'
import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  unlink,
  rename
} from 'fs/promises'
import yaml from 'js-yaml'
import { resolveDefaultLocale } from '@uniweb/core/locale-config'
import { isWorkspaceRoot, findSites, promptSelect } from '../utils/workspace.js'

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

function warn(message) {
  console.log(`${colors.yellow}⚠${colors.reset} ${message}`)
}

function error(message) {
  console.error(`${colors.red}✗${colors.reset} ${message}`)
}

/**
 * Parse --target option from args
 */
function parseTargetOption(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--target' || args[i] === '-t') {
      return {
        target: args[i + 1],
        remainingArgs: [...args.slice(0, i), ...args.slice(i + 2)]
      }
    }
  }
  return { target: null, remainingArgs: args }
}

/**
 * Main i18n command handler
 * @param {string[]} args - Command arguments
 */
export async function i18n(args) {
  const subcommand = args[0]

  if (subcommand === '--help' || subcommand === '-h') {
    showHelp()
    return
  }

  // Parse --target option
  const { target, remainingArgs } = parseTargetOption(args)

  // Default to 'extract' if no subcommand (or if first arg is an option)
  const firstArg = remainingArgs[0]
  const effectiveSubcommand =
    !firstArg || firstArg.startsWith('-') ? 'extract' : firstArg
  const effectiveArgs =
    !firstArg || firstArg.startsWith('-')
      ? remainingArgs
      : remainingArgs.slice(1)

  // Find site root
  const siteRoot = await findSiteRoot(target)
  if (!siteRoot) {
    error(
      'Could not find site root. Make sure you are in a Uniweb site directory.'
    )
    process.exit(1)
  }

  // Load site config for locale settings
  const config = await loadSiteConfig(siteRoot)

  switch (effectiveSubcommand) {
    case 'extract':
    case 'sync':
      await runExtract(siteRoot, config, effectiveArgs)
      break
    case 'generate':
    case 'init':
      await runInit(siteRoot, config, effectiveArgs)
      break
    case 'status':
      await runStatus(siteRoot, config, effectiveArgs)
      break
    case 'audit':
      await runAudit(siteRoot, config, effectiveArgs)
      break
    case 'words':
      await runWords(siteRoot, config, effectiveArgs)
      break
    // Free-form translation commands
    case 'init-freeform':
      await runInitFreeform(siteRoot, config, effectiveArgs)
      break
    case 'update-hash':
      await runUpdateHash(siteRoot, config, effectiveArgs)
      break
    case 'move':
      await runMove(siteRoot, config, effectiveArgs)
      break
    case 'rename':
      await runRename(siteRoot, config, effectiveArgs)
      break
    case 'prune':
      await runPrune(siteRoot, config, effectiveArgs)
      break
    default:
      error(`Unknown subcommand: ${effectiveSubcommand}`)
      showHelp()
      process.exit(1)
  }
}

/**
 * Find site root by looking for site.yml
 * Handles: explicit target, workspace root detection, or walking up directories
 *
 * @param {string|null} target - Explicit target path (from --target option)
 */
async function findSiteRoot(target) {
  const cwd = process.cwd()

  // If explicit target specified, use it
  if (target) {
    const targetPath = resolve(cwd, target)
    if (existsSync(join(targetPath, 'site.yml'))) {
      return targetPath
    }
    error(`Target directory does not appear to be a site: ${target}`)
    log(`${colors.dim}Sites have a site.yml file.${colors.reset}`)
    process.exit(1)
  }

  // Check if we're at workspace root
  if (isWorkspaceRoot(cwd)) {
    const sites = await findSites(cwd)

    if (sites.length === 0) {
      error('No sites found in this workspace.')
      log(
        `${colors.dim}Sites have @uniweb/runtime in dependencies.${colors.reset}`
      )
      process.exit(1)
    }

    let targetSite
    if (sites.length === 1) {
      targetSite = sites[0]
      log(`${colors.cyan}→${colors.reset} Found site: ${targetSite}`)
    } else {
      log(`${colors.dim}Multiple sites found in workspace.${colors.reset}\n`)
      targetSite = await promptSelect('Select site:', sites)
      if (!targetSite) {
        log('Cancelled.')
        process.exit(0)
      }
    }

    return resolve(cwd, targetSite)
  }

  // Walk up directories looking for site.yml
  let dir = cwd
  for (let i = 0; i < 5; i++) {
    if (existsSync(join(dir, 'site.yml'))) {
      return dir
    }
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }

  return null
}

/**
 * Load site configuration
 *
 * Resolves the locales to translate into from config — every language but the default:
 * - undefined → all available locales (from locales/*.json)
 * - '*' → explicitly all available locales
 * - ['en', 'es', 'fr'] → those languages
 */
async function loadSiteConfig(siteRoot) {
  const configPath = join(siteRoot, 'site.yml')
  const content = await readFile(configPath, 'utf-8')
  const config = yaml.load(content) || {}

  const localesDir = config.i18n?.localesDir || 'locales'
  const localesPath = join(siteRoot, localesDir)

  // Resolve locales (undefined/'*' → all available, array → specific)
  const { resolveLocales } = await import('@uniweb/build/i18n')
  const defaultLocale = resolveDefaultLocale(config)
  // ⛔ The default language is the source, never a translation. A declared
  // `languages: [en, es]` lists it, and `status` and `audit` reported "en: No translation
  // file — 75 strings need translation" until 2026-10-19 (the build skips it the same way,
  // `buildLocalizedContent`).
  const locales = (await resolveLocales(config.languages, localesPath)).filter((l) => l !== defaultLocale)

  return {
    defaultLocale,
    locales,
    localesDir,
    ...config.i18n
  }
}

/**
 * The site's content as its source says it now — what the free-form commands (`status
 * --freeform`, `init-freeform`, `update-hash`, `prune --freeform`) judge a translation by,
 * read as `extract` reads the strings it offers. No build needed.
 *
 * ⛔ Not `dist/site-content.json`, which they read until 2026-10-17. A prerendered build that
 * splits its content rewrites that file without page sections, so `status --freeform`
 * compared no page translation and counted each one up to date, `update-hash --all-stale`
 * found nothing stale and `init-freeform` found no section. A build also leaves out `hidden:`
 * pages, so `prune --freeform` deleted their translations. And the file says what the source
 * said at the last build.
 *
 * @param {string} siteRoot
 * @returns {Promise<Object>} the collected site content
 */
async function collectSourceContent(siteRoot) {
  const { collectSiteContent } = await import('@uniweb/build/site')
  // The collector reports progress on stdout; send it to stderr, so `--json` prints JSON alone.
  const origConsoleLog = console.log
  console.log = (...a) => process.stderr.write(a.join(' ') + '\n')
  try {
    return await collectSiteContent(siteRoot)
  } finally {
    console.log = origConsoleLog
  }
}

/**
 * Extract command - extract translatable strings from site content
 */
async function runExtract(siteRoot, config, args) {
  const verbose = args.includes('--verbose') || args.includes('-v')
  const dryRun = args.includes('--dry-run')
  const recordsOnly =
    args.includes('--records-only') || args.includes('--records')
  const noRecords = args.includes('--no-records')
  // --with-collections is now a no-op (collections are included by default)

  // Extract page content (unless --records-only)
  if (!recordsOnly) {
    log(
      `\n${colors.cyan}Extracting translatable content${dryRun ? ' (dry run)' : ''}...${colors.reset}\n`
    )

    try {
      // Collect site content directly from source files (no build required)
      const { collectSiteContent } = await import('@uniweb/build/site')
      const { extractManifest, formatSyncReport } =
        await import('@uniweb/build/i18n')

      log(`${colors.dim}Collecting site content...${colors.reset}`)
      const siteContent = await collectSiteContent(siteRoot)

      // Check if this is a first-time extract (no previous manifest)
      const manifestPath = join(siteRoot, config.localesDir, 'manifest.json')
      const isUpdate = existsSync(manifestPath)

      const { manifest, report } = await extractManifest(
        siteRoot,
        siteContent,
        {
          localesDir: config.localesDir,
          verbose,
          dryRun
        }
      )

      // Show results
      const unitCount = Object.keys(manifest.units).length
      success(`Extracted ${unitCount} translatable strings`)

      // Show sync report for updates (skip on first extract — everything would be "added")
      if (report && isUpdate) {
        log('')
        log(formatSyncReport(report))
      }

      if (dryRun) {
        log(`\n${colors.dim}Dry run — no files were modified.${colors.reset}`)
      } else {
        log(
          `\nManifest written to: ${colors.dim}${config.localesDir}/manifest.json${colors.reset}`
        )
      }

      if (config.locales.length === 0) {
        log(
          `\n${colors.dim}No translation files found in ${config.localesDir}/.`
        )
        log(
          `After translating, create locale files like ${config.localesDir}/es.json${colors.reset}`
        )
      }
      await noteMissingWords(siteRoot, config)
      await noteUnreadSectionTypes(siteRoot, siteContent)
    } catch (err) {
      error(`Extraction failed: ${err.message}`)
      if (verbose) console.error(err)
      process.exit(1)
    }
  }

  // Extract collection content (by default, skip with --no-records)
  if (!noRecords) {
    log(
      `\n${colors.cyan}Extracting record content${dryRun ? ' (dry run)' : ''}...${colors.reset}\n`
    )

    // ⭐ From the records as their files say now, compiled as a build compiles them: no build is
    // needed. ⛔ Until 2026-12-07 this read the last build's `public/data/`, so a record edited
    // since was extracted as it was, and a site never built had no records to extract.
    try {
      const { extractRecordManifest, formatSyncReport } =
        await import('@uniweb/build/i18n')

      const recordManifestPath = join(
        siteRoot,
        config.localesDir,
        'records',
        'manifest.json'
      )
      const isUpdate = existsSync(recordManifestPath)

      const { manifest, report } = await extractRecordManifest(siteRoot, {
        localesDir: config.localesDir,
        dryRun
      })

      const unitCount = Object.keys(manifest.units).length
      // A manifest is brought up to date even when no strings are left, as when a site's records
      // are taken out: its report says which went. Only a site with no record strings and no
      // manifest has nothing to extract. ⛔ Until 2026-12-07 `--records-only` called that update
      // a failure and exited 1, with no report, after writing the manifest.
      if (unitCount > 0 || isUpdate) {
        success(`Extracted ${unitCount} translatable strings from records`)

        if (report && isUpdate) {
          log('')
          log(formatSyncReport(report))
        }

        if (dryRun) {
          log(`\n${colors.dim}Dry run — no files were modified.${colors.reset}`)
        } else {
          log(
            `\nManifest written to: ${colors.dim}${config.localesDir}/records/manifest.json${colors.reset}`
          )
        }
      } else if (recordsOnly) {
        error('No translatable text found in records/. Every file in records/<schema>/ is a record — add some there.')
        process.exit(1)
      } else {
        log(
          `${colors.dim}No translatable content found in records.${colors.reset}`
        )
      }
    } catch (err) {
      error(`Record extraction failed: ${err.message}`)
      if (verbose) console.error(err)
      if (recordsOnly) process.exit(1)
    }
  }
}

/**
 * The starter value a translator is handed for one unit.
 *
 * ⭐ `unit.markup` when the element carries inline markdown, `unit.source` otherwise.
 * `source` is the flattened plain text — it is the KEY, and it is what this function
 * used to seed. That meant a paragraph's links, bold and emphasis were already gone
 * from the file a translator opened, and a translator cannot restore what they were
 * never shown: a 100%-covered locale rendered with zero inline links and no check
 * reported it (coverage counts keys, not fidelity). `merge` has always parsed a
 * translation value as inline markdown, so the value channel was lossless the whole
 * time — only the prompt was lossy. Measured 2026-09-18, @uniweb/build 0.44.4.
 *
 * ⭐ Except where the unit's places disagree on markup (`markupVaries`, written by
 * `@uniweb/build`'s extraction): one value serves every place, so such a unit starts
 * with its plain words — which a plain place takes as they are, and a link or a button
 * takes as its label, keeping its own target. ⛔ Until 2026-10-16 it started with the
 * markup of whichever place had some, so an untouched file turned a header's heading
 * into a link. A manifest from an extraction before that has no `markupVaries`, and
 * seeds as it did.
 *
 * ⚠️ This fills MISSING keys only. A locale file already seeded from the flat source
 * is not repaired by re-running; use `uniweb i18n generate <locale> --force` against
 * a freshly extracted manifest to get the markup-bearing source back.
 *
 * @param {{ source: string, markup?: string, markupVaries?: boolean }} unit - a manifest unit
 * @returns {string}
 */
export function starterValue(unit) {
  return unit.markupVaries ? unit.source : unit.markup || unit.source
}

/**
 * Generate command - generate starter translation files from manifest
 *
 * Usage:
 *   uniweb i18n generate es fr     Generate specific locales
 *   uniweb i18n generate           Generate all configured locales
 *   uniweb i18n generate --empty   Use empty strings instead of source text
 *   uniweb i18n generate --force   Overwrite existing files entirely
 *   uniweb i18n generate --records-only   The record strings' files, in locales/records/
 *
 * ⛔ Until 2026-12-09 it read only the page manifest, whatever the flag, so a site's record
 * strings, extracted to locales/records/manifest.json, had no command to start their files.
 */
async function runInit(siteRoot, config, args) {
  const useEmpty = args.includes('--empty')
  const force = args.includes('--force')

  // Collect locale codes from positional args (skip flags)
  const positionalLocales = args.filter((a) => !a.startsWith('-'))

  // Read the manifest: the page strings', or with --records-only the record strings', whose
  // locale files sit beside it in locales/records/.
  const scope = translationScope(config, args)
  const localesPath = join(siteRoot, scope.dir)
  const manifestPath = join(localesPath, 'manifest.json')

  if (!existsSync(manifestPath)) {
    error(`No ${scope.noun} found. Run "${scope.extract}" first to generate one.`)
    process.exit(1)
  }

  const manifestRaw = await readFile(manifestPath, 'utf-8')
  const manifest = JSON.parse(manifestRaw)
  const units = manifest.units || {}
  const unitCount = Object.keys(units).length

  if (unitCount === 0) {
    warn('Manifest has no translatable strings. Nothing to initialize.')
    return
  }

  // Determine target locales
  let targetLocales =
    positionalLocales.length > 0 ? positionalLocales : config.locales

  if (!targetLocales || targetLocales.length === 0) {
    error('No target locales specified.')
    log(
      `${colors.dim}Specify locales as arguments (e.g., "uniweb i18n generate es fr")`
    )
    log(`or configure them in site.yml under languages.${colors.reset}`)
    process.exit(1)
  }

  log(`\n${colors.cyan}Initializing translation files...${colors.reset}\n`)

  await mkdir(localesPath, { recursive: true })

  for (const locale of targetLocales) {
    // Skip default locale
    if (locale === config.defaultLocale) {
      warn(`Skipped ${locale} (default locale)`)
      continue
    }

    const localePath = join(localesPath, `${locale}.json`)

    if (existsSync(localePath) && !force) {
      // Merge mode: add only missing keys
      const existingRaw = await readFile(localePath, 'utf-8')
      let existing
      try {
        existing = JSON.parse(existingRaw)
      } catch {
        warn(
          `${locale}.json has invalid JSON, skipping (use --force to overwrite)`
        )
        continue
      }

      const existingKeys = new Set(Object.keys(existing))
      let added = 0

      for (const [hash, unit] of Object.entries(units)) {
        if (!existingKeys.has(hash)) {
          existing[hash] = useEmpty ? '' : starterValue(unit)
          added++
        }
      }

      if (added > 0) {
        await writeFile(localePath, JSON.stringify(existing, null, 2) + '\n')
        const alreadyCount = existingKeys.size
        success(
          `Updated ${locale}.json (${added} new string${added !== 1 ? 's' : ''} added, ${alreadyCount} already translated)`
        )
      } else {
        success(`${locale}.json already has all ${unitCount} strings`)
      }
    } else {
      // Create new file (or overwrite with --force)
      const localeData = {}

      for (const [hash, unit] of Object.entries(units)) {
        localeData[hash] = useEmpty ? '' : starterValue(unit)
      }

      await writeFile(localePath, JSON.stringify(localeData, null, 2) + '\n')
      success(
        `Created ${locale}.json (${unitCount} string${unitCount !== 1 ? 's' : ''})`
      )
    }
  }

  log(`\n${colors.dim}Next steps:`)
  log(`  1. Edit locale files to add translations`)
  log(`  2. Run 'uniweb build' to build with translations`)
  log(`  3. Run 'uniweb i18n status${scope.records ? ' --records-only' : ''}' to check coverage${colors.reset}`)
}

/**
 * Which translations `status` and `audit` read: the page strings, or — with
 * `--records-only` (or `--records`) — the record strings, in `<localesDir>/records/`,
 * where `extract` writes the record manifest. Both directories hold the same shapes
 * (`manifest.json` and one `<locale>.json` per locale), so every reader takes either.
 *
 * ⛔ Both commands ignored the flag until 2026-09-14 and reported the page strings.
 */
function translationScope(config, args) {
  const records = args.includes('--records-only') || args.includes('--records')
  return records
    ? { records: true, dir: join(config.localesDir, 'records'), noun: 'record manifest', extract: 'uniweb i18n extract --records-only' }
    : { records: false, dir: config.localesDir, noun: 'manifest', extract: 'uniweb i18n extract' }
}

/**
 * Status command - show translation coverage
 */
async function runStatus(siteRoot, config, args) {
  const locale = args.find((a) => !a.startsWith('-'))
  const showMissing = args.includes('--missing')
  const showFreeform = args.includes('--freeform')
  const outputJson = args.includes('--json')
  const byPage = args.includes('--by-page')
  const scope = translationScope(config, args)

  // The free-form translations are read beside the source they translate, so this asks for no
  // manifest: that file lists the strings translated one by one.
  if (showFreeform && !showMissing) {
    await runStatusFreeform(siteRoot, config, locale, { outputJson })
    return
  }

  // Check if manifest exists
  const localesPath = join(siteRoot, scope.dir)
  const manifestPath = join(localesPath, 'manifest.json')
  if (!existsSync(manifestPath)) {
    error(`No ${scope.noun} found. Run "${scope.extract}" first.`)
    process.exit(1)
  }

  // For --missing mode, use auditLocale which returns detailed missing info
  if (showMissing) {
    await runStatusMissing(siteRoot, config, locale, { outputJson, byPage, scope })
    return
  }

  // Standard status mode
  if (!outputJson) {
    log(`\n${colors.cyan}${scope.records ? 'Record ' : ''}Translation Status${colors.reset}\n`)
  }

  // ⭐ WHAT IS LEFT INCLUDES THE FREE-FORM TRANSLATIONS. A section translated whole goes stale
  // when its source changes, and the strings counted here never show it. ⛔ Until 2026-10-27
  // this said 100% over a stale one, and only `--freeform` listed it.
  let freeform = null
  let replaced = null
  if (!scope.records && existsSync(join(siteRoot, config.localesDir, 'freeform'))) {
    try {
      const sourceContent = await collectSourceContent(siteRoot)
      freeform = await freeformStatus(siteRoot, config, locale, sourceContent)
      replaced = await replacedPlaces(siteRoot, config, locale ? [locale] : config.locales, sourceContent)
    } catch (err) {
      error(`Status check failed: ${err.message}`)
      process.exit(1)
    }
  }

  if (config.locales.length === 0) {
    if (outputJson) {
      log(
        JSON.stringify(
          { error: 'No translation files found', locales: [] },
          null,
          2
        )
      )
    } else {
      log(`${colors.dim}No translation files found in ${config.localesDir}/.`)
      log(
        `Create locale files like ${config.localesDir}/es.json to add translations.${colors.reset}`
      )
      if (freeform) log(freeformSummary(freeform))
    }
    return
  }

  try {
    const { getTranslationStatus, formatTranslationStatus } =
      await import('@uniweb/build/i18n')

    const localesToCheck = locale ? [locale] : config.locales

    const status = await getTranslationStatus(siteRoot, {
      localesDir: scope.dir,
      locales: localesToCheck,
      replaced
    })

    if (outputJson) {
      log(JSON.stringify(freeform ? { ...status, freeform } : status, null, 2))
      return
    }

    log(formatTranslationStatus(status))

    // Show next steps if there are missing translations
    const hasMissing = Object.values(status.locales).some((l) => l.missing > 0)
    if (hasMissing) {
      log(
        `\n${colors.dim}To translate missing strings, edit the locale files in ${scope.dir}/`
      )
      log(
        `Or use: uniweb i18n status${scope.records ? ' --records-only' : ''} --missing --json > missing.json${colors.reset}`
      )
    }
    if (freeform) log(freeformSummary(freeform))
    if (!scope.records) await noteMissingWords(siteRoot, config)
  } catch (err) {
    error(`Status check failed: ${err.message}`)
    process.exit(1)
  }
}

/**
 * The places each language translates whole (`<route>:<section>`, as `freeformSourceIndex`'s
 * `places` name them). A section with a free-form translation shows none of its strings in that
 * language, so `status`, `status --missing` and `audit` count them neither missing nor translated.
 * ⛔ Until 2026-12-07 they were missing, and `--missing --json` sent a translator to them.
 * Null when the site keeps no free-form translations.
 *
 * @param {Object} [sourceContent] - the site's source, when the caller has collected it already
 * @returns {Promise<Object<string, Set<string>>|null>}
 */
async function replacedPlaces(siteRoot, config, locales, sourceContent = null) {
  const localesPath = join(siteRoot, config.localesDir)
  if (!existsSync(join(localesPath, 'freeform'))) return null
  const { discoverFreeformTranslations, freeformSourceIndex } = await import('@uniweb/build/i18n')
  const { places } = freeformSourceIndex(sourceContent || (await collectSourceContent(siteRoot)))
  const replaced = {}
  for (const locale of locales) {
    const { pages, pageIds } = await discoverFreeformTranslations(locale, localesPath)
    replaced[locale] = new Set([...pages, ...pageIds].map((path) => places[path]).filter(Boolean))
  }
  return replaced
}

/**
 * Each language's free-form translations judged against the site's source: what `status
 * --freeform` lists, and plain `status` sums up. Null when the site has none.
 *
 * @returns {Promise<Object<string, { total: number, upToDate: number, stale: Array,
 *   orphaned: Array, notRead: Array, notChecked: Array }>|null>}
 */
async function freeformStatus(siteRoot, config, locale, sourceContent = null) {
  const localesPath = join(siteRoot, config.localesDir)
  const freeformPath = join(localesPath, 'freeform')
  if (!existsSync(freeformPath)) return null

  const siteContent = sourceContent || (await collectSourceContent(siteRoot))

  const {
    discoverFreeformTranslations,
    freeformSourceIndex,
    recordSourceHashes,
    getStaleTranslations,
    getOrphanedTranslations
  } = await import('@uniweb/build/i18n')

  // What the site's content says about its free-form translations — every path the
  // renderer reads one from, with its source's hash. The build's own check uses this
  // index too, and confirms an orphan against the source as this does, so the translation
  // of a `hidden:` page or section is an orphan to neither.
  const { validPaths, sourceHashes: sectionHashes, canJudge, readAt } = freeformSourceIndex(siteContent)

  // Find all locales
  const entries = await readdir(freeformPath, { withFileTypes: true })
  const locales = entries.filter((e) => e.isDirectory()).map((e) => e.name)
  const localesToCheck = locale ? [locale] : locales

  const results = {}

  for (const loc of localesToCheck) {
    const localeDir = join(freeformPath, loc)
    if (!existsSync(localeDir)) continue

    // Discover translations
    const discovered = await discoverFreeformTranslations(loc, localesPath)
    const allPaths = [
      ...discovered.pages,
      ...discovered.pageIds,
      ...discovered.records
    ]

    const sourceHashes = { ...sectionHashes, ...(await recordSourceHashes(siteRoot, discovered.records)) }

    // Check staleness. Orphaned only when the content can judge it — never a record's
    // translation, nor one for a page whose sections the content does not carry.
    const stale = await getStaleTranslations(localeDir, sourceHashes)
    const orphaned = (await getOrphanedTranslations(localeDir, validPaths)).filter((o) => canJudge(o.path))

    // ⭐ Up to date only where a source was found to compare with. A translation with none
    // — one for a record that is gone or holds no body — is NOT CHECKED, and said so.
    // ⛔ Until 2026-10-17 it was counted up to date, like every page translation of a
    // prerendered site while this read the build's split content.
    const judged = (p) => stale.some((s) => s.path === p) || orphaned.some((o) => o.path === p)
    // ⭐ A page's translation at a path no page reads it from, with where it goes when that can be
    // told (`readAt`). ⛔ Until 2026-12-20 one the manifest did not list was "not checked (no source
    // to compare with)", as a homepage section's kept under the homepage's directory was.
    const notRead = allPaths
      .filter((p) => !judged(p) && !validPaths.has(p) && (readAt(p) || canJudge(p)))
      .map((p) => ({ path: p, readAt: readAt(p) }))
    const unread = new Set(notRead.map((n) => n.path))
    const upToDate = allPaths.filter((p) => !judged(p) && !unread.has(p) && sourceHashes[p])
    const notChecked = allPaths.filter((p) => !judged(p) && !unread.has(p) && !sourceHashes[p])

    results[loc] = {
      total: allPaths.length,
      upToDate: upToDate.length,
      stale: stale.map((s) => ({
        path: s.path,
        recordedDate: s.recordedDate
      })),
      orphaned: orphaned.map((o) => ({
        path: o.path,
        recordedDate: o.recordedDate
      })),
      notRead,
      notChecked: notChecked.map((path) => ({ path }))
    }
  }

  return results
}

/** A translation no page reads, and where it goes when that can be told. */
const notReadLine = (item) => (item.readAt ? `${item.path} → move it to ${item.readAt}` : item.path)

/** Plain `status`'s lines for the free-form translations: each language's count, and what is left. */
function freeformSummary(results) {
  const lines = [`\n${colors.bright}Free-form translations:${colors.reset}`]
  const list = (items) => items.map((i) => i.path).join(', ')
  let left = false
  for (const [loc, info] of Object.entries(results)) {
    const said = [
      info.stale.length > 0 && `${info.stale.length} stale: ${list(info.stale)}`,
      info.orphaned.length > 0 && `${info.orphaned.length} orphaned: ${list(info.orphaned)}`,
      info.notRead.length > 0 && `${info.notRead.length} read by no page: ${info.notRead.map(notReadLine).join(', ')}`
    ].filter(Boolean)
    if (said.length) left = true
    if (info.notChecked.length > 0) said.push(`${info.notChecked.length} not checked`)
    const n = `${info.total} ${info.total === 1 ? 'translation' : 'translations'}`
    lines.push(`  ${loc}: ${n}${said.length ? ` — ${said.join('; ')}` : ', all up to date'}`)
  }
  if (left) lines.push(`${colors.dim}Run 'uniweb i18n status --freeform' to see each one, and what to do.${colors.reset}`)
  return lines.join('\n')
}

/**
 * Status --freeform mode - show free-form translation status
 */
async function runStatusFreeform(siteRoot, config, locale, options = {}) {
  const { outputJson = false } = options

  try {
    const results = await freeformStatus(siteRoot, config, locale)

    if (!results) {
      if (outputJson) {
        log(
          JSON.stringify(
            { error: 'No free-form translations found', locales: {} },
            null,
            2
          )
        )
      } else {
        log(
          `${colors.dim}No free-form translations found in ${config.localesDir}/freeform/.${colors.reset}`
        )
      }
      return
    }

    if (outputJson) {
      log(JSON.stringify({ locales: results }, null, 2))
      return
    }

    log(`\n${colors.cyan}Free-form Translation Status${colors.reset}\n`)

    // Human-readable output
    for (const [loc, info] of Object.entries(results)) {
      log(`${colors.bright}${loc}:${colors.reset}`)

      if (info.total === 0) {
        log(`  ${colors.dim}No free-form translations${colors.reset}`)
        log('')
        continue
      }

      // Group by path prefix (pages, page-ids, collections)
      if (info.stale.length > 0) {
        log(`  ${colors.yellow}Stale (source changed):${colors.reset}`)
        for (const item of info.stale) {
          log(
            `    ${colors.yellow}⚠${colors.reset} ${item.path} ${colors.dim}(${item.recordedDate})${colors.reset}`
          )
        }
      }

      if (info.orphaned.length > 0) {
        log(`  ${colors.red}Orphaned (source not found):${colors.reset}`)
        for (const item of info.orphaned) {
          log(`    ${colors.red}✗${colors.reset} ${item.path}`)
        }
      }

      if (info.notRead.length > 0) {
        log(`  ${colors.yellow}Read by no page (a translation sits at its page's route):${colors.reset}`)
        for (const item of info.notRead) {
          log(`    ${colors.yellow}⚠${colors.reset} ${notReadLine(item)}`)
        }
      }

      if (info.notChecked.length > 0) {
        log(`  ${colors.dim}Not checked (no source to compare with):${colors.reset}`)
        for (const item of info.notChecked) {
          log(`    ${colors.dim}· ${item.path}${colors.reset}`)
        }
      }

      log(
        `  ${colors.dim}Summary: ${info.upToDate} up to date, ${info.stale.length} stale, ${info.orphaned.length} orphaned${info.notRead.length > 0 ? `, ${info.notRead.length} read by no page` : ''}${info.notChecked.length > 0 ? `, ${info.notChecked.length} not checked` : ''}${colors.reset}`
      )
      log('')
    }

    // Show next steps
    const hasStale = Object.values(results).some((r) => r.stale.length > 0)
    const hasOrphaned = Object.values(results).some(
      (r) => r.orphaned.length > 0
    )

    if (hasStale) {
      log(
        `${colors.dim}Run 'uniweb i18n update-hash <locale> --all-stale' to update hashes after reviewing.${colors.reset}`
      )
    }
    if (hasOrphaned) {
      log(
        `${colors.dim}Run 'uniweb i18n prune --freeform' to remove orphaned translations.${colors.reset}`
      )
    }
  } catch (err) {
    error(`Status check failed: ${err.message}`)
    process.exit(1)
  }
}

/**
 * Status --missing mode - show detailed missing strings
 */
async function runStatusMissing(siteRoot, config, locale, options = {}) {
  const { outputJson = false, byPage = false, scope = translationScope(config, []) } = options
  const localesPath = join(siteRoot, scope.dir)

  if (config.locales.length === 0) {
    if (outputJson) {
      log(
        JSON.stringify(
          { error: 'No translation files found', missing: [] },
          null,
          2
        )
      )
    } else {
      log(
        `${colors.dim}No translation files found in ${config.localesDir}/.${colors.reset}`
      )
    }
    return
  }

  try {
    const { auditLocale } = await import('@uniweb/build/i18n')

    const localesToCheck = locale ? [locale] : config.locales
    const replaced = scope.records ? null : await replacedPlaces(siteRoot, config, localesToCheck)

    // Collect missing strings from all requested locales
    const allMissing = []
    const allOutdated = []
    const byLocale = {}

    for (const loc of localesToCheck) {
      const result = await auditLocale(localesPath, loc, { replaced: replaced?.[loc] })
      byLocale[loc] = {
        total: result.total,
        translated: result.valid.length,
        missing: result.missing.length,
        outdated: result.outdated?.length ?? 0,
        ...(result.replaced?.length ? { replaced: result.replaced.length } : {}),
        coverage:
          result.total > 0
            ? Math.round((result.valid.length / result.total) * 100)
            : 100
      }
      for (const entry of result.outdated || []) allOutdated.push({ locale: loc, ...entry })

      // Add locale info to each missing entry
      for (const entry of result.missing) {
        allMissing.push({
          locale: loc,
          ...entry
        })
      }
    }

    // JSON output
    if (outputJson) {
      const output = {
        locales: byLocale,
        missing: allMissing,
        outdated: allOutdated
      }
      log(JSON.stringify(output, null, 2))
      return
    }

    // Human-readable output
    log(`\n${colors.cyan}Missing Translations${colors.reset}\n`)

    // Show summary per locale
    for (const [loc, info] of Object.entries(byLocale)) {
      log(`${loc}: ${info.missing} missing${info.outdated ? `, ${info.outdated} outdated` : ''} (${info.coverage}% coverage)`)
    }

    // The old translation still shows. Replace the entry with a string once it is reviewed.
    if (allOutdated.length > 0) {
      log(`\n${colors.bright}Outdated${colors.reset} ${colors.dim}(its source has changed; the old translation still shows)${colors.reset}`)
      for (const entry of allOutdated) {
        log(`  ${entry.locale}  ${entry.source}`)
        log(`  ${colors.dim}    was: ${entry.was.join(' | ')}${colors.reset}`)
        log(`  ${colors.dim}    now: ${entry.translation}${colors.reset}`)
      }
    }

    if (allMissing.length === 0) {
      if (allOutdated.length === 0) log(`\n${colors.green}All strings are translated!${colors.reset}`)
      return
    }

    log('')

    // Group by page if requested
    if (byPage) {
      const grouped = groupByPage(allMissing)
      for (const [page, entries] of Object.entries(grouped)) {
        log(`${colors.bright}${page}${colors.reset}`)
        for (const entry of entries) {
          const preview = truncateString(entry.source, 50)
          log(`  ${colors.dim}${entry.hash}${colors.reset} "${preview}"`)
        }
        log('')
      }
    } else {
      // Flat list
      for (const entry of allMissing.slice(0, 20)) {
        const preview = truncateString(entry.source, 60)
        const context = entry.contexts?.[0]
        // A page string's context names its page and section; a record string's, its record
        const location = context ? context.record ?? `${context.page}:${context.section}` : ''
        log(`  ${colors.dim}${entry.hash}${colors.reset} "${preview}"`)
        if (location) {
          log(`    ${colors.dim}→ ${location}${colors.reset}`)
        }
      }

      if (allMissing.length > 20) {
        log(
          `\n  ${colors.dim}... and ${allMissing.length - 20} more${colors.reset}`
        )
      }
    }

    log(
      `\n${colors.dim}Use --json to export for translation tools.${colors.reset}`
    )
  } catch (err) {
    error(`Status check failed: ${err.message}`)
    process.exit(1)
  }
}

/**
 * Group missing entries by page
 */
function groupByPage(entries) {
  const grouped = {}
  for (const entry of entries) {
    const page = entry.contexts?.[0]?.page || entry.contexts?.[0]?.record || 'unknown'
    if (!grouped[page]) grouped[page] = []
    grouped[page].push(entry)
  }
  return grouped
}

/**
 * Truncate string for display
 */
function truncateString(str, maxLen) {
  if (str.length <= maxLen) return str
  return str.slice(0, maxLen - 3) + '...'
}

/**
 * Audit command - find stale and missing translations
 */
async function runAudit(siteRoot, config, args) {
  const locale = args.find((a) => !a.startsWith('-'))
  const clean = args.includes('--clean')
  const verbose = args.includes('--verbose') || args.includes('-v')
  const scope = translationScope(config, args)

  log(`\n${colors.cyan}${scope.records ? 'Record ' : ''}Translation Audit${colors.reset}\n`)

  // Check if manifest exists
  const localesPath = join(siteRoot, scope.dir)
  const manifestPath = join(localesPath, 'manifest.json')
  if (!existsSync(manifestPath)) {
    error(`No ${scope.noun} found. Run "${scope.extract}" first.`)
    process.exit(1)
  }

  if (config.locales.length === 0) {
    log(`${colors.dim}No translation files found in ${config.localesDir}/.`)
    log(
      `Create locale files like ${config.localesDir}/es.json to add translations.${colors.reset}`
    )
    return
  }

  try {
    const { auditLocale, cleanLocale, formatAuditReport } =
      await import('@uniweb/build/i18n')

    const localesToAudit = locale ? [locale] : config.locales
    const results = []
    const replaced = scope.records ? null : await replacedPlaces(siteRoot, config, localesToAudit)

    for (const loc of localesToAudit) {
      // A page translation for a place in a branch the site doesn't translate is that place's (`auditLocale`).
      const result = await auditLocale(localesPath, loc, {
        exclude: scope.records ? null : config.exclude,
        replaced: replaced?.[loc]
      })
      results.push(result)
    }

    // Show report
    log(formatAuditReport(results, { verbose }))

    // Clean if requested
    if (clean) {
      log('')
      let totalRemoved = 0

      for (const result of results) {
        if (result.stale.length > 0) {
          const staleHashes = result.stale.map((s) => s.hash)
          const removed = await cleanLocale(
            localesPath,
            result.locale,
            staleHashes
          )
          if (removed > 0) {
            success(
              `Removed ${removed} stale ${removed === 1 ? 'entry' : 'entries'} from ${result.locale}.json`
            )
            totalRemoved += removed
          }
        }
      }

      if (totalRemoved === 0) {
        log(`${colors.dim}No stale entries to remove.${colors.reset}`)
      }
    } else {
      // Suggest --clean if there are stale entries
      const hasStale = results.some((r) => r.stale.length > 0)
      if (hasStale) {
        log(
          `\n${colors.dim}Run with --clean to remove stale entries.${colors.reset}`
        )
      }
    }

    // ⭐ Report translations that will render as flat prose.
    // Coverage cannot see this class — it counts keys, not fidelity — so a site
    // whose every link has been flattened reports 100%. That is exactly how a
    // fully translated documentation site shipped with zero internal links.
    const losesMarkupTotal = results.reduce(
      (sum, r) => sum + (r.losesMarkup?.length || 0),
      0
    )
    if (losesMarkupTotal > 0) {
      log(
        `\n${colors.yellow}${losesMarkupTotal} translation(s) drop the inline markup their source carries.`
      )
      log(
        `Links, bold and emphasis will be missing from these — a translation value is`
      )
      log(
        `inline markdown, so copy the [text](href) and ** ** across from the source.${colors.reset}`
      )
      if (!verbose) {
        log(
          `${colors.dim}Run with --verbose to see which entries are affected.${colors.reset}`
        )
      }
    }
  } catch (err) {
    error(`Audit failed: ${err.message}`)
    process.exit(1)
  }
}

// ─────────────────────────────────────────────────────────────────
// Free-form Translation Commands
// ─────────────────────────────────────────────────────────────────

/**
 * Initialize a free-form translation file
 *
 * Usage:
 *   uniweb i18n init-freeform es pages/about hero
 *   uniweb i18n init-freeform es page-ids/installation intro
 *   uniweb i18n init-freeform es records/article getting-started
 */
async function runInitFreeform(siteRoot, config, args) {
  const locale = args[0]
  const pathType = args[1] // pages/about, page-ids/installation, records/article
  const sectionId = args[2] // hero, intro, getting-started

  if (!locale || !pathType || !sectionId) {
    error('Usage: uniweb i18n init-freeform <locale> <path> <section-id>')
    log(`${colors.dim}Examples:`)
    log('  uniweb i18n init-freeform es pages/about hero')
    log('  uniweb i18n init-freeform es pages hero            (a section of the homepage)')
    log('  uniweb i18n init-freeform es page-ids/installation intro')
    log(
      `  uniweb i18n init-freeform es records/article getting-started${colors.reset}`
    )
    process.exit(1)
  }

  // A path names a page by route, a page by id, or a record by its schema folder —
  // and nothing else. Said up front: past this point an unknown kind would only
  // surface as "source content not found", which names the wrong cause. `pages` alone is
  // the homepage, whose route is `/`. ⛔ Until 2026-12-20 it was refused, so a homepage
  // section's translation could be started only as `pages/`, which no example showed.
  if (!/^(pages(\/|$)|page-ids\/|records\/)/.test(pathType)) {
    error(`Unknown kind of path: ${pathType}`)
    log(
      `${colors.dim}A path is pages (the homepage), or starts with pages/, page-ids/ or records/ (a record's schema folder).${colors.reset}`
    )
    process.exit(1)
  }

  const localesPath = join(siteRoot, config.localesDir)
  const freeformDir = join(localesPath, 'freeform', locale)

  // Determine target file path
  const relativePath = posix.normalize(`${pathType}/${sectionId}.md`)
  const targetPath = join(freeformDir, relativePath)

  // Check if already exists
  if (existsSync(targetPath)) {
    error(`Translation already exists: ${relativePath}`)
    log(
      `${colors.dim}Edit it directly or use 'update-hash' after changes.${colors.reset}`
    )
    process.exit(1)
  }

  try {
    const { freeformPathsFor, freeformSourceIndex, recordBody, computeSourceHash, recordHash } = await import('@uniweb/build/i18n')
    let source = null // { content, markdown } — what the translation replaces, as a document and as markdown
    let siteContent = null

    if (pathType.startsWith('records/')) {
      const recordDir = pathType.slice('records/'.length)
      source = await recordBody(siteRoot, recordDir, sectionId)
      if (source && !source.content) {
        error(`${pathType}/${sectionId} has no body to translate.`)
        log(
          `${colors.dim}A free-form translation replaces a record's body. Its other text is translated in ` +
            `${config.localesDir}/records/${locale}.json ('uniweb i18n extract' lists it).${colors.reset}`
        )
        process.exit(1)
      }
    } else {
      // ⭐ THE PAGE WHOSE TRANSLATION IS READ FROM THIS PATH, by the rule the build reads it by
      // (`freeformPathsFor`): by its id, or by its route with each parameter written as its
      // directory names it (`pages/blog/[slug]`). ⛔ Until 2026-12-09 this compared the route as
      // written, so a parametric page was found only as `pages/blog/:slug`.
      siteContent = await collectSourceContent(siteRoot)

      for (const page of siteContent.pages || []) {
        if (!freeformPathsFor({ stableId: sectionId }, page).includes(relativePath)) continue
        // A section nested in another (a column of Columns, an `@` file) is found as well: the
        // build applies a free-form translation to subsections too (build/src/i18n/merge.js).
        const find = (sections) => {
          for (const section of sections || []) {
            if (section.stableId === sectionId) return section
            const nested = find(section.subsections)
            if (nested) return nested
          }
          return null
        }
        const content = find(page.sections)?.content
        if (!content) continue
        // ⛔ Until 2026-12-19 this kept the text of headings, paragraphs and lists and dropped the rest:
        // links, images, emphasis, dividers, tables and data blocks.
        const { proseMirrorToMarkdown } = await import('@uniweb/content-writer')
        source = { content, markdown: proseMirrorToMarkdown(content) }
        break
      }
    }

    if (!source) {
      // A page named by its directory rather than its route: the homepage's, or with the number that orders it.
      const at = siteContent ? freeformSourceIndex(siteContent).readAt(relativePath) : null
      if (at) {
        error(`No page reads a translation at ${relativePath}: its page reads it at ${at}.`)
        log(
          `${colors.dim}A translation sits at its page's route, the homepage's directly under pages/: ` +
            `uniweb i18n init-freeform ${locale} ${posix.dirname(at)} ${posix.basename(at, '.md')}${colors.reset}`
        )
        process.exit(1)
      }
      error(`Source content not found for: ${pathType}/${sectionId}`)
      process.exit(1)
    }

    await mkdir(dirname(targetPath), { recursive: true })
    await writeFile(targetPath, source.markdown.endsWith('\n') ? source.markdown : `${source.markdown}\n`)
    await recordHash(freeformDir, relativePath, computeSourceHash(source.content))

    success(`Created free-form translation: ${relativePath}`)
    log(
      `${colors.dim}Edit the file, then run 'update-hash' when source changes.${colors.reset}`
    )
  } catch (err) {
    error(`Failed to initialize free-form translation: ${err.message}`)
    process.exit(1)
  }
}

/**
 * Update the hash for a free-form translation
 *
 * Usage:
 *   uniweb i18n update-hash es pages/about hero
 *   uniweb i18n update-hash es --all-stale
 */
async function runUpdateHash(siteRoot, config, args) {
  const locale = args[0]
  const allStale = args.includes('--all-stale')

  if (!locale) {
    error('Usage: uniweb i18n update-hash <locale> [path] [section-id]')
    log(
      `${colors.dim}Or: uniweb i18n update-hash <locale> --all-stale${colors.reset}`
    )
    process.exit(1)
  }

  const localesPath = join(siteRoot, config.localesDir)
  const freeformDir = join(localesPath, 'freeform', locale)

  if (!existsSync(freeformDir)) {
    error(`No free-form translations found for locale: ${locale}`)
    process.exit(1)
  }

  try {
    const siteContent = await collectSourceContent(siteRoot)

    const {
      updateHash,
      discoverFreeformTranslations,
      freeformSourceIndex,
      recordSourceHashes,
      getStaleTranslations
    } = await import('@uniweb/build/i18n')

    // The hash of each section's source, at every path the renderer reads its translation from,
    // and of each translated record's body
    const { records } = await discoverFreeformTranslations(locale, localesPath)
    const sourceHashes = {
      ...freeformSourceIndex(siteContent).sourceHashes,
      ...(await recordSourceHashes(siteRoot, records))
    }

    if (allStale) {
      // Update all stale translations
      const stale = await getStaleTranslations(freeformDir, sourceHashes)

      if (stale.length === 0) {
        log(`${colors.dim}No stale translations found.${colors.reset}`)
        return
      }

      for (const item of stale) {
        await updateHash(freeformDir, item.path, item.currentHash)
        success(`Updated hash: ${item.path}`)
      }

      log(`\nUpdated ${stale.length} translation hashes.`)
    } else {
      // Update specific translation
      const pathType = args[1]
      const sectionId = args[2]

      if (!pathType || !sectionId) {
        error('Usage: uniweb i18n update-hash <locale> <path> <section-id>')
        process.exit(1)
      }

      const relativePath = posix.normalize(`${pathType}/${sectionId}.md`)
      const currentHash = sourceHashes[relativePath]

      if (!currentHash) {
        error(`Source not found for: ${relativePath}`)
        process.exit(1)
      }

      await updateHash(freeformDir, relativePath, currentHash)
      success(`Updated hash: ${relativePath}`)
    }
  } catch (err) {
    error(`Failed to update hash: ${err.message}`)
    process.exit(1)
  }
}

/**
 * Move free-form translations when pages are reorganized
 *
 * Usage:
 *   uniweb i18n move pages/docs/setup pages/getting-started
 */
async function runMove(siteRoot, config, args) {
  const oldPath = args[0]
  const newPath = args[1]

  if (!oldPath || !newPath) {
    error('Usage: uniweb i18n move <old-path> <new-path>')
    log(
      `${colors.dim}Example: uniweb i18n move pages/docs/setup pages/getting-started${colors.reset}`
    )
    process.exit(1)
  }

  const localesPath = join(siteRoot, config.localesDir)
  const freeformPath = join(localesPath, 'freeform')

  if (!existsSync(freeformPath)) {
    log(`${colors.dim}No free-form translations found.${colors.reset}`)
    return
  }

  try {
    const { renameManifestEntries } = await import('@uniweb/build/i18n')

    // Find all locales with free-form translations
    const entries = await readdir(freeformPath, { withFileTypes: true })
    const locales = entries.filter((e) => e.isDirectory()).map((e) => e.name)

    let totalMoved = 0

    for (const locale of locales) {
      const localeDir = join(freeformPath, locale)
      const oldDir = join(localeDir, oldPath)

      if (!existsSync(oldDir)) continue

      const newDir = join(localeDir, newPath)

      // Move all files
      const files = await discoverFiles(oldDir)
      const oldPaths = []
      const newPaths = []

      for (const file of files) {
        const relOld = relative(localeDir, file)
        const relNew = relOld.replace(oldPath, newPath)
        oldPaths.push(relOld)
        newPaths.push(relNew)

        // Create target directory
        await mkdir(dirname(join(localeDir, relNew)), { recursive: true })

        // Move file
        await rename(file, join(localeDir, relNew))
        totalMoved++
      }

      // Update manifest
      if (oldPaths.length > 0) {
        await renameManifestEntries(localeDir, oldPaths, newPaths)
      }
    }

    if (totalMoved > 0) {
      success(
        `Moved ${totalMoved} translation file(s) across ${locales.length} locale(s)`
      )
    } else {
      log(`${colors.dim}No translations found at: ${oldPath}${colors.reset}`)
    }
  } catch (err) {
    error(`Failed to move translations: ${err.message}`)
    process.exit(1)
  }
}

/**
 * Rename free-form translation files
 *
 * Usage:
 *   uniweb i18n rename pages/about hero welcome
 */
async function runRename(siteRoot, config, args) {
  const path = args[0]
  const oldName = args[1]
  const newName = args[2]

  if (!path || !oldName || !newName) {
    error('Usage: uniweb i18n rename <path> <old-name> <new-name>')
    log(
      `${colors.dim}Example: uniweb i18n rename pages/about hero welcome${colors.reset}`
    )
    process.exit(1)
  }

  const localesPath = join(siteRoot, config.localesDir)
  const freeformPath = join(localesPath, 'freeform')

  if (!existsSync(freeformPath)) {
    log(`${colors.dim}No free-form translations found.${colors.reset}`)
    return
  }

  try {
    const { renameManifestEntries } = await import('@uniweb/build/i18n')

    // Find all locales with free-form translations
    const entries = await readdir(freeformPath, { withFileTypes: true })
    const locales = entries.filter((e) => e.isDirectory()).map((e) => e.name)

    let totalRenamed = 0

    for (const locale of locales) {
      const localeDir = join(freeformPath, locale)
      const oldFile = join(localeDir, path, `${oldName}.md`)
      const newFile = join(localeDir, path, `${newName}.md`)

      if (!existsSync(oldFile)) continue

      // Rename file
      await rename(oldFile, newFile)

      // Update manifest
      const oldRelPath = `${path}/${oldName}.md`
      const newRelPath = `${path}/${newName}.md`
      await renameManifestEntries(localeDir, [oldRelPath], [newRelPath])

      totalRenamed++
    }

    if (totalRenamed > 0) {
      success(`Renamed translation in ${totalRenamed} locale(s)`)
    } else {
      log(
        `${colors.dim}No translations found: ${path}/${oldName}.md${colors.reset}`
      )
    }
  } catch (err) {
    error(`Failed to rename translation: ${err.message}`)
    process.exit(1)
  }
}

/**
 * Prune orphaned free-form translations
 *
 * Usage:
 *   uniweb i18n prune --freeform [--dry-run]
 */
async function runPrune(siteRoot, config, args) {
  const freeformMode = args.includes('--freeform')
  const dryRun = args.includes('--dry-run')

  if (!freeformMode) {
    error('Usage: uniweb i18n prune --freeform [--dry-run]')
    process.exit(1)
  }

  const localesPath = join(siteRoot, config.localesDir)
  const freeformPath = join(localesPath, 'freeform')

  if (!existsSync(freeformPath)) {
    log(`${colors.dim}No free-form translations found.${colors.reset}`)
    return
  }

  log(
    `\n${colors.cyan}Pruning orphaned free-form translations${dryRun ? ' (dry run)' : ''}...${colors.reset}\n`
  )

  try {
    const siteContent = await collectSourceContent(siteRoot)

    const {
      freeformSourceIndex,
      getOrphanedTranslations,
      removeManifestEntries
    } = await import('@uniweb/build/i18n')

    // ⛔ THIS DELETES WHAT IT CALLS ORPHANED, so it judges a file exactly as the renderer
    // reads one (`freeformSourceIndex`, the build's own index): every path a section's
    // translation is read from — ⛔ until 2026-09-14 only `page-ids/<id>/…` on a page with
    // an `id`, so a route-addressed translation the page rendered was deleted — and only
    // what the content can see: never a record's translation (`records/…`), and never one
    // for a page whose sections the content does not carry. The content is the SOURCE's
    // (`collectSourceContent`), `hidden:` pages included: ⛔ read from a build until
    // 2026-10-17, which leaves those out, so their translations were deleted.
    const { validPaths, canJudge } = freeformSourceIndex(siteContent)

    // Find all locales
    const entries = await readdir(freeformPath, { withFileTypes: true })
    const locales = entries.filter((e) => e.isDirectory()).map((e) => e.name)

    let totalPruned = 0

    for (const locale of locales) {
      const localeDir = join(freeformPath, locale)

      // Get orphaned translations — those the content can judge
      const orphaned = (await getOrphanedTranslations(localeDir, validPaths)).filter((o) => canJudge(o.path))

      if (orphaned.length === 0) continue

      log(`${locale}:`)

      for (const item of orphaned) {
        log(`  ${colors.red}✗${colors.reset} ${item.path}`)

        if (!dryRun) {
          // Delete file
          const filePath = join(localeDir, item.path)
          if (existsSync(filePath)) {
            await unlink(filePath)
          }
        }

        totalPruned++
      }

      // Update manifest
      if (!dryRun && orphaned.length > 0) {
        const paths = orphaned.map((o) => o.path)
        await removeManifestEntries(localeDir, paths)
      }
    }

    if (totalPruned > 0) {
      if (dryRun) {
        log(
          `\n${colors.dim}Would remove ${totalPruned} orphaned translation(s). Run without --dry-run to delete.${colors.reset}`
        )
      } else {
        success(`\nRemoved ${totalPruned} orphaned translation(s)`)
      }
    } else {
      log(`${colors.dim}No orphaned translations found.${colors.reset}`)
    }
  } catch (err) {
    error(`Failed to prune translations: ${err.message}`)
    process.exit(1)
  }
}

/**
 * Recursively discover all files in a directory
 */
async function discoverFiles(dir) {
  const files = []

  if (!existsSync(dir)) return files

  const entries = await readdir(dir, { withFileTypes: true })

  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await discoverFiles(fullPath)))
    } else {
      files.push(fullPath)
    }
  }

  return files
}

/**
 * The words a section's type declares that the section's content doesn't hold.
 *
 * A section type's own words (a search box's placeholder, "No results") are content: the type
 * declares them with their defaults, and a section writes the block to say its own. Only what a
 * section holds is translated, so a section that leaves the block out shows the foundation's words
 * it draws on every language's page (`@uniweb/build/i18n::sectionsMissingWords`). A type declares
 * its words once for all its layouts, so a section whose layout draws none of them is listed too,
 * and needs no block. `--write` writes the defaults into each section that holds no block, as its
 * block, so they are translated with the page. A section that holds a block chose its words, so it
 * is named and left as it is.
 */
async function runWords(siteRoot, config, args) {
  const outputJson = args.includes('--json')
  const write = args.includes('--write')
  const all = args.includes('--all')
  const { sectionsMissingWords, withWords } = await import('@uniweb/build/i18n')
  const every = config.locales.length ? await sectionsMissingWords(siteRoot) : []
  // A section with no block shows each of its type's words that it draws in the foundation's
  // language. One whose block leaves words out may leave out only what it doesn't draw, which no
  // check can see.
  const found = all ? every : every.filter((item) => !item.hasBlock)
  const partial = every.length - every.filter((item) => !item.hasBlock).length
  const leavesOut = (n) =>
    `${n === 1 ? '1 block leaves' : `${n} blocks leave`} some words out, which may be words the section doesn't draw: uniweb i18n words --all`

  if (outputJson && !write) {
    log(JSON.stringify({ languages: config.locales, sections: found }, null, 2))
    return
  }
  if (!config.locales.length) {
    log(`The site is in one language (${config.defaultLocale}), so a section's own words need no translation.`)
    return
  }
  if (!found.length) {
    success(`Every section holds a block of its type's words, so they are translated with the page.`)
    if (partial) log(`${colors.dim}${leavesOut(partial)}${colors.reset}`)
    return
  }

  if (write) {
    const written = []
    const left = []
    for (const item of found) {
      if (item.hasBlock) {
        left.push({ ...item, reason: `it holds a \`${item.key}\` block of its own` })
        continue
      }
      // A block under an item's heading is the item's: a second block would leave the author's in place.
      if (item.inItem) {
        left.push({ ...item, reason: `its \`${item.key}\` block is under “${item.inItem}”, which reads it as that item's: move it above the section's first item heading` })
        continue
      }
      const file = join(siteRoot, item.file)
      const result = withWords(await readFile(file, 'utf8'), item.key, item.words)
      if (result.text) {
        await writeFile(file, result.text)
        written.push(item)
      } else {
        left.push({ ...item, reason: result.reason })
      }
    }
    if (outputJson) {
      log(JSON.stringify({ languages: config.locales, written, left }, null, 2))
      return
    }
    for (const item of written) success(`${item.file}: wrote its \`${item.key}\` block, ${item.words.length} words`)
    if (written.length) {
      log(`\n${colors.dim}They are the section's words now. Run 'uniweb i18n extract', then translate them.${colors.reset}`)
    }
    if (left.length) {
      log(`\n${colors.yellow}Left for you to check:${colors.reset}`)
      for (const item of left) log(`  ${item.file}: ${item.reason}`)
    }
    return
  }

  const names = (words) => {
    const shown = words.slice(0, 6).map((w) => w.name).join(', ')
    return words.length > 6 ? `${shown} and ${words.length - 6} more` : shown
  }
  log(`\n${colors.cyan}Words their type declares that sections don't hold${colors.reset}\n`)
  for (const item of found) {
    const what = item.hasBlock
      ? `its \`${item.key}\` block leaves out ${item.words.length}`
      : item.inItem
        ? `its \`${item.key}\` block is under “${item.inItem}”, so it is that item's, and the section reads none of it`
        : `no \`${item.key}\` block`
    log(`  ${item.file} ${colors.dim}(${item.type})${colors.reset} — ${what}: ${names(item.words)}`)
  }
  const bare = found.filter((item) => !item.hasBlock && !item.inItem).length
  const misplaced = found.filter((item) => item.inItem).length
  log(
    `\nA section shows each of these in the foundation's language on every page, ${config.locales.join(', ')} included, if it draws it.`
  )
  if (misplaced) {
    log(`${colors.dim}A block after an item's heading is that item's: move it above the section's first item heading, where the section reads it as its own.${colors.reset}`)
  }
  if (bare) {
    log(`${colors.dim}uniweb i18n words --write writes the ${bare === 1 ? 'missing block' : `${bare} missing blocks`}, with the words the type declares.${colors.reset}`)
  }
  if (found.length > bare) {
    log(`${colors.dim}A block that leaves words out is its author's choice: add a word to it if the section draws it.${colors.reset}`)
  } else if (partial) {
    log(`${colors.dim}${leavesOut(partial)}${colors.reset}`)
  }
}

/**
 * One line when sections show their type's own words in the foundation's language, for `extract`
 * and `status`: what `uniweb i18n words` lists.
 */
async function noteMissingWords(siteRoot, config) {
  if (!config.locales.length) return
  try {
    const { sectionsMissingWords } = await import('@uniweb/build/i18n')
    // A type may declare its words in several blocks, one for each screen of an app say, so a section
    // is counted once however many it lacks.
    const bare = new Set((await sectionsMissingWords(siteRoot)).filter((item) => !item.hasBlock).map((item) => item.file)).size
    if (bare) {
      log(`\n${colors.yellow}⚠${colors.reset} ${bare} section${bare === 1 ? ' lacks' : 's lack'} words ${bare === 1 ? 'its' : 'their'} type declares, so any ${bare === 1 ? 'it draws' : 'they draw'} show in the foundation's language on every page: uniweb i18n words`)
    }
  } catch {
    // a foundation that doesn't read is reported by the commands that build it
  }
}

/**
 * One line for `extract` when the site names a registered foundation whose section types this project
 * hasn't read. A push or a pull reads them, through the site, so a site never pushed has none, nor does
 * one that names another version since. What is text in a data block is then told by its fields' names
 * alone, which leaves out a label called `email` or `status`, and a page in another language shows it
 * untranslated with nothing to say why.
 */
async function noteUnreadSectionTypes(siteRoot, siteContent) {
  const { foundation } = siteContent.config ?? {}
  const [{ parseCatalogRef }, { foundationSections }] = await Promise.all([import('@uniweb/build/uwx'), import('@uniweb/build/site')])
  if (!parseCatalogRef(foundation) || !JSON.stringify(siteContent).includes('"type":"dataBlock"')) return
  if (await foundationSections(siteRoot)) return
  log(`\n${colors.yellow}⚠${colors.reset} The section types of ${foundation} haven't been read here yet, so a label named like a code, such as \`email\` or \`status\`, may be left out. \`uniweb push\` reads them: push, then run this again.`)
}

/**
 * Show help for i18n commands
 */
function showHelp() {
  log(`
${colors.cyan}${colors.bright}Uniweb i18n${colors.reset}

Site content internationalization commands.

${colors.bright}Usage:${colors.reset}
  uniweb i18n [command] [options]

${colors.bright}Commands:${colors.reset}
  ${colors.dim}# Hash-based (granular) translation${colors.reset}
  extract      Extract/update translatable strings (default if no command given)
  generate     Generate starter locale files from manifest keys
  status       Show translation coverage per locale
  audit        Find stale translations (no longer in manifest) and missing ones
  words        Sections that leave out their type's own words, which then stay in the source language

  ${colors.dim}# Free-form (complete replacement) translation${colors.reset}
  init-freeform <locale> <path> <id>   Create free-form translation from source
  update-hash <locale> [<path> <id>]   Update hash after reviewing source changes
  move <old-path> <new-path>           Move translations when pages reorganize
  rename <path> <old-id> <new-id>      Rename translation file
  prune --freeform                     Remove orphaned free-form translations

${colors.bright}Options:${colors.reset}
  -t, --target <path>  Site directory (auto-detected if not specified)
  --verbose            Show detailed output
  --dry-run            (extract/prune) Preview changes without writing files
  --empty              (generate) Use empty strings instead of source text
  --force              (generate) Overwrite existing locale files entirely
  --clean              (audit) Remove stale entries from locale files
  --missing            (status) List all missing strings instead of summary
  --freeform           (status/prune) Include free-form translation status
  --json               (status) Output as JSON for translation tools
  --by-page            (status --missing) Group missing strings by page
  --records-only   (extract/generate/status/audit) Process only records
  --no-records     (extract/status/audit) Skip records (pages only)
  --all-stale          (update-hash) Update all stale translations at once
  --write              (words) Write the type's words into each section that holds no block
  --all                (words) Also list a section whose block leaves some of its type's words out

${colors.bright}Configuration:${colors.reset}
  Optional site.yml settings:

    languages: [es, fr]           # Languages to build (default: all available)

    i18n:
      localesDir: locales          # Directory for translation files (default: locales)

  By default, all *.json files in locales/ are treated as translation targets.

${colors.bright}Workflow:${colors.reset}
  1. Extract strings:           uniweb i18n extract
  2. Generate locale files:     uniweb i18n generate es fr
  3. Translate locale files:    Edit locales/es.json, locales/fr.json, etc.
  4. Build with translations:   uniweb build (generates locale-specific output)

${colors.bright}File Structure:${colors.reset}
  locales/
    manifest.json     Auto-generated: source strings + hashes + contexts
    es.json           Translations for Spanish (hash-based)
    fr.json           Translations for French (hash-based)
    _memory.json      Optional: translation memory for reuse
    freeform/         Free-form translations (complete content replacement)
      es/
        .manifest.json       Staleness tracking
        pages/about/hero.md  Translated content for /about page, hero section
        page-ids/install/intro.md  Translated content by page ID
        records/article/getting-started.md

${colors.bright}Examples:${colors.reset}
  ${colors.dim}# Hash-based workflow${colors.reset}
  uniweb i18n extract                     # Extract all translatable strings
  uniweb i18n extract --dry-run           # Preview without writing
  uniweb i18n extract --verbose           # Show extracted strings
  uniweb i18n extract --no-records    # Pages only (skip records)
  uniweb i18n generate es fr              # Create starter files for Spanish and French
  uniweb i18n generate --empty            # Create files with empty values (for translators)
  uniweb i18n generate --force            # Overwrite existing locale files
  uniweb i18n status                      # Show coverage for all locales
  uniweb i18n status es                   # Show coverage for Spanish only
  uniweb i18n status es --missing --json  # Export missing for AI translation
  uniweb i18n audit                       # Find stale and missing translations
  uniweb i18n audit --clean               # Remove stale entries
  uniweb i18n words                       # Sections showing their type's words untranslated
  uniweb i18n words --write               # Write those words into the sections, to translate

  ${colors.dim}# Free-form workflow (complete section replacement)${colors.reset}
  uniweb i18n init-freeform es pages/about hero
  uniweb i18n init-freeform es page-ids/installation intro
  uniweb i18n init-freeform es records/article getting-started
  uniweb i18n status --freeform    # Show free-form translation status
  uniweb i18n update-hash es --all-stale  # Update hashes after review
  uniweb i18n move pages/docs/setup pages/getting-started
  uniweb i18n prune --freeform --dry-run  # Preview orphan cleanup
  uniweb i18n --target site        # Specify site directory explicitly

${colors.bright}Aliases:${colors.reset}
  sync → extract   (backward-compatible)
  init → generate  (backward-compatible)

${colors.bright}Notes:${colors.reset}
  Run from a site directory to operate on that site.
  Run from workspace root to auto-detect sites (prompts if multiple).
`)
}

export default i18n

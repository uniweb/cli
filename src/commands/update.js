/**
 * uniweb update — Reconcile a Uniweb workspace's state with the CLI that's
 * running this command. One job, two convergence steps:
 *
 *   1. Align workspace `@uniweb/*` + `uniweb` deps, and beside `@uniweb/build`
 *      the tools it runs on (Vite, its plugins, Tailwind), to this CLI's
 *      bundled version matrix (`utils/dep-survey.js`) — only deps that *lag*
 *      the matrix are touched; deps that are *ahead* are left alone (no
 *      downgrades) — then run `<pm> install`, and move every `@uniweb/*`
 *      package the lockfile holds to the newest version its range allows,
 *      the ones the project reaches only through another included
 *      (`liftUniwebPackages`, `utils/lockfile-uniweb.js`).
 *   2. Refresh AGENTS.md from this CLI's bundled partial.
 *
 * Why those two belong together: AGENTS.md is regenerated from the CLI's
 * *current* partials and stamped with `cliVersion`. Refreshing it while
 * the installed `@uniweb/*` packages still lag the CLI silently produces a
 * doc that documents features the installed code doesn't have. So step 2
 * refuses to run unless step 1 actually completed (deps aligned *and*
 * installed). `--allow-mismatch` overrides the declared-deps half of that
 * gate; nothing overrides "you skipped the install" — run the install and
 * re-run `update`.
 *
 * What this command does NOT do: update the CLI itself. A globally
 * installed `uniweb` is updated through its package manager
 * (`npm i -g uniweb@latest`, `pnpm add -g uniweb@latest`, …); the version
 * notification machinery (`utils/update-check.js`, `uniweb --version`)
 * surfaces when that's needed. To reconcile a project against the *latest*
 * release without touching a global install, run `npx uniweb@latest
 * update` — npx fetches the latest CLI, which carries its own matrix.
 *
 * Flags:
 *   --agents-only       Only refresh AGENTS.md (skip the deps step).
 *   --deps-only         Only align deps (skip the AGENTS.md step).
 *   --no-agents         Skip the AGENTS.md step.
 *   --no-deps           Skip the deps-alignment step.
 *   --dry-run           Print survey + would-be writes; no mutations.
 *   --verbose           List every surveyed dep, including aligned ones
 *                       (the default collapses those to a count).
 *   --allow-mismatch    Refresh AGENTS.md even if declared deps lag.
 *   --yes               Don't prompt — apply edits and run the install.
 *   --non-interactive   Auto-detected; prints the plan, never mutates
 *                       (combine with --yes to apply non-interactively).
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import prompts from 'prompts'

import { findUniwebWorkspace, getWorkspacePackages } from '../utils/workspace.js'
import {
  lockedUniwebPackages,
  liftCommand,
  liftMoves,
  installBehindLockfile,
  heldBack,
  publishedVersions
} from '../utils/lockfile-uniweb.js'
import {
  readAgentsVersion,
  refreshAgentsContent,
  PROJECT_NOTES_START,
  PROJECT_NOTES_END
} from '../utils/agents-stamp.js'
import { getCliVersion, TOOL_VERSIONS } from '../versions.js'
import { isNonInteractive } from '../utils/interactive.js'
import {
  detectWorkspacePm,
  installCmd,
  installAfterEditCmd,
  pmToInstall,
  detectGlobalCliPm,
  globalCliUpdateCmd
} from '../utils/pm.js'
import { writeJsonPreservingStyle } from '../utils/json-file.js'
import { surveyWorkspaceDeps, compareSemver } from '../utils/dep-survey.js'
import { getLatestVersion } from '../utils/update-check.js'

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m'
}

const success = (msg) => console.log(`${colors.green}✓${colors.reset} ${msg}`)
const warn = (msg) => console.log(`${colors.yellow}⚠${colors.reset} ${msg}`)
const error = (msg) => console.log(`${colors.red}✗${colors.reset} ${msg}`)
const info = (msg) => console.log(`${colors.cyan}ℹ${colors.reset} ${msg}`)
const log = console.log

/**
 * Detect whether this CLI is running from a global install — when global,
 * process.argv[1] points outside any node_modules. Mirrors
 * index.js::isGlobalInstall.
 */
function isGlobalInstall() {
  const scriptPath = process.argv[1]
  if (!scriptPath) return false
  return (
    !scriptPath.split('/').includes('node_modules') &&
    !scriptPath.split('\\').includes('node_modules')
  )
}

/**
 * Detect whether this CLI was launched via `npx uniweb …` (or `npm exec`).
 * npx materializes the package under `…/_npx/<hash>/node_modules/uniweb/…`,
 * which `isGlobalInstall()` can't distinguish from a real project-local
 * dependency (both contain `node_modules`).
 */
function isNpxInvocation() {
  const p = (process.argv[1] || '').replace(/\\/g, '/')
  return p.includes('/_npx/')
}

/**
 * Trailing advisory: a newer CLI exists, and this run could not have used it.
 *
 * Placed AFTER the work, not before, because it is a what-to-do-next — the
 * same reason update-check calls its post-command notice the 'soft' tone.
 * It also has to be the last thing on screen when it fires: a run that ends
 * on `✓ deps aligned` + `✓ AGENTS.md up to date` reads as "all good", and
 * those ticks are measured against THIS CLI's matrix. True, and beside the
 * point, when the CLI itself is two releases back.
 *
 * The remedy is per-provenance because the wrong one is useless advice:
 *   - project-local — the version is pinned by the project's package.json,
 *     so a global install is irrelevant. `npx uniweb@latest update` both
 *     aligns the deps AND rewrites that pin, so it is self-healing; say so,
 *     or the reader assumes they'll be back here next release.
 *   - global — updating the global install is the durable fix.
 *   - npx — skipped entirely. The version was chosen explicitly on the
 *     command line, and the lead-in already named it.
 *
 * Exported for tests: this notice must fire when behind and stay silent
 * when current, and it's the half of the command that had no coverage.
 *
 * @returns {boolean} true if a notice was printed.
 */
export function printStaleCliNotice({
  cliVersion,
  latest,
  isNpx,
  isGlobal,
  globalPm
}) {
  if (isNpx) return false
  if (!latest || compareSemver(latest, cliVersion) <= 0) return false

  log('')
  log(
    `${colors.yellow}⚠${colors.reset}  ${colors.bright}A newer uniweb is available:${colors.reset} ${colors.dim}v${cliVersion}${colors.reset} → ${colors.cyan}v${latest}${colors.reset}`
  )
  if (isGlobal) {
    log(
      `${colors.dim}This run aligned the project to v${cliVersion}'s matrix. To update the CLI:${colors.reset} ${colors.cyan}${globalCliUpdateCmd(globalPm)}${colors.reset}`
    )
    log(
      `${colors.dim}Or align to the latest release without a global install:${colors.reset} ${colors.cyan}npx uniweb@latest update${colors.reset}`
    )
  } else {
    log(
      `${colors.dim}This run aligned the project to v${cliVersion}'s matrix — the version your project pins.${colors.reset}`
    )
    log(
      `${colors.dim}To move to v${latest}:${colors.reset} ${colors.cyan}npx uniweb@latest update${colors.reset} ${colors.dim}(updates the pin too).${colors.reset}`
    )
  }
  log('')
  return true
}

/** `pnpm dedupe` or `npm update <14 @uniweb packages>`: the lift's command, short enough to read in a log. */
function liftCommandShort(pm, count) {
  const names = `<${count} @uniweb package${count === 1 ? '' : 's'}>`
  return pm === 'pnpm' ? 'pnpm dedupe' : `npm update ${names}`
}

/** The workspace's package.json files as they are now: the root's and each workspace package's. */
async function workspaceManifests(workspaceDir) {
  const dirs = ['', ...(await getWorkspacePackages(workspaceDir))]
  const manifests = []
  for (const relDir of dirs) {
    const path = join(relDir ? join(workspaceDir, relDir) : workspaceDir, 'package.json')
    if (existsSync(path)) manifests.push({ path, text: readFileSync(path, 'utf8') })
  }
  return manifests
}

/**
 * After the install, move every @uniweb package the lockfile holds to the newest version its range
 * allows, wherever the workspace holds it, and keep the package.json files as this command aligned
 * them. `utils/lockfile-uniweb.js` says why: without it, a patch to a package the project reaches
 * only through another never arrives in an existing project.
 *
 * Never fatal. The alignment and its install have happened, so a failure says how to finish.
 *
 * @param {string} workspaceDir
 * @param {'pnpm'|'npm'|'yarn'} pm
 * @param {Array<{ name: string, from: string[], to: string }>} [held] - what the registry says the
 *   lockfile holds back, when the caller asked it already
 */
async function liftUniwebPackages(workspaceDir, pm, held) {
  if (pm === 'yarn') {
    log(
      `${colors.dim}A package reached only through another stays as yarn locked it: ${colors.reset}${colors.cyan}yarn up -R '@uniweb/*'${colors.reset}${colors.dim} (berry) or ${colors.reset}${colors.cyan}yarn upgrade${colors.reset}${colors.dim} (classic) moves it.${colors.reset}`
    )
    log('')
    return
  }
  const before = lockedUniwebPackages(workspaceDir, pm)
  const names = before ? [...before.keys()] : []
  const cmd = liftCommand(pm, names)
  if (!cmd) return
  const published = await publishedVersions(names, workspaceDir)
  held ??= heldBack(before, published)

  const manifests = await workspaceManifests(workspaceDir)
  info(
    `Moving each @uniweb package the lockfile holds to the newest its range allows: ${colors.cyan}${liftCommandShort(pm, names.length)}${colors.reset}`
  )

  // A version no install brought, a patch behind a range that didn't move, is one dedupe can't drop
  // the older copy for until something installs it: the workspace's root takes it as its own for one
  // install. Its package.json goes back below, with the other files a package manager rewrote.
  if (pm === 'pnpm' && held.length) {
    const root = manifests.find(({ path }) => path === join(workspaceDir, 'package.json'))
    const pkg = root ? JSON.parse(root.text) : null
    const declared = (name) =>
      ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some((field) => pkg?.[field]?.[name])
    const bring = held.filter(({ name }) => !declared(name))
    if (pkg && bring.length) {
      pkg.devDependencies = { ...pkg.devDependencies, ...Object.fromEntries(bring.map(({ name, to }) => [name, to])) }
      writeJsonPreservingStyle(root.path, pkg, root.text)
      const install = installAfterEditCmd(pm)
      const brought = await runCommand(install, workspaceDir)
      if (brought !== 0) {
        writeFileSync(root.path, root.text)
        warn(
          `Installing ${bring.map(({ name, to }) => `${name}@${to}`).join(', ')} failed (exit ${brought}), so the lockfile keeps the versions it held.`
        )
      }
    }
  }

  const code = await runCommand(cmd, workspaceDir)
  if (code !== 0) {
    warn(
      `That failed (exit ${code}). The aligned versions are installed; to move the rest, run ${colors.cyan}${cmd}${colors.reset}`
    )
    log('')
    return
  }

  // A package manager may write a newer version into a range a package.json declares. Put the ranges
  // back as this command aligned them, and install again, which keeps the newer version: it meets the
  // range. (`pnpm dedupe` writes none.)
  const rewritten = manifests.filter(({ path, text }) => readFileSync(path, 'utf8') !== text)
  if (rewritten.length) {
    for (const { path, text } of rewritten) writeFileSync(path, text)
    const resync = installAfterEditCmd(pm)
    const again = await runCommand(resync, workspaceDir)
    if (again !== 0) {
      warn(
        `Putting the aligned ranges back, ${colors.cyan}${resync}${colors.reset} failed (exit ${again}). Run it again to finish.`
      )
      log('')
      return
    }
  }

  const after = lockedUniwebPackages(workspaceDir, pm)
  const moves = after ? liftMoves(before, after) : []
  const stays = after ? heldBack(after, published) : []
  const unasked = names.filter((name) => !published.has(name))
  if (moves.length) {
    success(
      `Moved ${moves.length} @uniweb package${moves.length === 1 ? '' : 's'} to the newest ${moves.length === 1 ? 'its range allows' : 'their ranges allow'}:`
    )
    for (const { name, from, to } of moves) {
      log(`  ${name}  ${colors.dim}${from.join(', ') || 'none'} →${colors.reset} ${to.join(', ') || 'none'}`)
    }
  } else if (!stays.length && !unasked.length) {
    success('Every @uniweb package was already the newest its range allows.')
  }
  for (const { name, from, to } of stays) {
    warn(`${name} stays at ${from.join(', ')}, though ${to} is published: a package in the workspace may ask for exactly that version.`)
  }
  if (unasked.length) {
    log(
      `${colors.dim}The registry didn't answer for ${unasked.length} package${unasked.length === 1 ? '' : 's'} (${unasked.join(', ')}), so a newer patch of ${unasked.length === 1 ? 'it' : 'them'} may be published: run ${colors.reset}${colors.cyan}uniweb update${colors.reset}${colors.dim} again online.${colors.reset}`
    )
  }
  log('')
}

/**
 * Move the @uniweb packages the lockfile holds older than their ranges allow, when the declared
 * versions are aligned: a patch released since the project last updated, behind a range that didn't
 * move, which a new project would resolve. Say which, then move them as the rest of this command
 * installs, `--yes` moving them, a run with no terminal saying how, and otherwise asking.
 */
async function liftWhenHeld({ installPm, workspaceDir, hasYes, nonInteractive, dryRun }) {
  if (installPm === 'yarn') return
  const locked = lockedUniwebPackages(workspaceDir, installPm)
  if (!locked?.size) return
  const held = heldBack(locked, await publishedVersions([...locked.keys()], workspaceDir))
  if (!held.length) return
  warn('The lockfile holds @uniweb packages older than their ranges allow:')
  for (const { name, from, to } of held) log(`  ${name}  ${colors.dim}${from.join(', ')} →${colors.reset} ${to}`)
  if (dryRun) {
    log(`${colors.dim}Dry-run: would move them.${colors.reset}`)
    log('')
    return
  }
  let go = hasYes
  if (!go && nonInteractive) {
    info(`${colors.dim}Non-interactive — to move them, re-run with${colors.reset} ${colors.cyan}--yes${colors.reset}`)
    log('')
    return
  }
  if (!go) {
    const answer = await prompts({ type: 'confirm', name: 'go', message: 'Move them now?', initial: true })
    go = !!answer.go
  }
  log('')
  if (go) await liftUniwebPackages(workspaceDir, installPm, held)
}

/**
 * Bring node_modules to what the lockfile holds, when the declared versions are aligned and the
 * install is not: say which packages differ, then install as the rest of this command does, `--yes`
 * running it, a run with no terminal printing it, and otherwise asking.
 *
 * @returns {Promise<boolean>} whether the install ran and succeeded
 */
async function installToTheLockfile({ behind, installPm, workspaceDir, hasYes, nonInteractive, dryRun }) {
  const cmd = installCmd(installPm)
  warn("What node_modules holds isn't what the lockfile holds:")
  for (const { name, locked, installed } of behind.slice(0, 8)) {
    log(`  ${name}  ${installed.join(', ') || 'not installed'} → ${locked.join(', ') || 'not in the lockfile'}`)
  }
  if (behind.length > 8) log(`  … and ${behind.length - 8} more`)
  log(`${colors.dim}A pull that brings a teammate's update moves the lockfile and leaves node_modules as it was.${colors.reset}`)
  if (dryRun) {
    log(`${colors.dim}Dry-run: would run${colors.reset} ${colors.cyan}${cmd}${colors.reset}`)
    return false
  }
  let go = hasYes
  if (!go && nonInteractive) {
    info(`${colors.dim}Non-interactive — run the install yourself:${colors.reset} ${colors.cyan}${cmd}${colors.reset}`)
    return false
  }
  if (!go) {
    const answer = await prompts({ type: 'confirm', name: 'go', message: `Run \`${cmd}\` now?`, initial: true })
    go = !!answer.go
  }
  if (!go) {
    log(`${colors.dim}Skipped install; run${colors.reset} ${colors.cyan}${cmd}${colors.reset} ${colors.dim}to bring node_modules to the lockfile.${colors.reset}`)
    return false
  }
  const code = await runCommand(cmd, workspaceDir)
  if (code !== 0) {
    error(`Install failed (exit ${code}).`)
    log(`${colors.dim}To retry:${colors.reset} ${colors.cyan}${cmd}${colors.reset}`)
    process.exit(code)
  }
  success('Install complete: node_modules holds what the lockfile does.')
  return true
}

/** Run a shell command, inheriting stdio. Resolves with the exit code. */
function runCommand(cmd, cwd) {
  return new Promise((resolve) => {
    const [bin, ...rest] = cmd.split(' ')
    const child = spawn(bin, rest, { stdio: 'inherit', cwd })
    child.on('close', (code) => resolve(code ?? 0))
    child.on('error', () => resolve(1))
  })
}

/**
 * Print the survey report grouped by package directory.
 *
 * Only rows that need attention get a line. An aligned dep renders as
 * `0.9.37 → 0.9.37  aligned` — an identity mapping that says nothing, and
 * on a typical workspace there are six of them. That is the whole screen
 * on the command's most common outcome (a no-op), and it buries the one
 * line that isn't noise. Aligned deps collapse to a count instead.
 *
 * `--verbose` restores the full table for anyone auditing the matrix.
 *
 * Exported for tests: the collapse is the point of the function, and a
 * regression here is invisible — the command still works, it just stops
 * being readable.
 */
export function printSurvey(
  report,
  cliVersion,
  agentsVersion,
  { verbose = false } = {}
) {
  log('')
  log(`${colors.bright}uniweb CLI:${colors.reset}             v${cliVersion}`)
  log(
    `${colors.bright}AGENTS.md stamp:${colors.reset}        ${agentsVersion ? 'v' + agentsVersion : colors.dim + '(none)' + colors.reset}`
  )
  log('')

  if (report.rows.length === 0) {
    log(
      `${colors.dim}No @uniweb/* deps found in workspace package.json files.${colors.reset}`
    )
    log('')
    return
  }

  const needsAttention = report.rows.filter((r) => r.status !== 'aligned')
  const shown = verbose ? report.rows : needsAttention
  const alignedCount = report.rows.length - needsAttention.length

  // Everything aligned and not auditing: step 1's success line says so in
  // one sentence. A header over an empty table is worse than no header.
  if (shown.length === 0) return

  const byDir = {}
  for (const row of shown) {
    if (!byDir[row.relDir]) byDir[row.relDir] = []
    byDir[row.relDir].push(row)
  }

  log(`${colors.bright}Workspace deps (declared):${colors.reset}`)
  for (const [dir, dirRows] of Object.entries(byDir)) {
    log(`  ${colors.dim}${dir}/${colors.reset}`)
    const maxName = Math.max(...dirRows.map((r) => r.name.length))
    for (const row of dirRows) {
      const padding = ' '.repeat(maxName - row.name.length)
      let icon, statusText
      if (row.status === 'aligned') {
        icon = `${colors.green}✓${colors.reset}`
        statusText = `${colors.dim}aligned${colors.reset}`
      } else if (row.status === 'behind') {
        icon = `${colors.yellow}✗${colors.reset}`
        // ⛔ `behind` alone was the whole message, in one colour, for every
        // distance. The minor slot is where our breaking changes live, in 1.x as in
        // 0.x (`publish.js` derives it from a breaking marker and nothing else), so
        // `^0.14.1 → ^0.16.0` is two releases a consumer must act on and
        // `^0.15.0 → ^0.15.2` is not — and the table said the same thing about
        // both. Naming the class is the difference between a list and a signal.
        statusText = row.breaking
          ? `${colors.red}${row.bump} · BREAKING${colors.reset}`
          : `${colors.yellow}${row.bump}${colors.reset}`
      } else {
        icon = `${colors.cyan}↑${colors.reset}`
        statusText = `${colors.cyan}ahead of CLI${colors.reset}`
      }
      log(
        `    ${icon} ${row.name}${padding}  ${row.current.padEnd(10)} → ${row.target.padEnd(10)}  ${statusText}`
      )
    }
  }
  if (!verbose && alignedCount > 0) {
    log(
      `  ${colors.dim}(${alignedCount} other${alignedCount === 1 ? '' : 's'} already aligned — ${colors.reset}${colors.cyan}--verbose${colors.reset}${colors.dim} to list)${colors.reset}`
    )
  }

  // ⭐ **A summary, because the table scrolls and `--yes` does not stop.** The
  // per-row label above is invisible to the case that matters most: a CI or an
  // agent running `update --yes`, where nobody reads a table and the only
  // artifact is a log. This block names the packages, so "what did that
  // upgrade cross?" is answerable afterwards from the log alone.
  //
  // ⚖️ It reports; it does not gate. Crossing a minor IS the ordinary way
  // to take a Uniweb update — gating it would gate nearly every real upgrade
  // and make the verb useless. The decision stays the operator's; what changed
  // is that they can now make it knowingly.
  const breakingRows = report.rows.filter((r) => r.breaking)
  if (breakingRows.length > 0) {
    const names = [...new Set(breakingRows.map((r) => r.name))]
    log('')
    log(
      `${colors.red}⚠${colors.reset}  ${colors.bright}${names.length} package${names.length === 1 ? '' : 's'} cross${names.length === 1 ? 'es' : ''} a breaking boundary:${colors.reset}`
    )
    for (const name of names) {
      const r = breakingRows.find((x) => x.name === name)
      log(`     ${colors.red}${name}${colors.reset}  ${r.current} → ${r.target}  ${colors.dim}(${r.bump})${colors.reset}`)
    }
    // ⛔ The second line said "Read their changelogs before shipping" until 2026-10-13,
    // when most packages kept none.
    if (names.some((name) => !(name in TOOL_VERSIONS))) {
      log(
        `   ${colors.dim}A minor version is where Uniweb's breaking changes go (a major is rarer still),${colors.reset}`
      )
      log(
        `   ${colors.dim}so these are releases you may need to act on: build and check before shipping.${colors.reset}`
      )
    }
    if (names.includes('vite')) {
      log(
        `   ${colors.dim}Vite and its plugins move with @uniweb/build, which needs them. If a vite.config.js here adds${colors.reset}`
      )
      log(
        `   ${colors.dim}plugins or build options of your own, check them against${colors.reset} ${colors.cyan}https://vite.dev/guide/migration${colors.reset}`
      )
    }
  }
  log('')
}

/**
 * Apply the CLI's matrix to workspace package.json files — but only to
 * deps that *lag* the matrix (survey status `behind`). Deps that are
 * `ahead` are left alone: `update` never downgrades. Indentation and the
 * trailing newline of each file are preserved (a one-key bump shouldn't
 * reflow the whole file). Returns the list of paths that actually changed.
 */
function applyDepUpdates(workspaceDir, surveyRows, dryRun) {
  const behind = surveyRows.filter((r) => r.status === 'behind')
  const byDir = {}
  for (const row of behind) {
    const dir = row.relDir === '(root)' ? '' : row.relDir
    if (!byDir[dir]) byDir[dir] = []
    byDir[dir].push(row)
  }

  const edited = []
  for (const [relDir, dirRows] of Object.entries(byDir)) {
    const pkgDir = relDir ? join(workspaceDir, relDir) : workspaceDir
    const pkgPath = join(pkgDir, 'package.json')
    if (!existsSync(pkgPath)) continue
    const original = readFileSync(pkgPath, 'utf8')
    let pkg
    try {
      pkg = JSON.parse(original)
    } catch {
      continue
    }

    let changed = false
    for (const row of dirRows) {
      const section = pkg[row.section]
      if (
        section &&
        section[row.name] !== undefined &&
        section[row.name] !== row.target
      ) {
        section[row.name] = row.target
        changed = true
      }
    }

    if (changed) {
      edited.push(pkgPath)
      if (!dryRun) writeJsonPreservingStyle(pkgPath, pkg, original)
    }
  }

  return edited
}

function relativize(path, root) {
  return path.startsWith(root) ? path.slice(root.length + 1) : path
}

export async function update(args = []) {
  const agentsOnly = args.includes('--agents-only')
  const depsOnly = args.includes('--deps-only')
  const skipAgents = args.includes('--no-agents') || depsOnly
  const skipDeps = args.includes('--no-deps') || agentsOnly
  // The flag that kept the deps step from running — what the AGENTS.md step's hint names.
  const depsSkippedBy = agentsOnly ? '--agents-only' : skipDeps ? '--no-deps' : null
  const dryRun = args.includes('--dry-run')
  const allowMismatch = args.includes('--allow-mismatch')
  const verbose = args.includes('--verbose')
  const hasYes = args.includes('--yes')
  const nonInteractive = isNonInteractive(args)
  const isGlobal = isGlobalInstall()
  const isNpx = isNpxInvocation()
  const workspaceDir = findUniwebWorkspace(process.cwd())
  const inProject = !!workspaceDir
  const cliVersion = getCliVersion()

  if ((agentsOnly || depsOnly) && !inProject) {
    error(
      `${agentsOnly ? '--agents-only' : '--deps-only'} requires a Uniweb project (no \`uniweb\` dep in the workspace root).`
    )
    log(
      `${colors.dim}Run this command from inside a project created by${colors.reset} ${colors.cyan}uniweb create${colors.reset}${colors.dim}.${colors.reset}`
    )
    process.exit(1)
  }

  // ── Survey first (always, when in a Uniweb project) ──────────────
  let survey = null
  let agentsVersion = null
  if (inProject) {
    survey = await surveyWorkspaceDeps(workspaceDir)
    agentsVersion = readAgentsVersion(join(workspaceDir, 'AGENTS.md'))
    printSurvey(survey, cliVersion, agentsVersion, { verbose })
  }

  // ── This command reconciles the *project*, not the CLI ───────────
  // Which CLI is running is a lead-in — it belongs before the work. Whether
  // that CLI is STALE is a what-to-do-next, and it is printed after the work
  // by printStaleCliNotice() so it lands last instead of under two green
  // ticks. The lookup happens here because the check must run on every
  // provenance, not just a global install.
  //
  // Why the project-local path needs it MORE than the global one: a global
  // CLI also gets the general notifier in index.js, but that is gated on
  // `if (global)` — so a project-local run gets no staleness signal from
  // anywhere. That is exactly the case where the user cannot work it out
  // themselves, because the project pins the version. It was the quiet path
  // and it should have been the loud one.
  let installPm = inProject ? detectWorkspacePm(workspaceDir) : null
  const globalPm = isGlobal ? detectGlobalCliPm() : null
  // Non-TTY reads cache only: scripted runs stay fast and offline-safe, the
  // same convention `--version` follows in index.js. Skipped entirely when
  // there is nothing to reconcile — the notice is never reached from those
  // paths, and looking it up anyway would spend a network call on nothing.
  const latestCli =
    isNpx || !inProject
      ? null
      : await getLatestVersion({ allowNetwork: !!process.stdout.isTTY })

  if (isNpx) {
    log(
      `${colors.dim}Running${colors.reset} ${colors.cyan}uniweb@${cliVersion}${colors.reset} ${colors.dim}via npx — aligning this project to v${cliVersion}'s matrix.${colors.reset}`
    )
    log(
      `${colors.dim}(To install the CLI:${colors.reset} ${colors.cyan}npm i -g uniweb${colors.reset}${colors.dim}.)${colors.reset}`
    )
    log('')
  } else if (!isGlobal) {
    // Project-local copy (lives in this project's node_modules).
    log(
      `${colors.dim}Running the project-local CLI (v${cliVersion}) — pinned by your project's${colors.reset} ${colors.cyan}package.json${colors.reset}${colors.dim}.${colors.reset}`
    )
    log('')
  }

  if (!inProject) {
    log(
      `${colors.dim}Not inside a Uniweb project — nothing to reconcile.${colors.reset}`
    )
    log(
      `${colors.dim}Run this from a project created by${colors.reset} ${colors.cyan}uniweb create${colors.reset}${colors.dim}.${colors.reset}`
    )
    log('')
    return
  }

  // ── Step 1: Deps alignment ───────────────────────────────────────
  let depsEdited = false // package.json files were rewritten
  let installRan = false // `<pm> install` ran and succeeded
  let editedPaths = []

  if (!skipDeps && survey) {
    if (!survey.anyDrift) {
      // The count carries the work the collapsed table no longer shows.
      success(
        `Workspace deps are aligned with the CLI (${survey.rows.length} checked).`
      )
      if (survey.anyAhead) {
        log(
          `${colors.dim}(Some deps are ahead of the CLI's bundled matrix — left untouched.)${colors.reset}`
        )
      }
      if (!existsSync(join(workspaceDir, 'node_modules'))) {
        warn(
          `No ${colors.bright}node_modules${colors.reset} in the workspace — run ${colors.cyan}${installCmd(installPm || pmToInstall(workspaceDir))}${colors.reset} to install.`
        )
      } else {
        // ⭐ ALIGNED IS WHAT THE PROJECT DECLARES; WHAT IS INSTALLED CAN BE OTHER. A `git pull` that
        // brings a teammate's update moves package.json and the lockfile and leaves node_modules, so
        // the project goes on running the CLI it had (`installBehindLockfile`). ⛔ Until 2026-11-13 this
        // said "aligned" and installed nothing: a teammate told to pull and run `update` kept the old
        // CLI, and its pull and push went on behaving as the old ones did.
        const behind = installPm ? installBehindLockfile(workspaceDir, installPm) : null
        if (behind?.length) {
          installRan = await installToTheLockfile({ behind, installPm, workspaceDir, hasYes, nonInteractive, dryRun })
        }
        // A patch released since the project's last update, behind a range that didn't move, is
        // something aligned versions say nothing about, so the registry is asked here too.
        if (installPm && (!behind?.length || installRan)) {
          await liftWhenHeld({ installPm, workspaceDir, hasYes, nonInteractive, dryRun })
        }
      }
      log('')
    } else {
      log(
        `${colors.yellow}⚠${colors.reset}  Some workspace deps lag the CLI's bundled matrix.`
      )
      log('')

      // Decide whether to write the package.json edits.
      let proceed
      if (dryRun) {
        proceed = false
      } else if (hasYes) {
        proceed = true
      } else if (nonInteractive) {
        proceed = false
        info(
          `${colors.dim}Non-interactive — printing the alignment plan; not editing files.${colors.reset}`
        )
        log(
          `${colors.dim}To apply, re-run with${colors.reset} ${colors.cyan}--yes${colors.reset}${colors.dim}.${colors.reset}`
        )
        log('')
      } else {
        const { go } = await prompts({
          type: 'confirm',
          name: 'go',
          message: `Edit workspace package.json files to align with v${cliVersion}?`,
          initial: true
        })
        proceed = !!go
      }

      if (dryRun) {
        const wouldEdit = applyDepUpdates(workspaceDir, survey.rows, true)
        if (wouldEdit.length > 0) {
          info('Dry-run: would update package.json in:')
          for (const path of wouldEdit)
            log(
              `  ${colors.dim}- ${relativize(path, workspaceDir)}${colors.reset}`
            )
          if (installPm) {
            log(
              `${colors.dim}Then would run:${colors.reset} ${colors.cyan}${installAfterEditCmd(installPm)}${colors.reset}`
            )
            const held = lockedUniwebPackages(workspaceDir, installPm)
            if (held?.size && liftCommand(installPm, [...held.keys()])) {
              log(
                `${colors.dim}and then:${colors.reset} ${colors.cyan}${liftCommandShort(installPm, held.size)}${colors.reset}${colors.dim}, each @uniweb package the lockfile holds to the newest its range allows${colors.reset}`
              )
            }
          } else {
            log(
              `${colors.dim}Then would prompt for an install command (no lockfile detected).${colors.reset}`
            )
          }
          log('')
        }
      } else if (proceed) {
        editedPaths = applyDepUpdates(workspaceDir, survey.rows, false)
        depsEdited = editedPaths.length > 0
        if (!depsEdited) {
          info('No package.json files needed changes.')
          log('')
        } else {
          for (const path of editedPaths)
            success(`Updated ${relativize(path, workspaceDir)}`)
          log('')

          // Resolve the workspace PM (lockfile-driven). If absent, ask.
          if (!installPm) {
            if (nonInteractive) {
              warn(
                'No lockfile in workspace root — cannot pick an install command for you.'
              )
              log(
                `${colors.dim}Run one of:${colors.reset} ${colors.cyan}pnpm install${colors.reset} ${colors.dim}/${colors.reset} ${colors.cyan}yarn install${colors.reset} ${colors.dim}/${colors.reset} ${colors.cyan}npm install${colors.reset}`
              )
              log('')
            } else {
              const { picked } = await prompts({
                type: 'select',
                name: 'picked',
                message:
                  'No lockfile found. Which package manager does this workspace use?',
                choices: [
                  { title: 'pnpm', value: 'pnpm' },
                  { title: 'yarn', value: 'yarn' },
                  { title: 'npm', value: 'npm' },
                  { title: "skip — I'll install manually", value: null }
                ]
              })
              installPm = picked || null
            }
          }

          if (installPm) {
            // Never frozen: the package.json files were just edited (`installAfterEditCmd`).
            const cmd = installAfterEditCmd(installPm)
            let runInstall
            if (hasYes) {
              runInstall = true
            } else if (nonInteractive) {
              runInstall = false
              info(
                `${colors.dim}Non-interactive — run the install yourself:${colors.reset} ${colors.cyan}${cmd}${colors.reset}`
              )
              const held = lockedUniwebPackages(workspaceDir, installPm)
              const lift = held?.size ? liftCommand(installPm, [...held.keys()]) : null
              if (lift) {
                log(
                  `${colors.dim}Then, to move each @uniweb package the lockfile holds to the newest its range allows:${colors.reset} ${colors.cyan}${lift}${colors.reset}`
                )
              }
              log('')
            } else {
              const { go } = await prompts({
                type: 'confirm',
                name: 'go',
                message: `Run \`${cmd}\` now?`,
                initial: true
              })
              runInstall = !!go
            }

            if (runInstall) {
              const code = await runCommand(cmd, workspaceDir)
              if (code === 0) {
                installRan = true
                success('Install complete.')
                log('')
                await liftUniwebPackages(workspaceDir, installPm)
              } else {
                error(
                  `Install failed (exit ${code}). package.json edits are intact.`
                )
                const editedRel = editedPaths
                  .map((p) => relativize(p, workspaceDir))
                  .join(' ')
                log(
                  `${colors.dim}To revert:${colors.reset} ${colors.cyan}git checkout -- ${editedRel}${colors.reset}`
                )
                log(
                  `${colors.dim}To retry: ${colors.reset} ${colors.cyan}${cmd}${colors.reset}`
                )
                log('')
                process.exit(code)
              }
            } else {
              log(
                `${colors.dim}Skipped install. Edits saved; run${colors.reset} ${colors.cyan}${cmd}${colors.reset} ${colors.dim}to apply them.${colors.reset}`
              )
              log('')
            }
          }
        }
      } else {
        log(`${colors.dim}Skipped deps alignment.${colors.reset}`)
        log('')
      }
    }
  }

  // ── Step 2: AGENTS.md ────────────────────────────────────────────
  let agentsResult = null // 'created' | 'updated' | 'current' | 'skipped'

  if (!skipAgents) {
    agentsResult = await refreshAgents({
      workspaceDir,
      cliVersion,
      allowMismatch,
      dryRun,
      hasYes,
      nonInteractive,
      agentsOnly,
      depsSkippedBy,
      depsEdited,
      installRan,
      installPm
    })
  }

  // ── Verify the install actually took ─────────────────────────────
  // ── Closing summary ──────────────────────────────────────────────
  if (
    !dryRun &&
    (depsEdited || agentsResult === 'created' || agentsResult === 'updated')
  ) {
    printSummary({
      editedPaths,
      depsEdited,
      installRan,
      installPm,
      agentsResult,
      cliVersion
    })
  }

  // Last, deliberately — see printStaleCliNotice. Everything above reports
  // against THIS CLI's matrix; if the CLI itself is behind, that is the note
  // the reader should leave with.
  printStaleCliNotice({
    cliVersion,
    latest: latestCli,
    isNpx,
    isGlobal,
    globalPm
  })
}

/**
 * Step 2 — regenerate AGENTS.md from the CLI's bundled partial, stamped
 * with the CLI version. Guarded: won't run if the deps were edited but
 * not installed (the doc would describe code that isn't on disk yet), and
 * won't run if declared deps still lag the CLI unless --allow-mismatch.
 *
 * @returns {'created'|'updated'|'current'|'skipped'} what happened.
 */
async function refreshAgents(ctx) {
  const {
    workspaceDir,
    cliVersion,
    allowMismatch,
    dryRun,
    hasYes,
    nonInteractive,
    agentsOnly,
    depsSkippedBy,
    depsEdited,
    installRan,
    installPm
  } = ctx

  // Deps were rewritten but not installed → node_modules is now behind
  // package.json. Refreshing the doc here would document features the
  // installed code doesn't have. No override — run the install first.
  if (depsEdited && !installRan) {
    const cmd = installAfterEditCmd(installPm || 'pnpm')
    warn(
      'AGENTS.md refresh skipped: package.json was updated but not installed.'
    )
    log(
      `${colors.dim}Your${colors.reset} ${colors.bright}node_modules${colors.reset} ${colors.dim}is behind your${colors.reset} ${colors.bright}package.json${colors.reset}${colors.dim}. Run${colors.reset} ${colors.cyan}${cmd}${colors.reset}${colors.dim}, then re-run${colors.reset} ${colors.cyan}uniweb update${colors.reset}${colors.dim}.${colors.reset}`
    )
    log('')
    return 'skipped'
  }

  // Re-survey: deps may have just been edited+installed, which clears the
  // declared-deps gate.
  // Only ours: AGENTS.md describes the framework, and a project may hold a tool back.
  const finalSurvey = await surveyWorkspaceDeps(workspaceDir)
  const lagging = finalSurvey.rows.some((r) => r.status === 'behind' && !(r.name in TOOL_VERSIONS))
  // ⭐ A dry run moves no deps, so they still lag here whenever the deps step has
  // something to align — while the run it previews aligns and installs them before
  // this step. Say what that run would do, rather than that this step would skip.
  const onceInstalled = lagging && dryRun && !depsSkippedBy
  if (lagging && !allowMismatch && !onceInstalled) {
    warn('AGENTS.md refresh skipped: workspace deps still lag the CLI.')
    log(
      `${colors.dim}AGENTS.md from v${cliVersion} would document features not in your installed packages.${colors.reset}`
    )
    // ⛔ This always said "Re-run without --no-deps": wrong under --agents-only, and
    // when the deps edit was declined or left to a non-interactive run's plan.
    log(
      depsSkippedBy
        ? `${colors.dim}Re-run without ${colors.reset}${colors.cyan}${depsSkippedBy}${colors.reset}${colors.dim}, or pass ${colors.reset}${colors.cyan}--allow-mismatch${colors.reset}${colors.dim} to override.${colors.reset}`
        : `${colors.dim}Align the deps first — accept the edit, or re-run with ${colors.reset}${colors.cyan}--yes${colors.reset}${colors.dim} — or pass ${colors.reset}${colors.cyan}--allow-mismatch${colors.reset}${colors.dim} to override.${colors.reset}`
    )
    log('')
    if (agentsOnly) process.exit(1)
    return 'skipped'
  }

  const agentsPath = join(workspaceDir, 'AGENTS.md')
  const currentAgentsVersion = readAgentsVersion(agentsPath)
  if (currentAgentsVersion === cliVersion) {
    success(`AGENTS.md is already up to date (v${cliVersion}).`)
    return 'current'
  }

  // The project's notes travel to the new file (`refreshAgentsContent`). Markers that do not pair
  // up leave AGENTS.md as it is: where a block ends would be a guess, and a wrong one loses notes.
  const refreshed = refreshAgentsContent(
    existsSync(agentsPath) ? readFileSync(agentsPath, 'utf8') : null
  )
  if (refreshed.error) {
    warn(`AGENTS.md left as it is: ${refreshed.error}.`)
    log(
      `${colors.dim}Your project notes are kept between ${PROJECT_NOTES_START} and ${PROJECT_NOTES_END}, each on a line of its own. Fix the markers, then re-run${colors.reset} ${colors.cyan}uniweb update${colors.reset}${colors.dim}.${colors.reset}`
    )
    log('')
    if (agentsOnly) process.exit(1)
    return 'skipped'
  }
  const keeping = refreshed.kept
    ? `, keeping ${refreshed.kept === 1 ? 'its project notes' : `its ${refreshed.kept} project-notes blocks`}`
    : ''

  if (dryRun) {
    info(
      `Dry-run: would ${currentAgentsVersion ? `update AGENTS.md (v${currentAgentsVersion} → v${cliVersion})` : `create AGENTS.md (v${cliVersion})`}${keeping}${onceInstalled ? ', once the deps above are installed' : ''}.`
    )
    return 'skipped'
  }

  if (!hasYes && !nonInteractive && !agentsOnly) {
    const action = currentAgentsVersion
      ? `Update AGENTS.md (v${currentAgentsVersion} → v${cliVersion})?`
      : `Create AGENTS.md (v${cliVersion})?`
    const { yes } = await prompts({
      type: 'confirm',
      name: 'yes',
      message: action,
      initial: true
    })
    if (!yes) {
      log(`${colors.dim}Skipped AGENTS.md.${colors.reset}`)
      return 'skipped'
    }
  }

  writeFileSync(agentsPath, refreshed.content)
  if (currentAgentsVersion) {
    success(`Updated AGENTS.md (v${currentAgentsVersion} → v${cliVersion})${keeping}.`)
    return 'updated'
  }
  success(`Created AGENTS.md (v${cliVersion}).`)
  return 'created'
}

/**
 * Print a compact recap of what changed, plus a review hint.
 *
 * Exported for tests: the dev-server restart notice must fire exactly when the
 * installed packages changed, and stay quiet otherwise (this runs on every
 * `uniweb update`, including no-op ones).
 */
export function printSummary({
  editedPaths,
  depsEdited,
  installRan,
  installPm,
  agentsResult,
  cliVersion
}) {
  log(`${colors.bright}Summary${colors.reset}`)
  if (depsEdited) {
    log(
      `  ${colors.green}✓${colors.reset} package.json updated in ${editedPaths.length} file${editedPaths.length === 1 ? '' : 's'}`
    )
    if (installRan) {
      log(
        `  ${colors.green}✓${colors.reset} ${installAfterEditCmd(installPm || 'pnpm')} completed`
      )
    } else {
      log(
        `  ${colors.yellow}⚠${colors.reset} install NOT run — run ${colors.cyan}${installAfterEditCmd(installPm || 'pnpm')}${colors.reset} to apply`
      )
    }
  }
  if (agentsResult === 'created')
    log(`  ${colors.green}✓${colors.reset} AGENTS.md created (v${cliVersion})`)
  else if (agentsResult === 'updated')
    log(`  ${colors.green}✓${colors.reset} AGENTS.md updated (v${cliVersion})`)
  else if (agentsResult === 'skipped' && depsEdited)
    log(`  ${colors.dim}·${colors.reset} AGENTS.md not refreshed (see above)`)
  log(
    `${colors.dim}Review changes with${colors.reset} ${colors.cyan}git diff${colors.reset}${colors.dim}, then commit.${colors.reset}`
  )

  // Only when the installed packages actually changed under a process that may
  // still be running. This failure is nastier than it sounds: hot reload picks
  // up your source but not a swapped dependency, so a dev server started before
  // the update keeps serving the OLD framework against your NEW project code.
  // The result looks like a bug you just introduced, and the one place nobody
  // thinks to look is the server that has been running fine all along.
  if (depsEdited && installRan) {
    log('')
    log(
      `${colors.yellow}↻${colors.reset}  ${colors.bright}Restart any running dev server.${colors.reset}`
    )
    log(
      `${colors.dim}Hot reload picks up your source, not swapped dependencies — a running${colors.reset} ${colors.cyan}uniweb dev${colors.reset} ${colors.dim}keeps using the framework version it started with.${colors.reset}`
    )
  }

  log('')
}

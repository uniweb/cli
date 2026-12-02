/**
 * `uniweb engine setup | register | start | stop | status | reset` — the engine on this machine,
 * for the project you are in (`./local.js` has where it lives and how a project finds it).
 *
 *   setup [--engine <dir>] [--container docker|apple]
 *                            give the project its engine and point it there (`./setup.js`); it
 *                            runs on Apple's `container` where that runs, else Docker
 *   register                 register the project's data schemas on it, then send its
 *                            `blueprint.yml`, with the engine's own key: what `uniweb dev` does as
 *                            it starts (`./dev.js`). A registration, never a publish
 *   start | stop [<name>]    start it and wait until it answers; stop it, keeping its data
 *   status [<name>]          running or not, and its addresses
 *   guide [<name>]           print the engine's own guide (its AGENTS.md): what the backend
 *                            is, and the bar a solution meets. Read it from here, not copied
 *                            into the project, so it is the running engine's
 *   reset [<name>] --yes     start over: its data is wiped, and `uniweb dev` registers the
 *                            project's types again. What proves `blueprint.yml` matches what was
 *                            tested before going live
 *
 * `<name>` is an engine in `~/.uniweb/engines/`; without it, the one the project's `$devBackend`
 * names.
 *
 * @module
 */

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import yaml from 'js-yaml'
import { findWorkspaceRoot } from '../utils/workspace.js'
import { workspacePackages } from '../utils/workspace-patterns.js'
import { loggedInOrigin } from '../utils/config.js'
import { setupEngine } from './setup.js'
import { engineStanding } from './check-in.js'
import {
  engineDir,
  engineGuidePath,
  engineOrgs,
  engineRunning,
  findEngineFor,
  orgHandles,
  originOf,
  readEngineFile,
  readEngineInfo,
  containerLabel,
  containerOf,
  containerSystemProblem,
  startEngine,
  stopEngine,
  waitReady,
  wipeEngine,
} from './local.js'

const c = { reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', cyan: '\x1b[36m', bold: '\x1b[1m' }
const say = {
  ok: (m) => console.log(`${c.green}✓${c.reset} ${m}`),
  info: (m) => console.log(`${c.cyan}→${c.reset} ${m}`),
  err: (m) => console.error(`${c.red}✗${c.reset} ${m}`),
  dim: (m) => console.log(`  ${c.dim}${m}${c.reset}`),
}

export const ENGINE_VERBS = ['setup', 'register', 'start', 'stop', 'status', 'reset', 'guide']

/**
 * @param {string} sub
 * @param {string[]} rest - the arguments after it
 * @returns {Promise<{ exitCode: number }>}
 */
export async function engineVerb(sub, rest) {
  const positional = positionals(rest)

  if (sub === 'setup') {
    const site = await projectSite()
    if (!site) {
      say.err('Run this from a project: a folder with a site.yml, or a workspace holding one.')
      return { exitCode: 2 }
    }
    const from = flagValue(rest, '--engine')
    const container = flagValue(rest, '--container')
    const result = await setupEngine({
      siteDir: site.dir,
      projectName: site.projectName,
      from: from ? resolve(from) : null,
      container,
      log: (m) => console.log(m),
    })
    if (!result.ok) {
      say.err(result.reason)
      return { exitCode: 1 }
    }
    // Set up and pointed at, but serving nothing: what to do, and a non-zero exit for whoever runs it.
    if (result.refusal) {
      sayStanding({ refusal: result.refusal })
      return { exitCode: 1 }
    }
    printReady(result)
    return { exitCode: 0 }
  }

  if (sub === 'register') {
    const site = await projectSite()
    if (!site) {
      say.err('Run this from a project: a folder with a site.yml, or a workspace holding one.')
      return { exitCode: 2 }
    }
    // Loaded here, inside a project: registering reads its foundations, which needs @uniweb/build.
    const { registerOnEngine } = await import('./dev.js')
    const result = await registerOnEngine({ sitePath: site.dir, rootDir: findWorkspaceRoot(site.dir) || site.dir })
    if (!result.engine) {
      say.err('This project has no engine on this machine. Give it one: uniweb engine setup')
      return { exitCode: 2 }
    }
    if (!result.foundationDir) {
      say.err(`The site has no foundation to register on ${result.engine}.`)
      return { exitCode: 1 }
    }
    if (!result.ready) return { exitCode: 1 }
    say.ok(`The project's data schemas are registered on ${result.engine}.`)
    return { exitCode: 0 }
  }

  const found = await engineFor(positional[0])
  if (!found) {
    say.err(
      positional[0]
        ? `There is no engine named ${positional[0]} on this machine.`
        : 'This project has no engine on this machine. Give it one: uniweb engine setup'
    )
    return { exitCode: 2 }
  }
  const { name, dir } = found

  if (sub === 'guide') {
    const at = engineGuidePath(dir)
    if (!at) {
      say.err(`The engine ${name} carries no guide (${dir}).`)
      return { exitCode: 1 }
    }
    process.stdout.write(readFileSync(at, 'utf8'))
    return { exitCode: 0 }
  }

  if (sub === 'status') {
    const info = readEngineInfo(dir)
    const system = containerOf(dir)
    const running = !containerSystemProblem(system) && engineRunning(dir)
    const on = containerLabel(system)
    console.log(`${c.bold}${name}${c.reset}  ${running ? `${c.green}running${c.reset}` : 'stopped'}  ${c.dim}on ${on} · ${dir}${c.reset}`)
    if (info) {
      say.dim(`API      ${info.api}`)
      if (info.records) say.dim(`records  ${info.records}`)
      if (info.admin) say.dim(`admin    ${info.admin}`)
      if (info.owner?.sign_in) say.dim(`sign in  ${info.owner.sign_in}`)
      // While it runs, the organizations it holds, read from it: the owner's handle and each org
      // founded from the account's on Uniweb at a check-in. Stopped, the one it was made under.
      const held = running ? orgHandles(await engineOrgs(info, readEngineFile(dir, info, 'cli_token'))) : []
      if (held.length) say.dim(`orgs     ${held.map((h) => `@${h}`).join(', ')}`)
      else if (info.home_org) say.dim(`org      @${info.home_org}`)
      if (info.version) say.dim(`release  ${info.version}`)
      // The CLI never signs in to it; one an earlier `uniweb engine setup` signed in is said.
      if (loggedInOrigin() === originOf(info.api)) say.err('The CLI is signed in to this engine, as an earlier `uniweb engine setup` left it. Sign in to Uniweb, where `uniweb publish` goes: uniweb login')
    }
    // What it said when it last ran: whether it serves, and a newer release offered (`./check-in.js`).
    sayStanding(engineStanding(info, name))
    return { exitCode: 0 }
  }

  const problem = containerSystemProblem(containerOf(dir))
  if (problem) {
    say.err(problem)
    return { exitCode: 1 }
  }

  if (sub === 'stop') {
    if (!(await stopEngine(dir))) return { exitCode: 1 }
    say.ok(`Stopped ${name}. Its data is kept: uniweb engine start ${name}`)
    return { exitCode: 0 }
  }

  if (sub === 'start') {
    if (!(await bringUp(dir))) return { exitCode: 1 }
    const info = readEngineInfo(dir)
    const standing = engineStanding(info, name)
    if (!standing.serving) {
      sayStanding(standing)
      return { exitCode: 1 }
    }
    say.ok(`${name} is running.`)
    printAddresses(info)
    sayStanding({ notice: standing.notice })
    return { exitCode: 0 }
  }

  if (sub === 'reset') {
    if (!rest.includes('--yes')) {
      say.err(`This wipes ${name}: its members, entries and settings. To go ahead: uniweb engine reset${positional[0] ? ` ${name}` : ''} --yes`)
      return { exitCode: 2 }
    }
    say.info(`Wiping ${name}…`)
    if (!(await wipeEngine(dir))) return { exitCode: 1 }
    // What `uniweb dev` registered went with the data (`./dev.js`).
    rmSync(join(dir, 'registered.json'), { force: true })
    if (!(await bringUp(dir))) return { exitCode: 1 }
    const standing = engineStanding(readEngineInfo(dir), name)
    if (!standing.serving) {
      sayStanding(standing)
      return { exitCode: 1 }
    }
    say.ok(`${name} starts over. \`uniweb dev\` registers the project's data schemas again.`)
    sayStanding({ notice: standing.notice })
    return { exitCode: 0 }
  }

  return { exitCode: 2 }
}

/** Start an engine and wait until it answers. */
export async function bringUp(dir) {
  if (!(await startEngine(dir))) return false
  const info = readEngineInfo(dir)
  if (info?.ready && !(await waitReady(info.ready))) {
    say.err(`The engine did not answer at ${info.ready}.`)
    return false
  }
  return true
}

function printReady({ dir, info, devPort }) {
  say.ok(`The engine is running (${originOf(info.api)}).`)
  printAddresses(info)
  say.dim(`Its files: ${dir}`)
  say.dim(`uniweb dev answers the engine's compute calls on port ${devPort}.`)
  console.log('')
  say.dim('`uniweb dev` registers the project\'s data schemas on it with its own key, then sends blueprint.yml, how it begins (`uniweb engine register` does both on its own).')
  say.dim('The engine\'s own guide, for you or your agent: uniweb engine guide')
  say.dim('Going live: uniweb publish, to Uniweb, where the CLI stays signed in.')
}

/** What an engine said of its standing (`./check-in.js`): a newer release offered, and why it serves nothing. */
function sayStanding({ refusal = null, notice = null }) {
  if (notice) say.info(notice)
  if (!refusal) return
  say.err(refusal[0])
  for (const line of refusal.slice(1)) console.error(`  ${line}`)
}

function printAddresses(info) {
  if (!info) return
  if (info.admin) say.dim(`Solution Owner Console: ${info.admin}`)
  if (info.owner?.sign_in) say.dim(`Sign in as its owner: ${info.owner.sign_in}`)
}

/** The engine named, or the one the project's `$devBackend` names. */
export async function engineFor(name) {
  if (name) {
    const dir = engineDir(name)
    return existsSync(join(dir, 'compose.yaml')) ? { name, dir } : null
  }
  const site = await projectSite()
  const address = site && devBackendAddressOf(site.dir)
  return address ? findEngineFor(address) : null
}

/**
 * The project's site: the folder you are in when it holds a `site.yml`, else the workspace's site
 * — the one whose `$devBackend` is an address, else the first.
 *
 * ⛔ Read from the workspace's own patterns and the `site.yml` files, never through
 * `@uniweb/build` (`discoverSites` loads it): `create` runs this before anything is installed,
 * and `uniweb engine` runs from a global install, where that optional peer isn't there.
 */
export async function projectSite(cwd = process.cwd()) {
  if (existsSync(join(cwd, 'site.yml'))) return { dir: cwd, projectName: nameOf(findWorkspaceRoot(cwd) || cwd) }
  const root = findWorkspaceRoot(cwd)
  if (!root) return null
  const sites = workspacePackages(root)
    .map((rel) => join(root, rel))
    .filter((dir) => existsSync(join(dir, 'site.yml')))
  const dir = sites.find((d) => devBackendAddressOf(d)) || sites[0]
  return dir ? { dir, projectName: nameOf(root) } : null
}

/** The engine address `site.yml::$devBackend` names (its string form, or the map's `backend`), or null. */
export function devBackendAddressOf(siteDir) {
  try {
    const site = yaml.load(readFileSync(join(siteDir, 'site.yml'), 'utf8')) || {}
    const spec = site.$devBackend
    const backend = typeof spec === 'string' ? spec : spec && typeof spec === 'object' ? spec.backend : null
    return typeof backend === 'string' && /^https?:\/\//.test(backend) ? backend : null
  } catch {
    return null
  }
}

function nameOf(dir) {
  return dir.split(/[\\/]/).filter(Boolean).pop()
}

function positionals(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--engine' || a === '--org' || a === '--container') {
      i++
      continue
    }
    if (!a.startsWith('-')) out.push(a)
  }
  return out
}

function flagValue(args, flag) {
  const at = args.indexOf(flag)
  if (at !== -1) return args[at + 1] && !args[at + 1].startsWith('--') ? args[at + 1] : null
  const inline = args.find((a) => a.startsWith(`${flag}=`))
  return inline ? inline.slice(flag.length + 1) : null
}


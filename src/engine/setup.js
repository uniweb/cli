/**
 * `uniweb engine setup` — give a solution project its own engine on this machine, and point the
 * project at it. `uniweb create` runs it for a solution template; run alone, it finishes what
 * `create` could not (no Docker yet, no sign-in).
 *
 * In order, each step either finishes unattended or says what a person does:
 *
 *   1. Docker runs here.
 *   2. The developer's handle, from the backend the CLI is signed in to (uniweb.app by default):
 *      the engine founds its home org under it, so a bare-named foundation registers as
 *      `@<handle>/…` on the engine and on uniweb.app alike. A home org is founded once, so the
 *      handle is in place before the first start.
 *   3. Its check-in, then its files, into `~/.uniweb/engines/<name>/`. The check-in is the token
 *      that backend gives the engine (`check-in.json`, `./check-in.js`), which it checks in with at
 *      each start; a backend that offers no engine gives none, and the engine says once started
 *      whether its release needs one. The files come from that backend (`engine get`, whose
 *      licence the person accepts in the browser), or from a folder given with `--engine`.
 *   4. Its `.env`: its name, the handle, two free ports for it, and the address of the compute
 *      runner `uniweb dev` serves (`UNIWEBD_FUNCTIONS_URL`, on a port of the runner's own).
 *   5. Start it, and wait until it answers. While it serves nothing (`engine.json`'s `refused`),
 *      setup still points the project at it and returns why, beside the result: a licence to
 *      accept or a lease to renew needs no new engine.
 *   6. The engine wrote its own key for the CLI (`engine.json`'s `cli_token`), which `uniweb dev`
 *      registers the project's data schemas with.
 *   7. `site.yml::$devBackend` names the engine's API and records, from `engine.json`.
 *
 * ⛔ THE CLI NEVER SIGNS IN TO THE ENGINE [Diego, 2026-11-30: "developers should not login to the
 * local server. that is not representative of the real workflow. … we don't want them to login to
 * that server because it's confusing and messes up their login to uniweb.app"]. Its one sign-in
 * stays on Uniweb, where `uniweb publish` goes: a site runs locally with `pnpm dev`, whose `/_api`
 * the dev server forwards to the engine, and is published to Uniweb. Registering the project's data
 * schemas on the engine is a registration, never a publish, and `uniweb dev` makes it with the
 * engine's own key (`./dev.js`), as `uniweb engine register` does. ⛔ *Until then this step moved
 * the CLI's sign-in to the engine, so a later `uniweb publish` went to it.*
 *
 * The types and the blueprint are not sent here: they need the project installed, which `uniweb
 * dev` has, and it sends both (`./dev.js`).
 *
 * @module
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { BackendClient } from '../backend/client.js'
import { DEFAULT_BACKEND_ORIGIN, loggedInOrigin } from '../utils/config.js'
import { readRegistryAuth, fetchMe, runRegistryLogin } from '../utils/registry-auth.js'
import {
  chooseContainer,
  containerLabel,
  hostFor,
  engineDir,
  engineNameFor,
  freePorts,
  readEngineFile,
  readEngineInfo,
  startEngine,
  waitReady,
  writeEnv,
  engineAtOrigin,
  claimedPorts,
} from './local.js'
import { engineStanding, makeCheckIn } from './check-in.js'
import { settleLicence } from './licence.js'
import { confirm, isNonInteractive } from '../utils/interactive.js'

/** The files of a release folder `--engine` takes, beside its images archive. */
const RELEASE_FILES = new Set(['compose.yaml', '.env.example', 'AGENTS.md', 'README.md', 'LICENCE.md'])

/** Where the dev server answers a local engine's compute calls (`@uniweb/build`'s `DEV_COMPUTE_ADDRESS`). */
const COMPUTE_PATH = '/_compute'

/**
 * @param {object} p
 * @param {string} p.siteDir - the site whose `site.yml` is pointed at the engine
 * @param {string} p.projectName - names the engine
 * @param {string|null} [p.from] - a folder holding the engine's compose file, instead of `engine get`
 * @param {string|null} [p.container] - `docker` or `apple`; by default Apple's `container` where
 *   it runs, else Docker (`chooseContainer`)
 * @param {(line: string) => void} [p.log]
 * @param {boolean|null} [p.interactive] - a person at this terminal; by default, unless run without one
 * @param {((question: string) => Promise<boolean>)|null} [p.ask] - the yes/no question; by default the CLI's
 * @returns {Promise<{ ok: true, dir: string, info: object, devPort: number, refusal?: string[] } | { ok: false, reason: string }>}
 *   `refusal`, lines to show, when the engine is set up and pointed at but serves nothing
 */
export async function setupEngine({ siteDir, projectName, from = null, container: wanted = null, log = console.log, interactive = null, ask = null }) {
  // 1 · what runs its container
  const { system, problem } = chooseContainer(wanted)
  if (problem) return { ok: false, reason: problem }
  const host = hostFor(system)
  if (!host) return { ok: false, reason: "Apple's container states no gateway address for its default network, which is how the engine reaches this machine." }

  // 2 · the handle, from the backend the CLI is signed in to
  const origin = loggedInOrigin() || DEFAULT_BACKEND_ORIGIN
  if (engineAtOrigin(origin)) {
    return {
      ok: false,
      reason: `The CLI is signed in to a local engine (${origin}). Sign in to Uniweb first, so the engine is made under your handle: uniweb login --browser`,
    }
  }
  let session = await readRegistryAuth(origin)
  if (!session?.token) {
    log(`→ Sign in to ${origin} first: the engine is yours, under your handle there.`)
    session = await runRegistryLogin({ apiBase: origin, args: ['--browser'] })
    if (!session?.token) return { ok: false, reason: `Not signed in to ${origin}.` }
  }
  let handle = session.handle
  if (!handle) {
    try {
      handle = (await fetchMe({ apiBase: origin, token: session.token }))?.handle
    } catch {
      // said below
    }
  }
  if (!handle) {
    return { ok: false, reason: `Your account on ${origin} has no handle yet, and the engine is made under it. Choose one there, then run: uniweb engine setup` }
  }

  // 3 · its check-in, then its files. The check-in first, from the backend the handle came from: a
  // refusal stops here, before anything is downloaded. A licence not yet accepted is shown, and a
  // person at this terminal accepts it here; run unattended, the person is told how (`./licence.js`).
  const name = freeName(engineNameFor(projectName))
  const dir = engineDir(name)
  mkdirSync(dir, { recursive: true })
  const client = new BackendClient({ origin, command: 'Setting up the engine' })
  let checkIn = await makeCheckIn(dir, client)
  if (checkIn.licence) {
    const settled = await settleLicence({ client, interactive: interactive ?? !isNonInteractive(process.argv.slice(2)), show: log, ask: ask ?? confirm, again: 'uniweb engine setup' })
    // The app's page accepts it too, where the backend names one.
    if (!settled.accepted) return { ok: false, reason: [...settled.stop, ...(checkIn.accept ? [`Or accept it in the app: ${checkIn.accept}`] : [])].join('\n  ') }
    log(`→ The engine's licence, version ${settled.accepted}, is accepted.`)
    checkIn = await makeCheckIn(dir, client)
  }
  if (checkIn.refused) return { ok: false, reason: checkIn.refused }
  if (checkIn.none) log(`→ ${checkIn.none}`)
  if (from) {
    if (!existsSync(join(from, 'compose.yaml'))) return { ok: false, reason: `${from} holds no compose.yaml, which is what runs the engine.` }
    // What a release carries for this machine: the compose file, the settings it reads, the guide
    // (`uniweb engine guide`) and the images archive (`loadImages`). A folder holding only the
    // compose file, with its images in Docker already, works as well.
    for (const file of readdirSync(from)) {
      if (RELEASE_FILES.has(file) || /^images-[A-Za-z0-9_-]+\.tar\.gz$/.test(file)) copyFileSync(join(from, file), join(dir, file))
    }
  } else {
    const { engine } = await import('../commands/engine.js')
    const got = await engine(['get', dir], { setup: true })
    if (got.exitCode !== 0) return { ok: false, reason: `The engine could not be downloaded from ${origin} (above).` }
    if (!existsSync(join(dir, 'compose.yaml'))) return { ok: false, reason: `What ${origin} gave holds no compose.yaml.` }
  }

  // 4 · its .env
  const claimed = claimedPorts()
  const enginePort = await freePorts(4100, 2, claimed)
  const devPort = await freePorts(4300, 1, new Set([...claimed, enginePort, enginePort + 1]))
  writeEnv(dir, {
    ENGINE_CONTAINER: system,
    ENGINE_NAME: name,
    ENGINE_HANDLE: handle,
    ENGINE_PORT: enginePort,
    ENGINE_APP_PORT: enginePort + 1,
    UNIWEBD_FUNCTIONS_URL: `http://${host}:${devPort}${COMPUTE_PATH}`,
  })

  // 5 · start it
  // ⭐ Said BEFORE the first start [Diego, 2026-11-30, as backend relayed it: "The cli will need to
  // tell users about the mac permission"]. macOS keeps this machine from reaching a container until
  // Apple's container is allowed under Local Network, and its service can't ask for that itself, so
  // the engine starts and never answers (measured 2026-11-30). The failure says it again
  // (`./container.js`).
  if (system === 'apple') {
    log("→ On a Mac, this machine reaches the engine only once Apple's container is allowed in System Settings → Privacy & Security → Local Network. If you haven't allowed it, do it now, then run `container system stop` and `container system start`.")
  }
  log(`→ Starting the engine (${name}) on ${containerLabel(system)}…`)
  if (!(await startEngine(dir))) return { ok: false, reason: `The engine did not start. See above, then: uniweb engine start ${name}` }
  const info = readEngineInfo(dir)
  if (!info) return { ok: false, reason: `The engine started but wrote no engine.json in ${dir}.` }
  if (info.ready && !(await waitReady(info.ready))) return { ok: false, reason: `The engine did not answer at ${info.ready}.` }

  // Whether it serves, as it says (`./check-in.js`). While it doesn't, the project is pointed at it
  // all the same, so `uniweb dev` and `uniweb engine status` say why until it does.
  const standing = engineStanding(info, name)
  if (!standing.serving) {
    writeDevBackend(siteDir, info)
    const refusal =
      checkIn.none && info.refused?.reason === 'engine_check_in_missing'
        ? [`The engine ${name} serves nothing: its release needs a check-in from ${origin}, which gives none (engine_check_in_missing).`]
        : standing.refusal
    return { ok: true, dir, info, devPort, refusal }
  }

  // 6 · the engine's own key, which `uniweb dev` registers the project's data schemas with. The
  // CLI's sign-in stays where it is (above).
  if (!readEngineFile(dir, info, 'cli_token')) return { ok: false, reason: `The engine wrote no key for the CLI in ${dir}.` }

  // 7 · the project points at it
  writeDevBackend(siteDir, info)

  return { ok: true, dir, info, devPort }
}

/**
 * The engine's name, or the first `<name>-2`, `-3`… no engine holds yet. A folder an earlier setup
 * made but never started (no `engine.json`) is taken again, so a retry doesn't leave it behind.
 */
function freeName(base) {
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`
    if (!existsSync(join(engineDir(name), 'engine.json'))) return name
  }
}

/**
 * `site.yml::$devBackend`, set to the engine's API and records — the entry as written replaced
 * (a module, an address or a map, with its indented lines), every other line kept.
 */
export function writeDevBackend(siteDir, info) {
  const file = join(siteDir, 'site.yml')
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const block = ['$devBackend:', `  backend: ${info.api}`]
  if (info.records) block.push(`  records: ${info.records}`)
  const lines = text.split('\n')
  const at = lines.findIndex((l) => /^\$devBackend\s*:/.test(l))
  if (at === -1) {
    const out = text.replace(/\n*$/, '\n')
    writeFileSync(file, `${out}\n# This machine's engine (\`uniweb engine setup\`). Never published.\n${block.join('\n')}\n`)
    return
  }
  let end = at + 1
  while (end < lines.length && /^\s+\S/.test(lines[end])) end++
  lines.splice(at, end - at, ...block)
  writeFileSync(file, lines.join('\n'))
}

/**
 * Whether a site is a solution's: it asks its host for a `backend` service and says how that
 * backend begins (`blueprint.yml`).
 */
export function isSolutionSite(siteDir) {
  if (!existsSync(join(siteDir, 'blueprint.yml'))) return false
  try {
    const backend = (yaml.load(readFileSync(join(siteDir, 'site.yml'), 'utf8')) || {}).services?.backend
    return backend !== undefined && backend !== null && backend !== false && backend?.enabled !== false
  } catch {
    return false
  }
}

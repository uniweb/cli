/**
 * `uniweb engine update [<name>]`: move this project's engine, or the one named, to the release its
 * backend offers now, in place [Diego, 2026-12-01: "yes, go ahead"].
 *
 * In order, and nothing changes until the checks pass:
 *
 *   1. The offer (`GET /dev/engine`). A licence the account hasn't accepted is settled first
 *      (`./licence.js`).
 *   2. A release that needs a newer CLI than this one (the offer's `cli`) is refused, naming
 *      `npx uniweb@latest update`.
 *   3. An engine already on the offered release, and serving, is up to date.
 *   4. Its data. From a version at or above the offer's `data.from`, the new release opens the
 *      engine's data. From an older one, or an engine that names no version, the data is wiped:
 *      a person at this terminal is asked, and a run unattended refuses without `--yes`.
 *   5. Its check-in (`./check-in.js`). One is made if the engine has none, and a new one if the
 *      backend refused its token; the old file is kept until the new one is in hand.
 *   6. The release's files, into the engine's folder (`uniweb engine get`'s download, which keeps
 *      what is already there and checks every file's SHA-256).
 *   7. Restarted on them, its data wiped first when step 4 said so. It is started even when it was
 *      stopped, since only a start shows the new release opens its data, and then stopped again.
 *
 * @module
 */

import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CHECK_IN_FILE, engineStanding, makeCheckIn } from './check-in.js'
import { settleLicence } from './licence.js'

const c = { reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', cyan: '\x1b[36m' }
const say = {
  ok: (m) => console.log(`${c.green}✓${c.reset} ${m}`),
  info: (m) => console.log(`${c.cyan}→${c.reset} ${m}`),
  err: (m) => console.error(`${c.red}✗${c.reset} ${m}`),
  more: (m) => console.error(`  ${m}`),
}

/** `[major, minor, patch]` of a release version, what follows a `-` or `+` ignored; null for none. */
function partsOf(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(typeof version === 'string' ? version : '')
  return m ? m.slice(1, 4).map(Number) : null
}

/** Compare two release versions; one that names no release is older than every one. */
export function compareVersions(a, b) {
  const x = partsOf(a)
  const y = partsOf(b)
  if (!x || !y) return x ? 1 : y ? -1 : 0
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1
  return 0
}

/**
 * Whether the offered release opens data an engine at `version` wrote: yes when the offer names no
 * `data.from`, or the engine is at it or later.
 */
export function opensDataOf(version, dataFrom) {
  if (!dataFrom) return true
  return partsOf(version) !== null && compareVersions(version, dataFrom) >= 0
}

/**
 * Read the offer, settling a licence the account hasn't accepted.
 *
 * @returns {Promise<{ offer: object } | { none: true } | { stop: string[], exitCode: number }>} `none`
 *   when the backend offers no release
 */
async function readOffer(client, how) {
  let res
  try {
    res = await client.request('/dev/engine', { query: { arch: process.arch } })
  } catch (err) {
    return { stop: [`The release offered could not be read from ${client.origin}: ${err.message}`], exitCode: 1 }
  }
  const body = await res.json().catch(() => null)
  if (res.ok && body?.version) return { offer: body }
  if (res.status === 403 && body?.reason === 'engine_licence_not_accepted') {
    const settled = await settleLicence({ client, interactive: how.interactive, show: (line) => console.log(line), ask: how.ask, again: how.again })
    if (!settled.accepted) return { stop: [...settled.stop, ...(body.accept_url ? [`Or accept it in the app: ${body.accept_url}`] : [])], exitCode: 1 }
    say.ok(`The engine's licence, version ${settled.accepted}, is accepted.`)
    return readOffer(client, { ...how, interactive: false })
  }
  if (res.status === 401) return { stop: [`Your session on ${client.origin} is not accepted. Sign in again: uniweb login`], exitCode: 1 }
  if (res.status === 404) return { none: true }
  return { stop: [`${client.origin} refused the release offered: HTTP ${res.status}${body?.detail ? `, ${body.detail}` : ''}`], exitCode: 1 }
}

/**
 * Make the engine's check-in when it has none, and a new one when its backend refused its token.
 * The old file is set aside, and put back if no new one comes.
 *
 * @returns {Promise<{ ok: true } | { stop: string[] }>}
 */
async function ensureCheckIn(dir, info, client, how) {
  const file = join(dir, CHECK_IN_FILE)
  const aside = `${file}.refused`
  const renew = info?.refused?.reason === 'engine_token_refused' && existsSync(file)
  if (existsSync(file) && !renew) return { ok: true }
  if (renew) renameSync(file, aside)
  let made = await makeCheckIn(dir, client)
  if (made.licence) {
    const settled = await settleLicence({ client, interactive: how.interactive, show: (line) => console.log(line), ask: how.ask, again: how.again })
    if (settled.accepted) made = await makeCheckIn(dir, client)
    else made = { refused: settled.stop.join('\n  ') }
  }
  if (made.refused) {
    if (renew && !existsSync(file)) renameSync(aside, file)
    return { stop: [made.refused] }
  }
  if (made.none) say.info(made.none)
  rmSync(aside, { force: true })
  return { ok: true }
}

/**
 * @param {object} p
 * @param {string} p.name - the engine's name
 * @param {string} p.dir - its folder
 * @param {string[]} [p.args] - the command's arguments (`--yes`)
 * @param {object} p.deps
 * @param {{ request: Function, origin: string }} p.deps.client - signed in to the backend that offers the engine
 * @param {(dir: string) => Promise<number>} p.deps.getFiles - downloads the offered release's files into `dir`, returning an exit code
 * @param {(dir: string) => string|null} p.deps.problem - what keeps its container system from running it, if anything
 * @param {(dir: string) => boolean} p.deps.running
 * @param {(dir: string) => Promise<boolean>} p.deps.stop
 * @param {(dir: string) => Promise<boolean>} p.deps.wipe
 * @param {(dir: string) => Promise<boolean>} p.deps.start - starts it and waits until it answers
 * @param {(dir: string) => object|null} p.deps.readInfo - its `engine.json`
 * @param {string} p.deps.cliVersion - this CLI's version
 * @param {boolean} p.deps.interactive - a person at this terminal
 * @param {(question: string) => Promise<boolean>} p.deps.ask
 * @returns {Promise<{ exitCode: number }>}
 */
export async function updateEngine({ name, dir, args = [], deps }) {
  const again = `uniweb engine update ${name}`
  const how = { interactive: deps.interactive, ask: deps.ask, again }
  const stop = (lines, exitCode = 1) => {
    say.err(lines[0])
    for (const line of lines.slice(1)) say.more(line)
    return { exitCode }
  }

  const problem = deps.problem(dir)
  if (problem) return stop([problem])
  const before = deps.readInfo(dir)
  const from = before?.version ?? null

  // 1 · the offer
  const read = await readOffer(deps.client, how)
  if (read.stop) return stop(read.stop, read.exitCode)
  // None offered: since backend 1.5.2 that follows a withdrawn newest release, never an older one.
  if (read.none) {
    const withdrawn = before?.refused?.reason === 'engine_release_withdrawn'
    return stop([
      `${deps.client.origin} offers no engine release now.`,
      ...(withdrawn
        ? [`${name} runs ${from ?? 'a release'}, which was withdrawn, so it serves nothing until a newer one is offered. Once one is, uniweb engine status names it, and this moves the engine to it: ${again}`]
        : []),
    ])
  }
  const { offer } = read

  // 2 · a release this CLI can't drive
  if (offer.cli && compareVersions(deps.cliVersion, offer.cli) < 0) {
    return stop([`Release ${offer.version} needs uniweb ${offer.cli} or later, and this is ${deps.cliVersion}.`, `Update the CLI: npx uniweb@latest update --yes, then: ${again}`])
  }

  // 3 · already there
  if (from === offer.version && !before?.refused) {
    say.ok(`${name} is on the release offered, ${offer.version}.`)
    return { exitCode: 0 }
  }

  // 4 · its data
  const keeps = opensDataOf(from, offer.data?.from)
  if (!keeps) {
    const why = from
      ? `${name} runs ${from}, and release ${offer.version} opens data from ${offer.data.from} on`
      : `${name} names no release, and release ${offer.version} opens data from ${offer.data.from} on`
    if (deps.interactive && !args.includes('--yes')) {
      say.info(`${why}, so updating wipes its members, entries and settings.`)
      if (!(await deps.ask(`Update ${name} to ${offer.version}, wiping its data?`))) {
        say.info(`${name} is left as it was, on ${from ?? 'its release'}.`)
        return { exitCode: 0 }
      }
    } else if (!args.includes('--yes')) {
      return stop([`${why}, so updating wipes its members, entries and settings. Nothing has changed.`, `To go ahead: ${again} --yes`], 2)
    }
  }

  // 5 · its check-in
  const checkIn = await ensureCheckIn(dir, before, deps.client, how)
  if (checkIn.stop) return stop(checkIn.stop)

  // 6 · the release's files
  say.info(`Moving ${name} from ${from ?? 'a release that names no version'} to ${offer.version}${keeps ? ', keeping its data' : ', wiping its data'}…`)
  if ((await deps.getFiles(dir)) !== 0) return stop([`The release's files could not be downloaded (above). ${name} is unchanged: its old files and data are as they were.`])

  // 7 · restarted on them
  const wasRunning = deps.running(dir)
  if (wasRunning && !(await deps.stop(dir))) return stop([`${name} could not be stopped to restart it on ${offer.version}.`])
  if (!keeps) {
    if (!(await deps.wipe(dir))) return stop([`${name}'s data could not be wiped.`])
    // What `uniweb dev` registered went with the data.
    rmSync(join(dir, 'registered.json'), { force: true })
  }
  if (!(await deps.start(dir))) return stop([`${name} did not start on ${offer.version} (above).`])
  const after = deps.readInfo(dir)
  const standing = engineStanding(after, name)
  if (!wasRunning) await deps.stop(dir)
  if (!standing.serving) return stop(standing.refusal)

  say.ok(`${name} is on ${after?.version ?? offer.version}${keeps ? ', its data kept' : ', started over'}${wasRunning ? '' : '. It is stopped again, as it was'}.`)
  if (!keeps) say.info('`uniweb dev` registers the project\'s data schemas and sends blueprint.yml again.')
  return { exitCode: 0 }
}

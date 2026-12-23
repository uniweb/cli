/**
 * `uniweb dev`, for a project whose `$devBackend` names an engine on this machine (`./local.js`):
 *
 *   - it starts the engine when it is stopped, and says so;
 *   - its compute runner answers on the port the engine calls it on — the one
 *     `UNIWEBD_FUNCTIONS_URL` names in the engine's `.env` — on IPv4 loopback, which a container
 *     on Docker reaches, or at the gateway address that URL names on Apple's `container`
 *     (`runnerHostOf`); the site itself takes whatever port it takes;
 *   - it hands the dev server the engine's functions key, so its compute runner checks each call;
 *   - it registers the project's types (`uniweb register --schema-only`) when the engine holds
 *     none of them yet, and again when `src/schemas` changes while it runs;
 *   - then, once, it sends the site's `blueprint.yml`, how the engine begins (`sendBlueprint`) —
 *     held back while a line names what none of the site's foundations declares yet, since the
 *     engine would leave that line out for good, and sent once the foundations declare it;
 *   - once the dev server listens, it tells the engine the site's address, so the mail it sends
 *     links to the site (`tellEngineSite`).
 *
 * ⛔ IT REGISTERS WITH THE ENGINE'S OWN KEY, NEVER THE CLI'S SIGN-IN [Diego, 2026-11-30: "it is
 * true that they need to register data schemas on that server. and if they change, they have to
 * register them again. … technically, that is a registration of data schemas to the local server.
 * but not a publish"]. The CLI stays signed in to Uniweb, where `uniweb publish` goes, and never
 * signs in to the engine (`./setup.js`). So the registration runs as its own process aimed at the
 * engine (`UNIWEB_SERVER`) with the key the engine wrote for the CLI (`UNIWEB_TOKEN`, in its home
 * org), and nothing `uniweb dev` registers can reach the backend the CLI is signed in to.
 * `uniweb engine register` makes the same registration on its own (`registerOnEngine`). ⛔ *Until
 * then it registered only while the CLI was signed in to the engine, which `engine setup` did.*
 *
 * What it registered is kept beside the engine (`registered.json`: a digest of each foundation's
 * types, and of the blueprint it sent), so a start with nothing changed registers nothing. `uniweb engine reset` forgets it.
 *
 * A local engine takes a changed type under the version it holds, and upgrades it in place, as a
 * live backend upgrades its types: additively. A change the entries it holds refuse is refused, and
 * this says to start the engine over: `uniweb engine reset --yes`.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { detectFoundationType, readFoundationName, resolveFoundationSrcPath } from '@uniweb/build'
import { runRelayed } from '../utils/closed-reader.js'
import { engineFilePath, engineOrgs, engineRunning, findEngineFor, orgHandles, originOf, readEngineFile, readEngineInfo, readEnv, containerOf, containerSystemProblem } from './local.js'
import { belongsToScope } from '../utils/registry-orgs.js'
import { bringUp, devBackendAddressOf } from './verbs.js'
import { isSolutionSite } from './setup.js'
import { floorAboveEngine, raiseEngineFloor } from './floor.js'
import { engineStanding } from './check-in.js'

const CLI = fileURLToPath(new URL('../index.js', import.meta.url))
const REGISTERED = 'registered.json'

const c = { reset: '\x1b[0m', dim: '\x1b[2m', yellow: '\x1b[33m', red: '\x1b[31m', green: '\x1b[32m' }
const note = (m) => console.error(`${c.dim}→ ${m}${c.reset}`)

/**
 * The variables `uniweb dev` hands its compute runner (`@uniweb/build`'s `serveDevCompute`). All of
 * them are its own, set from the engine `uniweb engine setup` made, and none is taken from a
 * person's environment.
 */
export const RUNNER_SETTINGS = ['UNIWEB_FUNCTIONS_PORT', 'UNIWEB_FUNCTIONS_HOST', 'UNIWEB_FUNCTIONS_KEY_FILE', 'UNIWEB_FUNCTIONS_KEY']

/**
 * ⛔ The two a person once set for an engine run by hand, retired with it on 2026-12-01, when the
 * engine `uniweb engine setup` makes became the one path: lines refusing them where set, or null.
 *
 * @param {Record<string, string|undefined>} env
 * @returns {string[]|null} the headline first
 */
export function retiredRunnerSettings(env) {
  const set = ['UNIWEB_FUNCTIONS_PORT', 'UNIWEB_FUNCTIONS_KEY'].filter((name) => env[name])
  if (!set.length) return null
  const both = set.length > 1
  return [
    `${set.join(' and ')} ${both ? 'are' : 'is'} retired: ${both ? 'they' : 'it'} served an engine run by hand, and \`uniweb dev\` now serves the engine \`uniweb engine setup\` made, on the port it was given and with its key.`,
    `Unset ${both ? 'them' : 'it'} (unset ${set.join(' ')}), and give this project its engine if it has none: uniweb engine setup`,
  ]
}
const warn = (m) => console.error(`${c.yellow}⚠${c.reset} ${m}`)

/**
 * Get the project's engine ready for a dev server.
 *
 * @param {object} p
 * @param {string} p.sitePath
 * @param {string} p.rootDir - the workspace
 * @returns {Promise<{ port: number|null, foundationDir: string|null, engine: { dir: string, info: object }|null, functionsKeyFile?: string|null }>}
 */
export async function prepareDevEngine({ sitePath, rootDir }) {
  const address = devBackendAddressOf(sitePath)
  const found = address ? findEngineFor(address) : null
  if (!found) {
    // An address that is no engine here: a project cloned from someone else's machine, or an engine
    // run by hand, which nothing here serves. The dev server still forwards to it.
    if (address) {
      warn(`$devBackend names ${address}, which is no engine on this machine: the site's backend requests go there, but nothing is registered on it and none of its compute calls are answered.`)
      console.error('  To give this project its engine: uniweb engine setup')
    } else if (isSolutionSite(sitePath)) {
      // One made with `--no-engine`, or whose setup couldn't finish. The site runs, and what needs
      // its engine draws nothing, which looks like a page that is broken.
      warn("This site asks for an Application Engine, and this project has none on this machine, so what needs one doesn't show.")
      console.error('  To give this project its engine: uniweb engine setup')
    }
    return { port: null, foundationDir: null, engine: null }
  }
  const { name, dir } = found

  const problem = containerSystemProblem(containerOf(dir))
  if (problem) {
    warn(`The engine ${name} can't start: ${problem}`)
  } else if (!engineRunning(dir)) {
    note(`Starting the engine ${name}…`)
    if (!(await bringUp(dir))) warn(`The engine ${name} did not start; the site's backend won't answer.`)
  }

  const info = readEngineInfo(dir) || found.info
  const runner = readEnv(dir).UNIWEBD_FUNCTIONS_URL
  const port = portOf(runner)
  const host = runnerHostOf(runner)
  const { foundationDir, extensionDirs } = await registerProject({ sitePath, rootDir, dir, info })
  // The functions key's FILE, which the compute runner reads at each call: a reset writes a new key.
  return { port, host, foundationDir, extensionDirs, engine: { dir, info }, functionsKeyFile: engineFilePath(dir, info, 'functions_key') }
}

/**
 * Register the site's foundations' data schemas on its engine, then send its `blueprint.yml`, each
 * only when changed since it last did: what `uniweb dev` does as it starts.
 *
 * @param {object} p
 * @param {string} p.sitePath
 * @param {string} p.rootDir - the workspace
 * @param {string} p.dir - the engine's folder
 * @param {object} p.info - its `engine.json`
 * @returns {Promise<{ foundationDir: string|null, extensionDirs: string[], ready: boolean }>}
 */
export async function registerProject({ sitePath, rootDir, dir, info }) {
  const foundationDir = foundationOf(sitePath)
  // The site's workspace extensions are foundations of its too: registered as the primary is, and
  // named beside it in the blueprint, since a blueprint line may name a type or a function of one.
  const extensionDirs = await extensionsOf(sitePath)
  // ⭐ An engine that serves nothing takes no registration, and says why (`./check-in.js`): a
  // registration would only meet its `503`, read as a type change it refused.
  const standing = engineStanding(info, basename(dir))
  if (standing.notice) note(standing.notice)
  if (!standing.serving) {
    warn(standing.refusal.join('\n  '))
    return { foundationDir, extensionDirs, ready: false }
  }
  if (!foundationDir) return { foundationDir, extensionDirs, ready: false }
  let ready = true
  for (const at of [foundationDir, ...extensionDirs]) {
    const registered = await registerTypes({ foundationDir: at, dir, info })
    if (registered !== 'registered' && registered !== 'current') ready = false
  }
  // ⛔ The blueprint waits for every foundation of the site: it is taken once, so a line naming a
  // type of one not registered yet would be left out for good.
  if (ready) await sendBlueprint({ siteDir: sitePath, foundationDir, extensionDirs, dir, info })
  else if (existsSync(join(sitePath, 'blueprint.yml')) && !readRegistered(dir).blueprint) {
    note('blueprint.yml waits until every foundation of the site is registered on the engine.')
  }
  return { foundationDir, extensionDirs, ready }
}

/**
 * `uniweb engine register`: the registration `uniweb dev` makes as it starts, on its own — the
 * project's data schemas, then its `blueprint.yml`, on the engine its `$devBackend` names, started
 * if it is stopped. A registration, never a publish.
 *
 * @param {object} p
 * @param {string} p.sitePath
 * @param {string} p.rootDir - the workspace
 * @returns {Promise<{ engine: string|null, foundationDir: string|null, ready: boolean }>}
 */
export async function registerOnEngine({ sitePath, rootDir }) {
  const address = devBackendAddressOf(sitePath)
  const found = address ? findEngineFor(address) : null
  if (!found) return { engine: null, foundationDir: null, ready: false }
  const { name, dir } = found
  const problem = containerSystemProblem(containerOf(dir))
  if (problem) {
    warn(`The engine ${name} can't start: ${problem}`)
    return { engine: name, foundationDir: null, ready: false }
  }
  if (!engineRunning(dir)) {
    note(`Starting the engine ${name}…`)
    if (!(await bringUp(dir))) return { engine: name, foundationDir: null, ready: false }
  }
  const info = readEngineInfo(dir) || found.info
  const { foundationDir, ready } = await registerProject({ sitePath, rootDir, dir, info })
  return { engine: name, foundationDir, ready }
}

/**
 * The environment of the registration's own process: aimed at the engine (`UNIWEB_SERVER`), with
 * the key it wrote for the CLI (`UNIWEB_TOKEN`), in its home org (`UNIWEB_WORKSPACE`). Whatever the
 * CLI is signed in to, a process with these talks to the engine alone, and the sign-in is never
 * touched.
 *
 * @param {object} info - the engine's `engine.json`
 * @param {string} token - its key for the CLI
 * @param {Record<string, string|undefined>} [base] - the environment it starts from
 * @returns {Record<string, string|undefined>}
 */
export function engineProcessEnv(info, token, base = process.env) {
  const env = { ...base, UNIWEB_SERVER: originOf(info.api), UNIWEB_TOKEN: token }
  if (info.home_org) env.UNIWEB_WORKSPACE = `@${info.home_org}`
  else delete env.UNIWEB_WORKSPACE
  return env
}

/**
 * Where the compute runner listens for the engine: on IPv4 loopback when the engine reaches this
 * machine by Docker's host name, which arrives there; at the address the runner's URL names when
 * it is one, as Apple's `container` reaches this machine only at its network's gateway. Null for
 * loopback, the runner's own default.
 *
 * @param {string|undefined} url - the engine's `UNIWEBD_FUNCTIONS_URL`
 * @returns {string|null}
 */
export function runnerHostOf(url) {
  try {
    const host = new URL(url).hostname
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ? host : null
  } catch {
    return null
  }
}

/**
 * What a registration refused for an organization the engine doesn't hold says. The engine holds
 * its owner's organizations on the backend that issued it, founded at each check-in (engine 1.5.1),
 * so the remedy is on that backend: a membership, then a check-in.
 *
 * @param {{ name: string, scope: string, held: string[] }} p - the foundation's name, its scope,
 *   and the handles the engine holds
 * @returns {string[]} the headline first
 */
export function scopeRefusalLines({ name, scope, held }) {
  return [
    `The engine holds no ${scope}, so ${name}'s data schemas can't register on it. Its organizations are your account's on Uniweb, taken at each check-in${held.length ? `: ${held.map((h) => `@${h}`).join(', ')}` : ''}.`,
    `If your account belongs to ${scope} on Uniweb, restart the engine so it checks in again: uniweb engine stop, then uniweb engine start.`,
    `If it doesn't, an owner of ${scope} adds you there, which publishing under ${scope} needs as well.`,
  ]
}

/**
 * What a project says when its foundation's floor is above the engine's release: a template made for a
 * newer engine, or a teammate's engine that moved first and raised the floor. ⛔ Never a reset, which
 * loses the engine's data and leaves its release as it was.
 *
 * @param {{ floor: string, version: string, refused: boolean, notice: string|null }} p - `refused`: the
 *   engine just refused the registration, its own words above; else its types were registered before
 *   the floor rose. `notice`: the newer release offered, as `engineStanding` says it
 * @returns {string[]} the headline first
 */
export function engineBehindLines({ floor, version, refused, notice }) {
  return [
    refused
      ? `This project needs Application Engine ${floor} or newer, and its engine is release ${version}, which refused its data schemas (above).`
      : `This project was last tested on Application Engine ${floor}, and its engine is release ${version}, so what it uses of the newer one doesn't work here.`,
    ...(refused ? ["Until the engine moves, the site is served, and what its members add and read doesn't work."] : []),
    notice ?? 'No newer release is offered yet. `uniweb dev` says when one is.',
  ]
}

/**
 * Register the foundation's data schemas on the engine when they changed since it last did, with
 * the engine's own key (`engineProcessEnv`).
 *
 * @returns {Promise<'current'|'registered'|'refused'|'nokey'>}
 */
export async function registerTypes({ foundationDir, dir, info }) {
  // The floor rises to this engine's release first, so what registers carries it, and a later
  // publish states what the code was tested against (`./floor.js`). Before the digest, so a newer
  // engine raises it even when no data schema changed.
  const raised = raiseEngineFloor(foundationDir, info)
  if (raised) {
    note(`The foundation's engine floor is now ${raised.floor}${raised.from ? `, up from ${raised.from}` : ''}: package.json's \`uniweb.engine\`, the engine release it was tested against.`)
  }
  const floor = floorAboveEngine(foundationDir, info)
  const sayBehind = (refused) => {
    const { notice } = engineStanding(info, basename(dir))
    const [headline, ...more] = engineBehindLines({ floor, version: info.version, refused, notice })
    warn(headline)
    for (const line of more) console.error(`  ${line}`)
  }
  const digest = typesDigest(foundationDir)
  const held = readRegistered(dir)
  if (held[foundationDir] === digest) {
    if (floor) sayBehind(false)
    return 'current'
  }
  const token = readEngineFile(dir, info, 'cli_token')
  if (!token) {
    warn(`The engine in ${dir} holds no key for the CLI, so the project's data schemas are not registered on it. Start it over: uniweb engine reset --yes`)
    return 'nokey'
  }

  note(held[foundationDir] ? 'The data schemas changed: registering them on the engine…' : 'Registering the project\'s data schemas on the engine…')
  const code = await runRelayed(process.execPath, [CLI, 'register', '--schema-only'], { cwd: foundationDir, env: engineProcessEnv(info, token) })
  if (code === 0) {
    writeRegistered(dir, { ...held, [foundationDir]: digest })
    return 'registered'
  }
  // A floor above the engine's release is why, whatever else would be refused next.
  if (floor) {
    sayBehind(true)
    return 'refused'
  }
  // A refusal for an organization the engine doesn't hold says so in the engine's terms: what it
  // holds, and what changes that. Read after the refusal, to explain it, never to gate one.
  const name = await readFoundationName(foundationDir).catch(() => null)
  const scope = typeof name === 'string' && name.startsWith('@') ? name.split('/')[0] : null
  const orgs = scope ? await engineOrgs(info, token) : null
  if (scope && belongsToScope(scope, orgs) === false) {
    const [headline, ...more] = scopeRefusalLines({ name, scope, held: orgHandles(orgs) })
    warn(headline)
    for (const line of more) console.error(`  ${line}`)
    return 'refused'
  }
  warn(
    `Registering ${relative(process.cwd(), foundationDir) || foundationDir} did not finish (above). Fix what it says, and ` +
      '`uniweb dev` registers again when its types change or when it next starts. If the engine refused a type change ' +
      'its entries can\'t take, start it over: `uniweb engine reset --yes`.'
  )
  return 'refused'
}

/**
 * Send the site's `blueprint.yml` to the engine, once, after its types are registered: how the
 * engine begins — who may sign up, its teams, who adds and sees each type, its public queries, its
 * integrations — named in full as a push names them (`@uniweb/build/uwx`'s `blueprintForWire`).
 *
 * The engine takes it once, as a live backend takes its blueprint once: changing a setting
 * afterwards is the setting's own request (the Solution Owner Console), or `uniweb engine reset`, which takes
 * it again. A `blueprint.yml` edited after it was taken is said, not sent.
 *
 * ⭐ HELD BACK WHILE THE ENGINE WOULD LEAVE A LINE OUT. Since it is taken once, a line naming a type,
 * mapping or compute file none of the site's foundations declares yet (`@uniweb/build/uwx`'s
 * `siteBlueprintWarnings`, the check a push makes) would be lost for good: a first `uniweb dev`
 * before the section that reads `@uniweb/catalog` was written lost the visitors' prices that way.
 * So it waits, says which lines and why, and is sent once they name what the foundations declare —
 * at the next start, or when a re-registration runs while the dev server does (`watchTypes`).
 *
 * @returns {Promise<'sent'|'held'|'waiting'|'none'|'failed'>}
 */
export async function sendBlueprint({ siteDir, foundationDir, extensionDirs = [], dir, info }) {
  const file = join(siteDir, 'blueprint.yml')
  if (!existsSync(file)) return 'none'
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex')
  const held = readRegistered(dir)
  if (held.blueprint) {
    if (held.blueprint !== digest) {
      note('blueprint.yml changed since the engine took it. The engine takes it once: change a setting in its Solution Owner Console, or start over with `uniweb engine reset --yes` to take it as it is now.')
    }
    return 'held'
  }

  let body
  try {
    const { readBlueprint, refuseUnreadableBlueprint, blueprintForWire } = await import('@uniweb/build/uwx')
    const blueprint = readBlueprint(siteDir)
    if (!blueprint) return 'none'
    refuseUnreadableBlueprint(blueprint)
    const { name } = foundationIdentity(foundationDir)
    const scope = name?.startsWith('@') ? name.slice(0, name.indexOf('/')) : null
    // The site's foundations as registered: its primary, then its extensions.
    const foundations = [foundationDir, ...extensionDirs]
      .map(foundationIdentity)
      .filter((f) => f.name && f.version)
      .map((f) => `${f.name}@${f.version}`)
    body = { foundations, blueprint: blueprintForWire(blueprint, scope) }
    const { siteBlueprintWarnings } = await import('@uniweb/build/uwx')
    const leftOut = await siteBlueprintWarnings(siteDir, { scope, foundationDir })
    if (leftOut.length) {
      for (const line of leftOut) warn(line)
      note(
        'blueprint.yml waits: the engine takes it once, and would leave the lines above out for good. ' +
          '`uniweb dev` sends it once they name what the site\'s foundations declare (write the section type that reads ' +
          'the type, or fix or remove the line), when the types are next registered or at its next start.'
      )
      return 'waiting'
    }
  } catch (err) {
    warn(`blueprint.yml was not sent: ${err.message}`)
    return 'failed'
  }

  const origin = originOf(info.api)
  const token = readEngineFile(dir, info, 'cli_token')
  if (!token) {
    warn(`blueprint.yml was not sent: the engine in ${dir} holds no key for the CLI. Start it over: uniweb engine reset --yes`)
    return 'failed'
  }
  let res
  try {
    res = await fetch(`${origin}/dev/backend/blueprint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
  } catch (err) {
    warn(`blueprint.yml was not sent: the engine did not answer (${err.message}).`)
    return 'failed'
  }
  const answer = await res.json().catch(() => null)
  if (res.ok) {
    writeRegistered(dir, { ...readRegistered(dir), blueprint: digest })
    console.error(`${c.green}✓${c.reset} The engine took blueprint.yml.`)
    for (const line of Array.isArray(answer?.left_out) ? answer.left_out : []) {
      warn(`blueprint.yml: ${line.key ?? ''} left out${line.why ? `: ${line.why}` : ''}${line.code ? ` (${line.code})` : ''}`)
    }
    return 'sent'
  }
  if (res.status === 409) {
    writeRegistered(dir, { ...readRegistered(dir), blueprint: digest })
    note('The engine has already taken a blueprint. To take blueprint.yml again: `uniweb engine reset --yes`.')
    return 'held'
  }
  const [headline, ...more] = blueprintRefusalLines(answer?.detail || answer?.title || `HTTP ${res.status}`, info.version)
  warn(headline)
  for (const line of more) console.error(`  ${line}`)
  return 'failed'
}

/**
 * What a blueprint the engine refused says: the engine's reason, what the project is without one, and
 * that the engine may be older than the line it names. The docs describe the newest engine, and the
 * reason reads as a mistake in the file: on 2026-12-22 the `app` template's `staff: admin` met "a level
 * is `read` or `edit`" from engine 1.5.2, which came out before a team could have `admin`.
 *
 * @param {string} reason
 * @param {string} [version] - the engine's release
 * @returns {string[]} the headline first
 */
export function blueprintRefusalLines(reason, version) {
  return [
    `The engine did not take blueprint.yml: ${reason}`,
    'Until it does, every type stays closed to members: they can sign in, and add or read nothing.',
    ...(version ? [`If the docs say the line is right, this engine (${version}) may be from before it: uniweb engine update`] : []),
  ]
}

/** The foundation's name and version, as `register` registered them: `main.js`'s name, else package.json's. */
function foundationIdentity(foundationDir) {
  let pkg = {}
  try {
    pkg = JSON.parse(readFileSync(join(foundationDir, 'package.json'), 'utf8'))
  } catch {
    // none
  }
  let name = null
  for (const main of [join(foundationDir, 'main.js'), join(foundationDir, 'src', 'main.js')]) {
    if (!existsSync(main)) continue
    const m = /\bname\s*:\s*['"]([^'"]+)['"]/.exec(readFileSync(main, 'utf8'))
    if (m) name = m[1]
    break
  }
  return { name: name || pkg.name || null, version: pkg.version || null }
}

/**
 * Tell the engine where its site is served, once the dev server listens: `PUT /dev/backend/site`
 * with the server's origin (`http://localhost:<port>`), as a live site backend is told its site's
 * address. From then on the mail it sends (a sign-up's confirmation, a sign-in link, a reset, an
 * offer) links to `<origin>/?<step>=<token>`, which the site's own page finishes
 * (`@uniweb/sdk`'s `useMailedLink`), instead of to the engine.
 *
 * Sent at every start, since the dev server's port can change from one run to the next; the same
 * origin again changes nothing. It authenticates with the engine's own owner token (`cli-token`,
 * new at every start), so it doesn't depend on which backend the CLI is signed in to. An engine
 * without the route (`404`) is left as it is, quietly.
 *
 * @param {{ dir: string, info: object, url: string }} p - `url`: the address the dev server states
 * @returns {Promise<'told'|'unsupported'|'failed'>}
 */
export async function tellEngineSite({ dir, info, url }) {
  const origin = originOf(url)
  const token = readEngineFile(dir, info, 'cli_token')
  if (!origin || !token) return 'failed'
  let res
  try {
    res = await fetch(`${originOf(info.api)}/dev/backend/site`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ origin }),
    })
  } catch {
    warn(`The engine did not answer, so its mail still links to the engine, not to ${origin}.`)
    return 'failed'
  }
  if (res.status === 404) return 'unsupported'
  if (res.ok) {
    note(`The engine's mail links to ${origin} (verify, sign-in, reset, offers).`)
    return 'told'
  }
  const answer = await res.json().catch(() => null)
  warn(`The engine did not take the site's address ${origin}: ${answer?.detail || answer?.title || `HTTP ${res.status}`}`)
  return 'failed'
}

/**
 * Watch the foundation's source while the dev server runs, and register its types again when what
 * registering sends changes (`typesDigest`); then send `blueprint.yml` if it is still waiting
 * (`sendBlueprint`). Returns a function that stops watching.
 *
 * @param {object} p
 * @param {string} p.foundationDir
 * @param {string} p.dir - the engine's folder
 * @param {object} p.info - its `engine.json`
 * @param {{ siteDir: string, foundationDir: string, extensionDirs: string[] }} [p.blueprint] - the
 *        site whose `blueprint.yml` to send, with its primary foundation and its extensions
 */
export function watchTypes({ foundationDir, dir, info, blueprint = null }) {
  // What `typesDigest` reads, and nothing else: never the foundation's own folder, which holds
  // `dist/` (which registering writes) and `node_modules/`.
  const dirs = [schemasDir(foundationDir), ...metaDirs(foundationDir)].filter(Boolean)
  const files = mainFiles(foundationDir)
  if (!dirs.length && !files.length) return () => {}
  let timer = null
  let running = false
  const changed = () => {
    clearTimeout(timer)
    timer = setTimeout(async () => {
      if (running) return
      running = true
      try {
        // Most edits are to components, which registering does not send: nothing to do.
        if (readRegistered(dir)[foundationDir] === typesDigest(foundationDir)) return
        const registered = await registerTypes({ foundationDir, dir, info })
        if (registered === 'registered' && blueprint && !readRegistered(dir).blueprint) {
          await sendBlueprint({ ...blueprint, dir, info })
        }
      } finally {
        running = false
      }
    }, 800)
  }
  const watchers = [...dirs.map((at) => watch(at, { recursive: true }, changed)), ...files.map((at) => watch(at, changed))]
  return () => {
    clearTimeout(timer)
    for (const w of watchers) w.close()
  }
}

/**
 * A digest of what registering sends that a dev edit changes: the types, `main.js`, and each
 * section type's and layout's `meta.js`, whose `data:` says which types the foundation renders —
 * how an engine counts a type only a backend holds (`@uniweb/catalog`) as the site's.
 */
export function typesDigest(foundationDir) {
  const hash = createHash('sha256')
  const at = schemasDir(foundationDir)
  if (at) {
    for (const file of filesUnder(at)) {
      hash.update(relative(at, file)).update('\0').update(readFileSync(file)).update('\0')
    }
  }
  for (const under of metaDirs(foundationDir)) {
    for (const file of filesUnder(under)) {
      if (!/^meta\.[cm]?js$/.test(basename(file))) continue
      hash.update(relative(foundationDir, file)).update('\0').update(readFileSync(file)).update('\0')
    }
  }
  for (const main of [join(foundationDir, 'main.js'), join(foundationDir, 'src', 'main.js')]) {
    if (existsSync(main)) hash.update('main.js\0').update(readFileSync(main))
  }
  return hash.digest('hex')
}

/** The folders of section types and layouts, in the foundation's source root (`resolveFoundationSrcPath`). */
function metaDirs(foundationDir) {
  const src = resolveFoundationSrcPath(foundationDir)
  return ['sections', 'layouts'].map((kind) => join(src, kind)).filter((at) => existsSync(at) && statSync(at).isDirectory())
}

/** The `main.js` files `typesDigest` reads. */
function mainFiles(foundationDir) {
  return [join(foundationDir, 'main.js'), join(foundationDir, 'src', 'main.js')].filter((at) => existsSync(at))
}

function schemasDir(foundationDir) {
  for (const at of [join(foundationDir, 'src', 'schemas'), join(foundationDir, 'schemas')]) {
    if (existsSync(at) && statSync(at).isDirectory()) return at
  }
  return null
}

function filesUnder(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const at = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...filesUnder(at))
    else if (entry.isFile()) out.push(at)
  }
  return out
}

/**
 * The folders of the site's workspace extensions (`site.yml::extensions`: a name, or a
 * site-relative URL whose first segment names one), found by the build's own rule
 * (`@uniweb/build`'s `findSiteExtension`). An extension loaded from another address is not this
 * project's to register.
 */
async function extensionsOf(sitePath) {
  let declared
  try {
    declared = (yaml.load(readFileSync(join(sitePath, 'site.yml'), 'utf8')) || {}).extensions
  } catch {
    return []
  }
  if (!Array.isArray(declared) || !declared.length) return []
  let build
  try {
    build = await import('@uniweb/build')
  } catch {
    return []
  }
  const dirs = []
  for (const entry of declared) {
    const url = typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? entry.url : null
    if (typeof url !== 'string' || /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) continue
    const name = url.startsWith('/') ? build.extensionNameOf(url)?.name : /^[A-Za-z0-9._-]+$/.test(url) ? url : null
    const dir = name ? build.findSiteExtension(name, sitePath) : null
    if (dir && !dirs.includes(dir)) dirs.push(dir)
  }
  return dirs
}

/** The site's foundation: the folder `site.yml::foundation` names in the workspace, else its first foundation. */
/**
 * The site's foundation on this machine, by the one rule every build and `uniweb dev` follow
 * (`@uniweb/build`'s `detectFoundationType`): a workspace sibling, a `file:` dependency under the
 * name `site.yml` declares, or `foundations/<name>`.
 *
 * ⛔ NEVER A GUESS. Until 2026-12-01 this followed `site.yml::foundation` only when it was a folder,
 * and otherwise took the workspace's first foundation: a site declaring `@proximify/academic`
 * registered another of the workspace's foundations on the engine, and raised that one's engine
 * floor (a developer's report). A foundation that isn't on this machine, or that loads by URL, is
 * not registered, and that is said.
 *
 * @param {string} sitePath
 * @returns {string|null} the foundation's folder
 */
export function foundationOf(sitePath) {
  let named
  try {
    named = (yaml.load(readFileSync(join(sitePath, 'site.yml'), 'utf8')) || {}).foundation
  } catch (err) {
    warn(`site.yml could not be read, so nothing is registered on the engine: ${err.message}`)
    return null
  }
  let found
  try {
    found = detectFoundationType(named, sitePath)
  } catch (err) {
    warn(`The site's foundation isn't one on this machine, so nothing is registered on the engine: ${err.message}`)
    return null
  }
  if (found.type !== 'local' || !found.path) {
    warn(`The site's foundation loads by URL (${found.url ?? named}), so there is none of this project's to register on the engine.`)
    return null
  }
  return found.path
}

function readRegistered(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, REGISTERED), 'utf8')) || {}
  } catch {
    return {}
  }
}

function writeRegistered(dir, value) {
  writeFileSync(join(dir, REGISTERED), JSON.stringify(value, null, 2) + '\n')
}

function portOf(url) {
  try {
    const port = Number(new URL(url).port)
    return Number.isInteger(port) && port > 0 ? port : null
  } catch {
    return null
  }
}

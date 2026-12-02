/**
 * THE ENGINE ON THIS MACHINE — a solution's backend run in a container, one per project, kept
 * outside the project in `~/.uniweb/engines/<name>/`.
 *
 * ⭐ TWO CONTAINER SYSTEMS, ONE ENGINE. Docker runs it with the release's `compose.yaml`; Apple's
 * `container` (macOS 26 and later) runs the same image from the engine's run contract
 * (`./container.js`). `engine setup` picks one (`chooseContainer`, `--container docker|apple`) and
 * writes it to the folder's `.env` as `ENGINE_CONTAINER`, since the engine's data lives in that
 * system's volume: every later verb uses the one the folder names (`containerOf`), and a folder
 * naming none is Docker's.
 *
 * ⭐ THE CLI COMPOSES NOTHING ABOUT IT. The folder holds the engine's own files: the compose file
 * the backend gave (`engine get`), the `.env` the CLI writes for it, and what the engine writes
 * back when it starts — `engine.json` (its addresses, whole: `api`, `records`, `admin`, `ready`,
 * its `home_org`, the owner's `sign_in`), `cli-token` (a CLI session for its owner, new at every
 * start) and `functions-key`. Every address the CLI uses is read from `engine.json`.
 *
 * ⭐ A PROJECT FINDS ITS ENGINE BY ADDRESS. `site.yml::$devBackend.backend` holds the engine's
 * `api` (written by `engine setup`), and the engine is the folder whose `engine.json` states that
 * address (`findEngineFor`). Nothing else in the project names it.
 *
 * ⛔ Outside the project on purpose: `.env`, the token and the functions key are this machine's,
 * and a project's files are committed and shared.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { enginesDir, engineDir, readEngineInfo, originOf } from './on-this-machine.js'
import { runRelayed } from '../utils/closed-reader.js'
import { containerProblem, containerRunning, gatewayAddress, loadArchive, runEngine, stopContainer, wipeContainer } from './container.js'

export { enginesDir, engineDir, readEngineInfo, originOf, engineAtOrigin } from './on-this-machine.js'

/**
 * What runs an engine's container: Docker, with compose, or Apple's `container`. Never "runtime",
 * which in this CLI is the framework's own (`@uniweb/runtime`).
 */
export const CONTAINER_SYSTEMS = ['docker', 'apple']

/** What runs an engine's folder, Docker when it names nothing. */
export function containerOf(dir) {
  return readEnv(dir).ENGINE_CONTAINER === 'apple' ? 'apple' : 'docker'
}

/** Why `system` can't run the engine here, in a sentence a person acts on — or null when it can. */
export function containerSystemProblem(system) {
  return system === 'apple' ? containerProblem() : dockerProblem()
}

/**
 * What runs a new engine: the one asked for, else Apple's `container` when it is running here, else
 * Docker. ⭐ Apple's is preferred where it runs, since it comes with the system and needs no Docker
 * Desktop.
 *
 * @param {string|null} [wanted]
 * @returns {{ system: string, problem: string|null }}
 */
export function chooseContainer(wanted = null) {
  if (wanted) {
    if (!CONTAINER_SYSTEMS.includes(wanted)) {
      return { system: wanted, problem: `--container takes ${CONTAINER_SYSTEMS.join(' or ')}, not ${wanted}.` }
    }
    return { system: wanted, problem: containerSystemProblem(wanted) }
  }
  if (process.platform === 'darwin' && !containerProblem()) return { system: 'apple', problem: null }
  const docker = dockerProblem()
  // Neither runs: on a Mac with Apple's `container` installed, starting it is the shorter way.
  if (docker && process.platform === 'darwin') {
    const apple = containerProblem()
    if (apple && !/not installed/.test(apple)) return { system: 'apple', problem: apple }
  }
  return { system: 'docker', problem: docker }
}

/** Where an engine's container reaches this machine: the host name Docker gives, or Apple's gateway address. */
export function hostFor(system) {
  return system === 'apple' ? gatewayAddress() : 'host.docker.internal'
}

/** A container system as a person names it. */
export function containerLabel(system) {
  return system === 'apple' ? "Apple's container" : 'Docker'
}

/** A name for a project's engine: lowercase letters, digits and dashes, as a compose project takes. */
export function engineNameFor(projectName) {
  const name = String(projectName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return name || 'engine'
}

/**
 * Why Docker can't run the engine here, in a sentence a person acts on — or null when it can.
 *
 * @returns {string|null}
 */
export function dockerProblem() {
  const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 20000 })
  if (info.error?.code === 'ENOENT') {
    const apple = process.platform === 'darwin' ? " On macOS 26 and later, Apple's container runs it too: uniweb engine setup --container apple" : ''
    return `Docker is not installed. Install Docker Desktop (https://www.docker.com/products/docker-desktop/), start it, and run this again.${apple}`
  }
  // ⛔ `--format` exits 0 when the daemon can't be reached, printing no version: the version is the test.
  if (info.status !== 0 || !String(info.stdout || '').trim()) {
    return 'Docker is installed but not running. Start Docker Desktop (or the Docker service), then run this again.'
  }
  const compose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8', timeout: 20000 })
  if (compose.status !== 0) {
    return 'Docker Compose is missing. It comes with Docker Desktop; on Linux, install the `docker-compose-plugin` package.'
  }
  return null
}

/**
 * The engine's `.env`, as a map.
 *
 * @param {string} dir
 * @returns {Record<string, string>}
 */
export function readEnv(dir) {
  const file = join(dir, '.env')
  if (!existsSync(file)) return {}
  const out = {}
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]] = m[2]
  }
  return out
}

/**
 * Set keys in the engine's `.env`, keeping every other line as it is.
 *
 * @param {string} dir
 * @param {Record<string, string|number>} values
 */
export function writeEnv(dir, values) {
  const file = join(dir, '.env')
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : []
  const pending = new Map(Object.entries(values).map(([k, v]) => [k, String(v)]))
  const out = lines.map((line) => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)
    if (m && pending.has(m[1])) {
      const value = pending.get(m[1])
      pending.delete(m[1])
      return `${m[1]}=${value}`
    }
    return line
  })
  while (out.length && out[out.length - 1] === '') out.pop()
  for (const [k, v] of pending) out.push(`${k}=${v}`)
  writeFileSync(file, out.join('\n') + '\n')
}

/**
 * A file the engine wrote beside `engine.json` and named there (`cli_token`, `functions_key`), its
 * content trimmed — or null.
 */
export function readEngineFile(dir, info, key) {
  const at = engineFilePath(dir, info, key)
  if (!at) return null
  try {
    return readFileSync(at, 'utf8').trim() || null
  } catch {
    return null
  }
}

/**
 * Where a file the engine names beside `engine.json` is, when the name stays inside its folder —
 * or null. For a reader that must see the file as it is at each use, as the compute runner reads
 * the functions key, which a reset replaces.
 */
export function engineFilePath(dir, info, key) {
  const name = info?.[key]
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('..')) return null
  return join(dir, name)
}

/**
 * The organizations an engine holds for its owner, as its `GET /dev/orgs` answers with the
 * engine's own key: `{ account_handle, orgs: [{ handle }] }`. Since engine 1.5.1 they are the
 * owner's on the backend that issued the engine, founded at each check-in. Null when the engine
 * can't be read, as when it is stopped.
 *
 * @param {{ api?: string }|null} info - its `engine.json`
 * @param {string|null} token - its `cli_token`
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<{ account_handle?: string|null, orgs?: Array<{ handle?: string }> }|null>}
 */
export async function engineOrgs(info, token, fetchFn = globalThis.fetch) {
  if (!info?.api || !token) return null
  try {
    const res = await fetchFn(`${originOf(info.api)}/dev/orgs`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) return null
    const body = await res.json()
    return body && typeof body === 'object' ? body : null
  } catch {
    return null
  }
}

/** The handles an orgs read names, the account's own first, each once. */
export function orgHandles(envelope) {
  const handles = [envelope?.account_handle, ...(Array.isArray(envelope?.orgs) ? envelope.orgs.map((o) => o?.handle) : [])]
  return [...new Set(handles.filter((h) => typeof h === 'string' && h).map((h) => h.replace(/^@/, '')))]
}

/**
 * The engine whose API is `api` — the one a project's `$devBackend` names — or null.
 *
 * @param {string} api
 * @returns {{ name: string, dir: string, info: object }|null}
 */
export function findEngineFor(api) {
  const want = normalizeUrl(api)
  if (!want || !existsSync(enginesDir())) return null
  for (const name of readdirSync(enginesDir())) {
    const dir = engineDir(name)
    const info = readEngineInfo(dir)
    if (info && normalizeUrl(info.api) === want) return { name, dir, info }
  }
  return null
}

/**
 * The ports every engine on this machine is set to use — its own two, and the dev server's its
 * compute runner is called on — so a new one picks others even while those aren't listening.
 *
 * @returns {Set<number>}
 */
export function claimedPorts() {
  const out = new Set()
  if (!existsSync(enginesDir())) return out
  for (const name of readdirSync(enginesDir())) {
    const env = readEnv(engineDir(name))
    for (const key of ['ENGINE_PORT', 'ENGINE_APP_PORT']) if (/^\d+$/.test(env[key] || '')) out.add(Number(env[key]))
    try {
      const port = Number(new URL(env.UNIWEBD_FUNCTIONS_URL).port)
      if (port) out.add(port)
    } catch {
      // none
    }
  }
  return out
}

/** Whether the engine's own service is running. */
export function engineRunning(dir) {
  if (containerOf(dir) === 'apple') return containerRunning(dir, readEnv(dir))
  const ps = spawnSync('docker', ['compose', 'ps', '--status', 'running', '--services'], { cwd: dir, encoding: 'utf8', timeout: 20000 })
  return ps.status === 0 && ps.stdout.split('\n').map((s) => s.trim()).includes('engine')
}

/**
 * The runner's address with its host made `host`, its port and path kept — or null when there is
 * none to move (compute off) or no host to move it to.
 */
export function runnerUrlFor(url, host) {
  if (!url || !host) return null
  try {
    const u = new URL(url)
    u.hostname = host
    return u.toString()
  } catch {
    return null
  }
}

/**
 * Start the engine and wait until it is healthy, its output relayed: `docker compose up -d --wait`,
 * or on Apple's `container` a new container on its volume (`./container.js`).
 * Its images are loaded first when its folder holds ones not loaded yet (`loadImages`).
 *
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
export async function startEngine(dir) {
  const images = await loadImages(dir)
  if (images.error) {
    console.error(`\x1b[31m✗\x1b[0m ${images.error}`)
    return false
  }
  if (containerOf(dir) === 'apple') {
    // The runner's address is the gateway's as Apple's `container` states it now, and so is the host
    // the engine checks in through when its backend is on this machine (`./container.js`).
    const host = hostFor('apple')
    const url = runnerUrlFor(readEnv(dir).UNIWEBD_FUNCTIONS_URL, host)
    if (url) writeEnv(dir, { UNIWEBD_FUNCTIONS_URL: url })
    if (host) writeEnv(dir, { UNIWEBD_ENGINE_HOST: host })
    const problem = await runEngine(dir, readEnv(dir), waitReady)
    if (problem) console.error(`\x1b[31m✗\x1b[0m ${problem}`)
    return !problem
  }
  return (await runRelayed('docker', ['compose', 'up', '-d', '--wait'], { cwd: dir })) === 0
}

/** Docker's name for this machine's architecture, as a release names its images. */
const DOCKER_ARCH = { x64: 'amd64', arm64: 'arm64' }

/**
 * Load the engine's images into its container system from the archive its folder holds for this machine
 * (`images-<arch>.tar.gz`, as a release carries them), once per archive: a later start, or a
 * folder with no archive (images built or pulled another way), loads nothing.
 *
 * @param {string} dir
 * @returns {Promise<{ loaded?: string, error?: string }>}
 */
export async function loadImages(dir) {
  const archives = existsSync(dir) ? readdirSync(dir).filter((f) => /^images-[A-Za-z0-9_-]+\.tar\.gz$/.test(f)) : []
  if (!archives.length) return {}
  const arch = DOCKER_ARCH[process.arch] || process.arch
  const file = archives.find((f) => f === `images-${arch}.tar.gz`)
  if (!file) {
    return { error: `The engine's images in ${dir} are for ${archives.map((f) => f.slice(7, -7)).join(', ')}, not this machine (${arch}). Get them again: uniweb engine update ${dir}` }
  }
  const at = join(dir, file)
  const { size, mtimeMs } = statSync(at)
  const system = containerOf(dir)
  // Each system keeps images of its own, so the stamp names the one they went into.
  const stamp = `${system === 'docker' ? '' : `${system}:`}${file}:${size}:${Math.round(mtimeMs)}`
  const marker = join(dir, '.images-loaded')
  if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === stamp) return {}
  const label = containerLabel(system)
  console.log(`\x1b[36m→\x1b[0m Loading the engine's images into ${label} (${file})…`)
  const loaded = system === 'apple' ? await loadArchive(dir, file) : (await runRelayed('docker', ['load', '-i', file], { cwd: dir })) === 0
  if (!loaded) return { error: `${label} could not load ${at}.` }
  writeFileSync(marker, stamp + '\n')
  return { loaded: file }
}

/** The engine's guide for the agent working on its project: the `AGENTS.md` its files carry, else `README.md`. */
export function engineGuidePath(dir) {
  for (const name of ['AGENTS.md', 'README.md']) {
    const at = join(dir, name)
    if (existsSync(at)) return at
  }
  return null
}

/** Stop it, keeping its data. */
export async function stopEngine(dir) {
  if (containerOf(dir) === 'apple') return stopContainer(dir, readEnv(dir))
  return (await runRelayed('docker', ['compose', 'stop'], { cwd: dir })) === 0
}

/** Remove its containers and its data (`down -v`): what `reset` starts over from. */
export async function wipeEngine(dir) {
  if (containerOf(dir) === 'apple') return wipeContainer(dir, readEnv(dir))
  return (await runRelayed('docker', ['compose', 'down', '-v'], { cwd: dir })) === 0
}

/**
 * Wait until `url` answers 2xx, or `ms` pass.
 *
 * @param {string} url
 * @param {number} [ms]
 * @returns {Promise<boolean>}
 */
export async function waitReady(url, ms = 60000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) })
      if (res.ok) return true
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

/**
 * Ports a browser's and Node's `fetch` refuse to call (the WHATWG fetch standard's bad ports, those
 * above 1023): an engine or a runner on one would run and never be reached.
 */
const FETCH_REFUSES = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080])

/**
 * A port nothing on this machine listens on, from `start` up — `count` of them in a row, none of
 * them one `fetch` refuses.
 *
 * @param {number} start
 * @param {number} [count]
 * @param {Set<number>} [avoid] - ports already chosen for something else
 * @returns {Promise<number>} the first of them
 */
export async function freePorts(start, count = 1, avoid = new Set()) {
  for (let port = start; port < start + 1000; port++) {
    let all = true
    for (let i = 0; i < count; i++) {
      if (avoid.has(port + i) || FETCH_REFUSES.has(port + i) || !(await portFree(port + i))) {
        all = false
        break
      }
    }
    if (all) return port
  }
  throw new Error(`No free port between ${start} and ${start + 1000}.`)
}

/**
 * Free on loopback and on every interface: a port a container system publishes may be bound on either, and a
 * bind on one can succeed beside the other's.
 */
async function portFree(port) {
  return (await bindable(port, '127.0.0.1')) && (await bindable(port, '0.0.0.0'))
}

function bindable(port, host) {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, host, () => server.close(() => resolve(true)))
  })
}

function normalizeUrl(url) {
  try {
    const u = new URL(url)
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
  } catch {
    return null
  }
}

/**
 * THE ENGINE ON APPLE'S `container` — the same engine image, run without compose.
 *
 * Compose is Docker's: Apple's `container` (macOS 26 and later) runs one container from a command
 * line. The engine is one container from one image, so the CLI runs it from the engine's run
 * contract, which is the same under Docker and here:
 *
 *   - the image `compose.yaml` names for its `engine` service, loaded from the release's archive;
 *   - `--init`, and the engine's two ports published on loopback only;
 *   - the variables the CLI wrote to `.env`: `ENGINE_HANDLE`, `ENGINE_PORT`, `ENGINE_APP_PORT`,
 *     `UNIWEBD_FUNCTIONS_URL` and, when set, `UNIWEBD_ENGINE_HOST` and `ENGINE_STRIPE_LISTEN_SECRET`;
 *   - one named volume at `/var/lib/postgresql`, which holds everything the engine keeps;
 *   - the engine's folder at `/engine-out`, where it writes `engine.json`, `cli-token` and
 *     `functions-key`;
 *   - ready when `GET http://127.0.0.1:$ENGINE_PORT/health/ready` answers 200.
 *
 * ⭐ A START RUNS A NEW CONTAINER ON THE SAME VOLUME. What the engine keeps is in its volume, so a
 * start removes the container the last one left and runs another, with the `.env` as it is now,
 * as `docker compose up` recreates a service whose settings changed. ⛔ Never two containers on
 * one volume: the old one is removed before the new one runs.
 *
 * ⭐ THE HOST, FROM A CONTAINER. Apple's `container` gives a container no name for the machine it runs
 * on, and reaches it only at its network's gateway address, on a listener bound to that address,
 * not on loopback. So a start writes `UNIWEBD_FUNCTIONS_URL` with the gateway address it
 * states at that moment, and `uniweb dev`'s compute runner listens there (`../engine/dev.js`).
 * It writes the same address as `UNIWEBD_ENGINE_HOST`, the host the engine puts in place of a
 * loopback one in the address it checks in at: the `host.docker.internal` it takes otherwise
 * doesn't resolve here (measured 2026-12-01, Apple's `container` 1.7.1). A backend on this machine
 * is reached there only on a listener bound to that address, as the compute runner is.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'
import { basename, join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import yaml from 'js-yaml'
import { runRelayed } from '../utils/closed-reader.js'

/** The network the engine runs on: Apple's default one. The engine talks to nothing but the host. */
const NETWORK = 'default'

/** Where the engine keeps everything, in its volume (the run contract). */
const DATA_AT = '/var/lib/postgresql'

/** Where the engine writes what the CLI reads (the run contract). */
const OUT_AT = '/engine-out'

/** Seconds Postgres is given to close cleanly when the engine stops. */
const STOP_SECONDS = 30

function run(args, timeout = 20000) {
  return spawnSync('container', args, { encoding: 'utf8', timeout })
}

/**
 * Why Apple's `container` can't run the engine here, in a sentence a person acts on — or null.
 *
 * @returns {string|null}
 */
export function containerProblem() {
  if (process.platform !== 'darwin') return "Apple's container runs only on macOS."
  const status = run(['system', 'status', '--format', 'json'])
  if (status.error?.code === 'ENOENT') {
    return "Apple's container is not installed. Install it (https://github.com/apple/container/releases, or `brew install container`), start it with `container system start`, and run this again."
  }
  try {
    if (status.status === 0 && JSON.parse(status.stdout).status === 'running') return null
  } catch {
    // said below
  }
  return "Apple's container is installed but not running. Start it: container system start"
}

/** The container's name and its volume's, from the engine's name. */
export function namesOf(dir, env) {
  const name = `uniweb-engine-${env.ENGINE_NAME || basename(dir)}`
  return { container: name, volume: `${name}-data` }
}

/** The container's state (`running`, `stopped`), or null when there is none. */
function stateOf(name) {
  const got = run(['inspect', name])
  if (got.status !== 0) return null
  try {
    return JSON.parse(got.stdout)?.[0]?.status?.state ?? null
  } catch {
    return null
  }
}

/** Whether the engine's container is running. */
export function containerRunning(dir, env) {
  return stateOf(namesOf(dir, env).container) === 'running'
}

/**
 * The address a container reaches this machine at: its network's gateway, as Apple's `container` states
 * it now — or null.
 *
 * @returns {string|null}
 */
export function gatewayAddress() {
  const got = run(['network', 'inspect', NETWORK])
  if (got.status !== 0) return null
  try {
    const gateway = JSON.parse(got.stdout)?.[0]?.status?.ipv4Gateway
    return typeof gateway === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(gateway) ? gateway : null
  } catch {
    return null
  }
}

/**
 * The image the engine's `compose.yaml` names for its `engine` service: the release says which
 * image is the engine, so it is read, never written here.
 *
 * @param {string} dir
 * @returns {string|null}
 */
export function engineImage(dir) {
  const file = join(dir, 'compose.yaml')
  if (!existsSync(file)) return null
  try {
    const image = yaml.load(readFileSync(file, 'utf8'))?.services?.engine?.image
    return typeof image === 'string' && image ? image : null
  } catch {
    return null
  }
}

/**
 * `container run`'s arguments for the engine, from the run contract and the `.env`.
 *
 * @param {object} p
 * @param {string} p.dir
 * @param {Record<string, string>} p.env
 * @param {string} p.image
 * @returns {string[]}
 */
export function runArgs({ dir, env, image }) {
  const { container, volume } = namesOf(dir, env)
  const args = ['run', '-d', '--name', container, '--init', '--network', NETWORK]
  for (const key of ['ENGINE_PORT', 'ENGINE_APP_PORT']) {
    const port = env[key]
    if (/^\d+$/.test(port || '')) args.push('-p', `127.0.0.1:${port}:${port}`)
  }
  for (const key of ['ENGINE_HANDLE', 'ENGINE_PORT', 'ENGINE_APP_PORT', 'UNIWEBD_FUNCTIONS_URL']) {
    args.push('-e', `${key}=${env[key] ?? ''}`)
  }
  if (env.UNIWEBD_ENGINE_HOST) args.push('-e', `UNIWEBD_ENGINE_HOST=${env.UNIWEBD_ENGINE_HOST}`)
  if (env.ENGINE_STRIPE_LISTEN_SECRET) args.push('-e', `ENGINE_STRIPE_LISTEN_SECRET=${env.ENGINE_STRIPE_LISTEN_SECRET}`)
  args.push('-v', `${volume}:${DATA_AT}`, '-v', `${dir}:${OUT_AT}`, image)
  return args
}

/** Load an images archive into Apple's `container`. */
export async function loadArchive(dir, file) {
  return (await runRelayed('container', ['image', 'load', '-i', file], { cwd: dir })) === 0
}

/**
 * Run the engine: its volume made the first time, the container the last start left removed, a
 * new one run with the `.env` as it is now, and ready once its health answers.
 *
 * @param {string} dir
 * @param {Record<string, string>} env - the `.env`, its runner address already for this network
 * @param {(url: string, ms?: number) => Promise<boolean>} waitReady
 * @returns {Promise<string|null>} why it did not start, or null
 */
export async function runEngine(dir, env, waitReady) {
  if (!env.ENGINE_HANDLE) return `${join(dir, '.env')} sets no ENGINE_HANDLE, the handle the engine is made under.`
  const image = engineImage(dir)
  if (!image) return `${join(dir, 'compose.yaml')} names no image for its engine service.`
  const { container, volume } = namesOf(dir, env)

  if (run(['volume', 'inspect', volume]).status !== 0) {
    const made = run(['volume', 'create', volume])
    if (made.status !== 0) return `The engine's volume ${volume} could not be made: ${String(made.stderr || '').trim()}`
  }
  const state = stateOf(container)
  if (state === 'running') await runRelayed('container', ['stop', '-t', String(STOP_SECONDS), container], { cwd: dir })
  if (state) {
    const removed = run(['rm', container])
    if (removed.status !== 0) return `The engine's last container ${container} could not be removed: ${String(removed.stderr || '').trim()}`
  }
  if ((await runRelayed('container', runArgs({ dir, env, image }), { cwd: dir })) !== 0) return 'Apple\'s container could not run the engine (above).'
  // Its first start founds it, which compose allows three minutes for.
  if (!(await waitReady(`http://127.0.0.1:${env.ENGINE_PORT}/health/ready`, 180000))) {
    // ⚠️ Measured 2026-11-30: the engine was ready inside its container, and every connection from
    // this machine failed (Apple's runtime logged `No route to host`) until Apple's container was
    // allowed under macOS's Local Network privacy setting and restarted.
    return (
      `The engine did not answer at http://127.0.0.1:${env.ENGINE_PORT}/health/ready. Its log: container logs ${container}. ` +
      "If the log says it is ready, macOS is keeping this machine from reaching it: allow Apple's container in " +
      'System Settings → Privacy & Security → Local Network, then run `container system stop` and `container system start`.'
    )
  }
  return null
}

/** Stop the engine, keeping its data. */
export async function stopContainer(dir, env) {
  const { container } = namesOf(dir, env)
  if (stateOf(container) !== 'running') return true
  return (await runRelayed('container', ['stop', '-t', String(STOP_SECONDS), container], { cwd: dir })) === 0
}

/** Remove the engine's container and its volume: what `reset` starts over from. */
export async function wipeContainer(dir, env) {
  const { container, volume } = namesOf(dir, env)
  if (!(await stopContainer(dir, env))) return false
  if (stateOf(container) && run(['rm', container]).status !== 0) return false
  if (run(['volume', 'inspect', volume]).status === 0 && run(['volume', 'rm', volume]).status !== 0) return false
  return true
}

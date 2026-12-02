/**
 * The engine's check-in with the backend that issued it: the CLI's half.
 *
 * ⭐ AT SETUP, BEFORE THE FIRST START. The CLI asks the backend it is signed in to for the engine's
 * token (`POST /dev/engine/token`, with its session and no body) and writes the answer as it came,
 * `check-in.json`, mode 600, in the engine's folder. The engine reads it at each start and checks
 * in with that backend then and about once a day; its lease lets a first start offline work. One
 * token per engine: a folder that already holds one keeps it.
 *
 * ⭐ THE ENGINE SAYS WHETHER IT SERVES. While it serves nothing, its `engine.json` holds `refused`
 * (a `reason`, a `detail`, and `accept_url` or `lease_until` where they apply), and every request
 * but `/health/*` answers `503`. `latest` is the release its backend offers now: a notice, never an
 * update. `engineStanding` reads both, for `uniweb engine setup | start | status`, `uniweb dev` and
 * `uniweb engine register` to say.
 *
 * ⚖️ A backend that offers no engine, or has no such route yet, answers the token request `404`.
 * Setup then goes on without a check-in, and the engine itself says, once started, whether its
 * release needs one, so a release from before the check-in still runs.
 *
 * @module
 */

import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The file the engine reads its token, its check-in address and its first lease from. */
export const CHECK_IN_FILE = 'check-in.json'

const TOKEN_ROUTE = '/dev/engine/token'

/**
 * Get the engine's token from the backend `client` talks to and write it into the engine's folder.
 *
 * @param {string} dir - the engine's folder
 * @param {{ request: Function, origin: string }} client - a `BackendClient`, signed in
 * @returns {Promise<{ made: true } | { kept: true } | { none: string } | { refused: string, accept?: string, licence?: true }>}
 *   `made` once written; `kept` when the folder holds one already; `none` when the backend gives
 *   none, offering no engine or no such route (go on: the engine says whether it needs one);
 *   `refused` with what to say, as sent
 */
export async function makeCheckIn(dir, client) {
  const file = join(dir, CHECK_IN_FILE)
  if (existsSync(file)) return { kept: true }
  let res
  try {
    res = await client.request(TOKEN_ROUTE, { method: 'POST' })
  } catch (err) {
    return { refused: `The engine's check-in could not be asked of ${client.origin}: ${err.message}` }
  }
  const text = await res.text().catch(() => '')
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    // said below
  }
  if (res.status === 201 || res.status === 200) {
    if (!body || typeof body !== 'object' || typeof body.token !== 'string' || !body.token) {
      return { refused: `${client.origin} answered the engine's check-in without a token.` }
    }
    // As it came: the engine reads it, and the CLI interprets none of it.
    writeFileSync(file, text, { mode: 0o600 })
    chmodSync(file, 0o600)
    return { made: true }
  }
  if (res.status === 404) return { none: `${client.origin} gives no engine check-in, so this one has none.` }
  if (res.status === 401) return { refused: `Your session on ${client.origin} is not accepted. Sign in again: uniweb login` }
  // Marked, so setup can show the licence and take the person's yes (`./licence.js`).
  if (res.status === 403 && body?.reason === 'engine_licence_not_accepted') {
    return { refused: body.detail || "Accept the engine's licence first.", accept: body.accept_url, licence: true }
  }
  return { refused: `${client.origin} refused the engine's check-in: HTTP ${res.status}${body?.detail ? `, ${body.detail}` : ''}` }
}

/**
 * What an engine's `engine.json` says of it: whether it serves, what to say when it doesn't, and
 * a newer release its backend offers.
 *
 * @param {object|null|undefined} info - `engine.json`
 * @param {string} name - the engine's name, for the commands it names
 * @returns {{ serving: boolean, refusal: string[]|null, notice: string|null }} `refusal` is lines
 *   to show, the first the headline
 */
export function engineStanding(info, name) {
  const refused = info?.refused
  const latest = typeof info?.latest === 'string' ? info.latest : null
  const notice = latest && newer(latest, info?.version)
    ? `Engine release ${latest} is offered${info?.version ? `; ${name} runs ${info.version}` : ''}. To move to it: uniweb engine update ${name}`
    : null
  if (!refused || typeof refused !== 'object') return { serving: true, refusal: null, notice }

  const reason = typeof refused.reason === 'string' ? refused.reason : 'engine_refused'
  const lines = [`The engine ${name} serves nothing: ${refused.detail || reason} (${reason})`]
  const restart = `uniweb engine stop ${name}, then uniweb engine start ${name}`
  if (refused.accept_url) lines.push(`Accept the licence here: ${refused.accept_url}. Then: ${restart}`)
  if (reason === 'engine_lease_lapsed') {
    lines.push(`${refused.lease_until ? `Its lease ended ${refused.lease_until}. ` : ''}It checks in again when it starts with this machine online: ${restart}`)
  } else if (reason === 'engine_check_in_missing') {
    lines.push(`It has no check-in. Make one, signed in: uniweb engine update ${name}`)
  } else if (reason === 'engine_release_not_listed' || reason === 'engine_release_withdrawn') {
    // The release its backend offers, or none: since backend 1.5.2 a backend whose newest release
    // was withdrawn offers none, never an older one, whose binary would refuse the engine's data.
    // Then there is nothing to move to until a newer release is offered.
    lines.push(latest
      ? `Move it to release ${latest}, the one its backend offers now: uniweb engine update ${name}`
      : `Its backend offers no release to move to yet. Once it offers one, uniweb engine status names it, and uniweb engine update ${name} moves the engine to it.`)
  } else if (reason === 'engine_token_refused') {
    lines.push(`Its backend no longer takes its token. Get it a new one, signed in: uniweb engine update ${name}`)
  }
  return { serving: false, refusal: lines, notice }
}

/**
 * Whether release `a` is newer than `b`, by MAJOR.MINOR.PATCH, what follows a `+` ignored. A `b`
 * that names no release, or none at all, is older than every release.
 */
function newer(a, b) {
  const parse = (v) => /^(\d+)\.(\d+)\.(\d+)(?:\+.*)?$/.exec(typeof v === 'string' ? v : '')?.slice(1, 4).map(Number) ?? null
  const x = parse(a)
  if (!x) return false
  const y = parse(b)
  if (!y) return true
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}

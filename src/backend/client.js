/**
 * BackendClient — the single front door to the Uniweb backend.
 *
 * Every CLI verb that talks to the backend (register, push, pull, clone, org,
 * login — and, as the consolidation proceeds, publish/deploy)
 * goes through one instance of this client instead of hand-rolling
 * `fetch(… Authorization: Bearer …)` against a per-command default origin. It
 * owns the three things that were previously scattered across a dozen files:
 *
 *   1. ORIGIN   — where the backend is. resolveBackendOrigin(): UNIWEB_SERVER >
 *                 the backend you are logged in to > the default backend (below).
 *                 Each is reduced to its origin, http(s) only. *(This named a
 *                 `--backend` flag as the first tier until 2026-10-05; the verbs
 *                 lost that flag on 2026-09-21.)*
 *   2. AUTH     — the opaque session bearer (utils/registry-auth.js). Resolved
 *                 LAZILY on the first authed call, so dry-runs and fully-local
 *                 work never trigger a login.
 *   3. REQUESTS — one request() helper (auth header, query params, body
 *                 content-type) plus a typed method per backend operation.
 *
 * The legacy platform paths (the old per-verb URL resolvers, the separate
 * token-based auth, and the remote/local registry classes) are deliberately
 * NOT represented here — consolidating every verb onto this client is what
 * retires them.
 *
 * During Phase 1 the typed methods delegate to the existing, well-tested
 * helpers (registry-auth.js, registry-orgs.js, code-upload.js); those modules
 * move under backend/ as the consolidation lands, leaving this client as their
 * single home.
 */

import { getRegistryApiBaseUrl, loginCommand } from '../utils/config.js'
import { engineAtOrigin } from '../engine/on-this-machine.js'
import {
  ensureRegistryAuth,
  fetchMe,
  readRegistryAuth,
  isExpired
} from '../utils/registry-auth.js'
import {
  fetchOrgs as fetchOrgsImpl,
  createOrg as createOrgImpl
} from '../utils/registry-orgs.js'
import { uploadFoundationCode, uploadVendorFile } from '../utils/code-upload.js'
import { uploadSiteAssets } from '../utils/asset-upload.js'

/**
 * Resolve the backend a command talks to:
 *
 *   1. UNIWEB_SERVER env — the override for automation (CI, scripts), one process
 *   2. ⭐ the backend the user is LOGGED IN TO — the one session there is
 *   3. the default backend — ~/.uniweb/config.json `registryApiUrl`, else uniweb.app —
 *      where the command's first request then asks the user to log in
 *
 * ⭐ **That is the whole ladder, for every command** *[Diego, 2026-09-21: "push and pull
 * are also meant to go to the backend you are logged into" · "We do not allow any
 * communication with backend if the user is not logged into a backend. The default
 * backend for login, if not specified, is uniweb.app" · switching "via login to another
 * backend is good, and the only way to switch"]*. Logging in is how a backend is chosen.
 *
 * ⛔ **No `--backend` tier, and no project tier.** The backend verbs had a per-command
 * `--backend` until 2026-09-21 — it predates per-backend sessions, when one session
 * slot made "aim this one command elsewhere" a flag's job; switching is a login now, and
 * a script aims with UNIWEB_SERVER without touching the machine's login. A
 * project's sync.json and deploy.yml routed commands too, until the same day.
 * A backend flag survives only where it SELECTS rather than routes — `--server`, `--backend`
 * until 2026-10-07: `login` (where to log
 * in) and `forget` (which backend's records to remove). `logout` needs none: there is
 * one session.
 *
 * ⛔ **Never a developer's own engine through the login** [Diego, 2026-11-30: "developers should
 * not login to the local server"]. The CLI never signs in to an engine `uniweb engine setup` made
 * (`index.js` refuses the login), so one the session names was left by an earlier `engine setup`,
 * and a command following it would publish to the engine. It stops, naming the login that puts the
 * CLI back on Uniweb. A process aimed at the engine with UNIWEB_SERVER is let through: that is how
 * `uniweb dev` registers the project's data schemas there, with the engine's own key.
 *
 * @returns {string} a bare origin with no trailing slash
 * @throws {Error} when the login names an engine on this machine
 */
export function resolveBackendOrigin() {
  const origin = getRegistryApiBaseUrl()
  if (!process.env.UNIWEB_SERVER) {
    const local = engineAtOrigin(origin)
    if (local) {
      throw new Error(
        `The CLI is signed in to ${origin}, the engine ${local.name} on this machine, as an earlier \`uniweb engine setup\` left it. ` +
          'A site runs against it with `uniweb dev`, which registers your data schemas there itself, and is published to Uniweb. ' +
          'Sign in to Uniweb: uniweb login'
      )
    }
  }
  return origin
}

/**
 * The fallback capability doc for when `GET /dev/config` was not asked for (no
 * credential in hand) or did not answer. Keeps the client non-breaking.
 *
 * ⭐ **It is EMPTY, and that is the accurate shape.** The CLI reads only that document's
 * `siteContent` key lists — `queryFields`, `pageFields`, `settingsFields` — and their absence
 * is meaningful: unknown means a push sends no optional key, which every deployment accepts,
 * rather than claiming a deployment takes one. Every other key that used to sit here had no
 * reader. *(The leaf named here was `delivery.siteSubscriptionRequired` until 2026-09-26; it
 * went 2026-08-30.)*
 *
 * ⛔ **Do not restore a key "for completeness".** A default for a field nothing reads is
 * a reader waiting to happen, and it is how this file came to describe a client that
 * discovered its backend's gateway base, asset base and login path — none of which was
 * ever true. The removals, and why each was not merely unused but wrong:
 *
 *   `gatewayBase`  sat here UNREAD until 2026-07-29. A serve location is read from the
 *                  response that carries it (an upload plan's `serve_base`, an asset
 *                  entry's `serve_url`, a payload's `config.base`) — never from a
 *                  handshake, which cannot know a per-response answer.
 *   `assetBase`    until 2026-08-17: one production host, hardcoded, applied to every
 *                  deployment the CLI can be pointed at. Read only to compose an asset
 *                  URL the plan already returns verbatim. Reader and composer both gone.
 *   `runtime`      until 2026-08-22. A backend does not hold runtimes — a version comes
 *                  from a CDN — so there is no installed set to report. What a site gets
 *                  follows from its foundation's floor (`info.runtime`, at register).
 *   `auth`         `loginPath` was never read: the login path is a constant in
 *                  `utils/registry-auth.js`, and the ORIGIN comes from the resolution
 *                  ladder, so the CLI is never told where to log in — it is born knowing.
 *   `delivery`     `deploy` and `broker` had no reader. `publish` had one, but it could
 *                  never refuse: the backend sent a literal true for every deployment,
 *                  so the gate read a constant. Removed on both sides 2026-08-30.
 *   `assets`       `supported` had no reader; the asset lane reports its own capability
 *                  through the upload plan it returns.
 */
export const DISCOVERY_DEFAULTS = {}

/**
 * The header a request names its WORKSPACE with — the unit it works in.
 *
 * ⭐ `@<handle>`, the `@` required: a bare value is read as a unit's uuid — the spelling
 * for a workspace with no handle — so the two can never be mistaken for each other.
 * Every `/dev` route accepts it; the client names it on the routes that work in a workspace,
 * the site routes and `/dev/entities` (`namesWorkspace`). ⛔ It replaced `?as_org=` (2026-09-23), which
 * only routes that declared it accepted — the rest answered `400`.
 */
export const WORKSPACE_HEADER = 'x-uniweb-workspace'

/**
 * The header naming where a push's content came from — the commit it was made from — and
 * where a pull's content last came from, as the backend recorded it.
 *
 * ⭐ Opaque to the backend: it stores the value a push sends, with the version that push
 * produced, and returns it on every pull of that entity. A copy whose history holds that
 * commit merges from it (`utils/sync-point.js`) — the precise base, for a teammate or a
 * fresh clone that never saw the push. Absent on a pull, there is simply no such base.
 */
export const SOURCE_HEADER = 'x-uniweb-source'
const sourceHeaders = (source) => (source ? { [SOURCE_HEADER]: source } : {})

/**
 * Whether a request works IN a workspace — a site route, `/dev/site…`; `/dev/entities…`,
 * which acts on entities of the workspace it names (an entity outside it is refused, `409`);
 * or `/dev/connections…`, the network connections the caller reaches in the workspace it
 * names, where a consent started is recorded too.
 *
 * Only those name one. Every `/dev` route accepts the header, but registration reads
 * none (the `@scope` in the name decides, membership-gated), `/dev/assets` reads none
 * (a charge lands on the entity's own workspace), and auth, orgs and config are about
 * the account. Naming the site's workspace there would be harmless and meaningless —
 * and a workspace that is refused (`400`/`403`) would then fail a registration that
 * never involved it.
 *
 * @param {string} path - leading-slash path
 * @returns {boolean}
 */
export function namesWorkspace(path) {
  return /^\/dev\/(site|entities|connections)(\/|$)/.test(String(path))
}

/**
 * A workspace as it may be written — `@acme`, `acme`, `@acme/…` — as the header's
 * `@acme`; null for none (the personal workspace, which a request names by omission).
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function workspaceHandle(value) {
  const h =
    typeof value === 'string' ? value.trim().replace(/^@/, '').replace(/\/.*$/, '') : ''
  return h ? `@${h}` : null
}

const UNIT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Whether `value` is shaped like a unit's uuid — how the header names a unit with no handle. */
export function isUnitUuid(value) {
  return typeof value === 'string' && UNIT_UUID.test(value.trim())
}

/**
 * A workspace as a sentence names it: `@acme`, `the unit <uuid>`, or `your personal
 * workspace` — for null, and for a login's stored `personal`.
 */
export function describeWorkspace(workspace) {
  if (!workspace || workspace === 'personal') return 'your personal workspace'
  return workspace.startsWith('@') ? workspace : `the unit ${workspace}`
}

/**
 * A workspace as the header names it — `@handle`, or a unit's bare uuid when the unit
 * has no handle — or null for none.
 *
 * ⚠️ A bare value is taken for a uuid only when it is shaped like one, and our own
 * handle grammar admits uuid-shaped handles (3–39 lowercase letters, digits, hyphens).
 * So a HANDLE reaches this already dressed — `--org` through `namedWorkspace`
 * (`workspace.js`), a login's choice as stored — and a bare uuid here is a unit.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function workspaceHeader(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const v = value.trim()
  return !v.startsWith('@') && UNIT_UUID.test(v) ? v : workspaceHandle(v)
}

/**
 * The site is in another workspace than the one this command works in.
 *
 * ⛔ **Stopping is the point, and nothing is adopted.** A command works in ONE workspace —
 * the one chosen with the login (`workspace.js`) — and a site outside it is refused, not
 * worked on anyway *[Diego, 2026-09-23: "that's the intent of the workspace concept"]*.
 * It is the backend's `409` that decides it, never a handle comparison here: a site in
 * `@acme/labs` is legitimately worked on from `@acme`. ⚠️ *Until 2026-09-23 a workspace
 * nobody had named was adopted from the `409` and the request retried.*
 */
export class WorkspaceMismatchError extends Error {
  /**
   * @param {{ named: string|null, answer: string|null, nowhere?: boolean, source?: string, origin?: string|null, message?: string|null }} p -
   *   the workspace the request named and the one the backend named (`@handle`, a unit's
   *   uuid, null for personal), where the named one came from (`workspace.js`), and the
   *   backend — a login that switches must name it unless it is the default (`loginCommand`).
   *   `nowhere`: the backend named NO workspace the caller may open (`workspace: null`), so
   *   there is nothing to switch to. `message` replaces the sentence (`WorkspaceRefusedError`).
   */
  constructor({ named, answer, nowhere = false, source = 'login', origin = null, message = null }) {
    const where = (w) =>
      !w ? 'your personal workspace' : w.startsWith('@') ? w : `the unit ${w}`
    // How to work in the site's workspace, said for the way this one was chosen. A unit with
    // no handle is named by its uuid, as the header names it. ⛔ *Until 2026-10-22 this said
    // "It has no handle, so the CLI cannot work in it": a login could choose only what the
    // orgs read listed, and that list left handle-less units out (`workspace.js`).*
    const switchTo = !answer
      ? { flag: 'pass --personal', env: 'set UNIWEB_WORKSPACE=personal' }
      : { flag: `pass --org ${answer}`, env: `set UNIWEB_WORKSPACE=${answer}` }
    const login = !answer ? `${loginCommand(origin)} --personal` : `${loginCommand(origin)} --org ${answer}`
    const fix =
      source === 'flag'
        ? `To work on it, ${switchTo.flag}.`
        : source === 'env'
          ? `To work on it, ${switchTo.env}.`
          : `To work on it: ${login}`
    const why = source === 'flag' ? ' (named on this command)' : source === 'env' ? ' (UNIWEB_WORKSPACE)' : ''
    super(
      message ??
        (nowhere
          ? `This site is not in a workspace you can open${origin ? ` on ${origin}` : ''}, so it cannot be worked on from here — there is none to switch to.`
          : `This site is in ${where(answer)}, and you are working in ${where(named)}${why}. ${fix}`)
    )
    this.name = 'WorkspaceMismatchError'
    this.status = 409
    this.named = named
    this.answer = answer
    this.nowhere = nowhere
    this.source = source
  }
}

/**
 * The workspace this command named is not one it may open — `403`, `op: "act_as_unit"`.
 *
 * ⭐ The header admits exactly the workspaces the account may open: an organization it is a
 * direct member of, and not an archived one — its own members included [backend, 2026-10-16].
 * So a login whose workspace was archived after it was chosen hears this on every site
 * request. ⛔ It is not a refused credential, and "log in again" is the wrong advice for it:
 * the session is fine, the workspace is not.
 *
 * ⭐ Keyed on `op`, never on `title`, which is the `"Forbidden"` every denial shares; and only for
 * a request that named a workspace, the one kind that can answer it [backend, 2026-10-16].
 *
 * A kind of `WorkspaceMismatchError` because every caller treats the two alike — the command
 * stops and says how to choose — except `siteState`: a refused workspace says nothing about the
 * site, so it is `unknown` there, never `live`.
 */
export class WorkspaceRefusedError extends WorkspaceMismatchError {
  /**
   * @param {{ named: string, source?: string, origin?: string|null }} p - the workspace the
   *   request named (`@handle`, or a unit's uuid), where it came from (`workspace.js`), the backend
   */
  constructor({ named, source = 'login', origin = null }) {
    const where = named.startsWith('@') ? named : `the unit ${named}`
    const on = origin ? ` on ${origin}` : ''
    const why = source === 'flag' ? ' (named on this command)' : source === 'env' ? ' (UNIWEB_WORKSPACE)' : ''
    const fix =
      source === 'flag'
        ? 'Name one you can open, or pass --personal.'
        : source === 'env'
          ? 'Set UNIWEB_WORKSPACE to one you can open, or to personal.'
          : `Your login works in it. Choose another: ${loginCommand(origin)} --org @<org> (or --personal) — it does not sign you in again.`
    super({
      named,
      answer: null,
      source,
      origin,
      message: `${where}${why} is not a workspace you can open${on}: you are not a member of it, or it is archived. ${fix}`
    })
    this.name = 'WorkspaceRefusedError'
    this.status = 403
  }
}

/**
 * The backend could not be reached at all — the request never got an answer.
 *
 * ⛔ Not an answer, so it must not be read as one. A lookup that folds this into "not
 * found" sends its caller down the not-found path: `readFoundationLatest` did, and a
 * publish with the backend down announced "Releasing the foundation (not yet
 * registered)…", failed inside `register`, and ended on "Fix the foundation".
 */
export class BackendUnreachableError extends Error {
  /**
   * @param {string} origin
   * @param {unknown} cause - the transport error `fetch` threw
   */
  constructor(origin, cause) {
    super(`Could not reach the backend at ${origin}: ${cause?.message ?? cause}`)
    this.name = 'BackendUnreachableError'
    this.origin = origin
    this.cause = cause
  }
}

/**
 * The line to print when a request THREW rather than answered.
 *
 * A `WorkspaceMismatchError` is the backend's answer, not a transport failure, so it is
 * printed as itself: "Could not reach the backend" in front of it would send the user
 * to check their network over a choice they made on the command line.
 *
 * @param {unknown} err
 * @param {string} origin
 * @returns {string}
 */
export function describeRequestError(err, origin) {
  if (err instanceof WorkspaceMismatchError) return err.message
  return `Could not reach the backend at ${origin}: ${err?.message ?? err}`
}

/**
 * The sentence a refusal carries — a problem document's `detail`, else its `title`, else
 * the start of a prose body — or null. Consumes the body. For the surfaces that would
 * otherwise print a status line alone, so a refusal the backend explains is shown as it
 * is: a deployment with one workspace answers a request naming another with a plain
 * `409 Conflict` whose `detail` names the one there is.
 *
 * @param {Response} res
 * @returns {Promise<string|null>}
 */
export async function refusalDetail(res) {
  let body = ''
  try {
    body = await res.text()
  } catch {
    return null
  }
  try {
    const problem = JSON.parse(body)
    const line = problem?.detail || problem?.title
    return typeof line === 'string' && line ? line : null
  } catch {
    return body ? body.slice(0, 300) : null
  }
}

export class BackendClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.origin] - explicit origin (wins over the ladder; tests and
   *        internal callers — no command takes one from the user)
   * @param {string} [opts.token] - explicit bearer (wins over env + stored session)
   * @param {() => Promise<string>} [opts.getToken] - injected bearer resolver (tests, or
   *        callers with their own auth); used when no explicit token/env is present
   * @param {string[]} [opts.args] - argv slice (checked for --non-interactive in auth)
   * @param {string} [opts.command] - label for the login prompt ('Pushing', 'Registering', …)
   * @param {typeof fetch} [opts.fetchImpl] - injectable fetch (tests)
   */
  constructor({
    origin,
    token,
    getToken,
    args = [],
    command = 'This command',
    fetchImpl
  } = {}) {
    this.origin = (
      origin || resolveBackendOrigin()
    ).replace(/\/+$/, '')
    this._token = token || process.env.UNIWEB_TOKEN || null
    this._getToken = getToken || null
    this._args = args
    this._command = command
    this._fetch = fetchImpl || ((url, init) => globalThis.fetch(url, init))
    this._discovery = null
    this._workspace = null
    this._workspaceSource = 'login'
  }

  /** The workspace this client's requests name — `@handle`, or null (none named). */
  get workspace() {
    return this._workspace
  }

  /** Where that workspace came from (`workspace.js`) — so a refusal says how to switch. */
  get workspaceSource() {
    return this._workspaceSource
  }

  /**
   * Name the workspace every site request from here on works in (`x-uniweb-workspace`)
   * — the one `resolveWorkspace` answered for this command.
   *
   * @param {string|null} value - `@acme` / `acme`, a handle-less unit's uuid, or null for
   *   the personal workspace (`workspaceHeader`)
   * @param {object} [opts]
   * @param {string} [opts.source='login'] - where it came from (`workspace.js`), so a
   *   refusal says how to switch
   * @returns {this}
   */
  setWorkspace(value, { source = 'login' } = {}) {
    this._workspace = workspaceHeader(value)
    this._workspaceSource = source
    return this
  }

  /**
   * The session bearer, resolved lazily and memoized. Order: an explicit `token`
   * (constructor — tests and internal callers; no command takes one from the user) /
   * UNIWEB_TOKEN > the stored session > interactive login (ensureRegistryAuth).
   * @returns {Promise<string>}
   */
  async token() {
    if (this._token) return this._token
    if (this._getToken) {
      this._token = await this._getToken()
      return this._token
    }
    // ⛔ NO ORIGIN-MISMATCH GUARD HERE, AND DO NOT RE-ADD ONE (removed 2026-09-20).
    // It existed because the session store held ONE record, read without an origin: a
    // session for another backend was about to be sent here and rejected, and a warning
    // was the best available move. The session is looked up BY ORIGIN now
    // (`readRegistryAuth(origin)`, utils/registry-auth.js), so another backend's token is
    // never sent here — `ensureRegistryAuth` below finds this origin's session or asks
    // for one. ⚠️ There is still ONE session (since 2026-09-21): a login it asks for
    // replaces the other backend's session, and says so. *(Until 2026-10-05 this read
    // "sessions are keyed by origin now … being logged into another backend is just a
    // fact about another backend" — true of the per-backend store of 2026-09-20→21, and
    // read as "several sessions coexist".)*
    this._token = await ensureRegistryAuth({
      apiBase: this.origin,
      command: this._command,
      args: this._args
    })
    return this._token
  }

  /**
   * Low-level request against the backend. Adds the bearer (unless auth:false),
   * applies query params, and infers a content-type from the body when unset
   * (string → application/json, Buffer/Uint8Array → application/zip). Returns
   * the raw Response so callers branch on status themselves (409 resume,
   * 404 → null, 401/403 messaging, …) — except a `409 wrong_workspace`, thrown as
   * `WorkspaceMismatchError`: the site is in another workspace than this command's, or in
   * none the caller may open; and a `403` refusing the workspace this request named, thrown
   * as `WorkspaceRefusedError`.
   *
   * @param {string} path - leading-slash path, e.g. '/dev/site/content'
   * @param {object} [opts]
   * @param {string} [opts.method='GET']
   * @param {*} [opts.body]
   * @param {Record<string,string>} [opts.headers]
   * @param {Record<string,string|number|undefined>} [opts.query]
   * @param {boolean} [opts.auth=true]
   * @returns {Promise<Response>}
   */
  async request(path, opts = {}) {
    const res = await this._send(path, opts)
    if (res?.status !== 409 && res?.status !== 403) return res
    const problem =
      typeof res.clone === 'function' ? await res.clone().json().catch(() => null) : null

    // ⭐ THE WORKSPACE THIS REQUEST NAMED IS NOT ONE THE ACCOUNT MAY OPEN — `403`,
    // `op: "act_as_unit"`: not a member of it, or it is archived (`WorkspaceRefusedError`).
    // Only for a request that named one: any other 403 — a credential, a foundation the site
    // may not take — is the caller's, as before.
    if (res.status === 403) {
      if (problem?.op !== 'act_as_unit' || !this._workspace || !namesWorkspace(path)) return res
      throw new WorkspaceRefusedError({
        named: this._workspace,
        source: this._workspaceSource,
        origin: this.origin
      })
    }

    // ⭐ THE WORKSPACE A REQUEST NAMES IS CHECKED BY THE BACKEND, NOT HERE. A request whose
    // workspace does not contain the site is refused with `409 wrong_workspace`, naming a
    // workspace the caller CAN open that does — the site's own unit, or a parent. The
    // command works in one workspace, so this stops it (`WorkspaceMismatchError`).
    // ⛔ No handle comparison anywhere: a site in `@acme/labs` is worked on from `@acme`.
    if (problem?.reason !== 'wrong_workspace') return res
    // ⭐ `workspace: null` — NO workspace the caller may open holds the site — is not the
    // personal workspace, which is the object with both fields null (backend, 2026-10-16). There
    // is nothing to switch to, so it stops the command whatever workspace it works in.
    // ⛔ Until 2026-10-16 it was read as personal, and the command said "To work on it: uniweb
    // login --personal" — false, and following it ended on the same 409.
    if (problem.workspace === null) {
      throw new WorkspaceMismatchError({
        named: this._workspace,
        answer: null,
        nowhere: true,
        source: this._workspaceSource,
        origin: this.origin
      })
    }
    const where = problem.workspace || {}
    // A unit with no handle is named by its uuid, bare — the header takes either.
    const answer = where.handle
      ? workspaceHandle(where.handle)
      : typeof where.unit_uuid === 'string' && where.unit_uuid
        ? where.unit_uuid
        : null
    // Refused while naming what the backend names: nothing to switch to; the caller reads
    // the 409 like any other.
    if (answer === this._workspace) return res
    throw new WorkspaceMismatchError({
      named: this._workspace,
      answer,
      source: this._workspaceSource,
      origin: this.origin
    })
  }

  /** One request, as `request` documents it — naming the client's workspace on a site route. */
  async _send(path, { method = 'GET', body, headers = {}, query, auth = true } = {}) {
    const url = new URL(path, this.origin)
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v != null) url.searchParams.set(k, String(v))
      }
    }
    const h = { ...headers }
    if (auth) h.Authorization = `Bearer ${await this.token()}`
    if (this._workspace && namesWorkspace(path)) h[WORKSPACE_HEADER] = this._workspace
    if (body != null && h['Content-Type'] == null) {
      if (typeof body === 'string') h['Content-Type'] = 'application/json'
      else if (body instanceof Uint8Array || Buffer.isBuffer(body))
        h['Content-Type'] = 'application/zip'
    }
    return this._fetch(url.href, { method, headers: h, body })
  }

  // ── Discovery ─────────────────────────────────────────────────────────────────

  /**
   * The session bearer IF one can be had without asking — an explicit `token`, the
   * UNIWEB_TOKEN env var, or a stored unexpired session. Never prompts, never logs in, returns null
   * instead. `token()` is the one that may block; this is for calls that want to be
   * authenticated when possible but must not *cause* an authentication.
   * @returns {Promise<string|null>}
   */
  async _tokenIfAvailable() {
    if (this._token) return this._token
    // ⛔ The injected resolver must be honoured here too, not just in `token()`.
    // `pull` and `clone` pass one (`deps.getToken`), so skipping it would treat a caller
    // that supplies its own auth as unauthenticated — and, worse, fall through to the
    // machine's stored session, quietly using a DIFFERENT credential than the caller
    // asked for. A throwing resolver is "no token", never a failed command.
    if (this._getToken) {
      try {
        return (await this._getToken()) || null
      } catch {
        return null
      }
    }
    try {
      const stored = await readRegistryAuth(this.origin)
      if (stored?.token && !isExpired(stored)) return stored.token
    } catch {
      /* advisory — a missing or unreadable session is simply "no token" */
    }
    return null
  }

  /**
   * GET /dev/config — the capability/handshake document. Lazy + cached for the client's
   * lifetime; a missing route, a 401, or any transport/parse error falls back to
   * DISCOVERY_DEFAULTS, so this can never be the reason a command fails.
   *
   * ⭐ **Authenticated, or not sent at all.** `/dev/*` is the CLI's lane and the CLI is
   * an authenticated client, so this attaches the bearer when it has one and **makes no
   * request when it does not** — which keeps that true by construction rather than by
   * ordering luck, and makes the route moving behind auth a no-op here.
   *
   * ⚠️ It uses `_tokenIfAvailable()` and never `token()`, deliberately: **discovery must
   * never be the thing that triggers a login.** A capability probe that opens a password
   * prompt would be a worse defect than the anonymous call it replaced.
   *
   * ⛔ **Most of this document is deliberately not read.** `gatewayBase` and `assetBase`
   * were dropped because a serve location is read from the response that carries it
   * (`serve_base`, `serve_url`, `config.base`), never from a handshake; `auth.loginPath`
   * is not read either — the login path is a hardcoded constant
   * (`utils/registry-auth.js`). What is actually consumed is the key lists under
   * `siteContent` — `queryFields`, `pageFields`, `settingsFields`, the keys the deployment's
   * Sections declare (`site-sync.js::deploymentFields`) — and `promote.networks`, the networks
   * Promote can connect on this deployment (`commands/promote.js`). Both are policy, never an
   * address. Do not add a reader for the rest: each one would be a second place a backend's
   * layout is pinned. (This named `delivery.siteSubscriptionRequired` until 2026-09-26; that
   * leaf went 2026-08-30.)
   *
   * @returns {Promise<object>}
   */
  async discover() {
    if (this._discovery) return this._discovery
    const bearer = await this._tokenIfAvailable()

    // ⛔ NO CREDENTIAL ⇒ NO REQUEST. This is the rule made structural rather than
    // incidental: apart from the login routes themselves, the CLI does not touch
    // `/dev/*` without a bearer. The defaults are the honest answer here — we do not
    // know this backend's capabilities and are not entitled to ask yet — and every
    // caller already treats them as non-breaking, so nothing downstream changes.
    if (!bearer) {
      this._discovery = { ...DISCOVERY_DEFAULTS }
      return this._discovery
    }

    try {
      const res = await this.request('/dev/config', {
        auth: false,
        headers: { Authorization: `Bearer ${bearer}` }
      })
      this._discovery = res.ok ? await res.json() : { ...DISCOVERY_DEFAULTS }
    } catch {
      this._discovery = { ...DISCOVERY_DEFAULTS }
    }
    return this._discovery
  }

  // ── Identity ────────────────────────────────────────────────────────────────

  /** GET /dev/auth/me → the account object ({ uuid, username, handle }) or null. */
  async whoami() {
    return fetchMe({ apiBase: this.origin, token: await this.token() })
  }

  // ── Registry: foundations + data schemas ──────────────────────────────────────

  /**
   * POST /dev/registry/register — submit a names-only .uwx document (a
   * foundation schema + the data schemas it renders, or a standalone schemas
   * package). Returns the raw Response (register branches on a 409 "already
   * registered" to resume code delivery).
   * @param {string} uwxJson - the serialized .uwx (a JSON string)
   * @returns {Promise<Response>}
   */
  async register(uwxJson) {
    return this.request('/dev/registry/register', {
      method: 'POST',
      body: uwxJson
    })
  }

  /**
   * Deliver a built foundation's dist/ code (plan → PUT-per-file → verify).
   * Thin pass-through to utils/code-upload.js with this client's origin + token.
   * @param {object} opts - { name, version, distDir, files?, onProgress? }
   */
  async uploadFoundationCode(opts) {
    return uploadFoundationCode({
      apiBase: this.origin,
      token: await this.token(),
      ...opts
    })
  }

  /**
   * Deliver one registered compute file, addressed by its bytes' sha256 (`vendor-uploads`).
   * Thin pass-through to utils/code-upload.js with this client's origin + token.
   * @param {object} opts - { name, file }
   */
  async uploadVendorFile(opts) {
    return uploadVendorFile({
      apiBase: this.origin,
      token: await this.token(),
      ...opts
    })
  }

  /**
   * GET /dev/registry/data-schemas/{scope}/{name} — a Model declaration, or
   * null on 404 (the caller then says to register the foundation that defines it). Accepts `@scope/name`
   * and bare `name`.
   * @param {string} modelName
   * @returns {Promise<object|null>}
   */
  async readDataSchema(modelName) {
    const res = await this.request(dataSchemaPath(modelName))
    if (res.status === 404) return null
    if (!res.ok)
      throw new Error(
        `Model-read ${modelName} failed: HTTP ${res.status} ${res.statusText}`
      )
    return res.json()
  }

  /**
   * GET /dev/registry/{scope}/{name} → the latest registered foundation version
   * + its content digest, or null when the backend answers with anything else (callers
   * degrade). ⛔ A backend that cannot be reached is not an answer: that throws
   * `BackendUnreachableError` rather than reading as "not registered".
   *
   * The bare `{scope}/{name}` path resolves the latest foundation version (the
   * data-schema sibling is `/dev/registry/data-schemas/{scope}/{name}`). The
   * backend returns `version` (+ schema ids); we normalize it to `latest_version`
   * for callers and tolerate either key. `digest` is the framework-computed
   * fingerprint the backend stores OPAQUE and echoes here (null when the version
   * carries none) — the freshness signal for publish/status (shipping-model.md
   * §4.1). A bare/unscoped name → null (only `@org/name` can be looked up).
   * @param {string} scopedName
   * @returns {Promise<{ latest_version: string|null, digest: string|null }|null>}
   */
  async readFoundationLatest(scopedName) {
    const m = /^@([^/]+)\/([^@/]+)/.exec(String(scopedName || ''))
    if (!m) return null
    try {
      const res = await this.request(
        `/dev/registry/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}`
      )
      if (!res.ok) return null
      const body = await res.json().catch(() => null)
      if (!body) return null
      // The read returns `version`; callers use `latest_version`. Tolerate both.
      return {
        ...body,
        latest_version: body.latest_version ?? body.version ?? null
      }
    } catch (err) {
      // Node's `fetch` throws `TypeError: fetch failed` when nothing answered.
      if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
        throw new BackendUnreachableError(this.origin, err)
      }
      return null
    }
  }

  /**
   * GET /dev/registry/{scope}/{name}/major/{major} → what a new version of that major must pass, as
   * the registry orders versions (backend, 2026-12-06): `newest_release`, the major's newest release,
   * which a new release must be greater than, and `newest`, its newest version counting
   * pre-releases, which a new pre-release must be greater than. Each is `{ version, digest }`, absent
   * when the major holds none; with neither, a version registered into the major opens it.
   *
   * Null on any other answer, and the caller weighs a version against the newest registered instead
   * (`readFoundationLatest`), as it did before majors were ordered. ⛔ A backend that cannot be
   * reached is not an answer: that throws `BackendUnreachableError`.
   * @param {string} scopedName
   * @param {number} major
   * @returns {Promise<{ major: number, newest_release?: object, newest?: object }|null>}
   */
  async readFoundationMajor(scopedName, major) {
    const m = /^@([^/]+)\/([^@/]+)/.exec(String(scopedName || ''))
    if (!m || !Number.isInteger(major) || major < 0) return null
    try {
      const res = await this.request(
        `/dev/registry/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}/major/${major}`
      )
      if (!res.ok) return null
      const body = await res.json().catch(() => null)
      return body && body.major === major ? body : null
    } catch (err) {
      if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
        throw new BackendUnreachableError(this.origin, err)
      }
      return null
    }
  }

  /**
   * GET /dev/site/foundation-schema/{site}/{@scope}/{name}/{version} → the registered version of a
   * foundation a site uses, as the backend holds it: its `schema` (section types with their
   * `data:`), `info`, `data_schemas` (names), `module_url` and `css_url`. Read through the SITE,
   * which is the licence: the caller must be able to read the site, and the site must use the
   * foundation. Null on a 404 (not registered, or not this site's) and on any failure — a caller
   * degrades, since what it is read for can be done without it, less well.
   * @param {string} siteUuid - the site-content uuid
   * @param {string} ref - the catalog ref, `@scope/name@version`
   * @returns {Promise<object|null>}
   */
  async readRegisteredFoundation(siteUuid, ref) {
    const m = /^(@[^/]+)\/([^@/]+)@(.+)$/.exec(String(ref || ''))
    if (!siteUuid || !m) return null
    try {
      const res = await this.request(
        `/dev/site/foundation-schema/${encodeURIComponent(siteUuid)}/${m[1]}/${encodeURIComponent(m[2])}/${encodeURIComponent(m[3])}`
      )
      if (!res.ok) return null
      const body = await res.json().catch(() => null)
      return body && typeof body === 'object' && body.schema && typeof body.schema === 'object' ? body : null
    } catch {
      return null
    }
  }

  // ── Orgs ──────────────────────────────────────────────────────────────────────

  /** GET /dev/orgs → { account_handle, orgs[] }. */
  async fetchOrgs() {
    return fetchOrgsImpl({ apiBase: this.origin, token: await this.token(), fetchImpl: this._fetch })
  }

  /** POST /dev/orgs { handle } → { handle, uuid, is_primary }. Throws with the server's detail on 409/422. */
  async createOrg(handle) {
    return createOrgImpl({
      apiBase: this.origin,
      token: await this.token(),
      handle
    })
  }

  // ── Site sync (push / pull) ─────────────────────────────────────────────────────

  /**
   * POST /dev/site/content — CREATE a site from its content lane (.uwx zip). `source`: the
   * commit the content came from (`SOURCE_HEADER`).
   *
   * The site is created only with content the backend takes: a refused create made none
   * (measured 2026-11-09), which is why every first push creates its site here
   * (`createSiteFromItsContent`). Its owner is the workspace the client names
   * (`setWorkspace`). NOT idempotent: two calls make two sites, so the caller records the
   * uuid it mints at once (`pushSyncPackages`).
   */
  async createSiteContent(buffer, { source } = {}) {
    return this.request('/dev/site/content', {
      method: 'POST',
      body: buffer,
      headers: sourceHeaders(source),
      query: PUSH_QUERY
    })
  }

  /** POST /dev/site/content/push/{uuid} — UPDATE the content lane by site uuid (.uwx zip). */
  async updateSiteContent(uuid, buffer, { source } = {}) {
    return this.request(`/dev/site/content/push/${encodeURIComponent(uuid)}`, {
      method: 'POST',
      body: buffer,
      headers: sourceHeaders(source),
      query: PUSH_QUERY
    })
  }

  /** POST /dev/site/folder/push/{uuid} — push the folder lane, keyed by the site uuid (.uwx zip). */
  async pushFolder(uuid, buffer, { source } = {}) {
    return this.request(`/dev/site/folder/push/${encodeURIComponent(uuid)}`, {
      method: 'POST',
      body: buffer,
      headers: sourceHeaders(source),
      query: PUSH_QUERY
    })
  }

  /**
   * Whether this backend serves a file at a path of its own origin. The question is put to the host
   * rather than read from the path's shape, since its routes are its own to lay out.
   *
   * @param {string} path - leading-slash path
   * @returns {Promise<boolean>}
   */
  async servesFile(path) {
    try {
      const res = await this.request(path, { method: 'HEAD' })
      return res.ok && !String(res.headers?.get?.('content-type') || '').startsWith('text/html')
    } catch {
      return false
    }
  }

  /**
   * GET /dev/site/content/pull/{uuid} — the content lane document. Pass the
   * last-seen ETag (opaque) to make it conditional: a match returns 304 (empty body).
   */
  async pullSiteContent(uuid, { etag } = {}) {
    return this.request(`/dev/site/content/pull/${encodeURIComponent(uuid)}`, {
      headers: etag ? { 'If-None-Match': etag } : {}
    })
  }

  /** GET /dev/site/folder/pull/{uuid} — the folder lane (folder + record documents). */
  async pullFolder(uuid, { etag } = {}) {
    return this.request(`/dev/site/folder/pull/${encodeURIComponent(uuid)}`, {
      headers: etag ? { 'If-None-Match': etag } : {}
    })
  }

  // ── Delivery: deploy + site publish ─────────────────────────────────────────────

  /**
   * POST /dev/deploy — dumb, file-built delivery. Body is the deploy payload (the
   * runtime-init JSON `build-site-data.js` produces — foundation, theme,
   * languages, locales, optional dataFiles/searchFiles) plus an optional
   * `site_uuid`. First deploy of a never-synced site omits it → the backend mints
   * a uuid and returns it for write-back to deploy.yml; later deploys resend it so
   * the site's published URL stays stable. Returns the raw Response so the caller
   * messages its own errors and reads `{ site_uuid, url, locales }` on 200.
   * @param {object} payload - the deploy payload (universal currency)
   * @param {object} [opts]
   * @param {string} [opts.siteUuid] - a previously-minted delivery uuid
   * @returns {Promise<Response>}
   */
  async deploy(payload, { siteUuid } = {}) {
    const body = siteUuid ? { ...payload, site_uuid: siteUuid } : payload
    return this.request('/dev/deploy', {
      method: 'POST',
      body: JSON.stringify(body)
    })
  }

  /**
   * POST /dev/site/publish/{uuid} — CMS-publish a synced site (make its CURRENT
   * backend state live; it does NOT push local files). `{uuid}` is the site-content
   * uuid on this backend (sync.json); a never-synced site 404s (sync first, or use deploy).
   * Languages, when present, go in the body; absent → no body. Returns the raw
   * Response ({ deploy_uuid, url, published_folder_uuid, status } on 200).
   *
   * ⛔ Sends NOTHING about a runtime. A `?runtime=<version>` param rode here until
   * 2026-08-22, carrying a `site.yml::runtime` pin — a vestigial prop [Diego]: no
   * template ever set it, no public doc described it, and the backend may already
   * have been ignoring it. A site is codeless and has no basis for naming a
   * runtime; the binding party is the FOUNDATION, whose floor travels as
   * `info.runtime` at register. Do not reintroduce the param.
   * @param {string} uuid - the site-content uuid
   * @param {object} [opts]
   * @param {string[]} [opts.languages]
   * @returns {Promise<Response>}
   */
  async publishSite(uuid, { languages, confirm, unattended = false } = {}) {
    // `confirm`: the token of a confirm the backend offered on a refused publish, sent back as it
    // came, to settle a change to the site's plan and publish in one call. `unattended`: no one
    // answered it — `--yes` did, which the backend settles for a reduction and nothing else.
    const query = confirm
      ? `?confirm=${encodeURIComponent(confirm)}${unattended ? '&unattended=true' : ''}`
      : ''
    return this.request(`/dev/site/publish/${encodeURIComponent(uuid)}${query}`, {
      method: 'POST',
      ...(languages ? { body: JSON.stringify({ languages }) } : {})
    })
  }

  /**
   * POST /dev/site/unpublish/{uuid} — drop the published-folder gate so the host
   * stops serving the site's dynamic content. Returns the raw Response ({ was_published }).
   * @param {string} uuid - the site-content uuid
   * @returns {Promise<Response>}
   */
  async unpublishSite(uuid) {
    return this.request(`/dev/site/unpublish/${encodeURIComponent(uuid)}`, {
      method: 'POST'
    })
  }

  /**
   * POST /dev/site/manage/{uuid} and POST /dev/site/visit/{uuid} — a one-time sign-in of the
   * site's OWNER: `manage` into the administration of the site's backend, `visit` on the site
   * itself. Answers `{ url }`, a single-use credential that is valid for a short time: open it,
   * never show or log it. `404` to anyone but the owner. `409` until the site's backend is
   * running, and for `visit` while the site has no address.
   *
   * @param {string} uuid - the site-content uuid
   * @param {'manage'|'visit'} door
   * @returns {Promise<Response>}
   */
  async ownerSignIn(uuid, door) {
    if (door !== 'manage' && door !== 'visit') throw new Error(`ownerSignIn: no door "${door}"`)
    return this.request(`/dev/site/${door}/${encodeURIComponent(uuid)}`, { method: 'POST' })
  }

  /**
   * GET /dev/site — one page of the sites in the workspace the client names
   * (`setWorkspace`; none ⇒ personal): `{ sites: [{ uuid, name?, updated_at,
   * deployment?: { status, published_url, visitor_url, … } }] }`. A page shorter than
   * `limit` is the last. `deployment` is absent for a site never published. `uniweb site`
   * shows `visitor_url`, else `published_url` (`liveAddress`).
   *
   * @param {{ limit?: number, offset?: number }} [opts]
   * @returns {Promise<Response>}
   */
  async listSites({ limit = 100, offset = 0 } = {}) {
    return this.request('/dev/site', { query: { limit, offset } })
  }

  /**
   * DELETE /dev/site/{uuid} — delete a site, finally: no trash, no restore. Only an
   * admin of the site may. Refused `409` with `blockers: [{ resource, detail }]` while
   * anything is still active — `published` among them, which `unpublishSite` clears.
   *
   * @param {string} uuid - the site-content uuid
   * @returns {Promise<Response>}
   */
  async deleteSite(uuid) {
    return this.request(`/dev/site/${encodeURIComponent(uuid)}`, { method: 'DELETE' })
  }

  /**
   * POST /dev/entities/delete — delete entities by uuid, in the workspace the client names:
   * `{ uuids, placed?: 'keep' | 'delete', rev_ref_policy?: 'abort' | 'orphan_refs' }`. Answers
   * `{ deleted, kept }`: with `placed: 'keep'`, the default, an entity a folder outside the call
   * still places is kept and named in `kept`. A uuid that names no entity is in neither list. One
   * entity the caller may not administer refuses the whole call (`403`), and nothing is deleted.
   *
   * @param {{ uuids: string[], placed?: string, rev_ref_policy?: string }} body
   * @returns {Promise<Response>}
   */
  async deleteEntities(body) {
    return this.request('/dev/entities/delete', { method: 'POST', body: JSON.stringify(body) })
  }

  /**
   * PUT /dev/site/secrets/{uuid} — set one of a site's secrets, keyed by `(service, name)`:
   * `{ service?, name, consumer?, value }`. Answers `{ service, name, consumer, set: true, mask }`,
   * never the value. Only an admin of the site may (`403` for an editor). A value set here
   * reaches the live site at its next publish. Refused `400 invalid_field` naming the body key.
   *
   * @param {string} uuid - the site-content uuid
   * @param {{ service?: string, name: string, consumer?: string, value: string }} body
   * @returns {Promise<Response>}
   */
  async setSiteSecret(uuid, body) {
    return this.request(`/dev/site/secrets/${encodeURIComponent(uuid)}`, {
      method: 'PUT',
      body: JSON.stringify(body)
    })
  }

  /**
   * DELETE /dev/site/secrets/{uuid} — clear one of a site's secrets: `{ service?, name }`.
   * Answers `{ service, name, consumer, set: false }`. The live site keeps the old value until
   * its next publish.
   *
   * @param {string} uuid - the site-content uuid
   * @param {{ service?: string, name: string }} body
   * @returns {Promise<Response>}
   */
  async clearSiteSecret(uuid, body) {
    return this.request(`/dev/site/secrets/${encodeURIComponent(uuid)}`, {
      method: 'DELETE',
      body: JSON.stringify(body)
    })
  }

  // ── Promote ─────────────────────────────────────────────────────────────────
  //
  // The site's Promote, as the backend holds it: the networks it goes out through, its
  // getting-found steps, its posts and its campaigns. The CLI is a second client of it,
  // beside the app, and keeps no copy: each command reads fresh, and a write names the
  // version of each item it read, so a change made since is refused, never written over.

  /**
   * GET /dev/site/promotion/{site} — `{ promotion: { uuid, items } }`, each item
   * `{ uuid, section, parent?, data, updated_at }` with `section` the path from the root
   * (`posts`, `posts/delivery`, …), or `{ promotion: null }` before the site first uses it.
   *
   * @param {string} siteUuid - the site-content uuid
   * @param {{ locale?: string }} [opts]
   * @returns {Promise<Response>}
   */
  async readPromotion(siteUuid, { locale } = {}) {
    return this.request(`/dev/site/promotion/${encodeURIComponent(siteUuid)}`, { query: { locale } })
  }

  /**
   * POST /dev/site/promotion/{site}/items — write the owner's fields, as one transaction:
   * `create` (`section`, `parent?`, `uuid?`, `data`, `position?`), `update` (`uuid`, `data`,
   * `if_unmodified_since?`) and `delete` (`uuid`, `if_unmodified_since?`). An update
   * replaces the item's data. Answers `{ uuid, results: [{ uuid, updated_at }] }` in op
   * order; one stale op refuses the whole batch `409`.
   *
   * @param {string} siteUuid
   * @param {object[]} batch
   * @returns {Promise<Response>}
   */
  async writePromotionItems(siteUuid, batch) {
    return this.request(`/dev/site/promotion/${encodeURIComponent(siteUuid)}/items`, {
      method: 'POST',
      body: JSON.stringify({ batch })
    })
  }

  /**
   * POST /dev/site/promotion/{site}/steps/{step}/check — check one getting-found step, named
   * by the step itself (`sitemap`). The backend finds the step's item, or makes it on its first
   * check. Answers `{ reading }`: `state`, `checked_at`, `found`, `detail?`, `address?`. A step
   * the backend cannot check is `400`, with nothing made.
   *
   * @param {string} siteUuid
   * @param {string} step - the step's token
   * @returns {Promise<Response>}
   */
  async checkPromotionStep(siteUuid, step) {
    return this.request(
      `/dev/site/promotion/${encodeURIComponent(siteUuid)}/steps/${encodeURIComponent(step)}/check`,
      { method: 'POST' }
    )
  }

  /**
   * POST /dev/site/promotion/{site}/posts/{post}/{act} — a post's doors: `publish` (now),
   * `schedule` (at its `send_at`, or at the `send_at` the body gives, in one act refused whole)
   * and `unschedule` (a draft again, its `send_at` kept). Each answers `{ delivery }`;
   * `unschedule`'s is `null` once a draft. Publishing and scheduling take `admin` on the site and
   * `edit` on the account it goes out through; unscheduling takes `edit` on the site.
   *
   * @param {string} siteUuid
   * @param {string} postUuid
   * @param {'publish'|'schedule'|'unschedule'} act
   * @param {{ send_at: string } | null} [body] - `schedule`'s new time
   * @returns {Promise<Response>}
   */
  async postAction(siteUuid, postUuid, act, body = null) {
    return this.request(
      `/dev/site/promotion/${encodeURIComponent(siteUuid)}/posts/${encodeURIComponent(postUuid)}/${act}`,
      { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) }
    )
  }

  /**
   * POST /dev/site/promotion/{site}/campaigns/{campaign}/{act} — `start` (in each ad account
   * of its `via` it doesn't run in yet), `pause` and `resume`, wherever it runs. Each answers
   * `{ deliveries }`, one per ad account. Starting and resuming spend in the owner's ad
   * accounts: they take `admin` on the site and `edit` on each account; pausing takes `admin`.
   *
   * @param {string} siteUuid
   * @param {string} campaignUuid
   * @param {'start'|'pause'|'resume'} act
   * @returns {Promise<Response>}
   */
  async campaignAction(siteUuid, campaignUuid, act) {
    return this.request(
      `/dev/site/promotion/${encodeURIComponent(siteUuid)}/campaigns/${encodeURIComponent(campaignUuid)}/${act}`,
      { method: 'POST' }
    )
  }

  /**
   * GET /dev/site/promotion/{site}/campaigns/{campaign}/spend — `{ spend: [{ via, day, amount,
   * currency, read_at }] }`, as the backend last read it from each network. A day absent is
   * unknown, never zero.
   *
   * @param {string} siteUuid
   * @param {string} campaignUuid
   * @returns {Promise<Response>}
   */
  async campaignSpend(siteUuid, campaignUuid) {
    return this.request(
      `/dev/site/promotion/${encodeURIComponent(siteUuid)}/campaigns/${encodeURIComponent(campaignUuid)}/spend`
    )
  }

  /**
   * GET /dev/site/promotion/{site}/{posts|campaigns}/{uuid}/results?from=&to= — `{ results }`:
   * what a post or a campaign brought by UTC day, as the site's own analytics counts it, matched
   * by the tags in its links: `days` of `{ day, arrivals, views, conversions }`, `untold`,
   * `range`, `measured_from`, `cut`, `capped`; a campaign's also `ad_groups`, `ads` and `spend`.
   * `from` and `to` are UTC days, inclusive, both optional. Takes `edit` on the site; `402` for a
   * site without Analytics, `503` where the backend reaches no analytics view.
   *
   * @param {string} siteUuid
   * @param {'posts'|'campaigns'} kind
   * @param {string} uuid
   * @param {{ from?: string|null, to?: string|null }} [days]
   * @returns {Promise<Response>}
   */
  async promotionResults(siteUuid, kind, uuid, { from = null, to = null } = {}) {
    const query = {}
    if (from) query.from = from
    if (to) query.to = to
    return this.request(
      `/dev/site/promotion/${encodeURIComponent(siteUuid)}/${kind}/${encodeURIComponent(uuid)}/results`,
      { query }
    )
  }

  /**
   * GET /dev/connections — `{ connections: [{ uuid, owner?, unit?, card }] }`: the network
   * connections the caller reaches in the workspace the request names. A card holds the
   * account's `network`, `name`, `handle`, `state`, never a token.
   *
   * @returns {Promise<Response>}
   */
  async listConnections() {
    return this.request('/dev/connections')
  }

  /**
   * GET /dev/connections/{uuid}/reach?use= — `{ reach: [{ id, name }] }`: what the connection
   * reaches at its network for one use (`posts`, `ads`, `search`, `listing`), read from the
   * network as asked. Each is the shape a `networks` item's `target` holds. An empty list is an
   * account that reaches nothing for that use yet. Takes `read` on the connection.
   *
   * @param {string} connectionUuid
   * @param {string} use
   * @returns {Promise<Response>}
   */
  async connectionReach(connectionUuid, use) {
    return this.request(`/dev/connections/${encodeURIComponent(connectionUuid)}/reach`, { query: { use } })
  }

  /**
   * POST /dev/connections/consent — `{ network, return_to? }` → `{ address }`, the network's
   * consent page. The browser that finishes it must be signed in to the app as the same
   * person; it comes back to `return_to`, an app page, or to the app's own origin.
   *
   * @param {{ network: string, return_to?: string }} body
   * @returns {Promise<Response>}
   */
  async startConnectionConsent(body) {
    return this.request('/dev/connections/consent', { method: 'POST', body: JSON.stringify(body) })
  }

  /**
   * Whether the backend holds the site `uuid` names — `live`, `gone` or `unknown`, kept
   * apart — for a script that must decide, before any push, whether a binding still
   * points at a site (`uniweb status --json`, its `app.site` check).
   *
   * ⛔ `gone` ONLY ON THE BACKEND'S OWN WORD ABOUT THIS SITE: a `404` whose problem names
   * it — `kind: "site"`, `key: <uuid>`. A push from an unbound copy CREATES a site, so a
   * binding dropped because its site was merely unreadable leaves a second copy beside
   * the first. Folding `unknown` into `gone` would be worse than no answer.
   *
   *   live     the site's status came back, or the site was refused as belonging to
   *            another workspace (`409 wrong_workspace` names where it is: it exists) —
   *            or to none the caller may open (`workspace: null`: it exists too)
   *   gone     a `404` naming this site
   *   unknown  anything else — no answer, a credential or an id refused, the workspace
   *            this request named refused (`refused: true`), a `404` that names something
   *            else (a backend too old for the route)
   *
   * *Measured 2026-10-06 against a local backend — its wire, its to change:* `200` with
   * the status; `409 wrong_workspace` naming the site's workspace; `404 {kind: "site",
   * key}`; `400` for a malformed id; `401` for a bad bearer.
   *
   * @param {string} uuid
   * @returns {Promise<{ state: 'live'|'gone'|'unknown', status: number|null, site?: object, workspace?: string|null, refused?: boolean, detail?: string|null }>}
   */
  async siteState(uuid) {
    let res
    try {
      res = await this.request(`/dev/site/status/${encodeURIComponent(uuid)}`)
    } catch (err) {
      // The workspace this request named was refused: that says nothing about the site.
      if (err instanceof WorkspaceRefusedError) {
        return { state: 'unknown', status: 403, refused: true, detail: err.message }
      }
      // In another workspace, or in none the caller may open: either way it exists.
      if (err instanceof WorkspaceMismatchError) {
        return { state: 'live', status: 409, workspace: err.answer, detail: err.message }
      }
      return { state: 'unknown', status: null, detail: err?.message || String(err) }
    }
    const body = await res.text().catch(() => '')
    let parsed = null
    try {
      parsed = body ? JSON.parse(body) : null
    } catch {
      parsed = null
    }
    if (res.ok) return { state: 'live', status: res.status, ...(parsed ? { site: parsed } : {}) }
    if (res.status === 409 && parsed?.reason === 'wrong_workspace') {
      const w = parsed.workspace || {}
      return {
        state: 'live',
        status: 409,
        workspace: w.handle ? workspaceHandle(w.handle) : w.unit_uuid || null,
        detail: parsed.detail || null
      }
    }
    const names = (v) => String(v ?? '').toLowerCase() === String(uuid).toLowerCase()
    if (res.status === 404 && parsed?.kind === 'site' && names(parsed.key)) {
      return { state: 'gone', status: 404, detail: parsed.detail || null }
    }
    return {
      state: 'unknown',
      status: res.status,
      detail: parsed?.detail || parsed?.title || (body ? body.slice(0, 200) : null)
    }
  }

  /**
   * GET /dev/site/status/{uuid} → the site's publish lifecycle:
   *   { published: boolean, last_pushed_at?: string, last_published_at?: string, draft_dirty?: boolean }
   * `draft_dirty` = never-published, or the synced draft changed since the last
   * publish ("pushed but not published"). Since 2026-10-13 it also carries `editors`:
   * who has the site open in the app right now, and on what — `uniweb status` shows
   * it (`describeEditors`, commands/status.js).
   *
   * ⭐ **And the backend started from the site**, `backend_state` (2026-11-09): `null` until
   * one is started, then its lifecycle state as the backend last saw it. The key is always
   * there on a backend that knows it, so no key is an older backend, never "none started".
   * Read with `services`, the stored request whole (each row's `config` included), to say
   * when a changed `blueprint.yml` no longer reaches that backend (`backend/blueprint-reach.js`).
   *
   * ⭐ **The backend also serves a LIVE-SITE record here** (shipped 2026-08-29), and
   * `uniweb status` reads part of it: the address it shows (`visitor_url`, else
   * `last_published_url` — `liveAddress`), and the foundation and runtime its `--json`
   * detail carries. Nothing reads the rest yet:
   *
   *   last_published_url · last_published_foundation · last_published_extensions
   *   last_published_runtime · last_published_runtime_floor · last_published_runtime_resolution
   *   visitor_url — where visitors go: the custom domain while one is active (2026-10-28)
   *
   * Three things about it that a reader will otherwise get wrong:
   *
   * ⛔ `runtime_resolution` is `resolved` or `pinned:<reason>` (`operator` / `unknown_floor` /
   *    `no_foundations`). **A pin is a first-class answer, not a failure** — most sites are pinned
   *    at any moment, and an "old" runtime still satisfies the site's floor. Never surface
   *    `pinned:*` as an error state.
   * ⛔ `extensions` is there because a site's code surface is the primary foundation **plus N
   *    extensions**; reading the primary alone describes a site nobody has.
   * ⛔ `last_*` is deliberate on every one. `unpublish` LEAVES the URL populated (the static site
   *    may still be reachable), so beside `published: bool` a bare `published_url` would read as a
   *    liveness claim and be wrong exactly when it matters. And **nothing back-fills** — a site
   *    published before this reports them absent, which means "published before we recorded it",
   *    never "has no foundation".
   *
   * The path is VERB-FIRST (`status/{uuid}`)
   * to match the lane (`publish/{uuid}`, `content/push/{uuid}`, `folder/pull/{uuid}`),
   * not the `{uuid}/status` the shipping-verbs §8 sketch assumed. null on
   * 404 (unknown/not-yours) / 401 / any failure — `uniweb status` says what it could not tell.
   * @param {string} uuid - the site-content uuid
   * @returns {Promise<object|null>}
   */
  async siteStatus(uuid) {
    try {
      const res = await this.request(
        `/dev/site/status/${encodeURIComponent(uuid)}`
      )
      if (res.status === 409) {
        // A refusal about the workspace — e.g. a deployment with one workspace, naming
        // it — is an answer to report, not an absent status.
        const refused = new Error((await refusalDetail(res)) || 'HTTP 409 Conflict')
        refused.status = 409
        throw refused
      }
      return res.ok ? await res.json().catch(() => null) : null
    } catch (err) {
      // A mismatch or a refusal is an answer, not an absent status.
      if (err instanceof WorkspaceMismatchError || err?.status === 409) throw err
      return null
    }
  }

  /**
   * Deliver a site's processed assets (plan → PUT-per-file) to the backend's
   * content-addressed store. Thin pass-through to utils/asset-upload.js with this
   * client's origin + token; returns the `localUrl → { id, ext, serveUrl }` rewrite
   * map the deploy step reads `serveUrl` from verbatim (never composing one).
   * @param {object} opts - { distDir, files?, onProgress? }
   */
  async uploadSiteAssets(opts) {
    return uploadSiteAssets({
      apiBase: this.origin,
      token: await this.token(),
      ...opts
    })
  }

}

/** `@scope/name` → /dev/registry/data-schemas/{scope}/{name}; a bare name → …/{name}. */
export function dataSchemaPath(modelName) {
  const m = /^@([^/]+)\/(.+)$/.exec(modelName)
  if (m)
    return `/dev/registry/data-schemas/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}`
  return `/dev/registry/data-schemas/${encodeURIComponent(modelName)}`
}

/**
 * The shared push query: last-push-wins. ⛔ No `as_org` — the workspace rides the
 * `x-uniweb-workspace` header on every site request (`BackendClient.setWorkspace`),
 * since 2026-09-23.
 */
const PUSH_QUERY = { collision: 'force' }

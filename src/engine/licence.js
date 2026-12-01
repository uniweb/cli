/**
 * The Application Engine's licence, read and accepted from the CLI [Diego, 2026-12-01: "I think we
 * can show the licence and take the acceptance via CLI"]. The backend the CLI is signed in to
 * answers the current licence, its version and whether this account has accepted it
 * (`GET /dev/engine/licence`), and records an account's acceptance of a version
 * (`POST /dev/engine/licence`).
 *
 * ⭐ THE PERSON ACCEPTS IT, NEVER THE CLI. At a terminal, the CLI shows the licence and asks. Run
 * unattended, as by an agent, it accepts nothing by itself: it stops and says how to show the
 * person the licence (`uniweb engine licence`) and how to record their yes (`uniweb engine
 * licence --accept <version>`). The version names the text the person read, so a yes can't
 * accept a licence they weren't shown.
 *
 * No output here: the callers say what they say.
 *
 * @module
 */

const ROUTE = '/dev/engine/licence'

/**
 * The current licence, as the backend answers it.
 *
 * @param {{ request: Function, origin: string }} client - a `BackendClient`, signed in
 * @returns {Promise<{ licence: { version: string, text: string, url: string|null }, accepted: string|null, eligible: boolean } | { error: string }>}
 *   `accepted` is the version this account accepted, if any
 */
export async function readLicence(client) {
  let res
  try {
    res = await client.request(ROUTE)
  } catch (err) {
    return { error: `The engine's licence could not be read from ${client.origin}: ${err.message}` }
  }
  const body = await res.json().catch(() => null)
  if (res.status === 401) return { error: `Your session on ${client.origin} is not accepted. Sign in again: uniweb login` }
  if (res.status === 404) return { error: `${client.origin} offers no engine licence to read.` }
  if (!res.ok) return { error: `${client.origin} refused to show the engine's licence: HTTP ${res.status}${body?.detail ? `, ${body.detail}` : ''}` }
  const licence = body?.licence
  if (!licence || typeof licence.text !== 'string' || licence.version == null || licence.version === '') {
    return { error: `${client.origin} answered the engine's licence without its text and version.` }
  }
  return {
    licence: { version: String(licence.version), text: licence.text, url: typeof licence.url === 'string' && licence.url ? licence.url : null },
    accepted: body.accepted_version != null ? String(body.accepted_version) : null,
    eligible: body.eligible === true,
  }
}

/**
 * Record that this account accepts licence `version`.
 *
 * @param {{ request: Function, origin: string }} client
 * @param {string} version - the version the person read
 * @returns {Promise<{ accepted: string } | { outdated: string|null } | { error: string }>} `outdated`
 *   with the current version when `version` isn't it
 */
export async function acceptLicence(client, version) {
  let res
  try {
    res = await client.request(ROUTE, { method: 'POST', body: JSON.stringify({ version: String(version) }) })
  } catch (err) {
    return { error: `The acceptance could not be sent to ${client.origin}: ${err.message}` }
  }
  const body = await res.json().catch(() => null)
  if (res.ok) return { accepted: body?.accepted_version != null ? String(body.accepted_version) : String(version) }
  // The text changed after the person read it. The current version is named, never accepted here:
  // that would accept a text nobody was shown. A fresh read shows it.
  if (res.status === 409 && body?.reason === 'engine_licence_outdated') {
    return { outdated: body?.current_version != null ? String(body.current_version) : null }
  }
  if (res.status === 401) return { error: `Your session on ${client.origin} is not accepted. Sign in again: uniweb login` }
  return { error: `${client.origin} refused the acceptance: HTTP ${res.status}${body?.detail ? `, ${body.detail}` : ''}` }
}

/**
 * Settle a licence a request was refused for (`engine_licence_not_accepted`): at a terminal, show it
 * and ask, recording the person's yes; unattended, say what they do.
 *
 * @param {object} p
 * @param {{ request: Function, origin: string }} p.client
 * @param {boolean} p.interactive - a person at this terminal
 * @param {(line: string) => void} p.show - prints the licence
 * @param {(question: string) => Promise<boolean>} p.ask - the yes/no question
 * @param {string} p.again - the command to run once it is accepted, e.g. `uniweb engine setup`
 * @returns {Promise<{ accepted: string } | { stop: string[] }>} the version accepted here, or lines
 *   to show, the first the headline
 */
export async function settleLicence({ client, interactive, show, ask, again }) {
  const read = await readLicence(client)
  if (read.error) return { stop: [read.error] }
  const { licence } = read
  if (!interactive) return { stop: unattendedLines(licence, again) }

  show(`The Application Engine's licence, version ${licence.version}${licence.url ? ` (also at ${licence.url})` : ''}:`)
  show('')
  for (const line of licence.text.replace(/\s+$/, '').split('\n')) show(`  ${line}`)
  show('')
  if (!(await ask(`Do you accept the Application Engine's licence, version ${licence.version}?`))) {
    return { stop: ["The engine's licence isn't accepted, so the engine can't be set up.", `To read it and accept it later: uniweb engine licence, then ${again}`] }
  }
  const done = await acceptLicence(client, licence.version)
  if (done.error) return { stop: [done.error] }
  if ('outdated' in done) {
    return { stop: [`The licence changed while you read it${done.outdated ? `: the current one is version ${done.outdated}` : ''}.`, `Read the new one with ${again}`] }
  }
  return { accepted: done.accepted }
}

/**
 * What an unattended run says: the licence is the account holder's to accept, how to show it to
 * them, and how to record their yes.
 *
 * @param {{ version: string, url: string|null }} licence
 * @param {string} again - the command to run once it is accepted
 * @returns {string[]}
 */
export function unattendedLines(licence, again) {
  return [
    `The Application Engine's licence, version ${licence.version}, is for the person whose account this is to accept.`,
    `Show it to them: uniweb engine licence${licence.url ? ` (it is also at ${licence.url})` : ''}`,
    `With their yes: uniweb engine licence --accept ${licence.version}`,
    `Then: ${again}`,
  ]
}

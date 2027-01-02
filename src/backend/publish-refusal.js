/**
 * What `uniweb publish` says of a publish the backend refused for anything but payment (a `402` is
 * `payment-handoff.js`'s).
 *
 * ⭐ THE BACKEND'S SENTENCE IS THE HEADLINE. A refusal is a problem document whose `detail` is written
 * for the person: the site's own backend isn't running yet, or what the site pays for is an
 * administrator's to settle. So it is shown as it came, whatever `reason` it carries, since the set of
 * reasons is open. ⛔ Until 2026-12-31 the person read `HTTP 409 Conflict` and the raw document, cut at
 * 800 characters.
 *
 * ⭐ A `403` THAT SAYS WHY IS NOT THE CREDENTIALS. It is an account that may not do this to the site,
 * which signing in again doesn't change. The login advice stays with a `401`, and with a `403` that
 * says nothing.
 *
 * ⭐ `applied` RIDES A REFUSAL TOO. A publish settles the site's plan first, so one held back after
 * that, such as one that waits for a backend it has just paid for, has already changed what the site
 * pays for. The next publish owes nothing for it and doesn't mention it, so it is said here or never.
 *
 * ⭐ ONE REFUSAL SETTLES ITSELF: the site's own backend isn't running yet. So the publish is asked for
 * again until it goes through (`askWhileBackendStarts`), and only one that runs out of time is reported.
 */

import { setTimeout as pause } from 'node:timers/promises'

/** Said of every refused publish: the push that came before it holds. */
export const NOTHING_LIVE = 'The site is synced as a draft; nothing was made live.'

const CREDENTIALS = "Credentials weren't accepted — run `uniweb login` again."

const isSentence = (value) => typeof value === 'string' && value.trim() !== ''

const STARTING = 'backend_starting'

// Starting a backend takes about a minute, or some fifteen where a server has to be opened for it: past
// three, the person is told rather than kept.
const WAIT = 180_000
const BETWEEN = 3_000

/** The problem document a refusal carries, or null: a proxy's page, or nothing. */
function readProblem(body) {
  try {
    return JSON.parse(body)
  } catch {
    return null
  }
}

const appliedIn = (problem) => (Array.isArray(problem?.applied) ? problem.applied.filter(isSentence) : [])

/**
 * ⭐ A publish held back because the site's own backend isn't running yet (`409 backend_starting`) is asked
 * for again until it goes through, is refused for something else, or has been waited for long enough
 * [Diego, 2027-01-01]. Any other answer comes back as it is, without a wait.
 *
 * What the refused publish changed in what the site pays for is said before the wait, not after it: a
 * person may stop waiting, and no later answer mentions it.
 *
 * @param {object} o
 * @param {Response} o.response - the publish's answer
 * @param {string} o.body - its body, read
 * @param {() => Promise<Response>} o.publish - the same publish again, with no confirmation: what it
 *   settled is settled
 * @param {object} o.say - { info, dim } reporters
 * @param {() => number} [o.now]
 * @param {(ms: number) => Promise<void>} [o.sleep]
 * @returns {Promise<{ response: Response, body: string, said: string[] }>} the last answer, with its body
 *   read unless it went through, and the changes already said
 */
export async function askWhileBackendStarts({ response, body, publish, say, now = Date.now, sleep = pause }) {
  const said = []
  const until = now() + WAIT
  let told = false
  let took = 0 // the last request, which a backend may hold for a while before it answers
  while (response.status === 409 && now() + BETWEEN + took <= until) {
    const problem = readProblem(body)
    if (problem?.reason !== STARTING) break
    for (const line of appliedIn(problem)) {
      say.info(line)
      said.push(line)
    }
    if (!told) {
      told = true
      say.info("The site's own backend isn't running yet. Starting one takes about a minute, and the site is published once it runs.")
      say.dim('Waiting for it, up to 3 minutes…')
    }
    await sleep(BETWEEN)
    const asked = now()
    response = await publish()
    took = now() - asked
    body = response.ok ? '' : await response.text().catch(() => '')
  }
  return { response, body, said }
}

/**
 * Read a publish's failed answer into what to print. Pure: the caller prints it and exits.
 *
 * @param {object} o
 * @param {number} o.status - the HTTP status
 * @param {string} [o.statusText]
 * @param {string} [o.body] - the raw response body
 * @param {string[]} [o.said] - changes the publish made that were already said, while it waited
 * @returns {{ headline: string, lines: string[], applied: string[], stands: string|null }} `lines`
 *   explain the headline; `applied` are the backend's sentences for what this publish changed in what
 *   the site pays for, and `stands` says that it holds, those already said included, `null` with none
 */
export function readPublishRefusal({ status, statusText = '', body = '', said = [] } = {}) {
  const problem = readProblem(body)
  const detail = isSentence(problem?.detail) ? problem.detail : null
  const applied = appliedIn(problem)
  const changes = said.length + applied.length
  const stands =
    changes === 0
      ? null
      : changes === 1
        ? "That change to what the site pays for stands: the next publish doesn't ask for it again."
        : "Those changes to what the site pays for stand: the next publish doesn't ask for them again."

  // A refusal, which publishes nothing. ⛔ Not a `5xx`: a backend that failed hasn't said what it did.
  if (detail && status >= 400 && status < 500 && status !== 401) {
    return {
      headline: detail,
      lines: [NOTHING_LIVE, 'Once that is settled, run `uniweb publish` again.'],
      applied,
      stands
    }
  }

  const lines = []
  if (status === 401 || status === 403) lines.push(CREDENTIALS)
  if (detail) lines.push(detail)
  else if (body) lines.push(body.slice(0, 800))
  return { headline: `Publish rejected: HTTP ${status} ${statusText}`.trimEnd(), lines, applied, stands }
}

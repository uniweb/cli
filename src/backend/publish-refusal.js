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
 */

/** Said of every refused publish: the push that came before it holds. */
export const NOTHING_LIVE = 'The site is synced as a draft; nothing was made live.'

const CREDENTIALS = "Credentials weren't accepted — run `uniweb login` again."

const isSentence = (value) => typeof value === 'string' && value.trim() !== ''

/**
 * Read a publish's failed answer into what to print. Pure: the caller prints it and exits.
 *
 * @param {object} o
 * @param {number} o.status - the HTTP status
 * @param {string} [o.statusText]
 * @param {string} [o.body] - the raw response body
 * @returns {{ headline: string, lines: string[], applied: string[], stands: string|null }} `lines`
 *   explain the headline; `applied` are the backend's sentences for what this publish changed in what
 *   the site pays for, and `stands` says that it holds, `null` with none
 */
export function readPublishRefusal({ status, statusText = '', body = '' } = {}) {
  let problem = null
  try {
    problem = JSON.parse(body)
  } catch {
    /* not a problem document: a proxy's page, or nothing */
  }
  const detail = isSentence(problem?.detail) ? problem.detail : null
  const applied = Array.isArray(problem?.applied) ? problem.applied.filter(isSentence) : []
  const stands =
    applied.length === 0
      ? null
      : applied.length === 1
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

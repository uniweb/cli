/**
 * What `register` says when the registry refuses a version that would break its major
 * (`version_breaks_major`).
 *
 * ⭐ A MAJOR IS THE SITE OWNER'S CONSENT. A site that names a version of a major takes that major's
 * newest release at its next publish, from the app or the CLI, so a release may add to what its
 * major has and never take any of it away. The registry compares each version with the newest
 * release of its major below it, once, at registration, and refuses one that removes or changes the
 * type of anything an author composes with (backend, 2026-12-06). It names what in `removals`, in
 * ten categories; this says them in the framework's words, with the way on: keep them, or register
 * the version as a new major, which a site takes only when it names it.
 *
 * A category this file doesn't know is still listed, as the registry wrote it, so a refusal the
 * registry learns to make explains itself the day it ships.
 */

import { parseSemver } from './semver-precedence.js'

/** Each category of `removals`, as a phrase. A tuple names its component first. */
const PHRASES = {
  components: (name) => `section type ${name}`,
  params: ([type, param]) => `${type}'s param ${param}`,
  retyped: ({ component, param, from, to }) => `${component}'s param ${param}, a ${to} where it was a ${from}`,
  option_values: ([type, param, value]) => `${type}'s param ${param}, its option ${value}`,
  slots: ([type, slot]) => `${type}'s content ${slot}`,
  layouts: (name) => `layout ${name}`,
  areas: ([layout, area]) => `${layout}'s area ${area}`,
  vars: (name) => `theme variable ${name}`,
  props: (name) => `the foundation's prop ${name}`,
  data: ([type, key]) => `${type}'s data key ${key}`
}

/**
 * The refusal's `removals`, one phrase each.
 *
 * @param {Record<string, unknown[]>|null|undefined} removals
 * @returns {string[]}
 */
export function removalPhrases(removals) {
  if (!removals || typeof removals !== 'object') return []
  const out = []
  for (const [category, items] of Object.entries(removals)) {
    if (!Array.isArray(items)) continue
    for (const item of items) {
      const say = PHRASES[category]
      let phrase = null
      try {
        phrase = say ? say(item) : null
      } catch {
        phrase = null
      }
      out.push(phrase && !phrase.includes('undefined') ? phrase : `${category}: ${JSON.stringify(item)}`)
    }
  }
  return out
}

/**
 * The lines `register` prints for a `version_breaks_major` refusal.
 *
 * @param {object} o
 * @param {string} o.name - the foundation's registered name, `@scope/name`
 * @param {string} o.version - the version refused
 * @param {string|null} o.comparedWith - the release it was compared with (`compared_with`)
 * @param {Record<string, unknown[]>|null} o.removals
 * @param {string|null} [o.newest] - the newest version registered, of any major, when known
 * @returns {{ head: string, items: string[], why: string|null, ways: string }}
 */
export function breaksMajorLines({ name, version, comparedWith, removals, newest = null }) {
  const v = parseSemver(version)
  const top = parseSemver(newest)
  const line = v ? `${v.major}.x` : null
  // A version that opens a major must be newer than every version registered.
  const next = v ? `${Math.max(v.major, top ? top.major : v.major) + 1}.0.0` : null
  const before = comparedWith ? `${comparedWith}, the newest ${line ? `${line} ` : ''}release before it,` : 'the release before it'
  return {
    head: `${name}@${version} was not registered: it removes or changes what ${before} has.`,
    items: removalPhrases(removals),
    why: line
      ? `Every site on ${line} takes the newest ${line} release at its next publish, so a ${line} release keeps everything ${line} has.`
      : null,
    ways: next
      ? `Keep them, or release this as a new major: set "version" to "${next}" in the foundation's package.json, then run the command again. Sites move to ${next} only when they name it.`
      : 'Keep them, or release this as a new major, which sites move to only when they name it.'
  }
}

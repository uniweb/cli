/**
 * A registry holding the versions given, each with its digest, answering the two reads the CLI
 * makes of it as the registry answers them (since 2026-12-06): the newest version by SemVer
 * precedence (`readFoundationLatest`), and for one major its newest version as `newest_release`,
 * `{ major }` alone when the major holds none (`readFoundationMajor`). A version registered with a
 * label before labels were refused is a version like any other, where that order puts it
 * (`1.3.0-rc.1` below `1.3.0`), in both.
 *
 * `only` limits both reads to one name, as a catalog that holds no other.
 */

import { compareSemverPrecedence, parseSemver } from '../../src/utils/semver-precedence.js'

const newest = (list) =>
  list.reduce((a, b) => (!a || compareSemverPrecedence(b.version, a.version) === 1 ? b : a), null)

/**
 * @param {Object<string, string|null>} versions - each registered version → its digest
 * @param {{ only?: string }} [o]
 */
export function catalog(versions, { only } = {}) {
  const all = Object.entries(versions).map(([version, digest]) => ({ version, ...(digest && { digest }) }))
  const holds = (name) => all.length > 0 && (!only || name === only)
  return {
    async readFoundationLatest(name) {
      if (!holds(name)) return null
      const n = newest(all)
      return { latest_version: n.version, digest: n.digest ?? null }
    },
    async readFoundationMajor(name, major) {
      if (!holds(name)) return null
      const ofMajor = all.filter((e) => parseSemver(e.version)?.major === major)
      const top = newest(ofMajor)
      return { major, ...(top && { newest_release: top }) }
    }
  }
}

/** The major read alone, for a stub that answers the newest read itself. */
export const majorReads = (versions, o) => catalog(versions, o).readFoundationMajor

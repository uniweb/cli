/**
 * What a local version is weighed against before it is released: the registered version it must
 * pass to be new.
 *
 * Every version of a major reaches every site on that major at the site's next publish, and the
 * registry orders versions within their major, leaving old majors open (backend, 2026-12-06,
 * `GET /dev/registry/{scope}/{name}/major/{major}`): a new version must pass the newest of its
 * major, and a version whose major holds none opens the major and must pass every version
 * registered. So a copy on `1.x` releases `1.x` versions while `2.x` moves on, and is behind only
 * when a newer `1.x` is registered.
 */

import { parseSemver } from './semver-precedence.js'

/**
 * @typedef {{ version: string, digest?: string|null }} Registered
 * @typedef {{ major: number, newest_release?: Registered }} MajorLine
 */

/**
 * @param {string|null|undefined} version - the local version
 * @param {MajorLine|null} line - the registry's read of that version's major; null when it could not say
 * @param {Registered} newest - the newest version registered, of any major
 * @returns {{ version: string, digest: string|null, major: number|null }} the registered version to
 *   pass, with `major` when it is the newest of the local version's own major, `null` when it is the
 *   newest registered: the local version opens its major, or the registry could not say what it holds.
 */
export function versionToPass(version, line, newest) {
  const v = parseSemver(version)
  const own = line?.newest_release
  if (v && own?.version) return { version: own.version, digest: own.digest ?? null, major: v.major }
  return { version: newest.version, digest: newest.digest ?? null, major: null }
}

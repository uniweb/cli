/**
 * What a local version is weighed against before it is released: the registered version it must
 * pass to be new.
 *
 * Every release of a major reaches every site on that major at the site's next publish, and the
 * registry orders versions within their major, leaving old majors open (backend, 2026-12-06,
 * `GET /dev/registry/{scope}/{name}/major/{major}`): a new release must pass the newest release of
 * its major, a new pre-release the newest version of its major, and a version whose major holds none
 * opens the major and must pass every version registered. So a copy on `1.x` releases `1.x`
 * versions while `2.x` moves on, and is behind only when a newer `1.x` is registered.
 */

import { parseSemver } from './semver-precedence.js'

/**
 * @typedef {{ version: string, digest?: string|null }} Registered
 * @typedef {{ major: number, newest_release?: Registered, newest?: Registered }} MajorLine
 */

/**
 * @param {string|null|undefined} version - the local version
 * @param {MajorLine|null} line - the registry's read of that version's major; null when it could not say
 * @param {Registered} newest - the newest version registered, of any major
 * @returns {{ version: string, digest: string|null, major: number|null }|null} the registered version
 *   to pass, with `major` when it is the newest of the local version's own major, `null` when it is
 *   the newest registered. Null when there is none to pass: a release into a major that holds only
 *   pre-releases passes none of them.
 */
export function versionToPass(version, line, newest) {
  const v = parseSemver(version)
  const own = (e) => (e?.version ? { version: e.version, digest: e.digest ?? null, major: v.major } : null)
  if (!v || !line || !(line.newest_release || line.newest)) {
    return { version: newest.version, digest: newest.digest ?? null, major: null }
  }
  return v.pre.length ? own(line.newest) : own(line.newest_release)
}

/**
 * The newest version of a major the registry holds, of either kind: what a run that releases nothing
 * binds the site to when there is no version to pass.
 *
 * @param {MajorLine|null} line
 * @returns {{ version: string, digest: string|null, major: number }|null}
 */
export function newestOfLine(line) {
  const e = line?.newest ?? line?.newest_release
  return e?.version ? { version: e.version, digest: e.digest ?? null, major: line.major } : null
}

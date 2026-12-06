/**
 * How a registry orders a foundation's versions.
 *
 * ⭐ A foundation's version is three numbers, `major.minor.patch` (`isFoundationVersion`).
 * Pre-releases and build metadata mean nothing for a foundation [Diego, 2026-12-06: "The
 * concept doesn't have a meaning for us. We are not bound by semver or what happens with
 * libraries or npm. We are NOT that."]. A version registered with a label before labels were
 * refused is a version like any other, where SemVer 2.0.0's precedence puts it, so these still
 * read one in that order: a label sorts below its numbers (`1.0.0-rc.1` < `1.0.0`), and build
 * metadata carries no order (`1.2.0+b` equals `1.2.0`).
 *
 * ⚖️ Not `compareSemver` in `dep-survey.js`: that one reads dependency specs
 * (`^1.2.3`) for `uniweb update` and compares major.minor.patch only. This one
 * is strict — anything that is not a SemVer version is `null`, never a guess.
 */

// The regex published with the SemVer 2.0.0 specification (semver.org, §FAQ).
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/

/**
 * @param {unknown} version
 * @returns {{ major: number, minor: number, patch: number, pre: string[] }|null}
 */
export function parseSemver(version) {
  if (typeof version !== 'string') return null
  const m = SEMVER.exec(version)
  if (!m) return null
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] }
}

/**
 * Whether `version` is a foundation's version: three numbers, `major.minor.patch`, with
 * no label (`1.0.0-beta.1`) and no build metadata (`1.0.0+b`).
 *
 * @param {unknown} version
 * @returns {boolean}
 */
export function isFoundationVersion(version) {
  const v = parseSemver(version)
  return Boolean(v) && !v.pre.length && version === `${v.major}.${v.minor}.${v.patch}`
}

/**
 * The next version above `version` — what changed code under a registered version, and
 * `--bump`, release under: its next patch, three numbers (`1.4.2` → `1.4.3`). A version
 * registered with a label before labels were ruled out gets the next patch of its numbers
 * (`2.0.0-beta.3` → `2.0.1`), which every order puts above it.
 *
 * @param {string} version
 * @returns {string|null} null when `version` is not a version at all
 */
export function nextVersionAbove(version) {
  const v = parseSemver(version)
  return v ? `${v.major}.${v.minor}.${v.patch + 1}` : null
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {-1|0|1|null} how `a` sorts against `b`; null when either is not SemVer
 */
export function compareSemverPrecedence(a, b) {
  const x = parseSemver(a)
  const y = parseSemver(b)
  if (!x || !y) return null
  for (const part of ['major', 'minor', 'patch']) {
    if (x[part] !== y[part]) return x[part] > y[part] ? 1 : -1
  }
  // A version with a pre-release sorts below the same version without one.
  if (!x.pre.length || !y.pre.length) {
    return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1
  }
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    if (p === q) continue
    const pNum = /^\d+$/.test(p)
    const qNum = /^\d+$/.test(q)
    // Numeric identifiers compare numerically and sort below alphanumeric ones.
    if (pNum && qNum) return BigInt(p) > BigInt(q) ? 1 : -1
    if (pNum !== qNum) return pNum ? -1 : 1
    return p > q ? 1 : -1
  }
  return 0
}

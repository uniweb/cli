/**
 * The engine floor a foundation states, `package.json`'s `uniweb.engine`: the oldest Application
 * Engine release its code works with, as MAJOR.MINOR. `register` sends it as `info.engine`, and a
 * backend refuses the registration of a floor it doesn't serve (`@uniweb/build`'s `engineFloor`).
 *
 * ⭐ RAISED HERE, AS THE CODE IS TESTED [Diego, 2026-11-30: "ok, go with engine and tell
 * backend"]. Each time `uniweb dev` (or `uniweb engine register`) registers a foundation on the
 * engine on this machine, the floor rises to that engine's release, and never falls. So it says
 * what the code was tested against, and it lives in the foundation's source, since a publish may
 * run from a machine with no engine. A developer may write it too.
 *
 * ⛔ Only an engine that names a release raises it: a `version` that parses as MAJOR.MINOR.PATCH,
 * any `+…` after it ignored, with MAJOR ≥ 1. `dev`, a `0.0.0+…` build from before the first release
 * tag, and an engine.json with no `version` leave the floor as it is [backend, 2026-11-30].
 *
 * @module
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The floor an engine's `version` gives, `'1.6'` for `1.6.0` or `1.6.0+12.abc12345` — or null when
 * it names no release.
 *
 * @param {unknown} version - `engine.json`'s `version`
 * @returns {string|null}
 */
export function floorOfEngineVersion(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(\+.*)?$/.exec(typeof version === 'string' ? version : '')
  if (!m || Number(m[1]) < 1) return null
  return `${Number(m[1])}.${Number(m[2])}`
}

/** `[major, minor]` of a floor as written, or null when it isn't one. */
function partsOf(floor) {
  const m = /^(\d+)\.(\d+)(\.\d+)?$/.exec(typeof floor === 'string' ? floor : '')
  return m ? [Number(m[1]), Number(m[2])] : null
}

/** Whether `floor` is a floor as written: a `MAJOR.MINOR` string, or `MAJOR.MINOR.PATCH`. */
export const isEngineFloor = (floor) => partsOf(floor) !== null

/**
 * The floor a foundation states when it is above the engine's release, or null: what explains a
 * registration the engine refused, and what says a project already registered was tested on a newer
 * one. ⛔ It decides nothing: which floors an engine serves is the engine's own answer.
 *
 * @param {string} foundationDir
 * @param {object|null|undefined} engineInfo - the engine's `engine.json`
 * @returns {string|null}
 */
export function floorAboveEngine(foundationDir, engineInfo) {
  const engine = partsOf(floorOfEngineVersion(engineInfo?.version))
  if (!engine) return null
  let floor
  try {
    floor = JSON.parse(readFileSync(join(foundationDir, 'package.json'), 'utf8'))?.uniweb?.engine
  } catch {
    return null
  }
  const want = partsOf(floor)
  if (!want) return null
  return want[0] > engine[0] || (want[0] === engine[0] && want[1] > engine[1]) ? floor : null
}

/**
 * Raise a foundation's floor to what the engine it is registered on names, never lowering it.
 *
 * @param {string} foundationDir
 * @param {object|null|undefined} engineInfo - the engine's `engine.json`
 * @returns {{ floor: string, from: string|null }|null} what it rose to and from, or null when it
 *   stays as it was
 */
export function raiseEngineFloor(foundationDir, engineInfo) {
  const floor = floorOfEngineVersion(engineInfo?.version)
  return floor ? raiseFloorTo(foundationDir, floor) : null
}

/**
 * Raise a foundation's floor to `floor`, never lowering it. `package.json` is rewritten only when the
 * floor rises, its other keys and indentation kept.
 *
 * @param {string} foundationDir
 * @param {string} floor - as `isEngineFloor` takes it
 * @returns {{ floor: string, from: string|null }|null}
 */
export function raiseFloorTo(foundationDir, floor) {
  const path = join(foundationDir, 'package.json')
  let text
  let pkg
  try {
    text = readFileSync(path, 'utf8')
    pkg = JSON.parse(text)
  } catch {
    return null
  }
  if (!pkg || typeof pkg !== 'object') return null
  const from = pkg.uniweb && typeof pkg.uniweb === 'object' ? pkg.uniweb.engine : undefined
  const had = partsOf(from)
  const want = partsOf(floor)
  // Never lower: a floor at or above this engine's stays, a higher major included (the engine then
  // refuses the registration, saying `uniweb engine update`).
  if (had && (had[0] > want[0] || (had[0] === want[0] && had[1] >= want[1]))) return null
  pkg.uniweb = { ...(pkg.uniweb && typeof pkg.uniweb === 'object' ? pkg.uniweb : {}), engine: floor }
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? 2
  writeFileSync(path, JSON.stringify(pkg, null, indent) + (text.endsWith('\n') ? '\n' : ''))
  return { floor, from: typeof from === 'string' ? from : null }
}

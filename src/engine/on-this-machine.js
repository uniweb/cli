/**
 * Where the engines on this machine live, and which of them a backend's address is: reads only.
 *
 * Its own module, and one that says nothing, so the backend client asks it (`resolveBackendOrigin`)
 * without reaching the engine's other modules, which talk to a person: nothing `register` reaches
 * writes prose to stdout (`porcelain-stdout.test.js`). `./local.js` re-exports it.
 *
 * @module
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAuthDir } from '../utils/registry-auth.js'

/** Where every engine on this machine lives. */
export function enginesDir() {
  return join(getAuthDir(), 'engines')
}

/** An engine's folder, by name. */
export function engineDir(name) {
  return join(enginesDir(), name)
}

/**
 * What the engine says about itself (`engine.json`), or null before its first start.
 *
 * @param {string} dir
 * @returns {{ api: string, records?: string, admin?: string, ready?: string, home_org?: string, owner?: { username?: string, sign_in?: string }, cli_token?: string, functions_key?: string }|null}
 */
export function readEngineInfo(dir) {
  try {
    const info = JSON.parse(readFileSync(join(dir, 'engine.json'), 'utf8'))
    return info && typeof info.api === 'string' ? info : null
  } catch {
    return null
  }
}

/** The origin of an address, or null. */
export function originOf(url) {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/**
 * The engine on this machine whose API answers at `origin`, by origin alone, or null: what says
 * a backend is a developer's own engine, which the CLI never signs in to.
 *
 * @param {string|null|undefined} origin
 * @returns {{ name: string, dir: string, info: object }|null}
 */
export function engineAtOrigin(origin) {
  const want = origin ? originOf(origin) : null
  if (!want || !existsSync(enginesDir())) return null
  for (const name of readdirSync(enginesDir())) {
    const dir = engineDir(name)
    const info = readEngineInfo(dir)
    if (info?.api && originOf(info.api) === want) return { name, dir, info }
  }
  return null
}

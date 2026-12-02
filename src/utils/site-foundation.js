/**
 * The foundation a site declares in its `site.yml`, as written: a workspace package's name, a
 * catalog ref (`@org/name@1.2.3`) or a URL. The site preview reads it to tell a clone from a
 * workspace site (`../backend/site-preview.js`).
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import yaml from 'js-yaml'

/**
 * The foundation a site declares, or null.
 *
 * @param {string} sitePath
 * @returns {string|null}
 */
export function readDeclaredFoundation(sitePath) {
  for (const name of ['site.yml', 'site.yaml']) {
    const path = join(sitePath, name)
    if (!existsSync(path)) continue
    try {
      return yaml.load(readFileSync(path, 'utf8'))?.foundation ?? null
    } catch {
      return null
    }
  }
  return null
}

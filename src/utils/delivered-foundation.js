/**
 * The words for the foundation version a publish delivers, said the same way by `publish`,
 * `status` and `dev`.
 *
 * ⭐ WHAT A PUBLISH DELIVERS IS THE BACKEND'S CHOICE, READ, NEVER WORKED OUT HERE. For a foundation
 * a site names by catalog ref, a publish, from the app or the CLI, delivers the newest release of
 * the named version's major whose code is stored, and the named version when there is none
 * (backend, 2026-12-06; measured from the CLI the same day). A major is the site owner's consent: a
 * site moves to another only when `site.yml` names it, and a site that names a pre-release follows
 * nothing newer. `site.yml` keeps naming its version: it records what the site's content was
 * composed with. The backend names its choice, in a publish's reply (`delivered_foundation`) and in
 * the site's status (`publish_foundations`).
 */

import { parseCatalogRef } from '@uniweb/build/uwx'

/**
 * Why a site gets another version of its foundation than the one it names, as a clause: "the
 * newest 1.x release (site.yml names 1.0.0)".
 *
 * @param {string|null} named - the `@scope/name@version` the site names
 * @param {string|null} delivered - the version the backend delivers for it
 * @returns {string|null} null when they are the same, or either is not a catalog ref of one foundation
 */
export function deliveredClause(named, delivered) {
  const n = parseCatalogRef(named)
  const d = parseCatalogRef(delivered)
  if (!n || !d || named === delivered || n.scope !== d.scope || n.name !== d.name) return null
  const [major] = n.version.split('.')
  return `the newest ${major}.x release (site.yml names ${n.version})`
}

/**
 * What `publish` says when it delivered another version of the foundation than the site names.
 *
 * @param {string|null} named
 * @param {string|null} delivered - the publish reply's `delivered_foundation`
 * @returns {string|null}
 */
export function deliveredSentence(named, delivered) {
  const why = deliveredClause(named, delivered)
  return why ? `Foundation ${delivered} went live: ${why}.` : null
}

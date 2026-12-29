/**
 * uniweb register — submit a foundation (and the data schemas it renders), or a
 * standalone schemas package (the data schemas alone, no foundation), to the
 * registry as one names-only `.uwx` document (uwx-format.md §5).
 *
 * `uniweb login && uniweb register`. Distinct from `uniweb publish`, which ships a
 * SITE — and releases the site's local foundation by running this command
 * (`backend/foundation-bring-along.js`).
 *
 * If the foundation's `dist/` is missing or stale — no build, a version bump
 * since it, a source file or a library's newer than it, other packages installed since, no SSR
 * bundle (`foundationNeedsBuild`) — `register` builds it first. Preview paths (`--dry-run`, `-o`) never write to
 * `dist/`; they require a pre-built foundation.
 *
 * Run from a foundation, or from a schemas-only package — a package holding a
 * `schemas/*.yml` folder (a library's), or one that exports schemas (e.g.
 * `@uniweb/schemas`, any `@org/schemas`). The schemas-only package is auto-detected
 * and submits its data schemas standalone (foundation-less); same flags, `--scope`
 * names them.
 *
 * A foundation's register first registers the types it names that a library
 * defines, from the library (`backend/library-types.js`): the registry takes a
 * foundation only once the types it names are registered. So `push` and `publish`,
 * which release a site's foundation with this command, register them too.
 *
 * Usage:
 *   uniweb register                      Build the .uwx, submit it, then deliver
 *                                        the foundation's dist/ code (plan +
 *                                        upload — see utils/code-upload.js)
 *   uniweb register --scope @org         A foundation whose name is bare: register it under
 *                                        @org (resolves @/x -> @org/x) and write the scope
 *                                        into its name in main.js. Refused when the name
 *                                        already carries another scope — a foundation's
 *                                        scope is the one in its name.
 *                                        A schemas-only package: publish under @org.
 *                                        Default: its package.json "uniweb.scope".
 *   uniweb register --schema-only        Skip the code delivery (schemas land, no dist upload)
 *   uniweb register --dry-run            Print the .uwx + the code file plan; submit nothing
 *   uniweb register -o foundation.uwx    Write the .uwx to a file; submit nothing
 *   uniweb register --json               Porcelain: ONE compact JSON line on stdout
 *                                        ({ok,scope,origin,entities:[{name,uuid,version,unchanged}]}),
 *                                        all human output to stderr — for scripted callers
 *
 * Endpoint: UNIWEB_SERVER  >  the backend you are logged in to  >  the default
 *   (~/.uniweb/config.json, else uniweb.app) — resolveBackendOrigin. No backend flag:
 *   switching is `uniweb login --server <url>`.
 * Auth (submit only):  UNIWEB_TOKEN  >  the stored session  >  `uniweb login`.
 */

// DEFERRED foundation-registration capabilities (the legacy `uniweb publish` had
// these; the new backend doesn't yet — captured here so the design intent isn't
// lost, and the legacy code could be removed). Implement as `register` flags (or
// backend-side policy) when the need is real:
//
//   • ACCESS POLICY — legacy `--edit-access open|restricted`. On the old registry
//     this gated who could act on the foundation. Its meaning is
//     unclear for the new model: there is no editing of a foundation's code or
//     schema, so it is most likely a LICENSING / access-control concern (who may
//     use/reference the foundation), not "editing". Revisit as `--access` (or an
//     org/licensing policy on the backend) when foundation licensing lands.
//
//   • VERSION PROPAGATION — legacy `--propagate`. Opts a newly-registered version
//     into the registry's version-update walk: trusting sites whose policy allows
//     the jump (e.g. auto-patch) adopt it with no rebuild; default was "silent"
//     (stored, nothing moves). Implement once the backend has a
//     version-update/propagation policy; until then every register is silent.

import {
  existsSync,
  readFileSync,
  writeFileSync,
  statSync
} from 'node:fs'
import { execSync } from 'node:child_process'
import { resolve, join, relative } from 'node:path'
import prompts from 'prompts'
import { collectNestedRefs } from '@uniweb/schemas/format'
import { buildRegistryPackage, buildSchemaOnlyPackage } from '@uniweb/build/uwx'
import {
  classifyPackage,
  isSchemasPackage,
  collectStandaloneSchemas,
  buildMappingMap,
  ownMappingFiles,
  loadMappingFile,
  ownComputeFiles,
  readComputeFile,
  computeFileDigest,
  resolveFoundationSrcPath,
  readFoundationName,
  checkFoundationName,
  checkRegistrationScope,
  splitFoundationName
} from '@uniweb/build'
import {
  suggestFoundationName,
  writeFoundationName
} from '../utils/foundation-name.js'
import { readRegistryAuth } from '../utils/registry-auth.js'
import {
  collectDistFiles,
  computeFoundationDigest,
  readRuntimePin
} from '../utils/code-upload.js'
import { deriveScope, publishScope, belongsToScope } from '../utils/registry-orgs.js'
import { BackendClient } from '../backend/client.js'
import { resolveWorkspace, scopeOfWorkspace, topOfChildHandle, SOURCE_LABEL } from '../backend/workspace.js'
import { engineAtOrigin } from '../engine/on-this-machine.js'
import { writeJsonPreservingStyleAsync } from '../utils/json-file.js'
import { newerInput } from '../utils/foundation-freshness.js'
import { unregisteredLocalTypes } from '../backend/unregistered-types.js'
import { typesFromLibraries, typesNamedBy } from '../backend/library-types.js'
import {
  findWorkspaceRoot,
  findFoundations,
  promptSelect
} from '../utils/workspace.js'
import { isNonInteractive, getCliPrefix } from '../utils/interactive.js'
import { checkFlags } from '../utils/flag-guard.js'
import { breaksMajorLines } from '../utils/major-refusal.js'
import { isFoundationVersion, parseSemver } from '../utils/semver-precedence.js'

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[36m'
}
// Porcelain (`--json`) mode: stdout carries ONLY the final compact JSON line, so
// all human/colored output diverts to stderr. `emitJson` writes to the REAL
// stdout (bypassing the redirect). `jsonMode`/`jsonEmitted`/`lastError` are reset
// per run by the exported `register` wrapper.
let jsonMode = false
let jsonEmitted = false
let lastError = null
const log = (...a) => (jsonMode ? console.error(...a) : console.log(...a))
const success = (m) => log(`${colors.green}✓${colors.reset} ${m}`)
const error = (m) => {
  lastError = String(m)
  console.error(`${colors.red}✗${colors.reset} ${m}`)
}
const info = (m) => log(`${colors.blue}→${colors.reset} ${m}`)
const emitJson = (obj) => {
  jsonEmitted = true
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function flagValue(args, name) {
  const eq = args.find((a) => a.startsWith(`${name}=`))
  if (eq) return eq.slice(name.length + 1)
  const i = args.indexOf(name)
  if (i !== -1 && args[i + 1] && !args[i + 1].startsWith('-'))
    return args[i + 1]
  return null
}

// The uniweb CLI version, for the `.uwx` exporter envelope. Safe fallback if the
// package.json isn't reachable.
function cliVersion() {
  try {
    return JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    ).version
  } catch {
    return '0.0.0'
  }
}

// A SCHEMAS-ONLY package's recorded publish org, from its package.json `uniweb.scope`
// (`{ "uniweb": { "scope": "@acme" } }`) — the default when `--scope` is absent. It
// has no main.js whose name could carry it. ⛔ A foundation's scope is part of its name
// (2026-09-22); its `uniweb.scope` is refused by `readFoundationName`.
function readPkgScope(foundationDir) {
  try {
    const pkg = JSON.parse(
      readFileSync(join(foundationDir, 'package.json'), 'utf8')
    )
    // ⭐ Else the `@org` of a package named `@org/schemas`, as `packageTypeScope` and the build read
    // it. ⛔ Until 2026-11-10 such a package with no `uniweb.scope` registered under the login's.
    const named = /^@([^/]+)\/schemas$/.exec(typeof pkg?.name === 'string' ? pkg.name : '')
    return pkg?.uniweb?.scope || (named ? `@${named[1]}` : null)
  } catch {
    return null
  }
}

// Record the chosen publish scope in a schemas-only package's package.json so it
// travels with the package (read back by readPkgScope on the next register). Preserves
// the file's existing JSON style. A foundation's goes into its name instead
// (`settleFoundationScope`).
async function writePkgScope(foundationDir, scope) {
  const path = join(foundationDir, 'package.json')
  const pkg = JSON.parse(readFileSync(path, 'utf8'))
  pkg.uniweb = { ...(pkg.uniweb || {}), scope }
  await writeJsonPreservingStyleAsync(path, pkg)
}

// The package's name from its package.json, for display. The standalone schemas
// register has no foundation `_self` to name, so it labels by package name.
function readPkgName(dir) {
  try {
    return (
      JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))?.name || null
    )
  } catch {
    return null
  }
}

// Whether the account is a member of `scope`: true, false, or null when that can't be told. Read to
// explain a refusal, never to gate one; a 401 is the credential itself, so it asks nothing.
async function memberOfScope(res, scope, client) {
  return res.status === 401 ? null : belongsToScope(scope, await client.fetchOrgs().catch(() => null))
}

// A registry name without its scope: `member`, for `@acme/member` and for `member`.
const bareName = (name) => String(name).split('/').pop()

/**
 * Say why the registry refused a submission: a foundation's, a schemas package's, or a library's
 * registered before its foundation.
 *
 * ⭐ NOT A MEMBER OF THE SCOPE IS SAID AS THAT *[Diego, 2026-10-06]*. The registry decides who may
 * release into a scope — its account, or an org's members — and when the orgs read says you are
 * neither, that is the refusal to name. ⛔ Until then a 403 here printed "log in again", the wrong
 * advice for a scope that is not yours.
 *
 * @param {object} o
 * @param {Response} o.res
 * @param {object|null} o.parsedBody
 * @param {string} o.rawBody
 * @param {string} o.scope
 * @param {boolean|null} o.member - `memberOfScope`
 * @param {string} o.what - what was refused, for the not-a-member sentence
 */
function sayRefused({ res, parsedBody, rawBody, scope, member, what }) {
  if (member === false) {
    error(`You can't release ${what}: you're not a member of ${scope}.`)
    log(
      `  ${colors.dim}A member of ${scope} can release it. (The registry answered HTTP ${res.status}.)${colors.reset}`
    )
  } else {
    // A 5xx is the registry's own trouble, a busy one's included: nothing here was refused.
    error(
      `${res.status >= 500 ? "The registry couldn't take the submission" : 'Registry rejected the submission'}: HTTP ${res.status} ${res.statusText}`
    )
  }
  if (member !== false && (res.status === 401 || res.status === 403)) {
    log(
      `  ${colors.dim}The registry didn't accept your credentials — it may use different ones than \`uniweb login\`.${colors.reset}`
    )
    log(
      `  ${colors.dim}Log in again (uniweb login --server <url>), or check UNIWEB_TOKEN — an existing one may be wrong or expired.${colors.reset}`
    )
  }
  // ⭐ **Surface `detail` as a sentence, not as a JSON dump.** The registry
  // answers with problem+json (RFC 9457), and its `detail` is written for a
  // human — it carries the actual next step, which for a rejected
  // re-register is "bump the version". Printing the whole body dimmed put
  // that sentence inside a blob, at the end of a 500-char truncation, in the
  // one moment the reader most needs it.
  //
  // ⚖️ Keyed on the SHAPE, not on any particular code: a new refusal the CLI
  // has never seen explains itself the day the backend ships it, with no
  // release here. That is the property worth having — this branch exists
  // because a 422 the CLI did not know about arrived exactly that way.
  if (parsedBody?.detail) {
    log(`  ${parsedBody.detail}`)
    const code = parsedBody.code ?? parsedBody.reason
    if (code) {
      log(`  ${colors.dim}(${code})${colors.reset}`)
    }
  } else if (rawBody) {
    log(`  ${colors.dim}${rawBody.slice(0, 500)}${colors.reset}`)
  }
  // A 409 that names a version and isn't the foundation's own, which resumes: a type's, whose next
  // version somebody else's registration took while this one ran.
  if (res.status === 409 && parsedBody?.name && parsedBody.version !== undefined) {
    log(`  Someone registered ${scope}/${bareName(parsedBody.name)} at the same moment. Run the command again: yours goes in after theirs.`)
  }
}

/**
 * The mappings a foundation carries from a library (`lib.mappings`, in full), read from its
 * `mappings/`, with each one a `keys_from` names there, keyed `@/<name>` as the library spells them.
 */
async function libraryMappingsWanted(lib, own) {
  if (!(lib.mappings || []).length) return {}
  const files = new Map(ownMappingFiles(lib.dir).map((m) => [`@/${m.name}`, m.file]))
  const out = {}
  const queue = lib.mappings.map(own).filter(Boolean)
  while (queue.length) {
    const ref = queue.pop()
    if (out[ref] || !files.has(ref)) continue
    out[ref] = await loadMappingFile(files.get(ref))
    const from = typeof out[ref]?.keys_from === 'string' ? own(out[ref].keys_from) : null
    if (from) queue.push(from)
  }
  return out
}

/**
 * The compute files a package defines in `dir`'s `compute/` (`foundation/compute.js`), keyed `@/<name>`
 * as `buildRegistryPackage` and `buildSchemaOnlyPackage` take them: each one's exports, the `sha256`
 * and `size` of its bytes as on disk, and its file. Read at register, so what registers is what goes
 * up after.
 *
 * @param {string} dir - a library's root, or a foundation's source root
 * @param {object} [o]
 * @param {Set<string>|null} [o.only] - the `@/x` to keep (a library's, the ones a foundation carries)
 * @param {string} [o.shownIn] - the folder as its errors name it
 * @throws {Error} naming a file that cannot be registered (the build refuses it first)
 */
async function vendorFilesIn(dir, { only = null, shownIn = 'compute' } = {}) {
  const out = {}
  const found = []
  for (const { name, file } of ownComputeFiles(dir)) {
    const ref = `@/${name}`
    if (only && !only.has(ref)) continue
    const { exports, problems } = await readComputeFile(file)
    if (problems.length) found.push(...problems.map((p) => `${shownIn}/${name}.js ${p}`))
    else out[ref] = { exports, ...computeFileDigest(file), file }
  }
  if (found.length) throw new Error(found.join('\n  '))
  return out
}

/**
 * Upload each compute file a call just registered, by its bytes' sha256 (`vendor-uploads`): after the
 * call that registered it, and before the foundation that names it is taken, where the order allows.
 * A file the registry already stores is not sent again.
 *
 * @param {object[]} entities - the call's `@uniweb/vendor-schema` artifacts, names in full
 * @param {Object<string, { file: string }>} files - `@/<name>` → its file (`vendorFilesIn`)
 * @param {object} o
 * @param {BackendClient} o.client
 * @returns {Promise<boolean>} false when one could not be delivered, which is said already
 */
async function uploadVendorFiles(entities, files, { client }) {
  const vendors = entities.filter((e) => e.model === '@uniweb/vendor-schema')
  if (!vendors.length) return true
  info(`Delivering ${vendors.length} compute file(s) …`)
  for (const entity of vendors) {
    const file = files[`@/${entity.name.slice(entity.name.indexOf('/') + 1)}`]?.file
    if (!file) continue
    try {
      const { version, uploaded } = await client.uploadVendorFile({ name: entity.name, file })
      log(`  ${colors.dim}${entity.name}${version != null ? `@${version}` : ''} (${uploaded ? `${entity.size} bytes` : 'already stored'})${colors.reset}`)
    } catch (err) {
      if (err.status >= 400 && err.status < 500 && err.detail) {
        error(`Compute file refused: HTTP ${err.status}`)
        log(`  ${err.detail}`)
        if (err.code) log(`  ${colors.dim}(${err.code})${colors.reset}`)
      } else {
        error(`Could not deliver the compute file ${entity.name}: ${err.message}`)
        log(`  ${colors.dim}It is registered, and a site that calls it waits for it: re-run \`uniweb register\` to deliver it.${colors.reset}`)
      }
      return false
    }
  }
  return true
}

/**
 * Register the data schemas a library defines, before the foundation that names them
 * (`backend/library-types.js`): the library's package whole, as `uniweb register` there sends it.
 *
 * ⚖️ A library of a scope the account isn't a member of can't be registered from here, and needn't
 * be once its types are: the foundation is released against them as the registry holds them, which
 * only that scope's members change. A library made by another org, kept in this workspace, is used
 * so.
 *
 * @param {{ dir: string, scope: string, refs: string[] }} lib - its folder, scope, and the types the
 *   foundation names from it
 * @param {object} o
 * @param {BackendClient} o.client
 * @param {object} o.exporter - the `.uwx` envelope's exporter
 * @param {string} o.at - its folder as the person sees it
 * @param {boolean} [o.upload] - whether to upload its compute files after the call (not on --schema-only)
 * @returns {Promise<{ names: string[], body: object|null }|null>} the names sent and the registry's
 *   answer; null when the release stops, which is said already
 */
async function registerLibraryTypes(lib, { client, exporter, at, upload = true }) {
  let doc
  let vendorFiles = {}
  try {
    // The types the foundation names from it, and no other of its files: those may be another
    // package's to register, or a copy of one the foundation defines (`library-types.js`).
    const own = (ref) => (ref.startsWith('@/') ? ref : ref.startsWith(`${lib.scope}/`) ? `@/${ref.slice(lib.scope.length + 1)}` : null)
    const wanted = new Set(lib.refs.map(own))
    const all = await collectStandaloneSchemas(lib.dir)
    // ⭐ The mappings it carries from here, each with the ones its `keys_from` names, and the types
    // of this library they name: a registry takes a mapping only after what it names.
    const mappings = await libraryMappingsWanted(lib, own)
    for (const decl of Object.values(mappings)) {
      for (const ref of typesNamedBy(decl)) {
        const local = typeof ref === 'string' ? own(ref) : null
        if (local && all[local]) wanted.add(local)
      }
    }
    // …and what those types name, of this library, as the build would have named them.
    for (const queue = [...wanted]; queue.length; ) {
      for (const ref of collectNestedRefs(all[queue.pop()] || {})) {
        const local = own(ref)
        if (local && all[local] && !wanted.has(local)) {
          wanted.add(local)
          queue.push(local)
        }
      }
    }
    // ⭐ The compute files it carries from here, as on disk: registered in this call, uploaded after it.
    vendorFiles = (lib.vendors || []).length
      ? await vendorFilesIn(lib.dir, { only: new Set(lib.vendors.map(own).filter(Boolean)) })
      : {}
    doc = buildSchemaOnlyPackage({
      schemas: Object.fromEntries(Object.entries(all).filter(([key]) => wanted.has(key))),
      mappings,
      vendors: vendorFiles,
      scope: lib.scope,
      exporter
    })
  } catch (err) {
    error(`Could not read the data schemas in ${at}: ${err.message}`)
    return null
  }
  const names = doc.entities.map((e) => e.name)
  const typeNames = doc.entities.filter((e) => e.model === '@uniweb/data-schema').map((e) => e.name)
  const vendorNames = doc.entities.filter((e) => e.model === '@uniweb/vendor-schema').map((e) => e.name)
  const kinds = ['the data schemas', (lib.mappings || []).length && 'mappings', vendorNames.length && 'compute files'].filter(Boolean)
  info(`Registering ${kinds.length > 1 ? `${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}` : kinds[0]} in ${at} (${names.join(', ')}) …`)
  let res
  try {
    res = await client.register(JSON.stringify(doc, null, 2))
  } catch (err) {
    error(`Could not reach the registry at ${client.origin}: ${err.message}`)
    return null
  }
  const rawBody = await res.text().catch(() => '')
  let body = null
  try {
    body = rawBody ? JSON.parse(rawBody) : null
  } catch {
    body = null
  }
  if (res.ok) {
    const answers = Array.isArray(body?.data_schemas) ? body.data_schemas : []
    if (names.length === typeNames.length && answers.length === names.length && answers.every((a) => a?.unchanged === true)) {
      log(`  ${colors.dim}Unchanged: the registry holds them as they are.${colors.reset}`)
    } else {
      const mappingCount = names.length - typeNames.length - vendorNames.length
      success(
        `Registered ${[typeNames.length && `${typeNames.length} data schema(s)`, mappingCount && `${mappingCount} mapping(s)`, vendorNames.length && `${vendorNames.length} compute file(s)`].filter(Boolean).join(' and ')} under ${lib.scope}, from ${at}`
      )
    }
    // Its compute files' bytes, before the foundation that names them is taken (not on --schema-only).
    if (upload && !(await uploadVendorFiles(doc.entities, vendorFiles, { client }))) return null
    return { names, body }
  }
  const member = await memberOfScope(res, lib.scope, client)
  // ⚖️ Released against what the registry holds only when the refusal is the scope's alone: no
  // typed reason, which a change records can't take carries (`destructive_republish`), and an orgs
  // read that says so. ⛔ Until 2026-11-10 any refusal to a non-member went on this way.
  if (member === false && !(body?.code || body?.reason)) {
    const held = await Promise.all(
      lib.refs.map((ref) => client.readDataSchema(ref).catch(() => undefined))
    )
    // A mapping or a compute file isn't read back here: the foundation's own register is refused,
    // naming it and its library, when the registry doesn't hold it.
    if (held.every(Boolean)) {
      const taken = [...lib.refs, ...(lib.mappings || []), ...(lib.vendors || [])]
      const one = taken.length === 1
      info(
        `${taken.join(', ')} ${one ? 'is' : 'are'} registered under ${lib.scope}, whose members change ${one ? 'it' : 'them'}: the foundation is released against ${one ? 'it' : 'them'} as registered.`
      )
      return { names: [], body: null }
    }
  }
  sayRefused({
    res,
    parsedBody: body,
    rawBody,
    scope: lib.scope,
    member,
    what: `data schemas under ${lib.scope}`
  })
  log(
    `  ${colors.dim}The foundation was not submitted: the registry takes a foundation only once the types it names are registered.${colors.reset}`
  )
  return null
}

/**
 * After a refusal, each type the foundation names that another local package defines and the
 * registry doesn't hold, with the command that registers it there (`unregistered-types.js`).
 */
async function sayWhatToRegisterFirst({ schema, defined, targetDir, client }) {
  const missing = await unregisteredLocalTypes({
    named: Object.keys(schema?.dataSchemas || {}),
    defined,
    foundationDir: targetDir,
    client
  }).catch(() => [])
  if (!missing.length) return
  // ⚖️ From the workspace root: `push` and `publish` run this in the foundation's folder, which is
  // not where their person is.
  const root = findWorkspaceRoot(targetDir) || targetDir
  log('')
  for (const { ref, dir } of missing) {
    const at = relative(root, dir) || '.'
    log(`  ${ref} is defined in ${at}/, which has not registered it. Register it there first, from the workspace root:`)
    log(`    ${colors.blue}cd ${at} && npx uniweb register${colors.reset}`)
  }
}

/**
 * Resolve which foundation to register: the cwd if it's a foundation, else the
 * single foundation in the workspace, else prompt (or error in non-interactive).
 * Mirrors `uniweb publish`.
 */
async function resolveFoundationDir(args) {
  const cwd = process.cwd()
  if (classifyPackage(cwd) === 'foundation') return cwd

  const workspaceRoot = findWorkspaceRoot(cwd)
  if (workspaceRoot) {
    const foundations = await findFoundations(workspaceRoot)
    if (foundations.length === 1) return resolve(workspaceRoot, foundations[0])
    if (foundations.length > 1) {
      if (isNonInteractive(args)) {
        error('Multiple foundations found. Run register from the one you mean.')
        for (const f of foundations)
          log(
            `  ${colors.cyan || ''}cd ${f} && ${getCliPrefix()} register${colors.reset}`
          )
        process.exit(1)
      }
      const choice = await promptSelect('Which foundation?', foundations)
      if (!choice) {
        log('\nRegister cancelled.')
        process.exit(0)
      }
      return resolve(workspaceRoot, choice)
    }
  }

  error(
    'No foundation found. Run register from a foundation directory or a workspace that has one.'
  )
  process.exit(1)
}

/**
 * The foundation's name, settled before anything is built or sent.
 *
 * A foundation registers as `@org/<name>`, and sites pin it by that name. The name
 * is `main.js`'s `name`, else package.json's — `readFoundationName`, the rule the
 * build reads for the schema this command submits. ⛔ `src` and `foundation` are
 * the folder the code sits in, not the code: a project scaffolded before the name
 * moved to main.js has package name `src`, and every such project in an org would
 * register the same `@org/src`. So a name that cannot register is ASKED FOR here,
 * once, and kept in main.js — or, with nobody to ask, refused with the line to add.
 * Before the build, so a written name is built into the schema like any edit.
 *
 * @param {string} targetDir
 * @param {{ args: string[], isPreview: boolean }} o
 * @returns {Promise<boolean>} false → stop; the reason is printed
 */
export async function settleFoundationName(targetDir, { args, isPreview }) {
  let read
  try {
    read = await readFoundationName(targetDir)
  } catch (err) {
    error(err.message)
    return false
  }
  const problem = checkFoundationName(read.name)
  if (!problem) return true

  const where = relative(process.cwd(), read.mainFile) || read.mainFile
  // A name refused for its reserved scope keeps the rest of itself: `@uniweb/marketing`
  // suggests `marketing`, which registers under the scope of the workspace you work in.
  const { scope: nameScope, bare } = splitFoundationName(read.name)
  const suggestion =
    (nameScope && checkRegistrationScope(nameScope) && !checkFoundationName(bare) ? bare : null) ||
    suggestFoundationName(targetDir)
  const reason = `${problem[0].toUpperCase()}${problem.slice(1)}.`

  // Nobody to ask — a script, a preview (which writes nothing), or --json (whose
  // stdout is a data channel a prompt would corrupt). Name the fix exactly.
  if (isPreview || jsonMode || isNonInteractive(args)) {
    error(`This foundation has no name it can register under. ${reason}`)
    log(`  Name it in ${colors.bright}${where}${colors.reset}, in the default export:`)
    log(`    ${colors.bright}name: '${suggestion || '<name>'}',${colors.reset}`)
    log(`  ${colors.dim}It registers as @<org>/<name>, and sites pin that name.${colors.reset}`)
    return false
  }

  info(`This foundation needs a name to register under. ${reason}`)
  const { name } = await prompts(
    {
      type: 'text',
      name: 'name',
      message: 'Foundation name (it registers as @<org>/<name>):',
      initial: suggestion || '',
      validate: (v) => checkFoundationName(String(v).trim()) || true
    },
    {
      onCancel: () => {
        log('\nRegister cancelled.')
        process.exit(0)
      }
    }
  )
  const chosen = String(name || '').trim()
  if (!chosen) return false

  const written = writeFoundationName(read.mainFile, chosen, {
    replace: read.source === 'main.js' ? read.name : null
  })
  if (!written.ok) {
    error(`Could not write the name: ${written.reason}.`)
    log(`  Add it to the default export in ${colors.bright}${where}${colors.reset}:  name: '${chosen}',`)
    return false
  }
  // Read it back through the build's own rule — the text edit is only a means.
  const again = await readFoundationName(targetDir).catch(() => null)
  if (again?.name !== chosen) {
    error(`${where} now names the foundation '${chosen}', but it still reads as "${again?.name}".`)
    return false
  }
  success(`Named the foundation ${colors.bright}${chosen}${colors.reset} — kept in ${where}.`)
  return true
}

/**
 * Settle the scope a foundation registers under — the one in its name.
 *
 * ⭐ THE SCOPE IS PART OF THE NAME (2026-09-22): `name: '@acme/marketing'` in main.js.
 * A scoped name decides it, and a `--scope` naming another org is refused — which org
 * was meant is not ours to guess, and today's alternative was a split identity (the
 * foundation under one org, its data schemas under the other). A bare name has not
 * registered yet: it takes `--scope`, else one derived from your orgs, and the chosen
 * scope is WRITTEN INTO THE NAME, so it is chosen once and travels with the code.
 * ⛔ Until then it was written to `package.json::uniweb.scope`, which is refused now
 * (`readFoundationName`, naming the line to write).
 *
 * A preview (`--dry-run`, `-o`) writes nothing: a bare name previews under `--scope`,
 * or unscoped.
 *
 * @returns {Promise<{ scope: string|null, source: string|null } | null>}
 *   null when refused, the reason printed — no scope chosen included, since a name with
 *   no scope cannot register. ⛔ Until 2026-10-06 "no scope chosen" was `cancelled`, and
 *   register exited 0 having registered nothing.
 */
export async function settleFoundationScope(targetDir, { args, isPreview, flagScope, client }) {
  let read
  try {
    read = await readFoundationName(targetDir)
  } catch (err) {
    error(err.message)
    return null
  }
  const where = relative(process.cwd(), read.mainFile) || read.mainFile
  const { scope: nameScope, bare } = splitFoundationName(read.name)

  if (nameScope) {
    if (refusedReservedScope(nameScope, `${where} names this foundation ${read.name}, under`)) return null
    if (flagScope && flagScope !== nameScope) {
      error(
        `${where} names this foundation ${read.name}, so it registers under ${nameScope} — ` +
          `--scope ${flagScope} names another org.`
      )
      log(
        `  ${colors.dim}To register it under ${flagScope}, change its name in ${where}: ` +
          `name: '${flagScope}/${bare}'${colors.reset}`
      )
      return null
    }
    return { scope: nameScope, source: 'main.js' }
  }

  if (isPreview) return { scope: flagScope, source: flagScope ? '--scope' : null }

  let scope = flagScope
  let source = flagScope ? '--scope' : null
  if (refusedReservedScope(scope, '--scope names')) return null
  if (!scope) {
    scope = await deriveScopeFromLogin(client, args)
    if (!scope) return null
    source = 'login'
  }

  const scoped = `${scope}/${bare}`
  const written = writeFoundationName(read.mainFile, scoped, {
    replace: read.source === 'main.js' ? read.name : null
  })
  if (!written.ok) {
    error(`Could not write the scope into the foundation's name: ${written.reason}.`)
    log(`  Name it in the default export in ${colors.bright}${where}${colors.reset}:  name: '${scoped}',`)
    return null
  }
  // Read it back through the build's own rule — the text edit is only a means.
  const again = await readFoundationName(targetDir).catch(() => null)
  if (again?.name !== scoped) {
    error(`${where} now names the foundation '${scoped}', but it still reads as "${again?.name}".`)
    return null
  }
  success(`This foundation registers as ${colors.bright}${scoped}${colors.reset} — kept in ${where}.`)
  return { scope, source }
}

/**
 * Refuse a reserved scope wherever it came from, before anything is written or sent —
 * `@uniweb` names the framework's own packages and a system account on every Uniweb
 * backend [Diego, 2026-10-23] (`checkRegistrationScope`).
 *
 * @param {string|null} scope
 * @param {string} lead - where the scope came from, said before it: `--scope names`
 * @returns {boolean} true when refused — the reason printed
 */
function refusedReservedScope(scope, lead) {
  const problem = scope ? checkRegistrationScope(scope) : null
  if (!problem) return false
  error(`${lead} ${scope}. ${problem}.`)
  log(`  ${colors.dim}Register under your own scope or an organization's: --scope @org.${colors.reset}`)
  return true
}

/**
 * The scope a bare name registers under when `--scope` names none — as `@handle`, or null
 * when none was chosen.
 *
 * ⭐ THE WORKSPACE THIS COMMAND WORKS IN *[Diego, 2026-10-06]* — an organization's handle,
 * or your own for your personal workspace — said, not asked (`scopeOfWorkspace`). A team
 * working in `@acme` registers `@acme/…`, which any of its members can release.
 * ⛔ Until 2026-10-06 the default was your personal scope wherever you worked, so a team's
 * foundation registered as `@jane/…` — releasable by Jane alone, and fixed only by
 * renaming it into a new foundation.
 *
 * When the workspace names no scope — none is chosen, it is a unit without a handle, or a
 * unit below an organization you are not a member of — the scope is derived from your orgs
 * (`deriveScope`): your personal scope when you belong to none, else a pick at a terminal,
 * and refused without one.
 */
/**
 * The scope a bare name registers under: the workspace the command works in, else one asked for.
 * `quiet` says nothing of the choice, for a caller that only asks the catalog under it
 * (`foundation-bring-along.js`); the release that follows says it.
 */
export async function deriveScopeFromLogin(client, args, { quiet = false } = {}) {
  const token = await client.token()
  const ws = await resolveWorkspace({ client, args })
  const live = !ws.refused && ws.source !== 'offline'
  const personal = live && ws.workspace === null
  // A unit below an organization — a sub-org, a project — names no scope; its organization's is
  // the default for the organization's members (`scopeOfWorkspace`), read from the same answer.
  const child = live && typeof ws.workspace === 'string' && ws.workspace.includes(':')
  const envelope = personal || child ? await client.fetchOrgs() : null
  const fromWorkspace = scopeOfWorkspace(ws, envelope?.account_handle ?? null, envelope?.orgs)
  if (fromWorkspace) {
    if (refusedReservedScope(fromWorkspace, 'The workspace you work in is')) return null
    const named = `${colors.bright}${fromWorkspace}${colors.reset}`
    // An engine on this machine: the workspace is the engine's own, which `uniweb dev` named for this
    // process, so neither a variable the developer never set nor a flag it doesn't take is offered.
    if (!quiet) console.error(
      engineAtOrigin(client.origin)
        ? `Registering under ${named}, the organization this engine works in. For another, name it in main.js: name: '@org/…'.`
        : personal
          ? `Registering under your personal scope ${named} — you work in your personal workspace (${SOURCE_LABEL[ws.source]}). For an org: --scope @org.`
          : child
            ? `Registering under ${named} — the organization of ${ws.workspace}, the workspace you work in (${SOURCE_LABEL[ws.source]}). For another scope: --scope @org.`
            : `Registering under ${named} — the workspace you work in (${SOURCE_LABEL[ws.source]}). For another scope: --scope @org.`
    )
    return fromWorkspace
  }
  // Not a member of the unit's organization — a project's guest — so it gives no scope, and a bare
  // name is asked for one as when no workspace names any.
  if (child && !quiet) {
    console.error(
      `${colors.dim}${ws.workspace}, the workspace you work in, names no scope, and ${topOfChildHandle(ws.workspace)} is not among your organizations.${colors.reset}`
    )
  }
  const sess = await readRegistryAuth(client.origin)
  const derived = await deriveScope({
    apiBase: client.origin,
    token,
    accountHandle: sess?.handle || null,
    args
  })
  if (derived && refusedReservedScope(`@${derived}`, 'The scope chosen is')) return null
  return derived ? `@${derived}` : null
}

/**
 * Does the foundation's `dist/` need a (re)build before we can register it?
 *
 * Three staleness signals:
 *   - MISSING: no `dist/entry.js` (or the legacy `dist/foundation.js`), or no
 *     `dist/meta/schema.json` — nothing built yet.
 *   - STALE VERSION: the version baked into `dist/meta/schema.json::_self.version`
 *     differs from `package.json::version` — a version bump without a rebuild,
 *     so the artifact encodes the OLD version while the register intends the
 *     NEW one (we'd otherwise submit a schema whose version disagrees with the
 *     code we deliver).
 *   - STALE SOURCE: a file its build reads is newer than `dist/entry.js`: its own,
 *     or one of a library it bundles; or an install has changed the packages it is
 *     built with (`newerInput`, the rule `uniweb build` follows too).
 *
 * ⛔ **The source signal was missing until 2026-08-16, and its absence shipped the
 * PREVIOUS bundle silently.** Edit a component's rendered output, re-run
 * `register` with a `dist/` present, and the version signal says fresh (nothing
 * bumped), the artifact signal says fresh (files exist) — so the old bytes upload
 * and the content digest legitimately does not move. The developer's freshness
 * indicator reports "unchanged" and it is telling the truth about an input that
 * never changed. Found by end-to-end testing against a live backend, which is
 * the only place the two halves meet: a unit test on this predicate agrees with
 * it, and the digest agrees with the bytes.
 *
 * ⚠️ **This header used to claim it "mirrors `uniweb publish`'s build-if-stale".
 * It does not, and that sentence is why nobody looked.** `publish` does not do
 * build-if-stale at all — `backend/foundation-bring-along.js` builds
 * UNCONDITIONALLY before digesting, precisely so the digest reflects current
 * source. So publish was already correct and register was not, while a docblock
 * asserted they matched.
 *
 * ⛔ **And do NOT "fix" this by building unconditionally to match publish.**
 * `publish` builds and then shells out to THIS command
 * (`foundation-bring-along.js` → `execFileSync(cliBin, ['register', …])`), so an
 * unconditional build here makes every publish build twice. The mtime signal is
 * what keeps both paths right: publish's fresh `dist/` is newer than its source,
 * so this correctly skips.
 *
 * Returns `{ needs: false }` or `{ needs: true, reason }`.
 *
 * @param {string} targetDir  the foundation directory
 */
export function foundationNeedsBuild(targetDir) {
  const distDir = join(targetDir, 'dist')
  const schemaPath = join(distDir, 'meta', 'schema.json')
  // @uniweb/build emits dist/entry.js; older builds emitted dist/foundation.js.
  const hasArtifact =
    existsSync(join(distDir, 'entry.js')) ||
    existsSync(join(distDir, 'foundation.js'))
  if (!hasArtifact || !existsSync(schemaPath))
    return { needs: true, reason: 'no dist/ found' }
  // The SSR bundle is required by any host that server-renders, and a dist can
  // lack one for two reasons that both reach here looking complete: it was left
  // by a `uniweb dev` session (which skips that sub-build), or it was built by
  // a toolchain older than @uniweb/build@0.14.25, which did not emit it at all.
  // Shipping either produces a site that renders client-side at HTTP 200 with
  // nothing reporting why, so treat it as stale and rebuild.
  if (!existsSync(join(distDir, 'entry-ssr.js')))
    return { needs: true, reason: 'dist/ has no entry-ssr.js (SSR bundle)' }
  let pkgVersion = null
  try {
    pkgVersion =
      JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8'))
        ?.version || null
  } catch {
    // No readable package.json version — fall through; a present schema with no
    // version to compare is treated as fresh (the submit path validates names).
  }
  try {
    const peek = JSON.parse(readFileSync(schemaPath, 'utf8'))
    if (
      peek?._self?.version &&
      pkgVersion &&
      peek._self.version !== pkgVersion
    ) {
      return {
        needs: true,
        reason: `package.json version (${pkgVersion}) differs from built schema (${peek._self.version})`
      }
    }
  } catch {
    return { needs: true, reason: 'dist/meta/schema.json could not be parsed' }
  }
  // STALE SOURCE — the signal whose absence shipped the previous bundle. Compared
  // against the built entry rather than the schema: the schema is emitted by a
  // later plugin hook, so it is always the newer of the two and using it would
  // widen the window in which an edit reads as already-built.
  //
  // Ties count as fresh (`>`, not `>=`). A build writes its output after reading
  // its input, so equal mtimes mean a same-millisecond build, not a missed edit —
  // and on a fresh clone, where whole trees share a timestamp, `>=` would rebuild
  // every foundation once for nothing.
  try {
    const entryPath = existsSync(join(distDir, 'entry.js'))
      ? join(distDir, 'entry.js')
      : join(distDir, 'foundation.js')
    const newer = newerInput(targetDir, statSync(entryPath).mtimeMs)
    if (newer)
      return {
        needs: true,
        reason: newer.installed
          ? 'the installed packages changed since dist/entry.js was built'
          : newer.library
            ? `${newer.library}, a library it bundles, changed since dist/entry.js was built`
            : 'a source changed since dist/entry.js was built'
      }
  } catch {
    // Can't compare — leave the other signals to decide rather than forcing a
    // build on an fs error.
  }
  return { needs: false }
}

/**
 * Why a foundation's `package.json` version can't be registered, or null when it can: a
 * foundation's version is three numbers, `major.minor.patch`, with no label and no build
 * metadata [Diego, 2026-12-06: "The concept doesn't have a
 * meaning for us. We are not bound by semver or what happens with libraries or npm. We are NOT
 * that."]. A package.json with no version is left to the build and the registry, as before.
 *
 * @param {string} dir - the foundation's directory
 * @returns {{ head: string, fix: string }|null}
 */
export function foundationVersionProblem(dir) {
  let version
  try {
    version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))?.version
  } catch {
    return null
  }
  if (typeof version !== 'string' || !version || isFoundationVersion(version)) return null
  const v = parseSemver(version)
  const example = v ? `${v.major}.${v.minor}.${v.patch}` : '1.0.0'
  return {
    head: `The foundation's version, ${version}, is not three numbers: a foundation's version is major.minor.patch, with no label.`,
    fix: `Set "version" in the foundation's package.json to one, such as ${example}, then run the command again.`
  }
}

export async function register(args = []) {
  // See utils/flag-guard.js — an unrecognized flag is invisible to a
  // literal scan, so it silently keeps the default (production, for --backend).
  const badFlag = checkFlags('register', args)
  if (badFlag) {
    error(badFlag.message)
    return { exitCode: 2 }
  }
  jsonMode = args.includes('--json')
  jsonEmitted = false
  lastError = null
  const result = await runRegister(args)
  // Guarantee a porcelain line on stdout for every --json exit: the success path
  // emits its own; here we cover the error / early-return paths so a scripted
  // caller can always JSON.parse(stdout).
  if (jsonMode && !jsonEmitted) {
    emitJson(
      result?.exitCode === 0
        ? { ok: true, entities: [] }
        : {
            ok: false,
            error:
              lastError || `register failed (exit ${result?.exitCode ?? 1})`
          }
    )
  }
  return result
}

async function runRegister(args = []) {
  const dryRun = args.includes('--dry-run')
  const output = flagValue(args, '-o') || flagValue(args, '--output')
  const scopeFlag = flagValue(args, '--scope')
  // The backend you are logged in to (UNIWEB_SERVER overrides it for a script) —
  // resolveBackendOrigin, like every backend command.
  const client = new BackendClient({
    args,
    command: 'Registering'
  })

  // Target: a schemas-only package (standalone data-schema register) or a
  // foundation (foundation + the schemas it renders). A schemas package is only
  // detected when the cwd isn't a foundation, so the foundation path — including
  // its workspace-scan + prompt (resolveFoundationDir) — is unchanged.
  const standalone = isSchemasPackage(process.cwd())
  const targetDir = standalone
    ? process.cwd()
    : await resolveFoundationDir(args)

  // Scope. ⭐ A FOUNDATION's is the one in its name (`name: '@acme/marketing'` in
  // main.js), settled below before the build; a bare name takes --scope, else the
  // workspace the command works in (`deriveScopeFromLogin`), and register writes it
  // into the name (2026-09-22). A SCHEMAS-ONLY package has no name to carry one:
  // --scope, else package.json `uniweb.scope`, else (real submit only) the workspace
  // the command works in. Either spelling, `@acme` or `acme`, and from here on the one
  // form: `@acme` (publishScope). ⛔ This said "derived from your orgs" / "from login
  // membership" until 2026-10-06, read as the personal-scope default that was replaced.
  const pkgScope = standalone ? readPkgScope(targetDir) : null
  const givenScope = scopeFlag || pkgScope
  let scope = publishScope(givenScope)
  let scopeSource = scopeFlag
    ? '--scope'
    : pkgScope
      ? 'package.json uniweb.scope'
      : null
  // A scope that was GIVEN but names no org (`--scope @`) is refused, never read as
  // absent: absent derives one from the login, which would register under an org the
  // caller did not name.
  if (givenScope && !scope) {
    error(`Not an org scope: ${givenScope} (from ${scopeSource})`)
    log(`  ${colors.dim}Pass --scope @org.${colors.reset}`)
    return { exitCode: 2 }
  }
  if (refusedReservedScope(scope, `${scopeSource} names`)) return { exitCode: 2 }
  const isPreview = !!output || dryRun

  // Each path supplies a different schema source: the standalone path discovers
  // the package's own schemas; the foundation path reads its built schema.json.
  let schema = null
  let schemas = null
  let mappings = null
  // `@/<name>` → { exports, sha256, size, file }: the compute files this package defines, read from
  // disk here, registered in its call and uploaded after it.
  let vendorFiles = {}
  if (standalone) {
    try {
      schemas = await collectStandaloneSchemas(targetDir, { scope: scope ? scope.slice(1) : null })
      // A library's mappings, beside its types (`mappings/`): registered with them, after them.
      mappings = await buildMappingMap(targetDir, { ownTypes: Object.keys(schemas || {}), shownIn: 'mappings' })
      // And its compute files (`compute/`), after those.
      vendorFiles = await vendorFilesIn(targetDir)
    } catch (err) {
      error(`Could not read the schemas package: ${err.message}`)
      return { exitCode: 2 }
    }
    if ((!schemas || Object.keys(schemas).length === 0) && Object.keys(mappings || {}).length === 0 && Object.keys(vendorFiles).length === 0) {
      error('No data schemas, mappings or compute files found in this package.')
      log(
        `  ${colors.dim}Expected a package that exports schemas (getSchema / schemas), or a schemas/ or mappings/ directory of *.yml files, or a compute/ directory of *.js files.${colors.reset}`
      )
      return { exitCode: 2 }
    }
  } else {
    if (!(await settleFoundationName(targetDir, { args, isPreview }))) {
      return { exitCode: 2 }
    }
    // ⭐ A foundation's version is three numbers, `major.minor.patch`: a label such as
    // `1.0.0-beta.1` means nothing for a foundation [Diego, 2026-12-06], and the registry
    // refuses one. Said before anything is built.
    const versionProblem = foundationVersionProblem(targetDir)
    if (versionProblem) {
      error(versionProblem.head)
      log(`  ${versionProblem.fix}`)
      return { exitCode: 2 }
    }
    // ⭐ BEFORE THE BUILD, so the build embeds the name the foundation registers as.
    // Settled after it, a scope written into main.js would leave dist/ describing the
    // bare name — stale the moment it was built.
    const settled = await settleFoundationScope(targetDir, {
      args,
      isPreview,
      flagScope: scope,
      client
    })
    if (!settled) return { exitCode: 2 }
    scope = settled.scope
    scopeSource = settled.source
    // Build-if-stale (`foundationNeedsBuild`): a missing or stale dist/ gets
    // (re)built before we read its schema. Preview paths
    // (--dry-run / -o) must not write to dist/, so they require a pre-built
    // foundation and say so instead of building.
    const { needs, reason } = foundationNeedsBuild(targetDir)
    if (needs) {
      if (isPreview) {
        error(`No usable build (${reason}).`)
        log(
          `  Build the foundation first: ${colors.bright}uniweb build${colors.reset}`
        )
        return { exitCode: 2 }
      }
      info(`${reason} — building the foundation first …`)
      try {
        execSync('npx uniweb build --target foundation', {
          cwd: targetDir,
          // ⛔ `inherit` wires the DELEGATE's stdout to ours, so under --json the
          // builder's progress lands on stdout ahead of the JSON line and
          // `JSON.parse(stdout)` throws — on exactly the cold path a fresh
          // checkout always takes. register's own output is already redirected to
          // stderr (see `log` above); this child is the one stream it did not own,
          // so --json was porcelain only when a build was NOT needed.
          //
          // fd 2 is our stderr: progress stays visible, stdout stays parseable.
          // Found by a harness that had to work around it by taking the last
          // JSON line off stdout.
          stdio: jsonMode ? ['inherit', 2, 'inherit'] : 'inherit',
          // A step of register: the build's "Share with clients: uniweb register" hint
          // would tell someone running register to run register.
          env: { ...process.env, UNIWEB_BUILD_STEP: '1' }
        })
      } catch (err) {
        error(`Build failed: ${err.message}`)
        return { exitCode: 2 }
      }
    }
    const schemaPath = join(targetDir, 'dist', 'meta', 'schema.json')
    if (!existsSync(schemaPath)) {
      error('No built schema found (dist/meta/schema.json) after build.')
      log(`  Build the foundation: ${colors.bright}uniweb build${colors.reset}`)
      return { exitCode: 2 }
    }
    try {
      schema = JSON.parse(readFileSync(schemaPath, 'utf8'))
    } catch (err) {
      error(`Could not read ${schemaPath}: ${err.message}`)
      return { exitCode: 2 }
    }
    // Its own compute files (`src/compute/`), read from disk as they will go up: the build listed
    // them in `_compute`, and the bytes' sha256 and size are taken now.
    const own = Object.keys(schema._compute || {}).filter((ref) => ref.startsWith('@/'))
    if (own.length) {
      try {
        vendorFiles = await vendorFilesIn(resolveFoundationSrcPath(targetDir), { only: new Set(own), shownIn: 'src/compute' })
      } catch (err) {
        error(`Could not read the foundation's compute files: ${err.message}`)
        return { exitCode: 2 }
      }
    }
  }

  // ⭐ The types it names that a library defines: registered from the library before the
  // foundation, which the registry refuses while a type it names is missing (`library-types.js`).
  let fromLibraries = []
  if (!standalone) {
    try {
      fromLibraries = await typesFromLibraries({
        schemas: schema?.dataSchemas || {},
        mappings: schema?._mappings || {},
        vendors: schema?._compute || {},
        foundationDir: targetDir
      })
    } catch (err) {
      // ⛔ Said, never silent: a build too old to tell which library defines a type registers none,
      // and the registry then refuses the foundation for it.
      if (err?.code === 'BUILD_TOO_OLD') {
        log(
          `  ${colors.yellow}⚠${colors.reset} This uniweb registers the types a library defines before the foundation, and the installed @uniweb/build is too old to tell which: ${colors.blue}npx uniweb@latest update --yes${colors.reset}`
        )
      }
    }
  }
  // Where each is, said from the workspace root, which is where its person is.
  const workspaceRoot = standalone ? null : findWorkspaceRoot(targetDir) || targetDir
  const shownAt = (dir) => `${relative(workspaceRoot, dir) || '.'}/`

  // A schemas-only package with no scope, on a real submit → the workspace you work in,
  // else derived from your orgs (`deriveScopeFromLogin`), and persisted to package.json.
  // (A foundation's was settled before its build — `settleFoundationScope`.)
  if (standalone && !scope && !isPreview) {
    const derived = await deriveScopeFromLogin(client, args)
    if (!derived) return { exitCode: 2 }
    scope = derived
    scopeSource = 'login'
    try {
      await writePkgScope(targetDir, scope)
      info(
        `Saved ${colors.bright}${scope}${colors.reset} as this package's publish scope (package.json).`
      )
    } catch {
      log(
        `  ${colors.dim}(Could not save the scope to package.json — pass --scope ${scope} next time.)${colors.reset}`
      )
    }
  }

  // Content digest (foundation path only) — the freshness fingerprint over what
  // register ships (shipping-model.md §4.1). Rides in the foundation-schema
  // entity's info.digest; the backend stores it opaque and returns it so
  // publish/status can detect "code changed since release" with no local state.
  const digest = standalone
    ? null
    : computeFoundationDigest(join(targetDir, 'dist'))

  // Compatibility floor (foundation path only) — the @uniweb/runtime version
  // this build linked against. Rides in info.runtime beside info.digest.
  //
  // Until this shipped, `dist/runtime-pin.json` was written by the build and
  // read by NOTHING, so a floor a foundation stated could never reach anyone
  // able to act on it. It cannot be acted on here either: a site's floor is
  // max() over its primary foundation AND its extensions, and this command
  // publishes one foundation without sight of the others. So the producer
  // states its own floor and whoever resolves a whole site does the arithmetic.
  const runtime = standalone ? null : readRuntimePin(join(targetDir, 'dist'))

  const exporter = { tool: 'uniweb', version: cliVersion(), instance: 'build' }
  let doc
  try {
    doc = standalone
      ? buildSchemaOnlyPackage({ schemas, mappings, vendors: vendorFiles, scope, exporter })
      : buildRegistryPackage({
          schema,
          foundationDir: targetDir,
          scope,
          exporter,
          digest,
          runtime,
          vendors: vendorFiles
        })
  } catch (err) {
    error(`Could not assemble the .uwx: ${err.message}`)
    return { exitCode: 2 }
  }
  const json = JSON.stringify(doc, null, 2)

  const defined = doc.entities
    .filter((e) => e.model === '@uniweb/data-schema')
    .map((e) => e.name)
  log('')
  if (standalone) {
    info(
      `${colors.bright}${readPkgName(targetDir) || 'schemas'}${colors.reset} ${colors.dim}(schemas-only — no foundation)${colors.reset}`
    )
  } else {
    info(
      `${colors.bright}${schema._self.name}@${schema._self.version}${colors.reset}`
    )
  }
  log(
    `  ${colors.dim}data schemas ${standalone ? 'registered' : 'defined'}: ${defined.length ? defined.join(', ') : '(none)'}${colors.reset}`
  )
  const definedMappings = doc.entities.filter((e) => e.model === '@uniweb/mapping-schema').map((e) => e.name)
  if (definedMappings.length) {
    log(`  ${colors.dim}mappings ${standalone ? 'registered' : 'defined'}: ${definedMappings.join(', ')}${colors.reset}`)
  }
  const definedVendors = doc.entities.filter((e) => e.model === '@uniweb/vendor-schema').map((e) => e.name)
  if (definedVendors.length) {
    log(`  ${colors.dim}compute files ${standalone ? 'registered' : 'defined'}: ${definedVendors.join(', ')}${colors.reset}`)
  }
  for (const lib of fromLibraries) {
    const taken = [
      lib.refs.length && `data schemas ${lib.refs.join(', ')}`,
      (lib.mappings || []).length && `mappings ${lib.mappings.join(', ')}`,
      (lib.vendors || []).length && `compute files ${lib.vendors.join(', ')}`
    ].filter(Boolean).join('; ')
    log(
      `  ${colors.dim}from ${shownAt(lib.dir)}: ${taken} — ${isPreview ? 'would be registered' : 'registered'} from there first${colors.reset}`
    )
  }
  if (scope)
    log(`  ${colors.dim}scope: ${scope} (${scopeSource})${colors.reset}`)
  if (digest) log(`  ${colors.dim}digest: ${digest}${colors.reset}`)
  if (runtime) log(`  ${colors.dim}runtime floor: ${runtime}${colors.reset}`)

  // Preview paths — no submit, no auth needed.
  if (output) {
    writeFileSync(resolve(output), json)
    success(`Wrote ${output} (${doc.entities.length} entities) — not submitted`)
    return { exitCode: 0 }
  }
  if (dryRun) {
    log('')
    log(json)
    log('')
    info(`Dry run — would submit to ${client.origin}`)
    if (definedVendors.length && !args.includes('--schema-only')) {
      log('')
      info(`Would then deliver ${definedVendors.length} compute file(s), as written:`)
      for (const e of doc.entities.filter((x) => x.model === '@uniweb/vendor-schema')) {
        log(`  ${colors.dim}${e.name}  ${e.size} bytes  sha256 ${e.sha256}${colors.reset}`)
      }
    }
    if (!standalone && !args.includes('--schema-only')) {
      const distFiles = collectDistFiles(join(targetDir, 'dist'))
      log('')
      info(
        `Would then deliver ${distFiles.length} code file(s) (meta/ excluded):`
      )
      for (const f of distFiles) {
        log(
          `  ${colors.dim}${f.path}  ${f.size} bytes  ${f.content_type}${colors.reset}`
        )
      }
    }
    return { exitCode: 0 }
  }

  // Submit requires a concrete scope — the registry rejects @/… fail-closed.
  if (!scope) {
    error(
      standalone
        ? 'No publish scope — set "uniweb.scope" in package.json, or pass --scope @org.'
        : "No publish scope — name the foundation '@org/<name>' in main.js, or pass --scope @org."
    )
    log(
      `  ${colors.dim}Without a scope, names stay @/… and the registry rejects them.${colors.reset}`
    )
    return { exitCode: 2 }
  }
  // The libraries' types first: the registry checks a foundation's types when it takes it.
  const fromLibrariesSent = []
  for (const lib of fromLibraries) {
    const sent = await registerLibraryTypes(lib, { client, exporter, at: shownAt(lib.dir), upload: !args.includes('--schema-only') })
    if (!sent) {
      await sayWhatToRegisterFirst({ schema, defined, targetDir, client })
      return { exitCode: 1 }
    }
    fromLibrariesSent.push(sent)
  }

  // Submit — the client carries the bearer (UNIWEB_TOKEN › stored
  // session › login), resolved lazily on this first authed call.
  info(`Submitting to ${colors.dim}${client.origin}${colors.reset} …`)
  let res
  try {
    res = await client.register(json)
  } catch (err) {
    error(`Could not reach the registry at ${client.origin}: ${err.message}`)
    log(
      `  ${colors.dim}Is that the backend you meant? Switch with: uniweb login --server <url>${colors.reset}`
    )
    return { exitCode: 2 }
  }
  // Read the response body once: the --json success path needs it for the minted
  // entity ids; the error path shows it.
  const rawBody = await res.text().catch(() => '')
  let parsedBody = null
  try {
    parsedBody = rawBody ? JSON.parse(rawBody) : null
  } catch {
    parsedBody = null
  }
  let alreadyRegistered = false
  if (!res.ok) {
    // Resume path: a registered version is immutable, so re-running after a
    // partial code delivery hits the duplicate rejection here — a STRUCTURED
    // 409 (problem+json, title "Conflict", naming the `version` it refused) — and
    // proceeds to phase 2 (the code-uploads plan authorizes against the REGISTERED
    // version; files it already stores come back `present` and are skipped).
    //
    // ⛔ ONE STATUS, MORE THAN ONE MEANING. A 409 that names no version is another
    // refusal — a data schema changed where the backend holds records of it
    // (`reason: "destructive_republish"`) — and until 2026-09-26 it was read as a
    // resume too: "already registered — resuming code delivery", then a 404 for a
    // version that was never registered, and the refusal's own sentence never shown.
    // ⛔ So is a 409 whose `name` is a type this package declares: that type's version was
    // taken, and this foundation's was never registered. Until 2026-12-29 it was read as a
    // resume too. Two people who registered one type at the same moment met it, on a backend
    // from before it made them take turns. The names are compared without their scope, which the
    // answer leaves out for an org's: `{ unit_id, name: "member", version: "2" }`.
    // A body with no shape to read resumes, as it always did.
    const aboutAType = !!parsedBody?.name && doc.entities.some((e) => e.name && bareName(e.name) === bareName(parsedBody.name))
    const isDuplicate =
      !standalone &&
      res.status === 409 &&
      !aboutAType &&
      (!parsedBody || typeof parsedBody !== 'object' || parsedBody.version !== undefined)
    if (isDuplicate) {
      alreadyRegistered = true
      info(
        `${colors.dim}Schema for this version is already registered — resuming code delivery.${colors.reset}`
      )
    } else if (!standalone && (parsedBody?.reason ?? parsedBody?.code) === 'version_breaks_major') {
      // ⭐ What it would take from the sites on its major, said in the framework's words, with the
      // major to register it under instead (`utils/major-refusal.js`).
      const name = doc.entities.find((e) => e.model === '@uniweb/foundation-schema')?.info?.name || parsedBody.name
      const newest = (await client.readFoundationLatest(name).catch(() => null))?.latest_version ?? null
      const said = breaksMajorLines({
        name,
        version: parsedBody.version || schema._self.version,
        comparedWith: parsedBody.compared_with ?? null,
        removals: parsedBody.removals,
        newest
      })
      error(said.head)
      for (const item of said.items) log(`    • ${item}`)
      if (said.why) log(`  ${said.why}`)
      log(`  ${said.ways}`)
      log(`  ${colors.dim}(version_breaks_major)${colors.reset}`)
      return { exitCode: 1 }
    } else {
      const member = await memberOfScope(res, scope, client)
      sayRefused({
        res,
        parsedBody,
        rawBody,
        scope,
        member,
        what: standalone
          ? `data schemas under ${scope}`
          : doc.entities.find((e) => e.model === '@uniweb/foundation-schema')?.info?.name || `a foundation under ${scope}`
      })
      // ⭐ A type it names that another foundation here defines, and the registry doesn't hold:
      // that foundation registers it first (`unregistered-types.js`). A library's were sent above.
      if (!standalone && member !== false) await sayWhatToRegisterFirst({ schema, defined, targetDir, client })
      return { exitCode: 1 }
    }
  }
  // The foundation's name as the registry holds it (`@org/name`) — read from the
  // document just submitted, never composed again. See phase 2.
  const registeredName = standalone
    ? null
    : doc.entities.find((e) => e.model === '@uniweb/foundation-schema')?.info
        ?.name
  if (!alreadyRegistered) {
    success(
      standalone
        ? `Registered ${[defined.length && `${defined.length} data schema(s)`, definedMappings.length && `${definedMappings.length} mapping(s)`, definedVendors.length && `${definedVendors.length} compute file(s)`].filter(Boolean).join(' and ')}${scope ? ` under ${scope}` : ''}`
        : `Registered ${registeredName}@${schema._self.version}${defined.length ? ` + ${defined.length} data schema(s)` : ''}`
    )
  }

  // ⭐ The compute files this call registered: their bytes go up now, addressed by sha256, so a
  // re-run after the foundation's 409 (no versions in it) still delivers them. --schema-only
  // skips them as it skips the code.
  if (!args.includes('--schema-only')) {
    if (!(await uploadVendorFiles(doc.entities, vendorFiles, { client }))) return { exitCode: 1 }
  }

  // Phase 2 — deliver the foundation's code (plan → PUT-per-file, entry
  // last; contract: foundation-code-upload.md). Schemas-
  // only packages have no dist; --schema-only skips deliberately.
  if (!standalone && !args.includes('--schema-only')) {
    const distDir = join(targetDir, 'dist')
    // ⭐ The plan authorizes against the REGISTERED (name, version), so the name here
    // is the one phase 1 registered — the `.uwx`'s own `info.name`, where a scoped
    // package name passes through and a bare one gets the scope. ⛔ Not composed a
    // second time: this line composed it from the raw scope until 2026-09-21, so
    // `--scope std` registered `@std/src` and then asked to deliver `std/src`, which
    // the registry refuses. One name, read from the one place it was decided.
    const name = registeredName
    const version = schema._self.version
    info(
      `Delivering code for ${colors.bright}${name}@${version}${colors.reset} …`
    )
    try {
      const result = await client.uploadFoundationCode({
        name,
        version,
        distDir,
        onProgress: (m) => log(`  ${colors.dim}${m}${colors.reset}`)
      })
      if (result.failed.length) {
        error(`${result.failed.length} file(s) failed to upload:`)
        for (const f of result.failed) {
          log(
            `  ${colors.red}${f.path}${colors.reset} ${colors.dim}HTTP ${f.status} ${f.detail}${colors.reset}`
          )
        }
        if (result.heldBack?.length) {
          log(
            `  ${colors.dim}${result.heldBack.join(', ')} not sent: the entry goes up only once every other file is stored, so the version never loads with one missing.${colors.reset}`
          )
        }
        log(
          `  ${colors.dim}Re-run \`uniweb register\` to resume — files already stored are skipped.${colors.reset}`
        )
        return { exitCode: 1 }
      }
      // "4 files" on a first upload; "1 uploaded, 3 already stored" on a resume.
      const delivered = result.stored?.length
        ? `${result.uploaded.length} uploaded, ${result.stored.length} already stored`
        : `${result.uploaded.length} files`
      if (result.verified === true) {
        // serveBase is guaranteed here — it is what gated the check.
        success(
          `Code delivered (${delivered}) — entry verified live at ${colors.dim}${result.serveBase}${colors.reset}`
        )
      } else if (result.verified === false) {
        error(
          'Code uploaded but the entry verification fetch did not match — investigate before using this version.'
        )
        return { exitCode: 1 }
      } else {
        success(`Code delivered (${delivered}, ${result.mode} mode)`)
        // Say WHY nothing was checked, rather than skipping in silence. The CLI
        // never reconstructs a serve URL (see utils/code-upload.js), so a plan
        // without `serve_base` means the location is not ours to know — name it
        // as a backend gap so it surfaces there instead of looking like a pass.
        if (!result.serveBase) {
          log(
            `  ${colors.dim}Not verified: the backend reported no serve location for this version.${colors.reset}`
          )
        }
      }
    } catch (err) {
      // ⚖️ A 4xx is the registry REFUSING the plan — e.g. a stored file
      // declared at a different size (`version_content_changed`). Running the
      // same command again gets the same answer, so do not suggest it: print
      // the refusal's own sentence, which says what does help.
      if (err.status >= 400 && err.status < 500 && err.detail) {
        error(`Code delivery refused: HTTP ${err.status}`)
        log(`  ${err.detail}`)
        if (err.code) log(`  ${colors.dim}(${err.code})${colors.reset}`)
        return { exitCode: 1 }
      }
      error(`Code delivery failed: ${err.message}`)
      log(
        `  ${colors.dim}The schema registration above succeeded; re-run \`uniweb register\` to deliver the code.${colors.reset}`
      )
      return { exitCode: 1 }
    }
  }
  // Registering ≠ delivering the file. A registered schema is a content type
  // authors use in the app; a FOUNDATION build still resolves '@scope/name' from
  // disk (a package or a routed folder). This is the moment that belief forms —
  // you just registered it — so correct it here, not in a doc nobody's reading.
  if (!jsonMode && defined.length > 0 && scope) {
    log('')
    info(
      'Registered schemas are content types authors can use in the Uniweb app.'
    )
    if (standalone && readPkgName(targetDir) === '@uniweb/schemas') {
      // The standard sets ship with the framework, so there is nothing to deliver.
      log(`  ${colors.dim}A foundation that binds ${scope}/<name> reads the framework's own copy of it.${colors.reset}`)
    } else {
      log(
        `  ${colors.dim}Delivery is separate: a foundation that binds ${scope}/<name> resolves it from${colors.reset}`
      )
      log(
        `  ${colors.dim}disk — a package of its workspace or a library it bundles that defines it, an${colors.reset}`
      )
      log(
        `  ${colors.dim}${scope}/schemas package, or a folder routed in schemas.config.js.${colors.reset}`
      )
    }
  }

  if (jsonMode) {
    // Join my authoritative submitted names with the backend's minted ids. Each
    // response entry is `{ registered: { name, version, payload_model_uuid, … },
    // unchanged }` (symmetric on the new-version + unchanged branches); a flat
    // shape is tolerated as a fallback. Names from doc.entities are the spine, so
    // the porcelain always reports WHICH names landed even if a field is absent.
    const minted = {}
    // A compute file's id is its `artifact_uuid`; a type's and the foundation's, `payload_model_uuid`.
    const addMint = (e, idKey = 'payload_model_uuid') => {
      if (!e || typeof e !== 'object') return
      const reg = e.registered ?? e
      if (reg.name)
        minted[reg.name] = {
          uuid: reg[idKey] ?? null,
          version: reg.version ?? null,
          unchanged: e.unchanged === true
        }
    }
    if (parsedBody && typeof parsedBody === 'object') {
      if (Array.isArray(parsedBody.data_schemas))
        parsedBody.data_schemas.forEach((e) => addMint(e))
      if (Array.isArray(parsedBody.vendors)) parsedBody.vendors.forEach((e) => addMint(e, 'artifact_uuid'))
      if (parsedBody.foundation_schema) addMint(parsedBody.foundation_schema)
    }
    for (const sent of fromLibrariesSent) {
      if (Array.isArray(sent.body?.data_schemas)) sent.body.data_schemas.forEach((e) => addMint(e))
      if (Array.isArray(sent.body?.vendors)) sent.body.vendors.forEach((e) => addMint(e, 'artifact_uuid'))
    }
    const names = [
      // A library's types, registered first (and none for one registered by its own scope's members).
      ...fromLibrariesSent.flatMap((sent) => sent.names),
      ...doc.entities
        .filter((e) => e.model === '@uniweb/data-schema' || e.model === '@uniweb/vendor-schema')
        .map((e) => e.name),
      // The foundation-schema entity carries its `@scope/name` under `info`, not a
      // top-level `name` (that's the foundation-schema shape).
      ...doc.entities
        .filter((e) => e.model === '@uniweb/foundation-schema')
        .map((e) => e.info?.name ?? e.name)
    ].filter(Boolean)
    const entities = names.map((name) => ({
      name,
      ...(minted[name] || { uuid: null, version: null, unchanged: false })
    }))
    emitJson({
      ok: true,
      scope: scope || null,
      origin: client.origin,
      digest: digest || null,
      entities
    })
  }
  return { exitCode: 0 }
}

/**
 * `push` brings the foundation along and sends the RESOLVABLE ref.
 *
 * [Diego, 2026-08-19] — *"A published site can only reference a registered
 * foundation. If a foundation is not registered, and the referenced version of it
 * is not registered, the publish can't proceed. In fact, not even a push can
 * because we can't preview the site in the frontend in that case."*
 *
 * ⭐ The reason this belongs on PUSH and not only on publish: push is the
 * collaboration verb — a teammate opens the site in the visual app straight after
 * — and the app can only render against foundation code the backend can serve. The
 * backend lane measured their half: resolving a local alias like `src` returns a
 * benign empty result, so the editor gets no component definitions and renders
 * nothing, silently (reported by the backend lane, 2026-08-19).
 *
 * ⇒ Two acts, and closing only the first leaves the site unpreviewable:
 *   1. REGISTER the local foundation (bring-along releases it)
 *   2. SEND the pinned `@scope/name@version` — not the local alias
 *
 * These pin (2) and the offline-preview fidelity that (2) depends on. The release
 * logic itself is `bringLocalCodeAlong`, already covered by the publish path.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bringFoundationAlong } from '../src/backend/foundation-bring-along.js'

const quietSay = { ok() {}, info() {}, warn() {}, err() {}, dim() {} }
const noConfirm = async () => {
  throw new Error('must not prompt')
}

/** A workspace: site/ beside a sibling foundation package. */
function workspace({ name = '@acme/base', version = '1.4.2' } = {}) {
  const ws = mkdtempSync(join(tmpdir(), 'push-fnd-'))
  const site = join(ws, 'site')
  const fnd = join(ws, 'src')
  mkdirSync(site, { recursive: true })
  mkdirSync(fnd, { recursive: true })
  writeFileSync(join(site, 'site.yml'), 'name: Acme\nfoundation: src\n')
  // `main` names the generated entry, as on every scaffolded foundation — what makes
  // `src/` a foundation to the resolver that finds it by name.
  writeFileSync(join(fnd, 'package.json'), JSON.stringify({ name, version, main: './_entry.generated.js' }))
  return { ws, site }
}

test('an offline preview still yields the PINNED ref, so it matches what a real push sends', async () => {
  // `-o` / `--dry-run` exists to be faithful. Returning no ref here would emit a
  // document naming `src` while the real push names `@acme/base@1.4.2` — the one
  // thing an offline preview must not do. It costs no network: the ref is read
  // from the foundation's own package.json.
  const { ws, site } = workspace()
  try {
    const res = await bringFoundationAlong({
      client: {
        readFoundationLatest: async () => {
          throw new Error('dry run must not touch the network')
        }
      },
      siteDir: site,
      siteYml: { foundation: 'src' },
      args: ['--non-interactive'],
      say: quietSay,
      confirm: noConfirm,
      cliBin: 'uniweb',
      dryRun: true,
      verb: 'push'
    })
    assert.equal(res.ref, '@acme/base@1.4.2')
    assert.equal(res.proceed, true)
    assert.equal(res.released, false)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('a site already naming a registry ref needs no override — site.yml rides verbatim', async () => {
  // CONTROL for the test above: `ref: null` must still be reachable, or "we got a
  // ref" would prove nothing about the local-foundation branch.
  const ws = mkdtempSync(join(tmpdir(), 'push-fnd-'))
  try {
    mkdirSync(join(ws, 'site'), { recursive: true })
    const res = await bringFoundationAlong({
      client: {},
      siteDir: join(ws, 'site'),
      siteYml: { foundation: '@acme/base@9.9.9' },
      args: [],
      say: quietSay,
      confirm: noConfirm,
      cliBin: 'uniweb',
      dryRun: true,
      verb: 'push'
    })
    assert.equal(res.ref, null)
    assert.equal(res.proceed, true)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('the message names the verb the user actually ran', async () => {
  // The strings used to say "re-run `uniweb publish`" unconditionally. Told to a
  // user who ran `push`, that is a wrong instruction, not a cosmetic slip.
  const { ws, site } = workspace()
  const lines = []
  try {
    await bringFoundationAlong({
      client: {
        // Registered, same version, digest we cannot match → the immutable-version
        // branch, which is the one that tells the user what to re-run.
        readFoundationLatest: async () => ({
          latest_version: '1.4.2',
          digest: 'sha256:something-else'
        }),
        readFoundationMajor: majorReads({ '1.4.2': 'sha256:something-else' })
      },
      siteDir: site,
      siteYml: { foundation: 'src' },
      args: ['--yes'], // skip prompts; we are asserting on the text, not the flow
      say: { ...quietSay, warn: (m) => lines.push(m), dim: (m) => lines.push(m) },
      confirm: noConfirm,
      cliBin: process.execPath,
      verb: 'push'
    })
  } catch {
    // The digest compare shells out to a foundation build, which this fixture
    // cannot run. Whatever was said before that point is what we are asserting on.
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
  const publishMentions = lines.filter((l) => l.includes('uniweb publish'))
  assert.deepEqual(publishMentions, [], 'told a `push` user to re-run `publish`')
})

// ─── code changed, version not bumped: released, for everyone ────────────────
// From 2026-08-19 to 2026-09-24 this had three outcomes — `--yes` shipped the
// REGISTERED code, no TTY refused, a terminal was asked — because shipping a site
// bound to code that was not the working tree's is a silent wrong success for an
// agent. Releasing the change removes that outcome instead of guarding it: the site
// is bound to the code just released [Diego, 2026-09-24]. The full matrix is in
// foundation-bump.test.js; these pin that the three callers now agree.

import { chmodSync } from 'node:fs'

/** A registered foundation whose local code differs from what the catalog holds. */
function divergedWorkspace() {
  const ws = mkdtempSync(join(tmpdir(), 'push-diverged-'))
  const site = join(ws, 'site')
  const fnd = join(ws, 'src')
  mkdirSync(site, { recursive: true })
  mkdirSync(join(fnd, 'dist'), { recursive: true })
  writeFileSync(join(site, 'site.yml'), 'name: Acme\nfoundation: src\n')
  writeFileSync(
    join(fnd, 'package.json'),
    JSON.stringify({ name: '@acme/base', version: '1.4.2', main: './_entry.generated.js' })
  )
  // Something for the digest to hash — it will not match the registered one.
  writeFileSync(join(fnd, 'dist', 'entry.js'), 'export default {}\n')
  // `buildFoundation` re-spawns the CLI; a no-op stands in so the test stays offline.
  const cliBin = join(ws, 'fake-cli.js')
  writeFileSync(cliBin, 'process.exit(0)\n')
  chmodSync(cliBin, 0o755)
  return { ws, site, cliBin }
}

const registeredWith = (digest) => catalog({ '1.4.2': digest })

async function runCase(args, { digest = 'sha256:something-else' } = {}) {
  const { ws, site, cliBin } = divergedWorkspace()
  const said = { warn: [], err: [], dim: [], info: [], ok: [] }
  const say = {
    ok: (m) => said.ok.push(m),
    info: (m) => said.info.push(m),
    warn: (m) => said.warn.push(m),
    err: (m) => said.err.push(m),
    dim: (m) => said.dim.push(m)
  }
  let asked = false
  try {
    const res = await bringFoundationAlong({
      client: registeredWith(digest),
      siteDir: site,
      siteYml: { foundation: 'src' },
      args,
      say,
      confirm: async () => {
        asked = true
        return false
      },
      cliBin,
      verb: 'push'
    })
    return { res, said, asked }
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
}

test('--yes releases the change too — there is nothing left to consent to', async () => {
  const { res, asked } = await runCase(['--yes'])
  assert.equal(res.proceed, true)
  assert.equal(res.released, true, 'the change is released, not shipped against the old code')
  assert.equal(res.bumped, '1.4.3')
  assert.equal(res.ref, '@acme/base@1.4.3')
  assert.equal(asked, false)
})

test('no TTY releases it as well — nothing refused, nothing asked', async () => {
  const { res, said, asked } = await runCase(['--non-interactive'])
  assert.equal(res.proceed, true)
  assert.equal(res.refused, undefined, 'the change is not a reason to stop any more')
  assert.equal(res.released, true)
  assert.equal(asked, false)
  // The way out, for the one who did not want the code shipped, by its own name.
  assert.match(said.dim.join('\n'), /--no-release/)
})

test('CONTROL: an UNVERIFIABLE digest still proceeds non-interactively', async () => {
  // Deliberately NOT changed. A backend that returns no digest is not evidence of
  // a problem, and refusing there would block every push against such a backend —
  // the wrong blast radius. This pins the scope of the change above.
  const { res } = await runCase(['--non-interactive'], { digest: null })
  assert.equal(res.proceed, true)
  assert.equal(res.refused, undefined)
})

// ─── every create of a site carries the PINNED ref ───────────────────────────
// The create writes the site's `info.foundation`, and the site KEEPS it: only the create
// writes it, so it is not self-correcting. Until 2026-08-19 `push` created sites naming the
// authored alias (`src`), which no deployment can resolve, because the create was a separate
// writer of the value that a caller forgot to give the pinned ref.
//
// Since 2026-11-09 a site is created FROM ITS CONTENT (`createSiteFromItsContent`), so the
// create carries whatever its emit stamps: each command's create must build its package with
// the same options builder as its push, and that builder must stamp the pinned ref
// (`injectInfo`). Structural on purpose: the callee is right on its own, and the defect would
// be a caller nobody enumerated (found by the backend lane enforcing their create door).

import { readFileSync as readSrc, readdirSync } from 'node:fs'
import { dirname, join as joinPath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalog, majorReads } from './helpers/catalog.js'

/** The text of a call's or literal's braces from `from`, by brace balance. */
function callArgOf(text, from) {
  const open = text.indexOf('{', from)
  if (open === -1) return ''
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return text.slice(open, i + 1)
  }
  return ''
}

test('every create of a site carries the pinned foundation ref', () => {
  const cmds = joinPath(dirname(fileURLToPath(import.meta.url)), '../src/commands')
  const offenders = []
  let callsFound = 0

  for (const f of readdirSync(cmds).filter((n) => n.endsWith('.js'))) {
    // Line comments stripped: a comment naming the builder must not count as using it.
    const text = readSrc(joinPath(cmds, f), 'utf8').replace(/\/\/[^\n]*/g, '')
    let at = 0
    while ((at = text.indexOf('createSiteFromItsContent(', at)) !== -1) {
      callsFound++
      // The create's emit is the push's own options builder…
      if (!/emitOptionsNow\(\)/.test(callArgOf(text, at))) offenders.push(`${f} @ ${at}: its emit is not emitOptionsNow()`)
      // …and that builder stamps the pinned ref.
      const builder = text.indexOf('const emitOptionsNow = async () => (')
      if (builder === -1 || !/injectInfo: \{ foundation: fnd\.ref \}/.test(callArgOf(text, builder)))
        offenders.push(`${f}: emitOptionsNow does not stamp the pinned ref`)
      at += 1
    }
  }

  // CONTROL: a scan that finds no call sites would pass vacuously — which is exactly
  // the failure mode the backend lane hit in their own guard the same day (it matched
  // one `$model` spelling, found nothing, and reported a pass).
  assert.ok(callsFound >= 2, `expected to find the call sites, found ${callsFound}`)
  assert.deepEqual(offenders, [], 'a create that omits the pinned ref names a foundation no deployment can resolve')
})

// ─── `--no-release`: ship against what is already released ──────────────────
// The intent is ordinary and had no name until 2026-08-19 — edit content and a
// component in one sitting, want the copy fix live without shipping the half-done
// component. The only way to get it was `--yes`, i.e. as a side effect of a
// confirmation-skipper.
//
// ⛔ It skips the RELEASE, never the REGISTRATION REQUIREMENT: a site naming a
// foundation no deployment can resolve cannot be opened in the app at all.

test('--no-release ships against the released version and releases nothing', async () => {
  const { res, said, asked } = await runCase(['--no-release'])
  assert.equal(res.proceed, true)
  assert.equal(res.released, false)
  assert.equal(asked, false, 'an explicit instruction must not prompt')
  assert.equal(res.ref, '@acme/base@1.4.2', 'binds to the released version')
  assert.ok(
    said.info.some((m) => /not released/i.test(m)),
    `expected it to say nothing was released, got ${JSON.stringify(said.info)}`
  )
})

test('--no-release REFUSES when nothing has ever been released', async () => {
  // The flag cannot be honoured here: there is no released version to bind to, and
  // shipping anyway leaves a site the app cannot open. Doing the opposite of what a
  // flag asks is worse than refusing, so it refuses.
  const { ws, site, cliBin } = divergedWorkspace()
  const said = { warn: [], err: [], dim: [], info: [], ok: [] }
  try {
    const res = await bringFoundationAlong({
      client: { readFoundationLatest: async () => null }, // never registered
      siteDir: site,
      siteYml: { foundation: 'src' },
      args: ['--no-release'],
      say: {
        ok: (m) => said.ok.push(m), info: (m) => said.info.push(m),
        warn: (m) => said.warn.push(m), err: (m) => said.err.push(m),
        dim: (m) => said.dim.push(m)
      },
      confirm: noConfirm,
      cliBin,
      verb: 'push'
    })
    assert.equal(res.proceed, false)
    assert.equal(res.refused, true)
    assert.ok(said.err.some((m) => /never been released/i.test(m)))
    assert.ok(said.dim.some((m) => /cannot be opened in the app/i.test(m)))
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('CONTROL: without the flag, an unreleased foundation IS released', async () => {
  // Or the refusal above would prove nothing about the flag — only that this
  // fixture cannot release.
  const { ws, site, cliBin } = divergedWorkspace()
  let releasedVia = null
  try {
    const res = await bringFoundationAlong({
      client: { readFoundationLatest: async () => null },
      siteDir: site,
      siteYml: { foundation: 'src' },
      args: [],
      say: { ok() {}, info: (m) => (releasedVia = m), warn() {}, err() {}, dim() {} },
      confirm: noConfirm,
      cliBin,
      verb: 'push'
    })
    assert.equal(res.proceed, true, 'no flag → it proceeds by releasing')
    assert.match(releasedVia || '', /Releasing/)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

test('--no-release binds to the RELEASED version, never a bumped-but-unreleased one', async () => {
  // The sharp case. `pinnedRef()` reads the LOCAL package.json, so on a foundation
  // bumped to 2.0.0 but never released it would return `@acme/base@2.0.0` — a ref no
  // deployment can serve, which is exactly the failure this flag must not create.
  const ws = mkdtempSync(join(tmpdir(), 'push-bumped-'))
  const site = join(ws, 'site')
  const fnd = join(ws, 'src')
  mkdirSync(site, { recursive: true })
  mkdirSync(join(fnd, 'dist'), { recursive: true })
  writeFileSync(join(site, 'site.yml'), 'name: Acme\nfoundation: src\n')
  writeFileSync(
    join(fnd, 'package.json'),
    JSON.stringify({ name: '@acme/base', version: '2.0.0', main: './_entry.generated.js' })
  )
  writeFileSync(join(fnd, 'dist', 'entry.js'), 'export default {}\n')
  const cliBin = join(ws, 'fake-cli.js')
  writeFileSync(cliBin, 'process.exit(0)\n')
  try {
    const res = await bringFoundationAlong({
      client: catalog({ '1.4.2': 'sha256:x' }),
      siteDir: site,
      siteYml: { foundation: 'src' },
      args: ['--no-release'],
      say: quietSay,
      confirm: noConfirm,
      cliBin,
      verb: 'push'
    })
    assert.equal(res.released, false)
    assert.equal(res.ref, '@acme/base@1.4.2', 'must be the RELEASED version, not local 2.0.0')
    assert.notEqual(res.ref, '@acme/base@2.0.0')
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

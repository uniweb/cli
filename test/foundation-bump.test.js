/**
 * Changed foundation code is released under the next version — by default.
 *
 * [Diego, 2026-09-24] — a site whose project holds its own foundation is a content+code
 * bundle: *"a developer is used to code going with the site, so they don't think of
 * bumping the code of a site"*. A registered version is immutable, so code that changed
 * under a version the registry already holds is released under the next version above
 * it, written into the package's package.json first — for a person and an agent alike,
 * with no question and no flag. Until the same day this stopped: a terminal was asked,
 * a run without one refused, and `--yes` shipped the registered code.
 *
 * ⛔ One case still stops: a registered version NEWER than the local one — released from
 * another copy of the project, whose code this one may not have. `--bump` releases above
 * it; that is all `--bump` does, so a script can pass it on every run.
 *
 * Run: `pnpm test` or `node --test test/`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { bringFoundationAlong } from '../src/backend/foundation-bring-along.js'
import { computeFoundationDigest } from '../src/utils/code-upload.js'
import { catalog } from './helpers/catalog.js'

/**
 * site/ beside a local foundation in src/, whose package.json is 4-space indented so
 * a reflow would show. The fake CLI records the version package.json names each time
 * `register` runs, and fails that run while a `fail` file exists.
 */
function workspace(version) {
  const ws = mkdtempSync(join(tmpdir(), 'bump-'))
  const site = join(ws, 'site')
  const fnd = join(ws, 'src')
  mkdirSync(site, { recursive: true })
  mkdirSync(join(fnd, 'dist'), { recursive: true })
  writeFileSync(join(site, 'site.yml'), 'name: Acme\nfoundation: src\n')
  const pkg = {
    name: '@acme/base',
    version,
    type: 'module',
    // The generated entry, as on every scaffolded foundation — what makes `src/` a
    // foundation to the resolver that finds it by name.
    main: './_entry.generated.js',
    dependencies: { '@uniweb/kit': '^0.9.0' }
  }
  const pkgText = JSON.stringify(pkg, null, 4) + '\n'
  writeFileSync(join(fnd, 'package.json'), pkgText)
  writeFileSync(join(fnd, 'dist', 'entry.js'), 'export default {}\n')
  const log = join(ws, 'register.log')
  const fail = join(ws, 'fail')
  const cliBin = join(ws, 'fake-cli.cjs')
  writeFileSync(
    cliBin,
    `const fs = require('node:fs')
if (process.argv[2] === 'register') {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.parse(fs.readFileSync('package.json', 'utf8')).version + '\\n')
  if (fs.existsSync(${JSON.stringify(fail)})) process.exit(1)
}
`
  )
  return { ws, site, fnd, log, fail, cliBin, pkgText }
}

const localDigest = (fx) => computeFoundationDigest(join(fx.fnd, 'dist'))

async function run(fx, { args, latest, digest = 'sha256:not-the-local-code', registry, commits = [] }) {
  const said = { ok: [], info: [], warn: [], err: [], dim: [] }
  const say = Object.fromEntries(Object.keys(said).map((k) => [k, (m) => said[k].push(m)]))
  let error = null
  let res = null
  try {
    res = await bringFoundationAlong({
      // The registry holds `latest` alone, unless a test gives it several versions.
      client: catalog(registry ?? { [latest]: digest }),
      siteDir: fx.site,
      siteYml: { foundation: 'src' },
      args,
      say,
      confirm: async (q) => {
        throw new Error(`must not prompt: ${q}`)
      },
      cliBin: fx.cliBin,
      verb: 'push',
      commits
    })
  } catch (err) {
    error = err
  }
  return {
    res,
    error,
    said,
    pkgText: readFileSync(join(fx.fnd, 'package.json'), 'utf8'),
    registered: existsSync(fx.log) ? readFileSync(fx.log, 'utf8').trim().split('\n') : []
  }
}

/** Run with stdin looking like a terminal, the way a human's run does. */
async function atTerminal(fn) {
  const tty = process.stdin.isTTY
  const ci = process.env.CI
  process.stdin.isTTY = true
  delete process.env.CI
  try {
    return await fn()
  } finally {
    process.stdin.isTTY = tty
    if (ci === undefined) delete process.env.CI
    else process.env.CI = ci
  }
}

async function inWorkspace(version, fn) {
  const fx = workspace(version)
  try {
    return await fn(fx)
  } finally {
    rmSync(fx.ws, { recursive: true, force: true })
  }
}

const withWorkspace = (version, fn) => () => inWorkspace(version, fn)

test(
  'changed code under a registered version is released under the next one — written first',
  withWorkspace('1.4.2', async (fx) => {
    const { res, said, pkgText, registered } = await run(fx, {
      args: ['--non-interactive'],
      latest: '1.4.2'
    })
    assert.equal(res.proceed, true)
    assert.equal(res.released, true)
    assert.equal(res.bumped, '1.4.3')
    assert.equal(res.ref, '@acme/base@1.4.3', 'the site binds to the version just released')
    assert.deepEqual(registered, ['1.4.3'], 'register ran once, AFTER the version was written')
    // One line moved; the indentation, key order and trailing newline did not.
    assert.equal(pkgText, fx.pkgText.replace('"version": "1.4.2"', '"version": "1.4.3"'))
    const notes = said.dim.join('\n')
    assert.match(notes, /commit it/)
    assert.match(notes, /--no-release/, 'a release nobody asked for names the way out')
  })
)

test(
  "the new version is not the person's to commit where the push commits it",
  withWorkspace('1.4.2', async (fx) => {
    const { res, said } = await run(fx, {
      args: ['--non-interactive'],
      latest: '1.4.2',
      commits: [relative(fx.site, join(fx.fnd, 'package.json'))]
    })
    assert.equal(res.bumped, '1.4.3')
    const notes = said.dim.join('\n')
    assert.match(notes, /package\.json now says 1\.4\.3\./)
    assert.doesNotMatch(notes, /commit it/)
  })
)

test('the same at a terminal and with --yes — nobody is asked', async () => {
  // `confirm` throws in `run`, so any question fails the test.
  for (const [how, args, wrap] of [
    ['at a terminal', [], atTerminal],
    ['with --yes', ['--yes'], (fn) => fn()]
  ]) {
    await wrap(() =>
      inWorkspace('1.4.2', async (fx) => {
        const { res, error, registered } = await run(fx, { args, latest: '1.4.2' })
        assert.equal(error, null, `${how}: ${error?.message}`)
        assert.equal(res.bumped, '1.4.3', how)
        assert.deepEqual(registered, ['1.4.3'], how)
      })
    )
  }
})

test('--no-release keeps the registered code, and writes nothing', withWorkspace('1.4.2', async (fx) => {
  const { res, pkgText, registered } = await run(fx, {
    args: ['--no-release', '--non-interactive'],
    latest: '1.4.2'
  })
  assert.equal(res.proceed, true)
  assert.equal(res.released, false)
  assert.equal(res.ref, '@acme/base@1.4.2')
  assert.deepEqual(registered, [])
  assert.equal(pkgText, fx.pkgText)
}))

test('a preview with --no-release says nothing is released, as the real run does', async () => {
  for (const [args, said] of [
    [['--no-release', '--non-interactive'], /nothing released \(`--no-release`\)/],
    // CONTROL — without the flag the preview still says a change would be released
    [['--non-interactive'], /would release if changed or not yet registered/],
  ]) {
    await inWorkspace('1.4.2', async (fx) => {
      const { res, said: out, registered } = await bringFoundationAlongPreview(fx, args)
      assert.equal(res.released, false, args.join(' '))
      assert.match(out.dim.join('\n'), said, args.join(' '))
      assert.deepEqual(registered, [])
    })
  }
})

/** The same run as `run`, as a dry run: nothing is read from the network. */
async function bringFoundationAlongPreview(fx, args) {
  const said = { ok: [], info: [], warn: [], err: [], dim: [] }
  const say = Object.fromEntries(Object.keys(said).map((k) => [k, (m) => said[k].push(m)]))
  const res = await bringFoundationAlong({
    client: null,
    siteDir: fx.site,
    siteYml: { foundation: 'src' },
    args,
    say,
    confirm: async (q) => {
      throw new Error(`must not prompt: ${q}`)
    },
    cliBin: fx.cliBin,
    verb: 'push',
    dryRun: true
  })
  return { res, said, registered: existsSync(fx.log) ? readFileSync(fx.log, 'utf8').trim().split('\n') : [] }
}

test('CONTROL: UNCHANGED code is not released, with --bump or without', async () => {
  for (const args of [['--non-interactive'], ['--bump', '--non-interactive']]) {
    await inWorkspace('1.4.2', async (fx) => {
      const { res, pkgText, registered } = await run(fx, {
        args,
        latest: '1.4.2',
        digest: localDigest(fx)
      })
      assert.equal(res.released, false, args.join(' '))
      assert.equal(res.bumped, undefined)
      assert.equal(res.ref, '@acme/base@1.4.2')
      assert.deepEqual(registered, [])
      assert.equal(pkgText, fx.pkgText)
    })
  }
})

test(
  'CONTROL: a local version above the registered one is released as it stands',
  withWorkspace('1.5.0', async (fx) => {
    const { res, pkgText, registered } = await run(fx, {
      args: ['--non-interactive'],
      latest: '1.4.2'
    })
    assert.equal(res.released, true)
    assert.equal(res.bumped, undefined)
    assert.deepEqual(registered, ['1.5.0'])
    assert.equal(pkgText, fx.pkgText)
  })
)

test('⛔ a NEWER registered version stops it — at a terminal or not, nothing written or sent', async () => {
  // Released from another copy of the project: releasing above it would make this
  // copy's older code the newest, and bind the site to it.
  for (const [how, wrap] of [
    ['no terminal', (fn) => fn()],
    ['at a terminal', atTerminal]
  ]) {
    await wrap(() =>
      inWorkspace('0.2.0', async (fx) => {
        const { res, error, said, pkgText, registered } = await run(fx, {
          args: how === 'no terminal' ? ['--non-interactive'] : [],
          latest: '0.2.1'
        })
        assert.equal(error, null, `${how}: ${error?.message}`)
        assert.equal(res.proceed, false, how)
        assert.equal(res.refused, true, 'a refusal, not a human declining')
        assert.match(said.err.join('\n'), /0\.2\.1, newer than your 0\.2\.0/)
        const ways = said.dim.join('\n')
        assert.match(ways, /Nothing was sent/)
        assert.match(ways, /`uniweb push --bump` — releases your code as 0\.2\.2/)
        assert.match(ways, /`uniweb push --no-release` — sends content bound to the released 0\.2\.1/)
        assert.deepEqual(registered, [])
        assert.equal(pkgText, fx.pkgText)
      })
    )
  }
})

test(
  '--bump releases above a newer registered version, and says whose it may be',
  withWorkspace('0.2.0', async (fx) => {
    const { res, said, registered } = await run(fx, {
      args: ['--bump', '--non-interactive'],
      latest: '0.2.1'
    })
    assert.equal(res.bumped, '0.2.2')
    assert.deepEqual(registered, ['0.2.2'])
    assert.ok(
      said.warn.some((m) => /0\.2\.1, newer than your/.test(m) && /someone else's release/.test(m)),
      JSON.stringify(said.warn)
    )
  })
)

test(
  'without a digest from the backend nothing is released — not even with --bump',
  withWorkspace('1.4.2', async (fx) => {
    // Nothing says the code changed. Releasing on no evidence would mint a version on
    // every push a script makes against such a backend.
    const { res, pkgText, registered } = await run(fx, {
      args: ['--bump', '--non-interactive'],
      latest: '1.4.2',
      digest: null
    })
    assert.equal(res.proceed, true)
    assert.equal(res.released, false)
    assert.deepEqual(registered, [])
    assert.equal(pkgText, fx.pkgText)
  })
)

test(
  '--bump with --no-release is refused before anything is read or written',
  withWorkspace('1.4.2', async (fx) => {
    const said = { ok: [], info: [], warn: [], err: [], dim: [] }
    const res = await bringFoundationAlong({
      client: {
        readFoundationLatest: async () => {
          throw new Error('must not reach the network')
        }
      },
      siteDir: fx.site,
      siteYml: { foundation: 'src' },
      args: ['--bump', '--no-release'],
      say: Object.fromEntries(Object.keys(said).map((k) => [k, (m) => said[k].push(m)])),
      confirm: async () => {
        throw new Error('must not prompt')
      },
      cliBin: fx.cliBin,
      verb: 'push'
    })
    assert.equal(res.proceed, false)
    assert.equal(res.refused, true)
    assert.match(said.err.join('\n'), /pass one of the two/)
    assert.equal(readFileSync(join(fx.fnd, 'package.json'), 'utf8'), fx.pkgText)
  })
)

test(
  'a registered version that is not a version: changed code is refused, and it says why',
  withWorkspace('build-7', async (fx) => {
    const { res, said, pkgText, registered } = await run(fx, {
      args: ['--non-interactive'],
      latest: 'build-7'
    })
    assert.equal(res.proceed, false)
    assert.equal(res.refused, true)
    assert.match(said.err.join('\n'), /the registered build-7 is not a version to count up from/)
    assert.deepEqual(registered, [])
    assert.equal(pkgText, fx.pkgText)
  })
)

test(
  'a failed release leaves the new version, and the next run releases it without counting up again',
  withWorkspace('1.4.2', async (fx) => {
    writeFileSync(fx.fail, '')
    const first = await run(fx, { args: ['--non-interactive'], latest: '1.4.2' })
    assert.ok(first.error, 'the failed release reaches the caller')
    assert.match(first.pkgText, /"version": "1\.4\.3"/)
    unlinkSync(fx.fail)
    // The registry still holds only 1.4.2, so 1.4.3 is a new version to it.
    const second = await run(fx, { args: ['--non-interactive'], latest: '1.4.2' })
    assert.equal(second.res.released, true)
    assert.equal(second.res.bumped, undefined, 'already above the registered one')
    assert.deepEqual(second.registered, ['1.4.3', '1.4.3'])
  })
)

// ⭐ A copy is weighed against its own major. Every release of a major reaches every site on it, and
// the registry orders versions within their major and leaves old majors open (backend, 2026-12-06),
// so a copy on 1.x releases 1.x versions while 2.x moves on. ⛔ Until 2026-12-06 it was weighed
// against the newest version of any major: the fix below stopped, `--bump` released it as 2.0.1,
// and `--no-release` bound the site to 2.0.0.
const twoMajors = (oneX) => ({ ...oneX, '2.0.0': 'sha256:two' })

test(
  '⭐ a copy on 1.x after 2.0.0 opened: its changed code goes out as the next 1.x, and the site names it',
  withWorkspace('1.4.2', async (fx) => {
    const { res, said, registered } = await run(fx, {
      args: ['--non-interactive'],
      registry: twoMajors({ '1.4.2': 'sha256:not-the-local-code' })
    })
    assert.equal(res.proceed, true, JSON.stringify(said))
    assert.equal(res.bumped, '1.4.3')
    assert.deepEqual(registered, ['1.4.3'])
    assert.equal(res.ref, '@acme/base@1.4.3')
  })
)

test(
  'a newer 1.x stops a 1.x copy as before, and --bump releases above it on 1.x, never as 2.x',
  withWorkspace('1.4.2', async (fx) => {
    const registry = twoMajors({ '1.4.5': 'sha256:theirs' })
    const stopped = await run(fx, { args: ['--non-interactive'], registry })
    assert.equal(stopped.res.refused, true)
    assert.match(stopped.said.err.join('\n'), /1\.4\.5, newer than your 1\.4\.2/)
    assert.deepEqual(stopped.registered, [])
    const bumped = await run(fx, { args: ['--bump', '--non-interactive'], registry })
    assert.equal(bumped.res.bumped, '1.4.6')
    assert.deepEqual(bumped.registered, ['1.4.6'])
  })
)

test('--no-release binds the site to the newest of its own major, never to another major', async () => {
  for (const [version, registry, ref] of [
    ['1.4.2', twoMajors({ '1.4.2': 'sha256:not-the-local-code' }), '@acme/base@1.4.2'],
    ['1.4.3', twoMajors({ '1.4.2': 'sha256:one' }), '@acme/base@1.4.2'],
    ['1.4.2', twoMajors({ '1.4.5': 'sha256:theirs' }), '@acme/base@1.4.5']
  ]) {
    await inWorkspace(version, async (fx) => {
      const { res, registered } = await run(fx, { args: ['--no-release', '--non-interactive'], registry })
      assert.equal(res.proceed, true)
      assert.equal(res.ref, ref, `${version} against ${Object.keys(registry)}`)
      assert.deepEqual(registered, [])
    })
  }
})

test(
  'the first release of a new major goes out as it stands, and says other sites stay on theirs',
  withWorkspace('2.0.0', async (fx) => {
    const { res, said, registered } = await run(fx, {
      args: ['--non-interactive'],
      registry: { '1.4.2': 'sha256:one' }
    })
    assert.equal(res.proceed, true)
    assert.equal(res.bumped, undefined)
    assert.deepEqual(registered, ['2.0.0'])
    assert.match(said.info.join('\n'), /the first of a new major .* until they name 2\.x/)
  })
)

test(
  'a version registered with a label before labels were refused is passed like any other, by three numbers',
  async () => {
    const registry = { '1.4.2': 'sha256:one', '1.5.0-rc.1': 'sha256:not-the-local-code' }
    // Changed code under it goes out as the next patch, three numbers, above it.
    await inWorkspace('1.5.0-rc.1', async (fx) => {
      const { res, registered } = await run(fx, { args: ['--non-interactive'], registry })
      assert.equal(res.bumped, '1.5.1')
      assert.deepEqual(registered, ['1.5.1'])
    })
    // A copy on 1.4.x is behind it, as behind any newer version of its major.
    await inWorkspace('1.4.3', async (fx) => {
      const { res, said, registered } = await run(fx, { args: ['--non-interactive'], registry })
      assert.equal(res.refused, true)
      assert.match(said.err.join('\n'), /holds .* 1\.5\.0-rc\.1, newer than your 1\.4\.3/)
      assert.deepEqual(registered, [])
    })
  }
)

test(
  'CONTROL: a backend that cannot say what a major holds weighs the copy against the newest registered',
  withWorkspace('1.4.2', async (fx) => {
    const said = { ok: [], info: [], warn: [], err: [], dim: [] }
    const res = await bringFoundationAlong({
      client: { ...catalog(twoMajors({ '1.4.2': 'sha256:one' })), readFoundationMajor: async () => null },
      siteDir: fx.site,
      siteYml: { foundation: 'src' },
      args: ['--non-interactive'],
      say: Object.fromEntries(Object.keys(said).map((k) => [k, (m) => said[k].push(m)])),
      confirm: async () => {
        throw new Error('must not prompt')
      },
      cliBin: fx.cliBin,
      verb: 'push'
    })
    assert.equal(res.refused, true)
    assert.match(said.err.join('\n'), /2\.0\.0, newer than your 1\.4\.2/)
  })
)

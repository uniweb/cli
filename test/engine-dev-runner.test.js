/**
 * `uniweb dev` and the engine `uniweb engine setup` made (`src/engine/dev.js`): the compute
 * runner's variables are `uniweb dev`'s own, the two a person once set for an engine run by hand
 * are refused with what to do instead, and a `$devBackend` naming no engine on this machine is said,
 * as is a solution's project that has none.
 */

// ⛔ First: the helper captures output at `console` as it loads.
import { runVerb, tmp } from './helpers/run-verb.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RUNNER_SETTINGS, prepareDevEngine, retiredRunnerSettings } from '../src/engine/dev.js'

/** A project whose site's `site.yml` is `siteYml`. */
function project(siteYml) {
  const root = tmp('uw-dev-engine-')
  const site = join(root, 'site')
  mkdirSync(site, { recursive: true })
  writeFileSync(join(site, 'site.yml'), siteYml)
  return { root, site }
}

test('the runner\'s four variables are uniweb dev\'s own', () => {
  assert.deepEqual([...RUNNER_SETTINGS].sort(), ['UNIWEB_FUNCTIONS_HOST', 'UNIWEB_FUNCTIONS_KEY', 'UNIWEB_FUNCTIONS_KEY_FILE', 'UNIWEB_FUNCTIONS_PORT'])
})

test('⛔ a port or a key set by hand, for an engine run by hand, is refused with what to do instead', () => {
  assert.equal(retiredRunnerSettings({}), null)
  assert.equal(
    retiredRunnerSettings({ UNIWEB_FUNCTIONS_HOST: '192.168.64.1', UNIWEB_FUNCTIONS_KEY_FILE: '/tmp/key' }),
    null,
    'never a person\'s to set: dropped, not refused'
  )
  const port = retiredRunnerSettings({ UNIWEB_FUNCTIONS_PORT: '4300' })
  assert.match(port[0], /^UNIWEB_FUNCTIONS_PORT is retired: it served an engine run by hand, and `uniweb dev` now serves the engine `uniweb engine setup` made/)
  assert.match(port[1], /^Unset it \(unset UNIWEB_FUNCTIONS_PORT\), and give this project its engine if it has none: uniweb engine setup$/)
  const both = retiredRunnerSettings({ UNIWEB_FUNCTIONS_PORT: '4300', UNIWEB_FUNCTIONS_KEY: 'whsec_a2V5' })
  assert.match(both[0], /^UNIWEB_FUNCTIONS_PORT and UNIWEB_FUNCTIONS_KEY are retired: they served/)
  assert.match(both[1], /^Unset them \(unset UNIWEB_FUNCTIONS_PORT UNIWEB_FUNCTIONS_KEY\)/)
})

test('⭐ a $devBackend naming no engine on this machine is said, with how to give the project its own', async () => {
  const { root, site } = project('name: S\nservices:\n  backend: true\n$devBackend: http://localhost:4199/api\n')
  let got
  const r = await runVerb(root, async () => {
    got = await prepareDevEngine({ sitePath: site, rootDir: root })
    return { exitCode: 0 }
  }, [])
  assert.equal(r.exitCode, 0, r.output)
  assert.deepEqual(got, { port: null, foundationDir: null, engine: null })
  assert.match(r.output, /\$devBackend names http:\/\/localhost:4199\/api, which is no engine on this machine: the site's backend requests go there, but nothing is registered on it/)
  assert.match(r.output, /To give this project its engine: uniweb engine setup/)
  assert.equal(r.requests, 0, 'nothing is asked of the address')
})

test('⭐ a solution\'s project with no engine is told so, with how to give it one', async () => {
  const { root, site } = project('name: S\nservices:\n  backend: true\n')
  writeFileSync(join(site, 'blueprint.yml'), 'signup: open\n')
  const r = await runVerb(root, () => prepareDevEngine({ sitePath: site, rootDir: root }).then(() => ({ exitCode: 0 })), [])
  assert.equal(r.exitCode, 0, r.output)
  assert.match(r.output, /This site asks for an Application Engine, and this project has none on this machine, so what needs one doesn't show\./)
  assert.match(r.output, /To give this project its engine: uniweb engine setup/)
})

test('CONTROL — a site with no $devBackend address says nothing about one', async () => {
  const { root, site } = project('name: S\n')
  const r = await runVerb(root, () => prepareDevEngine({ sitePath: site, rootDir: root }).then(() => ({ exitCode: 0 })), [])
  assert.equal(r.exitCode, 0, r.output)
  assert.doesNotMatch(r.output, /\$devBackend names|Application Engine/)
})

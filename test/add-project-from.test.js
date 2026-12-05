/**
 * `uniweb add project <name> --from <path>`: a new project from a copy of one in this workspace.
 *
 * The copy is a new site at its first push and a new foundation at its first release, so it holds
 * none of the original site's own state (`sync.json`, `deploy.yml`, `.uniweb/`) and its
 * foundation and packages have names of their own. By hand that was `cp -R`, `forget --all` and six
 * renames, and a rename missed made the copy release into the original's line of versions.
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  sourceOfFrom,
  copyFoundationName,
  rewireLocalDeps,
  rewriteSiteFoundation
} from '../src/commands/add-project-copy.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI = join(ROOT, 'src/index.js')
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

let home, scratch

function cli(args, cwd) {
  const r = spawnSync('node', [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, CI: 'true' }
  })
  return { code: r.status, out: (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '') }
}

const read = (ws, rel) => readFileSync(join(ws, rel), 'utf8')
const json = (ws, rel) => JSON.parse(read(ws, rel))

/** A workspace with one project, `marketing`, that has been synced and deployed. */
function syncedProject() {
  const parent = mkdtempSync(join(scratch, 'ws-'))
  assert.equal(cli(['create', 'ws', '--blank', '--no-git'], parent).code, 0)
  const ws = join(parent, 'ws')
  const r = cli(['add', 'project', 'marketing'], ws)
  assert.equal(r.code, 0, r.out)

  const main = join(ws, 'marketing/src/main.js')
  writeFileSync(main, read(ws, 'marketing/src/main.js').replace("name: 'marketing'", "name: '@acme/marketing'"))
  const site = join(ws, 'marketing/site')
  writeFileSync(join(site, 'sync.json'), JSON.stringify({ version: 1, backends: { 'https://uniweb.app': { site: 'abc' } } }))
  writeFileSync(join(site, 'deploy.yml'), 'targets:\n  live:\n    host: uniweb\n')
  mkdirSync(join(site, '.uniweb'))
  writeFileSync(join(site, '.uniweb/backend-cache.json'), '{}')
  // The record of the original's running dev server: its token stops that server.
  writeFileSync(join(site, '.uniweb/dev-server.json'), JSON.stringify({ url: 'http://127.0.0.1:5173/', port: 5173, pid: 1, token: 't', startedAt: '' }))
  mkdirSync(join(site, 'records/product'), { recursive: true })
  writeFileSync(join(site, 'records/product/chair.yml'), 'title: Chair\n')
  mkdirSync(join(site, 'node_modules/x'), { recursive: true })
  mkdirSync(join(ws, 'marketing/src/dist'))
  writeFileSync(join(ws, 'marketing/src/dist/entry.js'), '')
  return ws
}

before(() => {
  home = mkdtempSync(join(tmpdir(), 'uniweb-home-'))
  mkdirSync(join(home, '.uniweb'))
  writeFileSync(
    join(home, '.uniweb', 'update-check.json'),
    JSON.stringify({ lastCheck: Date.now(), latestVersion: VERSION })
  )
  scratch = mkdtempSync(join(tmpdir(), 'uniweb-add-project-from-'))
})

after(() => {
  rmSync(home, { recursive: true, force: true })
  rmSync(scratch, { recursive: true, force: true })
})

test('⭐ a copy is a new site and a new foundation, and the original is untouched', () => {
  const ws = syncedProject()
  const r = cli(['add', 'project', 'marketing-v2', '--from', './marketing'], ws)
  assert.equal(r.code, 0, r.out)

  // A new foundation: named for the project, in the original's scope.
  assert.match(read(ws, 'marketing-v2/src/main.js'), /name: '@acme\/marketing-v2'/)
  assert.match(read(ws, 'marketing/src/main.js'), /name: '@acme\/marketing'/)

  // Packages of their own, and the site wired to the copy's foundation.
  assert.equal(json(ws, 'marketing-v2/src/package.json').name, 'marketing-v2-src')
  const site = json(ws, 'marketing-v2/site/package.json')
  assert.equal(site.name, 'marketing-v2-site')
  assert.equal(site.dependencies['marketing-v2-src'], 'file:../src')
  assert.equal(site.dependencies['marketing-src'], undefined)
  assert.match(read(ws, 'marketing-v2/site/site.yml'), /^foundation: marketing-v2-src$/m)

  // A new site: nothing that names the original's, where it ships, or what runs for it here —
  // `.uniweb/` stays behind whole, its dev server's record with it.
  for (const gone of ['site/sync.json', 'site/deploy.yml', 'site/.uniweb']) {
    assert.ok(!existsSync(join(ws, 'marketing-v2', gone)), `${gone} is the original's`)
    assert.ok(existsSync(join(ws, 'marketing', gone)), `the original keeps ${gone}`)
  }
  assert.ok(!existsSync(join(ws, 'marketing-v2/site/node_modules')))
  assert.ok(!existsSync(join(ws, 'marketing-v2/src/dist')))

  // Its content comes along.
  assert.equal(read(ws, 'marketing-v2/site/records/product/chair.yml'), 'title: Chair\n')

  // The workspace finds both, once each.
  const doctor = cli(['doctor'], ws).out
  assert.match(doctor, /marketing-v2-site[\s\S]*Foundation reference: marketing-v2-src/)
  assert.match(json(ws, 'package.json').scripts['dev:marketing-v2'] || '', /marketing-v2/)

  // What it says the person still has to do.
  assert.match(r.out, /a new foundation named @acme\/marketing-v2/)
  assert.match(r.out, /Secrets belong to the original's site/)
  assert.match(r.out, /share them/)
})

test('--dry-run says what the copy would be and writes nothing', () => {
  const ws = syncedProject()
  const before = read(ws, 'pnpm-workspace.yaml')
  const r = cli(['add', 'project', 'marketing-v2', '--from', './marketing', '--dry-run'], ws)
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Would create project 'marketing-v2'/)
  assert.match(r.out, /To make it: uniweb add project marketing-v2 --from \.\/marketing/)
  assert.ok(!existsSync(join(ws, 'marketing-v2')))
  assert.equal(read(ws, 'pnpm-workspace.yaml'), before)
})

test('refused, with nothing made: a site whose foundation is outside the path, a path to nothing, several sites', () => {
  const ws = syncedProject()

  const site = cli(['add', 'project', 'copy', '--from', './marketing/site'], ws)
  assert.equal(site.code, 1)
  assert.match(site.out, /uses the foundation in .*marketing\/src, outside .*Give the directory that holds both/)

  const nothing = cli(['add', 'project', 'copy', '--from', './nope'], ws)
  assert.equal(nothing.code, 1)
  assert.match(nothing.out, /No directory at \.\/nope/)

  assert.equal(cli(['add', 'project', 'second'], ws).code, 0)
  const several = cli(['add', 'project', 'copy', '--from', '.'], ws)
  assert.equal(several.code, 1)
  assert.match(several.out, /holds 2 sites/)

  assert.ok(!existsSync(join(ws, 'copy')))
})

test('--from: a path to a directory is a project, one with template.json a template, a bare name a template', () => {
  const dir = mkdtempSync(join(scratch, 'from-'))
  mkdirSync(join(dir, 'marketing/site'), { recursive: true })
  mkdirSync(join(dir, 'tpl'))
  writeFileSync(join(dir, 'tpl/template.json'), '{}')

  assert.deepEqual(sourceOfFrom('./marketing', dir), { kind: 'project', dir: join(dir, 'marketing') })
  assert.deepEqual(sourceOfFrom('./tpl', dir), { kind: 'template' })
  assert.equal(sourceOfFrom('./nope', dir).kind, 'missing')
  // A bare name stays a template's, as it always was, with a note when it is also a project here.
  assert.deepEqual(sourceOfFrom('academic', dir), { kind: 'template' })
  assert.match(sourceOfFrom('marketing', dir).note, /write --from \.\/marketing/)
})

test("the copy's foundation name keeps the original's scope, and skips a name the workspace has", () => {
  assert.equal(copyFoundationName('@acme/marketing', ['marketing-v2', 'marketing-v2-src'], new Set(['marketing'])), '@acme/marketing-v2')
  assert.equal(copyFoundationName('marketing', ['marketing-v2'], new Set()), 'marketing-v2')
  assert.equal(copyFoundationName('@acme/m', ['m2', 'm2-src'], new Set(['m2'])), '@acme/m2-src')
  assert.equal(copyFoundationName('@acme/m', ['m2'], new Set(['m2'])), null)
})

test('a file: dependency reaches the same place from the copy, and one into the project the copy', () => {
  const moved = [
    { from: '/ws/projects/a/src', to: '/ws/b/src' },
    { from: '/ws/projects/a/site', to: '/ws/b/site' }
  ]
  const deps = rewireLocalDeps(
    { 'a-src': 'file:../src', shared: 'file:../../../libs/shared', react: '^19' },
    { from: '/ws/projects/a/site', to: '/ws/b/site' },
    moved
  )
  assert.deepEqual(deps, { 'a-src': 'file:../src', shared: 'file:../../libs/shared', react: '^19' })
})

test("site.yml's foundation line changes only when it names the original's package, as it was written", () => {
  assert.equal(
    rewriteSiteFoundation("name: x\nfoundation: 'marketing-src'  # the code\n", 'marketing-src', 'marketing-v2-src'),
    "name: x\nfoundation: 'marketing-v2-src'  # the code\n"
  )
  assert.equal(rewriteSiteFoundation('foundation: src\n', 'marketing-src', 'marketing-v2-src'), null)
})

/**
 * Builds of one project take turns (`src/utils/one-build-at-a-time.js`).
 *
 * ⛔ Until 2026-12-20 two sites that share a foundation, built side by side, each rebuilt it when it
 * was out of date. Vite 8.4 refuses a second build of a project while one is running, so the
 * second site's build failed. The project here has a stand-in for Vite that refuses as it does.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { oneBuildAtATime } from '../src/utils/one-build-at-a-time.js'

const HELPER = new URL('../src/utils/one-build-at-a-time.js', import.meta.url).href
const BUILD = new URL('../src/commands/build.js', import.meta.url).href

/** Refuses when a build of the same folder is running; else writes `dist/entry.js` after a while. */
const VITE = `
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
const running = new URL('./running-' + basename(process.cwd()), import.meta.url)
try {
  writeFileSync(running, String(process.pid), { flag: 'wx' })
} catch {
  console.error('Found another Vite build process for this project.')
  process.exit(1)
}
setTimeout(() => {
  mkdirSync('dist', { recursive: true })
  writeFileSync('dist/entry.js', '')
  appendFileSync(new URL('./built', import.meta.url), basename(process.cwd()) + '\\n')
  rmSync(running)
}, 600)
`

/** A foundation and a site that uses it, sharing one `node_modules`, as npm lays them out. */
function project(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'uniweb-turns-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = {
    'node_modules/vite/package.json': JSON.stringify({ name: 'vite', type: 'module', bin: 'vite.js' }),
    'node_modules/vite/vite.js': VITE,
    'node_modules/vite/built': '',
    'ui/package.json': JSON.stringify({ name: 'ui', type: 'module', main: './_entry.generated.js' }),
    'ui/main.js': 'export default {}',
    'ui/sections/Hero.jsx': 'export default function Hero() { return null }',
    'site/package.json': JSON.stringify({ name: 'site', type: 'module', dependencies: { ui: 'file:../ui' } }),
    'site/site.yml': 'name: Site\nfoundation: ui\n',
    'site/pages/home/1-hero.md': '---\ntype: Hero\n---\n\n# Hello\n'
  }
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  return {
    ui: join(root, 'ui'),
    site: join(root, 'site'),
    built: () => readFileSync(join(root, 'node_modules/vite/built'), 'utf8').split('\n').filter(Boolean),
    turns: () => readdirSync(join(root, 'node_modules/.uniweb-temp/builds'))
  }
}

/** Run `code` in a Node of its own, in `cwd`; what it printed and how it ended. */
function run(code, cwd) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (chunk) => (out += chunk))
  child.stderr.on('data', (chunk) => (out += chunk))
  const ended = new Promise((resolve) => child.on('close', (code) => resolve({ code, out })))
  return { child, ended }
}

const bringUpToDate = (dir) =>
  `const { ensureFoundationFresh } = await import(${JSON.stringify(BUILD)}); await ensureFoundationFresh(${JSON.stringify(dir)})`

test('two sites built side by side build the foundation they share once', async (t) => {
  const { ui, built, turns } = project(t)

  const [a, b] = await Promise.all([run(bringUpToDate(ui), ui).ended, run(bringUpToDate(ui), ui).ended])

  assert.equal(a.code, 0, a.out)
  assert.equal(b.code, 0, b.out)
  assert.deepEqual(built(), ['ui'])
  // The one that waited says for whom, and has nothing left to build.
  const waited = /ui is being built by process \d+ — waiting for that to end/.test(a.out) ? a : b
  assert.match(waited.out, /ui is being built by process \d+ — waiting for that to end/)
  assert.doesNotMatch(waited.out, /Building foundation/)
  assert.deepEqual(turns(), [])
})

test('a site built twice at once is built twice, one after the other', async (t) => {
  const { site, built } = project(t)
  const build = `const { build } = await import(${JSON.stringify(BUILD)}); await build(['--no-prerender'])`

  const [a, b] = await Promise.all([run(build, site).ended, run(build, site).ended])

  assert.equal(a.code, 0, a.out)
  assert.equal(b.code, 0, b.out)
  assert.deepEqual(built().sort(), ['site', 'site', 'ui'])
  assert.match(a.out + b.out, /site is being built by process \d+ — waiting for that to end/)
})

test('a moment\'s wait is not mentioned', async (t) => {
  const { ui } = project(t)
  const said = []
  const onWait = (holder) => said.push(holder)

  await Promise.all([
    oneBuildAtATime(ui, () => new Promise((resolve) => setTimeout(resolve, 20)), { onWait }),
    oneBuildAtATime(ui, async () => {}, { onWait })
  ])

  assert.deepEqual(said, [])
})

test('two builds in one process take turns too', async (t) => {
  const { ui } = project(t)
  const events = []
  const build = (name) => () =>
    new Promise((resolve) => {
      events.push(`${name} starts`)
      setTimeout(() => resolve(events.push(`${name} ends`)), 50)
    })

  await Promise.all([oneBuildAtATime(ui, build('a')), oneBuildAtATime(ui, build('b'))])

  assert.deepEqual(events, ['a starts', 'a ends', 'b starts', 'b ends'])
})

test('the turn of a build that was killed is taken over at once', async (t) => {
  const { ui, turns } = project(t)
  const held = run(
    `const { oneBuildAtATime } = await import(${JSON.stringify(HELPER)});
     await oneBuildAtATime(${JSON.stringify(ui)}, () => { console.log('building'); return new Promise((r) => setTimeout(r, 60_000)) })`,
    ui
  )
  await new Promise((resolve) => held.child.stdout.once('data', resolve))
  held.child.kill('SIGKILL')
  await held.ended
  assert.equal(turns().length, 1)

  const said = []
  assert.equal(await oneBuildAtATime(ui, async () => 'built', { onWait: (holder) => said.push(holder) }), 'built')

  assert.deepEqual(said, [])
  assert.deepEqual(turns(), [])
})

test('so is one whose process id is in use again, once nobody has touched it for a while', async (t) => {
  const { ui, turns } = project(t)
  const other = run('setTimeout(() => {}, 60_000)', ui)
  t.after(() => other.child.kill('SIGKILL'))
  const left = run(
    `const { oneBuildAtATime } = await import(${JSON.stringify(HELPER)});
     await oneBuildAtATime(${JSON.stringify(ui)}, () => process.kill(process.pid, 'SIGKILL'))`,
    ui
  )
  await left.ended
  const [file] = turns()
  const path = join(ui, '../node_modules/.uniweb-temp/builds', file)
  writeFileSync(path, JSON.stringify({ pid: other.child.pid }))

  const said = []
  await oneBuildAtATime(ui, async () => {}, { onWait: (holder) => said.push(holder.pid), leftAfter: 400 })

  assert.deepEqual(said, [other.child.pid])
  assert.deepEqual(turns(), [])
})

test('a build that fails gives its turn back', async (t) => {
  const { ui, turns } = project(t)

  await assert.rejects(oneBuildAtATime(ui, async () => { throw new Error('no') }), /no/)
  const stopped = await run(
    `const { oneBuildAtATime } = await import(${JSON.stringify(HELPER)});
     await oneBuildAtATime(${JSON.stringify(ui)}, () => process.exit(3))`,
    ui
  ).ended

  assert.equal(stopped.code, 3)
  assert.deepEqual(turns(), [])
})

test('with no node_modules above it, a project builds as it is', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'uniweb-turns-bare-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  assert.equal(await oneBuildAtATime(dir, async () => 'built'), 'built')
  assert.deepEqual(readdirSync(dir), [])
})

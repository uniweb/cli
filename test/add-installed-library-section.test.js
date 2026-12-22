/**
 * `uniweb add section <Name> --library <package>` with a library installed from a release: published
 * on npm, say, for any foundation to use. A foundation offers its section types as it offers a local
 * library's, by passing them on (`add-library-section.test.js`), and nothing is written to the package.
 *
 * ⛔ Measured 2026-12-22, before: `No library named @acme/components in this workspace`, with the package
 * in the foundation's package.json, and the advice was to make a library of that name.
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const CLI = join(ROOT, 'src/index.js')
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

let home, workspace

/** Run the CLI offline: HOME holds an update cache saying this CLI is the latest. */
function cli(args, cwd = workspace) {
  const r = spawnSync('node', [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, HOME: home, CI: 'true' } })
  return { code: r.status, out: (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '') }
}
const read = (path) => readFileSync(join(workspace, path), 'utf8')
const json = (path) => JSON.parse(read(path))
const has = (path) => existsSync(join(workspace, path))

before(() => {
  home = mkdtempSync(join(tmpdir(), 'uniweb-home-'))
  mkdirSync(join(home, '.uniweb'))
  writeFileSync(join(home, '.uniweb', 'update-check.json'), JSON.stringify({ lastCheck: Date.now(), latestVersion: VERSION }))
  const parent = mkdtempSync(join(tmpdir(), 'uniweb-ws-'))
  assert.equal(cli(['create', 'ws', '--blank', '--no-git'], parent).code, 0)
  workspace = join(parent, 'ws')
  for (const name of ['classic', 'modern', 'docs']) assert.equal(cli(['add', 'foundation', `foundations/${name}`]).code, 0)
})

after(() => {
  rmSync(home, { recursive: true, force: true })
  rmSync(dirname(workspace), { recursive: true, force: true })
})

const META = `export default { title: 'Hero', content: { title: 'What you do', links: 'What to do next [1-2]' } }\n`

/** The files of a published library of the types named, each with a class only it writes. */
const release = (types, at = 'sections') =>
  Object.fromEntries([
    ['styles.css', '@source "./**/*.{js,jsx}";\n'],
    ...types.flatMap((t) => [
      [`${at}/${t}/index.jsx`, `export default () => <h1 className="tracking-tight">${t}</h1>\n`],
      [`${at}/${t}/meta.js`, META.replace('Hero', t)]
    ])
  ])

/**
 * Install a package in the workspace as a package manager does: pnpm in a store, linked from the
 * package that depends on it (`into`), npm in the workspace's own `node_modules`.
 */
function install(name, { version = '1.0.0', files, into, json = {}, spec = `^${version}` }) {
  const dir = into ? `node_modules/.pnpm/${name.replace('/', '+')}@${version}/node_modules/${name}` : `node_modules/${name}`
  const all = { 'package.json': JSON.stringify({ name, version, type: 'module', ...json }, null, 2) + '\n', ...files }
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(workspace, dir, rel)), { recursive: true })
    writeFileSync(join(workspace, dir, rel), body)
  }
  if (into) {
    const link = join(workspace, into, 'node_modules', name)
    mkdirSync(dirname(link), { recursive: true })
    rmSync(link, { force: true })
    symlinkSync(join(workspace, dir), link, 'dir')
    declare(into, name, spec)
  }
  return dir
}
function declare(packageDir, name, spec) {
  const pkg = json(`${packageDir}/package.json`)
  writeFileSync(join(workspace, packageDir, 'package.json'), JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, [name]: spec } }, null, 2) + '\n')
}
/** Every file of a package, with its time and size: what a command that writes nothing there leaves alike. */
const listing = (dir) =>
  readdirSync(join(workspace, dir), { recursive: true })
    .map((rel) => [rel, statSync(join(workspace, dir, rel))])
    .map(([rel, s]) => `${rel} ${s.isDirectory() ? '' : `${s.size} ${s.mtimeMs}`}`)
    .sort()

test('⭐ installed: the foundation that depends on it passes the type on and reads its classes, and the package is left alone', () => {
  const at = install('@pub/parts', { files: release(['Hero', 'Cards']), into: 'foundations/classic' })
  const [before, pkg, listed] = [listing(at), read('foundations/classic/package.json'), read('pnpm-workspace.yaml')]
  const r = cli(['add', 'section', 'Cards', '--library', '@pub/parts'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Offered by classic: its sections\/Cards\/ passes on @pub\/parts's index\.jsx and meta\.js/)
  assert.match(r.out, /Wired to @pub\/parts: classic \(the import of its stylesheet\)/)
  for (const file of ['index.jsx', 'meta.js']) {
    assert.match(read(`foundations/classic/sections/Cards/${file}`), new RegExp(`^export \\{ default \\} from '@pub/parts/sections/Cards/${file.replace('.', '\\.')}'$`, 'm'))
  }
  assert.doesNotMatch(read('foundations/classic/sections/Cards/index.jsx'), /edit it there/, 'nobody edits an installed copy')
  assert.match(read('foundations/classic/styles.css'), /^@import "@pub\/parts\/styles\.css";$/m)
  assert.deepEqual(listing(at), before, 'nothing written to the package')
  assert.equal(read('foundations/classic/package.json'), pkg, 'it depended on it already')
  assert.equal(read('pnpm-workspace.yaml'), listed, 'an installed package is no package of the workspace')
  assert.ok(!has('foundations/docs/sections/Cards') && !has('foundations/modern/sections/Cards'))
  assert.doesNotMatch(r.out, /Next: |A change to/)

  const again = cli(['add', 'section', 'Cards', '--library', '@pub/parts'])
  assert.equal(again.code, 0, again.out)
  assert.match(again.out, /classic: passes on @pub\/parts's Cards already/)
  assert.equal(read('foundations/classic/styles.css').match(/@pub\/parts/g).length, 1)
})

test('installed: a type it does not have is refused with those it has, and nothing is written', () => {
  const r = cli(['add', 'section', 'Ribbon', '--library', '@pub/parts'])
  assert.equal(r.code, 1)
  assert.match(r.out, /classic's @pub\/parts 1\.0\.0 has no section type Ribbon\. Nothing was written\./)
  assert.match(r.out, /It has: Cards, Hero$/m)
  assert.match(r.out, /add section Ribbon --foundation classic/)
  assert.ok(!has('foundations/classic/sections/Ribbon'))
})

test('installed: a foundation that does not depend on it is given the dependency the other has', () => {
  const r = cli(['add', 'section', 'Cards', '--library', '@pub/parts', '--foundation', 'docs'])
  assert.equal(r.code, 0, r.out)
  assert.equal(json('foundations/docs/package.json').dependencies['@pub/parts'], '^1.0.0')
  assert.match(read('foundations/docs/styles.css'), /^@import "@pub\/parts\/styles\.css";$/m)
  assert.match(r.out, /Wired to @pub\/parts: docs \(its dependency, \^1\.0\.0, and the import of its stylesheet\)/)
  assert.match(r.out, /Next: /)
})

test('installed by npm: hoisted to the workspace, or added at its root', () => {
  declare('foundations/modern', 'hoisted', '~2.1.0')
  install('hoisted', { version: '2.1.3', files: release(['Hero']) })
  const r = cli(['add', 'section', 'Hero', '--library', 'hoisted', '--foundation', 'modern'])
  assert.equal(r.code, 0, r.out)
  assert.match(read('foundations/modern/sections/Hero/index.jsx'), /from 'hoisted\/sections\/Hero\/index\.jsx'/)

  // `npm install rooted` run at the root: no foundation depends on it yet, so none is assumed.
  declare('.', 'rooted', '^3.0.0')
  install('rooted', { version: '3.0.0', files: release(['Quote']) })
  assert.match(cli(['add', 'section', 'Quote', '--library', 'rooted']).out, /No foundation depends on rooted yet/)
  const named = cli(['add', 'section', 'Quote', '--library', 'rooted', '--foundation', 'modern'])
  assert.equal(named.code, 0, named.out)
  assert.equal(json('foundations/modern/package.json').dependencies.rooted, '^3.0.0')
})

test('installed: a tarball is named from the foundation it is added to', () => {
  install('packed', { files: release(['Hero']), into: 'foundations/classic', spec: 'file:../../packed-1.0.0.tgz' })
  mkdirSync(join(workspace, 'deep/er'), { recursive: true })
  assert.equal(cli(['add', 'foundation', 'deep/er/tech']).code, 0)
  const r = cli(['add', 'section', 'Hero', '--library', 'packed', '--foundation', 'tech'])
  assert.equal(r.code, 0, r.out)
  assert.equal(json('deep/er/tech/package.json').dependencies.packed, 'file:../../../packed-1.0.0.tgz')
})

test('installed: its files are found where its exports say, and --starter reads its meta.js', () => {
  install('mapped', {
    files: { ...release(['Pricing'], 'src/sections'), 'src/styles.css': '@source "./**/*.jsx";\n' },
    json: { exports: { './styles.css': './src/styles.css', './sections/*': './src/sections/*' } },
    into: 'foundations/modern'
  })
  const r = cli(['add', 'section', 'Pricing', '--library', 'mapped', '--starter'])
  assert.equal(r.code, 0, r.out)
  assert.match(read('foundations/modern/sections/Pricing/meta.js'), /from 'mapped\/sections\/Pricing\/meta\.js'/)
  assert.match(r.out, /\[[^\]]+\]\([^)]+\)/, 'the links its content declares')
  assert.match(cli(['add', 'section', 'Nope', '--library', 'mapped']).out, /It has: Pricing$/m)
})

test('installed: a stylesheet that reads it in its own way is left as it is', () => {
  install('partly', { files: release(['Hero', 'Plans']), into: 'foundations/modern' })
  const styles = join(workspace, 'foundations/modern/styles.css')
  writeFileSync(styles, `${readFileSync(styles, 'utf8')}@source "./node_modules/partly/sections/Plans";\n`)
  const css = readFileSync(styles, 'utf8')
  const r = cli(['add', 'section', 'Plans', '--library', 'partly'])
  assert.equal(r.code, 0, r.out)
  assert.equal(readFileSync(styles, 'utf8'), css)
  assert.doesNotMatch(r.out, /Wired to|⚠/)
})

test('installed: one with no stylesheet of its own gets no path into the package manager\'s folders', () => {
  const { 'styles.css': _, ...files } = release(['Bare'])
  install('unstyled', { files, into: 'foundations/modern' })
  const css = read('foundations/modern/styles.css')
  const r = cli(['add', 'section', 'Bare', '--library', 'unstyled'])
  assert.equal(r.code, 0, r.out)
  assert.equal(read('foundations/modern/styles.css'), css)
  assert.match(r.out, /⚠ modern: unstyled has no styles\.css that reads its own files/)
})

test('installed: named by a path into node_modules, it is still nobody\'s to write in', () => {
  const at = install('pathed', { files: release(['Hero']), into: 'foundations/classic' })
  const before = listing(at)
  for (const ref of ['foundations/classic/node_modules/pathed', at]) {
    const r = cli(['add', 'section', 'Invented', '--library', ref])
    assert.equal(r.code, 1, ref)
    assert.match(r.out, /classic's pathed 1\.0\.0 has no section type Invented/)
  }
  assert.deepEqual(listing(at), before)
})

test('installed: a foundation whose own type is a bare file is left alone, since a folder beside it stops its build', () => {
  install('bare-beside', { files: release(['Lonely']), into: 'foundations/modern' })
  writeFileSync(join(workspace, 'foundations/modern/sections/Lonely.jsx'), 'export default () => null\n')
  const r = cli(['add', 'section', 'Lonely', '--library', 'bare-beside'])
  assert.equal(r.code, 1)
  assert.match(r.out, /modern has a section type Lonely of its own, at foundations\/modern\/sections\/Lonely\.jsx\. Nothing was written\./)
  assert.match(r.out, /Rename yours to offer bare-beside's too\./)
  assert.ok(!has('foundations/modern/sections/Lonely'))
  const plain = cli(['add', 'section', 'Lonely', '--foundation', 'modern'])
  assert.equal(plain.code, 1)
  assert.match(plain.out, /Section 'Lonely' already exists at foundations\/modern\/sections\/Lonely\.jsx/)
  assert.ok(!has('foundations/modern/sections/Lonely'))
})

test('installed: a type with no meta.js is offered with none, and that is said', () => {
  install('no-meta', { files: { 'styles.css': '@source "./";\n', 'sections/Plain/index.jsx': 'export default () => null\n' }, into: 'foundations/modern' })
  const r = cli(['add', 'section', 'Plain', '--library', 'no-meta'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /no-meta's Plain has no meta\.js/)
  assert.ok(has('foundations/modern/sections/Plain/index.jsx') && !has('foundations/modern/sections/Plain/meta.js'))
})

test('installed: two versions in one workspace, and only one has the type', () => {
  install('moving', { version: '1.0.0', files: release(['Hero']), into: 'foundations/classic' })
  install('moving', { version: '1.1.0', files: release(['Hero', 'Fresh']), into: 'foundations/modern' })
  const r = cli(['add', 'section', 'Fresh', '--library', 'moving'])
  assert.equal(r.code, 1)
  assert.match(r.out, /classic's moving 1\.0\.0 has no section type Fresh\. Nothing was written\./)
  assert.ok(!has('foundations/modern/sections/Fresh'))
  assert.equal(cli(['add', 'section', 'Fresh', '--library', 'moving', '--foundation', 'modern']).code, 0)
})

test('a library found nowhere: how to get it, by what its name can be', () => {
  const scoped = cli(['add', 'section', 'Hero', '--library', '@pub/absent'])
  assert.equal(scoped.code, 1)
  assert.match(scoped.out, /No library named @pub\/absent in this workspace, by folder or by name, nor installed/)
  assert.match(scoped.out, /(?:pnpm --filter \w+ add|npm install) @pub\/absent/)
  assert.match(scoped.out, /add library libraries\/absent --foundation/)
  const path = cli(['add', 'section', 'Hero', '--library', 'libraries/absent'])
  assert.doesNotMatch(path.out, /(?:--filter \w+ add|npm install)/, 'a path is no package on npm')

  declare('foundations/docs', '@pub/pending', '^1.0.0')
  const pending = cli(['add', 'section', 'Hero', '--library', '@pub/pending'])
  assert.equal(pending.code, 1)
  assert.match(pending.out, /@pub\/pending is in docs's package\.json, and is not installed yet/)
  assert.match(pending.out, /(?:pnpm|npm) install/)
})

/**
 * A workspace is a folder that lists its packages, and nothing else makes one.
 *
 * pnpm keeps its settings in pnpm-workspace.yaml too, for a single package as well: `pnpm
 * approve-builds` writes one. ⛔ Until 2026-12-19 the file alone meant a workspace, so a foundation in
 * a repo of its own stopped building once pnpm had saved a setting there.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerWorkspacePackage } from '../src/utils/config.js'
import { findWorkspaceRoot, isWorkspaceRoot } from '../src/utils/workspace.js'
import { readWorkspacePatterns } from '../src/utils/workspace-packages.js'

const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src/index.js')
const SETTINGS = 'allowBuilds:\n  esbuild: true\n'

function folder(files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'uw-root-')))
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), typeof body === 'string' ? body : JSON.stringify(body))
  }
  return dir
}

const CASES = [
  ['a list in pnpm-workspace.yaml', { 'pnpm-workspace.yaml': 'packages:\n  - src\n' }, true],
  ['a list of none yet', { 'pnpm-workspace.yaml': 'packages:\n' }, true],
  ['a list in package.json, as npm and yarn read it', { 'package.json': { workspaces: ['src'] } }, true],
  ['an empty one, as `uniweb create --blank` writes', { 'package.json': { workspaces: [] } }, true],
  ['a file that can’t be parsed, so that its reader says why', { 'pnpm-workspace.yaml': 'packages: [src\n' }, true],
  ['⛔ pnpm’s settings alone', { 'pnpm-workspace.yaml': SETTINGS, 'package.json': { name: 'one' } }, false],
  ['a package', { 'package.json': { name: 'one' } }, false]
]

for (const [what, files, expected] of CASES) {
  test(`${what}: ${expected ? 'a workspace' : 'not a workspace'}`, () => {
    const dir = folder(files)
    try {
      assert.equal(isWorkspaceRoot(dir), expected)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('settings beside a list in package.json hide nothing, and a package with settings is in the workspace above', () => {
  const dir = folder({
    'pnpm-workspace.yaml': SETTINGS,
    'package.json': { workspaces: ['src', 'site'] },
    'src/pnpm-workspace.yaml': SETTINGS,
    'src/package.json': { name: 'src' }
  })
  try {
    assert.deepEqual(readWorkspacePatterns(dir), { source: 'package.json', patterns: ['src', 'site'] })
    assert.equal(findWorkspaceRoot(join(dir, 'src')), dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⭐ a foundation in a repo of its own is built, with pnpm’s settings beside it', () => {
  const dir = folder({
    'pnpm-workspace.yaml': SETTINGS,
    'package.json': { name: 'acme', type: 'module', main: './src/_entry.generated.js' },
    'src/main.js': 'export default {}\n',
    'src/sections/Hero/index.jsx': 'export default () => null\n'
  })
  try {
    const r = spawnSync('node', [CLI, 'build'], { cwd: dir, encoding: 'utf8', env: { ...process.env, CI: 'true' } })
    const out = `${r.stdout}${r.stderr}`
    assert.doesNotMatch(out, /Building workspace|found in workspace/)
    assert.match(out, /Building foundation/, out)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// pnpm reads the list in pnpm-workspace.yaml and nowhere else, so a file that held only settings gets
// all of it, and keeps its settings: the file is the developer's.
for (const [what, workspaces, added, expected] of [
  ['a first package', [], 'src', ['src']],
  ['one more', ['src', 'site'], 'extensions/effects', ['src', 'site', 'extensions/effects']],
  ['one a pattern in package.json covers', ['packages/*'], 'packages/blog', ['packages/*']]
]) {
  test(`adding ${what} to a workspace package.json lists keeps pnpm’s settings, and lists them all`, async () => {
    const dir = folder({ 'pnpm-workspace.yaml': `# ours\n${SETTINGS}`, 'package.json': { workspaces } })
    try {
      await registerWorkspacePackage(dir, added)
      assert.deepEqual(readWorkspacePatterns(dir), { source: 'pnpm-workspace.yaml', patterns: expected })
      assert.match(readFileSync(join(dir, 'pnpm-workspace.yaml'), 'utf8'), /# ours\nallowBuilds:\n  esbuild: true\n/)
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).workspaces, expected)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

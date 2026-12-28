/**
 * A flag `uniweb build` doesn't have must not pass for one it has. ⛔ Until 2026-12-20 the help and
 * the docs offered `--platform <name>` for the host, and nothing read it: `--platform vercel` made
 * the default host's files and said nothing.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BUILD = new URL('../src/commands/build.js', import.meta.url).href

test('`uniweb build --platform` stops, naming --host', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'uniweb-build-flags-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const args of [['--platform', 'vercel'], ['--platform=vercel']]) {
    const code = `const { build } = await import(${JSON.stringify(BUILD)}); await build(${JSON.stringify(args)})`
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd, encoding: 'utf8' })

    assert.equal(status, 1)
    assert.match(stdout + stderr, /no `--platform`: name the host with `--host <name>`/)
  }
})

// ⛔ Until 2026-12-27 `--target` was read as saying what the current directory is, so at a workspace's root it built the root
// itself as a foundation, whose `src/` is one, and stopped at Vite's "Cannot resolve entry module index.html".
test('at a workspace’s root, `--target` names which of its packages to build', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'uniweb-build-target-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, 'site'))
  writeFileSync(join(cwd, 'package.json'), '{ "name": "ws", "private": true, "type": "module" }')
  writeFileSync(join(cwd, 'pnpm-workspace.yaml'), 'packages:\n  - src\n  - site\n')
  writeFileSync(join(cwd, 'site', 'package.json'), '{ "name": "site", "private": true, "type": "module" }')
  writeFileSync(join(cwd, 'site', 'site.yml'), 'name: Site\nfoundation: src\n')
  const code = `const { build } = await import(${JSON.stringify(BUILD)}); await build(['--target', 'foundation'])`
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd, encoding: 'utf8' })

  assert.equal(status, 1)
  assert.match(stdout + stderr, /No foundation in this workspace/)
})

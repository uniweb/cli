/**
 * A flag `uniweb build` doesn't have must not pass for one it has. ⛔ Until 2026-12-20 the help and
 * the docs offered `--platform <name>` for the host, and nothing read it: `--platform vercel` made
 * the default host's files and said nothing.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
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

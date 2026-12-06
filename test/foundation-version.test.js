/**
 * A foundation's version is three numbers, `major.minor.patch`.
 *
 * [Diego, 2026-12-06, of pre-releases: "The concept doesn't have a
 * meaning for us. We are not bound by semver or what happens with libraries or npm. We are NOT
 * that."] So `register`, which a push and a publish run to release a foundation, refuses a version
 * with a label or build metadata before it builds anything, and says what to write instead.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { foundationVersionProblem } from '../src/commands/register.js'

function foundation(pkg) {
  const dir = mkdtempSync(join(tmpdir(), 'fnd-version-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
  return dir
}

test('a version with a label is refused, with the three numbers to write instead', () => {
  const dir = foundation({ name: '@acme/base', version: '2.0.0-beta.1' })
  try {
    assert.deepEqual(foundationVersionProblem(dir), {
      head: "The foundation's version, 2.0.0-beta.1, is not three numbers: a foundation's version is major.minor.patch, with no label.",
      fix: `Set "version" in the foundation's package.json to one, such as 2.0.0, then run the command again.`
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('build metadata and a version that is no version at all are refused too', () => {
  for (const [version, example] of [['1.2.0+build.7', '1.2.0'], ['v1', '1.0.0']]) {
    const dir = foundation({ version })
    try {
      assert.match(foundationVersionProblem(dir).fix, new RegExp(`such as ${example.replaceAll('.', '\\.')},`), version)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('CONTROL: three numbers pass, and a package.json with no version is left to the build', () => {
  for (const pkg of [{ version: '1.4.2' }, { version: '0.1.0' }, { name: 'x' }]) {
    const dir = foundation(pkg)
    try {
      assert.equal(foundationVersionProblem(dir), null, JSON.stringify(pkg))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

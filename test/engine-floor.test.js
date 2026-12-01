/**
 * The engine floor a foundation states (`package.json`'s `uniweb.engine`), raised to the release of
 * the engine on this machine each time the foundation registers there, and never lowered.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { floorOfEngineVersion, raiseEngineFloor } from '../src/engine/floor.js'

function foundation(pkg, { indent = 2, newline = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'uw-engine-floor-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, indent) + (newline ? '\n' : ''))
  return dir
}
const pkgOf = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))

test('⭐ an engine that names a release gives its MAJOR.MINOR; one that names none gives no floor', () => {
  assert.equal(floorOfEngineVersion('1.6.0'), '1.6')
  assert.equal(floorOfEngineVersion('1.6.0+12.abc12345'), '1.6')
  assert.equal(floorOfEngineVersion('2.10.3'), '2.10')
  // Before the first release tag, a build with no stamp, no version at all, or not a release's form.
  for (const v of ['0.0.0+3.abc12345', '0.9.1', 'dev', undefined, null, '', '1.6', 'v1.6.0', 7]) {
    assert.equal(floorOfEngineVersion(v), null, String(v))
  }
})

test('⭐ a foundation with no floor gets the engine’s, its other keys and indentation kept', () => {
  const dir = foundation({ name: 'src', version: '0.1.0', uniweb: { supports: ['backend'] } }, { indent: 4 })
  try {
    assert.deepEqual(raiseEngineFloor(dir, { version: '1.6.0' }), { floor: '1.6', from: null })
    const text = readFileSync(join(dir, 'package.json'), 'utf8')
    assert.deepEqual(JSON.parse(text), { name: 'src', version: '0.1.0', uniweb: { supports: ['backend'], engine: '1.6' } })
    assert.match(text, /^ {4}"name"/m, 'four-space indentation kept')
    assert.ok(text.endsWith('\n'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⭐ an older floor rises; one at or above the engine’s release stays, a higher major included', () => {
  const cases = [
    ['1.5', '1.6.0', { floor: '1.6', from: '1.5' }],
    ['1.6', '1.6.4', null],
    ['1.6.2', '1.6.0', null],
    ['1.7', '1.6.0', null],
    ['2.0', '1.9.0', null],
    ['1.9', '2.0.0', { floor: '2.0', from: '1.9' }],
  ]
  for (const [had, engine, expected] of cases) {
    const dir = foundation({ name: 'src', uniweb: { engine: had } })
    try {
      assert.deepEqual(raiseEngineFloor(dir, { version: engine }), expected, `${had} with engine ${engine}`)
      assert.equal(pkgOf(dir).uniweb.engine, expected ? expected.floor : had)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('⛔ an engine that names no release leaves the file untouched', () => {
  for (const info of [{ version: '0.0.0+4.abc12345' }, { version: 'dev' }, {}, null]) {
    const dir = foundation({ name: 'src', version: '0.1.0' }, { newline: false })
    try {
      const before = readFileSync(join(dir, 'package.json'), 'utf8')
      assert.equal(raiseEngineFloor(dir, info), null)
      assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), before)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

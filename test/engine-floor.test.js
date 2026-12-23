/**
 * The engine floor a foundation states (`package.json`'s `uniweb.engine`), raised to the release of
 * the engine on this machine each time the foundation registers there, and never lowered.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { floorAboveEngine, floorOfEngineVersion, isEngineFloor, raiseEngineFloor, raiseFloorTo } from '../src/engine/floor.js'
import { engineBehindLines } from '../src/engine/dev.js'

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

test('a floor is a MAJOR.MINOR string, or MAJOR.MINOR.PATCH', () => {
  for (const floor of ['1.12', '1.6.2', '2.0']) assert.equal(isEngineFloor(floor), true, floor)
  for (const floor of [1.12, '1', 'v1.12', '1.12.0+3', '', null, undefined]) assert.equal(isEngineFloor(floor), false, String(floor))
})

test('⭐ the floor a template states stays when an older engine registers the foundation', () => {
  const dir = foundation({ name: 'src' })
  try {
    assert.deepEqual(raiseFloorTo(dir, '1.12'), { floor: '1.12', from: null })
    assert.equal(raiseEngineFloor(dir, { version: '1.5.2' }), null)
    assert.equal(pkgOf(dir).uniweb.engine, '1.12')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⭐ a floor above the engine’s release is named; one the engine serves, or none to compare, is not', () => {
  const cases = [
    ['1.12', '1.5.2', '1.12'],
    ['2.0', '1.12.0', '2.0'],
    ['1.5', '1.5.2', null],
    ['1.5', '1.12.0', null],
    ['1.12', 'dev', null],
    ['1.12', '0.0.0+4.abc12345', null],
    [undefined, '1.5.2', null],
  ]
  for (const [floor, version, expected] of cases) {
    const dir = foundation({ name: 'src', uniweb: { engine: floor } })
    try {
      assert.equal(floorAboveEngine(dir, { version }), expected, `${floor} on ${version}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  assert.equal(floorAboveEngine(join(tmpdir(), 'uw-no-such-foundation'), { version: '1.5.2' }), null)
})

test('⭐ an engine behind the project says what doesn’t work and how to move it, never a reset', () => {
  const refused = engineBehindLines({ floor: '1.12', version: '1.5.2', refused: true, notice: null })
  assert.match(refused[0], /needs Application Engine 1\.12 or newer, and its engine is release 1\.5\.2/)
  assert.match(refused.at(-1), /^No newer release is offered yet/)

  const notice = 'Engine release 1.12.0 is offered; mending runs 1.5.2. To move to it: uniweb engine update mending'
  const registeredBefore = engineBehindLines({ floor: '1.12', version: '1.5.2', refused: false, notice })
  assert.match(registeredBefore[0], /was last tested on Application Engine 1\.12, and its engine is release 1\.5\.2/)
  assert.equal(registeredBefore.at(-1), notice)
  for (const line of [...refused, ...registeredBefore]) assert.doesNotMatch(line, /reset/)
})

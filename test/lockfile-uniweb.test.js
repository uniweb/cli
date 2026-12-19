/**
 * `uniweb update`'s lift: the @uniweb packages a lockfile holds, and the command that moves each to
 * the newest version its range allows.
 *
 * Why it exists: `update` aligned what a workspace declares, and its install kept every other locked
 * version that still met its range. So a patch to a package a project reaches only through another
 * reached new projects at once and existing ones never. Measured 2026-11-10: semantic-parser 1.13.3
 * stayed 1.13.2 under core 1.6.12's `~1.13.2`, so an updated project gave a `#>` label to the wrong
 * block while a new one didn't. These hold the readings the lift is built on.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { lockedUniwebPackages, liftCommand, liftMoves, heldBack } from '../src/utils/lockfile-uniweb.js'

const workspace = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'uniweb-lift-'))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}

test('a pnpm lockfile gives each @uniweb package with every version it holds, and nothing else', () => {
  const dir = workspace({
    'pnpm-lock.yaml': [
      "lockfileVersion: '9.0'",
      'packages:',
      "  '@uniweb/core@1.6.12':",
      '    resolution: {integrity: sha512-a}',
      "  '@uniweb/semantic-parser@1.13.3':",
      '    resolution: {integrity: sha512-b}',
      "  '@uniweb/semantic-parser@1.13.2':",
      '    resolution: {integrity: sha512-c}',
      '  uniweb@1.31.13:',
      '    resolution: {integrity: sha512-d}',
      '  react@19.3.0:',
      '    resolution: {integrity: sha512-e}',
      '',
    ].join('\n'),
  })
  const held = lockedUniwebPackages(dir, 'pnpm')
  assert.deepEqual([...held.entries()], [
    ['@uniweb/core', ['1.6.12']],
    ['@uniweb/semantic-parser', ['1.13.2', '1.13.3']],
  ])
})

test('an older pnpm lockfile, with a slash and a peer suffix on its keys, reads the same', () => {
  const dir = workspace({
    'pnpm-lock.yaml': [
      "lockfileVersion: '6.0'",
      'packages:',
      '  /@uniweb/kit@1.7.18(react@19.3.0):',
      '    resolution: {integrity: sha512-a}',
      '  /react@19.3.0:',
      '    resolution: {integrity: sha512-b}',
      '',
    ].join('\n'),
  })
  assert.deepEqual([...lockedUniwebPackages(dir, 'pnpm').entries()], [['@uniweb/kit', ['1.7.18']]])
})

// ⛔ The shape pnpm 12 writes where package.json names the pnpm to use, which its `pnpm init` does:
// that pnpm's own packages first, in a document of their own (measured 2026-12-19, pnpm 12.30.1).
// Until then the whole file read as "can't be read", so `update` never said what it holds back.
test('a lockfile pnpm 12 wrote in two documents reads the project as one does', () => {
  const dir = workspace({
    'pnpm-lock.yaml': [
      '---',
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    configDependencies: {}',
      '    packageManagerDependencies:',
      '      pnpm:',
      '        specifier: 12.30.1',
      '        version: 12.30.1',
      'packages:',
      '  pnpm@12.30.1:',
      '    resolution: {integrity: sha512-a}',
      '',
      '---',
      "lockfileVersion: '9.0'",
      'packages:',
      "  '@uniweb/core@1.6.12':",
      '    resolution: {integrity: sha512-b}',
      '  react@19.3.0:',
      '    resolution: {integrity: sha512-c}',
      '',
    ].join('\n'),
  })
  assert.deepEqual([...lockedUniwebPackages(dir, 'pnpm').entries()], [['@uniweb/core', ['1.6.12']]])
})

test('an npm lockfile gives nested copies too, and never a workspace link', () => {
  const dir = workspace({
    'package-lock.json': JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'site-project' },
        site: { name: 'site', version: '0.0.0' },
        'node_modules/site': { resolved: 'site', link: true },
        'node_modules/@uniweb/core': { version: '1.6.12' },
        'node_modules/@uniweb/semantic-parser': { version: '1.13.2' },
        'node_modules/@uniweb/build/node_modules/@uniweb/semantic-parser': { version: '1.13.3' },
        'node_modules/uniweb': { version: '1.31.13' },
      },
    }),
  })
  assert.deepEqual([...lockedUniwebPackages(dir, 'npm').entries()], [
    ['@uniweb/core', ['1.6.12']],
    ['@uniweb/semantic-parser', ['1.13.2', '1.13.3']],
  ])
})

test('no lockfile, one that does not parse, or yarn: nothing to lift with', () => {
  assert.equal(lockedUniwebPackages(workspace({}), 'pnpm'), null)
  assert.equal(lockedUniwebPackages(workspace({ 'package-lock.json': '{ not json' }), 'npm'), null)
  assert.equal(lockedUniwebPackages(workspace({ 'yarn.lock': '# yarn lockfile v1\n' }), 'yarn'), null)
})

// ⛔ pnpm's is `dedupe`, not `update <names> -r`: that resolves every dependency again, and a local
// `file:` foundation declaring a peer its site lacks came back as a copy `uniweb dev` never refreshed.
test('the lift keeps to the ranges, everywhere the workspace holds a package, and re-resolves nothing else', () => {
  const names = ['@uniweb/core', '@uniweb/semantic-parser']
  assert.equal(liftCommand('pnpm', names), 'pnpm dedupe')
  assert.equal(liftCommand('npm', names), 'npm update @uniweb/core @uniweb/semantic-parser')
  for (const pm of ['pnpm', 'npm']) assert.doesNotMatch(liftCommand(pm, names), /--latest|-L\b/)
  assert.equal(liftCommand('yarn', names), null)
  assert.equal(liftCommand('pnpm', []), null)
})

test('what moved: each package whose versions changed, and none that stayed', () => {
  const before = new Map([
    ['@uniweb/core', ['1.6.11', '1.6.12']],
    ['@uniweb/kit', ['1.7.18']],
    ['@uniweb/semantic-parser', ['1.13.2']],
  ])
  const after = new Map([
    ['@uniweb/core', ['1.6.12']],
    ['@uniweb/kit', ['1.7.18']],
    ['@uniweb/semantic-parser', ['1.13.3']],
  ])
  assert.deepEqual(liftMoves(before, after), [
    { name: '@uniweb/core', from: ['1.6.11', '1.6.12'], to: ['1.6.12'] },
    { name: '@uniweb/semantic-parser', from: ['1.13.2'], to: ['1.13.3'] },
  ])
  assert.deepEqual(liftMoves(after, after), [])
})

// Measured 2026-12-09, updating to 1.42.17: build 1.28.8's `~1.5.15` was met by the locked
// content-reader 1.5.15, nothing the install brought held 1.5.16, so `pnpm dedupe` had nothing to drop
// 1.5.15 for, and 52 of 58 updated lockfiles kept it while a new project resolved 1.5.16.
test('held back: a patch the registry has in the line the lockfile holds, and never a new minor', () => {
  const locked = new Map([
    ['@uniweb/content-reader', ['1.5.15']],
    ['@uniweb/kit', ['1.8.4']],
  ])
  const published = new Map([
    ['@uniweb/content-reader', ['1.5.14', '1.5.15', '1.5.16', '1.6.0']],
    ['@uniweb/kit', ['1.8.3', '1.8.4', '1.9.0']],
  ])
  assert.deepEqual(heldBack(locked, published), [{ name: '@uniweb/content-reader', from: ['1.5.15'], to: '1.5.16' }])
})

test('held back: from every copy the lockfile holds, to the newest of the line of its newest', () => {
  const locked = new Map([['@uniweb/core', ['1.6.11', '1.6.12']]])
  const published = new Map([['@uniweb/core', ['1.6.11', '1.6.12', '1.6.13']]])
  assert.deepEqual(heldBack(locked, published), [{ name: '@uniweb/core', from: ['1.6.11', '1.6.12'], to: '1.6.13' }])
})

test('held back: nothing for a pre-release, nor for a package the registry did not answer for', () => {
  const locked = new Map([
    ['@uniweb/core', ['1.6.12']],
    ['@uniweb/schemas', ['1.9.0']],
  ])
  const published = new Map([['@uniweb/core', ['1.6.12', '1.6.13-beta.1']]])
  assert.deepEqual(heldBack(locked, published), [])
})

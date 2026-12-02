/**
 * Template downloads go to GitHub's file hosts, not to its REST API.
 *
 * The API allows 60 anonymous requests an hour per address, which a shared network
 * or a CI runner can spend — and `create` then failed with "rate limit exceeded".
 * An official template now downloads in ONE request, from the pinned release's
 * file URL; a `github:` template downloads from codeload unless GITHUB_TOKEN is set
 * (which a private repository needs, and which has its own, higher limit).
 *
 * fetch is stubbed: each test serves a real gzipped tarball and records every URL
 * requested, so "no API request" is asserted, not assumed.
 */

import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { createSync } from 'tar'
import { fetchOfficialTemplate, officialTemplateUrl } from '../src/templates/fetchers/release.js'
import { fetchGitHubTemplate, githubTarballRequest } from '../src/templates/fetchers/github.js'

const realFetch = globalThis.fetch
let requested
let cleanup

beforeEach(() => {
  requested = []
  cleanup = []
})

afterEach(() => {
  globalThis.fetch = realFetch
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

/** A .tar.gz holding `top/template.json`, as bytes, and in `top` each [path, target] of `links` as a
 * symbolic link (a path ending in / is a directory). */
function tarball(top, links = []) {
  const dir = mkdtempSync(join(tmpdir(), 'uniweb-tgz-'))
  cleanup.push(dir)
  mkdirSync(join(dir, top))
  writeFileSync(join(dir, top, 'template.json'), JSON.stringify({ name: 'Probe', format: 2 }))
  for (const [path, target] of links) {
    if (path.endsWith('/')) mkdirSync(join(dir, top, path), { recursive: true })
    else symlinkSync(target, join(dir, top, path))
  }
  const file = join(dir, 'out.tgz')
  createSync({ gzip: true, cwd: dir, file }, [top])
  return readFileSync(file)
}

/** A link a crafted archive holds: `x/y` goes up to its own folder, and `l` goes through it and up
 * twice more. Read as text, `x/y/../../outside.txt` stays in the folder, but `x/y` is a link, so
 * the system resolves `l` above it, which tar 7 wrote from 7.5.5 (GHSA-4pf9-5fpx-xmr6, GHSA-3wwj-8j6r-q339). */
const ESCAPING_CHAIN = [['x/'], ['x/y', '..'], ['l', 'x/y/../../outside.txt']]

/** Where a link really resolves, as the system does it: a part at a time from the link's real
 * folder, each link followed before the next part, so a `..` after a link applies to where it went. */
function realTarget(link) {
  const walk = (at, rel, depth) => {
    for (const part of rel.split('/').filter(Boolean)) {
      if (part === '.') continue
      if (part === '..') { at = dirname(at); continue }
      const next = join(at, part)
      let stat = null
      try { stat = lstatSync(next) } catch { /* a missing part: the path goes on through it */ }
      at = stat?.isSymbolicLink() && depth < 40 ? walk(readlinkSync(next).startsWith('/') ? '/' : at, readlinkSync(next), depth + 1) : next
    }
    return at
  }
  return walk(realpathSync(dirname(link)), readlinkSync(link), 0)
}

/** Every link under `root`, with where it really resolves when that is outside `root`. */
function linksOutside(root) {
  const real = realpathSync(root)
  const out = []
  const visit = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) {
        const to = realTarget(path)
        if (to !== real && !to.startsWith(real + sep)) out.push(`${relative(root, path)} → ${to}`)
      } else if (stat.isDirectory()) visit(path)
    }
  }
  visit(root)
  return out
}

/** Answer every request with `status` (and the bytes, when 200), recording its URL. */
function serve(status, bytes = null) {
  globalThis.fetch = async (url) => {
    requested.push(String(url))
    return new Response(status === 200 ? bytes : null, { status })
  }
}

test('an official template is one request, to its release file — never the API', async () => {
  serve(200, tarball('paste'))
  const got = await fetchOfficialTemplate('paste', { version: 'v0.18.6' })
  cleanup.push(got.baseTempDir)
  assert.deepEqual(requested, [
    'https://github.com/uniweb/templates/releases/download/v0.18.6/paste.tar.gz'
  ])
  assert.equal(officialTemplateUrl('paste', 'v0.18.6'), requested[0])
  assert.ok(existsSync(join(got.tempDir, 'template.json')))
  assert.equal(got.version, 'v0.18.6')
})

test('an official template leaves no link resolving outside its download', async () => {
  serve(200, tarball('paste', ESCAPING_CHAIN))
  const got = await fetchOfficialTemplate('paste', { version: 'v0.18.6' })
  cleanup.push(got.baseTempDir)
  assert.ok(existsSync(join(got.tempDir, 'template.json')))
  assert.deepEqual(linksOutside(got.baseTempDir), [])
})

test('a template the release lacks is a 404, said plainly', async () => {
  serve(404)
  await assert.rejects(
    fetchOfficialTemplate('nope', { version: 'v0.18.6' }),
    /Release v0\.18\.6 of uniweb\/templates has no template "nope"/
  )
  assert.equal(requested.length, 1)
})

test('github: without a token downloads from codeload, with no Authorization', () => {
  const { url, headers } = githubTarballRequest('acme', 'starter', 'HEAD', null)
  assert.equal(url, 'https://codeload.github.com/acme/starter/tar.gz/HEAD')
  assert.equal(headers.Authorization, undefined)
})

test('github: with GITHUB_TOKEN uses the API, which a private repository needs', () => {
  const { url, headers } = githubTarballRequest('acme', 'starter', 'v1.0.0', 'tok')
  assert.equal(url, 'https://api.github.com/repos/acme/starter/tarball/v1.0.0')
  assert.equal(headers.Authorization, 'Bearer tok')
})

test('github: a codeload archive extracts past its one top folder', async () => {
  const saved = process.env.GITHUB_TOKEN
  delete process.env.GITHUB_TOKEN
  try {
    serve(200, tarball('starter-main'))
    const got = await fetchGitHubTemplate('acme', 'starter', { ref: 'main' })
    cleanup.push(got.tempDir)
    assert.deepEqual(requested, ['https://codeload.github.com/acme/starter/tar.gz/main'])
    assert.ok(existsSync(join(got.tempDir, 'template.json')))
  } finally {
    if (saved !== undefined) process.env.GITHUB_TOKEN = saved
  }
})

test('github: a template leaves no link resolving outside its download', async () => {
  const saved = process.env.GITHUB_TOKEN
  delete process.env.GITHUB_TOKEN
  try {
    serve(200, tarball('starter-main', ESCAPING_CHAIN))
    const got = await fetchGitHubTemplate('acme', 'starter', { ref: 'main' })
    cleanup.push(got.tempDir)
    assert.ok(existsSync(join(got.tempDir, 'template.json')))
    assert.deepEqual(linksOutside(got.tempDir), [])
  } finally {
    if (saved !== undefined) process.env.GITHUB_TOKEN = saved
  }
})

test('github: a 404 without a token names the token a private repository needs', async () => {
  const saved = process.env.GITHUB_TOKEN
  delete process.env.GITHUB_TOKEN
  try {
    serve(404)
    await assert.rejects(
      fetchGitHubTemplate('acme', 'secret'),
      /Repository not found: acme\/secret — a private repository needs GITHUB_TOKEN/
    )
  } finally {
    if (saved !== undefined) process.env.GITHUB_TOKEN = saved
  }
})

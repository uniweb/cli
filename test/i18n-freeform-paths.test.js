/**
 * `uniweb i18n status --freeform`, `init-freeform`, `update-hash` and `prune --freeform` judge a
 * free-form translation by the paths the renderer reads it from — `@uniweb/build/i18n`'s
 * `freeformSourceIndex`, the index the build's own check uses — over the site's content as its
 * SOURCE says it, collected as `extract` collects it. No build needed.
 *
 * ⛔ Each derived one path per section — `page-ids/<id>/<section>.md` when the page has an
 * `id` — where the renderer also reads `pages/<route>/<section>.md`. So on a page with an
 * `id`, a route-addressed translation the page renders was "orphaned" to `status`,
 * unknown to `update-hash`, and DELETED by `prune --freeform`, along with every record
 * translation (`records/…`), which no check over site content can see.
 *
 * ⛔ And until 2026-10-17 they read `dist/site-content.json`. A prerendered build that splits
 * its content rewrites that file without page sections, so `status` compared no page
 * translation and counted each one up to date, `update-hash --all-stale` found nothing and
 * `init-freeform` found no section; and a build leaves out `hidden:` pages, so `prune
 * --freeform` deleted their translations.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { computeSourceHash } from '@uniweb/build/i18n'
import { markdownToProseMirror } from '@uniweb/content-reader'

const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src/index.js')

function run(args) {
  try {
    return { code: 0, out: execFileSync('node', [CLI, ...args], { encoding: 'utf8', stdio: 'pipe' }) }
  } catch (err) {
    return { code: err.status ?? 1, out: err.stdout || '', err: err.stderr || '' }
  }
}

const doc = (text) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
const STORY = doc('Our story')

// What a prerendered build that splits its content leaves in `dist/site-content.json`: its
// pages, without their sections (`build/src/prerender.js`).
const SPLIT = {
  config: { name: 't' },
  pages: [
    { route: '/', title: 'Home' },
    { route: '/about', id: 'ae274cc8', title: 'About' },
  ],
}
// What a build leaves there for a site with a `hidden:` page: every page but that one.
const BUILT = {
  config: { name: 't' },
  pages: [{ route: '/about', id: 'ae274cc8', title: 'About', sections: [{ id: 'story', stableId: 'story', content: STORY }] }],
}

/**
 * A site whose `/about` page has an `id`, with three registered Spanish free-form
 * translations: the route-addressed one the page renders, a record's, and one for a
 * section that does not exist. `draft` adds a `hidden:` page and a `hidden:` section, each
 * with a translation of its own; `dist` writes what a build left behind.
 */
function site({ storyHash = computeSourceHash(STORY), draft = false, dist = null, nested = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'i18n-freeform-paths-'))
  const w = (rel, body) => {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), typeof body === 'string' ? body : JSON.stringify(body, null, 2))
  }
  w('site.yml', 'name: t\nlanguages: [en, es]\nindex: home\n')
  w('pages/home/page.yml', 'title: Home\n')
  // An icon, so the collector reports on stdout — which `--json` must keep off its output.
  w('pages/home/hero.md', '# Hello\n\n![](lu-house)\n')
  w('pages/about/page.yml', `id: ae274cc8\ntitle: About\n${nested ? 'nest:\n  story: [detail]\n' : ''}`)
  if (nested) w('pages/about/@detail.md', 'In detail\n')
  w('pages/about/story.md', 'Our story\n')
  w('pages/about/intro.md', 'Welcome aboard\n')
  w('locales/freeform/es/pages/about/story.md', 'Nuestra historia\n')
  w('locales/freeform/es/records/article/hello.md', 'Hola\n')
  w('locales/freeform/es/pages/about/gone.md', 'Ya no\n')
  const manifest = {
    'pages/about/story.md': { hash: storyHash, recorded: '2025-01-28' },
    'records/article/hello.md': { hash: 'aaaaaaaa', recorded: '2025-01-28' },
    'pages/about/gone.md': { hash: 'bbbbbbbb', recorded: '2025-01-28' },
  }
  if (draft) {
    w('pages/draft/page.yml', 'title: Draft\nhidden: true\n')
    w('pages/draft/teaser.md', 'Coming soon\n')
    w('locales/freeform/es/pages/draft/teaser.md', 'Muy pronto\n')
    manifest['pages/draft/teaser.md'] = { hash: computeSourceHash(doc('Coming soon')), recorded: '2025-01-28' }
    w('pages/about/secret.md', '---\nhidden: true\n---\n\nNot yet\n')
    w('locales/freeform/es/pages/about/secret.md', 'Todavía no\n')
    manifest['pages/about/secret.md'] = { hash: computeSourceHash(doc('Not yet')), recorded: '2025-01-28' }
  }
  w('locales/freeform/es/.manifest.json', manifest)
  if (dist) w('dist/site-content.json', dist)
  return root
}
const manifestOf = (root) => JSON.parse(readFileSync(join(root, 'locales/freeform/es/.manifest.json'), 'utf8'))

function withSite(options, fn) {
  const root = site(options)
  try {
    fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ⛔ It stopped at "No manifest found" until `extract` had run (2026-12-20), though it reads no strings: no site
// in this file has `locales/manifest.json` but where a test writes it.
test('⭐ status --freeform: the route-addressed translation is up to date, the record’s is not checked — no build and no extract needed', () =>
  withSite({}, (root) => {
    const { code, out, err } = run(['i18n', 'status', 'es', '--freeform', '--json', '--target', root])
    assert.equal(code, 0, err)
    // JSON alone: the collector's report goes to stderr
    const { es } = JSON.parse(out).locales
    assert.deepEqual(es.orphaned.map((o) => o.path), ['pages/about/gone.md'])
    assert.deepEqual(es.stale, [])
    assert.equal(es.total, 3)
    assert.equal(es.upToDate, 1)
    // ⛔ Nothing compares a record's translation with its record, so it is not called up to date.
    assert.deepEqual(es.notChecked, [{ path: 'records/article/hello.md' }])
  }))

test('⭐ status --freeform on a prerendered site compares every page translation with its source', () =>
  withSite({ storyHash: 'deadbeef', dist: SPLIT }, (root) => {
    const { code, out, err } = run(['i18n', 'status', 'es', '--freeform', '--json', '--target', root])
    assert.equal(code, 0, err)
    const { es } = JSON.parse(out).locales
    assert.deepEqual(es.stale.map((s) => s.path), ['pages/about/story.md'])
    assert.equal(es.upToDate, 0)
  }))

test('status --freeform says what it did not check, in its summary', () =>
  withSite({}, (root) => {
    const { code, out, err } = run(['i18n', 'status', 'es', '--freeform', '--target', root])
    assert.equal(code, 0, err)
    assert.match(out, /Not checked \(no source to compare with\)/)
    assert.match(out, /records\/article\/hello\.md/)
    assert.match(out, /1 up to date, 0 stale, 1 orphaned, 1 not checked/)
  }))

// ⛔ A homepage section's translation kept under the homepage's directory was read by no page, and
// `status` listed it as having no source to compare with (2026-12-20). Its page reads it at its route,
// `/`, directly under `pages/`.
test('⭐ status --freeform names a translation no page reads, with where its page reads it', () =>
  withSite({}, (root) => {
    mkdirSync(join(root, 'locales/freeform/es/pages/home'), { recursive: true })
    writeFileSync(join(root, 'locales/freeform/es/pages/home/hero.md'), 'Hola\n')
    writeFileSync(join(root, 'locales/freeform/es/pages/about/nowhere.md'), 'Nada\n')
    const json = run(['i18n', 'status', 'es', '--freeform', '--json', '--target', root])
    assert.equal(json.code, 0, json.err)
    const { es } = JSON.parse(json.out).locales
    assert.deepEqual(es.notRead, [
      { path: 'pages/about/nowhere.md', readAt: null },
      { path: 'pages/home/hero.md', readAt: 'pages/hero.md' },
    ])
    assert.deepEqual(es.notChecked, [{ path: 'records/article/hello.md' }])
    assert.equal(es.upToDate, 1)
    const text = run(['i18n', 'status', 'es', '--freeform', '--target', root])
    assert.equal(text.code, 0, text.err)
    assert.match(text.out, /pages\/home\/hero\.md → move it to pages\/hero\.md/)
    assert.match(text.out, /1 up to date, 0 stale, 1 orphaned, 2 read by no page, 1 not checked/)
    // …and `prune --freeform` leaves both: neither is a translation whose section went away.
    const prune = run(['i18n', 'prune', '--freeform', '--target', root])
    assert.equal(prune.code, 0, prune.err)
    assert.ok(existsSync(join(root, 'locales/freeform/es/pages/home/hero.md')))
    assert.ok(existsSync(join(root, 'locales/freeform/es/pages/about/nowhere.md')))
  }))

test('⭐ init-freeform starts a homepage section’s translation as `pages`, and names it for a path under its directory', () =>
  withSite({}, (root) => {
    const home = run(['i18n', 'init-freeform', 'es', 'pages', 'hero', '--target', root])
    assert.equal(home.code, 0, `${home.out}${home.err}`)
    assert.match(readFileSync(join(root, 'locales/freeform/es/pages/hero.md'), 'utf8'), /# Hello/)
    const byDirectory = run(['i18n', 'init-freeform', 'es', 'pages/home', 'hero', '--target', root])
    assert.equal(byDirectory.code, 1)
    assert.match(`${byDirectory.out}${byDirectory.err}`, /its page reads it at pages\/hero\.md/)
    assert.match(`${byDirectory.out}${byDirectory.err}`, /uniweb i18n init-freeform es pages hero/)
    assert.ok(!existsSync(join(root, 'locales/freeform/es/pages/home/hero.md')))
  }))

test('prune --freeform --dry-run lists only the true orphan, and deletes nothing', () =>
  withSite({}, (root) => {
    const { code, out, err } = run(['i18n', 'prune', '--freeform', '--dry-run', '--target', root])
    assert.equal(code, 0, err)
    assert.match(out, /pages\/about\/gone\.md/)
    assert.doesNotMatch(out, /pages\/about\/story\.md/)
    assert.doesNotMatch(out, /records\/article\/hello\.md/)
    assert.match(out, /Would remove 1 orphaned translation/)
    for (const rel of ['pages/about/story.md', 'records/article/hello.md', 'pages/about/gone.md']) {
      assert.ok(existsSync(join(root, 'locales/freeform/es', rel)), `${rel} must still exist`)
    }
  }))

test('prune --freeform keeps the route-addressed and the record translation, and removes the orphan', () =>
  withSite({}, (root) => {
    const { code, err } = run(['i18n', 'prune', '--freeform', '--target', root])
    assert.equal(code, 0, err)
    assert.ok(existsSync(join(root, 'locales/freeform/es/pages/about/story.md')))
    assert.ok(existsSync(join(root, 'locales/freeform/es/records/article/hello.md')))
    assert.ok(!existsSync(join(root, 'locales/freeform/es/pages/about/gone.md')))
    assert.deepEqual(Object.keys(manifestOf(root)).sort(), ['pages/about/story.md', 'records/article/hello.md'])
  }))

test('⭐ prune --freeform keeps the translation of a `hidden:` page or section, which a build leaves out', () =>
  withSite({ draft: true, dist: BUILT }, (root) => {
    const { code, err } = run(['i18n', 'prune', '--freeform', '--target', root])
    assert.equal(code, 0, err)
    for (const rel of ['pages/draft/teaser.md', 'pages/about/secret.md']) {
      assert.ok(existsSync(join(root, 'locales/freeform/es', rel)), `${rel} must still exist`)
      assert.ok(manifestOf(root)[rel], `${rel} must stay in the manifest`)
    }
    // CONTROL — the orphan beside them is removed
    assert.ok(!existsSync(join(root, 'locales/freeform/es/pages/about/gone.md')))
  }))

test('update-hash finds the source of a route-addressed translation on a page with an id', () =>
  withSite({ storyHash: 'deadbeef' }, (root) => {
    const one = run(['i18n', 'update-hash', 'es', 'pages/about', 'story', '--target', root])
    assert.equal(one.code, 0, `${one.out}${one.err}`)
    assert.equal(manifestOf(root)['pages/about/story.md'].hash, computeSourceHash(STORY))
  }))

test('⭐ update-hash --all-stale updates a stale route-addressed translation on a prerendered site', () =>
  withSite({ storyHash: 'deadbeef', dist: SPLIT }, (root) => {
    const { code, out, err } = run(['i18n', 'update-hash', 'es', '--all-stale', '--target', root])
    assert.equal(code, 0, err)
    assert.match(out, /Updated hash: pages\/about\/story\.md/)
    assert.equal(manifestOf(root)['pages/about/story.md'].hash, computeSourceHash(STORY))
    // CONTROL — what it cannot judge keeps its recorded hash
    assert.equal(manifestOf(root)['records/article/hello.md'].hash, 'aaaaaaaa')
  }))

test('⭐ init-freeform finds a page’s section on a prerendered site', () =>
  withSite({ dist: SPLIT }, (root) => {
    const { code, out, err } = run(['i18n', 'init-freeform', 'es', 'pages/about', 'intro', '--target', root])
    assert.equal(code, 0, `${out}${err}`)
    assert.equal(readFileSync(join(root, 'locales/freeform/es/pages/about/intro.md'), 'utf8').trim(), 'Welcome aboard')
    assert.equal(manifestOf(root)['pages/about/intro.md'].hash, computeSourceHash(doc('Welcome aboard')))
  }))

// ⛔ IT LOOKED ONLY AT A PAGE'S OWN SECTIONS, where the build applies a free-form translation to a
// nested one too: a section in a column of Columns, written in an `@` file, was "not found".
test('⭐ init-freeform finds a section nested in another', () =>
  withSite({ nested: true }, (root) => {
    const { code, out, err } = run(['i18n', 'init-freeform', 'es', 'pages/about', 'detail', '--target', root])
    assert.equal(code, 0, `${out}${err}`)
    assert.equal(readFileSync(join(root, 'locales/freeform/es/pages/about/detail.md'), 'utf8').trim(), 'In detail')
    assert.equal(manifestOf(root)['pages/about/detail.md'].hash, computeSourceHash(doc('In detail')))
  }))

// ⛔ A PARAMETRIC PAGE WAS FOUND ONLY AS `pages/blog/:slug`, its route as written: a directory no
// page has, which Windows cannot create. Its translations sit under its directory's name, as the
// build reads them (`freeformPathsFor`, 2026-12-09).
test('⭐ init-freeform finds a parametric page’s section by its directory’s name', () =>
  withSite({}, (root) => {
    const w = (rel, body) => {
      mkdirSync(join(root, rel, '..'), { recursive: true })
      writeFileSync(join(root, rel), body)
    }
    w('pages/blog/page.yml', 'title: Blog\n')
    w('pages/blog/[slug]/page.yml', 'title: Post\n')
    w('pages/blog/[slug]/article.md', 'The article\n')
    const { code, out, err } = run(['i18n', 'init-freeform', 'es', 'pages/blog/[slug]', 'article', '--target', root])
    assert.equal(code, 0, `${out}${err}`)
    assert.equal(readFileSync(join(root, 'locales/freeform/es/pages/blog/[slug]/article.md'), 'utf8').trim(), 'The article')
    assert.equal(manifestOf(root)['pages/blog/[slug]/article.md'].hash, computeSourceHash(doc('The article')))
  }))

const plain = (out) => out.replace(/\x1b\[[0-9;]*m/g, '')
const write = (root, rel, body) => {
  mkdirSync(join(root, rel, '..'), { recursive: true })
  writeFileSync(join(root, rel), body)
}

// ⛔ IT KEPT THE TEXT OF HEADINGS, PARAGRAPHS AND LISTS, and dropped the rest with nothing said: the
// translation began without the section's links, images, emphasis, dividers and data (2026-12-19).
test('⭐ init-freeform copies a section whole', () =>
  withSite({}, (root) => {
    const body = [
      '---',
      '# One',
      '**Bold** words and [a link](/about).',
      '![A house](lu-house)',
      '![Plan](./plan.png){width=200}',
      '---',
      '# Two',
      '| A | B |\n| --- | --- |\n| 1 | 2 |',
      '```yaml:labels\nall: All\n```',
    ].join('\n\n')
    write(root, 'pages/about/cards.md', `---\ntype: Cards\n---\n\n${body}\n`)
    write(root, 'pages/about/plan.png', '')
    const { code, out, err } = run(['i18n', 'init-freeform', 'es', 'pages/about', 'cards', '--target', root])
    assert.equal(code, 0, `${out}${err}`)
    assert.equal(readFileSync(join(root, 'locales/freeform/es/pages/about/cards.md'), 'utf8'), `${body}\n`)
  }))

// ⛔ IT FOUND NO RECORD: it looked for the body in a query's compiled list, which holds briefs, so the
// command the docs give answered "Source content not found" for every one (2026-12-19).
test('⭐ init-freeform starts a record’s translation from the record’s own file', () =>
  withSite({}, (root) => {
    const body = '## Opening\n\n**Bold** words, [a link](/about).\n'
    // A draft, which no build compiles, and no query covers it either.
    write(root, 'records/article/opening.md', `---\ntitle: Opening\ndraft: true\n---\n\n${body}`)
    const { code, out, err } = run(['i18n', 'init-freeform', 'es', 'records/article', 'opening', '--target', root])
    assert.equal(code, 0, `${out}${err}`)
    assert.equal(readFileSync(join(root, 'locales/freeform/es/records/article/opening.md'), 'utf8'), body)
    assert.equal(manifestOf(root)['records/article/opening.md'].hash, computeSourceHash(markdownToProseMirror(body)))
  }))

test('init-freeform reads the body of a YAML record from the field its schema has for one', () =>
  withSite({}, (root) => {
    write(root, 'records/std/article/opening.yml', 'brief:\n  title: Opening\nbody:\n  content: |\n    The **body**.\n')
    const { code, out, err } = run(['i18n', 'init-freeform', 'es', 'records/std/article', 'opening', '--target', root])
    assert.equal(code, 0, `${out}${err}`)
    assert.equal(readFileSync(join(root, 'locales/freeform/es/records/std/article/opening.md'), 'utf8'), 'The **body**.\n')
  }))

test('init-freeform says a record has no body, and where its other text is translated; or that there is no such record', () =>
  withSite({}, (root) => {
    write(root, 'records/article/bare.md', '---\ntitle: Bare\n---\n')
    const bare = run(['i18n', 'init-freeform', 'es', 'records/article', 'bare', '--target', root])
    assert.equal(bare.code, 1)
    assert.match(plain(`${bare.out}${bare.err}`), /records\/article\/bare has no body to translate/)
    assert.match(plain(`${bare.out}${bare.err}`), /locales\/records\/es\.json/)
    const gone = run(['i18n', 'init-freeform', 'es', 'records/article', 'gone', '--target', root])
    assert.equal(gone.code, 1)
    assert.match(plain(`${gone.out}${gone.err}`), /Source content not found for: records\/article\/gone/)
    for (const name of ['bare', 'gone']) assert.ok(!existsSync(join(root, `locales/freeform/es/records/article/${name}.md`)))
  }))

// ⛔ NOTHING COMPARED THEM: `status` listed a record's translation as not checked whatever its record
// said, and `update-hash`, which `init-freeform` sends people to, found no source for one (2026-12-19).
test('⭐ a record’s translation is judged by its record’s body, and update-hash takes it', () =>
  withSite({}, (root) => {
    const freeform = () => {
      const { code, out, err } = run(['i18n', 'status', 'es', '--freeform', '--json', '--target', root])
      assert.equal(code, 0, err)
      const { es } = JSON.parse(out).locales
      return { upToDate: es.upToDate, stale: es.stale.map((s) => s.path), notChecked: es.notChecked.map((s) => s.path) }
    }
    const record = 'records/article/hello.md'
    write(root, record, '---\ntitle: Hello\n---\n\nThe first words.\n')
    assert.deepEqual(freeform(), { upToDate: 1, stale: [record], notChecked: [] })

    const one = run(['i18n', 'update-hash', 'es', 'records/article', 'hello', '--target', root])
    assert.equal(one.code, 0, `${one.out}${one.err}`)
    assert.deepEqual(freeform(), { upToDate: 2, stale: [], notChecked: [] })

    // Its other text is translated with the strings, so a new title leaves the body's translation current.
    write(root, record, '---\ntitle: Hello again\n---\n\nThe first words.\n')
    assert.deepEqual(freeform().stale, [])
    write(root, record, '---\ntitle: Hello again\n---\n\nOther words.\n')
    assert.deepEqual(freeform().stale, [record])
    const all = run(['i18n', 'update-hash', 'es', '--all-stale', '--target', root])
    assert.equal(all.code, 0, `${all.out}${all.err}`)
    assert.deepEqual(freeform(), { upToDate: 2, stale: [], notChecked: [] })
  }))

// What `uniweb i18n extract` writes, the strings translated one by one. Only plain `status` counts them.
const extracted = (root) => write(root, 'locales/manifest.json', JSON.stringify({ version: '1.0', units: {} }))

// ⛔ PLAIN `status` COUNTED ONLY THE STRINGS. It said 100% over a free-form translation gone
// stale, and the hint that sends people to it says it lists what is left (2026-10-27).
test('⭐ status sums up the free-form translations: what is stale, what is orphaned', () =>
  withSite({ storyHash: 'deadbeef' }, (root) => {
    extracted(root)
    const { code, out, err } = run(['i18n', 'status', '--target', root])
    assert.equal(code, 0, err)
    assert.match(
      plain(out),
      /Free-form translations:\n {2}es: 3 translations — 1 stale: pages\/about\/story\.md; 1 orphaned: pages\/about\/gone\.md; 1 not checked\n/
    )
    assert.match(plain(out), /Run 'uniweb i18n status --freeform' to see each one/)
  }))

test('status --json carries them as `freeform`', () =>
  withSite({ storyHash: 'deadbeef' }, (root) => {
    extracted(root)
    const { code, out, err } = run(['i18n', 'status', '--json', '--target', root])
    assert.equal(code, 0, err)
    const { freeform } = JSON.parse(out)
    assert.deepEqual(freeform.es.stale.map((s) => s.path), ['pages/about/story.md'])
    assert.deepEqual(freeform.es.orphaned.map((o) => o.path), ['pages/about/gone.md'])
  }))

// ⛔ A SECTION TRANSLATED WHOLE COUNTED ITS STRINGS AS MISSING, where its free-form translation
// shows in their place: `status` overstated what was left, and `--missing --json` sent a
// translator to strings no page shows (2026-12-07).
test('⭐ status and --missing leave out the strings of a section translated whole', () =>
  withSite({}, (root) => {
    const units = {
      aaaaaaaa: { source: 'Our story', field: 'p', contexts: [{ page: '/about', section: 'story' }] },
      bbbbbbbb: { source: 'Welcome aboard', field: 'p', contexts: [{ page: '/about', section: 'intro' }] },
    }
    writeFileSync(join(root, 'locales/manifest.json'), JSON.stringify({ version: '1.0', units }))
    writeFileSync(join(root, 'locales/es.json'), '{}\n')

    const status = run(['i18n', 'status', 'es', '--json', '--target', root])
    assert.equal(status.code, 0, status.err)
    assert.deepEqual(
      (({ missing, replaced, total }) => ({ missing, replaced, total }))(JSON.parse(status.out).locales.es),
      { missing: 1, replaced: 1, total: 1 }
    )

    const missing = run(['i18n', 'status', 'es', '--missing', '--json', '--target', root])
    assert.equal(missing.code, 0, missing.err)
    assert.deepEqual(JSON.parse(missing.out).missing.map((m) => m.hash), ['bbbbbbbb'])
  }))

test('control: a site with no free-form translations says nothing of them', () =>
  withSite({}, (root) => {
    rmSync(join(root, 'locales/freeform'), { recursive: true, force: true })
    extracted(root)
    const { code, out, err } = run(['i18n', 'status', '--target', root])
    assert.equal(code, 0, err)
    assert.doesNotMatch(plain(out), /Free-form/)
    assert.equal(JSON.parse(run(['i18n', 'status', '--json', '--target', root]).out).freeform, undefined)
  }))

/**
 * ⭐ WHAT A SITE'S OWNER DOES IN THE APP STANDS HOWEVER OFTEN A DEVELOPER PUSHES BEFORE CATCHING UP.
 *
 * Only a pull takes the app's changes into the files. A push's answer shows them too, since it carries the
 * whole site as the backend now holds it, and a copy that recorded that as its own forgot what its files
 * still lacked: the next push then sent the files over it.
 *
 * ⛔ Until 2026-12-28, for a developer who pushed or published TWICE without a pull (each measured with the
 * released CLI, on a local backend, exit 0 and nothing said):
 *
 *   - a page, a section, a layout section or a query the owner had deleted came back, since 2026-11-13:
 *     the first push's answer no longer held it, so its `$uuid` and its version were dropped, and the second
 *     sent the files' copy as something new;
 *   - a page set as a draft was public again, and an option set on a section whose file has none was gone:
 *     a unit was compared on the keys its file sends, so the site's version was banked as the files' own.
 *
 * So those cases push twice. One push proves nothing: both faults were in what the first left behind.
 *
 * ⛔ And the everyday way, a pull and then a push (`uniweb sync`), brought back what the pull had left in the
 * files, until the same day: the last of anything (a page's last section, the last page below another, the
 * whole layout, a query), and whatever the owner had cleared for the whole site.
 *
 * The backend is `helpers/synced-site.js`'s, which keeps the rule of the real one, row by row.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { commitAll, git, syncedSite, w } from './helpers/synced-site.js'

// The type its query asks for, as the registry answers it.
const MODEL = {
  name: '@acme/article',
  sections: { article: { brief: true, fields: { title: { type: 'string', localized: true }, body: { type: 'text', format: 'markdown', localized: true } } } }
}
const answers = (url) =>
  url.includes('/dev/registry/data-schemas/acme/article')
    ? new Response(JSON.stringify(MODEL), { status: 200, headers: { 'content-type': 'application/json' } })
    : undefined

const SITE_YML = [
  'name: S',
  "foundation: '@acme/base@1.0.0'",
  'index: home',
  'pages: [home, about, contact]',
  'services:',
  '  search: true',
  '  records: true',
  ''
].join('\n')

/** Three pages, a layout and two services, in step with the backend. */
async function synced({ siteYml = SITE_YML, ...more } = {}) {
  const site = await syncedSite({ siteYml, backend: { answers }, ...more })
  const twice = async () => {
    const pushes = []
    for (let i = 0; i < 2; i++) {
      const r = await site.editAndPush()
      assert.equal(r.exitCode, 0, r.output)
      pushes.push(r.output)
    }
    assert.match(JSON.stringify(site.be.section('home', 'intro')), /Line 2/, 'control: the developer’s own edits landed')
    return pushes
  }
  return { ...site, twice }
}

// ─── what the owner did stands, twice, is said, and a pull takes it ──────────

test('⭐ a page deleted in the app stays deleted through two pushes, and the next pull takes it out of the files', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, has, run, push } = await synced()
  be.remove(be.page('contact'))
  const said = await twice()
  assert.deepEqual(be.pages(), ['home', 'about'])
  for (const output of said) assert.match(output, /Removed on the backend by someone else, still in your files: .*pages\/contact\/page\.yml/)

  await did(pull)
  assert.equal(has('pages/contact'), false, 'the page left the files')
  assert.equal(has('pages/about/page.yml'), true)
  assert.match((await run(push)).output, /Nothing to push/)
  assert.deepEqual(be.pages(), ['home', 'about'])
})

test('⭐ a section and a layout section deleted in the app stay deleted through two pushes', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, has } = await synced()
  be.remove({ list: be.page('about').item.page_sections, item: be.section('about', 'more') })
  be.remove({ list: be.state.doc.layout_sections, item: be.state.doc.layout_sections.find((s) => s.type === 'Footer') })
  const said = await twice()
  assert.deepEqual(be.sections('about'), ['intro'])
  assert.deepEqual(be.state.doc.layout_sections.map((s) => s.type), ['Header'])
  for (const output of said) assert.match(output, /Removed on the backend by someone else, still in your files: layout\/footer\.md, pages\/about\/more\.md/)
  await did(pull)
  assert.equal(has('pages/about/more.md'), false)
  assert.equal(has('layout/footer.md'), false)
})

test('⭐ a page set as a draft in the app stays one through two pushes, and a pull writes it', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, read } = await synced()
  be.page('about').item.hidden = true
  const said = await twice()
  assert.equal(be.page('about').item.hidden, true, 'visitors still do not see it')
  for (const output of said) assert.match(output, /Changed on the backend by someone else, not in your files yet: pages\/about\/page\.yml/)
  await did(pull)
  assert.match(read('pages/about/page.yml'), /hidden: true/)
})

test('⭐ an option set in the app on a section whose file has none stays through two pushes', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, read } = await synced()
  assert.equal(be.section('about', 'more').params, undefined, 'control: its file sends no options')
  be.section('about', 'more').params = { layout: 'wide' }
  const said = await twice()
  assert.deepEqual(be.section('about', 'more').params, { layout: 'wide' })
  for (const output of said) assert.match(output, /Changed on the backend by someone else, not in your files yet: pages\/about\/more\.md/)
  await did(pull)
  assert.match(read('pages/about/more.md'), /layout: wide/)
})

const QUERIES = "queries:\n  # what the blog shows\n  articles:\n    schema: '@/article'\n"

test('⭐ a query deleted in the app stays deleted through two pushes, and a pull takes it out of `site.yml`', { timeout: 120_000 }, async () => {
  const { be, did, pull, twice, read, editAndPush } = await synced({ siteYml: SITE_YML + QUERIES })
  assert.deepEqual(be.named('queries'), ['articles'], 'control: the site had it')
  be.remove(be.row('queries', 'articles'))
  await twice()
  assert.deepEqual(be.named('queries'), [])
  await did(pull)
  assert.doesNotMatch(read('site.yml'), /queries|articles/)
  assert.match(read('site.yml'), /services:/, 'the rest of the file stays')
  // ⛔ The site's only query kept its `$uuid` here, so this push was refused, with advice to pull.
  assert.equal((await editAndPush()).exitCode, 0)
  assert.deepEqual(be.named('queries'), [])
})

// ─── and so does the everyday way, a pull and then a push ────────────────────

test('⭐ the last of anything deleted in the app leaves the files with the next pull, and the push after it brings none back', { timeout: 120_000 }, async () => {
  const { be, did, pull, has, editAndPush } = await synced({
    files: { 'pages/about/team/page.yml': 'title: team\n', 'pages/about/team/people.md': '---\ntype: Section\n---\n\n# Team\n' }
  })
  const about = be.page('about').item
  assert.equal(about.$children.length, 1, 'control: one page below it')
  about.$children = []
  be.page('contact').item.page_sections = []
  be.state.doc.layout_sections = []

  await did(pull)
  for (const rel of ['pages/about/team', 'pages/contact/intro.md', 'pages/contact/more.md', 'layout/header.md', 'layout/footer.md']) assert.equal(has(rel), false, rel)
  for (const rel of ['pages/about/intro.md', 'pages/contact/page.yml']) assert.equal(has(rel), true, rel)

  assert.equal((await editAndPush()).exitCode, 0)
  assert.match(JSON.stringify(be.section('home', 'intro')), /Line 1/, 'control: the developer’s own edit landed')
  assert.deepEqual(be.pages(), ['home', 'about', 'contact'])
  assert.deepEqual([be.page('about').item.$children ?? [], be.page('contact').item.page_sections ?? [], be.state.doc.layout_sections ?? []], [[], [], []])
})

test('⭐ what the owner clears for the whole site leaves the files with the next pull, and stays cleared', { timeout: 120_000 }, async () => {
  const { be, did, pull, read, editAndPush } = await synced({
    siteYml: SITE_YML + 'description: Boats\nfavicon: https://a.test/i.svg\ntags: [boats, sea]\nkeywords: [harbour]\nbuild:\n  prerender: true\nplaceholders:\n  phone: 555-0100\n  currency: CAD\n',
    files: { 'theme.yml': '# Colours\ncolors:\n  primary: "#123456"\n  neutral: slate\n' }
  })
  const { info, settings } = be.state.doc
  for (const key of ['description', 'favicon', 'tags']) { assert.ok(info[key], `control: the site had ${key}`); delete info[key] }
  delete settings.keywords
  delete settings.placeholders.phone
  delete settings.theme.colors.primary

  await did(pull)
  assert.doesNotMatch(read('site.yml'), /description|favicon|tags|keywords|phone/)
  assert.match(read('site.yml'), /build:\n {2}prerender: true\nplaceholders:\n {2}currency: CAD/)
  assert.equal(read('theme.yml'), '# Colours\ncolors:\n  neutral: slate\n')

  assert.equal((await editAndPush()).exitCode, 0)
  assert.deepEqual(['description', 'favicon', 'tags'].filter((key) => key in be.state.doc.info), [])
  assert.deepEqual(be.state.doc.settings.placeholders, { currency: 'CAD' })
  assert.deepEqual(be.state.doc.settings.theme, { colors: { neutral: 'slate' } })
  assert.equal('keywords' in be.state.doc.settings, false)
})

// ─── and the developer's own work is still theirs ────────────────────────────

test('CONTROL — with nothing done in the app, each push lands and says nothing of anyone else', { timeout: 120_000 }, async () => {
  const { be, twice } = await synced()
  for (const output of await twice()) assert.doesNotMatch(output, /by someone else/)
  assert.deepEqual(be.pages(), ['home', 'about', 'contact'])
})

test('CONTROL — a page the DEVELOPER deletes is deleted, and one they make at its path later is new', { timeout: 120_000 }, async () => {
  const { repo, site, be, did, push } = await synced()
  const before = be.page('contact').item.$uuid
  git(repo, 'rm', '-rq', 'site/pages/contact')
  writeFileSync(join(site, 'site.yml'), SITE_YML.replace(', contact]', ']'))
  commitAll(repo, 'no contact page')
  const gone = await did(push)
  assert.doesNotMatch(gone.output, /by someone else/)
  assert.deepEqual(be.pages(), ['home', 'about'])
  w(repo, 'site/pages/contact/page.yml', 'title: Reach us\n')
  w(repo, 'site/pages/contact/form.md', '---\ntype: Section\n---\n\n# Write to us\n')
  commitAll(repo, 'a new one')
  await did(push)
  assert.deepEqual(be.pages().sort(), ['about', 'contact', 'home'])
  assert.notEqual(be.page('contact').item.$uuid, before)
})

test('⭐ a developer who edits what the owner deleted is refused, told it was removed there, and keeps the owner’s deletion', { timeout: 120_000 }, async () => {
  const { be, editAndPush } = await synced()
  be.remove(be.page('contact'))
  await editAndPush()
  const refused = await editAndPush('pages/contact/intro.md')
  assert.equal(refused.exitCode, 1, refused.output)
  assert.match(refused.output, /Removed upstream, and changed by you: pages\/contact\/intro\.md/)
  assert.doesNotMatch(refused.output, /Added by you/, 'nobody here added it')
  assert.deepEqual(be.pages(), ['home', 'about'])
})

test('⭐ a developer who edits the page an owner set as a draft is refused, on the second push too', { timeout: 120_000 }, async () => {
  const { be, editAndPush, repo, site, run, push } = await synced()
  be.page('about').item.hidden = true
  await editAndPush()
  writeFileSync(join(site, 'pages/about/page.yml'), readFileSync(join(site, 'pages/about/page.yml'), 'utf8').replace('title: about', 'title: About us'))
  commitAll(repo, 'retitle')
  const refused = await run(push)
  assert.equal(refused.exitCode, 1, refused.output)
  assert.match(refused.output, /Changed on both sides: pages\/about\/page\.yml/)
  assert.equal(be.page('about').item.hidden, true)
})

test('⭐ a page renamed in the app is still this copy’s page: its section edited here, twice, lands both times', { timeout: 120_000 }, async () => {
  const { be, did, pull, push, editAndPush, has } = await synced()
  const { item } = be.page('contact')
  item.slug = { en: 'reach-us' }
  // Paired by path, its sections read as gone there and new, their versions were lost, and the second push was refused.
  for (let i = 0; i < 2; i++) {
    const r = await editAndPush('pages/contact/intro.md')
    assert.equal(r.exitCode, 0, r.output)
    assert.match(r.output, /Changed on the backend by someone else, not in your files yet: pages\/contact\/page\.yml/)
    assert.doesNotMatch(r.output, /Removed on the backend/)
  }
  assert.match(JSON.stringify(be.section('reach-us', 'intro')), /Line 1[\s\S]*Line 2/)
  await did(pull)
  assert.equal(has('pages/reach-us/intro.md') && !has('pages/contact'), true)
  assert.match((await did(push)).output, /Nothing to push/)
})

// ─── and what a push adds by itself is nobody else's ─────────────────────────
// ⛔ Until 2026-12-29 the first push after the pull said this section had been "Changed on the backend by someone
// else", and the developer's first edit of it was refused as changed on both sides.

test('⭐ a section pasted in the app, once pulled, is the developer’s to edit: no push says someone else changed it', { timeout: 120_000 }, async () => {
  const { be, did, pull, editAndPush, read } = await synced()
  const words = { en: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Pasted in the app.' }] }] } }
  be.page('contact').item.page_sections.push({ $uuid: '0192f00a-0000-7000-8000-00000000beef', type: 'Quote', content: words })
  await did(pull)
  assert.match(read('pages/contact/quote.md'), /Pasted in the app\./)
  for (const file of ['pages/home/intro.md', 'pages/contact/quote.md', 'pages/contact/quote.md']) {
    const { exitCode, output } = await editAndPush(file)
    assert.equal(exitCode, 0, output)
    assert.doesNotMatch(output, /by someone else/)
  }
  assert.match(JSON.stringify(be.page('contact').item.page_sections.at(-1)), /Pasted in the app\..*Line 2.*Line 3/)
})

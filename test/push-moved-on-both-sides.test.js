/**
 * WHERE THE DEVELOPER MOVES SOMETHING TOO. Their own move lands. Where both people rearranged one list, or no
 * result could give each what they did, the push stops in the developer's terminal, says which, and writes
 * nothing; the site's owner never hears of it [Diego, 2026-12-28].
 *
 * What the owner moves while the developer moves nothing is `push-leaves-what-the-app-moved.test.js`.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { commitAll, git, ORIGIN, syncedSite, w } from './helpers/synced-site.js'
import { tmp } from './helpers/run-verb.js'

const SITE_YML = "name: S\nfoundation: '@acme/base@1.0.0'\nindex: home\npages: [home, about, contact, press]\n"
const START = 'home about(team jobs) contact press'
const arranged = (opts = {}) =>
  syncedSite({
    siteYml: SITE_YML,
    pages: ['home', 'about', 'about/team', 'about/jobs', 'contact', 'press'],
    files: { 'pages/about/page.yml': 'title: about\nsections: [intro, more]\npages: [team, jobs]\n' },
    backend: { judgesPosition: true },
    ...opts
  })
const refused = async (r, be, site) => {
  assert.equal(r.exitCode, 1, r.output)
  assert.match(r.output, /Nothing was written/)
  assert.equal(be.outline(), site, 'the owner’s arrangement stands')
}

test('⭐ the developer’s own move lands, twice, and a push says nothing of anyone else', { timeout: 120_000 }, async () => {
  const { be, did, push, order } = await arranged()
  for (const names of [['home', 'press', 'about', 'contact'], ['press', 'home', 'about', 'contact']]) {
    order(...names)
    assert.doesNotMatch((await did(push)).output, /by someone else/)
    assert.deepEqual(be.pages(), names)
  }
})

test('⭐ both rearranged one list: refused and told so, and once a pull is settled the push lands', { timeout: 120_000 }, async () => {
  const { be, repo, site, run, did, pull, push, order, read, editAndPush } = await arranged()
  be.putAtTop('contact', 0)
  order('home', 'press', 'about', 'contact')
  const r = await run(push)
  await refused(r, be, 'contact home about(team jobs) press')
  assert.match(r.output, /The top-level pages are in one order on the site, and in another in your files\./)
  assert.match(r.output, /Moved on both sides: the order of the top-level pages/)
  assert.doesNotMatch(r.output, /merge cleanly/)

  assert.equal((await run(pull)).exitCode, 1, 'git stops on the one list')
  w(site, 'site.yml', read('site.yml').replace(/<<<<<<<[\s\S]*?>>>>>>> .*\n/, 'pages: [contact, home, press, about]\n'))
  commitAll(repo, 'settled')
  await did(push)
  assert.equal(be.outline(), 'contact home press about(team jobs)')
  assert.doesNotMatch((await editAndPush()).output, /by someone else/)
})

test('both made the same move: nothing to settle', { timeout: 120_000 }, async () => {
  const { be, did, push, order } = await arranged()
  be.putAtTop('contact', 0)
  order('contact', 'home', 'about', 'press')
  assert.doesNotMatch((await did(push)).output, /by someone else/)
  assert.equal(be.outline(), 'contact home about(team jobs) press')
})

test('the owner takes a page out of a list the developer reorders: both stand', { timeout: 120_000 }, async () => {
  const { be, did, push, order } = await arranged()
  be.putUnder('press', 'about')
  order('contact', 'home', 'about', 'press')
  await did(push)
  assert.equal(be.outline(), 'contact home about(team jobs press)')
})

test('the owner adds a page to a list the developer reorders: it stays after the one it followed', { timeout: 120_000 }, async () => {
  const { be, did, push, editAndPush, order } = await arranged()
  be.addPage('news', 1)
  order('home', 'press', 'about', 'contact')
  await did(push)
  await editAndPush()
  assert.equal(be.outline(), 'home news press about(team jobs) contact')
})

test('⭐ a page a teammate’s commit brought, which the owner has moved: refused, the move said to be the owner’s, and a pull settles it', { timeout: 120_000 }, async () => {
  const withTheirPage = async () => {
    const copy = await arranged()
    await copy.asTeammate(async () => {
      copy.newPage('faq')
      copy.order('home', 'about', 'faq', 'contact', 'press')
      await copy.did(copy.push)
    })
    return copy
  }
  const same = await withTheirPage()
  same.be.putUnder('press', 'about')
  assert.equal((await same.editAndPush()).exitCode, 0, 'control: where the two have it alike, it stays')
  assert.equal(same.be.outline(), 'home about(team jobs press) faq contact')

  for (const [move, why, whose, stands] of [
    [(be) => be.putAtTop('faq', 0), /The top-level pages are in one order on the site, and in another in your files\./, /Moved upstream[^\n]*the order of the top-level pages/, 'faq home about(team jobs) contact press'],
    [(be) => be.putUnder('faq', 'about'), /pages\/faq was put in two places: under pages\/about on the site, and at the top level in your files\./, /Moved upstream[^\n]*pages\/faq, now under pages\/about/, 'home about(team jobs faq) contact press']
  ]) {
    const { be, did, pull, push, editAndPush } = await withTheirPage()
    move(be)
    const r = await editAndPush()
    await refused(r, be, stands)
    assert.match(r.output, why)
    assert.match(r.output, whose)
    await did(pull)
    await did(push)
    assert.equal(be.outline(), stands)
  }
})

test('⭐ what the developer adds to a page the owner deleted: refused and told why, and a pull leaves it in the files', { timeout: 120_000 }, async () => {
  for (const [add, kept] of [
    [({ newPage }) => newPage('contact/faq'), 'pages/contact/faq/intro.md'],
    [({ site }) => {
      w(site, 'pages/contact/page.yml', 'title: contact\nsections: [intro, more, map]\n')
      w(site, 'pages/contact/map.md', '---\ntype: Section\n---\n\n# Where we are\n')
    }, 'pages/contact/map.md']
  ]) {
    const copy = await arranged()
    const { be, run, pull, push, has } = copy
    be.remove(be.page('contact'))
    add(copy)
    const r = await run(push)
    await refused(r, be, 'home about(team jobs) press')
    assert.match(r.output, /Something new sits under pages\/contact in your files, and someone else has removed pages\/contact\./)
    await run(pull)
    assert.ok(has(kept), kept)
  }
})

test('⭐ a developer who deletes the page the owner has put another under is refused, and told which', { timeout: 120_000 }, async () => {
  const { be, run, push, order, deletePage } = await arranged()
  be.putUnder('press', 'contact')
  deletePage('contact')
  order('home', 'about', 'press')
  const r = await run(push)
  await refused(r, be, 'home about(team jobs) contact(press)')
  assert.match(r.output, /pages\/press was put under pages\/contact on the site, and pages\/contact is no longer in your files\./)
  assert.match(r.output, /Removed by you: pages\/contact\/intro\.md/)
  assert.doesNotMatch(r.output, /merge cleanly|Added upstream/)
})

test('⭐ a developer who deletes a page the owner has since moved is refused, and a pull leaves it to them', { timeout: 120_000 }, async () => {
  const { be, run, pull, push, order, deletePage } = await arranged()
  be.putUnder('press', 'about')
  deletePage('press')
  order('home', 'about', 'contact')
  const r = await run(push)
  await refused(r, be, 'home about(team jobs press) contact')
  // By the name the developer knew it by, though it is at another path there.
  assert.match(r.output, /pages\/press is no longer in your files, and someone else has put it under pages\/about\./)
  assert.match(r.output, /Removed by you, and moved upstream: pages\/press, now under pages\/about/)
  assert.doesNotMatch(r.output, /Added upstream/)
  assert.equal((await run(pull)).exitCode, 1, 'moved there and deleted here: git asks')
})

test('⭐ each puts one under the other, a section or a page: refused, and told so', { timeout: 120_000 }, async () => {
  const sections = await arranged()
  const home = sections.be.page('home').item
  const [intro, more] = home.page_sections
  home.page_sections = [more]
  more.$children = [intro]
  w(sections.site, 'pages/home/page.yml', 'title: home\nsections:\n  - intro:\n      - more\n')
  const ring = await sections.run(sections.push)
  assert.equal(ring.exitCode, 1, ring.output)
  assert.match(ring.output, /pages\/home\/(intro|more)\.md and pages\/home\/(intro|more)\.md were each put under the other\./)
  assert.deepEqual(sections.be.sections('home'), ['more'], 'the owner’s arrangement stands')

  const { be, run, push, order, movePage } = await arranged()
  be.putUnder('contact', 'press')
  movePage('press', 'contact/press')
  order('home', 'about', 'contact')
  const r = await run(push)
  await refused(r, be, 'home about(team jobs) press(contact)')
  assert.match(r.output, /pages\/contact(\/press)? and pages\/contact(\/press)? were each put under the other\./)
})

test('⭐ moved in the files and not pushed, then a pull: the move is still the developer’s, and lands', { timeout: 120_000 }, async () => {
  const { be, did, pull, push, order, read } = await arranged()
  order('home', 'press', 'about', 'contact')
  be.page('contact').item.title = { en: 'Reach us' }
  be.page('about').item.$children.reverse()
  await did(pull)
  assert.match(read('pages/contact/page.yml'), /Reach us/, 'control: the pull merged the owner’s work into theirs')
  assert.match(read('site.yml'), /pages: \[home, press, about, contact\]/)
  await did(push)
  assert.equal(be.outline(), 'home press about(jobs team) contact')
})

test('⭐ a push states where its files had each item beside what it holds of each, and `--force` states neither', { timeout: 120_000 }, async () => {
  const { be, did, push, line, order } = await arranged()
  be.putAtTop('contact', 0)
  line()
  await did(push)
  const [stated] = be.state.entries
  const uuids = (list) => list.map((i) => i.$uuid)
  const at = (slug) => be.page(slug).item.$uuid
  assert.deepEqual(uuids(stated.base_arrangement.pages), ['home', 'about', 'contact', 'press'].map(at))
  assert.deepEqual(Object.keys(stated.base_arrangement).sort(), ['layout_sections', 'pages'])
  assert.deepEqual(Object.keys(stated.base_arrangement.pages[0]).sort(), ['$uuid', 'page_sections'], 'nothing of what an item says')
  assert.ok(stated.item_base_versions)

  order('home', 'press', 'about', 'contact')
  await did(push, ['--force'])
  assert.deepEqual(['base_arrangement', 'item_base_versions', 'base_version'].filter((key) => key in be.state.entries.at(-1)), [])
  assert.equal(be.outline(), 'home press about(team jobs) contact', 'the files’ arrangement, as asked')
})

test('CONTROL — a backend that does not judge position takes the push, and the files’ arrangement with it', { timeout: 120_000 }, async () => {
  const { be, editAndPush } = await arranged({ backend: {} })
  be.putAtTop('press', 0)
  const r = await editAndPush()
  assert.equal(r.exitCode, 0, r.output)
  assert.equal(be.outline(), START)
})

// ─── what a pull must take, or "pull first" is no way out ────────────────────

test('⭐ beside a mounted folder no pull can write into, the order the owner gave the pages still comes back', { timeout: 120_000 }, async () => {
  const docs = tmp('uw-docs-')
  w(docs, 'folder.yml', 'title: Docs\n')
  w(docs, 'start.md', '# Start\n')
  const { be, run, did, pull, push, read, editAndPush, order } = await arranged({
    // Where a pull may not write it: a folder in no repository, beside the site's.
    siteYml: SITE_YML.replace('contact, press', 'docs, contact, press') + `paths:\n  pages/docs: ../../${basename(docs)}\n`
  })
  be.putAtTop('press', 0)
  await did(pull)
  assert.match(/pages:[\s\S]*?\npaths/.exec(read('site.yml'))[0], /press[\s\S]*home[\s\S]*about[\s\S]*docs[\s\S]*contact/)
  assert.doesNotMatch((await editAndPush()).output, /by someone else/)
  assert.equal(be.outline(), 'press home about(team jobs) docs(start) contact')
})

test('⭐ a new page where the app moved one from is a new page, and no push names one item twice', { timeout: 120_000 }, async () => {
  const { be, site, did, pull, push, newPage, has, order, read } = await arranged()
  be.putUnder('contact', 'about')
  const moved = be.page('contact').item.$uuid
  await did(pull)
  assert.equal(has('pages/contact'), false)
  assert.match(read('site.yml'), /pages: \[home, about, press\]/)
  newPage('contact')
  order('home', 'about', 'contact', 'press')
  await did(push)
  assert.equal(be.outline(), 'home about(team jobs contact) contact press')
  assert.equal(be.page('about').item.$children.at(-1).$uuid, moved)
  const named = Object.entries(JSON.parse(readFileSync(join(site, 'sync.json'), 'utf8')).backends[ORIGIN].items)
  assert.equal(new Set(named.map(([, uuid]) => uuid)).size, named.length)
})

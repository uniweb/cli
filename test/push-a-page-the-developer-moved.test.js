/**
 * ⭐ A PAGE THE DEVELOPER RENAMES OR MOVES IS STILL THE PAGE IT WAS, whoever has it open in the app.
 *
 * `sync.json` names each page and section by its path, so a renamed directory went up as a new page and the one
 * it was got deleted. Whoever was editing it in the app was answered `404` at the next save, and one its owner
 * had deleted came back under its new name, exit 0. Which page it is, is told from what the files say
 * (`@uniweb/build`'s `moved-units.js`, where each way of telling has its tests). Here: what a push, and the
 * pull after it, leave each person with.
 *
 * `helpers/synced-site.js` is the site and the two people.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { commitAll, git, itemsOf, ORIGIN, syncedSite, w } from './helpers/synced-site.js'

const arranged = async ({ files = {}, ...opts } = {}) => {
  const s = await syncedSite({
    siteYml: "name: S\nfoundation: '@acme/base@1.0.0'\nindex: home\npages: [home, about, contact, press]\n",
    pages: ['home', 'about', 'about/team', 'about/jobs', 'contact', 'press'],
    files: { 'pages/about/page.yml': 'title: about\nsections: [intro, more]\npages: [team, jobs]\n', ...files },
    backend: { judgesPosition: true },
    ...opts
  })
  const idOf = (slug) => s.be.page(slug).item.$uuid
  const sectionsOf = (slug) => s.be.page(slug).item.page_sections.map((x) => x.$uuid)
  /** What this copy names each unit of the site: `{ <path>: <$uuid> }`. */
  const names = () => JSON.parse(readFileSync(join(s.site, 'sync.json'), 'utf8')).backends[ORIGIN].items
  const namedOnce = () => assert.equal(new Set(Object.values(names())).size, Object.keys(names()).length, 'each is named once')
  return { ...s, idOf, sectionsOf, names, namedOnce }
}
const says = (item, words) => (item.content = { en: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }] } })

test('⭐ renamed, it keeps its sections and whoever has it open, and the next push has nothing to say of it', { timeout: 120_000 }, async () => {
  const { be, did, push, pull, movePage, order, editAndPush, idOf, sectionsOf, names, namedOnce, has } = await arranged()
  const [page, sections] = [idOf('contact'), sectionsOf('contact')]
  movePage('contact', 'reach-us')
  order('home', 'about', 'reach-us', 'press')
  const { output } = await did(push)
  assert.match(output, /pages\/contact is now pages\/reach-us/)
  assert.equal(be.outline(), 'home about(team jobs) reach-us press')
  assert.equal(idOf('reach-us'), page)
  assert.deepEqual(sectionsOf('reach-us'), sections)
  assert.equal(names()['pages/reach-us/page.yml'], page)
  assert.equal(Object.keys(names()).some((path) => path.startsWith('pages/contact/')), false)
  namedOnce()

  const again = await editAndPush('pages/reach-us/intro.md')
  assert.equal(again.exitCode, 0, again.output)
  assert.doesNotMatch(again.output, /is now|by someone else/)
  assert.deepEqual([idOf('reach-us'), sectionsOf('reach-us')], [page, sections])
  await did(pull)
  assert.equal(has('pages/contact'), false)
  namedOnce()
})

test('⭐ put under a page made in the same push, with the pages below it, they are all the same ones', { timeout: 120_000 }, async () => {
  const { be, site, did, push, movePage, order, idOf, sectionsOf, namedOnce } = await arranged()
  const was = Object.fromEntries(['about', 'team', 'jobs'].map((slug) => [slug, [idOf(slug), sectionsOf(slug)]]))
  movePage('about', 'company/who-we-are')
  w(site, 'pages/company/page.yml', 'title: The company\n')
  w(site, 'pages/company/hello.md', '---\ntype: Section\n---\n\n# Everything we make, and who makes it\n')
  order('home', 'company', 'contact', 'press')
  const { output } = await did(push)
  assert.match(output, /pages\/about is now pages\/company\/who-we-are/)
  assert.doesNotMatch(output, /team is now|jobs is now/, 'what went along with it goes without saying')
  assert.equal(be.outline(), 'home company(who-we-are(team jobs)) contact press')
  for (const [slug, now] of [['about', 'who-we-are'], ['team', 'team'], ['jobs', 'jobs']]) assert.deepEqual([idOf(now), sectionsOf(now)], was[slug])
  namedOnce()
})

test('⭐ what its owner changed on it meanwhile stands beside the new name, through a second push and a pull', { timeout: 120_000 }, async () => {
  const { be, did, push, pull, movePage, order, editAndPush, read, idOf } = await arranged()
  const page = idOf('contact')
  says(be.section('contact', 'intro'), 'We are away until Monday')
  movePage('contact', 'reach-us')
  order('home', 'about', 'reach-us', 'press')
  const { output } = await did(push)
  assert.match(output, /Changed on the backend by someone else, not in your files yet: pages\/reach-us\/intro\.md/)
  assert.equal((await editAndPush()).exitCode, 0)
  assert.equal(idOf('reach-us'), page)
  assert.match(JSON.stringify(be.section('reach-us', 'intro')), /away until Monday/)
  await did(pull)
  assert.match(read('pages/reach-us/intro.md'), /away until Monday/)
})

test('⭐ renamed here and put under another page there: both stand', { timeout: 120_000 }, async () => {
  const { be, did, push, movePage, order, idOf } = await arranged()
  const page = idOf('contact')
  be.putUnder('contact', 'about')
  movePage('contact', 'reach-us')
  order('home', 'about', 'reach-us', 'press')
  assert.match((await did(push)).output, /Moved on the backend by someone else, not in your files yet: pages\/reach-us, now under pages\/about/)
  assert.equal(be.outline(), 'home about(team jobs reach-us) press')
  assert.equal(idOf('reach-us'), page)
})

test('⭐ both edited one section of it: refused, naming the file as it is called here, and nothing is written down', { timeout: 120_000 }, async () => {
  const { be, run, push, movePage, order, line, names } = await arranged()
  says(be.section('contact', 'intro'), 'We are away until Monday')
  movePage('contact', 'reach-us')
  order('home', 'about', 'reach-us', 'press')
  line('pages/reach-us/intro.md')
  const before = names()
  const r = await run(push)
  assert.equal(r.exitCode, 1, r.output)
  assert.match(r.output, /Changed on both sides: pages\/reach-us\/intro\.md/)
  assert.doesNotMatch(r.output, /Added by you|Removed by you|side unknown/)
  // Where the files had each at the last sync is what the next pull goes by.
  assert.deepEqual(names(), before)
})

test('⭐ its owner deleted it: a push doesn’t bring it back under the new name, and git asks the developer which', { timeout: 120_000 }, async () => {
  const { repo, site, be, did, run, read, push, pull, movePage, order, idOf, names, line } = await arranged()
  const page = idOf('contact')
  be.remove(be.page('contact'))
  movePage('contact', 'reach-us')
  order('home', 'about', 'reach-us', 'press')
  line('pages/reach-us/more.md')
  const before = names()
  const mine = read('site.yml')
  for (let i = 0; i < 2; i++) {
    const r = await run(push)
    assert.equal(r.exitCode, 1, r.output)
    assert.match(r.output, /Removed upstream, and changed by you: .*pages\/reach-us\/page\.yml/)
    assert.equal(be.outline(), 'home about(team jobs) press')
    assert.deepEqual(names(), before)
  }
  assert.equal((await run(pull)).exitCode, 1, 'deleted there and renamed here')
  // Said in the menu as well: the site's list names neither, and theirs its new name.
  assert.match(read('site.yml'), /<<<<<<< .*\npages: \[home, about, reach-us, press\]\n=======\npages: \[home, about, press\]\n>>>>>>>/)
  // They keep it, knowing: it is a page of theirs now, and a new one.
  w(site, 'site.yml', mine)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'keep the page')
  await did(push)
  assert.equal(be.outline(), 'home about(team jobs) reach-us press')
  assert.notEqual(idOf('reach-us'), page)
})

test('⭐ a page in one file, deleted by its owner and renamed here: refused, and the pull after it asks too', { timeout: 120_000 }, async () => {
  const guide = (words) => `---\ntitle: Moorings\ntype: Section\n---\n\n# ${words}\n`
  const { repo, site, be, run, push, pull } = await arranged({
    files: { 'pages/docs/folder.yml': 'title: Docs\n', 'pages/docs/moorings.md': guide('Tie up at the north wall'), 'pages/docs/tides.md': guide('High water comes twice a day') },
    siteYml: "name: S\nfoundation: '@acme/base@1.0.0'\nindex: home\npages: [home, about, contact, press, docs]\n"
  })
  be.remove(be.page('moorings'))
  renameSync(join(site, 'pages/docs/moorings.md'), join(site, 'pages/docs/berths.md'))
  const r = await run(push)
  assert.equal(r.exitCode, 1, r.output)
  assert.match(r.output, /pages\/docs\/moorings is now pages\/docs\/berths/)
  const pulled = await run(pull)
  assert.equal(pulled.exitCode, 1, `the owner’s deletion is not passed over: ${pulled.output}`)
  assert.match(git(repo, 'status', '--porcelain'), /berths\.md|moorings\.md/)
  assert.equal(be.outline(), 'home about(team jobs) contact press docs(tides)')
})

test('⭐ one that leaves a redirect at its old address: the page there stays, and its sections go to the new one', { timeout: 120_000 }, async () => {
  const { be, site, did, push, movePage, order, idOf, sectionsOf, namedOnce, editAndPush } = await arranged()
  const [page, sections] = [idOf('contact'), sectionsOf('contact')]
  movePage('contact', 'reach-us')
  w(site, 'pages/contact/page.yml', 'title: contact\nredirect: /reach-us\n')
  order('home', 'about', 'contact', 'reach-us', 'press')
  await did(push)
  assert.equal(be.outline(), 'home about(team jobs) contact reach-us press')
  assert.equal(idOf('contact'), page)
  assert.deepEqual(sectionsOf('reach-us'), sections)
  namedOnce()
  assert.equal((await editAndPush('pages/reach-us/intro.md')).exitCode, 0)
  assert.deepEqual(sectionsOf('reach-us'), sections)
})

test('⭐ a section whose file is renamed, or put on another page, is that section', { timeout: 120_000 }, async () => {
  const { be, site, did, push, namedOnce } = await arranged()
  const [intro, more] = be.page('contact').item.page_sections.map((x) => x.$uuid)
  renameSync(join(site, 'pages/contact/intro.md'), join(site, 'pages/contact/welcome.md'))
  w(site, 'pages/contact/page.yml', 'title: contact\nsections: [welcome]\n')
  renameSync(join(site, 'pages/contact/more.md'), join(site, 'pages/press/visit.md'))
  w(site, 'pages/press/page.yml', 'title: press\nsections: [intro, more, visit]\n')
  const { output } = await did(push)
  assert.match(output, /pages\/contact\/intro\.md is now pages\/contact\/welcome\.md/)
  assert.match(output, /pages\/contact\/more\.md is now pages\/press\/visit\.md/)
  assert.deepEqual([be.section('contact', 'welcome').$uuid, be.section('press', 'visit').$uuid], [intro, more])
  namedOnce()
})

test('outside git too, and with `--force`', { timeout: 120_000 }, async () => {
  for (const args of [[], ['--force']]) {
    const { be, run, push, movePage, order, idOf, sectionsOf } = await arranged({ inGit: false })
    const [page, sections] = [idOf('contact'), sectionsOf('contact')]
    movePage('contact', 'about/contact')
    order('home', 'about', 'press')
    const r = await run(push, args)
    assert.equal(r.exitCode, 0, r.output)
    assert.deepEqual([idOf('contact'), sectionsOf('contact')], [page, sections])
  }
})

test('CONTROL — a page deleted, and a different one made: one gone, one new', { timeout: 120_000 }, async () => {
  const { be, repo, site, did, push, deletePage, order, idOf } = await arranged()
  const page = idOf('contact')
  deletePage('contact')
  w(site, 'pages/tickets/page.yml', 'title: Tickets\n')
  w(site, 'pages/tickets/prices.md', '---\ntype: Section\n---\n\n# Children under five sail for nothing\n')
  order('home', 'about', 'tickets', 'press')
  commitAll(repo, 'tickets')
  assert.doesNotMatch((await did(push)).output, /is now/)
  assert.equal(be.outline(), 'home about(team jobs) tickets press')
  assert.equal(itemsOf(be.state.doc).has(page), false)
})

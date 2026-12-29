/**
 * ⭐ A PAGE ITS OWNER RENAMES IN THE APP TAKES THE DEVELOPER'S WORK WITH IT, whatever git holds of that work.
 *
 * A pull writes the page's directory where the site has the page now (`@uniweb/build`'s `page-moves.js`, where
 * what the directory holds has its tests), and git merges that. So what the developer has in the directory
 * besides is git's to move, or nobody's: a section they committed, on which git stopped, with nothing in it for
 * either side to settle; and one not committed yet, or a draft, which stayed where the page had been. The next
 * push then read that directory as a page, at the address the owner had just given up.
 *
 * `helpers/synced-site.js` is the site and the two people.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { runVerb } from './helpers/run-verb.js'
import { commitAll, git, syncedSite, w } from './helpers/synced-site.js'

const THIRD = '---\ntype: Section\n---\n\n# Third\n'
/** A section of the developer's own on About, which its page's list names. */
const addThird = (site) => {
  w(site, 'pages/about/third.md', THIRD)
  w(site, 'pages/about/page.yml', 'title: about\nsections: [intro, more, third]\n')
}

/** The site, and the pull and push of a developer who has not committed what they are doing. */
const inHand = async (opts = {}) => {
  const s = await syncedSite({ siteYml: "name: S\nfoundation: '@acme/base@1.0.0'\nindex: home\n", ...opts })
  const files = (dir = 'pages') =>
    readdirSync(join(s.site, dir)).sort().flatMap((name) => {
      const path = join(s.site, dir, name)
      return statSync(path).isDirectory() ? files(`${dir}/${name}`) : [relative(join(s.site, 'pages'), path)]
    })
  const go = async (verb, ...args) => {
    const r = await runVerb(s.site, verb, args, s.be.opts)
    assert.equal(r.exitCode, 0, r.output)
    return r.output
  }
  return {
    ...s,
    files,
    status: () => git(s.repo, 'status', '--porcelain', '--untracked-files=all').trim(),
    ownerRenames: (from, to) => (s.be.page(from).item.slug = { en: to }),
    pullNow: (...args) => go(s.pull, ...args),
    pushNow: () => go(s.push)
  }
}

test('⭐ a section they committed there is on the renamed page, and git has nothing to ask', { timeout: 120_000 }, async () => {
  const { repo, site, be, files, status, ownerRenames, pullNow, pushNow } = await inHand()
  addThird(site)
  commitAll(repo, 'a third section')
  ownerRenames('about', 'company')
  const said = await pullNow()
  assert.match(said, /renamed pages\/company\/third\.md/)
  assert.deepEqual(files('pages/company'), ['company/intro.md', 'company/more.md', 'company/page.yml', 'company/third.md'])
  assert.equal(files().some((f) => f.startsWith('about/')), false)
  assert.equal(status(), '')
  await pushNow()
  assert.equal(be.outline(), 'company contact home')
  assert.deepEqual(be.sections('company'), ['intro', 'more', 'third'])
})

test('⭐ …and so is one they have not committed, which the pull leaves as it was: not committed', { timeout: 120_000 }, async () => {
  const { repo, site, be, files, status, ownerRenames, pullNow, pushNow } = await inHand()
  addThird(site)
  w(site, 'pages/about/_notes/plan.txt', 'Later.\n')
  ownerRenames('about', 'company')
  assert.match(await pullNow(), /renamed pages\/company\/third\.md/)
  assert.deepEqual(files('pages/company'), ['company/_notes/plan.txt', 'company/intro.md', 'company/more.md', 'company/page.yml', 'company/third.md'])
  assert.equal(files().some((f) => f.startsWith('about/')), false)
  assert.deepEqual(status().split('\n'), ['M site/pages/company/page.yml', '?? site/pages/company/_notes/plan.txt', '?? site/pages/company/third.md'])
  commitAll(repo, 'a third section')
  await pushNow()
  assert.equal(be.outline(), 'company contact home')
  assert.deepEqual(be.sections('company'), ['intro', 'more', 'third'])
})

test('one they have staged, beside an edit they have not', { timeout: 120_000 }, async () => {
  const { repo, site, files, status, ownerRenames, pullNow, read } = await inHand()
  w(site, 'pages/about/third.md', THIRD)
  git(repo, 'add', '-A')
  w(site, 'pages/about/intro.md', '---\ntype: Section\n---\n\n# Said better\n')
  ownerRenames('about', 'company')
  await pullNow()
  assert.match(read('pages/company/intro.md'), /# Said better/)
  assert.equal(files().some((f) => f.startsWith('about/')), false)
  assert.match(status(), /A {2}site\/pages\/company\/third\.md/)
})

test('two pages that trade names trade what git does not hold of each', { timeout: 120_000 }, async () => {
  const { site, pullNow, read, be } = await inHand()
  w(site, 'pages/about/_draft.md', 'About us.\n')
  w(site, 'pages/contact/_draft.md', 'Write to us.\n')
  const [about, contact] = [be.page('about').item, be.page('contact').item]
  about.slug = { en: 'contact' }
  contact.slug = { en: 'about' }
  await pullNow()
  assert.equal(read('pages/contact/_draft.md'), 'About us.\n')
  assert.equal(read('pages/about/_draft.md'), 'Write to us.\n')
  assert.match(read('pages/contact/intro.md'), /# about intro/)
})

test('media the repository ignores goes too, and a file whose place is taken stays, said', { timeout: 120_000 }, async () => {
  const { repo, site, files, ownerRenames, pullNow, read } = await inHand()
  writeFileSync(join(repo, '.gitignore'), '.uniweb\nnode_modules\n*.mov\n')
  commitAll(repo, 'no films')
  w(site, 'pages/about/tour.mov', 'film')
  w(site, 'pages/about/plan.txt', 'the plan for About\n')
  w(site, 'pages/company/plan.txt', 'a plan for a page to come\n')
  ownerRenames('about', 'company')
  const said = await pullNow()
  assert.deepEqual(files('pages/company'), ['company/intro.md', 'company/more.md', 'company/page.yml', 'company/plan.txt', 'company/tour.mov'])
  assert.equal(read('pages/company/plan.txt'), 'a plan for a page to come\n')
  assert.equal(read('pages/about/plan.txt'), 'the plan for About\n')
  assert.match(said, /1 file\(s\) of yours are not where their page is now.*\n.*  pages\/about\/plan\.txt/)
})

test('`--force`, which takes the site as it is, brings it as well', { timeout: 120_000 }, async () => {
  const { site, files, ownerRenames, pullNow } = await inHand()
  w(site, 'pages/about/_draft.md', 'Not ready.\n')
  ownerRenames('about', 'company')
  await pullNow('--force')
  assert.deepEqual(files('pages/company'), ['company/_draft.md', 'company/intro.md', 'company/more.md', 'company/page.yml'])
  assert.equal(files().some((f) => f.startsWith('about/')), false)
})

test('⭐ the other way round: a section the owner adds is on the page the developer has renamed', { timeout: 120_000 }, async () => {
  const { repo, be, files, status, movePage, pullNow, pushNow } = await inHand()
  movePage('about', 'company')
  commitAll(repo, 'About is Company')
  be.page('about').item.page_sections.push({ $uuid: 'NEW', stable_id: 'quote', type: 'Section', content: { en: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'They are good.' }] }] } } })
  await pullNow()
  assert.deepEqual(files('pages/company'), ['company/intro.md', 'company/more.md', 'company/page.yml', 'company/quote.md'])
  assert.equal(files().some((f) => f.startsWith('about/')), false)
  assert.equal(status(), '')
  await pushNow()
  assert.equal(be.outline(), 'company contact home')
  assert.deepEqual(be.sections('company'), ['intro', 'more', 'quote'])
})

test('⭐ a page its owner deleted is gone, and stays gone, whatever the system left in its directory', { timeout: 120_000 }, async () => {
  const { repo, site, be, files, pullNow, pushNow, line } = await inHand()
  writeFileSync(join(repo, '.gitignore'), '.uniweb\nnode_modules\n.DS_Store\n')
  commitAll(repo, 'no Finder files')
  w(site, 'pages/contact/.DS_Store', 'x')
  be.remove(be.page('contact'))
  await pullNow()
  assert.equal(files().some((f) => f.startsWith('contact/')), false)
  line()
  commitAll(repo, 'a line')
  await pushNow()
  assert.equal(be.outline(), 'about home')
})

test('⭐ …and one the developer has added to: the pull says what is theirs, and stops there', { timeout: 120_000 }, async () => {
  const { repo, site, be, files, pullNow, pushNow, pull } = await inHand()
  w(site, 'pages/contact/map.md', THIRD)
  commitAll(repo, 'a map')
  w(site, 'pages/contact/_draft.md', 'Not ready.\n')
  be.remove(be.page('contact'))
  const { exitCode, output } = await runVerb(site, pull, [], be.opts)
  assert.equal(exitCode, 1, output)
  assert.match(output, /The app deleted a page whose directory still holds 2 file\(s\) of yours:\n.*pages\/contact\/_draft\.md.*\n.*pages\/contact\/map\.md/)
  assert.deepEqual(files('pages/contact'), ['contact/_draft.md', 'contact/map.md'])
  // They keep it, knowing: the next pull has nothing more to say, and a push makes the page.
  await pullNow()
  commitAll(repo, 'keep it')
  await pushNow()
  assert.equal(be.outline(), 'about contact home')
})

// ─── two pages that say much the same ───
// Git tells where a new file goes by where the words beside it went, and here they say it of the wrong page.
const alike = (site) => {
  for (const page of ['about', 'contact']) {
    for (const name of ['intro', 'more']) w(site, `pages/${page}/${name}.md`, `---\ntype: Section\n---\n\n# Ready, ${name}?\n\nWrite to us today.\n`)
  }
}

test('⭐ a section they add to a page is on that page, though git takes the page for the other one renamed that day', { timeout: 120_000 }, async () => {
  const { repo, site, files, status, ownerRenames, pullNow, pushNow } = await inHand({ siteYml: "name: S\nfoundation: '@acme/base@1.0.0'\npages: [about, contact, home]\nindex: home\n" })
  alike(site)
  commitAll(repo, 'the same words on both')
  await pushNow()
  w(site, 'pages/about/ours.md', THIRD)
  w(site, 'pages/contact/map.md', THIRD)
  commitAll(repo, 'a section on each, on no list yet')
  ownerRenames('about', 'crew')
  ownerRenames('contact', 'pay')
  await pullNow()
  assert.deepEqual(files('pages/pay'), ['pay/intro.md', 'pay/map.md', 'pay/more.md', 'pay/page.yml'])
  assert.deepEqual(files('pages/crew'), ['crew/intro.md', 'crew/more.md', 'crew/ours.md', 'crew/page.yml'])
  assert.equal(files().length, 11)
  assert.equal(status(), '')
  // One merge, which says it.
  assert.match(git(repo, 'log', '--merges', '-1', '--format=%s'), /^Merge the site's content/)
  const merge = git(repo, 'log', '--merges', '-1', '--format=%H').trim()
  assert.match(git(repo, 'ls-tree', '-r', '--name-only', merge), /pages\/crew\/ours\.md\n[\s\S]*pages\/pay\/map\.md\n/)
})

test('⭐ …and one added to a page the owner deleted is not on the page they renamed: the pull says it is theirs', { timeout: 120_000 }, async () => {
  const { repo, site, be, files, ownerRenames, pushNow, pull } = await inHand()
  alike(site)
  commitAll(repo, 'the same words on both')
  await pushNow()
  w(site, 'pages/contact/map.md', THIRD)
  commitAll(repo, 'a map')
  ownerRenames('about', 'who-we-are')
  be.remove(be.page('contact'))
  const { exitCode, output } = await runVerb(site, pull, [], be.opts)
  assert.equal(exitCode, 1, output)
  assert.match(output, /The app deleted a page whose directory still holds 1 file\(s\) of yours:\n.* pages\/contact\/map\.md/)
  assert.deepEqual(files('pages/who-we-are'), ['who-we-are/intro.md', 'who-we-are/more.md', 'who-we-are/page.yml'])
})

test('two pages that trade names trade the sections added to each, one committed and one staged', { timeout: 120_000 }, async () => {
  const { repo, site, pullNow, read, be, status, has } = await inHand()
  w(site, 'pages/about/ours.md', THIRD)
  commitAll(repo, 'ours')
  w(site, 'pages/contact/map.md', THIRD)
  git(repo, 'add', '-A')
  const [about, contact] = [be.page('about').item, be.page('contact').item]
  about.slug = { en: 'contact' }
  contact.slug = { en: 'about' }
  await pullNow()
  assert.match(read('pages/contact/intro.md'), /# about intro/)
  assert.deepEqual(['contact/ours', 'about/map', 'about/ours', 'contact/map'].map((at) => has(`pages/${at}.md`)), [true, true, false, false])
  assert.equal(status(), 'A  site/pages/about/map.md')
})

test('CONTROL — a page nobody moved keeps what git does not hold', { timeout: 120_000 }, async () => {
  const { site, be, files, status, pullNow } = await inHand()
  w(site, 'pages/about/_draft.md', 'Not ready.\n')
  be.section('contact', 'intro').content = { en: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Edited in the app.' }] }] } }
  await pullNow()
  assert.ok(files().includes('about/_draft.md'))
  assert.equal(status(), '?? site/pages/about/_draft.md')
})

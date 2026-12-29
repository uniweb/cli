/**
 * ⭐ A PUSH MOVES A PAGE OR A SECTION ONLY IF THE DEVELOPER MOVED IT [Diego, 2026-12-28].
 *
 * A push states the whole site, so it gives every page and section a place, whether or not anyone here moved
 * it. Told nothing more, the backend wrote those places over whatever the site's owner had arranged in the app
 * since: from a copy that was behind, every move was undone, exit 0, and neither person heard of it.
 *
 * So a copy keeps where its files had each page and section at its last sync, and a push states it
 * (`base_arrangement`). What the files still have where they did, nobody here moved.
 *
 * Each case pushes THREE times before catching up. The first proves little: what a push banks from its answer
 * is what the next one goes by, and banked as the site has it, the owner's move would read as the developer's
 * from then on.
 *
 * `helpers/synced-site.js` is the site and the two people. Both moving is `push-moved-on-both-sides.test.js`.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { syncedSite, w } from './helpers/synced-site.js'

const START = 'home about(team jobs) contact press'
const arranged = (opts = {}) =>
  syncedSite({
    siteYml: "name: S\nfoundation: '@acme/base@1.0.0'\nindex: home\npages: [home, about, contact, press]\n",
    pages: ['home', 'about', 'about/team', 'about/jobs', 'contact', 'press'],
    files: { 'pages/about/page.yml': 'title: about\nsections: [intro, more]\npages: [team, jobs]\n' },
    backend: { judgesPosition: true },
    ...opts
  })
const MOVED = /Moved on the backend by someone else, not in your files yet: (.*)/
const NOT_TOLD = /by someone else/

const MOVES = [
  {
    what: 'a page put first',
    move: (be) => be.putAtTop('contact', 0),
    left: 'contact home about(team jobs) press',
    said: 'the order of the top-level pages',
    file: 'pages/contact/intro.md',
    now: 'pages/contact/intro.md'
  },
  {
    what: 'a page put under another',
    move: (be) => be.putUnder('contact', 'about'),
    left: 'home about(team jobs contact) press',
    said: 'pages/contact, now under pages/about',
    file: 'pages/contact/intro.md',
    now: 'pages/about/contact/intro.md',
    was: 'pages/contact'
  },
  {
    what: 'a page taken out to the top level',
    move: (be) => be.putAtTop('team'),
    left: 'home about(jobs) contact press team',
    said: 'pages/about/team, now at the top level',
    file: 'pages/about/team/intro.md',
    now: 'pages/team/intro.md',
    was: 'pages/about/team'
  }
]

for (const { what, move, left, said, file, now, was } of MOVES) {
  test(`⭐ ${what} in the app stays there through three pushes, each edit of it lands, and a pull takes the move`, { timeout: 120_000 }, async () => {
    const { be, did, pull, push, editAndPush, has, read } = await arranged()
    move(be)
    assert.equal(be.outline(), left, 'control: the owner moved it')
    // An edit elsewhere, then two of the moved page itself: its words are the developer's, its place the owner's.
    for (const rel of ['pages/home/intro.md', file, file]) {
      const r = await editAndPush(rel)
      assert.equal(r.exitCode, 0, r.output)
      assert.equal(MOVED.exec(r.output)?.[1].trim().replace(/\x1b\[0m$/, ''), said)
      assert.doesNotMatch(r.output, /Changed on the backend/, 'and nobody changed its words')
      assert.equal(be.outline(), left)
    }
    assert.match(JSON.stringify(be.state.doc), /Line 1[\s\S]*Line 2[\s\S]*Line 3|Line 2[\s\S]*Line 3[\s\S]*Line 1/, 'control: every edit landed')

    await did(pull)
    assert.match(read(now), /Line 2\.[\s\S]*Line 3\./)
    if (was) assert.equal(has(was), false, 'its folder moved')
    assert.match((await did(push)).output, /Nothing to push/)
    assert.equal(be.outline(), left)
  })
}

test('⭐ a section put first in the app stays there through three pushes, and a pull writes the order', { timeout: 120_000 }, async () => {
  const { be, did, pull, editAndPush, read } = await arranged()
  const sections = be.page('home').item.page_sections
  sections.unshift(sections.pop())
  for (const rel of ['pages/about/intro.md', 'pages/home/more.md', 'pages/home/more.md']) {
    const r = await editAndPush(rel)
    assert.equal(r.exitCode, 0, r.output)
    assert.match(r.output, /Moved on the backend by someone else, not in your files yet: the order of the sections of pages\/home/)
    assert.deepEqual(be.sections('home'), ['more', 'intro'])
  }
  await did(pull)
  assert.match(read('pages/home/page.yml'), /sections: \[more, intro/)
})

test('⭐ what the developer adds under a page the owner moved is one page and one section, however often they push', { timeout: 120_000 }, async () => {
  const { be, site, did, pull, push, editAndPush, newPage, has } = await arranged()
  be.putUnder('contact', 'about')
  // Its path here is `pages/contact/…`, and in the backend's answer `pages/about/contact/…`: named by that one
  // alone it would go up again as new at the next push.
  w(site, 'pages/contact/extra.md', '---\ntype: Section\n---\n\n# Extra\n')
  writeFileSync(join(site, 'pages/contact/page.yml'), readFileSync(join(site, 'pages/contact/page.yml'), 'utf8').replace('[intro, more]', '[intro, more, extra]'))
  newPage('contact/form')
  await did(push)
  for (const rel of ['pages/contact/extra.md', 'pages/contact/form/intro.md']) assert.equal((await editAndPush(rel)).exitCode, 0)
  assert.equal(be.outline(), 'home about(team jobs contact(form)) press')
  assert.deepEqual(be.sections('contact'), ['intro', 'more', 'extra'])
  await did(pull)
  assert.equal(has('pages/about/contact/form/intro.md') && has('pages/about/contact/extra.md'), true)
  assert.equal(has('pages/contact'), false)
  assert.match((await did(push)).output, /Nothing to push/)
})

test('a page the developer adds to a list the owner arranged goes after the one it follows in the files', { timeout: 120_000 }, async () => {
  const { be, did, push, editAndPush, newPage, order } = await arranged()
  be.putAtTop('press', 0)
  newPage('faq')
  order('home', 'about', 'faq', 'contact', 'press')
  await did(push)
  assert.equal(be.outline(), 'press home about(team jobs) faq contact')
  await editAndPush()
  assert.equal(be.outline(), 'press home about(team jobs) faq contact')
})

test('a page the owner takes out stays when they delete the one it was under, and a pull takes both', { timeout: 120_000 }, async () => {
  const { be, did, pull, push, editAndPush, has } = await arranged()
  be.putAtTop('team')
  be.remove(be.page('about'))
  for (let i = 0; i < 2; i++) assert.equal((await editAndPush()).exitCode, 0)
  assert.equal(be.outline(), 'home contact press team')
  await did(pull)
  assert.equal(has('pages/team/intro.md'), true)
  assert.equal(has('pages/about'), false)
  assert.match((await did(push)).output, /Nothing to push/)
})

test('⭐ once a pull has taken the owner’s move, moving it back is the developer’s, and nobody is told otherwise', { timeout: 120_000 }, async () => {
  const { be, did, pull, push, editAndPush, order, read } = await arranged()
  be.putAtTop('press', 0)
  await editAndPush()
  await did(pull)
  assert.match(read('site.yml'), /press[\s\S]*home[\s\S]*about[\s\S]*contact/)
  order('home', 'about', 'contact', 'press')
  for (const r of [await did(push), await editAndPush()]) assert.doesNotMatch(r.output, NOT_TOLD)
  assert.equal(be.outline(), START)
})

test('the owner who moves a page and puts it back has moved nothing', { timeout: 120_000 }, async () => {
  const { be, did, push, editAndPush, order } = await arranged()
  be.putAtTop('press', 0)
  assert.match((await editAndPush()).output, MOVED)
  be.putAtTop('press')
  assert.doesNotMatch((await editAndPush()).output, NOT_TOLD)
  order('home', 'press', 'about', 'contact')
  assert.doesNotMatch((await did(push)).output, NOT_TOLD)
  assert.equal(be.outline(), 'home press about(team jobs) contact')
})

test('⭐ outside git, `status` names what the owner moved, and goes on naming it after a push that left it', { timeout: 120_000 }, async () => {
  const { status } = await import('../src/commands/status.js')
  const { be, run, did, pull, editAndPush } = await arranged({ inGit: false })
  const moved = async () => {
    const { output } = await run(status, ['--json'])
    return JSON.parse(output).checks.find((c) => c.id === 'app.changes').detail?.content?.moved ?? []
  }
  assert.deepEqual(await moved(), [], 'control: in step')
  be.putUnder('contact', 'about')
  const said = ['pages/contact, now under pages/about']
  assert.deepEqual(await moved(), said)
  assert.equal((await editAndPush()).exitCode, 0)
  assert.deepEqual(await moved(), said)
  await did(pull, ['--force'])
  assert.deepEqual(await moved(), [])
})

// `publish` builds with the CLI's own entry, which a test can't run (`helpers/run-verb.js`), so what it states
// of the last sync is held to what `push` does, by name.
test('a publish states what a push does of this copy’s last sync, and with `--force` neither states any', () => {
  const statedBy = (verb) => {
    const src = readFileSync(new URL(`../src/commands/${verb}.js`, import.meta.url), 'utf8')
    const block = /\.\.\.\((?:force|forced)\s*\?\s*\{\}\s*:\s*\{([\s\S]*?)\n\s*\}\)/.exec(src)
    assert.ok(block, `${verb} drops what it knows of the last sync with --force`)
    return block[1].split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//')).map((l) => l.replace(/,$/, ''))
  }
  assert.deepEqual(statedBy('publish'), statedBy('push'))
  assert.ok(statedBy('push').some((l) => l.startsWith('baseArrangement: ')))
})

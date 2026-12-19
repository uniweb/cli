/**
 * Vite, its plugins and Tailwind move with the framework's packages.
 *
 * `@uniweb/build` runs on the project's own Vite, so a project lists it, and a build that needs a
 * newer one reaches the project through `uniweb update`. ⛔ Until 2026-12-19 a scaffold wrote its
 * versions by hand and `update` left them where they were: a project would have had the new build on
 * the old Vite, which a package manager only warns about.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scaffoldFoundation, scaffoldSite } from '../src/utils/scaffold.js'
import { surveyWorkspaceDeps } from '../src/utils/dep-survey.js'
import { TOOL_VERSIONS, getCliVersion, getResolvedVersions } from '../src/versions.js'

const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src/index.js')
const ours = getResolvedVersions()

const json = (o) => JSON.stringify(o, null, 2) + '\n'

/** A project whose framework packages are this CLI's, with the tools as `site` and `src` say. */
function project({ src, site, more = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'uw-tools-'))
  const files = {
    'package.json': json({ name: 'demo', private: true, workspaces: ['src', 'site', 'other'], devDependencies: { uniweb: ours.uniweb } }),
    'pnpm-workspace.yaml': 'packages:\n  - src\n  - site\n  - other\n',
    'src/package.json': json({ name: 'src', private: true, devDependencies: { '@uniweb/build': ours['@uniweb/build'], ...src } }),
    'site/package.json': json({ name: 'site', private: true, devDependencies: { '@uniweb/build': ours['@uniweb/build'], ...site } }),
    ...more
  }
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  return { dir, read: (path) => JSON.parse(readFileSync(join(dir, path), 'utf8')) }
}

/** `uniweb update` there, with no request leaving the machine (as in `update-agents-step.test.js`). */
function update(dir, args) {
  const home = mkdtempSync(join(tmpdir(), 'uw-tools-home-'))
  mkdirSync(join(home, '.uniweb'))
  writeFileSync(join(home, '.uniweb', 'update-check.json'), json({ lastCheck: Date.now(), latestVersion: getCliVersion() }))
  const r = spawnSync('node', [CLI, 'update', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: home, CI: 'true' } })
  rmSync(home, { recursive: true, force: true })
  return { code: r.status, out: `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '') }
}

const VITE_7 = { vite: '^7.0.0', '@vitejs/plugin-react': '^5.0.0', 'vite-plugin-svgr': '^4.2.0', '@tailwindcss/vite': '^4.0.0', tailwindcss: '^4.0.0' }

test('a new project is given them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'uw-tools-new-'))
  try {
    await scaffoldFoundation(join(dir, 'src'), { name: 'src', projectName: 'demo' })
    await scaffoldSite(join(dir, 'site'), { name: 'site', projectName: 'demo', foundationName: 'src', foundationPath: 'file:../src' })
    for (const pkg of ['src', 'site']) {
      const { dependencies, devDependencies } = JSON.parse(readFileSync(join(dir, pkg, 'package.json'), 'utf8'))
      const all = { ...dependencies, ...devDependencies }
      const { '@vitejs/plugin-react': theBuildsOwn, ...listed } = TOOL_VERSIONS
      for (const [name, range] of Object.entries(listed)) assert.equal(all[name], range, `${pkg}: ${name}`)
      assert.ok(theBuildsOwn && !('@vitejs/plugin-react' in all), `${pkg}: the React plugin comes with the build`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⭐ a project on Vite 7 is moved, and one ahead is left alone', () => {
  const p = project({ src: VITE_7, site: { ...VITE_7, vite: '^9.1.0' } })
  try {
    const { code, out } = update(p.dir, ['--yes', '--no-agents'])
    assert.equal(code, 0, out)
    assert.deepEqual(p.read('src/package.json').devDependencies, { '@uniweb/build': ours['@uniweb/build'], ...TOOL_VERSIONS })
    assert.equal(p.read('site/package.json').devDependencies.vite, '^9.1.0')
    assert.match(out, /vite +\^7\.0\.0 +→ \^8\.\d+\.0 +major · BREAKING/)
    assert.match(out, /tailwindcss +\^4\.0\.0 +→ \^4\.\d+\.\d+ +minor\n/, 'a minor of a tool breaks nothing')
    assert.match(out, /check them against https:\/\/vite\.dev\/guide\/migration/)
    assert.doesNotMatch(out, /Uniweb's breaking changes/, 'none of ours crossed one')
  } finally {
    rmSync(p.dir, { recursive: true, force: true })
  }
})

test('a package that builds nothing of ours keeps its own Vite', async () => {
  const own = { vite: '^5.0.0', tailwindcss: '^3.4.0' }
  const p = project({ src: TOOL_VERSIONS, site: TOOL_VERSIONS, more: { 'other/package.json': json({ name: 'other', devDependencies: own }) } })
  try {
    const survey = await surveyWorkspaceDeps(p.dir)
    assert.equal(survey.anyDrift, false)
    assert.deepEqual(survey.rows.filter((r) => r.relDir === 'other'), [])
    assert.equal(survey.rows.filter((r) => r.name === 'vite').length, 2, 'CONTROL: the site’s and the foundation’s')
  } finally {
    rmSync(p.dir, { recursive: true, force: true })
  }
})

test('a run with no terminal says how to apply the plan, and names no package manager command', () => {
  const p = project({ src: VITE_7, site: TOOL_VERSIONS })
  try {
    const { out } = update(p.dir, ['--non-interactive', '--no-agents'])
    assert.match(out, /To apply, re-run with --yes\./)
    // A tilde range refuses a minor and Vite is not in `@uniweb/*`, so it moved neither.
    assert.doesNotMatch(out, /pnpm update/)
    assert.equal(p.read('src/package.json').devDependencies.vite, '^7.0.0')
  } finally {
    rmSync(p.dir, { recursive: true, force: true })
  }
})

test('a tool held back does not hold back AGENTS.md, which describes the framework', () => {
  const p = project({ src: { ...TOOL_VERSIONS, tailwindcss: '^4.1.0' }, site: TOOL_VERSIONS })
  try {
    const { code, out } = update(p.dir, ['--agents-only'])
    assert.equal(code, 0, out)
    assert.match(out, /Created AGENTS\.md/)
  } finally {
    rmSync(p.dir, { recursive: true, force: true })
  }
})

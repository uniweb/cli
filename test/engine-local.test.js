/**
 * The engine on this machine, as the CLI keeps and finds it: its folder under `~/.uniweb/engines/`,
 * the `.env` the CLI writes, what the engine writes back (`engine.json`), how a project finds it by
 * the address its `$devBackend` names, and what `uniweb dev` registers.
 *
 * Nothing here runs Docker: the start itself is measured against a real engine, not in a unit test.
 */

import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

/** A HOME of its own for each test, so the engines folder is the test's. */
function home() {
  const dir = mkdtempSync(join(tmpdir(), 'uw-engine-home-'))
  const saved = process.env.HOME
  process.env.HOME = dir
  return { dir, restore: () => ((process.env.HOME = saved), rmSync(dir, { recursive: true, force: true })) }
}

const local = await import('../src/engine/local.js')
const { writeDevBackend, isSolutionSite } = await import('../src/engine/setup.js')
const { devBackendAddressOf } = await import('../src/engine/verbs.js')
const { typesDigest } = await import('../src/engine/dev.js')

function engine(name, { env = '', info = null } = {}) {
  const dir = local.engineDir(name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n')
  if (env) writeFileSync(join(dir, '.env'), env)
  if (info) writeFileSync(join(dir, 'engine.json'), JSON.stringify(info))
  return dir
}

test('⭐ the .env is written key by key, keeping every other line', () => {
  const h = home()
  try {
    const dir = engine('club', { env: '# mine\nENGINE_PORT=4100\nOTHER=x\n' })
    local.writeEnv(dir, { ENGINE_PORT: 4200, ENGINE_HANDLE: 'jane' })
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), '# mine\nENGINE_PORT=4200\nOTHER=x\nENGINE_HANDLE=jane\n')
    assert.deepEqual(local.readEnv(dir), { ENGINE_PORT: '4200', OTHER: 'x', ENGINE_HANDLE: 'jane' })
  } finally {
    h.restore()
  }
})

test('⭐ a project finds its engine by the API address engine.json states, trailing slash or not', () => {
  const h = home()
  try {
    engine('club', { info: { api: 'http://localhost:4100/api' } })
    engine('shop', { info: { api: 'http://localhost:4102/api' } })
    assert.equal(local.findEngineFor('http://localhost:4102/api/')?.name, 'shop')
    assert.equal(local.findEngineFor('http://localhost:9999/api'), null)
  } finally {
    h.restore()
  }
})

test('the ports every engine is set to use are claimed, the dev server’s included', () => {
  const h = home()
  try {
    engine('club', { env: 'ENGINE_PORT=4100\nENGINE_APP_PORT=4101\nUNIWEBD_FUNCTIONS_URL=http://host.docker.internal:4300/_compute\n' })
    assert.deepEqual([...local.claimedPorts()].sort(), [4100, 4101, 4300])
  } finally {
    h.restore()
  }
})

test('a file the engine names beside engine.json is read; a name that leaves the folder is not', () => {
  const h = home()
  try {
    const dir = engine('club')
    writeFileSync(join(dir, 'cli-token'), 'tok\n')
    assert.equal(local.readEngineFile(dir, { cli_token: 'cli-token' }, 'cli_token'), 'tok')
    assert.equal(local.readEngineFile(dir, { cli_token: '../x' }, 'cli_token'), null)
  } finally {
    h.restore()
  }
})

test('a file the engine names is found by its path for a reader that reads it at each use; a name that leaves the folder is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uw-engine-path-'))
  try {
    assert.equal(local.engineFilePath(dir, { functions_key: 'functions-key' }, 'functions_key'), join(dir, 'functions-key'))
    assert.equal(local.engineFilePath(dir, { functions_key: '../x' }, 'functions_key'), null)
    assert.equal(local.engineFilePath(dir, {}, 'functions_key'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an engine’s name is a compose project’s: lowercase letters, digits and dashes', () => {
  assert.equal(local.engineNameFor('My Club!'), 'my-club')
  assert.equal(local.engineNameFor('012-conference'), '012-conference')
})

describe('site.yml', () => {
  const site = (text) => {
    const dir = mkdtempSync(join(tmpdir(), 'uw-engine-site-'))
    writeFileSync(join(dir, 'site.yml'), text)
    return dir
  }
  const info = { api: 'http://localhost:4100/api', records: 'http://localhost:4100/q/{locale}' }

  test('⭐ $devBackend is replaced, with its indented lines, and every other line kept', () => {
    const dir = site('name: S\n# a note\n$devBackend:\n  backend: x\n  records: y\n\nbuild:\n  prerender: true\n')
    writeDevBackend(dir, info)
    assert.equal(
      readFileSync(join(dir, 'site.yml'), 'utf8'),
      'name: S\n# a note\n$devBackend:\n  backend: http://localhost:4100/api\n  records: http://localhost:4100/q/{locale}\n\nbuild:\n  prerender: true\n'
    )
  })

  test('the string form is replaced too, and a site with none gets the entry', () => {
    const one = site('name: S\n$devBackend: ./mock/api.js\n')
    writeDevBackend(one, info)
    assert.match(readFileSync(join(one, 'site.yml'), 'utf8'), /^\$devBackend:\n {2}backend: http:\/\/localhost:4100\/api\n/m)
    assert.doesNotMatch(readFileSync(join(one, 'site.yml'), 'utf8'), /mock/)
    const none = site('name: S\n')
    writeDevBackend(none, info)
    assert.match(readFileSync(join(none, 'site.yml'), 'utf8'), /\$devBackend:\n {2}backend: /)
  })

  test('the engine a site names: its string form, or the map’s backend, when an address', () => {
    assert.equal(devBackendAddressOf(site('$devBackend: http://localhost:4100/api\n')), 'http://localhost:4100/api')
    assert.equal(devBackendAddressOf(site('$devBackend:\n  backend: http://localhost:4100/api\n')), 'http://localhost:4100/api')
    assert.equal(devBackendAddressOf(site('$devBackend: ./mock/api.js\n')), null)
  })

  test('⭐ a solution’s site asks for a backend and has a blueprint', () => {
    const dir = site('services:\n  search: true\n  backend: true\n')
    assert.equal(isSolutionSite(dir), false)
    writeFileSync(join(dir, 'blueprint.yml'), 'signup: open\n')
    assert.equal(isSolutionSite(dir), true)
    writeFileSync(join(dir, 'site.yml'), 'services:\n  backend: false\n')
    assert.equal(isSolutionSite(dir), false)
  })
})

test('⭐ what `uniweb dev` registers changes with the types, main.js and a meta.js, and not with a component', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uw-engine-types-'))
  mkdirSync(join(dir, 'schemas'))
  mkdirSync(join(dir, 'sections'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', main: './_entry.generated.js' }))
  writeFileSync(join(dir, 'main.js'), "export default { name: 'x' }\n")
  writeFileSync(join(dir, 'schemas', 'a.yml'), 'fields: {}\n')
  writeFileSync(join(dir, 'sections', 'Hero.jsx'), 'export default () => null\n')
  const first = typesDigest(dir)
  writeFileSync(join(dir, 'sections', 'Hero.jsx'), 'export default () => 1\n')
  assert.equal(typesDigest(dir), first)
  writeFileSync(join(dir, 'schemas', 'a.yml'), 'fields: { t: { type: string } }\n')
  const second = typesDigest(dir)
  assert.notEqual(second, first)
  // A section type's meta.js says which types the foundation renders (`@uniweb/catalog` among them).
  mkdirSync(join(dir, 'sections', 'Offer'))
  writeFileSync(join(dir, 'sections', 'Offer', 'meta.js'), "export default { data: { store: { schema: '@uniweb/catalog' } } }\n")
  assert.notEqual(typesDigest(dir), second)
})

test('⭐ `uniweb dev` sends blueprint.yml once, named in full, with the engine\'s own key, and an edit after it was taken is only said', async () => {
  const h = home()
  const { createServer } = await import('node:http')
  const asked = []
  let status = 200
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      asked.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(status === 200 ? { applied: true, left_out: [] } : { title: 'Conflict' }))
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    // The CLI is signed in to Uniweb, and stays so: the engine is told with its own key.
    const { writeRegistryAuth, readRegistryAuth } = await import('../src/utils/registry-auth.js')
    await writeRegistryAuth({ origin: 'https://uniweb.app', token: 'UNIWEB-SESSION' })
    const { sendBlueprint } = await import('../src/engine/dev.js')
    const project = mkdtempSync(join(tmpdir(), 'uw-engine-bp-'))
    mkdirSync(join(project, 'site'))
    mkdirSync(join(project, 'src'))
    writeFileSync(join(project, 'site', 'blueprint.yml'), "signup: open\naccess:\n  '@/track':\n    all: { members: read }\n")
    writeFileSync(join(project, 'src', 'package.json'), JSON.stringify({ name: 'src', version: '0.3.0', main: './_entry.generated.js' }))
    writeFileSync(join(project, 'src', 'main.js'), "export default { name: '@jane/conference' }\n")
    mkdirSync(join(project, 'src', 'schemas'))
    writeFileSync(join(project, 'src', 'schemas', 'track.yml'), 'name: track\nsections:\n  identity:\n    fields:\n      name: { type: string }\n')
    const dir = engine('conf')
    writeFileSync(join(dir, 'cli-token'), 'TKN\n')
    const args = { siteDir: join(project, 'site'), foundationDir: join(project, 'src'), dir, info: { api: `${origin}/api`, cli_token: 'cli-token' } }

    // A workspace extension of the site, registered beside it, is named after the primary.
    mkdirSync(join(project, 'fx'))
    writeFileSync(join(project, 'fx', 'package.json'), JSON.stringify({ name: 'fx', version: '0.1.0' }))
    writeFileSync(join(project, 'fx', 'main.js'), "export default { name: '@jane/fx' }\n")
    assert.equal(await sendBlueprint({ ...args, extensionDirs: [join(project, 'fx')] }), 'sent')
    assert.equal(asked[0].url, '/dev/backend/blueprint')
    assert.equal(asked[0].auth, 'Bearer TKN')
    assert.equal((await readRegistryAuth('https://uniweb.app'))?.token, 'UNIWEB-SESSION')
    assert.deepEqual(asked[0].body.foundations, ['@jane/conference@0.3.0', '@jane/fx@0.1.0'])
    assert.deepEqual(Object.keys(asked[0].body.blueprint.access), ['@jane/track'])

    // Taken once: not sent again, and an edit is said, not sent.
    assert.equal(await sendBlueprint(args), 'held')
    writeFileSync(join(project, 'site', 'blueprint.yml'), 'signup: invite_only\n')
    assert.equal(await sendBlueprint(args), 'held')
    assert.equal(asked.length, 1)

    // An engine that already holds one (409) counts as taken.
    rmSync(join(dir, 'registered.json'))
    status = 409
    assert.equal(await sendBlueprint(args), 'held')
  } finally {
    await new Promise((done) => server.close(done))
    h.restore()
  }
})

test('⭐ `uniweb dev` holds blueprint.yml back while the engine would leave a line out, and sends it once the foundation declares the type', async () => {
  const h = home()
  const { createServer } = await import('node:http')
  const asked = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      asked.push(JSON.parse(body))
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ applied: true, left_out: [] }))
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    const { sendBlueprint } = await import('../src/engine/dev.js')
    const project = mkdtempSync(join(tmpdir(), 'uw-engine-bp-wait-'))
    mkdirSync(join(project, 'site'))
    mkdirSync(join(project, 'src', 'sections'), { recursive: true })
    writeFileSync(join(project, 'site', 'blueprint.yml'), "publicQueries:\n  '@uniweb/catalog': { whole: true }\n")
    writeFileSync(join(project, 'src', 'package.json'), JSON.stringify({ name: 'src', version: '0.1.0', main: './_entry.generated.js' }))
    writeFileSync(join(project, 'src', 'main.js'), "export default { name: '@jane/club' }\n")
    const dir = engine('club')
    writeFileSync(join(dir, 'cli-token'), 'TKN\n')
    const args = { siteDir: join(project, 'site'), foundationDir: join(project, 'src'), dir, info: { api: `${origin}/api`, cli_token: 'cli-token' } }

    // No section reads the catalog yet: the engine would leave the line out for good, so it waits.
    assert.equal(await sendBlueprint(args), 'waiting')
    assert.equal(asked.length, 0)

    // A section type that reads it: now it is sent.
    mkdirSync(join(project, 'src', 'sections', 'Offer'))
    writeFileSync(join(project, 'src', 'sections', 'Offer', 'index.jsx'), 'export default () => null\n')
    writeFileSync(join(project, 'src', 'sections', 'Offer', 'meta.js'), "export default { data: { store: { schema: '@uniweb/catalog', whole: true } } }\n")
    assert.equal(await sendBlueprint(args), 'sent')
    assert.deepEqual(Object.keys(asked[0].blueprint.publicQueries), ['@uniweb/catalog'])
  } finally {
    await new Promise((done) => server.close(done))
    h.restore()
  }
})

test('⭐ the release’s images are loaded once per archive, and only for this machine', async () => {
  const h = home()
  try {
    const dir = engine('club')
    assert.deepEqual(await local.loadImages(dir), {}, 'no archive: images built or pulled another way')

    const other = process.arch === 'arm64' ? 'amd64' : 'arm64'
    writeFileSync(join(dir, `images-${other}.tar.gz`), 'x')
    assert.match((await local.loadImages(dir)).error, new RegExp(`for ${other}, not this machine`))

    // Already loaded: the marker names this archive as it is, so nothing runs.
    const mine = process.arch === 'arm64' ? 'arm64' : 'amd64'
    writeFileSync(join(dir, `images-${mine}.tar.gz`), 'y')
    const { statSync } = await import('node:fs')
    const { size, mtimeMs } = statSync(join(dir, `images-${mine}.tar.gz`))
    writeFileSync(join(dir, '.images-loaded'), `images-${mine}.tar.gz:${size}:${Math.round(mtimeMs)}\n`)
    assert.deepEqual(await local.loadImages(dir), {})
  } finally {
    h.restore()
  }
})

test('the engine’s guide is the AGENTS.md its files carry, else its README', () => {
  const h = home()
  try {
    const dir = engine('club')
    assert.equal(local.engineGuidePath(dir), null)
    writeFileSync(join(dir, 'README.md'), '# r\n')
    assert.equal(local.engineGuidePath(dir), join(dir, 'README.md'))
    writeFileSync(join(dir, 'AGENTS.md'), '# a\n')
    assert.equal(local.engineGuidePath(dir), join(dir, 'AGENTS.md'))
  } finally {
    h.restore()
  }
})

test('⭐ a template’s foundation keeps its name and loses its scope, which is the developer’s workspace’s', async () => {
  const { ensureFoundationName } = await import('../src/utils/foundation-name.js')
  const dir = mkdtempSync(join(tmpdir(), 'uw-scope-'))
  writeFileSync(join(dir, 'main.js'), "// name: '@not/this'\nexport default {\n  name: '@proximify/courses',\n  vars: { name: '@x/y' },\n}\n")
  assert.deepEqual(ensureFoundationName(dir, 'mine'), { unscoped: '@proximify' })
  assert.equal(readFileSync(join(dir, 'main.js'), 'utf8'), "// name: '@not/this'\nexport default {\n  name: 'courses',\n  vars: { name: '@x/y' },\n}\n")
  // A bare name is kept as it is.
  assert.deepEqual(ensureFoundationName(dir, 'mine'), {})
  assert.match(readFileSync(join(dir, 'main.js'), 'utf8'), /name: 'courses'/)
})

test('⛔ `uniweb engine` and create’s engine step load nothing of @uniweb/build: they run from a global install, before any project is installed', async () => {
  const { readFileSync: read } = await import('node:fs')
  const { dirname: dir, resolve: res } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const src = res(dir(fileURLToPath(import.meta.url)), '..', 'src')
  const seen = new Set()
  const reached = []
  const walk = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    // Static imports only: a dynamic `import()` loads when its command runs, inside a project.
    for (const m of read(file, 'utf8').matchAll(/^import\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
      const spec = m[1]
      if (spec.startsWith('@uniweb/build') || spec.endsWith('/discover.js')) reached.push(`${file.slice(src.length)} → ${spec}`)
      if (spec.startsWith('.')) walk(res(dir(file), spec))
    }
  }
  for (const entry of ['commands/engine.js', 'engine/verbs.js', 'engine/setup.js', 'engine/local.js']) walk(res(src, entry))
  assert.deepEqual(reached, [])
})

test('⭐ once the dev server listens, the engine is told the site’s origin, with its own owner token; an engine without the route is left alone', async () => {
  const h = home()
  const { createServer } = await import('node:http')
  const asked = []
  let status = 200
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      asked.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(status === 200 ? { origin: 'http://localhost:5173' } : { title: 'Not Found' }))
    })
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  try {
    const { tellEngineSite } = await import('../src/engine/dev.js')
    const dir = engine('conf')
    writeFileSync(join(dir, 'cli-token'), 'OWNER\n')
    const info = { api: `http://127.0.0.1:${server.address().port}/api`, cli_token: 'cli-token' }
    assert.equal(await tellEngineSite({ dir, info, url: 'http://localhost:5173/' }), 'told')
    assert.deepEqual(asked[0], { method: 'PUT', url: '/dev/backend/site', auth: 'Bearer OWNER', body: { origin: 'http://localhost:5173' } })
    status = 404
    assert.equal(await tellEngineSite({ dir, info, url: 'http://localhost:5173/' }), 'unsupported')
  } finally {
    await new Promise((done) => server.close(done))
    h.restore()
  }
})

describe('the engine on Apple’s container', async () => {
  const container = await import('../src/engine/container.js')
  const { runnerHostOf } = await import('../src/engine/dev.js')

  test('⭐ a folder runs on the container system its .env names, and one naming none is Docker’s', () => {
    const h = home()
    try {
      assert.equal(local.containerOf(engine('old', { env: 'ENGINE_PORT=4100\n' })), 'docker')
      assert.equal(local.containerOf(engine('apple', { env: 'ENGINE_CONTAINER=apple\n' })), 'apple')
    } finally {
      h.restore()
    }
  })

  test('a container system that is not one is refused, naming the two', () => {
    assert.match(local.chooseContainer('podman').problem, /--container takes docker or apple, not podman/)
  })

  test('⭐ the runner’s address moves to the gateway, its port and path kept; compute off stays off', () => {
    assert.equal(local.runnerUrlFor('http://host.docker.internal:4300/_compute', '192.168.65.1'), 'http://192.168.65.1:4300/_compute')
    assert.equal(local.runnerUrlFor('', '192.168.65.1'), null)
    assert.equal(local.runnerUrlFor('http://host.docker.internal:4300/_compute', null), null)
  })

  test('⭐ the runner listens at the address its URL names when that is one, else on loopback', () => {
    assert.equal(runnerHostOf('http://192.168.65.1:4300/_compute'), '192.168.65.1')
    assert.equal(runnerHostOf('http://host.docker.internal:4300/_compute'), null)
    assert.equal(runnerHostOf(undefined), null)
  })

  test('⭐ the run follows the contract: the image compose.yaml names, loopback ports, the .env, one volume, the folder', () => {
    const h = home()
    try {
      const dir = engine('club')
      writeFileSync(join(dir, 'compose.yaml'), 'services:\n  engine:\n    image: uniweb-engine:local\n')
      const env = {
        ENGINE_NAME: 'club',
        ENGINE_HANDLE: 'jane',
        ENGINE_PORT: '4100',
        ENGINE_APP_PORT: '4101',
        UNIWEBD_FUNCTIONS_URL: 'http://192.168.65.1:4300/_compute',
      }
      const image = container.engineImage(dir)
      assert.equal(image, 'uniweb-engine:local')
      const args = container.runArgs({ dir, env, image })
      assert.deepEqual(args.slice(0, 4), ['run', '-d', '--name', 'uniweb-engine-club'])
      assert.ok(args.includes('--init'))
      assert.ok(args.includes('127.0.0.1:4100:4100') && args.includes('127.0.0.1:4101:4101'), 'loopback only')
      for (const pair of ['ENGINE_HANDLE=jane', 'ENGINE_PORT=4100', 'ENGINE_APP_PORT=4101', 'UNIWEBD_FUNCTIONS_URL=http://192.168.65.1:4300/_compute']) {
        assert.ok(args.includes(pair), pair)
      }
      assert.ok(!args.some((a) => a.startsWith('ENGINE_STRIPE_LISTEN_SECRET')), 'unset: not passed')
      assert.ok(!args.some((a) => a.startsWith('UNIWEBD_ENGINE_HOST')), 'unset: not passed')
      // The gateway, where the engine checks in when its backend is on this machine.
      assert.ok(container.runArgs({ dir, env: { ...env, UNIWEBD_ENGINE_HOST: '192.168.65.1' }, image }).includes('UNIWEBD_ENGINE_HOST=192.168.65.1'))
      assert.ok(args.includes('uniweb-engine-club-data:/var/lib/postgresql'))
      assert.ok(args.includes(`${dir}:/engine-out`))
      assert.equal(args.at(-1), 'uniweb-engine:local')
    } finally {
      h.restore()
    }
  })

  test('a compose.yaml naming no engine image gives none', () => {
    const h = home()
    try {
      const dir = engine('club')
      assert.equal(container.engineImage(dir), null)
    } finally {
      h.restore()
    }
  })
})

test('a port fetch refuses is never picked, so an engine on it is never unreachable', async () => {
  assert.equal(await local.freePorts(4190, 1), 4191)
  assert.equal(await local.freePorts(4189, 2, new Set()) !== 4189, true, '4189 and 4190 together: 4190 is refused')
})

describe('the CLI never signs in to the engine [Diego, 2026-11-30]', () => {
  test('⭐ the registration runs as its own process: aimed at the engine, with its key, in its home org', async () => {
    const { engineProcessEnv } = await import('../src/engine/dev.js')
    const base = { PATH: '/bin', UNIWEB_SERVER: 'https://uniweb.app', UNIWEB_WORKSPACE: '@mine' }
    const env = engineProcessEnv({ api: 'http://127.0.0.1:7001/api', home_org: 'jane' }, 'KEY', base)
    assert.equal(env.UNIWEB_SERVER, 'http://127.0.0.1:7001')
    assert.equal(env.UNIWEB_TOKEN, 'KEY')
    assert.equal(env.UNIWEB_WORKSPACE, '@jane')
    assert.equal(env.PATH, '/bin')
    assert.equal(base.UNIWEB_SERVER, 'https://uniweb.app', 'the parent\'s own environment is left as it was')
    // An engine with no home org: the developer's own workspace is not carried to it.
    assert.equal('UNIWEB_WORKSPACE' in engineProcessEnv({ api: 'http://127.0.0.1:7001/api' }, 'KEY', base), false)
  })

  test('⛔ with no key from the engine, nothing is registered', async () => {
    const h = home()
    try {
      const { registerTypes } = await import('../src/engine/dev.js')
      const dir = engine('nokey')
      const foundation = mkdtempSync(join(tmpdir(), 'uw-engine-nokey-'))
      writeFileSync(join(foundation, 'package.json'), JSON.stringify({ name: 'src', version: '0.1.0' }))
      writeFileSync(join(foundation, 'main.js'), "export default { name: '@jane/club' }\n")
      assert.equal(await registerTypes({ foundationDir: foundation, dir, info: { api: 'http://127.0.0.1:1/api' } }), 'nokey')
      assert.equal(existsSync(join(dir, 'registered.json')), false)
    } finally {
      h.restore()
    }
  })

  test('an engine on this machine is known by its origin, whatever the path', () => {
    const h = home()
    try {
      engine('club', { info: { api: 'http://127.0.0.1:7001/api' } })
      assert.equal(local.engineAtOrigin('http://127.0.0.1:7001')?.name, 'club')
      assert.equal(local.engineAtOrigin('http://127.0.0.1:7001/dev/x')?.name, 'club')
      assert.equal(local.engineAtOrigin('http://127.0.0.1:7002'), null)
      assert.equal(local.engineAtOrigin('https://uniweb.app'), null)
      assert.equal(local.engineAtOrigin(null), null)
    } finally {
      h.restore()
    }
  })

  test('⛔ a sign-in an earlier setup left on an engine stops a backend command, naming the login; a process aimed at it goes through', async () => {
    const h = home()
    const saved = process.env.UNIWEB_SERVER
    delete process.env.UNIWEB_SERVER
    try {
      engine('club', { info: { api: 'http://127.0.0.1:7001/api' } })
      const { writeRegistryAuth } = await import('../src/utils/registry-auth.js')
      const { resolveBackendOrigin } = await import('../src/backend/client.js')
      await writeRegistryAuth({ origin: 'http://127.0.0.1:7001', token: 'LEFT-BY-SETUP' })
      assert.throws(() => resolveBackendOrigin(), /signed in to http:\/\/127\.0\.0\.1:7001, the engine club on this machine.*Sign in to Uniweb: uniweb login/s)
      // How `uniweb dev` registers there: its own process, aimed with UNIWEB_SERVER.
      process.env.UNIWEB_SERVER = 'http://127.0.0.1:7001'
      assert.equal(resolveBackendOrigin(), 'http://127.0.0.1:7001')
      delete process.env.UNIWEB_SERVER
      // CONTROL: signed in to Uniweb, a command goes there.
      await writeRegistryAuth({ origin: 'https://uniweb.app', token: 'UNIWEB' })
      assert.equal(resolveBackendOrigin(), 'https://uniweb.app')
    } finally {
      if (saved === undefined) delete process.env.UNIWEB_SERVER
      else process.env.UNIWEB_SERVER = saved
      h.restore()
    }
  })

  test('⛔ `uniweb login` refuses an engine on this machine, and signs in to nothing', () => {
    const h = home()
    try {
      engine('club', { info: { api: 'http://127.0.0.1:7001/api' } })
      const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js')
      const { UNIWEB_SERVER: _s, UNIWEB_TOKEN: _t, ...env } = process.env
      const r = spawnSync(process.execPath, [CLI, 'login', '--server', 'http://127.0.0.1:7001', '--non-interactive'], {
        cwd: h.dir,
        encoding: 'utf8',
        env: { ...env, HOME: h.dir, CI: '1', NO_COLOR: '1' },
        timeout: 60_000,
      })
      assert.equal(r.status, 2, r.stdout + r.stderr)
      assert.match(r.stderr, /is the engine club on this machine, and the CLI doesn't sign in to it/)
      assert.equal(existsSync(join(h.dir, '.uniweb', 'registry-auth.json')), false)
    } finally {
      h.restore()
    }
  })
})

test('⭐ the site\'s foundation is the one site.yml names, by the shared rule: never the workspace\'s first', async () => {
  const { foundationOf } = await import('../src/engine/dev.js')
  const ws = mkdtempSync(join(tmpdir(), 'uw-foundation-of-'))
  try {
    // `courses` comes first in the workspace; the site names `@acme/academic`, as the solutions repo's sites do.
    for (const [dir, name] of [['courses', '@acme/courses'], ['academic', '@acme/academic']]) {
      mkdirSync(join(ws, dir), { recursive: true })
      writeFileSync(join(ws, dir, 'package.json'), JSON.stringify({ name, version: '0.1.0' }))
    }
    const site = join(ws, 'site')
    mkdirSync(site, { recursive: true })
    writeFileSync(join(site, 'package.json'), JSON.stringify({ name: 'site', dependencies: { '@acme/academic': 'file:../academic' } }))
    writeFileSync(join(site, 'site.yml'), "foundation: '@acme/academic'\n")
    assert.equal(foundationOf(site), join(ws, 'academic'))

    // A foundation that isn't on this machine, or that loads by URL, registers nothing: no guess.
    writeFileSync(join(site, 'site.yml'), "foundation: '@acme/nowhere'\n")
    assert.equal(foundationOf(site), null)
    writeFileSync(join(site, 'site.yml'), 'foundation: https://cdn.example/foundation.js\n')
    assert.equal(foundationOf(site), null)
  } finally {
    rmSync(ws, { recursive: true, force: true })
  }
})

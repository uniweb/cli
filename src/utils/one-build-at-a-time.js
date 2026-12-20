/**
 * ⭐ BUILDS OF ONE PROJECT TAKE TURNS. A foundation or a site is built into its own `dist/`, so a
 * build of it started while another is running waits for that one to end.
 *
 * Nobody has to ask for two at once. Two sites that share a foundation, built side by side
 * (`pnpm -r build`, two terminals, an agent's build in the background), each bring the foundation
 * up to date first, and the second finds it current when its turn comes (`ensureFoundationFresh`).
 * ⛔ Until 2026-12-20 both rebuilt it, one emptying the `dist/` the other was reading; and since
 * Vite 8.4 refuses a second build of a project while one is running, the second site's build
 * failed, with advice to pass a flag `uniweb build` doesn't have.
 *
 * A turn is a file in the nearest `node_modules`, which no build reads and nothing watches. It names
 * the process that has the turn, which touches it every two seconds. A file whose process is gone
 * was left by a build that was killed, and so was one that stays untouched for half a minute, since a
 * process id is used again: the next build takes either over.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const LOOK_EVERY = 200
const TOUCH_EVERY = 2_000
const LEFT_AFTER = 30_000

// The turns this process has. A file that names this process and isn't one of them was left by an
// earlier process with the same id, as the builds of one container often have.
const ours = new Set()

/**
 * Run `build`, the build of the project in `dir`, once nobody else is building it.
 *
 * ⛔ Never around something that builds `dir` through this function again, in this process or in one
 * it starts: the inner build would wait for the outer one.
 *
 * @template T
 * @param {string} dir - the project's folder
 * @param {() => Promise<T>} build
 * @param {Object} [options]
 * @param {(holder: { pid: number|null }) => void} [options.onWait] - called once, with the process
 *   that has the turn, when the wait is long enough to mention
 * @param {number} [options.leftAfter] - how long a file may stay untouched, in ms
 * @returns {Promise<T>} what `build` returns
 */
export async function oneBuildAtATime(dir, build, { onWait, leftAfter = LEFT_AFTER } = {}) {
  const file = turnFile(dir)
  // With nowhere to keep a turn (no `node_modules`, or one that can't be written to), builds go as they come.
  if (!file || !(await takeTurn(file, { onWait, leftAfter }))) return build()

  const giveBack = () => {
    if (ours.delete(file) && readHolder(file)?.pid === process.pid) rmSync(file, { force: true })
  }
  const beat = setInterval(() => touch(file), TOUCH_EVERY)
  beat.unref()
  process.once('exit', giveBack) // a build that fails may end the process where it is
  try {
    return await build()
  } finally {
    clearInterval(beat)
    process.off('exit', giveBack)
    giveBack()
  }
}

/** The file that holds the turn of the project in `dir`, or null when no `node_modules` is above it. */
function turnFile(dir) {
  const project = realpathSync(dir)
  const name = `${createHash('sha256').update(project).digest('hex').slice(0, 16)}.json`
  for (let at = project; ; at = dirname(at)) {
    if (existsSync(join(at, 'node_modules'))) return join(at, 'node_modules', '.uniweb-temp', 'builds', name)
    if (dirname(at) === at) return null
  }
}

/** Wait for the turn. True when it is this process's, false when it can't be written. */
async function takeTurn(file, { onWait, leftAfter }) {
  let looks = 0
  let touched
  let watched = 0 // how long the file has stayed as it is, by our own looks: a laptop may have slept
  try {
    mkdirSync(dirname(file), { recursive: true })
    for (;;) {
      try {
        writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: 'wx' })
        ours.add(file) // in the same breath, for another build in this process that looks next
        return true
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }
      const holder = readHolder(file)
      if (!holder) continue // its build has just ended
      if (holder.touched !== touched) watched = 0
      touched = holder.touched
      if (isGone(holder, file) || watched >= leftAfter) {
        rmSync(file, { force: true })
        continue
      }
      // On the second look: the first often finds someone who only checks that a build is current.
      if (++looks === 2) onWait?.({ pid: holder.pid })
      await sleep(LOOK_EVERY)
      watched += LOOK_EVERY
    }
  } catch {
    return false
  }
}

/** Who has the turn, null when nobody does. Its `pid` is null while the file is being written. */
function readHolder(file) {
  try {
    const touched = statSync(file).mtimeMs
    const text = readFileSync(file, 'utf8')
    return { pid: text ? JSON.parse(text).pid : null, touched }
  } catch {
    return existsSync(file) ? { pid: null } : null
  }
}

function isGone({ pid }, file) {
  if (pid === null) return false
  if (pid === process.pid) return !ours.has(file)
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return err?.code !== 'EPERM' // alive, and someone else's
  }
}

function touch(file) {
  try {
    const now = new Date()
    utimesSync(file, now, now)
  } catch {
    // Taken over, or its folder is gone: the build goes on without it.
  }
}

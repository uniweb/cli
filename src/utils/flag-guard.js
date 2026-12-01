/**
 * Reject unrecognized flags on the backend verbs.
 *
 * Every one of these commands can send data to, or authenticate against, a remote
 * host — and the CLI resolves flags by scanning argv for a literal, so a flag it
 * does not recognize does not fail: it *disappears*, and the thing it was meant to
 * change silently keeps its default.
 *
 * Tolerable for a cosmetic flag; dangerous for any flag that aims the command or picks
 * its identity. This turns that class into one sentence.
 *
 * ⛔ **A backend flag and `--token` are NOT flags of these verbs** *(2026-09-21)*. Every
 * backend verb goes to the backend you are logged in to, with that login's session:
 * switching and signing in are `uniweb login` (`--server`, `--token`), and a script
 * aims one process with UNIWEB_SERVER + UNIWEB_TOKEN. Passed to a verb, each is an
 * unknown flag — and this guard is what makes that a loud error, with a pointer to the
 * login, instead of a command that quietly runs against wherever and as whoever you
 * happen to be. `--server` stays on `forget`, where it SELECTS which backend's records
 * to remove. ⛔ *The flag was `--backend` until 2026-10-07, renamed so it is not read as
 * a site's `backend` service; `--backend` is refused everywhere, naming `--server`.*
 *
 * ⚠️ A wrong rejection is worse than a missed one — it breaks an invocation that
 * works — so the per-command lists must be complete, INCLUDING flags read by
 * helpers rather than by the command file itself. Two live examples: `--no-validate`
 * is consumed inside `utils/conformance.js`, and `--yes` inside
 * `backend/foundation-bring-along.js`. Grepping only the command's own source
 * misses both. When you add a flag anywhere on one of these paths, add it here.
 */

import { findUnknownFlags, didYouMean } from './args.js'

/** Accepted by every command, wherever they are actually consumed. */
const GLOBAL = ['--non-interactive', '--help', '-h']

/**
 * Login-method flags. Any verb that can hit an unauthenticated backend may fall
 * into `ensureRegistryAuth`, which hands `args` to the login picker — so these are
 * genuinely reachable from all of them, not just from `uniweb login`.
 */
const AUTH = ['--browser', '--password', '--token-paste']

/**
 * Flags a verb inherits by importing `commands/deploy.js` for `resolveSiteDir`.
 * Inert on these verbs, and listed rather than filtered:
 * accepting a flag that does nothing is exactly the pre-guard behaviour, while
 * rejecting one that works is a broken command. The guard's job is catching
 * `--backed`, not policing inert-but-valid spellings.
 */
const VIA_DEPLOY = ['--target', '--host', '--no-save']

/**
 * Per-verb flag sets. Derived by scanning each command for dash-literals AND the
 * helpers it calls — not from the help text, which has drifted from the parser in
 * both directions (`--yes` is documented on `publish` and consumed two files away).
 */
const VERBS = {
  push: [
    '--all', '--org', '--dry-run', '--force',
    '--foundation', '--output', '-o', '--personal',
    // read in utils/conformance.js and backend/site-sync.js respectively —
    // neither appears in push.js
    '--no-validate', '--yes',
    // via backend/foundation-bring-along.js, which push runs since 2026-08-19 —
    // one of the three flags that skip its prompts. Found by
    // flag-guard-coverage.test.js the moment push gained the import, which is
    // exactly the hand-enumeration failure that test exists to catch.
    '--no-verify',
    // ship content against the already-released code, releasing nothing — or
    // release above a newer registered version instead of stopping (both bring-along)
    '--no-release', '--bump',
    // commit the site's content first, with this message (backend/site-sync.js)
    '--commit', '-m', '--message',
    // send the folders mounted from other repositories as they are (backend/mounts-before-sending.js)
    '--mounts-as-is', ...VIA_DEPLOY
  ],
  publish: [
    '--org', '--dry-run', '--force', '--foundation',
    '--personal',
    // read in utils/conformance.js, backend/site-sync.js, and
    // backend/foundation-bring-along.js — none appear in publish.js
    '--no-validate', '--yes', '--no-verify', '--no-release', '--bump',
    '--commit', '-m', '--message', '--mounts-as-is', ...VIA_DEPLOY
  ],
  pull: [
    '--content-only', '--dry-run', '--force',
    '--no-assets',
    '--no-records', '--no-delete', '--no-prune',
    // via backend/site-sync.js (the owner resolver) and utils/conformance.js
    '--yes', '--org', '--personal', '--no-validate', ...VIA_DEPLOY
  ],
  clone: [
    '--content-only', '--no-assets', '--no-records', '--path',
    '--project', '--org', '--personal', '--no-git'
  ],
  register: [
    '--dry-run', '--json', '--output', '-o',
    '--schema-only', '--scope', '--org',
    // reach the login a register may trigger, which chooses the workspace it works in
    '--personal'
  ],
  /**
   * `forget` = remove one backend's records (`--server <url>`), or everything a
   * copied project inherited (`--all`). One of the two is required — the verb refuses
   * without it — and they exclude each other. `--non-interactive` reaches it through
   * resolveSiteDir in a workspace of several sites.
   */
  forget: ['--server', '--all'],
  /**
   * `site list | unpublish | delete | secret | admin | visit` — a workspace's sites. `--yes` confirms a write;
   * `--json` is `list`'s porcelain; `--clear` makes `secret` remove one; the workspace is
   * `--org` / `--personal`.
   */
  site: ['--json', '--yes', '--clear', '--org', '--personal'],
  /**
   * `promote <command>` — a site's Promote. `--json` is every command's porcelain; `--site` names
   * a site this project isn't synced to; `--at` and `--now` are `send`'s time; `--yes` is what
   * `start` and `resume` take in place of their question; `--connection` and `--target` are what
   * `use` chooses; `--from` and `--to` are the days `results` reads; the workspace is `--org` /
   * `--personal`.
   */
  promote: ['--json', '--site', '--at', '--now', '--yes', '--connection', '--target', '--from', '--to', '--org', '--personal'],
  status: [
    '--json', '--offline', '--dry-run',
    '--force', '--no-verify', '--no-validate', '--yes', '--org', '--personal',
    // inert here, reachable through the bring-along module status imports for
    // `resolveLocalFoundation` — listed per the over-approximation note above
    '--no-release', '--bump', ...VIA_DEPLOY,
    // inert here too, reachable through `commands/pull.js`, whose lane readers status uses
    // to ask what changed on the backend (`backend/app-changes.js`)
    '--no-assets', '--no-delete', '--no-prune', '--no-records', '--content-only'
  ],
  /**
   * `refresh` = `git pull`, then a DELEGATED `pull`.
   *
   * It forwards nothing of its own argv to that pull. So pull's own flags (`--force`,
   * `--no-delete`, `--no-prune`, `--content-only`, …) are NOT reachable from a `refresh`
   * argv and are deliberately absent here. ⚠️ `--force` especially: `refresh` is
   * read-only by design, and forwarding it would ask pull to DISCARD local work.
   *
   * The trailing group is inert on this verb but reachable through the
   * `resolveSiteDir` / `probeUnpushed` imports — listed rather than filtered, per
   * the VIA_DEPLOY note above, and required by `flag-guard-coverage.test.js`.
   */
  refresh: [
    '--no-backend', '--no-git', '--no-mounts',
    '--org', '--personal', '--dry-run', '--no-validate', '--yes', ...VIA_DEPLOY
  ],
  /**
   * `dev` = start a site's dev server, or report on (`--status`) or stop (`--stop`) the
   * running one, on that port or none (`--port`). It reaches a backend only for a site whose
   * foundation is a catalog ref, to ask where that version is served, and that asks in the
   * workspace `--org` / `--personal` name (`backend/site-preview.js` — imported lazily, so
   * `flag-guard-coverage.test.js`'s walk does not see it). ⛔ Until 2026-10-25 `dev` checked
   * no flags, and read the value of `--port 5199` as the name of a site.
   */
  dev: ['--site', '--port', '--status', '--stop', '--published', '--hidden', '--org', '--personal'],
  // Prints a file: a flag it doesn't know is a typo, not a backend it might reach.
  guide: ['--path'],
  // A directory is all it takes: the backend you are logged in to says what the engine is.
  // `--org` / `--personal` are read on the way to a login, which may pick a workspace.
  // `setup` takes the folder an engine's files are in (`--engine`) and what runs its container (`--container`),
  // `reset` wipes data only with `--yes`, and `licence --accept <version>` records the account's yes.
  engine: ['--org', '--personal', '--engine', '--container', '--yes', '--accept']
}

/**
 * `sync` is `refresh` + `push`, forwarding RAW argv to both halves — so its
 * accepted set is exactly the UNION of theirs. Derived, never hand-written.
 *
 * Hand-writing it would rot the moment either half gained a flag, and it would rot
 * in the expensive direction: `uniweb sync --no-git` and `uniweb sync --force` are
 * both documented in `sync.js`, and a union that forgot either would reject a
 * working command.
 *
 * ⭐ The union is also WHY `sync` checks and the two halves skip (`skipFlagCheck`,
 * see `sync.js`). Each half's set is a strict subset of this one, so letting them
 * re-check would have `push` reject `--no-git` and `refresh` reject `--force` —
 * both legal on `sync`. Validating once, against the union, at the only layer that
 * knows both halves are in play, is what makes the composite safe.
 */
VERBS.sync = [...new Set([...VERBS.refresh, ...VERBS.push])]

/**
 * The accepted set per verb: its own flags, plus the login-method flags every
 * backend verb can reach, plus the globals.
 *
 * Derived from each verb's IMPORT GRAPH, not from its own source and not from the
 * help text — `test/flag-guard-coverage.test.js` walks that graph and fails if a
 * verb can honour a flag this list omits. Deliberately an over-approximation: a
 * flag accepted here but inert costs nothing (it was ignored before the guard
 * existed), while one rejected here breaks a working command.
 */
/**
 * Read in the verbs' import graphs, and deliberately NOT accepted by them.
 *
 * `--token` is read by `runRegistryLogin` (utils/registry-auth.js) for
 * `uniweb login --token <bearer>`, which seeds and STORES a session. The verbs reach
 * that function through `ensureRegistryAuth`, which strips `--token` from their argv
 * first — so a static walk sees the read, and no verb can honour it.
 * `flag-guard-coverage.test.js` subtracts this list; add to it only with the same
 * proof: a read no verb's argv can reach.
 */
export const LOGIN_ONLY = ['--token']

export const VERB_FLAGS = Object.fromEntries(
  Object.entries(VERBS).map(([verb, flags]) => [
    verb,
    [...new Set([...flags, ...AUTH])]
  ])
)

/**
 * Check `args` against the verb's accepted set. Returns null when everything is
 * recognized, or a ready-to-print message naming the first offender (plus a
 * suggestion when one is close).
 *
 * Reports ONE flag rather than all of them: the first is usually the cause, and a
 * list invites skimming past the suggestion, which is the actionable half.
 *
 * @param {string} verb - a key of VERB_FLAGS
 * @param {string[]} args - the argv slice for this command
 * @returns {{ flag: string, message: string, suggestion: string|null }|null}
 */
export function checkFlags(verb, args = []) {
  const known = VERB_FLAGS[verb]
  if (!known) return null
  const all = [...known, ...GLOBAL]
  const unknown = findUnknownFlags(args, all)
  if (!unknown.length) return null

  const flag = unknown[0]
  // ⭐ `--backend`, `--server` and `--token` are not typos on these verbs — they aim a
  // command or pick its identity, which only the login does (2026-09-21), and `--backend`
  // is `--server` since 2026-10-07. The useful answer is where each went, not "run --help".
  if (flag === '--backend' && verb === 'forget') {
    return {
      flag,
      suggestion: '--server',
      message: '`--backend` is now `--server`: uniweb forget --server <url>'
    }
  }
  if (flag === '--backend' || flag === '--server') {
    return {
      flag,
      suggestion: null,
      message: [
        `\`uniweb ${verb}\` has no \`${flag}\`: it goes to the backend you are logged in to.`,
        '  Switch with: uniweb login --server <url>',
        '  (A script can aim one process with UNIWEB_SERVER instead.)'
      ].join('\n')
    }
  }
  if (flag === '--token') {
    return {
      flag,
      suggestion: null,
      message: [
        `\`uniweb ${verb}\` has no \`--token\`: it uses the session of the backend you are logged in to.`,
        '  Sign in with a token: uniweb login --server <url> --token <bearer>',
        '  (A script can authenticate one process with UNIWEB_TOKEN instead.)'
      ].join('\n')
    }
  }
  // ⭐ `--as-org` is RETIRED (2026-09-23) with the `?as_org=` it mirrored — the request
  // names its workspace in a header now, and `--org` is the one spelling.
  if (flag === '--as-org' && all.includes('--org')) {
    return {
      flag,
      suggestion: '--org',
      message: `\`--as-org\` is retired — use \`--org @org\` (e.g. \`uniweb ${verb} --org @acme\`).`
    }
  }
  // ⭐ `status --remote` is RETIRED (2026-10-26): a status asks the backend by default, and
  // `--offline` keeps it to this machine.
  if (flag === '--remote' && verb === 'status') {
    return {
      flag,
      suggestion: null,
      message: [
        '`uniweb status` has no `--remote`: it asks the backend by default now.',
        '  Run `uniweb status`, or `uniweb status --offline` to ask nothing beyond this machine.'
      ].join('\n')
    }
  }
  // ⭐ `pull --merge` is RETIRED (2026-10-17): in a repository a pull always merges — from the
  // newest sync point the history holds (`utils/sync-point.js`) — and outside one there is
  // nothing to merge against.
  if (flag === '--merge' && verb === 'pull') {
    return {
      flag,
      suggestion: null,
      message: [
        '`uniweb pull` has no `--merge`: in a git repository a pull always merges.',
        '  Run `uniweb pull`. Outside git it takes the backend\'s version, asking first.'
      ].join('\n')
    }
  }
  const suggestion = didYouMean(flag, all)
  const lines = [`Unknown flag \`${flag}\` for \`uniweb ${verb}\`.`]
  if (suggestion) lines.push(`  Did you mean \`${suggestion}\`?`)
  lines.push(`  Run \`uniweb ${verb} --help\` for the accepted flags.`)
  return { flag, suggestion, message: lines.join('\n') }
}

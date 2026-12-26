/**
 * `uniweb register` in `@uniweb/schemas`: the package holds two sets of standard schemas, `@std` and
 * `@academic`, and the scope says which one is registered. Sent whole under the other's scope, a
 * registry would hold an `@academic/person` nobody defined.
 *
 * Run: `pnpm test` or `node --test test/`
 */

import { runVerb, tmp } from './helpers/run-verb.js' // before the verb — see the helper
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getSchemaNames as standardNames } from '@uniweb/schemas'
import { getSchemaNames as academicNames } from '@uniweb/schemas/academic'

const SCHEMAS = fileURLToPath(new URL('../../schemas', import.meta.url))
const { register } = await import('../src/commands/register.js')

async function emitted(scope) {
  const file = join(tmp('uw-reg-sets-'), 'out.uwx')
  const run = await runVerb(SCHEMAS, register, ['--scope', scope, '-o', file], { env: { UNIWEB_SERVER: 'http://registry.test' } })
  assert.equal(run.exitCode, 0, run.output)
  assert.equal(run.requests, 0, run.output)
  return readFileSync(file, 'utf8')
}
const names = (text) => [...new Set([...text.matchAll(/"name": ?"(@[a-z]+\/[a-z-]+)"/g)].map((m) => m[1]))].sort()

test('--scope @academic registers the academic set, and nothing of @std', async () => {
  assert.deepEqual(names(await emitted('@academic')), academicNames().map((n) => `@academic/${n}`).sort())
})

test('CONTROL: --scope @std registers the standard set', async () => {
  assert.deepEqual(names(await emitted('@std')), standardNames().map((n) => `@std/${n}`).sort())
})

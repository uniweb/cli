/**
 * The foundation a site declares (`src/utils/site-foundation.js`), read from its `site.yml` as
 * written.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readDeclaredFoundation } from '../src/utils/site-foundation.js'

test('reads site.yml as written, and is null without one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'uw-site-foundation-'))
  try {
    assert.equal(readDeclaredFoundation(dir), null)
    writeFileSync(join(dir, 'site.yml'), 'name: Test\nfoundation: src\n')
    assert.equal(readDeclaredFoundation(dir), 'src')
    writeFileSync(join(dir, 'site.yml'), "name: Test\nfoundation: '@acme/marketing@1.2.0'\n")
    assert.equal(readDeclaredFoundation(dir), '@acme/marketing@1.2.0', 'a catalog ref, as written')
    writeFileSync(join(dir, 'site.yml'), 'name: Test\n')
    assert.equal(readDeclaredFoundation(dir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

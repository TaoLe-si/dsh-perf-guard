import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { inject, isHeavy, readPreferences } from '../client/index.js'

const root = fileURLToPath(new URL('..', import.meta.url))

test('client preferences default to all safe optimizations and merge persisted booleans', () => {
  assert.deepEqual(readPreferences(null), {
    cv: true, clamp: true, scrollGovernor: true, autoDegrade: true, aggressiveTurns: false, motion: true,
  })
  assert.equal(readPreferences('{"clamp":false,"aggressiveTurns":true}').clamp, false)
  assert.equal(readPreferences('{"clamp":false,"aggressiveTurns":true}').aggressiveTurns, true)
  assert.equal(readPreferences('{broken json').clamp, true)
})

test('client heavy threshold covers DOM nodes, heap ratio and long conversations', () => {
  assert.equal(isHeavy({ nodes: 11999, heapRatio: 0.1, messages: 1 }), false)
  assert.equal(isHeavy({ nodes: 12000 }), true)
  assert.equal(isHeavy({ heapRatio: 0.7 }), true)
  assert.equal(isHeavy({ messages: 40 }), true)
})

test('client module uses only the official client entry shape and WorkBuddy DOM hooks', async () => {
  assert.deepEqual(inject, [])
  const source = await readFile(join(root, 'client', 'index.js'), 'utf8')
  assert.match(source, /export function apply\(ctx\)/)
  assert.match(source, /data-testid="conversation-shell"/)
  assert.match(source, /data-virtuoso-scroller/)
  assert.match(source, /data-message-request-id/)
  assert.match(source, /__workBuddyPerfGuard/)
})

test('WorkBuddy plugin manifest and marketplace agree', async () => {
  const manifest = JSON.parse(await readFile(join(root, '.codebuddy-plugin', 'plugin.json'), 'utf8'))
  const catalog = JSON.parse(await readFile(join(root, '.codebuddy-plugin', 'marketplace.json'), 'utf8'))
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'workbuddy-perf-guard')
  assert.equal(manifest.name, pkg.name)
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.client.entry, 'client/index.js')
  assert.equal(manifest.client.apiVersion, 1)
  assert.equal(catalog.name, 'workbuddy-perf-guard-marketplace')
  assert.equal(catalog.plugins[0].name, manifest.name)
  assert.equal(catalog.plugins[0].version, manifest.version)
})

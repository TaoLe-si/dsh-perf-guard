import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { __internals } from '../extension/main.mjs'

const { retryCandidate, MAX_RETRIES } = __internals
const root = fileURLToPath(new URL('..', import.meta.url))

const makeState = rows => ({ rows: new Map(rows.map(row => [row.rowId, row])) })
const header = { rowId: 1, kind: 'turnHeader', turnId: 't1', state: 'failed' }
const user = { rowId: 2, kind: 'userInput', turnId: 't1', origin: 'realUser', inputKind: 'sendText', text: 'Please retry me' }

test('retryCandidate detects a failed turn with real user input and no progress', () => {
  const candidate = retryCandidate(makeState([header, user]))
  assert.equal(candidate.header, header)
  assert.equal(candidate.input, user)
  assert.equal(MAX_RETRIES, 2)
})

test('retryCandidate refuses turns that already made visible progress', () => {
  for (const progress of [
    { rowId: 3, kind: 'assistantText', turnId: 't1', text: 'partial', state: 'complete' },
    { rowId: 3, kind: 'reasoning', turnId: 't1', text: 'thinking', state: 'complete' },
    { rowId: 3, kind: 'toolCall', turnId: 't1', toolCallId: 'c1', toolName: 'Bash' },
  ]) {
    assert.equal(retryCandidate(makeState([header, user, progress])), null, progress.kind)
  }
})

test('retryCandidate requires failed real-user input and skips slash commands', () => {
  assert.equal(retryCandidate(makeState([{ ...header, state: 'completedSuccess' }, user])), null)
  assert.equal(retryCandidate(makeState([{ ...header, state: 'completedInterrupted' }, user])), null)
  assert.equal(retryCandidate(makeState([header, { ...user, origin: 'backgroundResult' }])), null)
  assert.equal(retryCandidate(makeState([header, { ...user, text: '/compact' }])), null)
  assert.equal(retryCandidate(makeState([header, { ...user, inputKind: 'sendGoalCommand' }])), null)
  assert.equal(retryCandidate(makeState([header])), null)
})

test('manifest declares the extension host entry, grants and API protocols', async () => {
  const manifest = JSON.parse(await readFile(join(root, '.zcode-plugin', 'plugin.json'), 'utf8'))
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.name, pkg.name)
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.extension.main, './extension/main.mjs')
  assert.deepEqual(manifest.extension.grants, ['sessions.write'])
  assert.deepEqual(manifest.extension.protocols, { sessions: 1, rows: 4 })
  assert.equal(manifest.extension.activationEvents.includes('onAvailable'), true)
})

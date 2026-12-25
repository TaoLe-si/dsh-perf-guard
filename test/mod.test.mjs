import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import {
  register,
  isTransientError,
  isRetryableStopFailure,
  latestUserPrompt,
  normalizeRetryOptions,
  statusOfError,
} from '../hooks/index.js'

const root = fileURLToPath(new URL('..', import.meta.url))

function harness(options = {}) {
  const hooks = new Map()
  register((event, handler) => hooks.set(event, handler), options)
  const timers = []
  const submissions = []
  const $ = {
    clock: {
      after(ms, run) { timers.push({ ms, run }); return { cancel() {} } },
      sleep: async () => {},
    },
    prompt: { submit: async input => { submissions.push(input); return { text: input.text } } },
  }
  const next = async event => event
  return { hooks, timers, submissions, $, next }
}

async function prompt(h, session_id, text) {
  return h.hooks.get('classic.UserPromptSubmit')(
    h.$, { session_id, prompt: text, hook_event_name: 'UserPromptSubmit', cwd: '/tmp' }, h.next,
  )
}

async function failure(h, session_id, error, error_details) {
  return h.hooks.get('classic.StopFailure')(
    h.$, { session_id, hook_event_name: 'StopFailure', error, error_details, cwd: '/tmp' }, h.next,
  )
}

test('statusOfError reads numeric statuses from common error shapes', () => {
  assert.equal(statusOfError({ status: 503 }), 503)
  assert.equal(statusOfError({ response: { status: 429 } }), 429)
  assert.equal(statusOfError({ code: 'ECONNRESET' }), null)
  assert.equal(statusOfError(undefined), null)
})

test('transient classifier retries only retryable statuses and transport messages', () => {
  assert.equal(isTransientError({ status: 429 }), true)
  assert.equal(isTransientError({ status: 503, message: 'upstream overloaded' }), true)
  assert.equal(isTransientError({ message: 'upstream socket closed' }), true)
  assert.equal(isTransientError({ code: 'ETIMEDOUT' }), true)
  assert.equal(isTransientError({ status: 401, message: 'unauthorised' }), false)
  assert.equal(isTransientError({ status: 400, message: 'invalid request' }), false)
  assert.equal(isTransientError({ name: 'AbortError', message: 'This operation was aborted' }), false)
  assert.equal(isTransientError({ code: 'CONTENT_REFUSED', message: 'timeout' }), false)
})

test('main chat retries the same prompt up to the plugin-configured count', async () => {
  const h = harness({ maxRetries: 2, retryDelayMs: 800, backoffFactor: 2 })
  await prompt(h, 's1', 'please answer this')
  await failure(h, 's1', 'server_error')
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].ms, 800)
  await h.timers[0].run()
  assert.deepEqual(h.submissions, [{ text: 'please answer this', asUser: true }])

  await failure(h, 's1', 'overloaded')
  assert.equal(h.timers.length, 2)
  assert.equal(h.timers[1].ms, 1600)
  await h.timers[1].run()
  assert.equal(h.submissions.length, 2)

  await failure(h, 's1', 'server_error')
  assert.equal(h.timers.length, 2, 'must stop after maxRetries')
  assert.equal(h.submissions.length, 2)
})

test('main chat retry count and delay are read from plugin options', async () => {
  const h = harness({ maxRetries: 1, retryDelayMs: 100, backoffFactor: 3 })
  await prompt(h, 's2', 'custom prompt')
  await failure(h, 's2', 'rate_limit')
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].ms, 100)
  await failure(h, 's2', 'rate_limit')
  assert.equal(h.timers.length, 1)

  const disabled = harness({ maxRetries: 0 })
  await prompt(disabled, 's3', 'do not retry me')
  await failure(disabled, 's3', 'server_error')
  assert.equal(disabled.timers.length, 0)

  assert.deepEqual(normalizeRetryOptions({ maxRetries: 99, retryDelayMs: 1, backoffFactor: 99 }), {
    maxRetries: 10, retryDelayMs: 100, backoffFactor: 4,
  })
})

test('only transient StopFailure classes trigger main chat retry', async () => {
  assert.equal(isRetryableStopFailure({ error: 'rate_limit' }), true)
  assert.equal(isRetryableStopFailure({ error: 'overloaded' }), true)
  assert.equal(isRetryableStopFailure({ error: 'server_error' }), true)
  assert.equal(isRetryableStopFailure({ error: 'unknown', error_details: 'upstream timeout' }), true)
  assert.equal(isRetryableStopFailure({ error: 'authentication_failed' }), false)
  assert.equal(isRetryableStopFailure({ error: 'billing_error' }), false)
  assert.equal(isRetryableStopFailure({ error: 'invalid_request' }), false)
  assert.equal(isRetryableStopFailure({ error: 'max_output_tokens' }), false)

  const h = harness({ maxRetries: 2 })
  await prompt(h, 's4', 'bad auth')
  await failure(h, 's4', 'authentication_failed')
  assert.equal(h.timers.length, 0)
})

test('successful Stop resets the retry budget and a new user prompt starts a new turn', async () => {
  const h = harness({ maxRetries: 1 })
  await prompt(h, 's5', 'first')
  await failure(h, 's5', 'server_error')
  assert.equal(h.timers.length, 1)
  await prompt(h, 's5', 'second prompt')
  await failure(h, 's5', 'server_error')
  assert.equal(h.timers.length, 2)
  assert.deepEqual(h.submissions, [])
  await h.timers[1].run()
  assert.deepEqual(h.submissions, [{ text: 'second prompt', asUser: true }])
  await h.hooks.get('classic.Stop')(h.$, { session_id: 's5' }, h.next)
  await failure(h, 's5', 'server_error')
  assert.equal(h.timers.length, 3)
})

test('latestUserPrompt can recover the prompt when the plugin did not see UserPromptSubmit', async () => {
  assert.equal(latestUserPrompt([{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'hi' }]), 'hello')
  assert.equal(latestUserPrompt('not-an-array'), '')
  const timers = []
  const submissions = []
  const hooks = new Map()
  register((event, handler) => hooks.set(event, handler), { maxRetries: 1 })
  const $ = {
    clock: { after(ms, run) { timers.push({ ms, run }) }, sleep: async () => {} },
    prompt: { submit: async input => { submissions.push(input) } },
    session: { messages: async () => [{ role: 'user', text: 'recovered prompt' }] },
  }
  await hooks.get('classic.StopFailure')($, { session_id: 's6', error: 'server_error' }, async e => e)
  assert.equal(timers.length, 1)
  await timers[0].run()
  assert.deepEqual(submissions, [{ text: 'recovered prompt', asUser: true }])
})

test('model.complete middleware uses the same configured retry budget', async () => {
  const handlers = []
  register((event, handler) => handlers.push({ event, handler }), { maxRetries: 2, retryDelayMs: 800, backoffFactor: 2 })
  const delays = []
  const $ = { clock: { sleep: async ms => { delays.push(ms) } } }
  let calls = 0
  const result = await handlers.find(x => x.event === 'model.complete').handler($, { prompt: 'hi' }, async () => {
    calls += 1
    if (calls < 3) throw Object.assign(new Error('upstream overloaded'), { status: calls === 1 ? 429 : 503 })
    return { text: 'done' }
  })
  assert.deepEqual(result, { text: 'done' })
  assert.equal(calls, 3)
  assert.deepEqual(delays, [800, 1600])

  const h = harness({ maxRetries: 1 })
  let attempts = 0
  await assert.rejects(h.hooks.get('model.complete')(h.$, {}, async () => {
    attempts += 1
    throw Object.assign(new Error('gateway timeout'), { status: 504 })
  }), /gateway timeout/)
  assert.equal(attempts, 2)
})

test('manifest exposes retry count as a plugin-owned option', async () => {
  const manifest = JSON.parse(await readFile(join(root, '.codebuddy-plugin', 'plugin.json'), 'utf8'))
  assert.equal(manifest.userConfig.maxRetries.type, 'number')
  assert.equal(manifest.userConfig.maxRetries.default, 2)
  assert.ok(manifest.userConfig.retryDelayMs.default > 0)
  assert.ok(manifest.userConfig.backoffFactor.default >= 1)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register, isTransientError, statusOfError, __internals } from '../hooks/index.js'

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

test('model.complete middleware retries a transient failure twice with bounded delays', async () => {
  const handlers = []
  register((event, handler) => { handlers.push({ event, handler }) })
  assert.equal(handlers.length, 1)
  assert.equal(handlers[0].event, 'model.complete')
  const delays = []
  const $ = { clock: { sleep: async ms => { delays.push(ms) } } }
  let calls = 0
  const result = await handlers[0].handler($, { prompt: 'hi' }, async () => {
    calls += 1
    if (calls < 3) {
      const error = new Error('upstream overloaded')
      error.status = calls === 1 ? 429 : 503
      throw error
    }
    return { text: 'done' }
  })
  assert.deepEqual(result, { text: 'done' })
  assert.equal(calls, 3)
  assert.deepEqual(delays, [800, 2000])
  assert.equal(__internals.MAX_RETRIES, 2)
})

test('model.complete middleware does not retry permanent failures or exceed the budget', async () => {
  const handlers = []
  register((event, handler) => handlers.push(handler))
  let calls = 0
  await assert.rejects(handlers[0]({ clock: { sleep: async () => {} } }, {}, async () => {
    calls += 1
    throw Object.assign(new Error('unauthorised'), { status: 401 })
  }), /unauthorised/)
  assert.equal(calls, 1)

  let attempts = 0
  await assert.rejects(handlers[0]({ clock: { sleep: async () => {} } }, {}, async () => {
    attempts += 1
    throw Object.assign(new Error('gateway timeout'), { status: 504 })
  }), /gateway timeout/)
  assert.equal(attempts, 3)
})

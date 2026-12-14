import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DISCOVERY_TOOL, modelCatalogMiddleware } from '../model-catalog.js'

const success = (value) => ({ isError: false, value, content: [{ type: 'text', text: value }] })
const failure = (message, info) => ({ isError: true, error: { message, ...(info ? { info } : {}) }, content: [] })

function fixture({ providers = { first: ['alpha', 'shared'], second: ['shared', 'org/beta'] }, setting, parent = { provider: 'first', model: 'alpha' } } = {}) {
  const queried = []
  const definition = {
    name: DISCOVERY_TOOL,
    description: 'Inspect the routes available for explicit subagent model selection. No arguments: authorized providers.',
    output: { schema: { type: 'string' } },
  }
  const services = {
    llm: {
      listProviders: () => Object.keys(providers).map(id => ({ id, baseURL: 'private endpoint' })),
      async listModels(provider) {
        queried.push(provider)
        const ids = providers[provider]
        if (ids instanceof Error) throw ids
        return ids.map(id => ({ id, description: 'not copied from provider metadata' }))
      },
    },
    subagentModelSelection: { allowedRoutes() {
      if (setting === 'throw') throw new Error('unavailable')
      if (setting === 'invalid') return [{ provider: 'broken' }]
      return setting
    } },
  }
  const agent = {
    options: parent === null ? {} : { ...parent },
    model: { current: () => parent },
    ctx: { get: key => services[key] },
  }
  const exec = { name: DISCOVERY_TOOL, agent, arguments: {}, definition }
  const ctx = { tools: { get: () => definition } }
  return { run: modelCatalogMiddleware(ctx), queried, services, ctx, agent, definition, exec }
}

test('one unfiltered query expands both providers and identifies the effective parent route separately', async () => {
  const f = fixture()
  let nextCalls = 0
  const result = await f.run(f.exec, async () => { nextCalls++; return success('first - First Provider') })
  assert.equal(nextCalls, 1)
  assert.deepEqual(f.queried, ['first', 'second'])
  const [catalog, policy] = result.value.split('\n\n')
  assert.match(catalog, /4 advertised models across 2 registered providers/)
  assert.match(catalog, /"first": "alpha", "shared"/)
  assert.match(catalog, /"second": "shared", "org\/beta"/)
  assert.doesNotMatch(catalog, /private endpoint|not copied/)
  assert.match(policy, /Authorized explicit child routes/)
  assert.match(policy, /parent route only; selection disabled/)
  assert.match(policy, /provider="first" model="alpha"/)
  assert.doesNotMatch(policy, /provider="second"/)
})

test('empty discovery fields produce a real catalog without mutating the arguments', async () => {
  const f = fixture({ setting: [{ provider: 'second', model: 'org/beta' }, { provider: 'first', model: 'unadvertised' }] })
  const args = Object.freeze({ model: '', provider: '' })
  const result = await f.run({ ...f.exec, arguments: args }, async () => success('first - First Provider'))
  assert.deepEqual(args, { model: '', provider: '' })
  assert.equal(result.isError, false)
  const policy = result.value.split('\n\n')[1]
  assert.match(policy, /current subagent model selection setting/)
  assert.match(policy, /provider="second" model="org\/beta"/)
  assert.match(policy, /provider="first" model="unadvertised" \(not confirmed in the host catalog\)/)
  assert.doesNotMatch(policy, /model="alpha"/)
})

test('missing parent route does not hide the catalog even when the native error carries info', async () => {
  const f = fixture({ parent: null })
  const result = await f.run(f.exec, async () => failure(
    'cannot discover child LLM routes without a parent provider and model',
    { name: 'ToolContextUnavailableError', code: 'TOOL_CONTEXT_UNAVAILABLE' },
  ))
  assert.equal(result.isError, false)
  assert.match(result.value, /4 advertised models/)
  assert.match(result.value, /no effective parent route\):\n\(none\)/)
})

test('a failed provider leaves other groups intact and an unreadable setting stays unknown', async () => {
  const f = fixture({ providers: { broken: new Error('should not leak'), empty: [], good: ['real'] }, setting: 'throw' })
  const original = { ...success('(no LLM providers)'), additionalContexts: [{ id: 'existing' }] }
  const result = await f.run(f.exec, async () => original)
  assert.match(result.value, /1 provider reads failed; partial result/)
  assert.match(result.value, /"broken": catalog unavailable/)
  assert.match(result.value, /"empty": \(no advertised models\)/)
  assert.match(result.value, /"good": "real"/)
  assert.match(result.value, /unknown: subagent model selection setting is unreadable/)
  assert.doesNotMatch(result.value, /should not leak|model="alpha"/)
  assert.equal(result.additionalContexts, original.additionalContexts)
})

test('an empty catalog discourages unchanged queries without erasing the authorized routes', async () => {
  const f = fixture({ providers: {}, setting: [{ provider: 'detached', model: 'old' }] })
  const result = await f.run(f.exec, async () => success('(no LLM providers)'))
  assert.match(result.value, /0 advertised models across 0 registered providers/)
  assert.match(result.value, /Do not repeat this unchanged query/)
  assert.match(result.value, /provider="detached" model="old" \(not confirmed in the host catalog\)/)
})

test('filters, native denials, cancellation and non-native definitions leave the original result intact', async () => {
  const f = fixture()
  const denied = failure('LLM provider "second" is not registered; available providers: first')
  const original = success('first')
  const invalidDefinition = { ...f.definition, description: 'A different tool' }
  const nonStringOutput = { ...f.definition, output: { schema: { type: 'object' } } }
  for (const [exec, result] of [
    [{ ...f.exec, arguments: { provider: 'second' } }, denied],
    [{ ...f.exec, arguments: { model: 'shared', provider: '' } }, denied],
    [{ ...f.exec, name: 'subagent' }, denied],
    [{ ...f.exec, signal: AbortSignal.abort() }, original],
    [f.exec, failure('child LLM route "second/two" is not allowed by the current subagent model selection setting')],
    [f.exec, failure('LLM provider "second" is not allowed by the current subagent model selection setting', { code: 'MODEL_ROUTE_NOT_ALLOWED' })],
    [{ ...f.exec, arguments: { provider: '', extra: '' } }, denied],
    [{ ...f.exec, agent: undefined }, denied],
    [{ ...f.exec, definition: invalidDefinition }, original],
    [{ ...f.exec, definition: nonStringOutput }, original],
  ]) assert.equal(await f.run(exec, async () => result), result)
  assert.deepEqual(f.queried, [])
})

test('a failed native lookup keeps its result when the catalog cannot be built', async () => {
  const f = fixture()
  const original = failure('cannot discover child LLM routes without a parent provider and model')
  delete f.services.llm
  assert.equal(await f.run(f.exec, async () => original), original)
  const fallback = fixture()
  const expanded = await fallback.run({ ...fallback.exec, definition: undefined }, async () => success('first'))
  assert.match(expanded.value, /4 advertised models across 2 registered providers/)
  assert.deepEqual(fallback.queried, ['first', 'second'])
})

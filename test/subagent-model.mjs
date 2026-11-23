import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'
import { switchSubagentModel } from '../subagent-model.js'

const baseRoute = Object.freeze({ provider: 'first', model: 'one' })
const alternate = Object.freeze({ provider: 'second', model: 'two' })
const changes = { ...alternate, agent: 'child' }

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { resolve, promise }
}

function fixture() {
  const live = new Map()
  const writes = []
  const validated = []
  const policies = new Map()
  const services = {
    llm: { async resolveCallConfig(selection, signal) {
      signal.throwIfAborted()
      validated.push({ ...selection })
      return { ...selection, reasoningEffort: selection.reasoningEffort ?? 'provider-default' }
    } },
    sessionProjections: {
      stateOf: (session, key) => {
        assert.equal(key, 'subagentModelSelectionPolicy')
        return policies.get(session)
      },
      snapshot: (session, keys) => {
        assert.deepEqual([...keys], ['subagent'])
        return { values: { subagent: session.identity } }
      },
    },
  }
  function agent(id, parent, root) {
    let selection = { ...baseRoute, reasoningEffort: 'old-effort' }
    const value = {
      id,
      session: {
        header: { origin: parent ? 'subagent' : 'session', parentSession: parent?.id },
        identity: { mode: 'continuable', seq: 10 },
        isOwnSeq: seq => seq >= 10,
      },
      ctx: { get: key => services[key] },
      model: {
        current: () => ({ ...selection }),
        select: next => { writes.push({ id, ...next }); selection = { ...next } },
      },
    }
    value.root = root ?? value
    live.set(id, value)
    policies.set(value.session, [baseRoute, alternate, { provider: 'third', model: 'three' }])
    return value
  }
  const root = agent('lead')
  const child = agent('child', root, root)
  const grandchild = agent('child/grandchild', child, root)
  const strangerRoot = agent('foreign-lead')
  const stranger = agent('foreign-child', strangerRoot, strangerRoot)
  const discovery = { name: 'list_subagent_models' }
  let visible = true
  let registered
  const ctx = {
    agents: { get: id => live.get(id) },
    subagents: {
      rootOf(value) { assert.equal(live.get(value.id), value); return value.root },
      async resolveName(_caller, reference, signal) { signal.throwIfAborted(); return reference },
      namesOf(value) { return { self: value.id } },
    },
    tools: {
      get: name => visible && name === discovery.name ? discovery : undefined,
      resolve() {},
      register(definition, options) { registered = { definition, options } },
    },
  }
  const call = (args, from = root, signal = new AbortController().signal) => switchSubagentModel(ctx, args, { agent: from, signal })
  return { ctx, live, writes, validated, policies, services, root, child, grandchild, stranger, agent, call,
    hideDiscovery: () => { visible = false }, registered: () => registered }
}

test('a direct parent can select a different model without changing its own route or inheriting its effort', async () => {
  const f = fixture()
  const prepared = f.child.model.current()
  const request = Object.freeze({ ...changes })
  assert.deepEqual(await f.call(request), { agent: 'child', ...alternate, changed: true })
  assert.deepEqual(f.validated, [alternate])
  assert.deepEqual(f.writes, [{ id: 'child', ...alternate }])
  assert.deepEqual(f.child.model.current(), alternate)
  assert.deepEqual(prepared, { ...baseRoute, reasoningEffort: 'old-effort' })
  assert.deepEqual(f.root.model.current(), prepared)
  assert.deepEqual(await f.call(request), { agent: 'child', ...alternate, changed: false })
  assert.equal(f.writes.length, 1)
})

test('a child can select its own route and explicit reasoning effort', async () => {
  const f = fixture()
  const choice = { ...alternate, reasoningEffort: 'high' }
  assert.deepEqual(await f.call({ ...alternate, reasoning_effort: 'high' }, f.child), { agent: 'child', ...choice, changed: true })
  assert.deepEqual(f.child.model.current(), choice)
  assert.equal(f.root.model.current().model, 'one')
})

test('fresh context-bound service proxies do not invalidate an otherwise live switch', async () => {
  const f = fixture()
  const readService = f.child.ctx.get
  f.child.ctx = { get: name => name === 'llm' ? { ...readService(name) } : readService(name) }
  assert.notEqual(f.child.ctx.get('llm'), f.child.ctx.get('llm'))
  assert.equal((await f.call(changes)).changed, true)
  assert.equal(f.child.model.current().provider, 'second')
})

test('closed, external, inherited, root, unrelated and non-direct targets are rejected without invoking a provider', async () => {
  const f = fixture()
  const external = f.agent('external', f.root, f.root)
  external.session.identity.mode = 'one-shot'
  const inherited = f.agent('inherited', f.root, f.root)
  inherited.session.identity.seq = 2
  const ordinary = f.agent('ordinary', f.root, f.root)
  ordinary.session.header.origin = 'fork'
  const sibling = f.agent('sibling', f.root, f.root)
  for (const agent of ['cold', 'lead', f.stranger.id, f.grandchild.id, external.id, inherited.id, ordinary.id]) {
    await assert.rejects(f.call({ ...alternate, agent }), /live local subagent/)
  }
  await assert.rejects(f.call({ ...alternate, agent: sibling.id }, f.child), /live local subagent/)
  await assert.rejects(f.call(alternate), /does not switch the main session/)
  assert.deepEqual(f.validated, [])
  assert.deepEqual(f.writes, [])
})

test('both recorded policies must authorize the exact route; unsupported scopes and malformed arguments fail closed', async () => {
  const f = fixture()
  f.policies.set(f.root.session, [baseRoute])
  await assert.rejects(f.call(changes), /not authorized by The calling session/)
  f.policies.set(f.root.session, [baseRoute, alternate])
  f.policies.set(f.child.session, [baseRoute])
  await assert.rejects(f.call(changes), /not authorized by The target session/)
  f.policies.set(f.child.session, null)
  await assert.rejects(f.call(changes), /no recorded subagent model policy.*Plugins > Subagents/)
  f.policies.delete(f.child.session)
  await assert.rejects(f.call(changes), /Cannot read The target session/)
  f.hideDiscovery()
  await assert.rejects(f.call(changes), /unavailable in this agent scope/)
  for (const args of [null, {}, { ...changes, provider: ' ' }, { ...changes, reasoning_effort: '' }, { ...changes, sessionId: 'injected' }]) {
    await assert.rejects(f.call(args), /non-empty provider and model/)
  }
  assert.deepEqual(f.validated, [])
  assert.deepEqual(f.writes, [])
})

test('the target adapter can reject an invalid model or reasoning effort without changing the selection', async () => {
  const f = fixture()
  f.services.llm.resolveCallConfig = async () => { throw new Error('Unsupported reasoning effort') }
  await assert.rejects(f.call({ ...changes, reasoning_effort: 'unknown' }), /Unsupported reasoning effort/)
  assert.equal(f.child.model.current().model, 'one')
  assert.deepEqual(f.writes, [])
})

test('revalidates ownership, cancellation, tool visibility and authorization after asynchronous route validation', async () => {
  const cases = [
    [f => { f.live.delete(f.child.id) }, /live local subagent/],
    [f => { f.agent(f.child.id, f.root, f.root) }, /live local subagent/],
    [f => { f.child.ctx.fiber = { assertActive() { throw new Error('Target is unloading') } } }, /live local subagent/],
    [f => { f.live.delete(f.root.id) }, /calling agent is no longer live/],
    [(f, c) => c.abort(), { name: 'AbortError' }],
    [f => { f.policies.set(f.child.session, [baseRoute]) }, /not authorized/],
    [f => { f.policies.set(f.root.session, null) }, /no recorded subagent model policy/],
    [f => f.hideDiscovery(), /became unavailable/],
    [f => { delete f.services.llm }, /became unavailable/],
    [f => { f.ctx.fiber = { assertActive() { throw new Error('Plugin unloaded') } } }, /Plugin unloaded/],
  ]
  for (const [interrupt, error] of cases) {
    const f = fixture()
    const controller = new AbortController()
    const entered = deferred()
    const resume = deferred()
    f.services.llm.resolveCallConfig = () => { entered.resolve(); return resume.promise }
    const result = f.call(changes, f.root, controller.signal)
    await entered.promise
    interrupt(f, controller)
    resume.resolve()
    await assert.rejects(result, error)
    assert.deepEqual(f.writes, [])
  }
})

test('a stale overlapping switch does not overwrite a more recent selection', async () => {
  const f = fixture()
  const entered = deferred()
  const resume = deferred()
  f.services.llm.resolveCallConfig = (selection) => {
    if (selection.model !== 'two') return Promise.resolve(selection)
    entered.resolve()
    return resume.promise
  }
  const slow = f.call(changes)
  await entered.promise
  await f.call({ agent: 'child', provider: 'third', model: 'three' })
  resume.resolve()
  await assert.rejects(slow, /model changed during validation/)
  assert.deepEqual(f.writes, [{ id: 'child', provider: 'third', model: 'three' }])
})

test('plugin registers the switch only when native services are present and admits it in a discovery-enabled scope', async () => {
  const f = fixture()
  const cleanups = []
  const deps = new Set(['tools', 'agents', 'subagents'])
  apply({
    webServer: { register: () => () => {} },
    inject: (services, initialize) => {
      if (services.every(service => deps.has(service))) initialize({ ...f.ctx, on() {} })
    },
    effect: start => cleanups.push(start()),
  })
  try {
    const { definition, options } = f.registered()
    assert.equal(definition.name, 'switch_subagent_model')
    assert.equal(options.when({ agent: f.root }), true)
    assert.equal(options.when({ agent: undefined }), false)
    const value = await definition.execute(changes, { agent: f.root, signal: new AbortController().signal })
    assert.match(definition.output.render(changes, value)[0].text, /next step that has not started/)
    f.hideDiscovery()
    assert.equal(options.when({ agent: f.root }), false)
  } finally {
    cleanups.forEach(cleanup => cleanup())
  }
})

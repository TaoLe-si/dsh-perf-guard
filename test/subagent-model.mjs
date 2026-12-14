import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'
import { switchSubagentModel } from '../subagent-model.js'

const baseRoute = Object.freeze({ provider: 'first', model: 'one' })
const alternate = Object.freeze({ provider: 'second', model: 'two' })
const changes = { ...alternate, agent: 'child' }
const UNAVAILABLE = Symbol('unavailable')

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
  const included = []
  const listeners = new Map()
  const services = {
    llm: { async resolveCallConfig(selection, signal) {
      signal.throwIfAborted()
      validated.push({ ...selection })
      return { ...selection, reasoningEffort: selection.reasoningEffort ?? 'provider-default' }
    } },
    sessionProjections: {
      getProjections: (session, keys) => {
        assert.deepEqual([...keys], ['subagent'])
        return {
          values: { subagent: session.identity },
          meta: session.projectionError === true ? { subagent: { error: true } } : {},
        }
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
      ctx: { get(key) {
        if (key === 'subagentModelSelection') {
          return { allowedRoutes() {
            const routes = policies.get(value.session)
            if (routes === UNAVAILABLE) throw new Error('unavailable')
            return routes
          } }
        }
        return services[key]
      } },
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
  const ctx = {
    agents: { get: id => live.get(id), list: () => [...live.values()] },
    subagents: {
      rootOf(value) { assert.equal(live.get(value.id), value); return value.root },
      async resolveName(_caller, reference, signal) { signal.throwIfAborted(); return reference },
      namesOf(value) { return { self: value.id } },
    },
    tools: {
      get: name => visible && name === discovery.name ? discovery : undefined,
      include(registry) {
        included.push(registry)
        return () => {
          const at = included.indexOf(registry)
          if (at !== -1) included.splice(at, 1)
        }
      },
    },
    logger: { warn() {} },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    effect(start) { return start() },
  }
  const call = (args, from = root, signal = new AbortController().signal) => switchSubagentModel(ctx, args, { agent: from, signal })
  return { ctx, live, writes, validated, policies, services, root, child, grandchild, stranger, agent, call,
    included, listeners, emit: (event, ...args) => { for (const listener of listeners.get(event) ?? []) listener(...args) },
    hideDiscovery: () => { visible = false }, unavailable: UNAVAILABLE }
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
  const failedProjection = f.agent('failed-projection', f.root, f.root)
  failedProjection.session.projectionError = true
  const sibling = f.agent('sibling', f.root, f.root)
  for (const agent of ['cold', 'lead', f.stranger.id, f.grandchild.id, external.id, inherited.id, ordinary.id, failedProjection.id]) {
    await assert.rejects(f.call({ ...alternate, agent }), /live local subagent/)
  }
  await assert.rejects(f.call({ ...alternate, agent: sibling.id }, f.child), /live local subagent/)
  await assert.rejects(f.call(alternate), /does not switch the main session/)
  assert.deepEqual(f.validated, [])
  assert.deepEqual(f.writes, [])
})

test('both calling and target sessions must authorize the exact route; unreadable settings fail closed', async () => {
  const f = fixture()
  f.policies.set(f.root.session, [baseRoute])
  await assert.rejects(f.call(changes), /not authorized.*The calling session/)
  f.policies.set(f.root.session, [baseRoute, alternate])
  f.policies.set(f.child.session, [baseRoute])
  await assert.rejects(f.call(changes), /not authorized.*The target session/)
  f.policies.set(f.child.session, undefined)
  await assert.rejects(f.call(changes), /not authorized.*The target session/)
  f.policies.set(f.child.session, f.unavailable)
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
    [f => { f.policies.set(f.root.session, undefined) }, /not authorized/],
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

test('live profile grants allow an existing root and child with no native selection to switch', async () => {
  const f = fixture()
  f.policies.set(f.root.session, undefined)
  f.policies.set(f.child.session, undefined)
  const exec = { agent: f.root, signal: new AbortController().signal }
  const result = await switchSubagentModel(f.ctx, changes, exec, () => [alternate])
  assert.deepEqual(result, { agent: 'child', ...alternate, changed: true })
  assert.equal(f.policies.get(f.child.session), undefined)
  assert.equal(f.policies.get(f.root.session), undefined)
  assert.equal(f.root.model.current().model, baseRoute.model)
  await assert.rejects(switchSubagentModel(f.ctx, { ...changes, agent: f.stranger.id }, exec, () => [alternate]), /live local subagent/)
})

test('revoking a live grant during model validation prevents the write', async () => {
  const f = fixture()
  f.policies.set(f.root.session, undefined)
  f.policies.set(f.child.session, undefined)
  let grants = [alternate]
  f.services.llm.resolveCallConfig = async () => { grants = [] }
  await assert.rejects(switchSubagentModel(f.ctx, changes, { agent: f.root, signal: new AbortController().signal }, () => grants), /not authorized/)
  assert.deepEqual(f.writes, [])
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

test('plugin registers the switch through ctx.tools.include and hides it without native discovery', async () => {
  const f = fixture()
  const cleanups = []
  const applyCtx = {
    ...f.ctx,
    webServer: { register: () => () => {} },
    inject: (services, initialize) => {
      if (services.every(service => ['tools', 'agents', 'subagents'].includes(service))) initialize(applyCtx)
    },
    effect: start => {
      const dispose = start()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
  }
  apply(applyCtx)
  try {
    const registry = f.included.find(candidate => candidate.getAll().some(tool => tool.name === 'switch_subagent_model'))
    assert.ok(registry, 'the switch tool registry must be included in ctx.tools')
    const definition = registry.getAll().find(tool => tool.name === 'switch_subagent_model')
    assert.equal(definition.host, 'independent')
    assert.equal(registry.get('switch_subagent_model', f.root), definition)
    assert.equal(f.included.some(candidate => candidate.getAll().some(tool => tool.name === 'delegate_subagent_model')), false)
    const later = f.agent('later')
    f.emit('agent/created', { agent: later })
    assert.equal(registry.get('switch_subagent_model', later), definition)
    const value = await definition.execute(changes, { agent: f.root, signal: new AbortController().signal })
    assert.match(definition.output.render(changes, value)[0].text, /next step that has not started/)
    f.hideDiscovery()
    f.emit('tools/change')
    assert.equal(registry.get('switch_subagent_model', f.root), undefined)
  } finally {
    cleanups.forEach(cleanup => cleanup())
  }
})

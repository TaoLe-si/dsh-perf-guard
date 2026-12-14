import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { apply } from '../index.js'
import { existingSubagentPolicy, APPLY_EXISTING_FIELD, subagentPolicyConfig } from '../subagent-policy.js'
import { delegateSubagentModel, registerExistingModelDelegation } from '../subagent-delegate.js'
import { modelCatalogMiddleware } from '../model-catalog.js'

const granted = Object.freeze({ provider: 'selected', model: 'model-b' })
const other = Object.freeze({ provider: 'catalog-only', model: 'model-c' })
const settingNs = 'subagent-model-selection-settings'
const configOn = Object.freeze({ [APPLY_EXISTING_FIELD]: true })

function ownerSettings() {
  const entry = { id: 'perf-guard' }
  let config = { existingPreference: 'keep' }
  let value = { enabled: true, allowedModels: [{ ...granted, privateField: 'strip' }] }
  const services = {
    settings: { describe: options => {
      assert.deepEqual(options, { redactSecrets: true })
      return [{ ns: 'another-setting', value: { enabled: true, allowedModels: [other] } }, { ns: settingNs, value }]
    } },
    subagentModelSelection: { allowedRoutes() {
      if (value?.enabled !== true) return undefined
      if (!Array.isArray(value.allowedModels) || value.allowedModels.length === 0) throw new Error('invalid routes')
      if (!value.allowedModels.every(route => typeof route?.provider === 'string' && route.provider
        && typeof route?.model === 'string' && route.model)) throw new Error('invalid routes')
      return value.allowedModels
    } },
    configEditor: {
      entries: () => [entry],
      async edit(target, change) { assert.equal(target, entry); config = change(config) },
    },
  }
  const ctx = { fiber: { entry }, get: name => services[name] }
  return { ctx, services, config: () => config, change(next) { value = next } }
}

function delegationFixture() {
  const owner = ownerSettings()
  const policy = existingSubagentPolicy(owner.ctx, configOn)
  const signal = new AbortController().signal
  const definition = { parameters: { properties: { provider: {}, model: {} } } }
  const calls = []
  const included = []
  const validation = []
  const llm = { async resolveCallConfig(selection, checkedSignal) {
    assert.equal(checkedSignal, signal)
    validation.push(selection)
  } }
  const root = { id: 'root', ctx: { get: name => name === 'llm' ? llm : undefined } }
  const tools = {
    get: name => name === 'subagent' || name === 'list_subagent_models' ? definition : undefined,
    include: registry => { included.push(registry); return () => {} },
  }
  const subagents = {
    rootOf: () => root,
    resolveMaxDepth: () => 3,
    getProvider: () => ({ inheritsParentContext: false, continuable: true, capabilities: { agentOptions: true, depthLimit: true } }),
    async startActivation(spec) { calls.push(spec); return { name: 'child-name' } },
  }
  const ctx = {
    tools,
    subagents,
    agents: { list: () => [root], get: id => id === root.id ? root : undefined },
    logger: { warn() {} },
    on: () => () => {},
    effect: start => start(),
  }
  const args = Object.freeze({ ...granted, description: 'Test child', prompt: 'Read the fixture.' })
  const exec = { agent: root, signal }
  const run = (input = args, context = exec) => delegateSubagentModel(ctx, input, context, policy.routes)
  return { owner, policy, ctx, llm, args, exec, run, calls, validation, included, root }
}

test('profile opt-in grants only the native settings allowlist, read live', async () => {
  const f = ownerSettings()
  const disabled = existingSubagentPolicy(f.ctx)
  assert.deepEqual(disabled.routes(), [])
  assert.deepEqual(disabled.status(), { enabled: false, editable: true, selectedRoutes: 1 })
  assert.ok(subagentPolicyConfig['~standard'].validate({ [APPLY_EXISTING_FIELD]: 'true' }).issues)
  await disabled.save(true)
  assert.deepEqual(f.config(), { existingPreference: 'keep', ...configOn })
  const reloaded = existingSubagentPolicy(f.ctx, f.config())
  assert.deepEqual(reloaded.routes(), [granted])
  f.change({ enabled: true, allowedModels: [other] })
  assert.deepEqual(reloaded.routes(), [other])
  f.change({ enabled: false, allowedModels: [other] })
  assert.deepEqual(reloaded.routes(), [])
  f.change({ enabled: true, allowedModels: [other, { provider: 'invalid' }] })
  assert.deepEqual(reloaded.routes(), [])
  f.change({ enabled: true, allowedModels: [other] })
  delete f.services.subagentModelSelection
  assert.deepEqual(reloaded.routes(), [other], 'falls back to the settings namespace')
  delete f.services.settings
  assert.deepEqual(reloaded.routes(), [])
  await reloaded.save(false)
  assert.equal(f.config()[APPLY_EXISTING_FIELD], false)
})

test('authorization writes require the authenticated DSH page owner and cannot submit routes', async t => {
  const f = ownerSettings()
  const routes = new Map()
  const disposers = []
  f.ctx.webServer = { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } }
  apply(Object.assign(f.ctx, {
    inject() {},
    effect(start) { disposers.push(start()) },
  }))
  t.after(() => disposers.forEach(dispose => dispose()))
  const pageOwner = { id: 'browser-owner', principal: { kind: 'owner' }, interactions: 'answer' }
  const apiOwner = { id: 'api-owner', principal: { kind: 'owner' }, interactions: 'none' }
  async function request(method, body, peer) {
    const req = Object.assign(new EventEmitter(), { method, headers: { 'x-dsh-plugin': 'perf-guard' } })
    const response = {}
    const done = routes.get('/api/perf-guard/subagent-policy').handler(req, {
      writeHead(status) { response.status = status },
      end(text) { response.body = JSON.parse(text) },
    }, peer)
    if (body !== undefined) { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') }
    await done
    return response
  }
  assert.equal((await request('POST', { enabled: true })).status, 401)
  assert.equal((await request('POST', { enabled: true }, apiOwner)).status, 403)
  assert.equal((await request('POST', { enabled: true }, { ...pageOwner, principal: { kind: 'viewer' } })).status, 403)
  assert.equal((await request('GET', undefined, pageOwner)).body.enabled, false)
  assert.equal((await request('POST', { enabled: true, allowedModels: [other] }, pageOwner)).status, 400)
  f.change({ enabled: false, allowedModels: [other] })
  assert.equal((await request('POST', { enabled: true }, pageOwner)).status, 409)
  assert.equal(f.config()[APPLY_EXISTING_FIELD], undefined)
  f.change({ enabled: true, allowedModels: [granted] })
  assert.deepEqual(await request('POST', { enabled: true }, pageOwner), { status: 200, body: { ok: true, enabled: true } })
  assert.deepEqual(f.config(), { existingPreference: 'keep', ...configOn })
})

test('an existing root can delegate through owner grants without needing a native session policy', async () => {
  const f = delegationFixture()
  const result = await f.run()
  assert.deepEqual(result, { kind: 'activation', name: 'child-name' })
  assert.deepEqual(f.validation, [granted])
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].parent, f.exec.agent)
  assert.equal(f.calls[0].provider, 'spawn')
  assert.equal(f.calls[0].maxDepth, 3)
  assert.equal(f.calls[0].delivery, 'parent')
  assert.deepEqual(f.calls[0].agentOptions, { ...granted, reasoningEffort: undefined })
  await assert.rejects(f.run({ ...f.args, ...other }), /not granted/)
  assert.equal(f.calls.length, 1)
})

test('delegation rejects disabled scopes and rechecks grants after preflight', async () => {
  const cases = [
    [f => { f.ctx.tools.get = () => undefined }, /live root/],
    [f => { f.exec.agent = { ctx: f.exec.agent.ctx } }, /live root/],
    [f => { f.ctx.subagents.resolveMaxDepth = () => 0 }, /depth|not permit/],
    [f => { f.ctx.subagents.getProvider = () => undefined }, /backend/],
    [f => { f.llm.resolveCallConfig = async () => f.owner.change({ enabled: true, allowedModels: [other] }) }, /not granted/],
    [f => { f.ctx.tools.get = () => ({ parameters: { properties: {} } }) }, /model-selectable/],
  ]
  for (const [prepare, error] of cases) {
    const f = delegationFixture()
    prepare(f)
    await assert.rejects(f.run(), error)
    assert.deepEqual(f.calls, [])
  }
  const f = delegationFixture()
  registerExistingModelDelegation(f.ctx, f.policy.routes)
  const registry = f.included.find(candidate => candidate.getAll().some(tool => tool.name === 'delegate_subagent_model'))
  assert.ok(registry)
  const definition = registry.getAll().find(tool => tool.name === 'delegate_subagent_model')
  assert.equal(definition.host, 'independent')
  assert.equal(registry.get('delegate_subagent_model', f.exec.agent), definition)
  assert.equal(registry.get('delegate_subagent_model', {}), undefined)
  await assert.rejects(f.run({ ...f.args, cwd: '..' }), /omit unused/)
})

test('catalog reports live grants separately from authorized routes and available models', async () => {
  const f = ownerSettings()
  const policy = existingSubagentPolicy(f.ctx, configOn)
  const tool = {
    name: 'list_subagent_models',
    description: 'Inspect the routes available for explicit subagent model selection.',
    output: { schema: { type: 'string' } },
  }
  const llm = { listProviders: () => [{ id: granted.provider }, { id: other.provider }],
    listModels: async id => [{ id: id === granted.provider ? granted.model : other.model }] }
  const agent = {
    options: { provider: 'parent', model: 'main' },
    model: { current: () => ({ provider: 'parent', model: 'main' }) },
    ctx: { get: name => name === 'llm' ? llm
      : name === 'subagentModelSelection' ? { allowedRoutes: () => undefined } : undefined },
  }
  const exec = { name: 'list_subagent_models', arguments: {}, agent, definition: tool }
  const run = modelCatalogMiddleware({}, policy.routes)
  const list = () => run(exec, async () => ({ isError: false, value: 'parent' }))
  const [catalog, native, grants] = (await list()).value.split('\n\n')
  assert.match(catalog, /"catalog-only": "model-c"/)
  assert.match(native, /Authorized explicit child routes/)
  assert.match(native, /provider="parent" model="main"/)
  assert.doesNotMatch(native, /selected/)
  assert.match(grants, /Perf Guard live routes.*\n- provider="selected" model="model-b"/)
  assert.match(grants, /delegate_subagent_model/)
  assert.doesNotMatch(grants, /catalog-only/)
  f.change({ enabled: false, allowedModels: [granted] })
  assert.doesNotMatch((await list()).value, /Perf Guard live routes/)
})

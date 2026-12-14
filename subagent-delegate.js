import { createAgentToolRegistry, watchAgentTools } from './agent-tools.js'
import { DISCOVERY_TOOL } from './model-catalog.js'
import { allowsModelRoute } from './subagent-policy.js'

export const LIVE_DELEGATE_TOOL = 'delegate_subagent_model'
const BACKEND = 'spawn'
const REQUIRED = ['description', 'prompt', 'provider', 'model']
const ARGS = new Set([...REQUIRED, 'name', 'reasoning_effort'])

function eligibleRoot(ctx, agent) {
  try {
    if (!agent || !ctx.tools.get(DISCOVERY_TOOL, agent)) return false
    const native = ctx.tools.get('subagent', agent)?.parameters?.properties
    return Boolean(native?.provider && native?.model) && ctx.subagents.rootOf(agent) === agent
  } catch {
    return false
  }
}

/** Uses additional model grants without replacing or replaying a native tool call. */
export async function delegateSubagentModel(ctx, args, exec, routes) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
    || REQUIRED.some(key => !Object.hasOwn(args, key))
    || Object.entries(args).some(([key, value]) => !ARGS.has(key) || typeof value !== 'string' || !value.trim())) {
    throw new Error('Provide a non-empty description, prompt, provider and model; omit unused optional fields.')
  }
  const { provider, model, reasoning_effort, description, prompt, name } = args
  const selection = { provider, model, ...(reasoning_effort === undefined ? {} : { reasoningEffort: reasoning_effort }) }
  const { agent, signal } = exec
  const authorize = () => {
    signal.throwIfAborted()
    ctx.fiber?.assertActive?.()
    if (!eligibleRoot(ctx, agent)) throw new Error('Extended delegation requires a live root with native model-selectable subagent tools.')
    if (!allowsModelRoute(routes(), selection)) throw new Error('This route is not granted in the current Subagents settings. Use the Perf Guard live routes from list_subagent_models.')
    const depth = ctx.subagents.resolveMaxDepth()
    if (depth !== undefined && (!Number.isSafeInteger(depth) || depth < 1)) throw new Error('Host settings do not permit local delegation.')
    const backend = ctx.subagents.getProvider(BACKEND)
    if (backend?.continuable !== true || backend?.inheritsParentContext !== false
      || backend.capabilities?.agentOptions !== true || backend.capabilities?.depthLimit !== true) {
      throw new Error('The local spawn backend does not support model selection.')
    }
  }
  authorize()
  const llm = agent.ctx.get('llm')
  if (typeof llm?.resolveCallConfig !== 'function') throw new Error('Model validation is unavailable.')
  await llm.resolveCallConfig(selection, signal)
  authorize()
  const depth = ctx.subagents.resolveMaxDepth()
  if (depth !== undefined && (!Number.isSafeInteger(depth) || depth < 1)) {
    throw new Error('Host settings do not permit local delegation.')
  }
  const activation = await ctx.subagents.startActivation({
    provider: BACKEND, parent: agent, signal, delivery: 'parent',
    ...(depth === undefined ? {} : { maxDepth: depth }),
    label: description, ...(name === undefined ? {} : { name }),
    prompt: [{ type: 'text', text: prompt }],
    // A missing effort still clears the parent's effort on same-model delegation.
    agentOptions: { ...selection, reasoningEffort: selection.reasoningEffort },
  })
  return { kind: 'activation', name: activation.name }
}

export function registerExistingModelDelegation(ctx, routes) {
  if (typeof ctx.tools?.include !== 'function' || typeof ctx.tools?.get !== 'function'
    || typeof ctx.agents?.list !== 'function' || typeof ctx.agents?.get !== 'function'
    || typeof ctx.subagents.startActivation !== 'function' || typeof ctx.subagents.resolveMaxDepth !== 'function'
    || typeof ctx.subagents.getProvider !== 'function' || typeof ctx.subagents.rootOf !== 'function') return
  const tools = createAgentToolRegistry()
  tools.register({
    name: LIVE_DELEGATE_TOOL,
    host: 'independent',
    description: 'Start a local direct child on a model authorized by the current subagent model selection setting. Returns the child name; the result arrives asynchronously.',
    parameters: {
      type: 'object', additionalProperties: false, required: REQUIRED,
      properties: {
        name: { type: 'string', description: 'An optional short name for the child.' },
        description: { type: 'string', description: 'A short task label.' },
        prompt: { type: 'string', description: 'The complete task for the independent child.' },
        provider: { type: 'string', description: 'Exact provider from the Perf Guard live routes in list_subagent_models.' },
        model: { type: 'string', description: 'Exact authorized model for that provider.' },
        reasoning_effort: { type: 'string', description: 'Optional effort ID; omit for the model default.' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, required: ['kind', 'name'], properties: { kind: { type: 'string', const: 'activation' }, name: { type: 'string' } } },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
      presentationMeta: (_args, value) => value,
    },
    execute: (args, exec) => delegateSubagentModel(ctx, args, exec, routes),
    isConcurrencySafe: () => true,
  })

  ctx.effect(() => ctx.tools.include(tools))
  watchAgentTools(ctx, tools, (agent) => (eligibleRoot(ctx, agent) ? [LIVE_DELEGATE_TOOL] : []))
}

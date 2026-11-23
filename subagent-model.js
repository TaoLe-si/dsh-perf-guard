import { DISCOVERY_TOOL, recordedChildRoutes } from './model-catalog.js'

const SWITCH_TOOL = 'switch_subagent_model'
const ARGUMENT_KEYS = new Set(['agent', 'provider', 'model', 'reasoning_effort'])
const IDENTITY_KEY = new Set(['subagent'])
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0

function selectionFrom(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)
    || Object.keys(args).some(key => !ARGUMENT_KEYS.has(key))
    || !nonEmpty(args.provider) || !nonEmpty(args.model)
    || (args.agent !== undefined && !nonEmpty(args.agent))
    || (args.reasoning_effort !== undefined && !nonEmpty(args.reasoning_effort))) {
    throw new Error('Provide non-empty provider and model IDs; omit unused agent and reasoning_effort fields.')
  }
  const { provider, model, reasoning_effort } = args
  return { provider, model, ...(reasoning_effort === undefined ? {} : { reasoningEffort: reasoning_effort }) }
}

function assertRoute(agent, selection, label) {
  const routes = recordedChildRoutes(agent)
  if (routes === undefined) throw new Error(`Cannot read ${label} session's subagent model policy.`)
  if (routes === null) {
    throw new Error(`${label} session has no recorded subagent model policy. The user can enable Model selection under Plugins > Subagents, save permitted routes, and start a new root session.`)
  }
  if (!routes.some(({ provider, model }) => provider === selection.provider && model === selection.model)) {
    throw new Error(`This route is not authorized by ${label} session. Check authorized routes, not the host catalog.`)
  }
}

function verifyTarget(ctx, caller, target, root) {
  if (ctx.agents.get(caller.id) !== caller || ctx.subagents.rootOf(caller) !== root) {
    throw new Error('The calling agent is no longer live in its subagent tree.')
  }
  caller.ctx.fiber?.assertActive?.()
  const denied = () => new Error('Choose a live local subagent you directly created, or omit agent to switch yourself as a subagent. Closed, unrelated and external agents cannot be switched.')
  if (!target || target === root || ctx.agents.get(target.id) !== target
    || target.session?.header?.origin !== 'subagent'
    || (target !== caller && target.session.header.parentSession !== caller.id)) throw denied()
  let targetRoot
  try {
    target.ctx.fiber?.assertActive?.()
    targetRoot = ctx.subagents.rootOf(target)
  } catch {
    throw denied()
  }
  if (targetRoot !== root) throw denied()
  const session = target.session
  const identity = target.ctx.get('sessionProjections')?.snapshot?.(session, IDENTITY_KEY)?.values?.subagent
  if (identity?.mode !== 'continuable' || !session.isOwnSeq?.(identity.seq)) throw denied()
}

const sameSelection = (a, b) => a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort

export async function switchSubagentModel(ctx, args, exec) {
  const selection = selectionFrom(args)
  const { agent: caller, signal, toolSet } = exec
  signal.throwIfAborted()
  if (!caller || !ctx.tools.get(DISCOVERY_TOOL, caller, toolSet)) {
    throw new Error('Subagent model selection is unavailable in this agent scope.')
  }
  const root = ctx.subagents.rootOf(caller)
  if (caller === root && args.agent === undefined) throw new Error('Specify a live direct child by name; this tool does not switch the main session model.')
  assertRoute(caller, selection, 'The calling')
  const target = args.agent === undefined ? caller
    : ctx.agents.get(await ctx.subagents.resolveName(caller, args.agent, signal))
  signal.throwIfAborted()
  verifyTarget(ctx, caller, target, root)
  if (target !== caller) assertRoute(target, selection, 'The target')
  const model = target.model
  const llm = target.ctx.get('llm')
  if (typeof model?.select !== 'function' || typeof model.current !== 'function' || typeof llm?.resolveCallConfig !== 'function') {
    throw new Error('The target does not support runtime model selection.')
  }
  const previous = model.current()
  await llm.resolveCallConfig(selection, signal)

  // Cordis returns context-bound service proxies; object identity is not stable.
  signal.throwIfAborted()
  ctx.fiber?.assertActive?.()
  verifyTarget(ctx, caller, target, root)
  if (!ctx.tools.get(DISCOVERY_TOOL, caller, toolSet) || target.model !== model
    || typeof target.ctx.get('llm')?.resolveCallConfig !== 'function') {
    throw new Error('Model selection became unavailable during validation.')
  }
  assertRoute(caller, selection, 'The calling')
  if (target !== caller) assertRoute(target, selection, 'The target')
  const current = model.current()
  const changed = !sameSelection(current, selection)
  if (changed && !sameSelection(previous, current)) {
    throw new Error('The target model changed during validation. Check its current selection before trying again.')
  }
  const agent = ctx.subagents.namesOf(target).self
  if (changed) model.select(selection)
  return { agent, ...selection, changed }
}

export function registerSubagentModelSwitch(ctx) {
  if (typeof ctx.tools.resolve !== 'function' || typeof ctx.tools.get !== 'function'
    || typeof ctx.subagents.rootOf !== 'function' || typeof ctx.subagents.resolveName !== 'function'
    || typeof ctx.subagents.namesOf !== 'function') return

  ctx.tools.register({
    name: SWITCH_TOOL,
    description: 'Set the model for the next unprepared step of a live local subagent using an authorized session route. Does not start a turn or change the current request.',
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Live direct child name from list_agents. Omit for a subagent to switch itself.' },
        provider: { type: 'string', description: 'Authorized exact provider ID from list_subagent_models.' },
        model: { type: 'string', description: 'Authorized exact model ID for that provider.' },
        reasoning_effort: { type: 'string', description: 'Model-specific effort ID. Omit for the selected model default.' },
      },
      required: ['provider', 'model'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          agent: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' },
          reasoningEffort: { type: 'string' }, changed: { type: 'boolean' },
        },
        required: ['agent', 'provider', 'model', 'changed'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text:
        `${value.agent}: ${value.provider}/${value.model}${value.reasoningEffort ? ` (${value.reasoningEffort})` : ''}. `
        + (value.changed ? 'Selected for the next step that has not started preparation.' : 'Already selected. No change.') }],
    },
    execute: (args, exec) => switchSubagentModel(ctx, args, exec),
  }, {
    when: ({ agent }) => agent !== undefined && ctx.tools.get(DISCOVERY_TOOL, agent) !== undefined,
  })
}

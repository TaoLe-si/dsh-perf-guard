export const DISCOVERY_TOOL = 'list_subagent_models'
const NATIVE_DESCRIPTION = 'Inspect the routes available for explicit subagent model selection.'
const MISSING_PARENT_ROUTE = 'cannot discover child LLM routes without a parent provider and model'

function unfiltered(args) {
  return args !== null && typeof args === 'object' && !Array.isArray(args)
    && Object.entries(args).every(([key, value]) => (key === 'provider' || key === 'model') && value === '')
}

function normalizeRoutes(routes) {
  if (!Array.isArray(routes)) return null
  if (!routes.every(route => typeof route?.provider === 'string' && route.provider.trim()
    && typeof route.model === 'string' && route.model.trim())) return null
  return routes.map(({ provider, model }) => ({ provider, model }))
}

/** Effective parent route, matching the native child-option inheritance source. */
function parentRoute(agent) {
  try {
    const options = agent?.options ?? {}
    const selected = agent?.model?.current?.()
    const provider = typeof selected?.provider === 'string' && selected.provider
      ? selected.provider : options.provider
    const model = typeof selected?.model === 'string' && selected.model
      ? selected.model : options.model
    if (typeof provider === 'string' && provider && typeof model === 'string' && model) {
      return { provider, model }
    }
  } catch {
    // An unreadable Agent route provides no parent-route fallback.
  }
  return null
}

function selectionRoutes(agent) {
  if (typeof agent?.ctx?.get !== 'function') return { kind: 'absent' }
  let service
  try {
    service = agent.ctx.get('subagentModelSelection')
  } catch {
    return { kind: 'unreadable' }
  }
  if (service === undefined || service === null) return { kind: 'absent' }
  if (typeof service.allowedRoutes !== 'function') return { kind: 'unreadable' }
  let routes
  try {
    routes = service.allowedRoutes()
  } catch {
    return { kind: 'unreadable' }
  }
  if (routes === undefined) return { kind: 'disabled' }
  const normalized = normalizeRoutes(routes)
  if (normalized === null || normalized.length === 0) return { kind: 'invalid' }
  return { kind: 'routes', routes: normalized }
}

/**
 * Routes explicit child selection may currently use for one Agent.
 * DSH 0.3.0 reads the Host subagent model-selection setting live for every
 * Session; a disabled setting permits only the parent Agent's current route.
 * @returns {Array<{provider: string, model: string}> | null} null when unreadable.
 */
export function authorizedChildRoutes(agent) {
  const selection = selectionRoutes(agent)
  if (selection.kind === 'unreadable' || selection.kind === 'invalid') return null
  if (selection.kind === 'routes') return selection.routes
  const parent = parentRoute(agent)
  return parent === null ? [] : [parent]
}

function childPolicy(agent) {
  const selection = selectionRoutes(agent)
  if (selection.kind === 'routes') {
    return { source: 'current subagent model selection setting', routes: selection.routes }
  }
  if (selection.kind === 'unreadable' || selection.kind === 'invalid') {
    return { source: 'unknown: subagent model selection setting is unreadable', routes: null }
  }
  const parent = parentRoute(agent)
  if (parent === null) {
    return { source: 'no effective parent route', routes: [] }
  }
  return {
    source: selection.kind === 'disabled'
      ? 'parent route only; selection disabled'
      : 'parent route only; no selection setting',
    routes: [parent],
  }
}

async function readCatalog(llm, signal) {
  const providers = [...new Set(llm.listProviders().map(({ id }) => id))]
  const groups = new Map(providers.map(id => [id, null]))
  let index = 0
  await Promise.all(Array.from({ length: Math.min(4, providers.length) }, async () => {
    while (!signal?.aborted && index < providers.length) {
      const provider = providers[index++]
      try {
        const entries = await llm.listModels(provider)
        groups.set(provider, [...new Set(entries.map(({ id }) => id))])
      } catch {
        // Do not expose raw adapter errors, which can include connection details.
      }
    }
  }))
  return groups
}

function renderCatalog(groups, { source, routes }, grants) {
  let models = 0
  let failures = 0
  const lines = []
  for (const [provider, ids] of groups) {
    const key = JSON.stringify(provider)
    if (ids === null) {
      failures++
      lines.push(`- ${key}: catalog unavailable`)
    } else {
      models += ids.length
      lines.push(`- ${key}: ${ids.length > 0 ? ids.map(id => JSON.stringify(id)).join(', ') : '(no advertised models)'}`)
    }
  }
  const heading = `Host model catalog: ${models} advertised models across ${groups.size} registered providers${failures ? ` (${failures} provider reads failed; partial result)` : ''}.`
  const routeLine = ({ provider, model }) => {
    const advertised = groups.get(provider)?.includes(model)
    return `- provider=${JSON.stringify(provider)} model=${JSON.stringify(model)}${advertised ? '' : ' (not confirmed in the host catalog)'}`
  }
  const permitted = routes === null ? ['Do not infer delegation permissions from the host catalog.'] : routes.map(routeLine)
  return [heading, ...(lines.length ? lines : ['(no registered providers)']), '',
    `Authorized explicit child routes (${source}):`, ...(permitted.length ? permitted : ['(none)']),
    ...(grants.length ? ['', 'Perf Guard live routes (current profile grants):', ...grants.map(routeLine),
      'Use switch_subagent_model or, when available, delegate_subagent_model for these grants. The native subagent tool validates the current Host setting for every session.'] : []),
    'Catalog membership does not authorize delegation. Native delegation still validates the exact route.',
    ...(models === 0 ? ['No models were returned. Do not repeat this unchanged query.'] : []),
  ].join('\n')
}

/** Expand only an admitted native directory lookup that does not select a concrete route. */
export function modelCatalogMiddleware(ctx, liveRoutes = () => []) {
  return async (exec, next) => {
    if (exec.name !== DISCOVERY_TOOL || !exec.agent?.ctx || !unfiltered(exec.arguments)) return next()
    // DSH 0.3.0 captures the exact definition a dispatched call runs.
    let tool = exec.definition
    if (tool === undefined) {
      try {
        tool = ctx?.tools?.get?.(DISCOVERY_TOOL, exec.agent)
      } catch {
        tool = undefined
      }
    }
    const original = await next()
    if (!tool?.description?.startsWith(NATIVE_DESCRIPTION) || tool.output?.schema?.type !== 'string'
      || exec.signal?.aborted) return original
    // A missing parent route is recoverable because the host catalog needs no
    // parent route. Other failures keep the native denial, even with `info`.
    if (original.isError) {
      if (original.error?.message !== MISSING_PARENT_ROUTE) return original
    } else if (typeof original.value !== 'string') return original

    try {
      const llm = exec.agent.ctx.get('llm')
      if (typeof llm?.listProviders !== 'function' || typeof llm.listModels !== 'function') return original
      const catalog = await readCatalog(llm, exec.signal)
      if (exec.signal?.aborted) return original
      const value = renderCatalog(catalog, childPolicy(exec.agent), liveRoutes())
      return { isError: false, value, content: [{ type: 'text', text: value }],
        ...(original.additionalContexts === undefined ? {} : { additionalContexts: original.additionalContexts }) }
    } catch {
      // Keep the native result if the directory integration is unavailable.
      return original
    }
  }
}

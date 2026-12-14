/**
 * Minimal per-Agent tool registry.
 *
 * DSH 0.3.0 removed `register(tool, { when })`; providers add tools to
 * individual Agents through a registry included in `ctx.tools`. This local
 * implementation matches the `get` / `getAll` contract that `ctx.tools.include()`
 * reads, without importing DSH installation packages into this standalone
 * plugin.
 */

export function createAgentToolRegistry() {
  const definitions = new Map()
  const visible = new WeakMap()

  return {
    /** @param {object} definition - Tool definition with a unique name. */
    register(definition) {
      if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') {
        throw new TypeError('A tool definition with a name is required.')
      }
      if (definitions.has(definition.name)) {
        throw new Error(`tool "${definition.name}" is already registered in this registry`)
      }
      definitions.set(definition.name, definition)
      return () => {
        if (definitions.get(definition.name) === definition) definitions.delete(definition.name)
      }
    },

    /** @param {string} name - Tool name. @param {object} [scope] - Viewing scope. */
    get(name, scope) {
      const definition = definitions.get(name)
      if (definition === undefined) return undefined
      if (scope !== undefined && visible.get(scope)?.has(name) !== true) return undefined
      return definition
    },

    /** @param {object} [scope] - Viewing scope; omitted lists every registered tool. */
    getAll(scope) {
      const all = [...definitions.values()]
      if (scope === undefined) return all
      const names = visible.get(scope)
      return names === undefined ? [] : all.filter(definition => names.has(definition.name))
    },

    /**
     * Replace the tools one Agent sees.
     * @param {object} scope - Exact Agent.
     * @param {string[]} names - Registered tool names to show.
     */
    set(scope, names) {
      const known = new Set(definitions.keys())
      for (const name of names) {
        if (!known.has(name)) throw new Error(`cannot show unregistered tool "${name}" to this Agent`)
      }
      visible.set(scope, new Set(names))
    },
  }
}

/**
 * Keep per-Agent tool rows current across Agent creation, preset changes, and
 * tool composition changes. The provider decides names for each exact Agent.
 * @param {object} ctx - context exposing tools, agents, and Cordis events.
 * @param {ReturnType<typeof createAgentToolRegistry>} registry - registry included in ctx.tools.
 * @param {(agent: object) => string[]} decide - names the Agent may see now.
 */
export function watchAgentTools(ctx, registry, decide) {
  const update = (agent) => {
    try {
      registry.set(agent, decide(agent))
    } catch (error) {
      ctx.logger?.warn?.(
        'perf-guard: cannot update per-agent tools: %s',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  const updateAll = () => {
    let live
    try {
      live = ctx.agents?.list?.()
    } catch {
      return
    }
    if (!Array.isArray(live)) return
    for (const agent of live) update(agent)
  }

  ctx.on?.('agent/created', ({ agent }) => update(agent))
  ctx.on?.('agent/disposed', ({ agent }) => {
    try {
      registry.set(agent, [])
    } catch {
      // The Agent is already gone; its WeakMap entry is collected with it.
    }
  })
  // A blank Session's preset change moves its live Agent into another tool
  // scope without emitting agent/created.
  ctx.on?.('session/event', (session, event) => {
    if (event?.type !== 'agent-preset/selected') return
    let agent
    try {
      agent = ctx.agents?.get?.(session.id)
    } catch {
      return
    }
    if (agent !== undefined) update(agent)
  })
  ctx.on?.('tools/change', updateAll)

  updateAll()
  return { update, updateAll }
}

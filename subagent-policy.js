const NATIVE_SETTING = 'subagent-model-selection-settings'
export const APPLY_EXISTING_FIELD = 'applySubagentModelsToExistingSessions'
export const allowsModelRoute = (routes, selection) => Array.isArray(routes)
  && routes.some(route => route?.provider === selection.provider && route?.model === selection.model)

export const subagentPolicyConfig = {
  '~standard': {
    version: 1,
    vendor: 'dsh-perf-guard',
    validate(input) {
      const value = input?.[APPLY_EXISTING_FIELD]
      return value === undefined || typeof value === 'boolean'
        ? { value: input ?? {} }
        : { issues: [{ path: [APPLY_EXISTING_FIELD], message: 'Expected a boolean.' }] }
    },
  },
}

function normalizeRoutes(routes) {
  if (!Array.isArray(routes)) return []
  if (!routes.every(route => typeof route?.provider === 'string' && route.provider.trim()
    && typeof route.model === 'string' && route.model.trim())) return []
  return routes.map(({ provider, model }) => ({ provider, model }))
}

export function liveSubagentModelRoutes(ctx) {
  try {
    // DSH 0.3.0 exposes the live Host setting to every Session through this
    // service; reading it matches what the native subagent tool validates.
    const selection = ctx.get('subagentModelSelection')
    if (selection !== undefined && selection !== null) {
      if (typeof selection.allowedRoutes !== 'function') return []
      const routes = selection.allowedRoutes()
      return routes === undefined ? [] : normalizeRoutes(routes)
    }
  } catch {
    return []
  }
  try {
    const value = ctx.get('settings')?.describe?.({ redactSecrets: true })
      ?.find(row => row.ns === NATIVE_SETTING)?.value
    if (value?.enabled !== true) return []
    return normalizeRoutes(value.allowedModels)
  } catch {
    return []
  }
}

export function existingSubagentPolicy(ctx, config) {
  const enabled = config?.[APPLY_EXISTING_FIELD] === true
  function editableEntry() {
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (entry && typeof editor?.edit === 'function' && editor.entries?.()?.includes(entry)) return { editor, entry }
  }
  const routes = () => enabled ? liveSubagentModelRoutes(ctx) : []
  return {
    routes,
    enabled,
    status() {
      return { enabled, editable: editableEntry() !== undefined, selectedRoutes: liveSubagentModelRoutes(ctx).length }
    },
    async save(next) {
      if (typeof next !== 'boolean') throw new TypeError('Expected a boolean.')
      const target = editableEntry()
      if (!target) throw new Error('Profile configuration cannot be saved.')
      await target.editor.edit(target.entry, current => ({ ...current, [APPLY_EXISTING_FIELD]: next }))
    },
  }
}

/**
 * zcode-perf-guard extension host entry.
 *
 * ZCode's official plugin API has no LLM stream hook. This extension implements
 * a conservative turn-level automatic retry instead: when a turn ends as
 * `failed` with no assistant/reasoning/tool progress, resend the same user input
 * (at most twice). It requires the `sessions.write` grant and is deliberately
 * opt-in via ZCode's permission prompt.
 */

const MAX_RETRIES = 2
const RETRY_DELAYS_MS = [1200, 3200]
const MAX_SUBSCRIPTIONS = 8
const PROGRESS_KINDS = new Set(['assistantText', 'reasoning', 'toolCall'])

let context = null
const states = new Map()
let workbenchDisposable = null
let refreshTimer = null
let refreshRunning = false
let accessWarningLogged = false

function scheduleRefresh() {
  if (refreshTimer !== null) return
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    void refreshSessions()
  }, 5000)
}

function rowsOf(state) {
  return [...state.rows.values()].sort((left, right) => left.rowId - right.rowId)
}

function latestTurnHeader(state) {
  let latest = null
  for (const row of state.rows.values()) {
    if (row.kind !== 'turnHeader') continue
    if (latest === null || row.rowId > latest.rowId) latest = row
  }
  return latest
}

function retryCandidate(state) {
  const header = latestTurnHeader(state)
  if (!header || header.state !== 'failed') return null
  const rows = rowsOf(state).filter(row => row.turnId === header.turnId)
  if (rows.some(row => PROGRESS_KINDS.has(row.kind))) return null
  if (rows.some(row => row.kind === 'assistantText' && row.text?.length > 0)) return null
  const input = rows.filter(row =>
    row.kind === 'userInput'
    && row.origin === 'realUser'
    && row.inputKind !== 'sendGoalCommand'
    && typeof row.text === 'string'
    && row.text.trim().length > 0
    && !row.text.trimStart().startsWith('/'),
  ).at(-1)
  if (!input) return null
  return { header, input, rows }
}

function clearTimer(state) {
  if (state.timer) {
    clearTimeout(state.timer.handle)
    state.timer = null
  }
}

function evaluate(state) {
  if (state.disposed || state.pending) return
  const candidate = retryCandidate(state)
  if (!candidate) {
    clearTimer(state)
    return
  }
  const { header, input } = candidate
  const key = header.turnId
  const record = state.retries.get(key) ?? { attempts: 0, sent: false, exhausted: false }
  state.retries.set(key, record)
  if (record.sent || record.exhausted || record.attempts >= MAX_RETRIES) return
  if (state.timer?.turnId === key) return
  clearTimer(state)
  const delay = RETRY_DELAYS_MS[Math.min(record.attempts, RETRY_DELAYS_MS.length - 1)]
  const handle = setTimeout(() => {
    state.timer = null
    void sendRetry(state, key, input.text)
  }, delay)
  state.timer = { turnId: key, handle }
}

async function sendRetry(state, turnId, prompt) {
  if (!context || state.disposed || state.pending) return
  const candidate = retryCandidate(state)
  if (!candidate || candidate.header.turnId !== turnId) return
  const record = state.retries.get(turnId)
  if (!record || record.sent || record.exhausted || record.attempts >= MAX_RETRIES) return
  state.pending = true
  record.attempts += 1
  try {
    const result = await context.sessions.sendToSession({ sessionId: state.sessionId, prompt })
    const status = result?.status ?? result?.admission ?? result?.result?.status
    if (status === 'rejected' || status === 'unknown') {
      record.exhausted = true
      context.log.warn(`自动重试未被接收（${String(status)}）: ${state.sessionId}`)
    } else {
      record.sent = true
      context.log.info(`已自动重试失败的轮次 ${turnId}（第 ${record.attempts}/${MAX_RETRIES} 次）`)
    }
  } catch (error) {
    // Permission errors or a disconnected host are not retried again for this turn.
    record.exhausted = true
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error'
    context.log.warn(`自动重试失败（${code}）: ${state.sessionId}`)
  } finally {
    state.pending = false
    evaluate(state)
  }
}

function onRows(state, event) {
  if (state.disposed) return
  if (event?.kind === 'reset' && Array.isArray(event.rows)) {
    state.rows = new Map(event.rows.map(row => [row.rowId, row]))
  } else if (event?.kind === 'rows' && Array.isArray(event.upserted)) {
    for (const row of event.upserted) state.rows.set(row.rowId, row)
  } else if (event?.kind === 'stale') {
    return
  } else {
    return
  }
  evaluate(state)
}

function onSubscriptionError(state, error) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error'
  if (!state.errorLogged) {
    state.errorLogged = true
    context?.log.warn(`会话订阅不可用（${code}）: ${state.sessionId}`)
  }
  clearTimer(state)
  state.dispose?.dispose?.()
  state.dispose = null
  scheduleRefresh()
}

function subscribe(sessionId) {
  if (states.has(sessionId)) return
  const state = { sessionId, rows: new Map(), retries: new Map(), timer: null, pending: false, disposed: false, dispose: null, errorLogged: false }
  states.set(sessionId, state)
  try {
    state.dispose = context.sessions.onDidChangeRows(
      { sessionId },
      event => onRows(state, event),
      error => onSubscriptionError(state, error),
    )
  } catch (error) {
    onSubscriptionError(state, error)
  }
}

function disposeState(state) {
  state.disposed = true
  clearTimer(state)
  state.dispose?.dispose?.()
  state.dispose = null
}

async function refreshSessions() {
  if (!context || refreshRunning) return
  refreshRunning = true
  try {
    const visible = await context.workbench.visibleSessions()
    const wanted = new Map(visible.filter(session => session && !session.isDraft && typeof session.sessionId === 'string').map(session => [session.sessionId, session]))
    for (const [sessionId, state] of states) {
      if (!wanted.has(sessionId)) {
        disposeState(state)
        states.delete(sessionId)
      }
    }
    let active = 0
    for (const sessionId of wanted.keys()) {
      if (states.has(sessionId)) { active += 1; continue }
      if (states.size >= MAX_SUBSCRIPTIONS) break
      subscribe(sessionId)
      if (states.get(sessionId)?.dispose == null) {
        disposeState(states.get(sessionId))
        states.delete(sessionId)
        continue
      }
      active += 1
    }
    if (active === 0 && wanted.size > 0) scheduleRefresh()
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'error'
    if (!accessWarningLogged) {
      accessWarningLogged = true
      context.log.warn(`读取当前会话失败（${code}），授权后会自动恢复`)
    }
    // The user may grant sessions.write after the extension activated.
    scheduleRefresh()
  } finally {
    refreshRunning = false
  }
}

export async function activate(ctx) {
  context = ctx
  ctx.log.info('zcode-perf-guard extension activated (turn-level auto retry, max 2)')
  try {
    workbenchDisposable = ctx.workbench.onDidChange(() => { void refreshSessions() })
  } catch (error) {
    ctx.log.warn(`无法监听可见会话: ${error instanceof Error ? error.message : String(error)}`)
  }
  await refreshSessions()
}

export function deactivate() {
  clearTimeout(refreshTimer)
  refreshTimer = null
  workbenchDisposable?.dispose?.()
  workbenchDisposable = null
  for (const state of states.values()) disposeState(state)
  states.clear()
  context = null
}

/** Pure helpers exposed for unit tests. */
export const __internals = { retryCandidate, MAX_RETRIES }

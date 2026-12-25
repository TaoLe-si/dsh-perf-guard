/**
 * workbuddy-perf-guard — WorkBuddy Mod.
 *
 * Main chat retry: WorkBuddy exposes `classic.UserPromptSubmit`, `classic.Stop`,
 * and `classic.StopFailure` to Mods. We remember the submitted prompt, and on a
 * retryable StopFailure schedule another `$.prompt.submit()` for the same
 * prompt. The count, delay and backoff are plugin-owned options, surfaced in
 * plugin.json `userConfig` (not the host's retry settings).
 *
 * Also wraps the separate `model.complete` op for transient failures. That op
 * is used by mods for auxiliary model calls; it is not the main chat request.
 */

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])
const NON_RETRYABLE = /abort|cancel|content[_ -]?refus|invalid[_ -]?api[_ -]?key|unauthor|forbidden|401|403|404|405|422/i
const TRANSIENT = /timeout|timed out|network|socket|econn|etimedout|eai_again|enotfound|ehostunreach|enetunreach|connection (?:closed|reset|aborted|error)|other side closed|terminated|stream closed|stream ended|empty response|temporar|overloaded|rate.?limit|too many requests|retry|upstream/i
const RETRYABLE_STOP_FAILURES = new Set(['rate_limit', 'overloaded', 'server_error'])
export const DEFAULT_RETRY_OPTIONS = Object.freeze({ maxRetries: 2, retryDelayMs: 800, backoffFactor: 2 })

function boundedNumber(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

export function normalizeRetryOptions(options = {}) {
  return {
    maxRetries: Math.trunc(boundedNumber(options.maxRetries, DEFAULT_RETRY_OPTIONS.maxRetries, 0, 10)),
    retryDelayMs: Math.trunc(boundedNumber(options.retryDelayMs, DEFAULT_RETRY_OPTIONS.retryDelayMs, 100, 10000)),
    backoffFactor: boundedNumber(options.backoffFactor, DEFAULT_RETRY_OPTIONS.backoffFactor, 1, 4),
  }
}

export function isRetryableStopFailure(input) {
  if (input === null || typeof input !== 'object') return false
  if (typeof input.error === 'string' && RETRYABLE_STOP_FAILURES.has(input.error)) return true
  if (input.error === 'unknown') return isTransientError({ message: String(input.error_details ?? 'unknown') })
  return false
}

export function latestUserPrompt(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role === 'user' && typeof message.text === 'string' && message.text.trim() !== '') {
      return message.text
    }
  }
  return ''
}

export function statusOfError(error) {
  if (!error || typeof error !== 'object') return null
  const candidates = [
    error.status,
    error.statusCode,
    error.response?.status,
    error.cause?.status,
    error.error?.status,
    error.code,
  ]
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^\d{3}$/.test(value)) return Number(value)
  }
  return null
}

export function isTransientError(error) {
  const message = String(error?.message ?? error ?? '')
  const code = String(error?.code ?? error?.cause?.code ?? '')
  if (NON_RETRYABLE.test(code) || NON_RETRYABLE.test(message)) return false
  const status = statusOfError(error)
  if (status !== null) return RETRYABLE_STATUS.has(status)
  return TRANSIENT.test(code) || TRANSIENT.test(message)
}

export function register(on, options = {}) {
  const settings = normalizeRetryOptions(options)
  /** @type {Map<string, {prompt: string, attempts: number, awaitingResubmit: boolean, exhausted: boolean}>} */
  const sessions = new Map()

  const schedule = ($, delay, run) => {
    if (typeof $.clock?.after === 'function') return $.clock.after(delay, run)
    if (typeof setTimeout === 'function') return setTimeout(() => { void run() }, delay)
    return undefined
  }

  const retryPrompt = ($, sessionId, state) => {
    if (sessions.get(sessionId) !== state || state.exhausted) return
    state.awaitingResubmit = true
    let pending
    try {
      pending = $.prompt.submit({ text: state.prompt, asUser: true })
    } catch (error) {
      state.awaitingResubmit = false
      state.exhausted = true
      return
    }
    Promise.resolve(pending).then(result => {
      if (result && typeof result === 'object' && typeof result.drop === 'string') {
        state.exhausted = true
        state.awaitingResubmit = false
      }
    }).catch(() => {
      state.exhausted = true
      state.awaitingResubmit = false
    })
  }

  on('classic.UserPromptSubmit', async ($, event, next) => {
    if (typeof event?.session_id === 'string' && typeof event.prompt === 'string') {
      const previous = sessions.get(event.session_id)
      if (!(previous && previous.awaitingResubmit && previous.prompt === event.prompt)) {
        sessions.set(event.session_id, {
          prompt: event.prompt,
          attempts: 0,
          awaitingResubmit: false,
          exhausted: false,
        })
      }
    }
    return next(event)
  })

  on('classic.StopFailure', async ($, event, next) => {
    // Do not count or loop on subagent failures.
    if (typeof event?.session_id !== 'string' || event.agent_id || !isRetryableStopFailure(event)) return next(event)
    let state = sessions.get(event.session_id)
    if (state === undefined) {
      let text = ''
      try { text = latestUserPrompt(await $.session?.messages?.()) } catch {}
      if (text === '') return next(event)
      state = { prompt: text, attempts: 0, awaitingResubmit: false, exhausted: false }
      sessions.set(event.session_id, state)
    }
    if (state.exhausted || state.attempts >= settings.maxRetries) {
      state.exhausted = true
      return next(event)
    }
    state.attempts += 1
    state.awaitingResubmit = true
    const delay = Math.min(60000, Math.round(settings.retryDelayMs * Math.pow(settings.backoffFactor, state.attempts - 1)))
    try {
      schedule($, delay, () => retryPrompt($, event.session_id, state))
    } catch {
      state.exhausted = true
      state.awaitingResubmit = false
    }
    return next(event)
  })

  on('classic.Stop', async ($, event, next) => {
    if (typeof event?.session_id === 'string') {
      const state = sessions.get(event.session_id)
      if (state) {
        state.attempts = 0
        state.awaitingResubmit = false
        state.exhausted = false
      }
    }
    return next(event)
  })

  on('classic.SessionEnd', async ($, event, next) => {
    if (typeof event?.session_id === 'string') sessions.delete(event.session_id)
    return next(event)
  })

  on('model.complete', async ($, event, next) => {
    if (typeof next !== 'function') return undefined
    let attempt = 0
    for (;;) {
      try {
        return await next(event)
      } catch (error) {
        if (attempt >= settings.maxRetries || !isTransientError(error)) throw error
        const delay = Math.min(60000, Math.round(settings.retryDelayMs * Math.pow(settings.backoffFactor, attempt)))
        attempt += 1
        if (typeof $.clock?.sleep === 'function') await $.clock.sleep(delay)
        else await new Promise(resolve => setTimeout(resolve, delay))
      }
    }
  })
}

export const __internals = { isTransientError, statusOfError, normalizeRetryOptions }

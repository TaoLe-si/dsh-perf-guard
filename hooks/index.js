/**
 * workbuddy-perf-guard — WorkBuddy Mod.
 *
 * WorkBuddy's main chat runs through its own model runner with native retry
 * and network-recovery handling. The official Mods API does not expose that
 * inner request middleware, but it does expose the `model.complete` op used by
 * mods. This middleware adds a small bounded retry for transient failures of
 * that model call.
 */

const MAX_RETRIES = 2
const RETRY_DELAYS_MS = [800, 2000]
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])
const NON_RETRYABLE = /abort|cancel|content[_ -]?refus|invalid[_ -]?api[_ -]?key|unauthor|forbidden|401|403|404|405|422/i
const TRANSIENT = /timeout|timed out|network|socket|econn|etimedout|eai_again|enotfound|ehostunreach|enetunreach|connection (?:closed|reset|aborted|error)|other side closed|terminated|stream closed|stream ended|empty response|temporar|overloaded|rate.?limit|too many requests|retry|upstream/i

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

export function register(on) {
  on('model.complete', async ($, event, next) => {
    if (typeof next !== 'function') return undefined
    let attempt = 0
    for (;;) {
      try {
        return await next(event)
      } catch (error) {
        if (attempt >= MAX_RETRIES || !isTransientError(error)) throw error
        const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]
        attempt += 1
        if (typeof $.clock?.sleep === 'function') await $.clock.sleep(delay)
        else await new Promise(resolve => setTimeout(resolve, delay))
      }
    }
  })
}

export const __internals = { isTransientError, statusOfError, MAX_RETRIES }

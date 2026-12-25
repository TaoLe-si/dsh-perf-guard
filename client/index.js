/**
 * workbuddy-perf-guard — WorkBuddy client plugin.
 *
 * WorkBuddy exposes a real client-plugin entry with DOM access in the renderer.
 * This file injects a namespaced stylesheet and installs the small amount of
 * runtime logic that CSS cannot do (scroll governor, adaptive degradation).
 * It never touches chat data, sessions, or the network.
 */

const VERSION = '0.1.0'
const STYLE_ID = 'workbuddy-perf-guard-style'
const STORAGE_KEY = 'workbuddy-perf-guard:renderer'
const DEFAULTS = Object.freeze({
  cv: true,
  clamp: true,
  scrollGovernor: true,
  autoDegrade: true,
  aggressiveTurns: false,
  motion: true,
})
const HEAVY_NODES = 12000
const HEAVY_MESSAGES = 40

const CSS = `
/* workbuddy-perf-guard: scoped to the WorkBuddy v4/legacy conversation shell. */
html[data-wbpg-cv="on"] [data-testid="conversation-shell"] pre {
  content-visibility: auto;
  contain-intrinsic-size: auto 120px;
}
html[data-wbpg-clamp="on"] [data-testid="conversation-shell"] pre {
  max-height: 320px;
  overflow: auto;
}
html[data-wbpg-heavy] [data-testid="conversation-shell"] [id^="user-message-"],
html[data-wbpg-heavy] [data-testid="conversation-shell"] [data-message-request-id],
html[data-wbpg-aggressive] [data-testid="conversation-shell"] [id^="user-message-"],
html[data-wbpg-aggressive] [data-testid="conversation-shell"] [data-message-request-id] {
  content-visibility: auto;
  contain-intrinsic-size: auto 180px;
}
/* Streaming / live messages must remain fully rendered. */
html[data-wbpg-heavy] [data-testid="conversation-shell"] [data-streaming],
html[data-wbpg-aggressive] [data-testid="conversation-shell"] [data-streaming] {
  content-visibility: visible;
  contain-intrinsic-size: none;
}
html[data-wbpg-scrolling] [data-testid="conversation-shell"] *,
html[data-wbpg-scrolling] [data-testid="conversation-shell"] {
  animation-play-state: paused !important;
  transition-duration: 0s !important;
  backdrop-filter: none !important;
}
html[data-wbpg-motion="off"] [data-testid="conversation-shell"] *,
html[data-wbpg-motion="off"] [data-testid="conversation-shell"] {
  animation: none !important;
  transition: none !important;
}
@media (prefers-reduced-motion: reduce) {
  html[data-wbpg-motion="on"] [data-testid="conversation-shell"] *,
  html[data-wbpg-motion="on"] [data-testid="conversation-shell"] {
    animation-duration: 0.01ms !important;
    transition-duration: 0.01ms !important;
  }
}
`

export const inject = []

export function readPreferences(raw) {
  let saved = null
  if (typeof raw === 'string' && raw.length > 0) {
    try { saved = JSON.parse(raw) } catch {}
  }
  return saved !== null && typeof saved === 'object' && !Array.isArray(saved)
    ? { ...DEFAULTS, ...saved }
    : { ...DEFAULTS }
}

export function isHeavy({ nodes = 0, heapRatio = 0, messages = 0 } = {}) {
  return nodes >= HEAVY_NODES || heapRatio >= 0.7 || messages >= HEAVY_MESSAGES
}

export function apply(ctx) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return undefined
  const root = document.documentElement
  let style = document.getElementById(STYLE_ID)
  if (style === null) {
    style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    document.head.appendChild(style)
  }
  try { window.__workBuddyPerfGuard?.dispose?.() } catch {}

  let prefs = readPreferences(window.localStorage?.getItem(STORAGE_KEY))
  let scrollTimer = 0
  let heavy = false
  let messageCount = 0
  let disposed = false

  function readMessageCount() {
    try {
      return document.querySelectorAll('[data-testid="conversation-shell"] [id^="user-message-"], [data-testid="conversation-shell"] [data-message-request-id]').length
    } catch { return 0 }
  }

  function applyPrefs() {
    root.dataset.wbpgCv = prefs.cv ? 'on' : 'off'
    root.dataset.wbpgClamp = prefs.clamp ? 'on' : 'off'
    root.dataset.wbpgMotion = prefs.motion ? 'on' : 'off'
    if (!prefs.scrollGovernor) root.removeAttribute('data-wbpg-scrolling')
    if (!prefs.cv) {
      root.removeAttribute('data-wbpg-turns')
      root.removeAttribute('data-wbpg-heavy')
      root.removeAttribute('data-wbpg-aggressive')
    }
    evaluate()
  }

  function evaluate() {
    if (disposed || !prefs.cv) return
    messageCount = readMessageCount()
    if (prefs.aggressiveTurns) root.setAttribute('data-wbpg-aggressive', '')
    else root.removeAttribute('data-wbpg-aggressive')
    if (prefs.autoDegrade) root.dataset.wbpgTurns = messageCount >= 20 ? 'on' : 'off'
    else root.dataset.wbpgTurns = prefs.aggressiveTurns ? 'on' : 'off'
  }

  function sample() {
    try {
      const memory = performance.memory
      const heapRatio = memory && memory.jsHeapSizeLimit > 0 ? memory.usedJSHeapSize / memory.jsHeapSizeLimit : 0
      messageCount = readMessageCount()
      const nextHeavy = prefs.cv && prefs.autoDegrade && isHeavy({
        nodes: document.getElementsByTagName('*').length,
        heapRatio,
        messages: messageCount,
      })
      if (nextHeavy !== heavy) {
        heavy = nextHeavy
        if (heavy) root.setAttribute('data-wbpg-heavy', '')
        else root.removeAttribute('data-wbpg-heavy')
      }
      evaluate()
    } catch {}
  }

  function onScroll(event) {
    if (disposed || !prefs.scrollGovernor) return
    const target = event.target
    if (!(target instanceof Element) || !target.matches('[data-virtuoso-scroller]')) return
    if (!root.hasAttribute('data-wbpg-scrolling')) root.setAttribute('data-wbpg-scrolling', '')
    window.clearTimeout(scrollTimer)
    scrollTimer = window.setTimeout(() => root.removeAttribute('data-wbpg-scrolling'), 140)
  }

  function set(next) {
    if (next === null || typeof next !== 'object' || Array.isArray(next)) return { ...prefs }
    const allowed = Object.keys(DEFAULTS)
    for (const key of allowed) {
      if (typeof next[key] === 'boolean') prefs[key] = next[key]
    }
    try { window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(prefs)) } catch {}
    applyPrefs()
    return { ...prefs }
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    window.clearTimeout(scrollTimer)
    window.clearInterval(timer)
    document.removeEventListener('scroll', onScroll, true)
    for (const name of ['wbpgCv', 'wbpgClamp', 'wbpgTurns', 'wbpgMotion', 'wbpgHeavy', 'wbpgAggressive', 'wbpgScrolling']) {
      root.removeAttribute('data-' + name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()))
    }
    window.__workBuddyPerfGuard = undefined
  }

  applyPrefs()
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  const timer = window.setInterval(sample, 5000)
  window.setTimeout(sample, 1200)

  window.__workBuddyPerfGuard = {
    version: VERSION,
    get prefs() { return { ...prefs } },
    get state() { return { heavy, messages: messageCount } },
    set,
    dispose,
  }
  try { ctx?.log?.info?.('workbuddy-perf-guard client applied v' + VERSION) } catch {}
  return dispose
}

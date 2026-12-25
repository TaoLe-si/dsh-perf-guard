/* zcode-perf-guard: injected renderer overlay for ZCode 3.16.3.
 * The official ZCode slot API cannot style the main chat DOM, so this script is
 * installed by scripts/overlay.mjs. It only changes CSS/layout behaviour in the
 * current renderer; it does not edit sessions or send requests.
 */
(() => {
  'use strict'
  if (window.__zcodePerfGuard) return

  const STORAGE_KEY = 'zcode-perf-guard:renderer'
  const DEFAULTS = { cv: true, clamp: true, scrollGovernor: true, autoDegrade: true, aggressiveTurns: false, motion: true }
  const root = document.documentElement
  const HEAVY_NODES = 12000
  const TURN_AUTO_THRESHOLD = 20
  let scrollingTimer = 0
  let observedTurns = 0
  let heavy = false

  function readPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS }
    } catch {
      return { ...DEFAULTS }
    }
  }

  let prefs = readPrefs()

  function applyPrefs() {
    root.dataset.zpgCv = prefs.cv ? 'on' : 'off'
    root.dataset.zpgClamp = prefs.clamp ? 'on' : 'off'
    root.dataset.zpgScroll = prefs.scrollGovernor ? 'on' : 'off'
    root.dataset.zpgMotion = prefs.motion ? 'on' : 'off'
    if (!prefs.scrollGovernor) root.removeAttribute('data-zpg-scrolling')
    if (!prefs.cv) {
      root.removeAttribute('data-zpg-turns')
      root.removeAttribute('data-zpg-heavy')
    }
  }

  function savePrefs(next) {
    prefs = { ...prefs, ...next }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)) } catch {}
    applyPrefs()
    evaluateTurns()
    return { ...prefs }
  }

  function countTurns() {
    try { return document.querySelectorAll('[data-v4-timeline-message-layer] [data-v4-turn-unit="true"]').length } catch { return 0 }
  }

  function evaluateTurns() {
    if (!prefs.cv) return
    const turns = countTurns()
    observedTurns = turns
    const aggressive = prefs.aggressiveTurns || (prefs.autoDegrade && turns >= TURN_AUTO_THRESHOLD)
    if (aggressive) root.dataset.zpgTurns = 'on'
    else root.removeAttribute('data-zpg-turns')
  }

  function sample() {
    try {
      let memoryHeavy = false
      if (performance.memory && performance.memory.jsHeapSizeLimit > 0) {
        memoryHeavy = performance.memory.usedJSHeapSize / performance.memory.jsHeapSizeLimit > 0.7
      }
      const nodes = document.getElementsByTagName('*').length
      const nextHeavy = prefs.cv && prefs.autoDegrade && (nodes >= HEAVY_NODES || memoryHeavy)
      if (nextHeavy !== heavy) {
        heavy = nextHeavy
        if (heavy) root.setAttribute('data-zpg-heavy', '')
        else root.removeAttribute('data-zpg-heavy')
      }
      evaluateTurns()
    } catch {
      // Sampling is best-effort and must never break the conversation renderer.
    }
  }

  function markScrolling(event) {
    if (!prefs.scrollGovernor) return
    const target = event.target
    if (!(target instanceof Element) || !target.matches('[data-v4-timeline-scroll="true"]')) return
    if (!root.hasAttribute('data-zpg-scrolling')) root.setAttribute('data-zpg-scrolling', '')
    window.clearTimeout(scrollingTimer)
    scrollingTimer = window.setTimeout(() => root.removeAttribute('data-zpg-scrolling'), 140)
  }

  applyPrefs()
  document.addEventListener('scroll', markScrolling, { capture: true, passive: true })
  window.setInterval(sample, 5000)
  setTimeout(sample, 1200)

  window.__zcodePerfGuard = {
    version: __PERF_GUARD_VERSION__,
    get prefs() { return { ...prefs } },
    set(next) { return savePrefs(next || {}) },
    get state() { return { heavy, turns: observedTurns, pref: { ...prefs } } },
  }
  console.info('[perf-guard] renderer overlay applied v' + __PERF_GUARD_VERSION__)
})()

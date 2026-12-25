import { test } from 'node:test'
import assert from 'node:assert/strict'

const SCROLL = '[data-conversation-scroll]'
const SPACER = '[data-chat-turn-spacer]'
const FOLLOW = '[data-chat-following-tail]'

class FakeElement {
  constructor(parent, ...selectors) {
    this.parent = parent
    this.selectors = new Set(selectors)
    this.children = []
    this.isConnected = true
    this.rect = { top: 0, bottom: 600, height: 600 }
    parent?.children.push(this)
  }

  matches(selector) {
    return selector.split(', ').some(piece => this.selectors.has(piece))
  }

  closest(selector) {
    return this.matches(selector) ? this : this.parent?.closest(selector) ?? null
  }

  contains(node) {
    for (let current = node; current; current = current.parent) {
      if (current === this) return true
    }
    return false
  }

  getBoundingClientRect() {
    return this.rect
  }

  querySelectorAll(selector) {
    const out = []
    const visit = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child)
        visit(child)
      }
    }
    visit(this)
    return out
  }
}

let definition
globalThis.window = { __ModuleLoader__: { load: value => { definition = value } } }
try {
  await import(new URL('../client.js', import.meta.url).href)
} finally {
  delete globalThis.window
}
const { canAutoReveal } = definition.factory(() => ({})).__internals

function harness() {
  const scroller = new FakeElement(null, SCROLL)
  scroller.clientHeight = 600
  scroller.scrollHeight = 1000
  scroller.scrollTop = 400
  const chat = new FakeElement(scroller)
  new FakeElement(chat, SPACER)
  const button = new FakeElement(chat, 'button')
  const document = { activeElement: null }
  button.ownerDocument = document
  button.rect = { top: 100, bottom: 140, height: 40 }
  return { scroller, chat, button, document }
}

test('auto-reveal requires the Chat to be following and the header to be visible', () => {
  const { scroller, chat, button, document } = harness()
  assert.equal(canAutoReveal(button), false)

  chat.selectors.add(FOLLOW)
  assert.equal(canAutoReveal(button), true)

  scroller.scrollTop = 390
  assert.equal(canAutoReveal(button), false, 'a scroller away from the bottom must not expand')
  scroller.scrollTop = 400

  button.rect = { top: -5, bottom: 35, height: 40 }
  assert.equal(canAutoReveal(button), false, 'a header outside the viewport must not be focused')
  button.rect = { top: 100, bottom: 140, height: 40 }

  document.activeElement = new FakeElement(scroller, 'textarea')
  assert.equal(canAutoReveal(button), false, 'typing in the composer must not steal focus')
  document.activeElement = null

  const otherFollow = new FakeElement(scroller, FOLLOW)
  button.parent = otherFollow
  assert.equal(canAutoReveal(button), false, 'a marker outside the button\'s Chat must not qualify')
})

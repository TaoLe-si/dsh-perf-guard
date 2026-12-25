import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install, parseArchive, readRendererHtml, serializeArchive, status, uninstall } from '../scripts/overlay.mjs'

function buildAsar(entries) {
  const root = { files: {} }
  const chunks = []
  let offset = 0
  for (const [path, text] of entries) {
    const buffer = Buffer.from(text, 'utf8')
    const parts = path.split('/')
    let node = root
    for (const part of parts.slice(0, -1)) {
      node.files[part] ??= { files: {} }
      node = node.files[part]
    }
    const hash = createHash('sha256').update(buffer).digest('hex')
    node.files[parts.at(-1)] = {
      size: buffer.length,
      offset: String(offset),
      integrity: { algorithm: 'SHA256', hash, blockSize: 4194304, blocks: [hash] },
    }
    chunks.push(buffer)
    offset += buffer.length
  }
  return serializeArchive(root, Buffer.concat(chunks))
}

test('overlay install/uninstall patches only renderer HTML and preserves other entries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-pg-asar-'))
  const file = join(directory, 'app.asar')
  const original = buildAsar([
    ['package.json', JSON.stringify({ version: '4.2.1' })],
    ['out/renderer/index.html', '<!doctype html><html><body><div id="root"></div></body></html>'],
    ['out/renderer/asset.js', 'console.log("asset")'],
  ])
  try {
    await writeFile(file, original)
    assert.deepEqual(status(file), { file, zcodeVersion: '4.2.1', supported: true, installed: false })
    const installed = install(file)
    assert.equal(installed.changed, true)
    assert.equal(installed.installed, true)
    const modified = await readFile(file)
    const { html } = readRendererHtml(modified)
    assert.match(html, /zcode-perf-guard:renderer:begin/)
    assert.match(html, /data-v4-timeline-message-layer/)
    assert.match(html, /__zcodePerfGuard/)
    assert.match(modified.toString('utf8'), /console\.log\("asset"\)/)
    assert.equal(install(file).changed, false, 'a second install is a no-op')

    const removed = uninstall(file)
    assert.equal(removed.changed, true)
    assert.equal(removed.installed, false)
    const restored = await readFile(file)
    assert.equal((await readRendererHtml(restored)).html.includes('zcode-perf-guard:renderer:begin'), false)
    assert.match(restored.toString('utf8'), /console\.log\("asset"\)/)
    const parsed = parseArchive(restored)
    assert.equal(parsed.header.files['out'].files.renderer.files['asset.js'].size, Buffer.byteLength('console.log("asset")'))
    assert.equal(uninstall(file).changed, false, 'a second uninstall is a no-op')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('overlay refuses unsupported ZCode renderer versions unless forced', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'zcode-pg-asar-version-'))
  const file = join(directory, 'app.asar')
  await writeFile(file, buildAsar([
    ['package.json', JSON.stringify({ version: '9.9.9' })],
    ['out/renderer/index.html', '<html><body></body></html>'],
  ]))
  try {
    assert.throws(() => install(file), /只验证过 ZCode 4\.2\.1/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

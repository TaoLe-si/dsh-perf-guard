#!/usr/bin/env node
/**
 * ZCode renderer overlay installer (unofficial).
 *
 * Patches `resources/app.asar` -> `out/renderer/index.html` with a CSS/JS block
 * that adds content-visibility, output clamping, scroll pausing and auto-degrade.
 * No other archive entry is modified except shifted offsets after index.html.
 * Tested against ZCode Desktop 4.2.1; updates replace app.asar and remove the
 * overlay, so rerun install after a ZCode update.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const BEGIN = '<!-- zcode-perf-guard:renderer:begin -->'
const END = '<!-- zcode-perf-guard:renderer:end -->'
const SUPPORTED_ZCODE_VERSION = '4.2.1'
const BLOCK_RE = /\n?<!-- zcode-perf-guard:renderer:begin -->[\s\S]*?<!-- zcode-perf-guard:renderer:end -->\n?/

export function parseArchive(buffer) {
  if (buffer.length < 16 || buffer.readUInt32LE(0) !== 4) throw new Error('不是 Electron ASAR 归档')
  const headerSize = buffer.readUInt32LE(4)
  const jsonLength = buffer.readUInt32LE(12)
  const dataStart = 8 + headerSize
  if (dataStart > buffer.length || 16 + jsonLength > buffer.length) throw new Error('ASAR 头部长度无效')
  const header = JSON.parse(buffer.subarray(16, 16 + jsonLength).toString('utf8'))
  return { header, dataStart }
}

function entryAt(header, parts) {
  let node = header
  for (const part of parts) {
    if (!node.files || !node.files[part]) return null
    node = node.files[part]
  }
  return node.files ? null : node
}

function walkEntries(node, visit) {
  for (const child of Object.values(node.files ?? {})) {
    if (child.files) walkEntries(child, visit)
    else visit(child)
  }
}

function readEntry(buffer, parsed, entry) {
  const start = parsed.dataStart + Number(entry.offset)
  return buffer.subarray(start, start + entry.size)
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function integrityFor(buffer) {
  const hash = sha256(buffer)
  return { algorithm: 'SHA256', hash, blockSize: 4194304, blocks: [hash] }
}

export function serializeArchive(header, data) {
  const json = Buffer.from(JSON.stringify(header), 'utf8')
  const padding = (4 - ((8 + json.length) % 4)) % 4
  const headerSize = 8 + json.length + padding
  const out = Buffer.alloc(8 + headerSize + data.length)
  out.writeUInt32LE(4, 0)
  out.writeUInt32LE(headerSize, 4)
  out.writeUInt32LE(headerSize - 4, 8)
  out.writeUInt32LE(json.length, 12)
  json.copy(out, 16)
  data.copy(out, 8 + headerSize)
  return out
}

export function readRendererHtml(buffer) {
  const parsed = parseArchive(buffer)
  const entry = entryAt(parsed.header, ['out', 'renderer', 'index.html'])
  if (!entry) throw new Error('app.asar 中没有 out/renderer/index.html')
  return { parsed, entry, html: readEntry(buffer, parsed, entry).toString('utf8') }
}

export function readZcodeVersion(buffer) {
  const parsed = parseArchive(buffer)
  const entry = entryAt(parsed.header, ['package.json'])
  if (!entry) throw new Error('app.asar 中没有根 package.json')
  return JSON.parse(readEntry(buffer, parsed, entry).toString('utf8')).version
}

function injectionBlock() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const css = readFileSync(join(ROOT, 'renderer', 'overlay.css'), 'utf8')
  const js = readFileSync(join(ROOT, 'renderer', 'overlay.js'), 'utf8').replaceAll('__PERF_GUARD_VERSION__', JSON.stringify(pkg.version))
  return `${BEGIN}\n<style id="zcode-perf-guard-style">\n${css}\n</style>\n<script id="zcode-perf-guard-script">\n${js.trim()}\n</script>\n${END}`
}

function patchArchive(buffer, transformHtml) {
  const { parsed, entry, html } = readRendererHtml(buffer)
  const oldContent = readEntry(buffer, parsed, entry)
  const nextHtml = transformHtml(html)
  if (nextHtml === html) throw new Error('渲染器没有被修改')
  const newContent = Buffer.from(nextHtml, 'utf8')
  const delta = newContent.length - oldContent.length
  const targetOffset = Number(entry.offset)

  entry.size = newContent.length
  entry.integrity = integrityFor(newContent)
  let shifted = 0
  walkEntries(parsed.header, (item) => {
    if (typeof item.offset !== 'string') return
    const offset = Number(item.offset)
    if (offset > targetOffset) {
      item.offset = String(offset + delta)
      shifted += 1
    }
  })

  const oldData = buffer.subarray(parsed.dataStart)
  const data = Buffer.allocUnsafe(oldData.length + delta)
  oldData.copy(data, 0, 0, targetOffset)
  newContent.copy(data, targetOffset)
  oldData.copy(data, targetOffset + newContent.length, targetOffset + oldContent.length)
  const out = serializeArchive(parsed.header, data)

  // Re-read the in-memory result before touching the installed app.
  const verify = readRendererHtml(out)
  if (verify.html !== nextHtml) throw new Error('重建 ASAR 后渲染器内容不一致')
  if (verify.entry.size !== newContent.length || verify.entry.integrity.hash !== sha256(newContent)) throw new Error('重建 ASAR 后完整性校验不一致')
  return out
}

function replaceArchive(file, next) {
  const temporary = `${file}.zpg-${process.pid}.tmp`
  try {
    writeFileSync(temporary, next)
    renameSync(temporary, file)
  } catch (error) {
    try { unlinkSync(temporary) } catch {}
    throw new Error(`写入 ${file} 失败（请先完全退出 ZCode）：${error instanceof Error ? error.message : String(error)}`)
  }
}

export function status(file) {
  const buffer = readFileSync(file)
  const version = readZcodeVersion(buffer)
  const { html } = readRendererHtml(buffer)
  const installed = html.includes(BEGIN) && html.includes(END)
  return { file, zcodeVersion: version, supported: version === SUPPORTED_ZCODE_VERSION, installed }
}

export function install(file, options = {}) {
  const buffer = readFileSync(file)
  const version = readZcodeVersion(buffer)
  if (version !== SUPPORTED_ZCODE_VERSION && !options.force) {
    throw new Error(`只验证过 ZCode ${SUPPORTED_ZCODE_VERSION} 的渲染器结构，本机是 ${version}。确认要尝试请加 --force。`)
  }
  const { html } = readRendererHtml(buffer)
  if (html.includes(BEGIN)) return { changed: false, ...status(file) }
  if (!html.includes('</body>')) throw new Error('渲染器 HTML 中找不到 </body>')
  const next = patchArchive(buffer, source => source.replace('</body>', `${injectionBlock()}\n</body>`))
  replaceArchive(file, next)
  return { changed: true, ...status(file) }
}

export function uninstall(file) {
  const buffer = readFileSync(file)
  const { html } = readRendererHtml(buffer)
  if (!html.includes(BEGIN)) return { changed: false, ...status(file) }
  const next = patchArchive(buffer, source => source.replace(BLOCK_RE, ''))
  replaceArchive(file, next)
  return { changed: true, ...status(file) }
}

function resolveAppAsar(argv) {
  const index = argv.indexOf('--app-asar')
  const explicit = index >= 0 ? argv[index + 1] : process.env.ZCODE_APP_ASAR
  const candidates = [
    explicit,
    process.env.ZCODE_INSTALL_DIR ? join(process.env.ZCODE_INSTALL_DIR, 'resources', 'app.asar') : null,
    'D:/Zcde/ZCode/resources/app.asar',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'app.asar') : null,
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'ZCode', 'resources', 'app.asar') : null,
  ].filter(Boolean)
  const found = candidates.find(candidate => existsSync(candidate))
  if (!found) throw new Error('找不到 ZCode 的 app.asar；请用 --app-asar <path> 或 ZCODE_APP_ASAR 指定。')
  return resolve(found)
}

async function main() {
  const [command = 'status', ...rest] = process.argv.slice(2)
  if (command === '--help' || command === '-h') {
    console.log('用法: node scripts/overlay.mjs <status|install|uninstall> [--app-asar <path>] [--force]')
    return
  }
  if (!['status', 'install', 'uninstall'].includes(command)) throw new Error(`未知命令: ${command}`)
  const file = resolveAppAsar(rest)
  const result = command === 'status' ? status(file) : command === 'install' ? install(file, { force: rest.includes('--force') }) : uninstall(file)
  console.log(JSON.stringify(result, null, 2))
  if (command === 'install' && result.changed) console.log('已注入渲染器 overlay；完全退出并重开 ZCode 后生效。')
  if (command === 'uninstall' && result.changed) console.log('已移除渲染器 overlay；完全退出并重开 ZCode 后生效。')
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}

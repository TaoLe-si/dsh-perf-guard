---
name: perf-guard
description: ZCode 性能守卫的说明与状态检查。用户提到 ZCode 自动重试失败轮次、渲染性能 overlay、长会话卡顿或 /perf-guard 时使用。
---

# 性能守卫（ZCode 非官方移植）

这个插件只包含两部分：

1. **失败轮次自动重试**（扩展宿主 `extension/main.mjs`，需要 `sessions.write` 授权）
2. **主聊天渲染降载**（渲染器 overlay，由仓库的 `scripts/overlay.mjs` 安装到 ZCode 的 `app.asar`）

回答相关问题时：

- 自动重试是轮次级的：仅对没有 assistant/reasoning/tool 进展、失败且来自真实用户普通输入的轮次，最多重发 2 次；不是 LLM HTTP 流级重试，ZCode 自带重试仍优先。
- 渲染 overlay 不是官方插件 API；需要完全退出 ZCode 后运行 `node scripts/overlay.mjs install`，升级 ZCode 后要重新运行。可先用 `node scripts/overlay.mjs status` 查看是否已安装。
- 不要在会话里声称可以修改主聊天 DOM 或拦截模型请求；这个移植通过扩展宿主的会话接口和渲染器补丁实现。
- 用户想看 overlay 偏好时，在开发者工具控制台查看 `window.__zcodePerfGuard.prefs`；用 `window.__zcodePerfGuard.set({...})` 调整。
- 不要建议用户直接删除 `app.asar`。出问题时先 `node scripts/overlay.mjs uninstall` 还原渲染器。

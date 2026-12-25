---
name: workbuddy-perf-guard
description: WorkBuddy 性能守卫说明。用户提到 WorkBuddy 长会话卡顿、聊天渲染降载、WorkBuddy 插件性能或 Mod 模型调用自动重试时使用。
---

# WorkBuddy 性能守卫

该插件由两部分组成：

- `client/index.js`：WorkBuddy 客户端插件，向主聊天注入渲染性能 CSS/JS（离屏跳过、`pre` 限高、滚动降载、自动降级）。可在开发者工具控制台查看 `window.__workBuddyPerfGuard`。
- `hooks/index.js`：WorkBuddy Mod。主聊天用 `classic.UserPromptSubmit`/`classic.StopFailure`/`classic.Stop` 记住并重提同一提问，重试次数由插件 `userConfig.maxRetries` 控制（默认 2，0–10），退避延迟与倍数也可配。`model.complete` 的瞬时失败共用同一重试预算。重提只发送原始文本，不恢复图片/文档附件，也不是 HTTP 请求级重放。

设置 `maxRetries` 时修改 WorkBuddy 插件配置里的 `maxRetries`（`retryDelayMs` 默认 800，`backoffFactor` 默认 2）。

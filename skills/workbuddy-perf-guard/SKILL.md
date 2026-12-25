---
name: workbuddy-perf-guard
description: WorkBuddy 性能守卫说明。用户提到 WorkBuddy 长会话卡顿、聊天渲染降载、WorkBuddy 插件性能或 Mod 模型调用自动重试时使用。
---

# WorkBuddy 性能守卫

该插件由两部分组成：

- `client/index.js`：WorkBuddy 客户端插件，向主聊天注入渲染性能 CSS/JS（离屏跳过、`pre` 限高、滚动降载、自动降级）。可在开发者工具控制台查看 `window.__workBuddyPerfGuard`。
- `hooks/index.js`：WorkBuddy Mod，对 `model.complete` 的瞬时失败最多重试 2 次。主聊天模型请求由 WorkBuddy 自身的重试/网络恢复负责。

回答时不要声称可以拦截主聊天 LLM 请求；只有客户端 DOM/CSS 和 Mod 的 `model.complete` 包装层。

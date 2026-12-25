# 性能守卫 · workbuddy-perf-guard

[WorkBuddy](https://www.workbuddy.cn/) 的性能插件（本仓库 `workbuddy` 分支）。它只包含两个能力：

1. **主聊天渲染性能**：官方 WorkBuddy **客户端插件**（`client` 字段，`apiVersion: 1`）在渲染进程里注入命名空间 CSS，并安装滚动降载/自适应降级逻辑。
2. **模型调用自动重试**：WorkBuddy **Mod**（`hooks/hooks.json` + `hooks/index.js`）包装 `model.complete` 操作，对瞬时失败做有上限重试。

不修改 WorkBuddy 的 `app.asar`，没有额外二进制依赖，也没有网络请求。

## 渲染性能（client）

入口 [client/index.js](client/index.js) 由 WorkBuddy 客户端插件加载，直接运行在渲染进程：

- `content-visibility:auto`：主聊天正文中的 `pre` 默认离屏跳过；消息较多（≥40 条）或 DOM/堆压力大时对 `[data-testid="conversation-shell"]` 中的消息容器启用；`[data-streaming]` 始终完整渲染。
- 输出限高：会话正文 `pre` 最大 320px 并内部滚动。
- 滚动降载：滚动 `[data-virtuoso-scroller]` 时给 `<html>` 加 `data-wbpg-scrolling`，暂停正文的过渡/动画并关闭 `backdrop-filter`，停滚 140ms 后恢复。
- 自动降级每 5 秒采样 DOM 节点（≥12000）、堆占比（≥70%）和消息数量；也可强制整会话跳过。
- `motion: false` 关闭会话正文的过渡动画；系统减少动态效果时自动减小动画时长。

偏好保存在 `localStorage['workbuddy-perf-guard:renderer']`。在 WorkBuddy 开发者工具控制台：

```js
window.__workBuddyPerfGuard.prefs
window.__workBuddyPerfGuard.set({ cv: true, clamp: true, scrollGovernor: true, autoDegrade: true, aggressiveTurns: false, motion: true })
window.__workBuddyPerfGuard.state
```

`dispose()` 可停止监听并清除 `data-wbpg-*` 属性。客户端插件加载器或手动调用 `window.__workBuddyPerfGuard.dispose()` 时使用。

## 模型调用自动重试（Mod）

[hooks/index.js](hooks/index.js) 是 WorkBuddy Mods 的 `register(on)` 入口，监听 `model.complete` 操作：

- 最多重试 2 次，退避 800ms / 2000ms；使用 `$.clock.sleep`（没有时退回定时器）。
- 仅对 `408 / 425 / 429 / 500 / 502 / 503 / 504` 或典型超时/网络/流关闭/空响应/上游过载文案重试。
- 不重试 `abort/cancel`、`CONTENT_REFUSED`、401/403/404/405/422 等永久失败；超过预算后原样抛出最后一次错误。

**边界说明**：WorkBuddy 主聊天有自己的模型重试和网络恢复（界面中的 `conversation-network-recovery`）；官方 Mods API 没有暴露主聊天 LLM 请求的内部中间件。这个 Mod 只对文档化的 `$.model.complete` 模型调用做自动重试，不是 DSH 的 `llm/stream` 或 WorkBuddy 主聊天请求级中间件。

## 安装

在 WorkBuddy 的插件管理中把本目录作为本地插件/市场源添加，安装并启用 `workbuddy-perf-guard`。当前目录同时包含：

- 插件清单：`.codebuddy-plugin/plugin.json`
- 本地市场清单：`.codebuddy-plugin/marketplace.json`（市场名 `workbuddy-perf-guard-marketplace`）

刷新/重开 WorkBuddy 后，新会话应加载客户端插件。WorkBuddy 版本为 5.13.2 的目录与模板结构下开发；若使用其他版本，请先确认 `client` 插件与 Mods 的 `modules` 入口仍兼容。

## 开发与验证

```sh
npm run check
npm test
```

测试覆盖客户端偏好/阈值、WorkBuddy DOM 选择器约定、清单一致性，以及 `model.complete` 中继的瞬时错误分类、重试次数与退避。需要 WorkBuddy 的实际运行验证时，查看插件启用状态和渲染器是否注入 `#workbuddy-perf-guard-style`。

## 隐私与许可

客户端只读取 DOM 尺寸/节点数量并注入本地 CSS；不读取会话正文、不调用网络。Mod 只处理被包装的模型调用错误，不记录提示词或响应。所有数据留在本机。

[MIT License](LICENSE)。DSH 原版在 `dsh` 分支，ZCode overlay 版在 `zcode` 分支。

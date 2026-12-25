# 性能守卫 · workbuddy-perf-guard

[WorkBuddy](https://www.workbuddy.cn/) 的性能插件（本仓库 `workbuddy` 分支）。它包含两个能力：

1. **主聊天渲染性能**：WorkBuddy 客户端插件在渲染进程注入命名空间 CSS，并安装滚动降载/自适应降级逻辑。
2. **主聊天自动重试 + Mod 模型调用自动重试**：Mod 记住用户的提问，在主聊天发生可重试的失败后自动重新提交；重试次数、首次延迟、退避倍数都是**插件自己的 `userConfig` 配置**，不依赖宿主的重试设置。

不修改 WorkBuddy 的 `app.asar`，没有额外二进制依赖，也没有网络请求。

## 渲染性能（client）

入口 [client/index.js](client/index.js) 由 WorkBuddy 客户端插件加载，直接运行在渲染进程：

- `content-visibility:auto`：主聊天正文 `pre` 默认离屏跳过；消息多（≥40 条）或 DOM/堆压力大时对 `[data-testid="conversation-shell"]` 中的消息容器启用；`[data-streaming]` 始终完整渲染。
- 输出限高：会话正文 `pre` 最大 320px 并内部滚动。
- 滚动降载：滚动 `[data-virtuoso-scroller]` 时设置 `data-wbpg-scrolling`，暂停正文动画/过渡并关闭 `backdrop-filter`，停滚 140ms 后恢复。
- 每 5 秒采样 DOM 节点（≥12000）、堆占比（≥70%）和消息数量，自动降级；也可强制整会话跳过。
- `motion: false` 关闭会话正文动画；系统减少动态效果时自动减小动画时长。

偏好保存在 `localStorage['workbuddy-perf-guard:renderer']`。WorkBuddy 开发者工具控制台：

```js
window.__workBuddyPerfGuard.prefs
window.__workBuddyPerfGuard.state
window.__workBuddyPerfGuard.set({ cv: true, clamp: true, scrollGovernor: true, autoDegrade: true, aggressiveTurns: false, motion: true })
window.__workBuddyPerfGuard.dispose()
```

## 自动重试（Mod）

[hooks/index.js](hooks/index.js) 是 WorkBuddy Mods 的 `register(on, options)` 入口。

### 主聊天

- `classic.UserPromptSubmit`：记住每个会话最近一次用户提问，并把本次提问的重试次数清零。
- `classic.StopFailure`：仅对 `rate_limit`、`overloaded`、`server_error`（以及详情属于瞬时网络/超时的 `unknown`）触发插件重试；不重试认证、计费、参数、模型不存在、`max_output_tokens` 等错误，也不处理子代理失败。
- 重试通过 `$.prompt.submit({ text, asUser: true })` 重新提交同一个文本提问；使用 `$.clock.after` 定时，不阻塞失败钩子。
- 已达到自定义次数上限后不再重试；`classic.Stop` 成功后清零；新的用户提示会开始新的重试预算。
- 这是**重新提交同一轮用户文本**，不是重放原始 HTTP 请求/工具上下文，也不负责恢复原提问的图片/文档附件；因此只应把它看作 WorkBuddy 官方钩子能实现的对等重试。

### 插件内配置（`userConfig`）

定义在 `.codebuddy-plugin/plugin.json`，随插件清单在 WorkBuddy 插件配置中显示，由插件自己读取并执行：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `maxRetries` | `2` | 单次用户提问失败后自动重试次数（0 关闭，最大 10） |
| `retryDelayMs` | `800` | 首次重试前等待毫秒数（100–10000） |
| `backoffFactor` | `2` | 每次重试的延迟增长倍数（1–4）；默认 800ms、1600ms、3200ms… |

`options` 会传入 `register(on, options)`；`normalizeRetryOptions` 负责把配置值夹紧到合法范围。测试覆盖了重试次数即停、退避延迟、新提问重置、失败后成功重置等状态机行为。

### 辅助模型调用

同一 Mod 也包装了 `model.complete`：对 408/425/429/500/502/503/504 或典型超时/网络/流关闭文案最多重试 `maxRetries` 次，不重试 abort/取消/内容拒绝等永久错误。这一操作与主聊天自动重试共用插件配置。

## 安装

在 WorkBuddy 的插件管理中把本目录作为本地插件/市场源添加，安装并启用 `workbuddy-perf-guard`。当前目录同时包含：

- 插件清单：`.codebuddy-plugin/plugin.json`（含 `userConfig` 与客户端入口）
- 本地市场清单：`.codebuddy-plugin/marketplace.json`（市场名 `workbuddy-perf-guard-marketplace`）

刷新/重开 WorkBuddy 后加载客户端插件。当前在 WorkBuddy 5.13.2 的插件 CLI 中通过 `plugin validate`（plugin 与 marketplace 两份清单），并有 Node 单测覆盖状态机。

## 开发与验证

```sh
npm run check
npm test
```

需要 WorkBuddy 的实际运行验证时，查看插件启用状态、`#workbuddy-perf-guard-style` 是否注入，以及钩子日志/重力图。`classic.StopFailure` → 定时 `prompt.submit` 这条主聊天流程目前由状态机单测和官方 API 类型校验覆盖；尚未做真实失败请求的端到端回归。

## 隐私与许可

客户端只读取 DOM 尺寸/节点数量并注入本地 CSS；不读取会话正文、不调用网络。Mod 只在会话内短暂保存最近一次用户提示文本用于重试，成功/新提示/session 结束后清空或覆盖；不持久化提示词或响应。所有数据留在本机。

[MIT License](LICENSE)。DSH 原版在 `dsh` 分支，ZCode overlay 版在 `zcode` 分支。

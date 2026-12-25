# Changelog

## 0.1.0 — WorkBuddy 移植

- 从 `zcode` 分支新建 `workbuddy` 分支，按 WorkBuddy 插件结构重新组织。
- 客户端插件：`client/index.js` 通过 WorkBuddy 客户端插件入口注入渲染性能 CSS 与运行时（`data-testid="conversation-shell"`、`[data-virtuoso-scroller]`、`[data-message-request-id]`/`[id^="user-message-"]`），无需修改 `app.asar`。
- Mod：`hooks/hooks.json` 自动加载 `hooks/index.js`。现在新增**主聊天自动重试**：`classic.UserPromptSubmit` 记录提问，`classic.StopFailure` 对可重试失败通过 `$.prompt.submit({ text, asUser: true })` 重新提交；`classic.Stop` 成功后清零，新提示开始新预算，子代理失败不计数。
- 插件自有 `userConfig`：`maxRetries`（默认 2，0 关闭，最高 10）、`retryDelayMs`（默认 800ms）、`backoffFactor`（默认 2）。`register(on, options)` 读取并夹紧这些配置；主聊天重试与 `model.complete` 重试共用。
- 保留 `model.complete` 瞬时失败中继；它仍只是辅助模型调用的重试，主聊天则走 `StopFailure` 状态机。
- 边界：主聊天重试是重新提交同一文本提问，不是 HTTP 请求级重放，也不重放图片/文档附件；尚未做真实失败请求端到端验证。

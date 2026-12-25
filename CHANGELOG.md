# Changelog

## 0.1.0 — WorkBuddy 移植

- 从 `zcode` 分支新建 `workbuddy` 分支，按 WorkBuddy 插件结构重新组织。
- 客户端插件：`client/index.js` 通过 WorkBuddy 客户端插件入口注入渲染性能 CSS 与运行时（`data-testid="conversation-shell"`、`[data-virtuoso-scroller]`、`[data-message-request-id]`/`[id^="user-message-"]`），无需修改 `app.asar`。
- Mod：`hooks/hooks.json` 自动加载 `hooks/index.js`，包装 `model.complete` 操作，对瞬时错误最多重试 2 次（800ms / 2000ms）。
- 清单：`.codebuddy-plugin/plugin.json`（`client.platform=web`、`apiVersion=1`、`format=module`）与 `.codebuddy-plugin/marketplace.json`。
- 说明：主聊天自动重试由 WorkBuddy 自身负责；官方 Mods 没有主聊天 LLM 请求中间件，本分支的 Mod 重试仅覆盖 `model.complete` 操作。

# 性能守卫 · zcode-perf-guard

[ZCode](https://zcode.z.ai/) 的非官方性能移植版（本仓库 `zcode` 分支）。只移植 DSH 版的两个功能：

1. **失败轮次自动重试**（扩展宿主 + `sessions.write` 授权）
2. **主聊天渲染性能降载**（渲染器 overlay，需要修改本机 `app.asar`）

不包含诊断面板、子代理模型目录/换模或输出清理。

## 为什么需要 overlay

ZCode 4.2.1 的插件 API（hooks / 扩展宿主 / 插槽）没有 LLM 流中间件，也不能向主聊天 DOM 注入 CSS 或 JS；官方插槽明确只接受数据，样式由宿主决定，扩展视图只能打开自己的侧栏页面。因此 DSH 的 `llm/stream` 重试和 `client.js` 渲染优化不能通过标准插件实现。本分支按用户选择走非官方路线：

- 自动重试用 ZCode 官方扩展宿主的会话读写 API，在**轮次级别**兜底（不是 HTTP/流级中间件；ZCode 内置的模型重试仍先工作）。
- 渲染性能用安装脚本给 `resources/app.asar` 的 `out/renderer/index.html` 注入一段 CSS/JS overlay。已验证本机 ZCode Desktop 4.2.1；ZCode 升级会替换 `app.asar`，overlay 随之丢失，需要重新安装。

## 安装

要求：ZCode Desktop **4.2.1**、Node.js 20+（仅安装/开发时用）。安装插件并授权后，需要**完全退出 ZCode** 再运行 overlay 安装器。

1. 将本目录作为本地插件市场添加到 ZCode（设置 → 插件市场 → 新增 / 添加本地来源；市场名 `zcode-perf-guard-marketplace`），或使用本机 CLI：

   ```powershell
   $zcode = "D:\Zcde\ZCode\resources\glm\zcode.cjs"
   node $zcode plugins marketplace add "C:\Users\Administrator\.dsh\profiles\desktop\plugins\dsh-perf-guard" --scope user
   node $zcode plugins install zcode-perf-guard@zcode-perf-guard-marketplace --scope user
   node $zcode plugins enable zcode-perf-guard@zcode-perf-guard-marketplace --scope user
   ```

2. 在 ZCode 的插件详情页或启动页授权 `sessions.write`（插件激活后若未授权，会自动等待并每 5 秒重试订阅；授权后无需重启）。
3. 完全退出 ZCode。
4. 在本目录运行 overlay 安装器，然后重开 ZCode：

   ```powershell
   node scripts/overlay.mjs install
   # 等价于默认查找 D:\Zcde\ZCode\resources\app.asar；也可以用 --app-asar 指定
   ```

5. 打开一个长对话验证：聊天滚动应更轻、代码/输出块限高；失败的空轮次会自动重发。可在 ZCode 开发者工具控制台执行 `window.__zcodePerfGuard` 查看或调整渲染 overlay 偏好。

卸载 overlay（同样先完全退出 ZCode）：

```powershell
node scripts/overlay.mjs uninstall
```

禁用插件或撤销 `sessions.write` 授权即可停止自动重试；overlay 的启用状态由 `localStorage`（键 `zcode-perf-guard:renderer`）保存。

## 自动重试的边界

扩展入口在 [extension/main.mjs](extension/main.mjs)，订阅 `workbench.visibleSessions()` 返回的本机会话（最多 8 个，跳过草稿），通过 `sessions.onDidChangeRows`（协议 `sessions: 1, rows: 4`）维护行投影：

- 只处理**最新 `turnHeader.state === 'failed'`** 的轮次。
- 只有该轮没有 `assistantText`、`reasoning`、`toolCall` 进展，且存在 `origin === 'realUser'`、非 `/` 命令、非 `sendGoalCommand` 的用户输入时才重试。
- 同一轮最多 2 次，延迟 1.2 秒、3.2 秒；发送前重新确认这仍是同一个失败轮次；新轮次/状态变化会取消计划中的重试。
- 通过 `ctx.sessions.sendToSession({ sessionId, prompt })` 重发原文本，不改变模型、不增加额外提示词。`sendToSession` 被拒绝或抛错后本轮不再重试。
- **不会**重试已有输出的轮次，避免重复工具调用/重复文本；不会重试中断、完成或非用户发起的轮次。这与 DSH 的 llm/stream 级、按状态码判断的重试并不等价；ZCode 自己的模型重试优先负责瞬时网络/提供商错误。
- 重试会再次请求模型并消耗额度；插件必须获得 `sessions.write` 才能调用 `sendToSession`。未授权时扩展仍激活，但会记录一次警告并等待授权。

## 渲染 overlay

安装器 [scripts/overlay.mjs](scripts/overlay.mjs) 只改 `app.asar` 中 `out/renderer/index.html` 这一项，并同步修正被后移文件的偏移与 SHA-256 完整性字段；不会覆盖其他文件。注入内容来自 [renderer/overlay.css](renderer/overlay.css) 与 [renderer/overlay.js](renderer/overlay.js)，并带有 `zcode-perf-guard:renderer:begin/end` 标记，可逆卸载。

针对 ZCode 4.2.1 v4 会话 DOM（`data-v4-timeline-message-layer`、`data-v4-turn-unit`、`data-tool-call-id`、`data-reasoning-content`、`data-v4-timeline-scroll`）实现：

- `content-visibility:auto`：工具调用块和 reasoning 内容默认离屏跳过；长会话（≥20 个回合）或 DOM ≥12000 / 堆用量 ≥70% 时，对历史整回合也启用；实时尾部（`data-v4-live-tail`）始终完整渲染。
- 长输出限高：会话正文的 `pre` 最多 320px 并内部滚动。
- 滚动降载：滚动 `data-v4-timeline-scroll` 时给 `<html>` 加 `data-zpg-scrolling`，暂停动画/过渡并关闭 `backdrop-filter`，停滚 140ms 后恢复。
- 自动降级每 5 秒采样一次；偏好存在 `localStorage['zcode-perf-guard:renderer']`，控制台 API：

  ```js
  window.__zcodePerfGuard.prefs
  window.__zcodePerfGuard.set({ cv: true, clamp: true, scrollGovernor: true, autoDegrade: true, aggressiveTurns: false, motion: true })
  ```

  `aggressiveTurns: true` 强制整回合离屏跳过；`motion: false` 关闭正文的过渡/动画。若出现滚动跳动或布局测量异常，先关闭 `cv` 或 `aggressiveTurns`。

overlay 修改的是 ZCode 安装文件，不是官方扩展点：ZCode 升级后需重新运行安装器；版本不是 4.2.1 时安装器默认拒绝（确认结构兼容后可用 `--force`）。脚本先写入临时文件并能在写回前验证重建结果；写入失败通常是因为 ZCode 尚在运行，完全退出后重试。官方插件 API 的正式方案仍需 ZCode 提供主渲染器样式和 LLM 请求钩子。

## 开发与验证

```sh
npm run check
npm test
node scripts/overlay.mjs status
```

测试覆盖自动重试候选判定、manifest 的扩展入口/授权/协议声明，以及在合成 ASAR 上安装/卸载 overlay、拒绝非 4.2.1 的渲染器结构。用本机 ZCode CLI 验证插件清单：

```powershell
node "D:\Zcde\ZCode\resources\glm\zcode.cjs" plugins validate "C:\Users\Administrator\.dsh\profiles\desktop\plugins\dsh-perf-guard"
```

## 隐私与许可

overlay 与扩展均无网络访问；只读本地会话投影用于检测失败轮次，重试会通过 ZCode 的会话接口再次请求模型。扩展持有 `sessions.write` 时可以给本机任意会话发消息；只启用可信插件。

[MIT License](LICENSE)。原 DSH 版在 `dsh` 分支。

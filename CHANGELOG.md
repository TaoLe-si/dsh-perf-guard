# Changelog

## 0.1.0 — ZCode 移植（overlay）

- 从 `dsh` 分支的 `dsh-perf-guard` 1.13.0 新建 `zcode` 分支，只移植**自动重试**和**渲染性能**两部分。
- 自动重试：ZCode 扩展宿主入口监听可见会话的失败轮次；仅在没有 assistant/reasoning/tool 进展、原始输入是真实用户普通文本时，通过 `sessions.sendToSession` 重发，每轮最多 2 次（1.2s / 3.2s）。需要 `sessions.write` 授权。
- 渲染性能：非官方 overlay 修改本机 ZCode 4.2.1 的 `app.asar` 中 `out/renderer/index.html`，注入 CSS/JS：离屏块 `content-visibility`、长会话整回合跳过、工具/代码块限高、滚动期间暂停动画/过渡/滤镜、自动降级、可选关闭动效。安装器支持 `status` / `install` / `uninstall`，并更新文件名偏移与完整性哈希。
- 官方 ZCode 插件 API 没有 LLM 流钩子或主聊天 DOM/CSS 注入；这里按用户选择采用 overlay 路线，因此需要先完全退出 ZCode 再运行安装脚本。ZCode 升级后 overlay 会丢失，需要重新运行。
- 诊断面板、子代理模型目录/换模、输出清理等非本次要求的 DSH 功能不包含在此分支。

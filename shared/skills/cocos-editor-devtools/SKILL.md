---
name: cocos-editor-devtools
description: 当需要通过 CDP 或 Node Inspector 直连 Cocos Creator 桌面编辑器，检查 Electron 主进程、编辑器窗口、已加载的 .ccc 模块或请求处理器时使用。适合无需截图或 Computer Use 的编辑器代码探索和调试。
---

# 直连 Cocos Creator 编辑器调试

先核对目标 Creator 的 PID、当前工作状态和完整 `--project` 路径。编辑器窗口、Electron 主进程和游戏 Web 预览是不同的调试目标，先确认要读取哪一处。

| 目标 | 调试入口 |
| --- | --- |
| 已开放 Chromium CDP 的编辑器窗口 | 用 `lsof` 查该 PID 的本地监听端口，确认 `/json/list` 列出 Creator 目标，再用 Playwright `connectOverCDP` 或能指定 CDP 端点的 DevTools 工具。 |
| 主进程，或没有 Chromium CDP 的现有编辑器窗口 | 用下方脚本连接该 PID 的本机 Node Inspector。脚本可在主进程列出 `webContents`、读取模块，也可通过 `webContents.debugger` 向指定窗口发送 `Runtime.evaluate`。 |
| 浏览器里的游戏 Web 预览 | 对现有预览标签使用 Chrome DevTools MCP。需要恢复 `/scripting/polyfills/bundle.js` 的 HTTP 500 时，使用 `cocos-preview-polyfills-recovery`。 |

## Node Inspector 命令

脚本使用 Node.js 22 或更新版本及 macOS Swift 命令行工具。默认尝试连接 `127.0.0.1:9229`，已打开其他 IPv4 回环 Inspector 端口时可传 `--inspect-port`。临时激活限已验证的 Creator 3.8.7 和 Electron 31.3.1。

```bash
node <本技能目录>/scripts/creator-debug.mjs \
  --project <项目绝对路径> --pid <Creator主进程PID> --activate

node <本技能目录>/scripts/creator-debug.mjs \
  --project <项目绝对路径> --pid <Creator主进程PID> --activate \
  --window main --expression '({ version: Editor.App.version, page: location.pathname.split("/").at(-1) })'
```

- 不传表达式时，列出窗口 ID、类型和页面文件名。`--window main` 选主编辑器，也可传列出的 `webContents.id`。`--main --expression` 在 Electron 主进程求值。表达式应短小、有界，首轮只读。
- 如果目标没有 Inspector 且本次需要直连，传 `--activate`。脚本通过 macOS 内核核对所有者、可执行文件、项目参数和 `SIGUSR1` 处理器，再检查版本、Electron fuse 和端口。它只向该 PID 发送信号。握手失败时，脚本会尝试重新连接并关闭自己启用的端点，若仍在监听则报告状态。复用的监听保留。
- 同一 PID 和端口一次运行一条调试命令。锁文件保存该命令的 PID。如果异常退出后锁仍存在，核对持有锁的命令已经结束，再清理该锁。窗口求值超时后，本次附加的 `webContents.debugger` 会释放。
- 将 HTTP 预览端口和调试端口分别核对。列出窗口或得到表达式结果后，核对返回的 PID、窗口 ID 和可见的 `Editor` 版本。临时模式同时确认监听已关闭。检查失败时按现场结果选择已有 CDP、该能力的 Editor MCP 工具，或在用户同意重新启动时将 `--remote-debugging-port` 加到带登录态的正常启动流程。

要读 `.ccc` 模块的导出、查 Express 路由或沿闭包定位实际处理器，读取 [运行时代码探索](references/editor-runtime.md)。

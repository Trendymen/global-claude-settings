---
name: cocos-editor-devtools
description: 当需要通过 CDP 或 Node Inspector 直连 Cocos Creator 桌面编辑器，检查 Electron 主进程、编辑器窗口、已加载的 .ccc 模块或请求处理器时使用。适合无需截图或 Computer Use 的编辑器代码探索和调试。
---

# 直连 Cocos Creator 编辑器调试

先核对目标 Creator 的 PID、当前工作状态和完整 `--project` 路径。编辑器窗口、Electron 主进程和游戏 Web 预览是不同的调试目标，先确认要读取哪一处。

| 目标 | 调试入口 |
| --- | --- |
| 已开放 Chromium CDP 的编辑器窗口 | macOS 用 `lsof`、Windows 用 `Get-NetTCPConnection`（或 `netstat -ano -p TCP`）查该 PID 的本地监听端口，确认 `/json/list` 列出 Creator 目标，再传 `--cdp-port` 给下方脚本，或用 Playwright `connectOverCDP` / DevTools 连接。 |
| 主进程，或编辑器窗口（通过 Node Inspector） | 用下方脚本连接该 PID 的本机 Node Inspector。脚本可在主进程列出 `webContents`、读取模块，也可通过 `webContents.debugger` 向指定窗口发送 `Runtime.evaluate`。 |
| 浏览器里的游戏 Web 预览 | 对现有预览标签使用 Chrome DevTools MCP。需要恢复 `/scripting/polyfills/bundle.js` 的 HTTP 500 时，使用 `cocos-preview-polyfills-recovery`。 |

## 前提条件与平台差异

脚本支持 **macOS（`darwin`）** 与 **Windows（`win32`）**，均要求 Node.js 22 或更新版本：

- **macOS**：额外需要 Swift 命令行工具。默认连接 `127.0.0.1:9229`，已打开其他回环端口时可传 `--inspect-port`。若未开启 Inspector，可加 `--activate` 通过 `SIGUSR1` 临时激活（限已验证的 Creator 3.8.7 和 Electron 31.3.1）。
- **Windows**：使用系统内置 PowerShell（`Get-CimInstance` / `Get-NetTCPConnection`，不可用时自动回退 `wmic` / `netstat -ano -p TCP`）。
  - **Windows 不支持 `SIGUSR1` 热唤醒**：无法向已运行的 `CocosCreator.exe` 注入开启 Node Inspector。需要主进程或窗口调试时，必须在启动 `CocosCreator.exe` 时带上 `--inspect=9229`（按需同时带 `--remote-debugging-port=9222`；直接启动不经过 Dashboard，可能需要在编辑器内重新登录）。
  - 目标 Windows 实例尚未开启调试端口时，脚本不会假装激活，而是返回 `reason: "win32-no-sigusr1"` 的结构化诊断 JSON（含 Electron Fuse 状态、已探测端口和可直接执行的 PowerShell 重启命令）。
  - 目标 Windows 实例已携带 `--inspect` 或 `--remote-debugging-port` 启动时，脚本自动识别端口并直连求值；只开启了 CDP 端口时支持窗口列表和 `--window` 求值（`--main` 主进程求值必须开启 `--inspect`）。

## 调试命令

macOS（支持复用已有端口或 `--activate` 临时激活）：

```bash
node <本技能目录>/scripts/creator-debug.mjs \
  --project <项目绝对路径> --pid <Creator主进程PID> --activate

node <本技能目录>/scripts/creator-debug.mjs \
  --project <项目绝对路径> --pid <Creator主进程PID> --activate \
  --window main --expression '({ version: Editor.App.version, page: location.pathname.split("/").at(-1) })'
```

Windows PowerShell（先带调试参数启动 Creator，再直连求值）：

```powershell
# 带 Node Inspector 与 CDP 端口启动（首次需要调试或重启时执行）
& "<CocosCreator.exe路径>" --project "<项目绝对路径>" --inspect=9229 --remote-debugging-port=9222

# 连接已开启 Inspector 的实例（自动识别命令行中的 --inspect 端口，也可显式传 --inspect-port）
node "<本技能目录>\scripts\creator-debug.mjs" --project "<项目绝对路径>" --pid <Creator主进程PID>

# 显式通过 CDP 端口读取主编辑器窗口信息（PowerShell 5.1 传原生程序会吞掉内部双引号，表达式避免使用双引号）
node "<本技能目录>\scripts\creator-debug.mjs" --project "<项目绝对路径>" --pid <Creator主进程PID> --cdp-port 9222 --window main --expression '({ version: Editor.App.version, page: location.pathname })'
```

## 行为与安全约束

- 不传表达式时，列出窗口 ID、类型和页面文件名。`--window main` 选主编辑器，也可传列出的窗口 ID。`--main --expression` 在 Electron 主进程求值。表达式应短小、有界，首轮只读。
- macOS 传 `--activate` 时，脚本通过内核接口核对所有者、可执行文件、项目参数和 `SIGUSR1` 处理器，再检查版本、Electron Fuse 和端口，只向该 PID 发信号。握手失败时会尝试重连并关闭自己启用的端点；复用监听则保留。
- 同一 PID 和端口一次运行一条调试命令。锁文件保存该命令的 PID。如果异常退出后锁仍存在，核对持有锁的命令已经结束，再清理该锁。窗口求值超时后，本次附加的 `webContents.debugger` 会释放。
- 将 HTTP 预览端口和调试端口分别核对。列出窗口或得到表达式结果后，核对返回的 PID、窗口 ID 和可见的 `Editor` 版本。macOS 临时模式同时确认监听已关闭。检查失败时按现场结果选择已有 CDP、Editor MCP 工具，或在用户同意重启后带调试参数重新启动。

要读 `.ccc` 模块的导出、查 Express 路由或沿闭包定位实际处理器，读取 [运行时代码探索](references/editor-runtime.md)。

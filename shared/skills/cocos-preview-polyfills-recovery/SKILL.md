---
name: cocos-preview-polyfills-recovery
description: 当 Cocos Creator Web 开发预览报 `/scripting/polyfills/bundle.js failed`，且请求返回 HTTP 500 时，用于诊断 ASAR 临时副本缺失、原地恢复和验证。适用于 Creator 本地预览的这个兼容脚本错误。
---

# 恢复 Cocos 预览兼容脚本

在 Creator 3.8.7 上已验证，`preview` 扩展用 `sendFile()` 发送 `@editor/build-polyfills/prebuilt/preview/bundle.js`。该版本的 Electron 把 ASAR 里的文件解包到临时目录，并在进程内缓存路径。临时副本消失时，刷新会让同一进程继续打开原路径并返回 `ENOENT`。遇到其他版本，以实际路由、日志和安装包内容为准。

脚本支持 **macOS（`darwin`，`Contents/Resources/app.asar`）** 与 **Windows（`win32`，`resources\app.asar`）**，均要求 Node.js 22 或更新版本：macOS 需 Swift 命令行工具，Windows 使用内置 PowerShell（`Get-CimInstance` / `Get-NetTCPConnection`，失败时自动回退 `wmic` / `netstat`）。

1. 从当前项目的 `profiles/v2/packages/server.json` 取 `server_port`。核对预览首页的项目标题、监听进程 PID 和 Creator 的完整 `--project` 路径。定位发生错误的实例后，再查 `temp/logs/project.log`。
2. 运行下方命令诊断现场。两次 `bundle.js` 请求都返回 HTTP 500，且新增的 `ENOENT` 指向同一系统临时目录缺失文件时，脚本会返回 `candidate`。
3. 用户要求修复时，用配套的 `cocos-editor-devtools` 技能在同一 Creator 主进程里[确认脚本的实际缺失路径](references/confirm-runtime-path.md)。用得到的 `missing` 路径作为 `--expected-path`，然后加 `--apply` 运行恢复脚本。脚本同时核对两次新日志和安装包的 SHA-256，只以不覆盖已有文件的方式补回仍缺失的文件，并在同一实例上复查 HTTP 状态和 SHA-256。
   - **Windows 说明**：Windows 不支持 `SIGUSR1` 热唤醒 Node Inspector，因此第 3 步直连主进程确认 `missing` 路径要求目标 `CocosCreator.exe` 启动时已带 `--inspect` 参数。如果当前 Windows 实例未带 `--inspect` 启动，无法在线核对进程内缓存路径时，先保存编辑器工作后直接重启 Creator 恢复预览即可。
4. `healthy` 或 `restored` 表示脚本请求已通过。用 Chrome DevTools MCP 无缓存刷新受影响的预览页，确认这个请求成功，预览错误框消失。已有预览会话优先复用。记录是否在原 PID 下完成。

macOS：

```bash
node <本技能目录>/scripts/recover-polyfills.mjs \
  --project <项目绝对路径> --pid <Creator主进程PID> --port <预览HTTP端口>
```

Windows PowerShell：

```powershell
node "<本技能目录>\scripts\recover-polyfills.mjs" --project "<项目绝对路径>" --pid <Creator主进程PID> --port <预览HTTP端口>
```

若端口归属、安装包完整性或路径对不上，先查实际路由。原地恢复条件无法证实、用户允许结束当前实例时，保存编辑器工作后重启 Creator，再复查请求。HTTP 500 和 `ENOENT` 能定位丢失的文件，删除原因需要独立证据。

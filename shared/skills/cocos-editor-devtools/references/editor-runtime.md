# 运行时代码探索

## 按进程查实际加载的模块

先查询 `process.pid`、`process.versions.electron` 或 `Editor.App.version`，确认求值上下文。主进程中用 `process.mainModule.require('node:module')._cache` 查看已加载的 CommonJS 模块。对 `.ccc` 文件，优先从缓存里的 `exports` 找目标函数，再在目标进程内执行 `Function.prototype.toString.call(fn)`。这一结果能说明加载后的实现，文件本身的编码格式需要另行核对。先列路径和导出名，再读取目标函数。 [Electron 主进程调试](https://www.electronjs.org/docs/latest/tutorial/debugging-main-process/)

下面的表达式可传给 `creator-debug.mjs --main --expression`。它读取 Creator 3.8.7 已注册的预览兼容脚本路由。其他版本先确认模块路径和导出结构。

```javascript
(() => {
    const cache = process.mainModule.require('node:module')._cache;
    const module = Object.values(cache).find(item => item.filename?.replace(/\\/g, '/').endsWith('/builtin/server/dist/plugin.ccc'));
    const route = module?.exports?.getArray?.find(item => new RegExp(item.regexp).test('/scripting/polyfills/bundle.js'));
    return route ? { plugin: route.name, url: route.url, handler: String(route.handle) } : null;
})()
```

若从 `Editor.Message` 查状态，先从当前版本的扩展 `package.json` 或现有调用核实消息名和参数。将查询放到有 `Editor` 全局的窗口，用 `--window <ID> --expression` 发起并读取 Promise 的结果。

## 查未导出的闭包

仅当导出无法定位实际处理器时，在主进程里创建一个本进程 `node:inspector.Session`。通过 `Runtime.evaluate` 获取函数的 `objectId`，用 `Runtime.getProperties` 读取 `internalProperties` 中的 `[[Scopes]]`，逐级查目标变量。用 `Runtime.callFunctionOn` 从有目标作用域的对象提取所需字段，设置 `returnByValue: true`。结束时释放该次的 `objectGroup` 并断开内部会话。闭包名称和顺序以当前进程看到的值为准。

Creator 3.8.7 Web 预览的已验证路径如下。

1. 用 `process._getActiveHandles()` 找到连接到实际预览端口且有 `request` 监听的 HTTP Server，再读取 `listeners('request')`。
2. 若监听器是 Socket.IO 包装函数，查看闭包中的 `evs`。再看 Engine.IO 包装函数的 `listeners`，定位真正的 Express `app`。从 `app._router.stack` 找负责请求分发的处理器。
3. 查看分发处理器读取的 `fileArray` 或 `getArray`，用目标请求路径匹配 `regexp`，读取命中条目的 `handle`。把该结果与真实 HTTP 状态及项目日志对照。

复现时控制输出，只保留目标窗口、函数、路由和诊断字段。读取已加载函数即可完成多数定位，暂停断点留给确实需要检查当前调用栈的场景。 [Electron 窗口调试协议](https://www.electronjs.org/docs/latest/api/debugger/)

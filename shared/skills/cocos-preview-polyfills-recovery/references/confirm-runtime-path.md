# 确认实际缺失的临时文件

`candidate` 来自时间相关的项目日志。写入前用 Creator 主进程的 `fs.promises.open()` 打开应用包中同一条目，读取错误对象的 `path`。该调用走当前进程的 ASAR 缓存，得到的路径与安装包位置、其他请求的缺失文件都可区分。先用 `cocos-editor-devtools` 技能核对进程。如果版本或请求行为有差别，先核对 `preview` 路由实际发送的文件。 [Electron 31.3.1 ASAR 缓存实现](https://github.com/electron/electron/blob/v31.3.1/shell/common/asar/archive.cc)

将此表达式传给 `creator-debug.mjs --main --expression`。macOS 可复用已有 Inspector 或传 `--activate` 临时激活；Windows 不支持 `SIGUSR1` 热激活，需目标 `CocosCreator.exe` 启动时已携带 `--inspect` 参数。

```javascript
(async () => {
    const fs = process.mainModule.require('node:fs');
    const path = process.mainModule.require('node:path');
    const file = path.join(process.resourcesPath, 'app.asar', 'node_modules/@editor/build-polyfills/prebuilt/preview/bundle.js');
    try {
        const handle = await fs.promises.open(file, 'r');
        await handle.close();
        return { available: true };
    } catch (error) {
        if (error.code !== 'ENOENT' || typeof error.path !== 'string') throw error;
        return { missing: error.path };
    }
})()
```

用 `missing` 的原值传给 `recover-polyfills.mjs --expected-path`。当结果为 `available` 或路径与日志不一致时，先查请求实际读取的条目。配套源映射可以辅助确认路由，源映射也缺失时仍可恢复已经独立确认路径的 `bundle.js`。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  normalizeLocalDebugEndpoint,
  parseCdpPageName,
  selectCdpTarget,
  selectLoopbackHost,
} from '../shared/skills/cocos-editor-devtools/scripts/inspector-client.mjs';
import {
  isSupportedPlatform,
  resolveAppAsarPath,
} from '../shared/skills/cocos-editor-devtools/scripts/platform-creator.mjs';
import {
  parseLsofPortListeners,
  supportsSigusr1Activation,
} from '../shared/skills/cocos-editor-devtools/scripts/platform-inspector.mjs';
import {
  classifyCreatorProcesses,
  decodeWindowsOutput,
  identifyEditorFromProcesses,
  normalizeWindowsPath,
  parseCreatorArgs,
  parseProcessListJson,
  parseWindowsCommandLine,
  parseWmicProcessOutput,
  sameWindowsPath,
} from '../shared/skills/cocos-editor-devtools/scripts/win-creator.mjs';
import {
  ELECTRON_FUSE_SENTINEL,
  buildWindowsNoSigusr1Diagnostic,
  buildWindowsRestartCommand,
  classifyDebugPortProbe,
  listPidListeningPorts,
  parseElectronInspectFuse,
  parseNetTcpConnectionsJson,
  parseNetstatOutput,
  probeDebugPort,
  quotePowerShellArg,
  readWindowsInspectFuse,
  summarizePortListeners,
} from '../shared/skills/cocos-editor-devtools/scripts/win-inspector.mjs';
import {
  extractMissingTempPathFromLine,
  extractMissingTempPaths,
  isPlatformAbsolutePath,
  resolveAsarPath,
  samePlatformPath,
} from '../shared/skills/cocos-preview-polyfills-recovery/scripts/recover-polyfills.mjs';

test('parseWmicProcessOutput 正确拆分 Windows wmic 的 CR-CR-LF 换行并保留全部进程记录', () => {
  const realWmicOutput = [
    'CommandLine="C:\\Program Files\\Cocos\\CocosCreator.exe" --project D:\\work\\demo --inspect=9229',
    'CreationDate=20261211120000.000000+480',
    'ExecutablePath=C:\\Program Files\\Cocos\\CocosCreator.exe',
    'ParentProcessId=400',
    'ProcessId=1234',
    '',
    '',
    'CommandLine="C:\\Program Files\\Cocos\\CocosCreator.exe" --type=renderer',
    'CreationDate=20261211120005.000000+480',
    'ExecutablePath=C:\\Program Files\\Cocos\\CocosCreator.exe',
    'ParentProcessId=1234',
    'ProcessId=2345',
    '',
    '',
    'CommandLine=C:\\Windows\\System32\\svchost.exe',
    'CreationDate=20261211100000.000000+480',
    'ExecutablePath=C:\\Windows\\System32\\svchost.exe',
    'ParentProcessId=1',
    'ProcessId=5678',
    '',
  ].join('\r\r\n');

  const parsed = parseWmicProcessOutput(realWmicOutput);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].pid, 1234);
  assert.equal(parsed[0].ppid, 400);
  assert.equal(parsed[0].executable, 'C:\\Program Files\\Cocos\\CocosCreator.exe');
  assert.equal(parsed[1].pid, 2345);
  assert.equal(parsed[2].pid, 5678);

  // 同时验证 UTF-16LE BOM 解码
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ProcessId=1234\r\r\n', 'utf16le')]);
  assert.equal(decodeWindowsOutput(utf16), 'ProcessId=1234\r\r\n');
});

test('win-creator 命令行解析、进程树分类与主进程核对覆盖路径大小写与子进程拒绝', () => {
  // CommandLineToArgvW 规则：引号前的末尾反斜杠需双写，否则 \" 会转义成字面双引号
  const argv = parseWindowsCommandLine(
    '"C:\\Program Files\\Cocos\\CocosCreator.exe" --project "D:\\Work\\My Game\\\\" --inspect=127.0.0.1:9230 --remote-debugging-port=9222',
  );
  assert.deepEqual(argv, [
    'C:\\Program Files\\Cocos\\CocosCreator.exe',
    '--project',
    'D:\\Work\\My Game\\',
    '--inspect=127.0.0.1:9230',
    '--remote-debugging-port=9222',
  ]);

  const parsedArgs = parseCreatorArgs(argv);
  assert.equal(parsedArgs.project, 'D:\\Work\\My Game\\');
  assert.equal(parsedArgs.hasInspectOptions, true);
  assert.equal(parsedArgs.inspectHost, '127.0.0.1');
  assert.equal(parsedArgs.inspectPort, 9230);
  assert.equal(parsedArgs.remoteDebuggingPort, 9222);
  assert.equal(parsedArgs.processType, null);

  const processes = parseProcessListJson(
    JSON.stringify([
      {
        ProcessId: 1000,
        ParentProcessId: 100,
        ExecutablePath: 'C:\\Program Files\\Cocos\\CocosCreator.exe',
        CommandLine:
          '"C:\\Program Files\\Cocos\\CocosCreator.exe" --project "D:\\Work\\My Game" --inspect=9230 --remote-debugging-port=9222',
        CreationDate: '/Date(1765454400000)/',
      },
      {
        ProcessId: 1001,
        ParentProcessId: 1000,
        ExecutablePath: 'C:\\Program Files\\Cocos\\CocosCreator.exe',
        CommandLine: '"C:\\Program Files\\Cocos\\CocosCreator.exe" --type=gpu-process',
        CreationDate: '/Date(1765454401000)/',
      },
    ]),
  );

  const classified = classifyCreatorProcesses(processes);
  assert.equal(classified.mains.length, 1);
  assert.equal(classified.childrenByMainPid.get(1000)?.length, 1);

  assert.equal(normalizeWindowsPath('\\\\?\\D:/Work/My Game/'), 'd:\\work\\my game');
  assert.equal(sameWindowsPath('d:/work/my game/', 'D:\\Work\\My Game'), true);

  const editor = identifyEditorFromProcesses(processes, 'd:/work/my game/', 1000);
  assert.equal(editor.platform, 'win32');
  assert.equal(editor.pid, 1000);
  assert.equal(editor.inspectPort, 9230);
  assert.equal(editor.remoteDebuggingPort, 9222);
  assert.equal(editor.children.length, 1);

  assert.throws(() => identifyEditorFromProcesses(processes, 'D:\\Work\\My Game', 1001), /子进程而非主进程/);
  assert.throws(() => identifyEditorFromProcesses(processes, 'D:\\Work\\Other', 1000), /项目不匹配/);
});

test('win-inspector 端口解析、Fuse 流式扫描与诊断命令构造准确处理中英文 netstat 与 IPv6', () => {
  const netstatText = [
    '  TCP    127.0.0.1:9229         0.0.0.0:0              LISTENING       1000',
    '  TCP    [::1]:9222             [::]:0                 侦听            1000',
    '  TCP    0.0.0.0:7456           0.0.0.0:0              LISTENING       1000',
    '  TCP    127.0.0.1:9229         127.0.0.1:50000        ESTABLISHED     1000',
  ].join('\r\n');

  const connections = parseNetstatOutput(netstatText);
  assert.equal(connections.length, 3);

  const summary9229 = summarizePortListeners(connections, 9229);
  assert.deepEqual(summary9229.pids, [1000]);
  assert.equal(summary9229.loopback, true);
  assert.equal(summary9229.ipv4Reachable, true);

  const summary9222 = summarizePortListeners(connections, 9222);
  assert.deepEqual(summary9222.pids, [1000]);
  assert.equal(summary9222.loopback, true);
  assert.equal(summary9222.ipv4Reachable, false);

  const psConns = parseNetTcpConnectionsJson(
    JSON.stringify({ LocalAddress: '::1', LocalPort: 9222, OwningProcess: 1000 }),
  );
  assert.deepEqual(listPidListeningPorts(psConns, 1000), [
    { port: 9222, addresses: ['[::1]:9222'], loopback: true, ipv4Reachable: false },
  ]);

  // 构造跨越 1MB 读取块边界的 Electron Fuse 哨兵，验证流式扫描不漏检
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cocos-fuse-test-'));
  try {
    const fakeExe = path.join(tmp, 'CocosCreator.exe');
    const prefix = Buffer.alloc(1024 * 1024 - 10, 0x20);
    const fusePayload = Buffer.concat([
      ELECTRON_FUSE_SENTINEL,
      Buffer.from([1, 6, 48, 48, 49, 49, 48, 48]),
    ]);
    fs.writeFileSync(fakeExe, Buffer.concat([prefix, fusePayload]));

    const parsedInline = parseElectronInspectFuse(fusePayload);
    assert.equal(parsedInline.found, true);
    assert.equal(parsedInline.enabled, true);
    assert.equal(parsedInline.nodeOptionsEnabled, true);

    const parsedFile = readWindowsInspectFuse(fakeExe);
    assert.equal(parsedFile.found, true);
    assert.equal(parsedFile.enabled, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  assert.equal(quotePowerShellArg('D:\\Work\\$Game`1'), '"D:\\Work\\`$Game``1"');
  const cmd = buildWindowsRestartCommand({
    executable: 'C:\\Program Files\\Cocos\\CocosCreator.exe',
    project: 'D:\\Work\\Demo',
    inspectPort: 9229,
    remoteDebuggingPort: 9222,
  });
  assert.equal(
    cmd,
    '& "C:\\Program Files\\Cocos\\CocosCreator.exe" --project "D:\\Work\\Demo" --inspect=9229 --remote-debugging-port=9222',
  );

  const diag = buildWindowsNoSigusr1Diagnostic({
    pid: 1000,
    port: 9229,
    editor: {
      executable: 'C:\\Program Files\\Cocos\\CocosCreator.exe',
      app: 'C:\\Program Files\\Cocos',
      project: 'D:\\Work\\Demo',
      hasInspectOptions: false,
      inspectPort: null,
      remoteDebuggingPort: null,
    },
    fuse: { found: true, enabled: false },
  });
  assert.equal(diag.reason, 'win32-no-sigusr1');
  assert.ok(diag.hints.some((hint) => hint.includes('EnableNodeCliInspectArguments')));
});

test('inspector-client 与 probeDebugPort 兼容 IPv4 与纯 IPv6 回环地址并拒绝非回环端点', async () => {
  assert.equal(selectLoopbackHost({ ipv4Reachable: true }), '127.0.0.1');
  assert.equal(selectLoopbackHost({ ipv4Reachable: false }), '[::1]');

  const ipv6Url = normalizeLocalDebugEndpoint('ws://localhost:9222/devtools/page/1', 9222, '[::1]');
  assert.equal(ipv6Url?.href, 'ws://[::1]:9222/devtools/page/1');

  const ipv6Raw = normalizeLocalDebugEndpoint('ws://[::1]:9229/node-uuid', 9229, '::1');
  assert.equal(ipv6Raw?.href, 'ws://[::1]:9229/node-uuid');

  // 非回环或端口不匹配必须拒绝
  assert.equal(normalizeLocalDebugEndpoint('ws://192.168.1.10:9229/x', 9229, '127.0.0.1'), null);
  assert.equal(normalizeLocalDebugEndpoint('ws://127.0.0.1:9230/x', 9229, '127.0.0.1'), null);
  assert.equal(normalizeLocalDebugEndpoint('http://127.0.0.1:9229/x', 9229, '127.0.0.1'), null);

  assert.equal(parseCdpPageName('file:///app/main.html?foo=1#bar'), 'main.html');
  assert.equal(
    selectCdpTarget(
      [
        { id: '1', type: 'webview', page: 'panel.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/1' },
        { id: '2', type: 'page', page: 'main.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/2' },
      ],
      'main',
    )?.id,
    '2',
  );

  assert.equal(
    classifyDebugPortProbe(
      [{ type: 'node', webSocketDebuggerUrl: 'ws://127.0.0.1:9229/abc' }],
      { Browser: 'node.js/v20.18.0' },
    ).kind,
    'node-inspector',
  );
  assert.equal(
    classifyDebugPortProbe(
      [{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/abc' }],
      { Browser: 'Chrome/128.0.0.0' },
    ).kind,
    'cdp',
  );

  // 实测 probeDebugPort 支持不带方括号的 ::1 或 127.0.0.1 回环 HTTP 探测
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/json/list') {
      res.end(JSON.stringify([{ type: 'node', webSocketDebuggerUrl: 'ws://127.0.0.1:9999/id' }]));
      return;
    }
    res.end(JSON.stringify({ Browser: 'node.js/v22.0.0' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const probe = await probeDebugPort(addr.port, '127.0.0.1', 1500);
    assert.equal(probe.kind, 'node-inspector');
    assert.equal(probe.targetCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('platform 分发与 recover-polyfills 跨平台路径和 ENOENT 日志提取准确且拦截路径穿越', () => {
  assert.equal(isSupportedPlatform('darwin'), true);
  assert.equal(isSupportedPlatform('win32'), true);
  assert.equal(isSupportedPlatform('linux'), false);
  assert.equal(supportsSigusr1Activation('darwin'), true);
  assert.equal(supportsSigusr1Activation('win32'), false);

  assert.equal(resolveAppAsarPath('/Apps/CocosCreator.app', 'darwin'), '/Apps/CocosCreator.app/Contents/Resources/app.asar');
  assert.equal(resolveAsarPath('C:\\Cocos\\3.8.7', 'win32'), 'C:\\Cocos\\3.8.7\\resources\\app.asar');

  assert.equal(isPlatformAbsolutePath('D:\\work\\demo', 'win32'), true);
  assert.equal(isPlatformAbsolutePath('relative\\path', 'win32'), false);
  assert.equal(samePlatformPath('D:/Temp/a.tmp', 'd:\\temp\\a.tmp', 'win32'), true);

  const lsofParsed = parseLsofPortListeners('p1234\nn127.0.0.1:7456\nn[::1]:7456\n', 7456);
  assert.deepEqual(lsofParsed.pids, [1234]);
  assert.equal(lsofParsed.loopback, true);
  assert.equal(lsofParsed.ipv4Reachable, true);

  // macOS 与 Windows ENOENT 临时副本路径提取 + 路径穿越拦截
  assert.equal(
    extractMissingTempPathFromLine("Error: ENOENT: no such file or directory, open '/var/folders/xx/.com.cocos.creator.abc123'"),
    '/var/folders/xx/.com.cocos.creator.abc123',
  );
  const winTempFile = ['C:', 'Users', 'Demo', 'AppData', 'Local', 'Temp', 'asa1234.tmp'].join('\\');
  const winTraversalFile = ['C:', 'Users', 'Demo', 'AppData', 'Local', 'Temp', '..', 'evil.tmp'].join('\\');
  assert.equal(
    extractMissingTempPathFromLine(`Error: ENOENT: no such file or directory, open '${winTempFile}'`),
    winTempFile,
  );
  assert.equal(
    extractMissingTempPathFromLine("Error: ENOENT, stat 'D:\\CustomTmp\\asa999.tmp'", { tempDir: 'd:/customtmp/' }),
    'D:\\CustomTmp\\asa999.tmp',
  );
  assert.equal(
    extractMissingTempPathFromLine(`Error: ENOENT, open '${winTraversalFile}'`),
    null,
  );

  const extracted = extractMissingTempPaths(
    [
      "Error: ENOENT, open 'D:\\CustomTmp\\asa1.tmp'",
      "Error: ENOENT, open 'D:\\CustomTmp\\asa1.tmp'",
      'normal log line',
    ].join('\r\n'),
    { tempDir: 'D:\\CustomTmp' },
  );
  assert.deepEqual(extracted, ['D:\\CustomTmp\\asa1.tmp']);
});

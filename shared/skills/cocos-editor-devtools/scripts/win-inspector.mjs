import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeWindowsOutput } from './win-creator.mjs';

export const ELECTRON_FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
const PS_TCP_COMMAND = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress';

/**
 * Windows 不支持 SIGUSR1 热唤醒时的结构化异常。
 */
export class InspectorActivationUnsupportedError extends Error {
    constructor(diagnostic) {
        super(diagnostic.message);
        this.name = 'InspectorActivationUnsupportedError';
        this.code = 'WIN32_NO_SIGUSR1';
        this.diagnostic = diagnostic;
    }
}

// 统一剥离 IPv6 中括号并转小写，便于判断回环或通配监听地址
function normalizeAddress(address) {
    return String(address ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase();
}

function isLoopbackAddress(address) {
    const normalized = normalizeAddress(address);
    return normalized === '127.0.0.1' || normalized === '::1';
}

function isIpv4LoopbackReachable(address) {
    const normalized = normalizeAddress(address);
    return normalized === '127.0.0.1' || normalized === '0.0.0.0' || normalized === '*' || normalized === '::';
}

function formatHostPort(address, port) {
    const normalized = normalizeAddress(address);
    return normalized.includes(':') ? `[${normalized}]:${port}` : `${normalized}:${port}`;
}

/**
 * 解析 PowerShell Get-NetTCPConnection 的 JSON 输出。
 * @param {string} jsonText ConvertTo-Json 输出文本
 * @returns {Array<{ address: string, port: number, pid: number }>} TCP 监听列表
 */
export function parseNetTcpConnectionsJson(jsonText) {
    const cleaned = String(jsonText ?? '').replace(/^\uFEFF/, '').trim();
    if (!cleaned || cleaned === 'null') return [];
    const parsed = JSON.parse(cleaned);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const result = [];

    for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const port = Number(item.LocalPort ?? item.port);
        const pid = Number(item.OwningProcess ?? item.pid);
        const address = String(item.LocalAddress ?? item.address ?? '').trim();
        if (!address || !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(pid) || pid <= 0) {
            continue;
        }
        result.push({ address, port, pid });
    }
    return result;
}

// 拆分 netstat 的本地端点（支持 IPv4 与 [IPv6]:port）
function splitEndpoint(endpoint) {
    const trimmed = String(endpoint ?? '').trim();
    if (trimmed.startsWith('[')) {
        const closeBracket = trimmed.indexOf(']:');
        if (closeBracket < 0) return null;
        const address = trimmed.slice(1, closeBracket);
        const port = Number(trimmed.slice(closeBracket + 2));
        return Number.isInteger(port) && port >= 1 && port <= 65535 ? { address, port } : null;
    }
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon <= 0) return null;
    const address = trimmed.slice(0, lastColon);
    const port = Number(trimmed.slice(lastColon + 1));
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? { address, port } : null;
}

/**
 * 解析 netstat -ano -p TCP（及 TCPv6）的监听行。
 * @param {string} outputText netstat 输出文本
 * @returns {Array<{ address: string, port: number, pid: number }>} TCP 监听列表
 */
export function parseNetstatOutput(outputText) {
    const result = [];
    for (const rawLine of String(outputText ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const tokens = line.split(/\s+/);
        if (tokens.length < 5) continue;
        if (!/^TCP(?:v6)?$/i.test(tokens[0])) continue;
        const state = tokens[3].toUpperCase();
        if (state !== 'LISTENING' && state !== 'LISTEN' && tokens[3] !== '侦听') continue;
        const pid = Number(tokens[4]);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        const parsed = splitEndpoint(tokens[1]);
        if (!parsed) continue;
        result.push({ address: parsed.address, port: parsed.port, pid });
    }
    return result;
}

/**
 * 汇总指定端口的监听进程与地址属性。
 * @param {Array<{ address: string, port: number, pid: number }>} connections 全部监听连接
 * @param {number | string} port 目标端口
 * @returns {{ pids: number[], addresses: string[], loopback: boolean, ipv4Reachable: boolean }} 端口归属摘要
 */
export function summarizePortListeners(connections, port) {
    const targetPort = Number(port);
    const matched = (Array.isArray(connections) ? connections : []).filter(item => item.port === targetPort);
    const pids = [...new Set(matched.map(item => item.pid))];
    const addresses = [...new Set(matched.map(item => formatHostPort(item.address, item.port)))];
    const loopback = matched.length > 0 && matched.every(item => isLoopbackAddress(item.address));
    const ipv4Reachable = matched.some(item => isIpv4LoopbackReachable(item.address));
    return { pids, addresses, loopback, ipv4Reachable };
}

/**
 * 汇总指定 PID 正在监听的所有 TCP 端口。
 * @param {Array<{ address: string, port: number, pid: number }>} connections 全部监听连接
 * @param {number | string} pid 目标进程 PID
 * @returns {Array<{ port: number, addresses: string[], loopback: boolean, ipv4Reachable: boolean }>} 端口列表
 */
export function listPidListeningPorts(connections, pid) {
    const targetPid = Number(pid);
    const byPort = new Map();
    for (const item of Array.isArray(connections) ? connections : []) {
        if (item.pid !== targetPid) continue;
        if (!byPort.has(item.port)) byPort.set(item.port, []);
        byPort.get(item.port).push(item);
    }
    return [...byPort.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([port, entries]) => ({
            port,
            addresses: [...new Set(entries.map(item => formatHostPort(item.address, port)))],
            loopback: entries.every(item => isLoopbackAddress(item.address)),
            ipv4Reachable: entries.some(item => isIpv4LoopbackReachable(item.address)),
        }));
}

/**
 * 从二进制缓冲区解析 Electron Node Inspector Fuse 开关。
 * @param {Buffer | Uint8Array} buffer 二进制内容
 * @returns {{ found: boolean, enabled: boolean, truncated: boolean, version: number | null, fuseCount: number | null, inspectByte: number | null, nodeOptionsEnabled: boolean | null }} 解析结果
 */
export function parseElectronInspectFuse(buffer) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const match = bytes.indexOf(ELECTRON_FUSE_SENTINEL);
    if (match < 0) {
        return {
            found: false,
            enabled: false,
            truncated: false,
            version: null,
            fuseCount: null,
            inspectByte: null,
            nodeOptionsEnabled: null,
        };
    }

    const headerOffset = match + ELECTRON_FUSE_SENTINEL.length;
    if (headerOffset + 6 > bytes.length) {
        return {
            found: true,
            enabled: false,
            truncated: true,
            version: headerOffset < bytes.length ? bytes[headerOffset] : null,
            fuseCount: headerOffset + 1 < bytes.length ? bytes[headerOffset + 1] : null,
            inspectByte: null,
            nodeOptionsEnabled: null,
        };
    }

    const version = bytes[headerOffset];
    const fuseCount = bytes[headerOffset + 1];
    // Electron Fuse 布局：version(1)、count，随后按枚举顺序存放各开关 ASCII '0'(48)/'1'(49)
    // 索引 2 为 EnableNodeOptionsEnvironmentVariable，索引 3 为 EnableNodeCliInspectArguments
    const nodeOptionsByte = fuseCount > 2 ? bytes[headerOffset + 4] : null;
    const inspectByte = fuseCount > 3 ? bytes[headerOffset + 5] : null;
    const enabled = version === 1 && fuseCount > 3 && inspectByte === 49;
    const nodeOptionsEnabled = version === 1 && fuseCount > 2 ? nodeOptionsByte === 49 : null;

    return {
        found: true,
        enabled,
        truncated: false,
        version,
        fuseCount,
        inspectByte,
        nodeOptionsEnabled,
    };
}

/**
 * 流式扫描 Windows CocosCreator.exe 中的 Electron Fuse 开关。
 * @param {string} executablePath CocosCreator.exe 路径
 * @returns {object} Fuse 解析结果
 */
export function readWindowsInspectFuse(executablePath) {
    const fd = fs.openSync(executablePath, 'r');
    const chunk = Buffer.alloc(1024 * 1024);
    const overlap = ELECTRON_FUSE_SENTINEL.length + 6;
    let offset = 0;

    try {
        for (;;) {
            const count = fs.readSync(fd, chunk, 0, chunk.length, offset);
            if (count <= 0) break;
            const parsed = parseElectronInspectFuse(chunk.subarray(0, count));
            if (parsed.found && !parsed.truncated) return parsed;
            if (count < chunk.length) return parsed;
            offset += count - overlap;
        }
    } finally {
        fs.closeSync(fd);
    }

    return parseElectronInspectFuse(Buffer.alloc(0));
}

/**
 * 解析 PowerShell VersionInfo 输出，异常时优雅降级。
 * @param {string} jsonText VersionInfo JSON 字符串
 * @returns {{ productVersion: string | null, fileVersion: string | null }} 版本摘要
 */
export function parseWindowsVersionInfo(jsonText) {
    try {
        const cleaned = String(jsonText ?? '').replace(/^\uFEFF/, '').trim();
        if (!cleaned || cleaned === 'null') return { productVersion: null, fileVersion: null };
        const data = JSON.parse(cleaned);
        return {
            productVersion: typeof data?.ProductVersion === 'string' && data.ProductVersion.trim() ? data.ProductVersion.trim() : null,
            fileVersion: typeof data?.FileVersion === 'string' && data.FileVersion.trim() ? data.FileVersion.trim() : null,
        };
    } catch {
        return { productVersion: null, fileVersion: null };
    }
}

/**
 * 读取 Windows Creator 安装目录和可执行文件版本信息。
 * @param {string} appDir Creator 安装目录
 * @param {string} executablePath CocosCreator.exe 路径
 * @returns {{ creatorVersion: string | null, productVersion: string | null, fileVersion: string | null }} 版本信息
 */
export function readWindowsVersionInfo(appDir, executablePath) {
    let creatorVersion = null;
    try {
        const pkgPath = path.join(appDir, 'resources', 'package.json');
        if (fs.existsSync(pkgPath)) {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            if (typeof pkg.version === 'string' && pkg.version.trim()) {
                creatorVersion = pkg.version.trim();
            }
        }
    } catch {
        // 缺少或无法读取 package.json 时忽略
    }

    let versionInfo = { productVersion: null, fileVersion: null };
    if (executablePath) {
        const script = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-Item -LiteralPath $env:COCOS_EXE_PATH).VersionInfo | Select-Object ProductVersion,FileVersion | ConvertTo-Json -Compress';
        const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
        const env = { ...process.env, COCOS_EXE_PATH: executablePath };
        for (const shell of ['powershell.exe', 'pwsh.exe']) {
            try {
                const output = execFileSync(shell, args, { encoding: 'utf8', timeout: 5000, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
                versionInfo = parseWindowsVersionInfo(output);
                break;
            } catch {
                // 继续尝试或优雅降级
            }
        }
    }

    return {
        creatorVersion: creatorVersion ?? versionInfo.productVersion ?? versionInfo.fileVersion,
        ...versionInfo,
    };
}

/**
 * 根据 /json/list 与 /json/version 响应区分 CDP 和 Node Inspector。
 * @param {unknown} listPayload /json/list 解析后的 JSON
 * @param {unknown} versionPayload /json/version 解析后的 JSON
 * @returns {{ kind: 'node-inspector' | 'cdp' | 'unknown', browser: string | null, webSocketDebuggerUrl: string | null, targetCount: number }} 端口类型分类
 */
export function classifyDebugPortProbe(listPayload, versionPayload) {
    const targets = Array.isArray(listPayload) ? listPayload : [];
    const browser = typeof versionPayload?.Browser === 'string' ? versionPayload.Browser : null;

    const nodeTarget = targets.find(item => item?.type === 'node' && typeof item?.webSocketDebuggerUrl === 'string');
    if (nodeTarget || (browser && /^node\.js\//i.test(browser))) {
        return {
            kind: 'node-inspector',
            browser,
            webSocketDebuggerUrl: nodeTarget?.webSocketDebuggerUrl ?? null,
            targetCount: targets.length,
        };
    }

    const pageTarget = targets.find(item =>
        typeof item?.webSocketDebuggerUrl === 'string' &&
        ['page', 'webview', 'iframe', 'background_page'].includes(item.type));
    const versionWs = typeof versionPayload?.webSocketDebuggerUrl === 'string' ? versionPayload.webSocketDebuggerUrl : null;
    if (pageTarget || (versionWs && browser && /chrome|electron|cocos/i.test(browser))) {
        return {
            kind: 'cdp',
            browser,
            webSocketDebuggerUrl: pageTarget?.webSocketDebuggerUrl ?? versionWs,
            targetCount: targets.length,
        };
    }

    return {
        kind: 'unknown',
        browser,
        webSocketDebuggerUrl: null,
        targetCount: targets.length,
    };
}

/**
 * 探测本机端口的 /json/list 和 /json/version 以识别调试协议。
 * @param {number} port 待探测端口
 * @param {string} [host='127.0.0.1'] 回环地址
 * @param {number} [timeoutMs=1200] 单次请求超时毫秒数
 * @returns {Promise<{ port: number, kind: 'node-inspector' | 'cdp' | 'unknown', browser: string | null, webSocketDebuggerUrl: string | null, targetCount: number }>} 探测结果
 */
export async function probeDebugPort(port, host = '127.0.0.1', timeoutMs = 1200) {
    const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const fetchJson = async pathname => {
        try {
            const response = await fetch(`http://${urlHost}:${port}${pathname}`, {
                redirect: 'error',
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (!response.ok) return null;
            return await response.json();
        } catch {
            return null;
        }
    };

    const [listPayload, versionPayload] = await Promise.all([
        fetchJson('/json/list'),
        fetchJson('/json/version'),
    ]);
    return {
        port,
        ...classifyDebugPortProbe(listPayload, versionPayload),
    };
}

/**
 * 对 PowerShell 双引号参数进行安全转义。
 * @param {string} value 参数原文
 * @returns {string} 带双引号的 PowerShell 参数
 */
export function quotePowerShellArg(value) {
    const escaped = String(value ?? '').replace(/[`"$]/g, '`$&');
    return `"${escaped}"`;
}

/**
 * 生成 Windows PowerShell 带调试参数的启动命令。
 * @param {{ executable: string, project: string, inspectPort?: number | null, remoteDebuggingPort?: number | null }} options 启动参数
 * @returns {string} PowerShell 命令
 */
export function buildWindowsRestartCommand({ executable, project, inspectPort = 9229, remoteDebuggingPort = 9222 }) {
    const parts = [
        '&',
        quotePowerShellArg(executable),
        '--project',
        quotePowerShellArg(project),
    ];
    if (Number.isInteger(inspectPort) && inspectPort >= 1 && inspectPort <= 65535) {
        parts.push(`--inspect=${inspectPort}`);
    }
    if (Number.isInteger(remoteDebuggingPort) && remoteDebuggingPort >= 1 && remoteDebuggingPort <= 65535) {
        parts.push(`--remote-debugging-port=${remoteDebuggingPort}`);
    }
    return parts.join(' ');
}

/**
 * 生成 Windows 不支持 SIGUSR1 时的结构化诊断报告。
 * @param {{ pid: number, port: number, editor: object, fuse?: object | null, versionInfo?: object | null, listeningPorts?: Array<object>, nodeInspectorPorts?: Array<object>, cdpPorts?: Array<object> }} context 现场诊断数据
 * @returns {object} 结构化诊断报告
 */
export function buildWindowsNoSigusr1Diagnostic({
    pid,
    port,
    editor,
    fuse = null,
    versionInfo = null,
    listeningPorts = [],
    nodeInspectorPorts = [],
    cdpPorts = [],
}) {
    const inspectPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 9229;
    const cdpPort = Number.isInteger(editor?.remoteDebuggingPort) && editor.remoteDebuggingPort >= 1
        ? editor.remoteDebuggingPort
        : 9222;
    const restartCommand = buildWindowsRestartCommand({
        executable: editor.executable,
        project: editor.project,
        inspectPort,
        remoteDebuggingPort: cdpPort,
    });

    const hints = ['直接启动 CocosCreator.exe 不经过 Dashboard，可能需要在编辑器内重新登录。'];
    if (nodeInspectorPorts.length > 0) {
        hints.push(`检测到该进程已在其他端口开启 Node Inspector：${nodeInspectorPorts.map(item => item.port).join(', ')}，可改传 --inspect-port 直连。`);
    }
    if (cdpPorts.length > 0) {
        hints.push(`检测到该进程已开启 Chromium CDP 端口：${cdpPorts.map(item => item.port).join(', ')}，窗口调试可改传 --cdp-port。`);
    }
    if (fuse && fuse.found && !fuse.enabled) {
        hints.push('当前 CocosCreator.exe 的 Electron Fuse 未开启 EnableNodeCliInspectArguments，--inspect 可能被禁用。');
    }

    return {
        supported: false,
        reason: 'win32-no-sigusr1',
        platform: 'win32',
        pid: Number(pid),
        requestedInspectPort: inspectPort,
        message: 'Windows 不支持 POSIX SIGUSR1，无法对运行中的 Cocos Creator 进程热开启 Node Inspector。请关闭当前实例后，用下方 PowerShell 命令带调试参数重启。',
        hints,
        editor: {
            executable: editor.executable,
            app: editor.app,
            project: editor.project,
            hasInspectOptions: Boolean(editor.hasInspectOptions),
            inspectPort: editor.inspectPort ?? null,
            remoteDebuggingPort: editor.remoteDebuggingPort ?? null,
        },
        fuse,
        versionInfo,
        detectedPorts: {
            nodeInspector: nodeInspectorPorts,
            cdp: cdpPorts,
            listening: listeningPorts,
        },
        restartCommand,
    };
}

// 依次尝试 PowerShell Get-NetTCPConnection 与 netstat 兜底
export function listWindowsListeningConnections() {
    const psArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_TCP_COMMAND];
    const execOptions = { timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };

    for (const shell of ['powershell.exe', 'pwsh.exe']) {
        try {
            const output = execFileSync(shell, psArgs, { ...execOptions, encoding: 'utf8' });
            return parseNetTcpConnectionsJson(output);
        } catch {
            // 继续尝试兜底命令
        }
    }

    try {
        // netstat 在中文 Windows 上可能以 OEM(GBK) 输出“侦听”，按字节解码避免乱码
        const tcpOutput = decodeWindowsOutput(execFileSync('netstat.exe', ['-ano', '-p', 'TCP'], execOptions));
        let combined = tcpOutput;
        try {
            combined += '\n' + decodeWindowsOutput(execFileSync('netstat.exe', ['-ano', '-p', 'TCPv6'], execOptions));
        } catch {
            // 仅 IPv4 环境忽略 TCPv6 查询失败
        }
        return parseNetstatOutput(combined);
    } catch (error) {
        throw new Error(`Windows TCP 监听端口查询失败：${error.message}`);
    }
}

/**
 * 查询指定端口在 Windows 上的监听归属。
 * @param {number | string} port TCP 端口
 * @returns {{ pids: number[], addresses: string[], loopback: boolean, ipv4Reachable: boolean }} 端口归属摘要
 */
export function portListeners(port) {
    return summarizePortListeners(listWindowsListeningConnections(), port);
}

/**
 * 与 macOS inspectorListeners 接口对齐的端口监听查询。
 * @param {number | string} port Inspector 端口
 * @returns {{ pids: number[], loopback: boolean }} 监听进程与回环状态
 */
export function inspectorListeners(port) {
    const summary = portListeners(port);
    return { pids: summary.pids, loopback: summary.loopback };
}

/**
 * 获取目标进程在 Windows 上监听并探测分类后的调试端口。
 * @param {number | string} pid Creator 主进程 PID
 * @returns {Promise<{ listeningPorts: Array<object>, nodeInspectorPorts: Array<object>, cdpPorts: Array<object> }>} 端口分类结果
 */
export async function discoverPidDebugPorts(pid) {
    const listeningPorts = listPidListeningPorts(listWindowsListeningConnections(), pid);
    const nodeInspectorPorts = [];
    const cdpPorts = [];

    for (const item of listeningPorts) {
        if (!item.loopback && !item.ipv4Reachable) continue;
        const probeHost = item.ipv4Reachable ? '127.0.0.1' : '[::1]';
        const probe = await probeDebugPort(item.port, probeHost);
        if (probe.kind === 'node-inspector') {
            nodeInspectorPorts.push({ ...item, browser: probe.browser, targetCount: probe.targetCount });
        } else if (probe.kind === 'cdp') {
            cdpPorts.push({ ...item, browser: probe.browser, targetCount: probe.targetCount });
        }
    }

    return { listeningPorts, nodeInspectorPorts, cdpPorts };
}

/**
 * 采集 Windows 进程现场并生成无法热激活的诊断报告。
 * @param {number | string} pid Creator 主进程 PID
 * @param {number} port 请求的 Inspector 端口
 * @param {object} editor identifyEditor 返回的元数据
 * @returns {Promise<object>} 结构化诊断报告
 */
export async function diagnoseUnavailableInspector(pid, port, editor) {
    let fuse = null;
    try {
        if (editor?.executable && fs.existsSync(editor.executable)) {
            fuse = readWindowsInspectFuse(editor.executable);
        }
    } catch {
        fuse = null;
    }

    const versionInfo = readWindowsVersionInfo(editor.app, editor.executable);
    let discovered = { listeningPorts: [], nodeInspectorPorts: [], cdpPorts: [] };
    try {
        discovered = await discoverPidDebugPorts(pid);
    } catch {
        // 端口探测异常不阻断诊断输出
    }

    return buildWindowsNoSigusr1Diagnostic({
        pid: Number(pid),
        port,
        editor,
        fuse,
        versionInfo,
        ...discovered,
    });
}

/**
 * Windows 同步激活入口：拒绝热唤醒并抛出诊断异常。
 * @param {string} _project 项目路径
 * @param {number | string} pid Creator 主进程 PID
 * @param {number} port Inspector 端口
 * @param {object} editor identifyEditor 返回的元数据
 */
export function activateInspector(_project, pid, port, editor) {
    let fuse = null;
    try {
        if (editor?.executable && fs.existsSync(editor.executable)) {
            fuse = readWindowsInspectFuse(editor.executable);
        }
    } catch {
        fuse = null;
    }
    const versionInfo = readWindowsVersionInfo(editor.app, editor.executable);
    const diagnostic = buildWindowsNoSigusr1Diagnostic({
        pid: Number(pid),
        port,
        editor,
        fuse,
        versionInfo,
    });
    throw new InspectorActivationUnsupportedError(diagnostic);
}

/**
 * 在 Windows 上使用互斥锁文件串行化同一 PID 和端口的调试命令。
 * @param {number | string} pid 目标进程 PID
 * @param {number | string} port 调试端口
 * @returns {() => void} 释放锁文件的函数
 */
export function lockInspector(pid, port) {
    const lock = path.join(os.tmpdir(), `cocos-creator-inspector-${pid}-${port}.lock`);
    let fd;
    try {
        fd = fs.openSync(lock, 'wx');
    } catch (error) {
        if (error.code === 'EEXIST') throw new Error(`已有命令管理这个 Inspector。锁文件：${lock}`);
        throw error;
    }

    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        let expectedIno;
        try {
            expectedIno = fs.fstatSync(fd).ino;
        } catch {
            expectedIno = undefined;
        }
        try {
            fs.closeSync(fd);
        } catch {
            // 忽略重复关闭
        }
        // Windows 上先关闭句柄再删文件，避免触发 EBUSY
        try {
            const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
            if (stat && (expectedIno === undefined || stat.ino === expectedIno)) {
                fs.unlinkSync(lock);
            }
        } catch {
            // 锁文件可能已被外部清理
        }
    };

    try {
        fs.writeFileSync(fd, `${process.pid}\n`);
        return release;
    } catch (error) {
        release();
        throw error;
    }
}

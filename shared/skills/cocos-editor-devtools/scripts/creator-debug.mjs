import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { identifyEditor, isSupportedPlatform } from './platform-creator.mjs';
import {
    InspectorActivationUnsupportedError,
    activateInspector,
    diagnoseUnavailableInspector,
    discoverPidDebugPorts,
    inspectorListeners,
    lockInspector,
    portListeners,
    supportsSigusr1Activation,
} from './platform-inspector.mjs';
import { connectInspector, evaluateCdpWindow, waitForEndpoint } from './inspector-client.mjs';

const usage = [
    '用法：node creator-debug.mjs --project <项目> --pid <PID> [--inspect-port <端口>] [--cdp-port <端口>] [--activate]',
    '      [--main --expression <表达式> | --window <main或ID> --expression <表达式>]',
].join('\n');
const closeInspector = "setTimeout(() => process.mainModule.require('node:inspector').close(), 150).unref(); true";

function editorExpression(window, expression) {
    const request = JSON.stringify({ window, expression });
    return `(async () => {
        const { window: requested, expression } = ${request};
        const { webContents } = process.mainModule.require('electron');
        const contents = webContents.getAllWebContents();
        const page = entry => entry.getURL().split(/[?#]/)[0].split('/').at(-1);
        if (!expression) return contents.map(entry => ({ id: entry.id, type: entry.getType(), page: page(entry) }));
        const entry = requested === 'main' ? contents.find(item => page(item) === 'main.html' && item.getType() === 'window') :
            contents.find(item => String(item.id) === requested);
        if (!entry) throw new Error('未找到目标编辑器窗口');
        const debuggerSession = entry.debugger;
        if (debuggerSession.isAttached()) throw new Error('目标窗口已有调试会话');
        debuggerSession.attach('1.3');
        let timer;
        try {
            const response = await Promise.race([
                debuggerSession.sendCommand('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('窗口表达式超时')), 3500); }),
            ]);
            if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
            return { id: entry.id, result: response.result.value ?? null };
        } finally {
            clearTimeout(timer);
            if (debuggerSession.isAttached()) debuggerSession.detach();
        }
    })()`;
}

async function closeOwnedInspector(project, pid, port, editor, state) {
    try {
        if (!state.session?.isOpen()) {
            if (identifyEditor(project, pid).started !== editor.started) throw new Error('清理前目标进程已变更');
            const endpoint = await waitForEndpoint(port, pid, 2000).catch(error => {
                throw new Error(`未能确认并连接临时 Inspector：${error.message}`);
            });
            if (state.endpoint && endpoint.href !== state.endpoint.href) throw new Error('Inspector 端点已变更，保留现有监听');
            state.session = await connectInspector(endpoint, pid);
        }
        if (state.session?.isOpen()) await state.session.evaluate(`clearTimeout(${Number(state.watchdog) || 0}); ${closeInspector}`);
    } finally {
        state.session?.disconnect();
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && inspectorListeners(port).pids.includes(pid)) await delay(120);
        if (inspectorListeners(port).pids.includes(pid)) throw new Error('临时 Inspector 尚在监听，请复查当前 PID 和端口');
    }
    console.error('临时 Inspector 端口已关闭');
}

async function inspect(options, pid, port, editor) {
    const owned = inspectorListeners(port).pids.length === 0;
    if (owned && !supportsSigusr1Activation()) {
        const diagnostic = await diagnoseUnavailableInspector(pid, port, editor);
        throw new InspectorActivationUnsupportedError(diagnostic);
    }
    if (owned && !options.activate) throw new Error('当前端口无 Inspector。需要临时接入时加 --activate');
    const state = { activated: false, endpoint: undefined, session: undefined, watchdog: undefined };
    let failure;
    try {
        if (owned) {
            activateInspector(options.project, pid, port, editor);
            state.activated = true;
        }
        state.endpoint = await waitForEndpoint(port, pid, 5000);
        state.session = await connectInspector(state.endpoint, pid);
        if (state.activated) {
            state.watchdog = await state.session.evaluate("Number(setTimeout(() => process.mainModule.require('node:inspector').close(), 15000).unref())");
        }
        const expression = options.main ? options.expression : editorExpression(options.window, options.expression);
        const result = await state.session.evaluate(expression);
        console.log(JSON.stringify({ pid, target: options.main ? 'main-process' : options.window ?? 'windows', result }));
    } catch (error) {
        failure = error;
        throw error;
    } finally {
        try {
            if (state.activated) await closeOwnedInspector(options.project, pid, port, editor, state);
            else state.session?.disconnect();
        } catch (error) {
            if (!failure) throw error;
            console.error(`清理临时 Inspector 时发生错误：${error.message}`);
        }
    }
}

async function inspectViaCdp(options, pid, cdpPort) {
    const release = lockInspector(pid, cdpPort);
    try {
        const result = await evaluateCdpWindow(cdpPort, pid, options.window, options.expression);
        console.log(JSON.stringify({ pid, target: options.window ?? 'windows', via: 'cdp', result }));
    } finally {
        release();
    }
}

const isValidPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;

/**
 * 判断 Windows 下是否允许自动改走 CDP 窗口调试。
 * @param {{ platform?: string, explicitInspectPort?: number | null, inspectPortOpen?: boolean | (() => boolean), main?: boolean, activate?: boolean }} options 判断条件
 * @returns {boolean} 是否允许改走 CDP
 */
export function shouldFallbackToCdp({
    platform = process.platform,
    explicitInspectPort = null,
    inspectPortOpen = false,
    main = false,
    activate = false,
}) {
    if (platform !== 'win32' || explicitInspectPort !== null || main || activate) {
        return false;
    }
    const open = typeof inspectPortOpen === 'function' ? Boolean(inspectPortOpen()) : Boolean(inspectPortOpen);
    return !open;
}

/**
 * 从已探测的 Node Inspector 端口中选出唯一的本机回环端口。
 * @param {Array<{ port: number, loopback?: boolean }>} nodeInspectorPorts 已探测的端口列表
 * @returns {number | null} 唯一可用端口，不唯一或无可用端口时返回 null
 */
export function selectDiscoveredInspectPort(nodeInspectorPorts) {
    const loopbackPorts = (Array.isArray(nodeInspectorPorts) ? nodeInspectorPorts : [])
        .filter(item => item?.loopback && isValidPort(item.port));
    return loopbackPorts.length === 1 ? loopbackPorts[0].port : null;
}

/**
 * 按显式参数、启动参数和探测结果确定优先连接的 Inspector 端口。
 * @param {number | null} explicitInspectPort 命令行显式指定的端口
 * @param {{ inspectPort?: number | null }} editor 编辑器元数据
 * @param {string} [platform=process.platform] 平台标识
 * @param {number | null} [discoveredPort=null] 为 --inspect=0 探测到的唯一回环端口
 * @returns {number} 目标 Inspector 端口
 */
export function resolvePreferredInspectPort(
    explicitInspectPort,
    editor,
    platform = process.platform,
    discoveredPort = null,
) {
    if (isValidPort(explicitInspectPort)) return explicitInspectPort;
    if (platform === 'win32') {
        if (isValidPort(editor?.inspectPort)) {
            return editor.inspectPort;
        }
        if (editor?.inspectPort === 0 && isValidPort(discoveredPort)) {
            return discoveredPort;
        }
    }
    return 9229;
}

// Windows 未开启 Node Inspector 时，如只调试窗口且已携带 CDP 端口则自动走 CDP
async function findFallbackCdpPort(pid, editor) {
    if (Number.isInteger(editor.remoteDebuggingPort) && editor.remoteDebuggingPort >= 1 && editor.remoteDebuggingPort <= 65535) {
        const listener = portListeners(editor.remoteDebuggingPort);
        if (listener.pids.length === 1 && listener.pids[0] === pid && listener.loopback) {
            return editor.remoteDebuggingPort;
        }
    }
    try {
        const { cdpPorts } = await discoverPidDebugPorts(pid);
        const loopbackCdp = cdpPorts.find(item => item.loopback);
        return loopbackCdp ? loopbackCdp.port : null;
    } catch {
        return null;
    }
}

function parsePortOption(rawValue) {
    if (rawValue === undefined) return null;
    if (!/^[1-9]\d*$/.test(rawValue)) return NaN;
    const port = Number(rawValue);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : NaN;
}

function isEntrypoint(metaUrl) {
    const entry = process.argv[1];
    if (!entry) return false;
    const normalize = value => (process.platform === 'win32' ? value.toLowerCase() : value);
    try {
        return normalize(fs.realpathSync(fileURLToPath(metaUrl))) === normalize(fs.realpathSync(entry));
    } catch {
        return normalize(path.resolve(fileURLToPath(metaUrl))) === normalize(path.resolve(entry));
    }
}

async function main() {
    const { values: options } = parseArgs({ options: {
        project: { type: 'string' }, pid: { type: 'string' }, 'inspect-port': { type: 'string' },
        'cdp-port': { type: 'string' }, activate: { type: 'boolean' }, main: { type: 'boolean' },
        window: { type: 'string' }, expression: { type: 'string' }, help: { type: 'boolean' },
    } });
    if (options.help) return console.log(usage);
    if (!isSupportedPlatform()) throw new Error(`当前仅支持 macOS 与 Windows 环境。\n${usage}`);
    const pid = Number(options.pid);
    const explicitInspectPort = parsePortOption(options['inspect-port']);
    const explicitCdpPort = parsePortOption(options['cdp-port']);
    const explicitTarget = Number(!!options.main) + Number(!!options.window);
    const windowPattern = /^(?:main|[1-9]\d*|[A-Fa-f0-9-]{8,64})$/;
    if (!options.project || !/^[1-9]\d*$/.test(options.pid ?? '') || pid > 2147483647 ||
        Number.isNaN(explicitInspectPort) || Number.isNaN(explicitCdpPort) ||
        explicitTarget !== Number(!!options.expression) ||
        (options.window && !windowPattern.test(options.window))) throw new Error(usage);
    if (explicitCdpPort !== null && options.main) {
        throw new Error('CDP 端口只能调试编辑器窗口，主进程求值需要 Node Inspector (--inspect)');
    }

    const editor = identifyEditor(options.project, pid);

    if (explicitCdpPort !== null) {
        await inspectViaCdp(options, pid, explicitCdpPort);
        return;
    }

    let discoveredInspectPort = null;
    if (process.platform === 'win32' && explicitInspectPort === null && editor.inspectPort === 0) {
        try {
            const { nodeInspectorPorts } = await discoverPidDebugPorts(pid);
            discoveredInspectPort = selectDiscoveredInspectPort(nodeInspectorPorts);
        } catch {
            discoveredInspectPort = null;
        }
    }

    const port = resolvePreferredInspectPort(explicitInspectPort, editor, process.platform, discoveredInspectPort);

    if (
        shouldFallbackToCdp({
            platform: process.platform,
            explicitInspectPort,
            inspectPortOpen: () => inspectorListeners(port).pids.length > 0,
            main: Boolean(options.main),
            activate: Boolean(options.activate),
        })
    ) {
        const fallbackCdpPort = await findFallbackCdpPort(pid, editor);
        if (fallbackCdpPort !== null) {
            await inspectViaCdp(options, pid, fallbackCdpPort);
            return;
        }
    }

    const release = lockInspector(pid, port);
    try {
        await inspect(options, pid, port, editor);
    } finally {
        release();
    }
}

if (isEntrypoint(import.meta.url)) {
    main().catch(error => {
        if (error instanceof InspectorActivationUnsupportedError && error.diagnostic) {
            console.log(JSON.stringify(error.diagnostic, null, 2));
            console.error(error.message);
            process.exitCode = 1;
            return;
        }
        console.error(error.message);
        process.exitCode = 1;
    });
}

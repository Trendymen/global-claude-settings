import { setTimeout as delay } from 'node:timers/promises';
import { portListeners } from './platform-inspector.mjs';

/**
 * 按监听摘要选择本机回环连接地址。
 * @param {{ ipv4Reachable?: boolean }} listener 端口监听摘要
 * @returns {string} 127.0.0.1 或 [::1]
 */
export function selectLoopbackHost(listener) {
    return listener?.ipv4Reachable === false ? '[::1]' : '127.0.0.1';
}

/**
 * 校验并改写本机调试 WebSocket 端点地址。
 * @param {string} rawUrl 调试端返回的 WebSocket 地址
 * @param {number} port 预期端口
 * @param {string} [connectHost='127.0.0.1'] 实际回环连接地址
 * @returns {URL | null} 合法时返回规范化后的 URL，非法返回 null
 */
export function normalizeLocalDebugEndpoint(rawUrl, port, connectHost = '127.0.0.1') {
    let endpoint;
    try {
        endpoint = new URL(rawUrl);
    } catch {
        return null;
    }
    const isLoopbackHost = endpoint.hostname === '127.0.0.1' || endpoint.hostname === '[::1]' || endpoint.hostname === 'localhost';
    if (endpoint.protocol !== 'ws:' || !isLoopbackHost || Number(endpoint.port) !== port) {
        return null;
    }
    const normalizedHost = String(connectHost ?? '').trim();
    const targetHost = normalizedHost.includes(':') && !normalizedHost.startsWith('[') ? `[${normalizedHost}]` : normalizedHost;
    if (targetHost !== '127.0.0.1' && targetHost !== '[::1]') {
        return null;
    }
    endpoint.hostname = targetHost;
    return endpoint;
}

export async function waitForEndpoint(port, pid, timeout) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const listener = portListeners(port);
        if (!listener.pids.length) {
            await delay(120);
            continue;
        }
        if (listener.pids.length !== 1 || listener.pids[0] !== pid || !listener.loopback) {
            throw new Error('Inspector 端口的进程或监听地址与目标不匹配');
        }
        const connectHost = selectLoopbackHost(listener);
        const response = await fetch(`http://${connectHost}:${port}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(1500) });
        if (!response.ok) throw new Error(`Inspector 目标列表请求返回 HTTP ${response.status}`);
        const target = (await response.json()).find(item => item.type === 'node' && item.webSocketDebuggerUrl);
        if (!target) throw new Error('未找到 Electron 主进程的 Node Inspector 目标');
        const endpoint = normalizeLocalDebugEndpoint(target.webSocketDebuggerUrl, port, connectHost);
        if (!endpoint) {
            throw new Error('Inspector 没有返回预期的本机端点');
        }
        return endpoint;
    }
    throw new Error('本机 Inspector 端口未就绪');
}

function evaluateThrough(socket) {
    let sequence = 0;
    return expression => new Promise((resolve, reject) => {
        const id = ++sequence;
        const onMessage = event => {
            const packet = JSON.parse(event.data);
            if (packet.id !== id) return;
            cleanup();
            const exception = packet.result?.exceptionDetails;
            if (packet.error || exception) reject(new Error(packet.error?.message ?? exception.exception?.description ?? exception.text));
            else resolve(packet.result?.result?.value ?? null);
        };
        const cleanup = () => {
            clearTimeout(timer);
            socket.removeEventListener('message', onMessage);
        };
        const timer = setTimeout(() => { cleanup(); reject(new Error('Runtime.evaluate 超时')); }, 5000);
        socket.addEventListener('message', onMessage);
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
}

// 从页面 URL 提取末尾文件名，与主进程 webContents 列出格式保持一致
export function parseCdpPageName(url) {
    return String(url ?? '').split(/[?#]/)[0].split('/').at(-1) ?? '';
}

/**
 * 从 CDP 目标列表中匹配指定窗口。
 * @param {Array<{ id: string, type: string, page: string, webSocketDebuggerUrl: string }>} targets CDP 目标列表
 * @param {string} requestedWindow 'main' 或目标 ID
 * @returns {object | null} 命中的目标
 */
export function selectCdpTarget(targets, requestedWindow) {
    const list = Array.isArray(targets) ? targets : [];
    if (requestedWindow === 'main') {
        return list.find(item => item.page === 'main.html' && item.type === 'page')
            ?? list.find(item => item.page === 'main.html')
            ?? null;
    }
    return list.find(item => String(item.id) === String(requestedWindow)) ?? null;
}

/**
 * 读取指定 PID 监听的本机 CDP 目标列表。
 * @param {number} port CDP 监听端口
 * @param {number} pid Creator 主进程 PID
 * @param {number} [timeout=3000] 请求超时毫秒数
 * @returns {Promise<Array<{ id: string, type: string, page: string, title: string, url: string, webSocketDebuggerUrl: string }>>} 目标列表
 */
export async function listCdpTargets(port, pid, timeout = 3000) {
    const listener = portListeners(port);
    if (listener.pids.length !== 1 || listener.pids[0] !== pid || !listener.loopback) {
        throw new Error('CDP 端口的进程或监听地址与目标不匹配');
    }
    const connectHost = selectLoopbackHost(listener);
    const response = await fetch(`http://${connectHost}:${port}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new Error(`CDP 目标列表请求返回 HTTP ${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload)) throw new Error('CDP 目标列表格式无效');

    const targets = [];
    for (const item of payload) {
        if (!item?.webSocketDebuggerUrl) continue;
        const endpoint = normalizeLocalDebugEndpoint(item.webSocketDebuggerUrl, port, connectHost);
        if (!endpoint) {
            continue;
        }
        targets.push({
            id: String(item.id ?? ''),
            type: String(item.type ?? ''),
            page: parseCdpPageName(item.url),
            title: String(item.title ?? ''),
            url: String(item.url ?? ''),
            webSocketDebuggerUrl: endpoint.href,
        });
    }
    return targets;
}

/**
 * 通过本机 CDP 端口列出编辑器窗口或在指定窗口求值。
 * @param {number} port CDP 监听端口
 * @param {number} pid Creator 主进程 PID
 * @param {string | undefined} requestedWindow 'main' 或目标 ID
 * @param {string | undefined} expression 需执行的 JS 表达式
 * @returns {Promise<unknown>} 窗口列表或求值结果
 */
export async function evaluateCdpWindow(port, pid, requestedWindow, expression) {
    const targets = await listCdpTargets(port, pid);
    if (!expression) {
        const visible = targets.filter(item => item.type === 'page' || item.type === 'webview');
        const list = visible.length > 0 ? visible : targets;
        return list.map(item => ({ id: item.id, type: item.type, page: item.page }));
    }
    const target = selectCdpTarget(targets, requestedWindow);
    if (!target) throw new Error('未找到目标编辑器窗口');

    const socket = new WebSocket(target.webSocketDebuggerUrl);
    const disconnect = () => { if (socket.readyState < WebSocket.CLOSING) socket.close(); };
    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('连接 CDP 窗口超时')), 3000);
            socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
            socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 CDP 窗口失败')); }, { once: true });
        });
        const result = await evaluateThrough(socket)(expression);
        return { id: target.id, result };
    } finally {
        disconnect();
    }
}

export async function connectInspector(endpoint, pid) {
    const socket = new WebSocket(endpoint);
    const disconnect = () => { if (socket.readyState < WebSocket.CLOSING) socket.close(); };
    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('连接 Inspector 超时')), 3000);
            socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
            socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接 Inspector 失败')); }, { once: true });
        });
        const evaluate = evaluateThrough(socket);
        if (await evaluate('process.pid') !== pid) throw new Error('Inspector 目标 PID 不匹配');
        return { evaluate, disconnect, isOpen: () => socket.readyState === WebSocket.OPEN };
    } catch (error) {
        disconnect();
        throw error;
    }
}

import { setTimeout as delay } from 'node:timers/promises';
import { inspectorListeners } from './macos-inspector.mjs';

export async function waitForEndpoint(port, pid, timeout) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const listener = inspectorListeners(port);
        if (!listener.pids.length) {
            await delay(120);
            continue;
        }
        if (listener.pids.length !== 1 || listener.pids[0] !== pid || !listener.loopback) {
            throw new Error('Inspector 端口的进程或监听地址与目标不匹配');
        }
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(1500) });
        if (!response.ok) throw new Error(`Inspector 目标列表请求返回 HTTP ${response.status}`);
        const target = (await response.json()).find(item => item.type === 'node' && item.webSocketDebuggerUrl);
        if (!target) throw new Error('未找到 Electron 主进程的 Node Inspector 目标');
        const endpoint = new URL(target.webSocketDebuggerUrl);
        if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1' || Number(endpoint.port) !== port) {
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

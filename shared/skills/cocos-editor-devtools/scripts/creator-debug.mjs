import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { activateInspector, inspectorListeners, lockInspector } from './macos-inspector.mjs';
import { identifyEditor } from './macos-creator.mjs';
import { connectInspector, waitForEndpoint } from './inspector-client.mjs';

const usage = [
    '用法：node creator-debug.mjs --project <项目> --pid <PID> [--inspect-port <端口>] [--activate]',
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

async function main() {
    const { values: options } = parseArgs({ options: {
        project: { type: 'string' }, pid: { type: 'string' }, 'inspect-port': { type: 'string', default: '9229' },
        activate: { type: 'boolean' }, main: { type: 'boolean' }, window: { type: 'string' },
        expression: { type: 'string' }, help: { type: 'boolean' },
    } });
    if (options.help) return console.log(usage);
    const pid = Number(options.pid);
    const port = Number(options['inspect-port']);
    const explicitTarget = Number(!!options.main) + Number(!!options.window);
    if (process.platform !== 'darwin' || !options.project || !/^[1-9]\d*$/.test(options.pid ?? '') || pid > 2147483647 ||
        !Number.isInteger(port) || port < 1 || port > 65535 || explicitTarget !== Number(!!options.expression) ||
        (options.window && !/^(?:main|[1-9]\d*)$/.test(options.window))) throw new Error(usage);
    const editor = identifyEditor(options.project, pid);
    const release = lockInspector(pid, port);
    try {
        await inspect(options, pid, port, editor);
    } finally {
        release();
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});

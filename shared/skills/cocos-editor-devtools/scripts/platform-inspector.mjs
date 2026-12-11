import { spawnSync } from 'node:child_process';
import {
    activateInspector as activateMacosInspector,
    inspectorListeners as macosInspectorListeners,
    lockInspector as lockMacosInspector,
} from './macos-inspector.mjs';
import {
    InspectorActivationUnsupportedError,
    activateInspector as activateWinInspector,
    classifyDebugPortProbe,
    diagnoseUnavailableInspector,
    discoverPidDebugPorts,
    inspectorListeners as winInspectorListeners,
    lockInspector as lockWinInspector,
    portListeners as winPortListeners,
    probeDebugPort,
} from './win-inspector.mjs';

export {
    InspectorActivationUnsupportedError,
    classifyDebugPortProbe,
    diagnoseUnavailableInspector,
    discoverPidDebugPorts,
    probeDebugPort,
};

/**
 * 判断平台是否支持通过 SIGUSR1 热激活 Node Inspector。
 * @param {string} [platform=process.platform] 平台标识
 * @returns {boolean} 是否支持热激活
 */
export function supportsSigusr1Activation(platform = process.platform) {
    return platform === 'darwin';
}

/**
 * 解析 macOS lsof -Fpn 输出中的监听 PID 与地址属性。
 * @param {string} stdout lsof 标准输出
 * @param {number | string} port 目标端口
 * @returns {{ pids: number[], addresses: string[], loopback: boolean, ipv4Reachable: boolean }} 端口归属摘要
 */
export function parseLsofPortListeners(stdout, port) {
    const targetPort = Number(port);
    const rows = String(stdout ?? '').split(/\r?\n/);
    const pids = [...new Set(rows.filter(row => row.startsWith('p')).map(row => Number(row.slice(1))).filter(pid => Number.isInteger(pid) && pid > 0))];
    const addresses = [...new Set(rows.filter(row => row.startsWith('n')).map(row => row.slice(1)).filter(Boolean))];
    const loopback = addresses.length > 0 && addresses.every(address =>
        address === `127.0.0.1:${targetPort}` || address === `[::1]:${targetPort}`);
    const ipv4Reachable = addresses.some(address =>
        address === `127.0.0.1:${targetPort}` || address === `*:${targetPort}` || address === `0.0.0.0:${targetPort}`);
    return { pids, addresses, loopback, ipv4Reachable };
}

/**
 * 查询指定端口在当前平台上的监听归属和可达性。
 * @param {number | string} port TCP 端口
 * @param {string} [platform=process.platform] 平台标识
 * @returns {{ pids: number[], addresses: string[], loopback: boolean, ipv4Reachable: boolean }} 端口归属摘要
 */
export function portListeners(port, platform = process.platform) {
    if (platform === 'darwin') {
        const result = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'], { encoding: 'utf8', timeout: 3000 });
        if (result.error) throw result.error;
        return parseLsofPortListeners(result.stdout, port);
    }
    if (platform === 'win32') {
        return winPortListeners(port);
    }
    throw new Error(`暂不支持当前平台：${platform}`);
}

/**
 * 查询指定 Inspector 端口的监听状态。
 * @param {number | string} port Inspector 端口
 * @param {string} [platform=process.platform] 平台标识
 * @returns {{ pids: number[], loopback: boolean }} 监听进程与回环状态
 */
export function inspectorListeners(port, platform = process.platform) {
    if (platform === 'darwin') return macosInspectorListeners(port);
    if (platform === 'win32') return winInspectorListeners(port);
    throw new Error(`暂不支持当前平台：${platform}`);
}

/**
 * 按当前平台创建调试互斥锁文件。
 * @param {number | string} pid 目标进程 PID
 * @param {number | string} port 调试端口
 * @param {string} [platform=process.platform] 平台标识
 * @returns {() => void} 释放锁的函数
 */
export function lockInspector(pid, port, platform = process.platform) {
    if (platform === 'darwin') return lockMacosInspector(pid, port);
    if (platform === 'win32') return lockWinInspector(pid, port);
    throw new Error(`暂不支持当前平台：${platform}`);
}

/**
 * 按当前平台尝试激活 Inspector（Windows 明确返回不支持诊断）。
 * @param {string} project 项目路径
 * @param {number | string} pid Creator 主进程 PID
 * @param {number} port Inspector 端口
 * @param {object} editor identifyEditor 返回的元数据
 * @param {string} [platform=process.platform] 平台标识
 */
export function activateInspector(project, pid, port, editor, platform = process.platform) {
    if (platform === 'darwin') {
        activateMacosInspector(project, pid, port, editor);
        return;
    }
    if (platform === 'win32') {
        activateWinInspector(project, pid, port, editor);
        return;
    }
    throw new Error(`暂不支持当前平台：${platform}`);
}

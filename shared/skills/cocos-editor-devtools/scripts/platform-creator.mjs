import path from 'node:path';
import { identifyEditor as identifyMacosEditor } from './macos-creator.mjs';
import { findCreatorProcesses as findWinCreatorProcesses, identifyEditor as identifyWinEditor } from './win-creator.mjs';

export const SUPPORTED_PLATFORMS = Object.freeze(['darwin', 'win32']);

/**
 * 判断运行平台是否受 Creator 调试工具支持。
 * @param {string} [platform=process.platform] 平台标识
 * @returns {boolean} 是否支持
 */
export function isSupportedPlatform(platform = process.platform) {
    return SUPPORTED_PLATFORMS.includes(platform);
}

/**
 * 按平台定位 Creator 安装包内的 app.asar 路径。
 * @param {string} appRoot macOS 为 .app 目录，Windows 为安装根目录
 * @param {string} [platform=process.platform] 平台标识
 * @returns {string} app.asar 路径
 */
export function resolveAppAsarPath(appRoot, platform = process.platform) {
    if (platform === 'darwin') {
        return path.posix.join(appRoot, 'Contents', 'Resources', 'app.asar');
    }
    if (platform === 'win32') {
        return path.win32.join(appRoot, 'resources', 'app.asar');
    }
    throw new Error(`暂不支持当前平台：${platform}`);
}

/**
 * 按当前平台核对指定 PID 和项目的 Creator 主进程。
 * @param {string} project 项目绝对路径
 * @param {number | string} pid Creator 主进程 PID
 * @param {string} [platform=process.platform] 平台标识
 * @returns {object} 编辑器元数据
 */
export function identifyEditor(project, pid, platform = process.platform) {
    if (platform === 'darwin') return identifyMacosEditor(project, pid);
    if (platform === 'win32') return identifyWinEditor(project, pid);
    throw new Error(`暂不支持当前平台：${platform}，仅支持 macOS 与 Windows`);
}

/**
 * 在支持的平台上列出运行中的 Creator 主进程（目前供 Windows 查询）。
 * @param {string} [project] 可选，按项目路径过滤
 * @param {string} [platform=process.platform] 平台标识
 * @returns {Array<object>} 主进程列表
 */
export function findCreatorProcesses(project, platform = process.platform) {
    if (platform === 'win32') return findWinCreatorProcesses(project);
    throw new Error(`当前平台 ${platform} 未启用批量枚举，请直接传 --pid 核对`);
}

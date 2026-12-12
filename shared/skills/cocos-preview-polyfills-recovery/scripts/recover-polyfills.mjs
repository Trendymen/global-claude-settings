import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { identifyEditor, isSupportedPlatform, resolveAppAsarPath } from '../../cocos-editor-devtools/scripts/platform-creator.mjs';
import { portListeners } from '../../cocos-editor-devtools/scripts/platform-inspector.mjs';
import { isWindowsAbsolutePath, sameWindowsPath } from '../../cocos-editor-devtools/scripts/win-creator.mjs';

const route = '/scripting/polyfills/bundle.js';
const packedPath = 'node_modules/@editor/build-polyfills/prebuilt/preview/bundle.js';
const enoentQuotedPath = /\b(?:open|stat)\s+['"]([^'"\r\n]+)['"]/;
const creatorTempPathPattern = /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]+[\\/][^\\]+[\\/])[^'"\r\n]*[\\/]\.com\.cocos\.creator\.[A-Za-z0-9_-]+$/;
const winAppDataTempPattern = /^[A-Za-z]:[\\/][^'"\r\n]*[\\/]AppData[\\/]Local[\\/]Temp[\\/][^\\/'"\r\n]+$/i;
const usage = '用法：node recover-polyfills.mjs --project <项目> --pid <PID> --port <预览端口> [--expected-path <运行时 ENOENT 路径> --apply]';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * 按平台拼接 Creator 安装包的 app.asar 路径。
 * @param {string} appRoot macOS 为 .app 目录，Windows 为安装根目录
 * @param {string} [platform=process.platform] 平台标识
 * @returns {string} app.asar 路径
 */
export function resolveAsarPath(appRoot, platform = process.platform) {
    return resolveAppAsarPath(appRoot, platform);
}

/**
 * 判断路径是否为目标平台的绝对路径。
 * @param {string} filePath 待检查路径
 * @param {string} [platform=process.platform] 平台标识
 * @returns {boolean} 是否为绝对路径
 */
export function isPlatformAbsolutePath(filePath, platform = process.platform) {
    if (platform === 'win32') return isWindowsAbsolutePath(filePath);
    return path.posix.isAbsolute(String(filePath ?? ''));
}

/**
 * 按平台规则比较两个路径是否指向同一文件或目录。
 * @param {string} left 路径 A
 * @param {string} right 路径 B
 * @param {string} [platform=process.platform] 平台标识
 * @returns {boolean} 是否一致
 */
export function samePlatformPath(left, right, platform = process.platform) {
    if (platform === 'win32') return sameWindowsPath(left, right);
    return path.posix.resolve(left) === path.posix.resolve(right);
}

/**
 * 从单行 ENOENT 日志提取 Creator ASAR 临时副本路径。
 * @param {string} line 单行日志
 * @param {{ tempDir?: string, resolvePath?: (filePath: string) => string }} [options] 可选，提供系统临时目录及路径解析函数用于兜底比对
 * @returns {string | null} 提取到的缺失临时路径
 */
export function extractMissingTempPathFromLine(line, options = {}) {
    if (typeof line !== 'string' || !line.includes('ENOENT')) return null;
    const match = line.match(enoentQuotedPath);
    if (!match) return null;
    const candidate = match[1];
    if (/[\\/]\.\.(?:[\\/]|$)/.test(candidate)) return null;
    const lastSegment = candidate.split(/[\\/]/).at(-1);
    if (!lastSegment || lastSegment === '.' || lastSegment === '..') return null;

    if (creatorTempPathPattern.test(candidate)) return candidate;
    if (winAppDataTempPattern.test(candidate)) return candidate;

    // 兼容自定义 TEMP/TMP 目录（含 Windows 8.3 短路径名）
    if (options.tempDir && isWindowsAbsolutePath(candidate)) {
        const candidateDir = path.win32.dirname(candidate);
        if (sameWindowsPath(candidateDir, options.tempDir)) return candidate;
        if (typeof options.resolvePath === 'function') {
            try {
                const resolvedCandidateDir = options.resolvePath(candidateDir);
                const resolvedTempDir = options.resolvePath(options.tempDir);
                if (sameWindowsPath(resolvedCandidateDir, resolvedTempDir)) return candidate;
            } catch {
                return null;
            }
        }
    }
    return null;
}

/**
 * 从日志片段中提取去重后的缺失临时文件路径列表。
 * @param {string} logText 新增日志文本（兼容 LF 与 CRLF）
 * @param {{ tempDir?: string, resolvePath?: (filePath: string) => string }} [options] 可选配置
 * @returns {string[]} 缺失路径列表
 */
export function extractMissingTempPaths(logText, options = {}) {
    const matches = new Set();
    for (const line of String(logText ?? '').split(/\r?\n/)) {
        const found = extractMissingTempPathFromLine(line, options);
        if (found) matches.add(found);
    }
    return [...matches];
}

// 在 Windows 上优先走 native realpath，避免 8.3 短路径或盘符大小写不一致
function resolveRealPath(filePath) {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(filePath) : fs.realpathSync(filePath);
}

// 解析真实路径失败时保留原值，避免不存在的路径中断比对
function tryResolveRealPath(filePath) {
    try {
        return resolveRealPath(filePath);
    } catch {
        return filePath;
    }
}

function identifyPreview(project, pid, port) {
    const numericPid = Number(pid);
    const numericPort = Number(port);
    const { app, started } = identifyEditor(project, numericPid);
    const listeners = portListeners(numericPort);
    if (listeners.pids.length !== 1 || listeners.pids[0] !== numericPid || !listeners.ipv4Reachable) {
        throw new Error('预览地址未唯一归属指定 Creator 进程');
    }
    return { archive: resolveAsarPath(app), started };
}

function readPackedScript(archive) {
    const fd = fs.openSync(archive, 'r');
    const read = (length, offset) => {
        const bytes = Buffer.alloc(length);
        if (fs.readSync(fd, bytes, 0, length, offset) !== length) throw new Error('ASAR 读取不完整');
        return bytes;
    };
    try {
        const header = read(16, 0);
        const headerLength = header.readUInt32LE(12);
        const contentOffset = 8 + header.readUInt32LE(4);
        if (headerLength < 2 || headerLength > 64 * 1024 * 1024 || 16 + headerLength > contentOffset) {
            throw new Error('ASAR 文件头无效');
        }
        const index = JSON.parse(read(headerLength, 16));
        const entry = packedPath.split('/').reduce((node, part) => node?.files?.[part], index);
        if (!entry || entry.unpacked || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > 16 * 1024 * 1024 ||
            typeof entry.offset !== 'string' || !/^\d+$/.test(entry.offset)) throw new Error('安装包内没有可校验的 bundle.js');
        const bytes = read(entry.size, contentOffset + Number(entry.offset));
        const hash = sha256(bytes);
        if (hash !== entry.integrity?.hash) throw new Error('安装包内 bundle.js 的 SHA-256 不匹配');
        return { bytes, hash };
    } finally {
        fs.closeSync(fd);
    }
}

async function get(url) {
    const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000) });
    return { status: response.status, hash: sha256(Buffer.from(await response.arrayBuffer())) };
}

async function missingPath(log, before) {
    const tempDir = resolveRealPath(os.tmpdir());
    for (let attempt = 0; attempt < 25; attempt++) {
        const fd = fs.openSync(log, 'r');
        try {
            const after = fs.fstatSync(fd);
            const length = after.size - before.size;
            if (before.ino !== after.ino || length < 0 || length > 256 * 1024) throw new Error('项目日志已轮转或追加内容过多');
            const bytes = Buffer.alloc(length);
            const count = fs.readSync(fd, bytes, 0, length, before.size);
            const matches = extractMissingTempPaths(bytes.subarray(0, count).toString(), { tempDir, resolvePath: tryResolveRealPath });
            if (matches.length > 1) throw new Error('这次请求期间日志出现多个缺失路径');
            if (matches.length === 1) return matches[0];
        } finally {
            fs.closeSync(fd);
        }
        await delay(120);
    }
    throw new Error('本次 HTTP 500 后未观察到对应的 Creator 临时文件 ENOENT');
}

function publishMissingFile(destination, bytes) {
    const staging = fs.mkdtempSync(path.join(path.dirname(destination), 'cocos-polyfills-'));
    const file = path.join(staging, 'bundle.js');
    try {
        fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
        try {
            fs.linkSync(file, destination);
        } catch (error) {
            // 部分 Windows 文件系统或权限限制不支持硬链，改用独占复制且绝不覆盖已有文件
            if (error.code === 'EPERM' || error.code === 'ENOTSUP' || error.code === 'EXDEV') {
                fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
            } else {
                throw error;
            }
        }
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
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
    const { values: { project, pid, port, apply, help, 'expected-path': expectedPath } } = parseArgs({ options: {
        project: { type: 'string' }, pid: { type: 'string' }, port: { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean' },
        'expected-path': { type: 'string' },
    } });
    if (help) return console.log(usage);
    if (!isSupportedPlatform()) throw new Error(`当前仅支持 macOS 与 Windows 环境。${usage}`);
    if (!project || !/^[1-9]\d*$/.test(pid ?? '') || Number(pid) > 2147483647 ||
        !/^[1-9]\d*$/.test(port ?? '') || Number(port) > 65535 ||
        (apply && !expectedPath) || (expectedPath && !isPlatformAbsolutePath(expectedPath))) throw new Error(`参数无效。${usage}`);
    const root = resolveRealPath(project);
    const { archive, started } = identifyPreview(root, pid, port);
    const script = readPackedScript(archive);
    const url = `http://127.0.0.1:${port}${route}`;
    const log = path.join(root, 'temp', 'logs', 'project.log');
    const before = fs.statSync(log, { throwIfNoEntry: false });
    const response = await get(url);
    if (response.status === 200 && response.hash === script.hash) return console.log(JSON.stringify({ state: 'healthy', pid, url, ...response }));
    if (response.status !== 500 || !before) throw new Error(`当前 HTTP ${response.status}，缺少与该故障匹配的证据`);
    const missing = await missingPath(log, before);
    const beforeRetry = fs.statSync(log);
    const repeated = await get(url);
    if (repeated.status !== 500 || !samePlatformPath(await missingPath(log, beforeRetry), missing)) {
        throw new Error('复查请求与首次故障的临时路径不一致');
    }
    const parent = resolveRealPath(path.dirname(missing));
    if (!samePlatformPath(parent, resolveRealPath(os.tmpdir()))) throw new Error('缺失文件不在当前系统临时目录');
    const destination = path.join(parent, path.basename(missing));
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('目标已存在，保留现场并重新诊断');
    if (expectedPath) {
        const resolvedExpected = path.join(resolveRealPath(path.dirname(expectedPath)), path.basename(expectedPath));
        if (!samePlatformPath(resolvedExpected, destination)) {
            throw new Error('预览日志和 Creator 中读取 ASAR 脚本得到的路径不一致');
        }
    }
    if (!apply) return console.log(JSON.stringify({ state: expectedPath ? 'recoverable' : 'candidate', pid, url, destination, sha256: script.hash }));
    if (identifyPreview(root, pid, port).started !== started) throw new Error('Creator 实例已变更');
    publishMissingFile(destination, script.bytes);
    const restored = await get(url);
    if (identifyPreview(root, pid, port).started !== started) throw new Error('文件已补回，验证期间 Creator 实例发生变更');
    if (restored.status !== 200 || restored.hash !== script.hash) throw new Error(`已补回 ${destination}，HTTP ${restored.status} 或响应校验未通过`);
    console.log(JSON.stringify({ state: 'restored', pid, url, destination, ...restored }));
}

if (isEntrypoint(import.meta.url)) {
    main().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

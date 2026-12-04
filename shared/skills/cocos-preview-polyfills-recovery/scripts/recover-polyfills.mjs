import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { identifyEditor } from '../../cocos-editor-devtools/scripts/macos-creator.mjs';

const route = '/scripting/polyfills/bundle.js';
const packedPath = 'node_modules/@editor/build-polyfills/prebuilt/preview/bundle.js';
const tempName = /open ['"]([^'"\r\n]+\/\.com\.cocos\.creator\.[A-Za-z0-9_-]+)['"]/;
const usage = '用法：node recover-polyfills.mjs --project <项目> --pid <PID> --port <预览端口> [--expected-path <运行时 ENOENT 路径> --apply]';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function identifyPreview(project, pid, port) {
    const { app, started } = identifyEditor(project, pid);
    const listeners = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'], { encoding: 'utf8', timeout: 3000 });
    if (listeners.error) throw listeners.error;
    const rows = listeners.stdout.split('\n');
    const owners = new Set(rows.filter(row => row.startsWith('p')));
    if (owners.size !== 1 || !owners.has(`p${pid}`) || !rows.some(row => row === `n127.0.0.1:${port}` || row === `n*:${port}`)) {
        throw new Error('预览地址未唯一归属指定 Creator 进程');
    }
    return { archive: path.join(app, 'Contents/Resources/app.asar'), started };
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
    for (let attempt = 0; attempt < 25; attempt++) {
        const fd = fs.openSync(log, 'r');
        try {
            const after = fs.fstatSync(fd);
            const length = after.size - before.size;
            if (before.ino !== after.ino || length < 0 || length > 256 * 1024) throw new Error('项目日志已轮转或追加内容过多');
            const bytes = Buffer.alloc(length);
            const count = fs.readSync(fd, bytes, 0, length, before.size);
            const matches = new Set(bytes.subarray(0, count).toString().split('\n')
                .filter(line => line.includes('ENOENT')).map(line => line.match(tempName)?.[1]).filter(Boolean));
            if (matches.size > 1) throw new Error('这次请求期间日志出现多个缺失路径');
            if (matches.size === 1) return matches.values().next().value;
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
        fs.linkSync(file, destination);
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

async function main() {
    const { values: { project, pid, port, apply, help, 'expected-path': expectedPath } } = parseArgs({ options: {
        project: { type: 'string' }, pid: { type: 'string' }, port: { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean' },
        'expected-path': { type: 'string' },
    } });
    if (help) return console.log(usage);
    if (process.platform !== 'darwin' || !project || !/^[1-9]\d*$/.test(pid ?? '') ||
        !/^[1-9]\d*$/.test(port ?? '') || Number(port) > 65535 ||
        (apply && !expectedPath) || (expectedPath && !path.isAbsolute(expectedPath))) throw new Error(`需要 macOS 环境和现场参数。${usage}`);
    const root = fs.realpathSync(project);
    const { archive, started } = identifyPreview(root, pid, port);
    const script = readPackedScript(archive);
    const url = `http://127.0.0.1:${port}${route}`;
    const log = path.join(root, 'temp/logs/project.log');
    const before = fs.statSync(log, { throwIfNoEntry: false });
    const response = await get(url);
    if (response.status === 200 && response.hash === script.hash) return console.log(JSON.stringify({ state: 'healthy', pid, url, ...response }));
    if (response.status !== 500 || !before) throw new Error(`当前 HTTP ${response.status}，缺少与该故障匹配的证据`);
    const missing = await missingPath(log, before);
    const beforeRetry = fs.statSync(log);
    const repeated = await get(url);
    if (repeated.status !== 500 || await missingPath(log, beforeRetry) !== missing) {
        throw new Error('复查请求与首次故障的临时路径不一致');
    }
    const parent = fs.realpathSync(path.dirname(missing));
    if (parent !== fs.realpathSync(os.tmpdir())) throw new Error('缺失文件不在当前系统临时目录');
    const destination = path.join(parent, path.basename(missing));
    if (fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Error('目标已存在，保留现场并重新诊断');
    if (expectedPath && path.join(fs.realpathSync(path.dirname(expectedPath)), path.basename(expectedPath)) !== destination) {
        throw new Error('预览日志和 Creator 中读取 ASAR 脚本得到的路径不一致');
    }
    if (!apply) return console.log(JSON.stringify({ state: expectedPath ? 'recoverable' : 'candidate', pid, url, destination, sha256: script.hash }));
    if (identifyPreview(root, pid, port).started !== started) throw new Error('Creator 实例已变更');
    publishMissingFile(destination, script.bytes);
    const restored = await get(url);
    if (identifyPreview(root, pid, port).started !== started) throw new Error('文件已补回，验证期间 Creator 实例发生变更');
    if (restored.status !== 200 || restored.hash !== script.hash) throw new Error(`已补回 ${destination}，HTTP ${restored.status} 或响应校验未通过`);
    console.log(JSON.stringify({ state: 'restored', pid, url, destination, ...restored }));
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { identifyEditor } from './macos-creator.mjs';

const sentinel = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');

export function lockInspector(pid, port) {
    const lock = path.join(os.tmpdir(), `cocos-creator-inspector-${pid}-${port}.lock`);
    let fd;
    try {
        fd = fs.openSync(lock, 'wx', 0o600);
    } catch (error) {
        if (error.code === 'EEXIST') throw new Error(`已有命令管理这个 Inspector。锁文件：${lock}`);
        throw error;
    }
    const release = () => {
        try {
            if (fs.lstatSync(lock, { throwIfNoEntry: false })?.ino === fs.fstatSync(fd).ino) fs.unlinkSync(lock);
        } finally {
            fs.closeSync(fd);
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

export function inspectorListeners(port) {
    const result = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'], { encoding: 'utf8', timeout: 3000 });
    if (result.error) throw result.error;
    const rows = result.stdout.split('\n');
    const pids = rows.filter(row => row.startsWith('p')).map(row => Number(row.slice(1)));
    const addresses = rows.filter(row => row.startsWith('n')).map(row => row.slice(1));
    return { pids, loopback: addresses.length > 0 && addresses.every(address =>
        address === `127.0.0.1:${port}` || address === `[::1]:${port}`) };
}

function verifyInspectFuse(app) {
    const binary = path.join(app, 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework');
    const fd = fs.openSync(binary, 'r');
    const bytes = Buffer.alloc(1024 * 1024);
    const overlap = sentinel.length + 6;
    let offset = 0;
    try {
        for (;;) {
            const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
            const match = bytes.subarray(0, count).indexOf(sentinel);
            if (match >= 0 && match + overlap <= count) {
                const fuse = bytes.subarray(match + sentinel.length, match + overlap);
                if (fuse[0] === 1 && fuse[1] > 3 && fuse[5] === 49) return;
                break;
            }
            if (count < bytes.length) break;
            offset += count - overlap;
        }
    } finally {
        fs.closeSync(fd);
    }
    throw new Error('无法确认当前 Electron 启用了 Node Inspector');
}

export function activateInspector(project, pid, port, editor) {
    if (port !== 9229 || editor.hasInspectOptions) {
        throw new Error('临时激活适用于未配置 Inspector 启动参数的默认 9229 端点');
    }
    const getVersion = (info, key) => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print ${key}`, path.join(editor.app, info)], { encoding: 'utf8' }).trim();
    if (getVersion('Contents/Info.plist', 'CFBundleShortVersionString') !== '3.8.7' ||
        getVersion('Contents/Frameworks/Electron Framework.framework/Resources/Info.plist', 'CFBundleVersion') !== '31.3.1') {
        throw new Error('临时激活只支持已验证的 Creator 3.8.7 与 Electron 31.3.1');
    }
    verifyInspectFuse(editor.app);
    const current = identifyEditor(project, pid);
    if (!current.handlesUserSignal) throw new Error('未确认目标进程已安装 SIGUSR1 处理器，保留当前实例');
    if (current.started !== editor.started || current.hasInspectOptions || inspectorListeners(port).pids.length) {
        throw new Error('目标进程或端口状态已变更');
    }
    process.kill(pid, 'SIGUSR1');
}

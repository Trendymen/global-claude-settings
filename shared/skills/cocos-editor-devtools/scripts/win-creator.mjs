import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CREATOR_EXE_NAME = 'cocoscreator.exe';
const PS_PROCESS_COMMAND = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine,CreationDate | ConvertTo-Json -Compress';

/**
 * 解码 Windows 子进程字节输出，UTF-8 失败时回退 GB18030。
 * @param {Buffer | Uint8Array | string} data 原始输出
 * @returns {string} 解码后的文本
 */
export function decodeWindowsOutput(data) {
    if (typeof data === 'string') return data;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    // 兼容部分 wmic 输出 UTF-16LE BOM
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        try {
            return new TextDecoder('gb18030').decode(bytes);
        } catch {
            return bytes.toString('utf8');
        }
    }
}

/**
 * 判断路径是否为 Windows 绝对路径（盘符或 UNC）。
 * @param {string} filePath 待检查的路径
 * @returns {boolean} 是否为 Windows 绝对路径
 */
export function isWindowsAbsolutePath(filePath) {
    if (typeof filePath !== 'string' || !filePath) return false;
    return /^[A-Za-z]:[\\/]/.test(filePath) || /^\\\\[^\\]+[\\/][^\\]+/.test(filePath);
}

/**
 * 归一化 Windows 路径，用于大小写不敏感比较。
 * @param {string} filePath Windows 路径
 * @returns {string} 统一反斜杠并转小写的路径
 */
export function normalizeWindowsPath(filePath) {
    if (typeof filePath !== 'string') return '';
    let value = filePath.trim().replace(/^"+|"+$/g, '');
    if (!value) return '';
    if (value.startsWith('\\\\?\\UNC\\')) {
        value = `\\\\${value.slice(8)}`;
    } else if (value.startsWith('\\\\?\\')) {
        value = value.slice(4);
    }
    let normalized = path.win32.normalize(value.replace(/\//g, '\\'));
    if (normalized.length > 3 && normalized.endsWith('\\') && !/^\\\\[^\\]+\\[^\\]+\\$/.test(normalized)) {
        normalized = normalized.replace(/\\+$/, '');
    }
    return normalized.toLowerCase();
}

/**
 * 按 Windows 规则判断两个路径是否指向同一位置。
 * @param {string} left 路径 A
 * @param {string} right 路径 B
 * @returns {boolean} 是否一致
 */
export function sameWindowsPath(left, right) {
    const a = normalizeWindowsPath(left);
    const b = normalizeWindowsPath(right);
    return Boolean(a) && a === b;
}

/**
 * 判断可执行文件是否为 CocosCreator.exe。
 * @param {string} executablePath 可执行文件路径
 * @returns {boolean} 是否匹配
 */
export function isCocosCreatorExecutable(executablePath) {
    if (typeof executablePath !== 'string' || !executablePath.trim()) return false;
    const cleaned = executablePath.trim().replace(/^"+|"+$/g, '');
    return path.win32.basename(cleaned).toLowerCase() === CREATOR_EXE_NAME;
}

/**
 * 从 CocosCreator.exe 路径推导安装根目录。
 * @param {string} executablePath 可执行文件路径
 * @returns {string} 安装目录路径
 */
export function resolveWindowsAppDir(executablePath) {
    const cleaned = String(executablePath ?? '').trim().replace(/^"+|"+$/g, '');
    return path.win32.dirname(cleaned);
}

/**
 * 按 Windows CommandLineToArgvW 规则拆分命令行。
 * @param {string} commandLine 完整命令行文本
 * @returns {string[]} 参数列表
 */
export function parseWindowsCommandLine(commandLine) {
    if (typeof commandLine !== 'string') return [];
    const args = [];
    let current = '';
    let inQuotes = false;
    let hasToken = false;
    let index = 0;

    while (index < commandLine.length) {
        const ch = commandLine[index];
        if (!inQuotes && (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n')) {
            if (hasToken) {
                args.push(current);
                current = '';
                hasToken = false;
            }
            index += 1;
            continue;
        }
        hasToken = true;
        if (ch === '\\') {
            let backslashes = 0;
            while (index < commandLine.length && commandLine[index] === '\\') {
                backslashes += 1;
                index += 1;
            }
            if (index < commandLine.length && commandLine[index] === '"') {
                current += '\\'.repeat(Math.floor(backslashes / 2));
                if (backslashes % 2 === 1) {
                    current += '"';
                } else {
                    inQuotes = !inQuotes;
                }
                index += 1;
            } else {
                current += '\\'.repeat(backslashes);
            }
            continue;
        }
        if (ch === '"') {
            if (inQuotes && index + 1 < commandLine.length && commandLine[index + 1] === '"') {
                current += '"';
                index += 2;
            } else {
                inQuotes = !inQuotes;
                index += 1;
            }
            continue;
        }
        current += ch;
        index += 1;
    }

    if (hasToken) args.push(current);
    return args;
}

// 解析 --inspect=[host:]port 或 --remote-debugging-port=port 中的端口
function parseInspectEndpoint(rawValue, defaultPort) {
    if (rawValue === undefined || rawValue === '') {
        return { host: null, port: defaultPort };
    }
    const trimmed = String(rawValue).trim();
    if (/^\d+$/.test(trimmed)) {
        const port = Number(trimmed);
        return { host: null, port: port >= 0 && port <= 65535 ? port : null };
    }
    const ipv6Match = trimmed.match(/^\[([^\]]+)\]:(\d+)$/);
    if (ipv6Match) {
        const port = Number(ipv6Match[2]);
        return { host: ipv6Match[1], port: port >= 0 && port <= 65535 ? port : null };
    }
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon > 0) {
        const host = trimmed.slice(0, lastColon);
        const portText = trimmed.slice(lastColon + 1);
        if (/^\d+$/.test(portText)) {
            const port = Number(portText);
            return { host, port: port >= 0 && port <= 65535 ? port : null };
        }
    }
    return { host: null, port: null };
}

/**
 * 提取 Creator 启动参数中的项目、调试端口和进程类型。
 * @param {string[]} args 拆分后的参数数组
 * @returns {{ projects: string[], project: string | null, hasInspectOptions: boolean, inspectPort: number | null, inspectHost: string | null, inspectBreak: boolean, remoteDebuggingPort: number | null, processType: string | null }} 解析结果
 */
export function parseCreatorArgs(args) {
    const list = Array.isArray(args) ? args : [];
    const projects = [];
    let hasInspectOptions = false;
    let inspectPort = null;
    let inspectHost = null;
    let inspectBreak = false;
    let remoteDebuggingPort = null;
    let processType = null;

    for (let i = 1; i < list.length; i += 1) {
        const arg = list[i];
        if (arg === '--project' && i + 1 < list.length) {
            projects.push(list[i + 1]);
            i += 1;
            continue;
        }
        if (arg.startsWith('--project=')) {
            projects.push(arg.slice('--project='.length));
            continue;
        }
        if (arg === '--type' && i + 1 < list.length) {
            processType = list[i + 1];
            i += 1;
            continue;
        }
        if (arg.startsWith('--type=')) {
            processType = arg.slice('--type='.length);
            continue;
        }
        if (arg === '--remote-debugging-port' && i + 1 < list.length) {
            const parsed = parseInspectEndpoint(list[i + 1], null);
            if (parsed.port !== null) remoteDebuggingPort = parsed.port;
            i += 1;
            continue;
        }
        if (arg.startsWith('--remote-debugging-port=')) {
            const parsed = parseInspectEndpoint(arg.slice('--remote-debugging-port='.length), null);
            if (parsed.port !== null) remoteDebuggingPort = parsed.port;
            continue;
        }
        if (arg === '--inspect' || arg === '--debug') {
            hasInspectOptions = true;
            inspectPort = 9229;
            continue;
        }
        if (arg === '--inspect-brk' || arg === '--debug-brk') {
            hasInspectOptions = true;
            inspectBreak = true;
            inspectPort = 9229;
            continue;
        }
        if ((arg === '--inspect-port' || arg === '--debug-port') && i + 1 < list.length && !list[i + 1].startsWith('-')) {
            hasInspectOptions = true;
            const parsed = parseInspectEndpoint(list[i + 1], 9229);
            inspectHost = parsed.host;
            inspectPort = parsed.port;
            i += 1;
            continue;
        }
        if (arg.startsWith('--inspect=') || arg.startsWith('--inspect-brk=') ||
            arg.startsWith('--inspect-port=') || arg.startsWith('--debug=') ||
            arg.startsWith('--debug-brk=') || arg.startsWith('--debug-port=')) {
            hasInspectOptions = true;
            if (arg.startsWith('--inspect-brk=') || arg.startsWith('--debug-brk=')) {
                inspectBreak = true;
            }
            const rawValue = arg.slice(arg.indexOf('=') + 1);
            const parsed = parseInspectEndpoint(rawValue, 9229);
            inspectHost = parsed.host;
            inspectPort = parsed.port;
            continue;
        }
        if (arg.startsWith('--inspect-') || arg.startsWith('--debug-')) {
            hasInspectOptions = true;
        }
    }

    return {
        projects,
        project: projects.length === 1 ? projects[0] : null,
        hasInspectOptions,
        inspectPort,
        inspectHost,
        inspectBreak,
        remoteDebuggingPort,
        processType,
    };
}

// 统一 PowerShell ConvertTo-Json 与 WMIC 返回的创建时间格式
function normalizeCreationDate(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number') return String(value);
    if (typeof value === 'object') {
        if (typeof value.value === 'string') return value.value.trim();
        if (typeof value.DateTime === 'string') return value.DateTime.trim();
    }
    return '';
}

/**
 * 解析 PowerShell Get-CimInstance Win32_Process 的 JSON 输出。
 * @param {string} jsonText ConvertTo-Json 输出文本
 * @returns {Array<{ pid: number, ppid: number, executable: string, commandLine: string, creationDate: string }>} 标准化进程列表
 */
export function parseProcessListJson(jsonText) {
    const cleaned = String(jsonText ?? '').replace(/^\uFEFF/, '').trim();
    if (!cleaned || cleaned === 'null') return [];
    const parsed = JSON.parse(cleaned);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const result = [];

    for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const pid = Number(item.ProcessId ?? item.pid);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        const ppidRaw = Number(item.ParentProcessId ?? item.ppid ?? 0);
        const ppid = Number.isInteger(ppidRaw) && ppidRaw >= 0 ? ppidRaw : 0;
        result.push({
            pid,
            ppid,
            executable: typeof item.ExecutablePath === 'string' ? item.ExecutablePath.trim() : '',
            commandLine: typeof item.CommandLine === 'string' ? item.CommandLine.trim() : '',
            creationDate: normalizeCreationDate(item.CreationDate),
        });
    }
    return result;
}

/**
 * 解析 wmic process /FORMAT:LIST 兜底输出。
 * @param {string} outputText wmic 标准输出文本
 * @returns {Array<{ pid: number, ppid: number, executable: string, commandLine: string, creationDate: string }>} 标准化进程列表
 */
export function parseWmicProcessOutput(outputText) {
    // Windows wmic /FORMAT:LIST 使用 \r\r\n 换行，先统一归一化为 \n 再按空行分块
    const text = String(outputText ?? '')
        .replace(/^\uFEFF/, '')
        .replace(/\r+\n/g, '\n')
        .replace(/\r/g, '\n');
    const blocks = text.split(/\n{2,}/);
    const result = [];

    for (const block of blocks) {
        const record = {};
        for (const line of block.split('\n')) {
            const sep = line.indexOf('=');
            if (sep <= 0) continue;
            const key = line.slice(0, sep).trim();
            const value = line.slice(sep + 1).trim();
            if (key) record[key] = value;
        }
        const pid = Number(record.ProcessId);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        const ppidRaw = Number(record.ParentProcessId ?? 0);
        result.push({
            pid,
            ppid: Number.isInteger(ppidRaw) && ppidRaw >= 0 ? ppidRaw : 0,
            executable: record.ExecutablePath ?? '',
            commandLine: record.CommandLine ?? '',
            creationDate: record.CreationDate ?? '',
        });
    }
    return result;
}

/**
 * 从进程列表识别 CocosCreator.exe 主进程及其子进程。
 * @param {Array<{ pid: number, ppid: number, executable: string, commandLine: string, creationDate?: string }>} processes 进程列表
 * @returns {{ mains: Array<object>, childrenByMainPid: Map<number, Array<object>>, all: Array<object> }} 分类结果
 */
export function classifyCreatorProcesses(processes) {
    const creatorRows = [];
    for (const proc of Array.isArray(processes) ? processes : []) {
        const args = parseWindowsCommandLine(proc.commandLine);
        const executable = proc.executable || args[0] || '';
        if (!isCocosCreatorExecutable(executable)) continue;
        const parsedArgs = parseCreatorArgs(args);
        creatorRows.push({
            pid: proc.pid,
            ppid: proc.ppid,
            executable,
            app: resolveWindowsAppDir(executable),
            commandLine: proc.commandLine,
            creationDate: proc.creationDate ?? '',
            args,
            parsedArgs,
            role: parsedArgs.processType ?? 'main',
        });
    }

    const byPid = new Map(creatorRows.map(row => [row.pid, row]));
    const childrenByMainPid = new Map();
    const mains = [];

    // 沿 ppid 向上找所属的 CocosCreator.exe 主进程，避免子进程误判为主进程
    const findRootMainPid = row => {
        let current = row;
        const visited = new Set([current.pid]);
        while (current.ppid && byPid.has(current.ppid) && !visited.has(current.ppid)) {
            visited.add(current.ppid);
            current = byPid.get(current.ppid);
        }
        return current.role === 'main' ? current.pid : null;
    };

    for (const row of creatorRows) {
        if (row.role === 'main' && (!row.ppid || !byPid.has(row.ppid) || row.parsedArgs.projects.length > 0)) {
            mains.push(row);
            childrenByMainPid.set(row.pid, []);
        }
    }

    const mainPidSet = new Set(mains.map(row => row.pid));
    for (const row of creatorRows) {
        if (mainPidSet.has(row.pid)) continue;
        const rootPid = findRootMainPid(row);
        if (rootPid !== null && childrenByMainPid.has(rootPid)) {
            childrenByMainPid.get(rootPid).push(row);
        }
    }

    return { mains, childrenByMainPid, all: creatorRows };
}

/**
 * 根据进程快照核对指定 PID 和项目的 Creator 主进程。
 * @param {Array<object>} processes 进程列表快照
 * @param {string} project 目标项目绝对路径
 * @param {number | string} pid 目标主进程 PID
 * @param {{ resolvePath?: (filePath: string) => string }} [options] 可选路径解析函数
 * @returns {object} 与 macOS 对齐的编辑器元数据
 */
export function identifyEditorFromProcesses(processes, project, pid, options = {}) {
    if (!/^[1-9]\d*$/.test(String(pid)) || Number(pid) > 2147483647) {
        throw new Error('Creator PID 无效');
    }
    const resolvePath = typeof options.resolvePath === 'function' ? options.resolvePath : value => value;
    const resolvedProject = resolvePath(project);
    if (!isWindowsAbsolutePath(resolvedProject)) {
        throw new Error('目标项目路径需要 Windows 绝对路径');
    }

    const numericPid = Number(pid);
    const { all, childrenByMainPid } = classifyCreatorProcesses(processes);
    const target = all.find(row => row.pid === numericPid);
    if (!target) {
        throw new Error(`未找到 PID=${numericPid} 对应的 CocosCreator.exe 进程`);
    }
    if (target.role !== 'main') {
        const parentHint = all.some(row => row.pid === target.ppid) ? `（父进程 PID=${target.ppid}）` : '';
        throw new Error(`PID=${numericPid} 是 Creator 的 ${target.role} 子进程而非主进程${parentHint}`);
    }
    if (target.parsedArgs.projects.length !== 1) {
        throw new Error('未能从 Creator 命令行确认唯一的 --project 参数');
    }
    if (!isWindowsAbsolutePath(target.parsedArgs.project)) {
        throw new Error('Creator 启动时的 --project 需要绝对路径才能核对实例');
    }
    if (!sameWindowsPath(resolvePath(target.parsedArgs.project), resolvedProject)) {
        throw new Error('指定 PID 与目标 Creator 项目不匹配');
    }

    const children = (childrenByMainPid.get(numericPid) ?? []).map(child => ({
        pid: child.pid,
        ppid: child.ppid,
        role: child.role,
    }));

    return {
        platform: 'win32',
        pid: target.pid,
        ppid: target.ppid,
        executable: target.executable,
        app: target.app,
        project: target.parsedArgs.project,
        started: target.creationDate || `${target.pid}:${normalizeWindowsPath(target.executable)}`,
        hasInspectOptions: target.parsedArgs.hasInspectOptions,
        inspectPort: target.parsedArgs.inspectPort,
        inspectHost: target.parsedArgs.inspectHost,
        inspectBreak: target.parsedArgs.inspectBreak,
        remoteDebuggingPort: target.parsedArgs.remoteDebuggingPort,
        handlesUserSignal: false,
        children,
    };
}

// 依次尝试 PowerShell、pwsh 和 wmic，减少环境差异导致的探测失败
export function listWindowsProcesses() {
    const psArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_PROCESS_COMMAND];
    const execOptions = { timeout: 15000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };

    for (const shell of ['powershell.exe', 'pwsh.exe']) {
        try {
            const output = execFileSync(shell, psArgs, { ...execOptions, encoding: 'utf8' });
            return parseProcessListJson(output);
        } catch {
            // 继续尝试下一个命令
        }
    }

    try {
        // wmic 在中文 Windows 上可能输出 OEM(GBK) 或 UTF-16LE，读原始字节按编码回退解码
        const wmicBytes = execFileSync('wmic.exe', ['process', 'get', 'ProcessId,ParentProcessId,ExecutablePath,CommandLine,CreationDate', '/FORMAT:LIST'], execOptions);
        return parseWmicProcessOutput(decodeWindowsOutput(wmicBytes));
    } catch (error) {
        throw new Error(`Windows 进程枚举失败（PowerShell 与 wmic 均不可用）：${error.message}`);
    }
}

// 在真实 Windows 磁盘上尽量解析符号链接或 8.3 短路径，解析失败时保留原值
function tryResolveNativePath(filePath) {
    try {
        return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(filePath) : fs.realpathSync(filePath);
    } catch {
        return filePath;
    }
}

/**
 * 列出当前 Windows 机器上运行的 CocosCreator.exe 主进程。
 * @param {string} [project] 可选，按项目路径过滤
 * @returns {Array<object>} 匹配到的主进程摘要
 */
export function findCreatorProcesses(project) {
    const processes = listWindowsProcesses();
    const { mains, childrenByMainPid } = classifyCreatorProcesses(processes);
    const resolvedTarget = project ? tryResolveNativePath(project) : null;

    return mains
        .filter(row => {
            if (!resolvedTarget) return true;
            if (!row.parsedArgs.project) return false;
            return sameWindowsPath(tryResolveNativePath(row.parsedArgs.project), resolvedTarget);
        })
        .map(row => ({
            pid: row.pid,
            executable: row.executable,
            app: row.app,
            project: row.parsedArgs.project,
            inspectPort: row.parsedArgs.inspectPort,
            remoteDebuggingPort: row.parsedArgs.remoteDebuggingPort,
            childrenCount: (childrenByMainPid.get(row.pid) ?? []).length,
        }));
}

/**
 * 在 Windows 上核对指定 PID 对应的 Creator 主进程实例。
 * @param {string} project 项目绝对路径
 * @param {number | string} pid Creator 主进程 PID
 * @returns {object} 与 macOS 对齐的编辑器元数据
 */
export function identifyEditor(project, pid) {
    const processes = listWindowsProcesses();
    return identifyEditorFromProcesses(processes, project, pid, { resolvePath: tryResolveNativePath });
}

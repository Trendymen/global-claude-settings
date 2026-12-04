import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const suffix = '/Contents/MacOS/CocosCreator';

export function identifyEditor(project, pid) {
    if (!/^[1-9]\d*$/.test(String(pid)) || Number(pid) > 2147483647) throw new Error('Creator PID 无效');
    const swift = `import Darwin
import Foundation
let pid: Int32 = ${pid}
func readSysctl(_ requested: [Int32], _ buffer: UnsafeMutableRawPointer?, _ length: inout Int) -> Int32 {
    var key = requested
    return key.withUnsafeMutableBufferPointer { sysctl($0.baseAddress, UInt32($0.count), buffer, &length, nil, 0) }
}
var processInfo = kinfo_proc()
var processInfoSize = MemoryLayout<kinfo_proc>.size
guard readSysctl([CTL_KERN, KERN_PROC, KERN_PROC_PID, pid], &processInfo, &processInfoSize) == 0,
    processInfoSize == MemoryLayout<kinfo_proc>.size, processInfo.kp_proc.p_pid == pid else { exit(1) }
var executable = [CChar](repeating: 0, count: 4096)
guard executable.withUnsafeMutableBufferPointer({ proc_pidpath(pid, $0.baseAddress, UInt32($0.count)) }) > 0 else { exit(1) }
let argsKey = [CTL_KERN, KERN_PROCARGS2, pid]
var length = 0
guard readSysctl(argsKey, nil, &length) == 0, length > 4 else { exit(1) }
var bytes = [UInt8](repeating: 0, count: length)
guard bytes.withUnsafeMutableBytes({ readSysctl(argsKey, $0.baseAddress, &length) }) == 0, length > 4 else { exit(1) }
let count = Int(bytes.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) })
guard count > 0, count < length else { exit(1) }
var offset = 4
func nextString() -> String {
    let start = offset
    while offset < length && bytes[offset] != 0 { offset += 1 }
    let value = String(decoding: bytes[start..<offset], as: UTF8.self)
    if offset < length { offset += 1 }
    return value
}
_ = nextString()
while offset < length && bytes[offset] == 0 { offset += 1 }
var arguments: [String] = []
for _ in 0..<count { arguments.append(nextString()) }
var hasNodeOptions = false
while offset < length {
    if nextString().hasPrefix("NODE_OPTIONS=") { hasNodeOptions = true; break }
}
let projects = arguments.indices.dropFirst().compactMap { index -> String? in
    let value = arguments[index]
    if value == "--project" && index + 1 < arguments.count { return arguments[index + 1] }
    if value.hasPrefix("--project=") { return String(value.dropFirst("--project=".count)) }
    return nil
}
guard projects.count == 1 else { exit(1) }
let hasInspectArgument = arguments.dropFirst().contains { (arg: String) in
    return ["--inspect", "--debug"].contains(arg) || ["--inspect-", "--inspect=", "--debug-", "--debug="].contains { arg.hasPrefix($0) }
}
let start = processInfo.kp_proc.p_starttime
let userSignal = UInt32(1) << UInt32(SIGUSR1 - 1)
let metadata: [String: Any] = [
    "executable": executable.withUnsafeBufferPointer { String(cString: $0.baseAddress!) },
    "project": projects[0], "uid": processInfo.kp_eproc.e_pcred.p_ruid,
    "started": "\\(start.tv_sec):\\(start.tv_usec)",
    "hasInspectOptions": hasInspectArgument || hasNodeOptions,
    "handlesUserSignal": (processInfo.kp_proc.p_sigcatch & userSignal) != 0 && (processInfo.kp_proc.p_sigignore & userSignal) == 0,
]
print(String(decoding: try JSONSerialization.data(withJSONObject: metadata), as: UTF8.self))
`;
    const output = execFileSync('/usr/bin/swift', ['-e', swift], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
    const state = JSON.parse(output);
    if (!path.isAbsolute(state.project)) throw new Error('Creator 启动时的 --project 需要绝对路径才能核对实例');
    if (!state.executable.endsWith(suffix) || state.uid !== process.getuid() || fs.realpathSync(state.project) !== fs.realpathSync(project)) {
        throw new Error('指定 PID 与当前用户或 Creator 项目不匹配');
    }
    return { ...state, app: state.executable.slice(0, -suffix.length) };
}

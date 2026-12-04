import path from 'node:path';

export const HOME_TEXT_EXTENSIONS = new Set(['.md', '.toml', '.yaml', '.yml', '.json', '.txt']);

const WORKER_SCRIPT_SUFFIX = '/.claude/plugins/marketplaces/thedotmack/plugin/scripts/worker-service.cjs';
const DISTILL_SCRIPT_SUFFIX = '/.claude-mem/scripts/collect-personal-distill.mjs';

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTrailingSeparators(value) {
  if (/^[A-Za-z]:[\\/]+$/.test(value)) return `${value.slice(0, 2)}/`;
  if (/^[\\/]+$/.test(value)) return '/';
  return value.replace(/[\\/]+$/, '');
}

function buildFlexiblePathPattern(rawPath) {
  const normalized = stripTrailingSeparators(toPosixPath(rawPath));
  return normalized
    .split('/')
    .map((segment) => escapeRegex(segment))
    .join('[\\\\/]');
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function quoteIfHasSpace(value) {
  return /\s/.test(value) ? `"${value}"` : value;
}

export function isHomeTextFile(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath) return false;
  const ext = path.posix.extname(toPosixPath(relativePath)).toLowerCase();
  return HOME_TEXT_EXTENSIONS.has(ext);
}

export function toPosixPath(value) {
  if (typeof value !== 'string') return '';
  const replaced = value.replaceAll('\\', '/');
  if (replaced.startsWith('//')) {
    return `//${replaced.slice(2).replace(/\/{2,}/g, '/')}`;
  }
  return replaced.replace(/\/{2,}/g, '/');
}

export function normalizePlatformPath(platform, value) {
  if (platform === 'win32') {
    return path.win32.normalize(value);
  }
  return path.posix.normalize(toPosixPath(value));
}

export function renderCodexConfig(template, codexHome) {
  return template.replaceAll('{{CODEX_HOME}}', toPosixPath(codexHome));
}

export function renderHomeText(text, { homeDir, platform }) {
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  void platform;
  return text.replaceAll('{{HOME}}', posixHome);
}

export function desanitizeHomeText(text, { homeDir, platform }) {
  if (typeof text !== 'string' || !text || !homeDir) return text;
  const homePattern = buildFlexiblePathPattern(homeDir);
  const flags = platform === 'win32' ? 'gi' : 'g';
  const regex = new RegExp(`(?<![A-Za-z0-9_./\\\\-])(${homePattern})(?=[\\\\/"'\\s),;>\`]|$)`, flags);

  let result = '';
  let lastIndex = 0;

  for (const match of text.matchAll(regex)) {
    const start = match.index;
    const end = start + match[0].length;
    result += text.slice(lastIndex, start);
    result += '{{HOME}}';

    const prevChar = start > 0 ? text[start - 1] : '';
    let nextIndex = end;

    if (text[end] === '\\') {
      const stopChars = prevChar === '"'
        ? /["\r\n]/
        : prevChar === "'"
          ? /['\r\n]/
          : /["'\s),;>`\r\n]/;
      let cursor = end;
      while (cursor < text.length && !stopChars.test(text[cursor])) {
        cursor += 1;
      }
      result += text.slice(end, cursor).replaceAll('\\', '/');
      nextIndex = cursor;
    }

    lastIndex = nextIndex;
  }

  result += text.slice(lastIndex);
  return result;
}

export function renderAntigravityMcpEntry(templateEntry, { homeDir, nodeBin, platform }) {
  const clone = structuredClone(templateEntry);
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  const posixNode = stripTrailingSeparators(toPosixPath(nodeBin));

  if (typeof clone.command === 'string') {
    const replaced = clone.command
      .replaceAll('{{NODE_BIN}}', posixNode)
      .replaceAll('{{HOME}}', posixHome);
    clone.command = normalizePlatformPath(platform, replaced);
  }

  if (Array.isArray(clone.args)) {
    clone.args = clone.args.map((arg) => {
      if (typeof arg !== 'string') return arg;
      if (!arg.includes('{{NODE_BIN}}') && !arg.includes('{{HOME}}')) return arg;
      const replaced = arg
        .replaceAll('{{NODE_BIN}}', posixNode)
        .replaceAll('{{HOME}}', posixHome);
      return normalizePlatformPath(platform, replaced);
    });
  }

  return clone;
}

export function desanitizeAntigravityMcpEntry(homeEntry, { homeDir, platform }) {
  const clone = structuredClone(homeEntry);
  if (typeof clone.command === 'string') {
    clone.command = '{{NODE_BIN}}';
  }
  if (Array.isArray(clone.args)) {
    clone.args = clone.args.map((arg) => {
      if (typeof arg !== 'string') return arg;
      return desanitizeHomeText(toPosixPath(arg), { homeDir, platform });
    });
  }
  return clone;
}

function mapHookCommands(entryObj, transformCommand) {
  const clone = structuredClone(entryObj);
  for (const value of Object.values(clone)) {
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (!isPlainObject(item)) continue;
      if (typeof item.command === 'string') {
        item.command = transformCommand(item.command);
      }
      if (Array.isArray(item.hooks)) {
        for (const nested of item.hooks) {
          if (isPlainObject(nested) && typeof nested.command === 'string') {
            nested.command = transformCommand(nested.command);
          }
        }
      }
    }
  }
  return clone;
}

function renderHookCommand(command, { homeDir, bunBin, platform }) {
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  const posixBun = stripTrailingSeparators(toPosixPath(bunBin));

  return command.replace(/"([^"]+)"|(\{\{BUN_BIN\}\}|\{\{HOME\}\}[^\s"']*)/g, (full, quoted, bare) => {
    const inner = quoted ?? bare;
    if (!inner.includes('{{BUN_BIN}}') && !inner.includes('{{HOME}}')) {
      return full;
    }
    const replaced = inner
      .replaceAll('{{BUN_BIN}}', posixBun)
      .replaceAll('{{HOME}}', posixHome);
    const normalized = normalizePlatformPath(platform, replaced);
    return `"${normalized}"`;
  });
}

function desanitizeHookCommand(command, { homeDir, platform }) {
  const homePattern = buildFlexiblePathPattern(homeDir);
  const suffixPattern = buildFlexiblePathPattern(WORKER_SCRIPT_SUFFIX);
  const flags = platform === 'win32' ? 'i' : '';

  const anchoredRegex = new RegExp(
    `^\\s*(.+?)\\s+("?${homePattern}${suffixPattern}"?)(\\s+.*)?$`,
    flags,
  );
  const anchoredMatch = command.match(anchoredRegex);
  if (anchoredMatch) {
    const rest = anchoredMatch[3] ?? '';
    return `"{{BUN_BIN}}" "{{HOME}}${WORKER_SCRIPT_SUFFIX}"${rest}`;
  }

  const trimmed = command.trim();
  const quotedFirst = trimmed.match(/^"([^"]+)"(.*)$/);
  if (quotedFirst) {
    const rest = desanitizeHomeText(quotedFirst[2], { homeDir, platform });
    return `"{{BUN_BIN}}"${rest}`;
  }

  const bareFirst = trimmed.match(/^(\S+)(.*)$/);
  if (bareFirst) {
    const rest = desanitizeHomeText(bareFirst[2], { homeDir, platform });
    return `"{{BUN_BIN}}"${rest}`;
  }

  return desanitizeHomeText(command, { homeDir, platform });
}

export function renderAntigravityHooksEntry(templateEntry, { homeDir, bunBin, platform }) {
  return mapHookCommands(templateEntry, (command) =>
    renderHookCommand(command, { homeDir, bunBin, platform }),
  );
}

export function desanitizeAntigravityHooksEntry(homeEntry, { homeDir, platform }) {
  return mapHookCommands(homeEntry, (command) =>
    desanitizeHookCommand(command, { homeDir, platform }),
  );
}

function renderSidecarArgString(value, { posixHome, posixNode }) {
  const renderedScript = `${posixHome}${DISTILL_SCRIPT_SUFFIX}`;
  const quotedNode = quoteIfHasSpace(posixNode);
  const quotedScript = quoteIfHasSpace(renderedScript);

  const pairReplaced = value.replaceAll(
    `{{NODE_BIN}} {{HOME}}${DISTILL_SCRIPT_SUFFIX}`,
    `${quotedNode} ${quotedScript}`,
  );
  return pairReplaced
    .replaceAll('{{NODE_BIN}}', posixNode)
    .replaceAll('{{HOME}}', posixHome);
}

function stripOuterQuotes(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function collectSidecarNodeCandidates(homeObj, { homeDir, nodeBin, platform }) {
  const candidates = new Set();
  const suffixPattern = buildFlexiblePathPattern(DISTILL_SCRIPT_SUFFIX);
  const homePattern = buildFlexiblePathPattern(homeDir);
  const flags = platform === 'win32' ? 'i' : '';

  const accessGrantRegex = new RegExp(
    `^command\\((.+?)\\s+("?${homePattern}${suffixPattern}"?)\\)$`,
    flags,
  );
  const lineCommandRegex = new RegExp(
    `^[ \\t]*(.+?)\\s+("?${homePattern}${suffixPattern}"?)(?:\\s|$)`,
    `${flags}m`,
  );

  const grants = homeObj?.agent_permissions?.access_grants;
  if (Array.isArray(grants)) {
    for (const grant of grants) {
      if (typeof grant !== 'string') continue;
      const match = grant.match(accessGrantRegex);
      if (match) {
        const extracted = stripOuterQuotes(match[1]);
        if (extracted) candidates.add(stripTrailingSeparators(toPosixPath(extracted)));
      }
    }
  }

  if (Array.isArray(homeObj?.args)) {
    for (const arg of homeObj.args) {
      if (typeof arg !== 'string') continue;
      for (const line of arg.split(/\r?\n/)) {
        const match = line.match(lineCommandRegex);
        if (match) {
          const extracted = stripOuterQuotes(match[1]);
          if (extracted) candidates.add(stripTrailingSeparators(toPosixPath(extracted)));
        }
      }
    }
  }

  if (typeof nodeBin === 'string' && nodeBin.trim()) {
    candidates.add(stripTrailingSeparators(toPosixPath(nodeBin.trim())));
  }

  return [...candidates].sort((a, b) => b.length - a.length);
}

function desanitizeSidecarText(value, { candidates, homeDir, platform, stripScriptQuotes }) {
  const flags = platform === 'win32' ? 'gi' : 'g';
  let result = value;

  for (const candidate of candidates) {
    const candidatePattern = buildFlexiblePathPattern(candidate);
    if (stripScriptQuotes) {
      const quotedRegex = new RegExp(`"${candidatePattern}"`, flags);
      result = result.replace(quotedRegex, '{{NODE_BIN}}');
    }
    const bareRegex = new RegExp(`(?<![A-Za-z0-9_./\\\\-])(${candidatePattern})(?=[\\s"'),;>]|$)`, flags);
    result = result.replace(bareRegex, '{{NODE_BIN}}');
  }

  if (stripScriptQuotes) {
    const homePattern = buildFlexiblePathPattern(homeDir);
    const suffixPattern = buildFlexiblePathPattern(DISTILL_SCRIPT_SUFFIX);
    const quotedScriptRegex = new RegExp(`"(${homePattern}${suffixPattern})"`, flags);
    result = result.replace(quotedScriptRegex, `{{HOME}}${DISTILL_SCRIPT_SUFFIX}`);
  }

  return desanitizeHomeText(result, { homeDir, platform });
}

export function renderSidecarConfig(templateObj, { homeDir, nodeBin, platform }) {
  void platform;
  const clone = structuredClone(templateObj);
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  const posixNode = stripTrailingSeparators(toPosixPath(nodeBin));

  if (Array.isArray(clone.args)) {
    clone.args = clone.args.map((arg) =>
      typeof arg === 'string' ? renderSidecarArgString(arg, { posixHome, posixNode }) : arg,
    );
  }

  if (Array.isArray(clone.agent_permissions?.access_grants)) {
    clone.agent_permissions.access_grants = clone.agent_permissions.access_grants.map((grant) =>
      typeof grant === 'string'
        ? grant.replaceAll('{{NODE_BIN}}', posixNode).replaceAll('{{HOME}}', posixHome)
        : grant,
    );
  }

  return clone;
}

export function desanitizeSidecarConfig(homeObj, { homeDir, nodeBin, platform }) {
  const clone = structuredClone(homeObj);
  const candidates = collectSidecarNodeCandidates(clone, { homeDir, nodeBin, platform });

  if (Array.isArray(clone.args)) {
    clone.args = clone.args.map((arg) =>
      typeof arg === 'string'
        ? desanitizeSidecarText(arg, { candidates, homeDir, platform, stripScriptQuotes: true })
        : arg,
    );
  }

  if (Array.isArray(clone.agent_permissions?.access_grants)) {
    clone.agent_permissions.access_grants = clone.agent_permissions.access_grants.map((grant) =>
      typeof grant === 'string'
        ? desanitizeSidecarText(grant, { candidates, homeDir, platform, stripScriptQuotes: false })
        : grant,
    );
  }

  return clone;
}

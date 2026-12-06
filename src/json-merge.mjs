import path from 'node:path';

import { ConfigMergeError, LegacyMigrationError } from './errors.mjs';
import { toPosixPath } from './placeholders.mjs';

export { ConfigMergeError, LegacyMigrationError };

const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const PROJECT_ENVIRONMENTS_KEY = 'CLAUDE_MEM_PROJECT_ENVIRONMENTS';

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSafeKey(key, filePath) {
  if (typeof key !== 'string' || !key || UNSAFE_KEYS.has(key)) {
    throw new ConfigMergeError(`非法配置键名 (${String(key)}): ${filePath}`);
  }
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let idx = 0; idx < a.length; idx += 1) {
      if (!deepEqual(a[idx], b[idx])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.hasOwn(b, key)) return false;
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function getTemplatePathValue(templateObj, segments, filePath) {
  let cursor = templateObj;
  for (const segment of segments) {
    assertSafeKey(segment, filePath);
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, segment)) {
      throw new ConfigMergeError(`模板缺少受管路径 ${segments.join('.')}: ${filePath}`);
    }
    cursor = cursor[segment];
  }
  return structuredClone(cursor);
}

function stripTrailingSeparators(value) {
  if (/^[A-Za-z]:\/+$/.test(value)) return `${value.slice(0, 2)}/`;
  if (/^\/+$/.test(value)) return '/';
  return value.replace(/\/+$/, '');
}

function normalizeSkillEntryPath(rawPath, { homeDir, platform }) {
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  const homePrefix = posixHome.endsWith('/') ? posixHome : `${posixHome}/`;
  let trimmed = rawPath.trim();
  if (trimmed === '~') {
    trimmed = posixHome;
  } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    trimmed = `${homePrefix}${trimmed.slice(2)}`;
  }

  let normalized = toPosixPath(trimmed);
  if (/^[A-Za-z]:\//.test(normalized)) {
    normalized = `${normalized.slice(0, 2)}${path.posix.normalize(normalized.slice(2))}`;
  } else if (normalized.startsWith('//') && !normalized.startsWith('///')) {
    const rest = path.posix.normalize(normalized.slice(2)).replace(/^\/+/, '');
    normalized = `//${rest}`;
  } else {
    normalized = path.posix.normalize(normalized);
  }
  normalized = stripTrailingSeparators(normalized);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function extractRestProps(entry) {
  const rest = Object.create(null);
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'path') continue;
    rest[key] = value;
  }
  return rest;
}

function parseProjectEnvironments(raw, hasKey, filePath) {
  if (!hasKey || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return { entries: [], needsRewrite: true };
  }

  let entries;
  let needsRewrite = false;
  if (typeof raw === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ConfigMergeError(`${PROJECT_ENVIRONMENTS_KEY} 不是合法 JSON: ${filePath}`);
    }
    if (!Array.isArray(parsed)) {
      throw new ConfigMergeError(`${PROJECT_ENVIRONMENTS_KEY} 必须是 JSON 数组: ${filePath}`);
    }
    entries = parsed;
  } else if (Array.isArray(raw)) {
    entries = structuredClone(raw);
    needsRewrite = true;
  } else {
    throw new ConfigMergeError(
      `${PROJECT_ENVIRONMENTS_KEY} 类型无效，预期 JSON 数组字符串或数组: ${filePath}`,
    );
  }

  for (let idx = 0; idx < entries.length; idx += 1) {
    if (!isPlainObject(entries[idx])) {
      throw new ConfigMergeError(`${PROJECT_ENVIRONMENTS_KEY}[${idx}] 必须是对象: ${filePath}`);
    }
  }

  return { entries, needsRewrite };
}

function ensureRequiredListItems(targetItem, fieldName, requiredList, filePath) {
  if (requiredList === undefined) return false;

  const existing = Object.hasOwn(targetItem, fieldName) ? targetItem[fieldName] : undefined;
  if (existing !== undefined && !Array.isArray(existing)) {
    throw new ConfigMergeError(
      `${PROJECT_ENVIRONMENTS_KEY} 条目的 ${fieldName} 必须是数组: ${filePath}`,
    );
  }

  let modified = false;
  let list = existing;
  if (list === undefined) {
    list = [];
    targetItem[fieldName] = list;
    modified = true;
  }

  for (const requiredItem of requiredList) {
    if (!list.some((item) => deepEqual(item, requiredItem))) {
      list.push(structuredClone(requiredItem));
      modified = true;
    }
  }
  return modified;
}

// 纯函数：仅基于 targetObj 计算变更并生成序列化串，不原地修改 targetObj 或 requiredEnvs
function evaluateRequiredProjectEnvironments(targetObj, requiredEnvs, filePath) {
  const hasKey = Object.hasOwn(targetObj, PROJECT_ENVIRONMENTS_KEY);
  const raw = hasKey ? targetObj[PROJECT_ENVIRONMENTS_KEY] : undefined;
  const { entries, needsRewrite: initialNeedsRewrite } = parseProjectEnvironments(raw, hasKey, filePath);
  let needsRewrite = initialNeedsRewrite;

  for (const required of requiredEnvs) {
    if (
      !isPlainObject(required) ||
      typeof required.name !== 'string' ||
      required.name.trim().length === 0 ||
      (required.patterns !== undefined && !Array.isArray(required.patterns)) ||
      (required.inherit !== undefined && !Array.isArray(required.inherit))
    ) {
      throw new ConfigMergeError(`必需项目环境条目定义无效: ${filePath}`);
    }

    const matchingIndices = [];
    for (let idx = 0; idx < entries.length; idx += 1) {
      const item = entries[idx];
      if (Object.hasOwn(item, 'name') && item.name === required.name) {
        matchingIndices.push(idx);
      }
    }

    if (matchingIndices.length === 0) {
      entries.push(structuredClone(required));
      needsRewrite = true;
      continue;
    }

    if (matchingIndices.length >= 2) {
      throw new ConfigMergeError(
        `${PROJECT_ENVIRONMENTS_KEY} 存在重复条目 (${required.name})，请人工合并: ${filePath}`,
      );
    }

    const matchedItem = entries[matchingIndices[0]];
    // 分别执行两个字段的合并，避免 || 短路漏检第二个字段的非法类型
    if (ensureRequiredListItems(matchedItem, 'patterns', required.patterns, filePath)) {
      needsRewrite = true;
    }
    if (ensureRequiredListItems(matchedItem, 'inherit', required.inherit, filePath)) {
      needsRewrite = true;
    }
  }

  return needsRewrite
    ? { changed: true, serialized: JSON.stringify(entries) }
    : { changed: false, serialized: raw };
}

export function parseJsonObject(rawText, filePath) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new ConfigMergeError(`JSON 文件为空或不可解析: ${filePath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ConfigMergeError(`JSON 语法错误，已中止处理: ${filePath}`);
  }
  if (!isPlainObject(parsed)) {
    throw new ConfigMergeError(`JSON 顶层必须是对象: ${filePath}`);
  }
  return parsed;
}

export function serializeJson(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

export function mergeWhitelistedPaths(existingRaw, templateObj, managedPaths, { filePath }) {
  if (!isPlainObject(templateObj)) {
    throw new ConfigMergeError(`模板必须是对象: ${filePath}`);
  }
  if (!Array.isArray(managedPaths)) {
    throw new ConfigMergeError(`受管路径列表必须是数组: ${filePath}`);
  }

  const target = existingRaw === undefined ? {} : parseJsonObject(existingRaw, filePath);
  const changedKeys = [];

  for (const segments of managedPaths) {
    if (!Array.isArray(segments) || segments.length === 0) {
      throw new ConfigMergeError(`受管路径定义无效: ${filePath}`);
    }
    const templateValue = getTemplatePathValue(templateObj, segments, filePath);
    let cursor = target;

    for (let idx = 0; idx < segments.length - 1; idx += 1) {
      const seg = segments[idx];
      if (!Object.hasOwn(cursor, seg) || cursor[seg] === undefined) {
        cursor[seg] = {};
      } else if (!isPlainObject(cursor[seg])) {
        throw new ConfigMergeError(
          `配置路径 ${segments.slice(0, idx + 1).join('.')} 类型冲突，预期对象: ${filePath}`,
        );
      }
      cursor = cursor[seg];
    }

    const leafKey = segments[segments.length - 1];
    const hasExisting = Object.hasOwn(cursor, leafKey);
    if (!hasExisting || !deepEqual(cursor[leafKey], templateValue)) {
      cursor[leafKey] = templateValue;
      changedKeys.push(segments.join('.'));
    }
  }

  return {
    changed: changedKeys.length > 0,
    changedKeys,
    content: serializeJson(target),
  };
}

export function mergeFlatWhitelistedKeys(
  existingRaw,
  templateObj,
  managedKeys,
  { filePath, requiredProjectEnvironments },
) {
  if (!isPlainObject(templateObj)) {
    throw new ConfigMergeError(`模板必须是对象: ${filePath}`);
  }
  if (!Array.isArray(managedKeys)) {
    throw new ConfigMergeError(`受管键列表必须是数组: ${filePath}`);
  }
  if (requiredProjectEnvironments !== undefined && !Array.isArray(requiredProjectEnvironments)) {
    throw new ConfigMergeError(`必需项目环境列表必须是数组: ${filePath}`);
  }
  const hasRequiredEnvs = Array.isArray(requiredProjectEnvironments) && requiredProjectEnvironments.length > 0;
  if (hasRequiredEnvs && managedKeys.includes(PROJECT_ENVIRONMENTS_KEY)) {
    throw new ConfigMergeError(
      `${PROJECT_ENVIRONMENTS_KEY} 不能同时出现在受管键列表中: ${filePath}`,
    );
  }

  const target = existingRaw === undefined ? {} : parseJsonObject(existingRaw, filePath);
  const changedKeys = [];

  for (const key of managedKeys) {
    assertSafeKey(key, filePath);
    if (!Object.hasOwn(templateObj, key)) {
      throw new ConfigMergeError(`模板缺少受管键 ${key}: ${filePath}`);
    }
    const templateValue = structuredClone(templateObj[key]);
    if (!Object.hasOwn(target, key) || !deepEqual(target[key], templateValue)) {
      target[key] = templateValue;
      changedKeys.push(key);
    }
  }

  if (hasRequiredEnvs) {
    const { changed, serialized } = evaluateRequiredProjectEnvironments(
      target,
      requiredProjectEnvironments,
      filePath,
    );
    if (changed) {
      target[PROJECT_ENVIRONMENTS_KEY] = serialized;
      changedKeys.push(PROJECT_ENVIRONMENTS_KEY);
    }
  }

  return {
    changed: changedKeys.length > 0,
    changedKeys,
    content: serializeJson(target),
  };
}

export function mergeNestedKey(existingRaw, containerKey, entryKey, renderedValue, { filePath }) {
  assertSafeKey(entryKey, filePath);
  if (containerKey !== null) {
    assertSafeKey(containerKey, filePath);
  }

  const target = existingRaw === undefined ? {} : parseJsonObject(existingRaw, filePath);
  const nextValue = structuredClone(renderedValue);
  let container = target;

  if (containerKey !== null) {
    if (!Object.hasOwn(target, containerKey) || target[containerKey] === undefined) {
      target[containerKey] = {};
    } else if (!isPlainObject(target[containerKey])) {
      throw new ConfigMergeError(`配置字段 ${containerKey} 类型冲突，预期对象: ${filePath}`);
    }
    container = target[containerKey];
  }

  const keyLabel = containerKey !== null ? `${containerKey}.${entryKey}` : entryKey;
  if (Object.hasOwn(container, entryKey) && deepEqual(container[entryKey], nextValue)) {
    return {
      changed: false,
      changedKeys: [],
      content: serializeJson(target),
    };
  }

  container[entryKey] = nextValue;
  return {
    changed: true,
    changedKeys: [keyLabel],
    content: serializeJson(target),
  };
}

export function mergeSkillsJson(existingRaw, { homeDir, platform, filePath }) {
  const posixHome = stripTrailingSeparators(toPosixPath(homeDir));
  const desiredPath = posixHome.endsWith('/') ? `${posixHome}.agents/skills` : `${posixHome}/.agents/skills`;
  const normalizedDesired = normalizeSkillEntryPath(desiredPath, { homeDir, platform });

  if (existingRaw === undefined) {
    return {
      changed: true,
      changedKeys: ['entries'],
      content: serializeJson({ entries: [{ path: desiredPath }] }),
    };
  }

  const target = parseJsonObject(existingRaw, filePath);
  if (Object.hasOwn(target, 'entries') && !Array.isArray(target.entries)) {
    throw new ConfigMergeError(`skills.json 的 entries 必须是数组: ${filePath}`);
  }

  const entries = Array.isArray(target.entries) ? structuredClone(target.entries) : [];
  const matchingIndices = [];

  for (let idx = 0; idx < entries.length; idx += 1) {
    const item = entries[idx];
    if (!isPlainObject(item) || typeof item.path !== 'string' || item.path.trim().length === 0) {
      throw new ConfigMergeError(`skills.json 的 entries[${idx}] 必须是含非空 path 的对象: ${filePath}`);
    }
    if (normalizeSkillEntryPath(item.path, { homeDir, platform }) === normalizedDesired) {
      matchingIndices.push(idx);
    }
  }

  if (matchingIndices.length === 0) {
    entries.push({ path: desiredPath });
    target.entries = entries;
    return {
      changed: true,
      changedKeys: ['entries'],
      content: serializeJson(target),
    };
  }

  const firstIdx = matchingIndices[0];
  const firstItem = entries[firstIdx];
  const firstRest = extractRestProps(firstItem);

  if (matchingIndices.length === 1) {
    if (firstItem.path === desiredPath) {
      return {
        changed: false,
        changedKeys: [],
        content: serializeJson(target),
      };
    }
    firstItem.path = desiredPath;
    target.entries = entries;
    return {
      changed: true,
      changedKeys: ['entries'],
      content: serializeJson(target),
    };
  }

  const removeSet = new Set();
  for (const dupIdx of matchingIndices.slice(1)) {
    const dupRest = extractRestProps(entries[dupIdx]);
    const hasExtraProps = Object.keys(dupRest).length > 0;
    if (hasExtraProps && !deepEqual(dupRest, firstRest)) {
      throw new ConfigMergeError(
        `skills.json 存在多条指向 ${desiredPath} 且过滤规则互异的重复条目，请人工合并: ${filePath}`,
      );
    }
    removeSet.add(dupIdx);
  }

  firstItem.path = desiredPath;
  target.entries = entries.filter((_, idx) => !removeSet.has(idx));
  return {
    changed: true,
    changedKeys: ['entries'],
    content: serializeJson(target),
  };
}

export function diagnoseWhitelistedDrift(
  existingRaw,
  templateObj,
  spec,
  { filePath, includeRequiredProjectEnvironments = false },
) {
  if (!isPlainObject(templateObj)) {
    throw new ConfigMergeError(`模板必须是对象: ${filePath}`);
  }
  if (!isPlainObject(spec)) {
    throw new ConfigMergeError(`漂移诊断规格必须是对象: ${filePath}`);
  }

  const existing = parseJsonObject(existingRaw, filePath);
  const changedKeys = [];
  const unknownKeys = [];

  if (spec.mode === 'paths') {
    if (!Array.isArray(spec.managedPaths)) {
      throw new ConfigMergeError(`受管路径列表必须是数组: ${filePath}`);
    }
    const managedTopKeys = new Set();
    const managedNestedByTop = new Map();

    for (const segments of spec.managedPaths) {
      if (!Array.isArray(segments) || segments.length === 0) {
        throw new ConfigMergeError(`受管路径定义无效: ${filePath}`);
      }
      managedTopKeys.add(segments[0]);
      if (segments.length >= 2) {
        if (!managedNestedByTop.has(segments[0])) managedNestedByTop.set(segments[0], new Set());
        managedNestedByTop.get(segments[0]).add(segments[1]);
      }

      const templateValue = getTemplatePathValue(templateObj, segments, filePath);
      let cursor = existing;
      let missing = false;

      for (let idx = 0; idx < segments.length - 1; idx += 1) {
        const seg = segments[idx];
        if (!Object.hasOwn(cursor, seg) || cursor[seg] === undefined) {
          missing = true;
          break;
        }
        if (!isPlainObject(cursor[seg])) {
          throw new ConfigMergeError(
            `配置路径 ${segments.slice(0, idx + 1).join('.')} 类型冲突，预期对象: ${filePath}`,
          );
        }
        cursor = cursor[seg];
      }

      const leafKey = segments[segments.length - 1];
      if (missing || !Object.hasOwn(cursor, leafKey) || !deepEqual(cursor[leafKey], templateValue)) {
        changedKeys.push(segments.join('.'));
      }
    }

    const ignoredTop = new Set(spec.ignoredTopKeys ?? []);
    const ignoredNested = spec.ignoredNested ?? {};

    for (const topKey of Object.keys(existing)) {
      if (!managedTopKeys.has(topKey) && !ignoredTop.has(topKey)) {
        unknownKeys.push(topKey);
        continue;
      }
      if (!managedNestedByTop.has(topKey) || !isPlainObject(existing[topKey])) continue;
      const managedChildren = managedNestedByTop.get(topKey);
      const ignoredChildren = new Set(ignoredNested[topKey] ?? []);
      for (const childKey of Object.keys(existing[topKey])) {
        if (!managedChildren.has(childKey) && !ignoredChildren.has(childKey)) {
          unknownKeys.push(`${topKey}.${childKey}`);
        }
      }
    }
  } else if (spec.mode === 'flat') {
    if (!Array.isArray(spec.managedKeys)) {
      throw new ConfigMergeError(`受管键列表必须是数组: ${filePath}`);
    }
    if (includeRequiredProjectEnvironments === true && spec.requiredProjectEnvironments !== undefined) {
      if (!Array.isArray(spec.requiredProjectEnvironments)) {
        throw new ConfigMergeError(`必需项目环境列表必须是数组: ${filePath}`);
      }
      if (
        spec.requiredProjectEnvironments.length > 0 &&
        spec.managedKeys.includes(PROJECT_ENVIRONMENTS_KEY)
      ) {
        throw new ConfigMergeError(
          `${PROJECT_ENVIRONMENTS_KEY} 不能同时出现在受管键列表中: ${filePath}`,
        );
      }
    }
    const managedSet = new Set(spec.managedKeys);
    const excludedSet = new Set(spec.excludedKeys ?? []);

    for (const key of spec.managedKeys) {
      assertSafeKey(key, filePath);
      if (!Object.hasOwn(templateObj, key)) {
        throw new ConfigMergeError(`模板缺少受管键 ${key}: ${filePath}`);
      }
      if (!Object.hasOwn(existing, key) || !deepEqual(existing[key], templateObj[key])) {
        changedKeys.push(key);
      }
    }

    if (
      includeRequiredProjectEnvironments === true &&
      Array.isArray(spec.requiredProjectEnvironments) &&
      spec.requiredProjectEnvironments.length > 0
    ) {
      const { changed } = evaluateRequiredProjectEnvironments(
        existing,
        spec.requiredProjectEnvironments,
        filePath,
      );
      if (changed) {
        changedKeys.push(PROJECT_ENVIRONMENTS_KEY);
      }
    }

    for (const key of Object.keys(existing)) {
      if (!managedSet.has(key) && !excludedSet.has(key)) {
        unknownKeys.push(key);
      }
    }
  } else {
    throw new ConfigMergeError(`未知漂移诊断模式: ${String(spec?.mode)}`);
  }

  return {
    differs: changedKeys.length > 0 || unknownKeys.length > 0,
    changedKeys,
    unknownKeys,
  };
}

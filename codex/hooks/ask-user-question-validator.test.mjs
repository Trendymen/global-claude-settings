import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOK_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'ask-user-question-validator.mjs',
);

function runValidator(payload) {
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `validator exited with ${res.status}: ${res.stderr}`);
  return res.stdout;
}

test('首项缺 (Recommended) 标记时输出校验告警', () => {
  const out = runValidator({
    tool_name: 'request_user_input',
    tool_input: {
      questions: [
        {
          question: '请选择本次采用的同步策略',
          options: [
            {
              label: '方案 A：受控段合并',
              description: '仅更新白名单字段，保留本机其他个人配置，适合老机无损升级。',
            },
            {
              label: '方案 B：整文件覆盖',
              description: '直接覆写整个配置文件，操作最简单但会抹掉本机自定义项。',
            },
          ],
        },
      ],
    },
  });

  const parsed = JSON.parse(out);
  assert.match(parsed.systemMessage, /缺少『（推荐）』标记/);
});

test('option description 少于 15 字时输出校验告警', () => {
  const out = runValidator({
    tool_name: 'functions.request_user_input',
    tool_input: {
      questions: [
        {
          question: '请选择构建目标',
          options: [
            {
              label: '仅本地验证 (Recommended)',
              description: '太短描述',
            },
            {
              label: '完整发布',
              description: '直接打包并上传正式发布渠道，耗时长且不可撤回。',
            },
          ],
        },
      ],
    },
  });

  const parsed = JSON.parse(out);
  assert.match(parsed.systemMessage, /description 过短/);
  assert.match(parsed.systemMessage, /仅本地验证 \(Recommended\)/);
});

test('题面含“哪些”多选语义词时，同步与带 options 异步均输出告警；异步省略 options 放行', () => {
  const syncOut = runValidator({
    tool_name: 'request_user_input',
    tool_input: {
      questions: [
        {
          question: '你想保留哪些旧的钩子脚本？',
          options: [
            {
              label: '全部保留 (Recommended)',
              description: '保留所有现有钩子脚本，避免破坏旧流程，后续再逐步清理。',
            },
            {
              label: '仅保留核心项',
              description: '精简不常用钩子减少启动开销，但需确认无隐式依赖。',
            },
          ],
        },
      ],
    },
  });
  assert.match(JSON.parse(syncOut).systemMessage, /当前不支持 multiSelect/);

  const asyncWithOptions = runValidator({
    tool_name: 'functions.request_user_input_async',
    tool_input: {
      questions: [
        {
          title: '需要开启哪些检查项？',
          options: ['语法检查 (Recommended)', '静态审计'],
        },
      ],
    },
  });
  assert.match(JSON.parse(asyncWithOptions).systemMessage, /选项只支持单选/);

  const asyncFreeText = runValidator({
    tool_name: 'request_user_input_async',
    tool_input: {
      questions: [
        {
          title: '需要开启哪些检查项？',
        },
      ],
    },
  });
  assert.equal(asyncFreeText, '');
});

test('合规调用、空 questions 与非法 JSON 均静默退出', () => {
  const validOut = runValidator({
    tool_name: 'request_user_input',
    tool_input: {
      questions: [
        {
          question: '请选择本次执行方式',
          options: [
            {
              label: '按子代理分段推进 (Recommended)',
              description: '每个任务在干净上下文中实现并独立审查，质量更稳定且易追踪。',
            },
            {
              label: '当前线程顺序实现',
              description: '减少子代理派发开销，但长任务容易积累上下文噪音。',
            },
          ],
        },
      ],
    },
  });
  assert.equal(validOut, '');

  assert.equal(runValidator({ tool_name: 'request_user_input', tool_input: { questions: [] } }), '');
  assert.equal(runValidator(''), '');
  assert.equal(runValidator('{not valid json'), '');
});

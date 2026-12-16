import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseSessionTraceJsonl, computeCacheHitRate, stripAnsiCodes } from '../src/core/session-trace-parser.js';
import { listSessionFilesForCwd, readSessionTraceForCwd } from '../src/core/agent-session-context.js';

function toJsonl(records) {
  return records.map((item) => JSON.stringify(item)).join('\n');
}

describe('session-trace-parser 纯解析引擎', () => {
  it('能剥离 ANSI 序列并精准计算缓存命中率', () => {
    expect(stripAnsiCodes('Read \u001b[38;2;245;245;245m25\u001b[39m lines')).toBe('Read 25 lines');
    expect(computeCacheHitRate(212992, 237743)).toBe(89.6);
    expect(computeCacheHitRate(0, 0)).toBeNull();
  });

  it('准确解析 CodeBuddy JSONL：多步思考、并行工具调用去重计费、缓存命中、系统提醒剥离与 turn-metrics 对齐', () => {
    const sampleJsonl = toJsonl([
      { type: 'ai-title', title: '修复广告位配置' },
      {
        id: 'u1',
        type: 'message',
        role: 'user',
        timestamp: 1700000001000,
        content: [
          { type: 'input_text', text: '<system-reminder data-role="user-context">\nWorkspace roots\n</system-reminder>' },
          { type: 'input_text', text: '请帮我检查广告位配置' }
        ]
      },
      {
        id: 'r1',
        type: 'reasoning',
        timestamp: 1700000002000,
        providerData: {
          conversationRequestId: 'req-1',
          messageId: 'msg-step-1',
          stepSeq: 1,
          requestModelName: 'DeepSeek-V4.1-Flash'
        },
        rawContent: [{ type: 'reasoning_text', text: '先同时读取两个配置文件进行对比。' }]
      },
      // 同一个 messageId 并行发起两次工具调用，计费只应计算一次（credit = 5.5）
      {
        id: 'fc1a',
        type: 'function_call',
        callId: 'call_a',
        name: 'Read',
        arguments: JSON.stringify({ file_path: 'src/a.js' }),
        timestamp: 1700000003000,
        providerData: {
          conversationRequestId: 'req-1',
          messageId: 'msg-step-1',
          stepSeq: 1,
          argumentsDisplayText: 'src/a.js',
          requestModelName: 'DeepSeek-V4.1-Flash',
          rawUsage: {
            prompt_tokens: 100000,
            completion_tokens: 200,
            total_tokens: 100200,
            prompt_cache_hit_tokens: 20000,
            prompt_cache_miss_tokens: 80000,
            completion_thinking_tokens: 50,
            credit: 5.5,
            model_calls: [{ duration_ms: 2100, time_to_first_token_ms: 800, finish_reason: 'tool_calls' }]
          }
        }
      },
      {
        id: 'fc1b',
        type: 'function_call',
        callId: 'call_b',
        name: 'Read',
        arguments: JSON.stringify({ file_path: 'src/b.js' }),
        timestamp: 1700000003010,
        providerData: {
          conversationRequestId: 'req-1',
          messageId: 'msg-step-1',
          stepSeq: 1,
          argumentsDisplayText: 'src/b.js',
          requestModelName: 'DeepSeek-V4.1-Flash',
          rawUsage: {
            prompt_tokens: 100000,
            completion_tokens: 200,
            total_tokens: 100200,
            prompt_cache_hit_tokens: 20000,
            prompt_cache_miss_tokens: 80000,
            completion_thinking_tokens: 50,
            credit: 5.5
          }
        }
      },
      {
        id: 'fcr1a',
        type: 'function_call_result',
        callId: 'call_a',
        name: 'Read',
        status: 'completed',
        providerData: {
          toolResult: {
            title: 'Read \u001b[38;2;245;245;245m12\u001b[39m lines',
            content: 'export const slotA = "p1";'
          }
        }
      },
      {
        id: 'fcr1b',
        type: 'function_call_result',
        callId: 'call_b',
        name: 'Read',
        status: 'completed',
        providerData: {
          toolResult: {
            title: 'Read 8 lines',
            content: 'export const slotB = "p2";'
          }
        }
      },
      {
        id: 'r2',
        type: 'reasoning',
        timestamp: 1700000006000,
        providerData: {
          conversationRequestId: 'req-1',
          messageId: 'msg-step-2',
          stepSeq: 2,
          requestModelName: 'DeepSeek-V4.1-Flash'
        },
        rawContent: [{ type: 'reasoning_text', text: '两个文件均已确认，可以回复结论。' }]
      },
      // CodeBuddy 真实日志中 turn-metrics 会略早于最终 assistant message 写入
      {
        id: 'tm1',
        type: 'turn-metrics',
        timestamp: 1700000008000,
        durationMs: 7200,
        tokenDelta: 100200,
        _meta: { baggage: 'codebuddy.conversation_request_id=req-1' }
      },
      {
        id: 'a1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        timestamp: 1700000008050,
        content: [{ type: 'output_text', text: '已完成检查，**两个广告位均正常**。' }],
        providerData: {
          conversationRequestId: 'req-1',
          messageId: 'msg-step-2',
          stepSeq: 2,
          requestModelName: 'DeepSeek-V4.1-Flash',
          rawUsage: {
            prompt_tokens: 102000,
            completion_tokens: 300,
            total_tokens: 102300,
            prompt_cache_hit_tokens: 92000,
            prompt_cache_miss_tokens: 10000,
            completion_thinking_tokens: 120,
            credit: 0.85,
            model_calls: [{ duration_ms: 1900, time_to_first_token_ms: 600, finish_reason: 'stop' }]
          }
        }
      },
      // 伪 user 系统消息应当被过滤，不产生多余轮次
      {
        id: 'u_sys',
        type: 'message',
        role: 'user',
        timestamp: 1700000009000,
        content: [{ type: 'input_text', text: '<command-name>/gateway</command-name>' }]
      },
      // 第 2 轮正在执行中（尚无 assistant reply）
      {
        id: 'u2',
        type: 'message',
        role: 'user',
        timestamp: 1700000010000,
        content: [{ type: 'input_text', text: '继续运行单测' }]
      },
      {
        id: 'r3',
        type: 'reasoning',
        timestamp: 1700000011000,
        providerData: {
          conversationRequestId: 'req-2',
          messageId: 'msg-step-3',
          stepSeq: 3,
          requestModelName: 'DeepSeek-V4.1-Flash'
        },
        rawContent: [{ type: 'reasoning_text', text: '准备执行 npm test。' }]
      }
    ]);

    const parsed = parseSessionTraceJsonl(sampleJsonl);
    expect(parsed.provider).toBe('codebuddy');
    expect(parsed.title).toBe('修复广告位配置');
    expect(parsed.turns).toHaveLength(2);

    const turn1 = parsed.turns[0];
    expect(turn1.userPrompt).toBe('请帮我检查广告位配置');
    expect(turn1.assistantReply).toBe('已完成检查，**两个广告位均正常**。');
    expect(turn1.status).toBe('completed');
    expect(turn1.durationMs).toBe(7200);
    expect(turn1.steps).toHaveLength(2);
    expect(turn1.steps[0].toolCalls).toHaveLength(2);
    expect(turn1.steps[0].toolCalls[0].resultTitle).toBe('Read 12 lines');
    // 并行工具调用去重：5.5 + 0.85 = 6.35（而不是 5.5 + 5.5 + 0.85）
    expect(turn1.metrics.credit).toBe(6.35);
    expect(turn1.metrics.modelCallCount).toBe(2);
    expect(turn1.metrics.inputTokens).toBe(202000);
    expect(turn1.metrics.cacheHitTokens).toBe(112000);
    expect(turn1.metrics.cacheHitRate).toBe(55.4);
    expect(turn1.metrics.thinkingTokens).toBe(170);

    const turn2 = parsed.turns[1];
    expect(turn2.userPrompt).toBe('继续运行单测');
    expect(turn2.status).toBe('running');
    expect(turn2.steps[0].reasoning).toContain('npm test');

    expect(parsed.summary.credit).toBe(6.35);
    expect(parsed.summary.latestContextTokens).toBe(102300);
    expect(parsed.summary.turns).toBe(2);
  });

  it('兼容 Claude Code JSONL 格式（thinking + tool_use + tool_result + cache usage）', () => {
    const claudeJsonl = toJsonl([
      {
        type: 'user',
        timestamp: '2026-12-16T10:00:00.000Z',
        message: { role: 'user', content: '解释一下登录逻辑' }
      },
      {
        type: 'assistant',
        timestamp: '2026-12-16T10:00:03.000Z',
        message: {
          id: 'msg_c1',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'thinking', thinking: '先读取 auth.js。' },
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/auth.js' } }
          ],
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 9000,
            cache_creation_input_tokens: 0,
            output_tokens: 150
          }
        }
      },
      {
        type: 'user',
        timestamp: '2026-12-16T10:00:04.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'function login() {}' }]
        }
      },
      {
        type: 'assistant',
        timestamp: '2026-12-16T10:00:06.000Z',
        message: {
          id: 'msg_c2',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '登录逻辑位于 src/auth.js。' }],
          usage: {
            input_tokens: 500,
            cache_read_input_tokens: 9500,
            cache_creation_input_tokens: 0,
            output_tokens: 80
          }
        }
      }
    ]);

    const parsed = parseSessionTraceJsonl(claudeJsonl);
    expect(parsed.provider).toBe('claude');
    expect(parsed.turns).toHaveLength(1);
    expect(parsed.turns[0].status).toBe('completed');
    expect(parsed.turns[0].steps[0].reasoning).toBe('先读取 auth.js。');
    expect(parsed.turns[0].steps[0].toolCalls[0].resultOutput).toBe('function login() {}');
    // 输入总 token = (1000+9000) + (500+9500) = 20000，缓存命中 = 18500 -> 92.5%
    expect(parsed.turns[0].metrics.inputTokens).toBe(20000);
    expect(parsed.turns[0].metrics.cacheHitRate).toBe(92.5);
    expect(parsed.turns[0].metrics.hasCredit).toBe(false);
  });
});

describe('agent-session-context 多会话发现与 Trace 读取', () => {
  let tempRoot;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-trace-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('支持列出同目录多个会话并按 sessionId 切换读取', () => {
    const fakeProjectsRoot = path.join(tempRoot, 'cb-projects');
    const projectDir = path.join(fakeProjectsRoot, 'd-workspace-demo-app');
    fs.mkdirSync(projectDir, { recursive: true });

    const olderFile = path.join(projectDir, 'sess-old.jsonl');
    const newerFile = path.join(projectDir, 'sess-new.jsonl');

    fs.writeFileSync(
      olderFile,
      toJsonl([
        { type: 'ai-title', title: '旧会话标题' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧问题' }] },
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: '旧回答' }],
          providerData: {
            conversationRequestId: 'old-req',
            messageId: 'old-msg',
            rawUsage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, credit: 0.1 }
          }
        }
      ]),
      'utf8'
    );
    fs.writeFileSync(
      newerFile,
      toJsonl([
        { type: 'ai-title', title: '新会话标题' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '新问题' }] },
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: '新回答' }],
          providerData: {
            conversationRequestId: 'new-req',
            messageId: 'new-msg',
            rawUsage: { prompt_tokens: 2000, completion_tokens: 80, total_tokens: 2080, credit: 0.42 }
          }
        }
      ]),
      'utf8'
    );
    // 明确设置 mtime 先后顺序
    const olderTime = new Date(Date.now() - 60_000);
    const newerTime = new Date(Date.now());
    fs.utimesSync(olderFile, olderTime, olderTime);
    fs.utimesSync(newerFile, newerTime, newerTime);

    const candidateRoots = [{ provider: 'codebuddy', root: fakeProjectsRoot }];
    const cwd = 'D:\\workspace\\demo-app';

    const list = listSessionFilesForCwd(cwd, { candidateRoots });
    expect(list).toHaveLength(2);
    expect(list[0].sessionId).toBe('sess-new');
    expect(list[0].title).toBe('新会话标题');

    // 默认读最新会话
    const latestRes = readSessionTraceForCwd(cwd, { candidateRoots });
    expect(latestRes.available).toBe(true);
    expect(latestRes.sessionId).toBe('sess-new');
    expect(latestRes.trace.summary.credit).toBe(0.42);
    expect(latestRes.sessions).toHaveLength(2);

    // 指定切回旧会话
    const oldRes = readSessionTraceForCwd(cwd, { sessionId: 'sess-old', candidateRoots });
    expect(oldRes.available).toBe(true);
    expect(oldRes.sessionId).toBe('sess-old');
    expect(oldRes.trace.turns[0].assistantReply).toBe('旧回答');
    expect(oldRes.trace.summary.credit).toBe(0.1);
  });

  it('无对应目录或无 JSONL 文件时平滑返回 available=false', () => {
    const candidateRoots = [{ provider: 'codebuddy', root: path.join(tempRoot, 'empty') }];
    const res = readSessionTraceForCwd('D:\\nonexistent\\repo', { candidateRoots });
    expect(res.available).toBe(false);
    expect(res.trace).toBeNull();
    expect(res.sessions).toEqual([]);
  });
});

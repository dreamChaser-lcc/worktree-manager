import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseSessionTraceJsonl,
  summarizeSessionUsageJsonl,
  computeCacheHitRate,
  stripAnsiCodes
} from '../src/core/session-trace-parser.js';
import {
  listSessionFilesForCwd,
  readSessionContextForCwd,
  readSessionTraceForCwd,
  readTerminalSessionBinding,
  readUsageSummaryForDirectories,
  resolveContextWarningLevel
} from '../src/core/agent-session-context.js';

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
    expect(turn1.activitySummary).toBe('读 2 文件');
    expect(turn1.activities.some((a) => a.kind === 'tool' && a.verb === '读取' && a.target === 'a.js')).toBe(true);
  });

  it('CodeBuddy teammate 子 Agent 多轮复用同一 conversationRequestId 时，每轮步骤归属各自轮次不倒流回 #1', () => {
    const sharedReqId = 'req-teammate-shared-1';
    const jsonl = toJsonl([
      {
        id: 'u1',
        type: 'message',
        role: 'user',
        timestamp: 1700001000000,
        providerData: { conversationRequestId: sharedReqId },
        content: [{ type: 'input_text', text: '<teammate-message summary="初始任务">任务一</teammate-message>' }]
      },
      {
        id: 'r1',
        type: 'reasoning',
        timestamp: 1700001001000,
        providerData: { conversationRequestId: sharedReqId, messageId: 'm1', stepSeq: 1 },
        rawContent: [{ type: 'reasoning_text', text: '第1轮思考' }]
      },
      {
        id: 'u2',
        type: 'message',
        role: 'user',
        timestamp: 1700001010000,
        providerData: { conversationRequestId: sharedReqId },
        content: [{ type: 'input_text', text: '<teammate-message summary="补充口径">任务二</teammate-message>' }]
      },
      {
        id: 'r2',
        type: 'reasoning',
        timestamp: 1700001011000,
        providerData: { conversationRequestId: sharedReqId, messageId: 'm2', stepSeq: 2 },
        rawContent: [{ type: 'reasoning_text', text: '第2轮思考' }]
      },
      {
        id: 'u3',
        type: 'message',
        role: 'user',
        timestamp: 1700001020000,
        providerData: { conversationRequestId: sharedReqId },
        content: [{ type: 'input_text', text: '<teammate-message summary="同步确认">任务三</teammate-message>' }]
      },
      {
        id: 'r3',
        type: 'reasoning',
        timestamp: 1700001021000,
        providerData: { conversationRequestId: sharedReqId, messageId: 'm3', stepSeq: 3 },
        rawContent: [{ type: 'reasoning_text', text: '第3轮思考' }]
      }
    ]);

    const parsed = parseSessionTraceJsonl(jsonl, { provider: 'codebuddy', sessionId: 'agent-team-1' });
    expect(parsed.turns).toHaveLength(3);
    expect(parsed.turns[0].steps).toHaveLength(1);
    expect(parsed.turns[0].steps[0].reasoning).toContain('第1轮思考');
    expect(parsed.turns[1].steps).toHaveLength(1);
    expect(parsed.turns[1].steps[0].reasoning).toContain('第2轮思考');
    expect(parsed.turns[2].steps).toHaveLength(1);
    expect(parsed.turns[2].steps[0].reasoning).toContain('第3轮思考');
  });

  it('轮次中途输出过渡 assistant 文本后若继续推理或调工具，应保持 running 而非提前打勾完成', () => {
    const reqId = 'req-mid-reply-1';
    const jsonl = toJsonl([
      {
        id: 'u1',
        type: 'message',
        role: 'user',
        timestamp: 1700002000000,
        providerData: { conversationRequestId: reqId },
        content: [{ type: 'input_text', text: '请修改组件并验证' }]
      },
      {
        id: 'a-mid',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        timestamp: 1700002005000,
        providerData: { conversationRequestId: reqId, messageId: 'm1', stepSeq: 1 },
        content: [{ type: 'output_text', text: '我先读取 useSocketMsg.js 核对广播逻辑。' }]
      },
      {
        id: 'fc-after-mid',
        type: 'function_call',
        callId: 'call_read_after_mid',
        name: 'Read',
        arguments: JSON.stringify({ file_path: 'src/hooks/useSocketMsg.js' }),
        timestamp: 1700002010000,
        providerData: { conversationRequestId: reqId, messageId: 'm2', stepSeq: 2 }
      }
    ]);

    const runningParsed = parseSessionTraceJsonl(jsonl, { provider: 'codebuddy', sessionId: 'agent-mid-1' });
    expect(runningParsed.turns).toHaveLength(1);
    expect(runningParsed.turns[0].status).toBe('running');

    // 工具返回且输出最终回复（不再有后续工具）后，状态变为 completed
    const completedJsonl =
      jsonl +
      '\n' +
      toJsonl([
        {
          id: 'fr-after-mid',
          type: 'function_call_result',
          callId: 'call_read_after_mid',
          name: 'Read',
          status: 'completed',
          timestamp: 1700002012000,
          output: { type: 'text', text: 'ok' }
        },
        {
          id: 'a-final',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          timestamp: 1700002015000,
          providerData: { conversationRequestId: reqId, messageId: 'm3', stepSeq: 3 },
          content: [{ type: 'output_text', text: '全部修改完成。' }]
        }
      ]);
    const completedParsed = parseSessionTraceJsonl(completedJsonl, { provider: 'codebuddy', sessionId: 'agent-mid-1' });
    expect(completedParsed.turns[0].status).toBe('completed');
  });

  it('能完整解析 Codex CLI rollout-*.jsonl 的思考链路、工具调用、Token 与上下文窗口', () => {
    const codexJsonl = toJsonl([
      {
        timestamp: '2026-12-23T03:40:06.490Z',
        type: 'session_meta',
        payload: { id: 'codex-sess-1', cwd: 'D:\\ws\\codex-demo' }
      },
      {
        timestamp: '2026-12-23T03:40:06.620Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '# AGENTS.md instructions\n忽略这段系统注入' }]
        }
      },
      {
        timestamp: '2026-12-23T03:40:07.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '帮我检查接口定义' }]
        }
      },
      {
        timestamp: '2026-12-23T03:40:08.000Z',
        type: 'response_item',
        payload: {
          type: 'magpie_reasoning',
          summary: [{ type: 'summary_text', text: '先查找接口文件' }]
        }
      },
      {
        timestamp: '2026-12-23T03:40:09.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          call_id: 'call_codex_1',
          name: 'shell_command',
          arguments: JSON.stringify({ command: 'ls src/api' })
        }
      },
      {
        timestamp: '2026-12-23T03:40:09.500Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_codex_1',
          output: 'user.js\norder.js'
        }
      },
      {
        timestamp: '2026-12-23T03:40:10.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: '接口定义已检查完成。' }]
        }
      },
      {
        timestamp: '2026-12-23T03:40:10.100Z',
        type: 'token_usage_record',
        payload: {
          response_id: 'resp_1',
          model: 'gpt-6.3-astra',
          usage: {
            input_tokens: 10000,
            cached_input_tokens: 4000,
            output_tokens: 120,
            reasoning_output_tokens: 50,
            total_tokens: 10120
          }
        }
      },
      {
        timestamp: '2026-12-23T03:40:10.200Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { model_context_window: 875900 }
        }
      },
      {
        timestamp: '2026-12-23T03:40:10.300Z',
        type: 'event_msg',
        payload: { type: 'task_complete', duration_ms: 3300 }
      }
    ]);

    const parsed = parseSessionTraceJsonl(codexJsonl, { provider: 'codex', sessionId: 'codex-sess-1' });
    expect(parsed.provider).toBe('codex');
    expect(parsed.model).toBe('gpt-6.3-astra');
    expect(parsed.modelContextWindow).toBe(875900);
    expect(parsed.turns).toHaveLength(1);
    expect(parsed.turns[0].userPrompt).toBe('帮我检查接口定义');
    expect(parsed.turns[0].assistantReply).toBe('接口定义已检查完成。');
    expect(parsed.turns[0].status).toBe('completed');
    expect(parsed.turns[0].durationMs).toBe(3300);
    expect(parsed.summary.totalTokens).toBe(10120);
    expect(parsed.summary.cacheHitRate).toBe(40);
  });

  it('能精准跳过 Codex 子代理 fork_context 内嵌的父会话历史（含前序子代理消息），仅保留自身轮次与用量', () => {
    const codexSubJsonl = toJsonl([
      {
        timestamp: '2026-12-23T07:52:34.000Z',
        type: 'session_meta',
        payload: {
          id: 'codex-sub-tester',
          cwd: 'D:\\ws\\codex-demo',
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: 'codex-parent-1',
                agent_path: '/root/flowkit_tester',
                agent_nickname: 'Tester'
              }
            }
          }
        }
      },
      // L1: fork_context 内嵌的父会话 session_meta 及完整父历史
      {
        timestamp: '2026-12-23T07:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'codex-parent-1', cwd: 'D:\\ws\\codex-demo' }
      },
      {
        timestamp: '2026-12-23T07:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '父会话第1轮：请立即读取需求文档' }]
        }
      },
      {
        timestamp: '2026-12-23T07:05:00.000Z',
        type: 'response_item',
        payload: {
          type: 'agent_message',
          sender: '/root',
          recipient: '/root/flowkit_analyst',
          content: [{ type: 'input_text', text: 'Header\nPayload:\n父历史中派给其他子代理的旧消息' }]
        }
      },
      {
        timestamp: '2026-12-23T07:10:00.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'codex-parent-1',
          response_id: 'resp_parent_1',
          model: 'gpt-6.1-sol',
          usage: { input_tokens: 999999, cached_input_tokens: 0, output_tokens: 500, total_tokens: 1000499 }
        }
      },
      {
        timestamp: '2026-12-23T07:52:33.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: '父会话回复：我会进入 P5，由独立测试角色生成用例。' }]
        }
      },
      // 以下才是 flowkit_tester 自身真正的开始
      {
        timestamp: '2026-12-23T07:52:35.000Z',
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          thread_id: 'codex-sub-tester',
          thread_settings: { model: 'vz/gpt-6.1-sol' }
        }
      },
      {
        timestamp: '2026-12-23T07:52:36.000Z',
        type: 'response_item',
        payload: {
          type: 'agent_message',
          sender: '/root',
          recipient: '/root/flowkit_tester',
          content: [{ type: 'input_text', text: 'Sender: /root\nPayload:\n你是本会话首次且唯一 flowkit-tester，执行 P5。' }]
        }
      },
      {
        timestamp: '2026-12-23T07:53:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          phase: 'final_answer',
          content: [{ type: 'output_text', text: 'COMPLETED。两份测试产物已落盘。' }]
        }
      },
      {
        timestamp: '2026-12-23T07:53:01.000Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'codex-sub-tester',
          response_id: 'resp_sub_1',
          model: 'vz/gpt-6.1-sol',
          usage: { input_tokens: 20000, cached_input_tokens: 15000, output_tokens: 300, total_tokens: 20300 }
        }
      }
    ]);

    const parsed = parseSessionTraceJsonl(codexSubJsonl, { provider: 'codex' });
    expect(parsed.isSubAgent).toBe(true);
    expect(parsed.agentName).toBe('flowkit-tester');
    expect(parsed.turns).toHaveLength(1);
    expect(parsed.turns[0].userPrompt).toBe('你是本会话首次且唯一 flowkit-tester，执行 P5。');
    expect(parsed.turns[0].assistantReply).toBe('COMPLETED。两份测试产物已落盘。');
    expect(parsed.summary.totalTokens).toBe(20300);

    const usage = summarizeSessionUsageJsonl(codexSubJsonl, { provider: 'codex' });
    expect(usage.isSubAgent).toBe(true);
    expect(usage.agentName).toBe('flowkit-tester');
    expect(usage.turns).toBe(1);
    expect(usage.title).toBe('你是本会话首次且唯一 flowkit-tester，执行 P5。');
    expect(usage.summary.totalTokens).toBe(20300);
  });

  it('能透视展开 CodeBuddy PTC/REPL 子工具（ptc-execution）并精准计算 Edit 增删行数与语义动作摘要', () => {
    const ptcJsonl = toJsonl([
      {
        id: 'u1',
        type: 'message',
        role: 'user',
        timestamp: 1700000100000,
        content: [{ type: 'input_text', text: '读取配置并修改一行' }]
      },
      {
        id: 'r1',
        type: 'reasoning',
        timestamp: 1700000101000,
        providerData: { conversationRequestId: 'req-ptc', messageId: 'm-ptc-1', stepSeq: 1 },
        rawContent: [{ type: 'reasoning_text', text: '先通过 PTC 并行读文件并修改配置。' }]
      },
      {
        id: 'fc-repl',
        type: 'function_call',
        callId: 'call_repl_1',
        name: 'REPL',
        arguments: JSON.stringify({
          description: '并行读取并更新规则',
          code: 'await Read({ file_path: "a/flowkit-tester.md" }); await Edit(...);'
        }),
        timestamp: 1700000102000,
        providerData: {
          conversationRequestId: 'req-ptc',
          messageId: 'm-ptc-1',
          stepSeq: 1,
          rawUsage: { prompt_tokens: 50000, completion_tokens: 100, total_tokens: 50100, credit: 0.45, model_calls: [{ duration_ms: 2500 }] }
        }
      },
      {
        type: 'ptc-execution',
        event: 'tool/call',
        timestamp: 1700000102100,
        replOrigin: { containerToolCallId: 'call_repl_1', sequence: 0, codeMode: 'ptc' },
        data: {
          callId: 'sub_read_1',
          name: 'Read',
          requestedAt: 1700000102100,
          input: { state: 'available', value: { file_path: 'D:/repo/ai-tools/flowkit-tester.md', offset: 20, limit: 56 } }
        }
      },
      {
        type: 'ptc-execution',
        event: 'tool/result',
        timestamp: 1700000102600,
        replOrigin: { containerToolCallId: 'call_repl_1', sequence: 0, codeMode: 'ptc' },
        data: {
          callId: 'sub_read_1',
          name: 'Read',
          status: 'succeeded',
          output: { state: 'available', value: { content: 'line1\nline2\nline3' } }
        }
      },
      {
        type: 'ptc-execution',
        event: 'tool/call',
        timestamp: 1700000102700,
        replOrigin: { containerToolCallId: 'call_repl_1', sequence: 1, codeMode: 'ptc' },
        data: {
          callId: 'sub_edit_1',
          name: 'Edit',
          requestedAt: 1700000102700,
          input: {
            state: 'available',
            value: {
              file_path: 'D:/repo/ai-tools/verification.md',
              old_string: 'lineA\nlineB',
              new_string: 'lineA\nlineB\nlineC'
            }
          }
        }
      },
      {
        type: 'ptc-execution',
        event: 'tool/result',
        timestamp: 1700000103000,
        replOrigin: { containerToolCallId: 'call_repl_1', sequence: 1, codeMode: 'ptc' },
        data: {
          callId: 'sub_edit_1',
          name: 'Edit',
          status: 'succeeded',
          output: { state: 'available', value: { content: 'OK' } }
        }
      },
      {
        id: 'fcr-repl',
        type: 'function_call_result',
        callId: 'call_repl_1',
        name: 'REPL',
        status: 'completed',
        output: 'done'
      },
      {
        id: 'a-ptc',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        timestamp: 1700000105000,
        content: [{ type: 'output_text', text: '已更新完成。' }],
        providerData: { conversationRequestId: 'req-ptc', messageId: 'm-ptc-2', stepSeq: 2 }
      }
    ]);

    const parsed = parseSessionTraceJsonl(ptcJsonl);
    expect(parsed.turns).toHaveLength(1);
    const turn = parsed.turns[0];
    // REPL 内部 2 个子工具应被透视提升为真实 toolCalls，同时原 REPL 编排代码保存在 replContainers
    expect(turn.steps[0].toolCalls).toHaveLength(2);
    expect(turn.steps[0].replContainers).toHaveLength(1);
    expect(turn.steps[0].replContainers[0].description).toBe('并行读取并更新规则');

    const readTc = turn.steps[0].toolCalls[0];
    expect(readTc.name).toBe('Read');
    expect(readTc.isPtcChild).toBe(true);
    expect(readTc.durationMs).toBe(500);
    expect(readTc.display.verb).toBe('读取');
    expect(readTc.display.target).toBe('flowkit-tester.md');
    expect(readTc.display.detail).toBe('#L20-75');

    const editTc = turn.steps[0].toolCalls[1];
    expect(editTc.display.verb).toBe('修改');
    expect(editTc.display.target).toBe('verification.md');
    expect(editTc.display.addedLines).toBe(1);
    expect(editTc.display.removedLines).toBe(0);

    expect(turn.activitySummary).toBe('读 1 文件 · 改 1 文件');
    expect(turn.activities.map((a) => `${a.verb}:${a.target}`)).toEqual([
      '思考:',
      '读取:flowkit-tester.md',
      '修改:verification.md'
    ]);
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

  it('能自动扫描挂载 subagents/agent-*.jsonl，精确回填行内 subagentRef、计算主/子合并总积分并支持按需拉取子链路', () => {
    const fakeProjectsRoot = path.join(tempRoot, 'cb-sub-projects');
    const projDir = path.join(fakeProjectsRoot, 'd-workspace-sub-demo');
    const subDir = path.join(projDir, 'sess-main-1', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });

    const mainFile = path.join(projDir, 'sess-main-1.jsonl');
    const subFile = path.join(subDir, 'agent-sub-001.jsonl');

    fs.writeFileSync(
      mainFile,
      toJsonl([
        { type: 'ai-title', title: '带子 Agent 的需求开发' },
        {
          id: 'u1',
          type: 'message',
          role: 'user',
          timestamp: 1700001000000,
          content: [{ type: 'input_text', text: '帮我调研并出方案' }]
        },
        {
          id: 'fc-repl',
          type: 'function_call',
          callId: 'call_repl_sub',
          name: 'REPL',
          arguments: JSON.stringify({ description: '派发调研子 Agent' }),
          timestamp: 1700001001000,
          providerData: {
            conversationRequestId: 'req-main-1',
            messageId: 'msg-main-1',
            stepSeq: 1,
            requestModelName: 'DeepSeek-V4.1-Flash',
            rawUsage: {
              prompt_tokens: 20000,
              completion_tokens: 400,
              total_tokens: 20400,
              prompt_cache_hit_tokens: 15000,
              prompt_cache_miss_tokens: 5000,
              credit: 1.5
            }
          }
        },
        {
          type: 'ptc-execution',
          event: 'tool/call',
          timestamp: 1700001001200,
          source: { conversationRequestId: 'req-main-1', modelMessageId: 'msg-main-1' },
          replOrigin: { containerToolCallId: 'call_repl_sub', sequence: 0, codeMode: 'ptc' },
          data: {
            callId: 'call_agent_1',
            name: 'Agent',
            requestedAt: 1700001001200,
            input: {
              state: 'available',
              value: {
                subagent_type: 'flowkit-analyst',
                description: '深度调研需求代码',
                prompt: '请调研代码并写入 plan.md'
              }
            }
          }
        },
        {
          type: 'credit-usage',
          timestamp: 1700001005000,
          providerData: {
            source: 'sub_agent',
            messageId: 'msg-main-1',
            memberName: 'flowkit-analyst',
            memberSessionId: 'agent-sub-001',
            credit: 4.2
          }
        },
        {
          type: 'ptc-execution',
          event: 'tool/result',
          timestamp: 1700001010000,
          source: { conversationRequestId: 'req-main-1', modelMessageId: 'msg-main-1' },
          replOrigin: { containerToolCallId: 'call_repl_sub', sequence: 0, codeMode: 'ptc' },
          data: {
            callId: 'call_agent_1',
            name: 'Agent',
            status: 'succeeded',
            output: { state: 'available', value: { content: '方案已落盘。\n\n[Agent ID: agent-sub-001]' } }
          }
        },
        {
          id: 'a1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          timestamp: 1700001012000,
          content: [{ type: 'output_text', text: '已生成技术方案，请确认。' }],
          providerData: {
            conversationRequestId: 'req-main-1',
            messageId: 'msg-main-2',
            stepSeq: 2,
            requestModelName: 'DeepSeek-V4.1-Flash',
            rawUsage: {
              prompt_tokens: 22000,
              completion_tokens: 200,
              total_tokens: 22200,
              prompt_cache_hit_tokens: 20000,
              prompt_cache_miss_tokens: 2000,
              credit: 0.5
            }
          }
        }
      ]),
      'utf8'
    );

    fs.writeFileSync(
      subFile,
      toJsonl([
        {
          id: 'su1',
          type: 'message',
          role: 'user',
          timestamp: 1700001001500,
          content: [{ type: 'input_text', text: '请调研代码并写入 plan.md' }],
          providerData: { rootRequestId: 'req-main-1', agent: 'flowkit-analyst' }
        },
        {
          type: 'session-meta',
          storeId: 'agent-sub-001',
          timestamp: 1700001001600
        },
        {
          id: 'sr1',
          type: 'reasoning',
          timestamp: 1700001002000,
          providerData: {
            conversationRequestId: 'sub-req-1',
            messageId: 'sub-msg-1',
            stepSeq: 1,
            requestModelName: 'DeepSeek-V4-Pro',
            agent: 'flowkit-analyst',
            isSubAgent: true
          },
          rawContent: [{ type: 'reasoning_text', text: '先读取 Goods.vue 分析按钮逻辑。' }]
        },
        {
          id: 'sfc1',
          type: 'function_call',
          callId: 'sub_read_goods',
          name: 'Read',
          arguments: JSON.stringify({ file_path: 'D:/repo/src/Goods.vue', offset: 1, limit: 80 }),
          timestamp: 1700001003000,
          providerData: {
            conversationRequestId: 'sub-req-1',
            messageId: 'sub-msg-1',
            stepSeq: 1,
            requestModelName: 'DeepSeek-V4-Pro',
            agent: 'flowkit-analyst',
            isSubAgent: true,
            rawUsage: {
              prompt_tokens: 50000,
              completion_tokens: 600,
              total_tokens: 50600,
              prompt_cache_hit_tokens: 45000,
              prompt_cache_miss_tokens: 5000,
              credit: 4.2
            }
          }
        },
        {
          id: 'sfr1',
          type: 'function_call_result',
          callId: 'sub_read_goods',
          name: 'Read',
          status: 'completed',
          timestamp: 1700001004000,
          output: { type: 'text', text: '<template>...</template>' }
        },
        {
          id: 'sa1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          timestamp: 1700001009000,
          content: [{ type: 'output_text', text: '已完成调研并落盘 plan.md。' }],
          providerData: {
            conversationRequestId: 'sub-req-1',
            messageId: 'sub-msg-2',
            stepSeq: 2,
            requestModelName: 'DeepSeek-V4-Pro',
            agent: 'flowkit-analyst',
            isSubAgent: true,
            rawUsage: {
              prompt_tokens: 55000,
              completion_tokens: 500,
              total_tokens: 55500,
              prompt_cache_hit_tokens: 50000,
              prompt_cache_miss_tokens: 5000,
              credit: 1.8
            }
          }
        }
      ]),
      'utf8'
    );

    const candidateRoots = [{ provider: 'codebuddy', root: fakeProjectsRoot }];
    const cwd = 'D:\\workspace\\sub-demo';

    const mainRes = readSessionTraceForCwd(cwd, { candidateRoots });
    expect(mainRes.available).toBe(true);
    expect(mainRes.trace.subagents).toHaveLength(1);
    expect(mainRes.trace.subagents[0].subagentId).toBe('agent-sub-001');
    expect(mainRes.trace.subagents[0].agentName).toBe('flowkit-analyst');
    expect(mainRes.trace.subagents[0].summary.credit).toBe(6);

    // 合并计费：主 2.0 + 子 6.0 = 8.0
    expect(mainRes.trace.combinedSummary.main.credit).toBe(2);
    expect(mainRes.trace.combinedSummary.subagents.credit).toBe(6);
    expect(mainRes.trace.combinedSummary.total.credit).toBe(8);

    // 主会话 Agent 动作行自动回填 subagentRef
    const agentAct = mainRes.trace.turns[0].activities.find((a) => a.category === 'agent');
    expect(agentAct).toBeTruthy();
    expect(agentAct.subagentId).toBe('agent-sub-001');
    expect(agentAct.subagentRef.agentName).toBe('flowkit-analyst');
    expect(agentAct.subagentRef.credit).toBe(6);
    expect(agentAct.subagentRef.previewActivities.some((p) => p.target === 'Goods.vue')).toBe(true);

    // 按需拉取指定子 Agent 完整链路
    const subRes = readSessionTraceForCwd(cwd, {
      sessionId: 'sess-main-1',
      subagentId: 'agent-sub-001',
      candidateRoots
    });
    expect(subRes.activeSubagent).toBeTruthy();
    expect(subRes.activeSubagent.agentName).toBe('flowkit-analyst');
    expect(subRes.activeSubagent.trace.turns).toHaveLength(1);
    expect(subRes.activeSubagent.trace.turns[0].steps).toHaveLength(2);
    expect(subRes.activeSubagent.trace.summary.credit).toBe(6);
  });

  it('无对应目录或无 JSONL 文件时平滑返回 available=false', () => {
    const candidateRoots = [{ provider: 'codebuddy', root: path.join(tempRoot, 'empty') }];
    const res = readSessionTraceForCwd('D:\\nonexistent\\repo', { candidateRoots });
    expect(res.available).toBe(false);
    expect(res.trace).toBeNull();
    expect(res.sessions).toEqual([]);
  });

  it('resolveContextWarningLevel 有真实 token 占比时不因历史轮数多而误报爆红', () => {
    expect(
      resolveContextWarningLevel({ usedTokens: 161000, maxTokens: 1000000, percent: 16, turns: 40 })
    ).toBe('normal');
    expect(
      resolveContextWarningLevel({ usedTokens: 650000, maxTokens: 1000000, percent: 65, turns: 40 })
    ).toBe('warning');
    expect(
      resolveContextWarningLevel({ usedTokens: 880000, maxTokens: 1000000, percent: 88, turns: 5 })
    ).toBe('danger');
    // 无真实 token 时才回退按轮数估算
    expect(resolveContextWarningLevel({ usedTokens: 0, maxTokens: 1000000, percent: 0, turns: 26 })).toBe('danger');
    expect(resolveContextWarningLevel({ usedTokens: 0, maxTokens: 1000000, percent: 0, turns: 16 })).toBe('warning');
  });

  it('readUsageSummaryForDirectories 能按需求多目录聚合全部会话与子 Agent，并按模型拆分积分与 Token', () => {
    const fakeRoot = path.join(tempRoot, 'cb-usage-projects');
    const dirA = path.join(fakeRoot, 'd-ws-req1-frontend');
    const subDirA = path.join(dirA, 'sess-a', 'subagents');
    fs.mkdirSync(subDirA, { recursive: true });

    fs.writeFileSync(
      path.join(dirA, 'sess-a.jsonl'),
      toJsonl([
        { type: 'ai-title', title: '需求 A 主开发' },
        { id: 'u1', type: 'message', role: 'user', timestamp: 1700002000000, content: [{ type: 'input_text', text: '开始开发' }] },
        {
          id: 'a1',
          type: 'message',
          role: 'assistant',
          timestamp: 1700002005000,
          content: [{ type: 'output_text', text: '好的' }],
          providerData: {
            conversationRequestId: 'req-a1',
            messageId: 'msg-a1',
            requestModelName: 'DeepSeek-V4.1-Flash',
            rawUsage: {
              prompt_tokens: 100000,
              completion_tokens: 2000,
              total_tokens: 102000,
              prompt_cache_hit_tokens: 80000,
              prompt_cache_miss_tokens: 20000,
              credit: 10
            }
          }
        }
      ]),
      'utf8'
    );

    fs.writeFileSync(
      path.join(subDirA, 'agent-sub-a.jsonl'),
      toJsonl([
        {
          id: 'su1',
          type: 'message',
          role: 'user',
          timestamp: 1700002001000,
          content: [{ type: 'input_text', text: '调研源码' }],
          providerData: { agent: 'flowkit-analyst' }
        },
        { type: 'session-meta', storeId: 'agent-sub-a' },
        {
          id: 'sa1',
          type: 'message',
          role: 'assistant',
          timestamp: 1700002004000,
          content: [{ type: 'output_text', text: '调研完成' }],
          providerData: {
            conversationRequestId: 'sub-req-a1',
            messageId: 'sub-msg-a1',
            requestModelName: 'DeepSeek-V4-Pro',
            agent: 'flowkit-analyst',
            isSubAgent: true,
            rawUsage: {
              prompt_tokens: 50000,
              completion_tokens: 1000,
              total_tokens: 51000,
              prompt_cache_hit_tokens: 40000,
              prompt_cache_miss_tokens: 10000,
              credit: 30
            }
          }
        }
      ]),
      'utf8'
    );

    const res = readUsageSummaryForDirectories(
      [
        { label: 'frontend', path: 'D:\\ws\\req1\\frontend', isRoot: false },
        { label: '需求工作区', path: 'D:\\ws\\req1', isRoot: true }
      ],
      { candidateRoots: [{ provider: 'codebuddy', root: fakeRoot }] }
    );

    // 去重后只算 1 个主会话 + 1 个子 Agent，且优先归属具体子项目 frontend
    expect(res.summary.sessionCount).toBe(1);
    expect(res.summary.subagentCount).toBe(1);
    expect(res.summary.total.credit).toBe(40);
    expect(res.summary.main.credit).toBe(10);
    expect(res.summary.subagents.credit).toBe(30);
    expect(res.summary.total.totalTokens).toBe(153000);
    expect(res.summary.total.cacheHitRate).toBe(80);

    // 模型按积分降序：DeepSeek-V4-Pro (30, 75%) > DeepSeek-V4.1-Flash (10, 25%)
    expect(res.models).toHaveLength(2);
    expect(res.models[0].model).toBe('DeepSeek-V4-Pro');
    expect(res.models[0].credit).toBe(30);
    expect(res.models[0].creditSharePercent).toBe(75);
    expect(res.models[1].model).toBe('DeepSeek-V4.1-Flash');
    expect(res.models[1].creditSharePercent).toBe(25);

    expect(res.sessions[0].projectLabel).toBe('frontend');
    expect(res.sessions[0].mainModels).toHaveLength(1);
    expect(res.sessions[0].mainModels[0].model).toBe('DeepSeek-V4.1-Flash');
    expect(res.sessions[0].mainModels[0].credit).toBe(10);
    expect(res.sessions[0].subagents).toHaveLength(1);
    expect(res.sessions[0].subagents[0].agentName).toBe('flowkit-analyst');
  });

  it('同目录多终端通过 terminalAddress 绑定文件精准隔离会话，且未绑定旧终端自动避开已被占用会话', () => {
    const localTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtm-multi-term-'));
    try {
      const fakeRoot = path.join(localTmpDir, 'projects-multi-term');
      const statusDir = path.join(localTmpDir, 'herdr-status');
      const projDir = path.join(fakeRoot, 'd-ws-req-multi-app');
      fs.mkdirSync(projDir, { recursive: true });
      fs.mkdirSync(statusDir, { recursive: true });

      const sessOldPath = path.join(projDir, 'sess-old-15.jsonl');
      const sessNewPath = path.join(projDir, 'sess-new-2.jsonl');

      fs.writeFileSync(
        sessOldPath,
        toJsonl([
          { type: 'ai-title', title: '正式接口对接任务' },
          { type: 'message', role: 'user', timestamp: 1700001000000, content: [{ type: 'input_text', text: '旧会话提问' }] },
          {
            type: 'message',
            role: 'assistant',
            timestamp: 1700001001000,
            content: [{ type: 'output_text', text: '旧会话回复' }],
            usage: { input_tokens: 80000, output_tokens: 500, total_tokens: 80500 }
          }
        ]),
        'utf8'
      );
      fs.writeFileSync(
        sessNewPath,
        toJsonl([
          { type: 'ai-title', title: '关于叮咚鸡的话题' },
          { type: 'message', role: 'user', timestamp: 1700002000000, content: [{ type: 'input_text', text: '叮咚鸡' }] },
          {
            type: 'message',
            role: 'assistant',
            timestamp: 1700002001000,
            content: [{ type: 'output_text', text: '叮咚鸡回复' }],
            usage: { input_tokens: 20000, output_tokens: 200, total_tokens: 20200 }
          }
        ]),
        'utf8'
      );
      // 让 sess-new-2 的 mtime 严格晚于 sess-old-15
      const nowSec = Date.now() / 1000;
      fs.utimesSync(sessOldPath, nowSec - 60, nowSec - 60);
      fs.utimesSync(sessNewPath, nowSec, nowSec);

      // 模拟 hook 写入 t5y 绑定到 sess-new-2
      fs.writeFileSync(
        path.join(statusDir, 't5y.meta.json'),
        JSON.stringify({ terminalId: 't5y', sessionId: 'sess-new-2', transcriptPath: sessNewPath, cwd: 'D:\\ws\\req-multi\\app' }),
        'utf8'
      );

      const bindingY = readTerminalSessionBinding('t5y', { statusDir });
      expect(bindingY?.sessionId).toBe('sess-new-2');

      // t5y 精准命中 sess-new-2
      const traceY = readSessionTraceForCwd('D:\\ws\\req-multi\\app', {
        terminalAddress: 't5y',
        candidateRoots: [{ provider: 'codebuddy', root: fakeRoot }],
        statusDir
      });
      expect(traceY.sessionContext?.sessionId).toBe('sess-new-2');
      expect(traceY.trace?.turns[0]?.userPrompt).toBe('叮咚鸡');

      // 即使 t5x 尚未触发新 hook，通过 excludeSessionIds 避开 t5y 占用的 sess-new-2，仍可正确回到 sess-old-15
      const ctxXFallback = readSessionContextForCwd('D:\\ws\\req-multi\\app', {
        terminalAddress: 't5x',
        excludeSessionIds: new Set(['sess-new-2']),
        candidateRoots: [{ provider: 'codebuddy', root: fakeRoot }],
        statusDir
      });
      expect(ctxXFallback?.sessionId).toBe('sess-old-15');
      expect(ctxXFallback?.title).toBe('正式接口对接任务');

      // t5x 写入自己的 meta.json 后，更是直接 100% 精准锁定 sess-old-15
      fs.writeFileSync(
        path.join(statusDir, 't5x.meta.json'),
        JSON.stringify({ terminalId: 't5x', sessionId: 'sess-old-15', transcriptPath: sessOldPath, cwd: 'D:\\ws\\req-multi\\app' }),
        'utf8'
      );
      const traceX = readSessionTraceForCwd('D:\\ws\\req-multi\\app', {
        terminalAddress: 't5x',
        candidateRoots: [{ provider: 'codebuddy', root: fakeRoot }],
        statusDir
      });
      expect(traceX.sessionContext?.sessionId).toBe('sess-old-15');
      expect(traceX.trace?.turns[0]?.userPrompt).toBe('旧会话提问');
    } finally {
      fs.rmSync(localTmpDir, { recursive: true, force: true });
    }
  });

  it('无积分场景下 readUsageSummaryForDirectories 能精准汇总净新消耗（未命中+输出）、主/子缓存明细及模型净消耗占比', () => {
    const localTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtm-codex-net-usage-'));
    try {
      const codexRoot = path.join(localTmpDir, 'codex-sessions');
      const dayDir = path.join(codexRoot, '2026', '12', '23');
      fs.mkdirSync(dayDir, { recursive: true });
      const targetCwd = 'D:\\ws\\codex-net-demo\\app';

      // 主会话：input=100k, cached=80k (miss=20k), output=2k -> net=22k
      fs.writeFileSync(
        path.join(dayDir, 'rollout-2026-12-23T10-00-00-11111111-1111-1111-1111-111111111111.jsonl'),
        toJsonl([
          { timestamp: '2026-12-23T02:00:00Z', type: 'session_meta', payload: { id: '11111111-1111-1111-1111-111111111111', cwd: targetCwd } },
          { timestamp: '2026-12-23T02:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '主会话需求任务' }] } },
          {
            timestamp: '2026-12-23T02:00:05Z',
            type: 'token_usage_record',
            payload: {
              thread_id: '11111111-1111-1111-1111-111111111111',
              response_id: 'resp_main_1',
              model: 'vz/gpt-6.1-sol',
              usage: { input_tokens: 100000, cached_input_tokens: 80000, output_tokens: 2000, reasoning_output_tokens: 500, total_tokens: 102000 }
            }
          }
        ]),
        'utf8'
      );

      // 子代理：input=200k, cached=150k (miss=50k), output=5k -> net=55k
      fs.writeFileSync(
        path.join(dayDir, 'rollout-2026-12-23T10-01-00-22222222-2222-2222-2222-222222222222.jsonl'),
        toJsonl([
          {
            timestamp: '2026-12-23T02:01:00Z',
            type: 'session_meta',
            payload: {
              id: '22222222-2222-2222-2222-222222222222',
              cwd: targetCwd,
              source: { subagent: { thread_spawn: { parent_thread_id: '11111111-1111-1111-1111-111111111111', agent_path: '/root/flowkit_tester' } } }
            }
          },
          {
            timestamp: '2026-12-23T02:01:02Z',
            type: 'response_item',
            payload: { type: 'agent_message', sender: '/root', recipient: '/root/flowkit_tester', content: [{ type: 'input_text', text: 'Payload:\n执行测试' }] }
          },
          {
            timestamp: '2026-12-23T02:01:10Z',
            type: 'token_usage_record',
            payload: {
              thread_id: '22222222-2222-2222-2222-222222222222',
              response_id: 'resp_sub_1',
              model: 'vz/gpt-6.2-astra',
              usage: { input_tokens: 200000, cached_input_tokens: 150000, output_tokens: 5000, reasoning_output_tokens: 1000, total_tokens: 205000 }
            }
          }
        ]),
        'utf8'
      );

      const summary = readUsageSummaryForDirectories([{ label: 'app', path: targetCwd }], {
        candidateRoots: [{ provider: 'codex', root: codexRoot }]
      });

      expect(summary.summary.total.hasCredit).toBe(false);
      expect(summary.summary.total.netTokens).toBe(77000);
      expect(summary.summary.main.netTokens).toBe(22000);
      expect(summary.summary.main.cacheHitTokens).toBe(80000);
      expect(summary.summary.main.cacheMissTokens).toBe(20000);
      expect(summary.summary.subagents.netTokens).toBe(55000);
      expect(summary.summary.subagents.cacheHitTokens).toBe(150000);
      expect(summary.summary.subagents.cacheMissTokens).toBe(50000);

      expect(summary.models).toHaveLength(2);
      // 按净新消耗降序：gpt-6.2-astra (55k) 排在 gpt-6.1-sol (22k) 前面
      expect(summary.models[0].model).toBe('vz/gpt-6.2-astra');
      expect(summary.models[0].netTokens).toBe(55000);
      expect(summary.models[0].subagentNetTokens).toBe(55000);
      expect(summary.models[0].netTokenSharePercent).toBeCloseTo(71.4, 1);
      expect(summary.models[1].model).toBe('vz/gpt-6.1-sol');
      expect(summary.models[1].mainNetTokens).toBe(22000);
      expect(summary.models[1].netTokenSharePercent).toBeCloseTo(28.6, 1);

      // 同时验证主链路 combinedSummary.main 包含完整缓存与输出字段
      const traceRes = readSessionTraceForCwd(targetCwd, {
        preferredProvider: 'codex',
        candidateRoots: [{ provider: 'codex', root: codexRoot }]
      });
      expect(traceRes.trace?.combinedSummary?.main?.cacheMissTokens).toBe(20000);
      expect(traceRes.trace?.combinedSummary?.main?.outputTokens).toBe(2000);
      expect(traceRes.trace?.combinedSummary?.subagents?.cacheMissTokens).toBe(50000);
    } finally {
      fs.rmSync(localTmpDir, { recursive: true, force: true });
    }
  });

  it('CodeBuddy（Interrupted by user / isPartialAborted）与 Codex（turn_aborted）被中断的轮次应识别为 interrupted 而非 running', () => {
    const cbInterrupted = toJsonl([
      {
        type: 'message',
        role: 'user',
        timestamp: 1700003000000,
        content: [{ type: 'input_text', text: 'Q1 是 Q2 同意' }],
        providerData: { conversationRequestId: 'req-abort-1', agent: 'cli' }
      },
      {
        type: 'reasoning',
        timestamp: 1700003002000,
        content: [{ type: 'input_text', text: '正在思考...' }],
        providerData: {
          conversationRequestId: 'req-abort-1',
          messageId: 'm-abort-1',
          stepSeq: 1,
          isPartialAborted: true
        }
      },
      {
        type: 'message',
        role: 'assistant',
        timestamp: 1700003003100,
        content: [{ type: 'output_text', text: 'Interrupted by user' }],
        providerData: {
          conversationRequestId: 'req-abort-1',
          skipRun: true,
          error: { message: 'Interrupted by user', isRetryable: false }
        }
      }
    ]);
    const parsedCb = parseSessionTraceJsonl(cbInterrupted, { provider: 'codebuddy', sessionId: 's-abort-cb' });
    expect(parsedCb.turns).toHaveLength(1);
    expect(parsedCb.turns[0].status).toBe('interrupted');
    expect(parsedCb.turns[0].assistantReply).toBe('Interrupted by user');

    const codexInterrupted = toJsonl([
      { timestamp: '2026-12-25T03:23:48Z', type: 'session_meta', payload: { id: 'cx-abort-1', cwd: 'D:\\ws\\demo' } },
      {
        timestamp: '2026-12-25T03:23:49Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '跑个长命令' }] }
      },
      {
        timestamp: '2026-12-25T03:23:51Z',
        type: 'event_msg',
        payload: { type: 'turn_aborted', reason: 'interrupted' }
      }
    ]);
    const parsedCx = parseSessionTraceJsonl(codexInterrupted, { provider: 'codex', sessionId: 'cx-abort-1' });
    expect(parsedCx.turns).toHaveLength(1);
    expect(parsedCx.turns[0].status).toBe('interrupted');
    expect(parsedCx.turns[0].assistantReply).toBe('Interrupted by user');
  });

  it('能剥离 <teammate-message> XML 标签美化标题，并将 [Framework Auto-Notification] 标记为自动折叠系统通知', () => {
    const teamJsonl = toJsonl([
      {
        type: 'message',
        role: 'user',
        timestamp: 1700004000000,
        content: [
          {
            type: 'input_text',
            text: '<teammate-message teammate_id="flowkit-implementer-1" summary="F1~F4 代码实现完成">\n改动 14 个文件完成\n</teammate-message>'
          }
        ]
      },
      {
        type: 'message',
        role: 'assistant',
        timestamp: 1700004002000,
        content: [{ type: 'output_text', text: 'P3 开发已完成，请确认是否进入 P4。' }]
      },
      {
        type: 'turn-metrics',
        timestamp: 1700004002100,
        durationMs: 2100
      },
      {
        type: 'message',
        role: 'user',
        timestamp: 1700004005000,
        content: [
          {
            type: 'input_text',
            text: '<teammate-message teammate_id="system" summary="flowkit-implementer-1 completed: 按方案实现 F1~F4 代码">\n[Framework Auto-Notification]\nTeammate "flowkit-implementer-1" completed successfully.\n</teammate-message>'
          }
        ]
      },
      {
        type: 'message',
        role: 'assistant',
        timestamp: 1700004007000,
        content: [{ type: 'output_text', text: '代码实现已完成并已汇报，等待你确认。' }]
      },
      {
        type: 'turn-metrics',
        timestamp: 1700004007100,
        durationMs: 2100
      }
    ]);

    const parsed = parseSessionTraceJsonl(teamJsonl, { provider: 'codebuddy', sessionId: 's-team-1' });
    expect(parsed.turns).toHaveLength(2);
    expect(parsed.turns[0].turnKind).toBe('subagent-report');
    expect(parsed.turns[0].senderLabel).toBe('@flowkit-implementer-1 汇报');
    expect(parsed.turns[0].autoCollapse).toBe(false);
    expect(parsed.turns[0].userPrompt).toBe('F1~F4 代码实现完成');

    expect(parsed.turns[1].turnKind).toBe('system-notification');
    expect(parsed.turns[1].senderLabel).toBe('系统通知');
    expect(parsed.turns[1].autoCollapse).toBe(true);
    expect(parsed.turns[1].userPrompt).toBe('flowkit-implementer-1 completed: 按方案实现 F1~F4 代码');
  });
});

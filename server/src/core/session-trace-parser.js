/**
 * 零外部依赖的 Agent 会话 JSONL 思考链路与消耗解析引擎。
 *
 * 设计约束：
 * - 纯 ECMAScript，不依赖 Node.js 内置模块（fs/path/os），可同时被 Web 后端与 Herdr App Mod 直接导入使用。
 * - 支持 CodeBuddy CLI（~/.codebuddy/projects/*.jsonl）与 Claude Code（~/.claude/projects/*.jsonl）。
 * - 精准按 messageId 去重统计每步（Step）、每轮（Turn）与整段会话（Summary）的积分（credit）、
 *   Token（输入/输出/思考）、缓存命中率（hit/miss/write）与耗时。
 */

const ANSI_ESCAPE_REGEX = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const MAX_TOOL_OUTPUT_CHARS = 12_000;
const MAX_TOOL_ARGS_CHARS = 6_000;

/** 剥离 ANSI 终端控制序列 */
export function stripAnsiCodes(rawText) {
  return String(rawText || '').replace(ANSI_ESCAPE_REGEX, '');
}

/** 规范化数字（非有限数归零） */
function toSafeNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/** 四舍五入保留小数位 */
function roundDecimal(value, digits = 2) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** digits;
  return Math.round(num * factor) / factor;
}

/** 截断超长文本，避免超大单文件输出拖慢渲染 */
function truncateText(rawText, maxChars) {
  const text = String(rawText || '');
  if (text.length <= maxChars) {
    return { text, truncated: false, totalChars: text.length };
  }
  return {
    text: text.slice(0, maxChars),
    truncated: true,
    totalChars: text.length
  };
}

/** 计算缓存命中率（0 ~ 100 的一位小数；无输入时返回 null） */
export function computeCacheHitRate(cacheHitTokens, inputTokens) {
  const hit = toSafeNumber(cacheHitTokens);
  const totalIn = toSafeNumber(inputTokens);
  if (totalIn <= 0) return null;
  const clamped = Math.min(totalIn, hit);
  return roundDecimal((clamped / totalIn) * 100, 1);
}

/** 从多样化的 content 结构（字符串/对象/数组）中提取纯文本 */
function extractPlainTextFromContent(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (!item) continue;
      if (typeof item === 'string') {
        parts.push(item);
      } else if (typeof item.text === 'string') {
        parts.push(item.text);
      } else if (typeof item.thinking === 'string') {
        parts.push(item.thinking);
      } else if (typeof item.content === 'string') {
        parts.push(item.content);
      }
    }
    return parts.join('\n').trim();
  }
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.thinking === 'string') return content.thinking;
    if (typeof content.content === 'string') return content.content;
  }
  return '';
}

/** 移除内嵌的系统提醒 XML 块（例如首条 user 消息里附带的 workspace user-context） */
function stripEmbeddedSystemBlocks(rawText) {
  return String(rawText || '')
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<ide_opened_file\b[^>]*>[\s\S]*?<\/ide_opened_file>/gi, '')
    .replace(/<ide_selection\b[^>]*>[\s\S]*?<\/ide_selection>/gi, '')
    .trim();
}

/** 专门从 user content 中提取真实用户指令（剔除数组里夹带的系统提醒块） */
function extractUserPromptText(content) {
  if (!content) return '';
  if (typeof content === 'string') {
    return isSyntheticUserPrompt(content) ? '' : stripEmbeddedSystemBlocks(content);
  }
  if (Array.isArray(content)) {
    const keptParts = [];
    for (const item of content) {
      if (!item) continue;
      const raw =
        typeof item === 'string'
          ? item
          : typeof item.text === 'string'
            ? item.text
            : typeof item.content === 'string'
              ? item.content
              : '';
      const cleaned = stripEmbeddedSystemBlocks(raw);
      if (cleaned && !isSyntheticUserPrompt(cleaned)) {
        keptParts.push(cleaned);
      }
    }
    return keptParts.join('\n').trim();
  }
  if (typeof content === 'object') {
    const raw =
      typeof content.text === 'string'
        ? content.text
        : typeof content.content === 'string'
          ? content.content
          : '';
    const cleaned = stripEmbeddedSystemBlocks(raw);
    return cleaned && !isSyntheticUserPrompt(cleaned) ? cleaned : '';
  }
  return '';
}

/** 判断是否为 CLI 自动注入的系统/命令伪 user 消息（不应作为用户对话轮次展示） */
function isSyntheticUserPrompt(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  if (
    /^<(?:system-reminder|command-name|command-message|local-command-stdout|local-command-caveat|task-notification|ide_opened_file|ide_selection)\b/i.test(
      trimmed
    )
  ) {
    return true;
  }
  return false;
}

/** 从 baggage 字符串中提取 codebuddy.conversation_request_id */
function extractRequestIdFromMeta(record) {
  const baggage = record?._meta?.baggage;
  if (typeof baggage !== 'string' || !baggage) return '';
  const match = baggage.match(/codebuddy\.conversation_request_id=([^,\s]+)/);
  return match ? match[1] : '';
}

/** 提取单步调用的精准消耗信息（兼容 CodeBuddy rawUsage 与 Claude usage） */
function extractStepUsage(record) {
  if (!record || typeof record !== 'object') return null;
  const providerData = record.providerData && typeof record.providerData === 'object' ? record.providerData : null;
  const rawUsage = providerData?.rawUsage && typeof providerData.rawUsage === 'object' ? providerData.rawUsage : null;
  const msgUsage = record.message?.usage && typeof record.message.usage === 'object' ? record.message.usage : null;
  const pdUsage = providerData?.usage && typeof providerData.usage === 'object' ? providerData.usage : null;

  if (!rawUsage && !msgUsage && !pdUsage) return null;

  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let thinkingTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let cacheWriteTokens = 0;
  let credit = 0;
  let hasCredit = false;
  let durationMs = 0;
  let ttftMs = 0;
  let finishReason = '';

  if (rawUsage) {
    inputTokens = toSafeNumber(rawUsage.prompt_tokens || msgUsage?.input_tokens);
    outputTokens = toSafeNumber(rawUsage.completion_tokens || msgUsage?.output_tokens);
    totalTokens = toSafeNumber(rawUsage.total_tokens) || inputTokens + outputTokens;
    thinkingTokens = toSafeNumber(
      rawUsage.completion_thinking_tokens || rawUsage.completion_tokens_details?.reasoning_tokens
    );
    cacheHitTokens = toSafeNumber(
      rawUsage.prompt_cache_hit_tokens ||
        rawUsage.prompt_tokens_details?.cached_tokens ||
        rawUsage.cache_read_input_tokens ||
        msgUsage?.cache_read_input_tokens
    );
    cacheWriteTokens = toSafeNumber(
      rawUsage.prompt_cache_write_tokens ||
        rawUsage.cache_creation_input_tokens ||
        msgUsage?.cache_creation_input_tokens
    );
    const explicitMiss = toSafeNumber(rawUsage.prompt_cache_miss_tokens);
    cacheMissTokens = explicitMiss > 0 ? explicitMiss : Math.max(0, inputTokens - cacheHitTokens);

    if (typeof rawUsage.credit === 'number' && Number.isFinite(rawUsage.credit)) {
      credit = rawUsage.credit;
      hasCredit = true;
    }

    if (Array.isArray(rawUsage.model_calls) && rawUsage.model_calls.length > 0) {
      for (const callItem of rawUsage.model_calls) {
        durationMs += toSafeNumber(callItem?.duration_ms);
        if (!ttftMs && toSafeNumber(callItem?.time_to_first_token_ms) > 0) {
          ttftMs = toSafeNumber(callItem.time_to_first_token_ms);
        }
        if (callItem?.finish_reason) {
          finishReason = String(callItem.finish_reason);
        }
      }
    }
  } else if (msgUsage) {
    const rawIn = toSafeNumber(msgUsage.input_tokens);
    const cacheRead = toSafeNumber(msgUsage.cache_read_input_tokens);
    const cacheCreate = toSafeNumber(msgUsage.cache_creation_input_tokens);
    outputTokens = toSafeNumber(msgUsage.output_tokens);
    const explicitTotal = toSafeNumber(msgUsage.total_tokens);
    if (explicitTotal > 0) {
      // CodeBuddy 风格：input_tokens 已包含 cache_read
      inputTokens = rawIn;
      totalTokens = explicitTotal;
    } else {
      // Claude Code 风格：input_tokens 为未命中部分，总输入 = rawIn + cacheRead + cacheCreate
      inputTokens = rawIn + cacheRead + cacheCreate;
      totalTokens = inputTokens + outputTokens;
    }
    cacheHitTokens = cacheRead;
    cacheWriteTokens = cacheCreate;
    cacheMissTokens = Math.max(0, inputTokens - cacheHitTokens);
  } else if (pdUsage) {
    inputTokens = toSafeNumber(pdUsage.inputTokens);
    outputTokens = toSafeNumber(pdUsage.outputTokens);
    totalTokens = toSafeNumber(pdUsage.totalTokens) || inputTokens + outputTokens;
    cacheHitTokens = toSafeNumber(pdUsage.inputTokensDetails?.[0]?.cached_tokens);
    thinkingTokens = toSafeNumber(pdUsage.outputTokensDetails?.[0]?.reasoning_tokens);
    cacheMissTokens = Math.max(0, inputTokens - cacheHitTokens);
  }

  if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0 && !hasCredit) {
    return null;
  }

  const model =
    (typeof providerData?.requestModelName === 'string' && providerData.requestModelName.trim()) ||
    (typeof providerData?.model === 'string' && providerData.model.trim()) ||
    (typeof record.message?.model === 'string' && record.message.model.trim()) ||
    (typeof record.model === 'string' && record.model.trim()) ||
    '';

  const modelId =
    (typeof providerData?.requestModelId === 'string' && providerData.requestModelId.trim()) ||
    (typeof providerData?.model === 'string' && providerData.model.trim()) ||
    (typeof record.message?.model === 'string' && record.message.model.trim()) ||
    model;

  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    totalTokens,
    cacheHitTokens,
    cacheMissTokens,
    cacheWriteTokens,
    cacheHitRate: computeCacheHitRate(cacheHitTokens, inputTokens),
    credit: roundDecimal(credit, 4),
    hasCredit,
    durationMs,
    ttftMs,
    finishReason,
    model,
    modelId
  };
}

/** 为工具调用生成简洁的一行参数摘要 */
function buildToolArgumentsSummary(toolName, rawArgs, displayArgs) {
  const cleanedDisplay = stripAnsiCodes(displayArgs || '').trim();
  if (cleanedDisplay) {
    return cleanedDisplay.length > 160 ? `${cleanedDisplay.slice(0, 160)}…` : cleanedDisplay;
  }
  if (!rawArgs) return '';
  let parsedObj = null;
  if (typeof rawArgs === 'object') {
    parsedObj = rawArgs;
  } else if (typeof rawArgs === 'string') {
    try {
      parsedObj = JSON.parse(rawArgs);
    } catch {
      const compact = rawArgs.replace(/\s+/g, ' ').trim();
      return compact.length > 140 ? `${compact.slice(0, 140)}…` : compact;
    }
  }
  if (!parsedObj || typeof parsedObj !== 'object') return '';
  const priorityKeys = [
    'file_path',
    'path',
    'command',
    'pattern',
    'query',
    'url',
    'description',
    'taskId',
    'target_file',
    'glob'
  ];
  for (const key of priorityKeys) {
    if (typeof parsedObj[key] === 'string' && parsedObj[key].trim()) {
      const val = parsedObj[key].replace(/\s+/g, ' ').trim();
      return val.length > 160 ? `${val.slice(0, 160)}…` : val;
    }
  }
  const fallback = JSON.stringify(parsedObj);
  return fallback.length > 140 ? `${fallback.slice(0, 140)}…` : fallback;
}

/** 格式化工具参数为易读字符串 */
function formatToolArgumentsDetail(rawArgs) {
  if (!rawArgs) return '';
  if (typeof rawArgs === 'string') {
    try {
      return truncateText(JSON.stringify(JSON.parse(rawArgs), null, 2), MAX_TOOL_ARGS_CHARS).text;
    } catch {
      return truncateText(rawArgs, MAX_TOOL_ARGS_CHARS).text;
    }
  }
  try {
    return truncateText(JSON.stringify(rawArgs, null, 2), MAX_TOOL_ARGS_CHARS).text;
  } catch {
    return truncateText(String(rawArgs), MAX_TOOL_ARGS_CHARS).text;
  }
}

/** 从工具返回记录提取标题与正文 */
function extractToolResultContent(record) {
  const toolResult = record?.providerData?.toolResult;
  const title = stripAnsiCodes(toolResult?.title || '').trim();
  let rawText = '';
  if (typeof toolResult?.content === 'string' && toolResult.content.trim()) {
    rawText = toolResult.content;
  } else if (typeof record?.output === 'string') {
    rawText = record.output;
  } else if (record?.output && typeof record.output === 'object') {
    rawText = extractPlainTextFromContent(record.output) || JSON.stringify(record.output, null, 2);
  }
  const cleaned = stripAnsiCodes(rawText);
  const truncated = truncateText(cleaned, MAX_TOOL_OUTPUT_CHARS);
  return {
    title,
    output: truncated.text,
    outputTruncated: truncated.truncated,
    outputTotalChars: truncated.totalChars,
    status: String(record?.status || 'completed')
  };
}

/** 解析单轮内聚合消耗（按 step 去重） */
function aggregateMetricsFromSteps(steps) {
  let inputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let totalTokens = 0;
  let cacheHitTokens = 0;
  let cacheMissTokens = 0;
  let cacheWriteTokens = 0;
  let credit = 0;
  let hasCredit = false;
  let modelCallCount = 0;
  let modelDurationMs = 0;
  let contextTokens = 0;
  let model = '';
  let modelId = '';

  const countedStepKeys = new Set();

  for (const step of steps) {
    if (!step.usage) continue;
    const dedupKey = step.dedupKey || step.id;
    if (countedStepKeys.has(dedupKey)) continue;
    countedStepKeys.add(dedupKey);

    const u = step.usage;
    modelCallCount += 1;
    inputTokens += u.inputTokens;
    outputTokens += u.outputTokens;
    thinkingTokens += u.thinkingTokens;
    totalTokens += u.totalTokens;
    cacheHitTokens += u.cacheHitTokens;
    cacheMissTokens += u.cacheMissTokens;
    cacheWriteTokens += u.cacheWriteTokens;
    modelDurationMs += u.durationMs;
    if (u.totalTokens > 0) {
      contextTokens = u.totalTokens;
    }
    if (u.hasCredit) {
      credit += u.credit;
      hasCredit = true;
    }
    if (u.model) model = u.model;
    if (u.modelId) modelId = u.modelId;
  }

  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    totalTokens,
    contextTokens,
    cacheHitTokens,
    cacheMissTokens,
    cacheWriteTokens,
    cacheHitRate: computeCacheHitRate(cacheHitTokens, inputTokens),
    credit: roundDecimal(credit, 4),
    hasCredit,
    modelCallCount,
    modelDurationMs,
    model,
    modelId
  };
}

/** 创建空轮次结构 */
function createEmptyTurn(index, timestamp) {
  return {
    turnIndex: index,
    id: `turn-${index}`,
    requestId: '',
    startedAt: timestamp || 0,
    endedAt: timestamp || 0,
    userPrompt: '',
    assistantReply: '',
    steps: [],
    stepMap: new Map(),
    durationMs: 0,
    tokenDelta: 0,
    status: 'running',
    _hasTurnMetrics: false
  };
}

/** 获取或创建轮次内的 Step（按 messageId / stepSeq 合并同一次模型调用的思考、工具和消耗） */
function ensureStepInTurn(turn, stepKey, meta = {}) {
  let step = turn.stepMap.get(stepKey);
  if (!step) {
    step = {
      id: stepKey,
      dedupKey: stepKey,
      stepSeq: meta.stepSeq || turn.steps.length + 1,
      timestamp: meta.timestamp || 0,
      model: meta.model || '',
      reasoning: '',
      toolCalls: [],
      assistantText: '',
      usage: null
    };
    turn.stepMap.set(stepKey, step);
    turn.steps.push(step);
  } else {
    if (meta.stepSeq && !step.stepSeq) step.stepSeq = meta.stepSeq;
    if (meta.model && !step.model) step.model = meta.model;
    if (meta.timestamp && (!step.timestamp || meta.timestamp < step.timestamp)) {
      step.timestamp = meta.timestamp;
    }
  }
  return step;
}

/**
 * 解析整段会话 JSONL 文本，返回结构化的思考链路与三层消耗统计。
 *
 * @param {string} jsonlText - 会话 JSONL 原始文本
 * @param {object} [options]
 * @param {string} [options.provider] - 'codebuddy' | 'claude'
 * @param {string} [options.sessionId] - 会话 ID
 * @param {number} [options.maxTurns] - 仅返回最近 N 轮（汇总统计仍基于全会话计算）
 */
export function parseSessionTraceJsonl(jsonlText, options = {}) {
  const text = String(jsonlText || '');
  const lines = text.split(/\r?\n/);

  let detectedProvider = options.provider || '';
  let detectedSessionId = options.sessionId || '';
  let sessionCwd = '';
  let sessionTitle = '';

  const turns = [];
  const turnByRequestId = new Map();
  const toolCallById = new Map();
  let currentTurn = null;

  const startNewTurn = (timestamp, userPrompt = '') => {
    const turn = createEmptyTurn(turns.length + 1, timestamp);
    turn.userPrompt = userPrompt;
    turns.push(turn);
    currentTurn = turn;
    return turn;
  };

  const resolveTurnForRequest = (requestId, timestamp) => {
    if (requestId && turnByRequestId.has(requestId)) {
      const matched = turnByRequestId.get(requestId);
      currentTurn = matched;
      return matched;
    }
    if (!currentTurn) {
      const created = startNewTurn(timestamp, '');
      if (requestId) {
        created.requestId = requestId;
        turnByRequestId.set(requestId, created);
      }
      return created;
    }
    if (requestId) {
      if (!currentTurn.requestId) {
        currentTurn.requestId = requestId;
        turnByRequestId.set(requestId, currentTurn);
      } else if (currentTurn.requestId !== requestId) {
        // 同一轮未出现新 user 消息但出现了新 requestId：若上一轮已结束则开新轮
        if (currentTurn.assistantReply || currentTurn._hasTurnMetrics) {
          const nextTurn = startNewTurn(timestamp, '');
          nextTurn.requestId = requestId;
          turnByRequestId.set(requestId, nextTurn);
          return nextTurn;
        }
        turnByRequestId.set(requestId, currentTurn);
      }
    }
    return currentTurn;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i].trim();
    if (!rawLine) continue;
    let record;
    try {
      record = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!record || typeof record !== 'object') continue;

    if (!detectedSessionId && typeof record.sessionId === 'string' && record.sessionId) {
      detectedSessionId = record.sessionId;
    }
    if (!sessionCwd && typeof record.cwd === 'string' && record.cwd) {
      sessionCwd = record.cwd;
    }
    if (record.type === 'ai-title' && typeof record.title === 'string' && record.title.trim()) {
      sessionTitle = record.title.trim();
      continue;
    }
    if (record.type === 'summary' && !sessionTitle && typeof record.summary === 'string' && record.summary.trim()) {
      sessionTitle = record.summary.trim();
      continue;
    }

    const ts =
      typeof record.timestamp === 'number'
        ? record.timestamp
        : typeof record.timestamp === 'string'
          ? Date.parse(record.timestamp) || 0
          : 0;

    // 1. 识别 CodeBuddy 事件格式
    if (
      record.type === 'reasoning' ||
      record.type === 'function_call' ||
      record.type === 'function_call_result' ||
      record.type === 'turn-metrics' ||
      record.type === 'message'
    ) {
      if (!detectedProvider) detectedProvider = 'codebuddy';
      const pd = record.providerData && typeof record.providerData === 'object' ? record.providerData : {};
      const reqId = pd.conversationRequestId || extractRequestIdFromMeta(record) || '';

      if (record.type === 'message' && record.role === 'user') {
        const promptText = extractUserPromptText(record.content);
        if (!promptText) {
          continue;
        }
        // 若上一轮标记为 running 且已有回复或步骤，关闭为 completed
        if (currentTurn && currentTurn.status === 'running' && (currentTurn.steps.length > 0 || currentTurn.assistantReply)) {
          currentTurn.status = 'completed';
        }
        startNewTurn(ts, promptText);
        continue;
      }

      if (record.type === 'turn-metrics') {
        const targetTurn = resolveTurnForRequest(reqId, ts);
        targetTurn.durationMs = toSafeNumber(record.durationMs) || targetTurn.durationMs;
        targetTurn.tokenDelta = toSafeNumber(record.tokenDelta) || targetTurn.tokenDelta;
        targetTurn._hasTurnMetrics = true;
        targetTurn.status = 'completed';
        if (ts > targetTurn.endedAt) targetTurn.endedAt = ts;
        continue;
      }

      if (record.type === 'reasoning') {
        const targetTurn = resolveTurnForRequest(reqId, ts);
        const stepKey = pd.messageId || (reqId ? `${reqId}:step-${pd.stepSeq || targetTurn.steps.length + 1}` : record.id);
        const step = ensureStepInTurn(targetTurn, stepKey, {
          stepSeq: pd.stepSeq,
          timestamp: ts,
          model: pd.requestModelName || pd.model || ''
        });
        const reasoningText = (
          extractPlainTextFromContent(record.rawContent) || extractPlainTextFromContent(record.content)
        ).trim();
        if (reasoningText) {
          step.reasoning = step.reasoning ? `${step.reasoning}\n${reasoningText}` : reasoningText;
        }
        if (ts > targetTurn.endedAt) targetTurn.endedAt = ts;
        continue;
      }

      if (record.type === 'function_call') {
        const targetTurn = resolveTurnForRequest(reqId, ts);
        const stepKey = pd.messageId || (reqId ? `${reqId}:step-${pd.stepSeq || targetTurn.steps.length + 1}` : record.id);
        const usage = extractStepUsage(record);
        const step = ensureStepInTurn(targetTurn, stepKey, {
          stepSeq: pd.stepSeq,
          timestamp: ts,
          model: usage?.model || pd.requestModelName || pd.model || ''
        });
        if (usage && !step.usage) {
          step.usage = usage;
        }
        if (!step.reasoning && typeof pd.reasoning === 'string' && pd.reasoning.trim()) {
          step.reasoning = pd.reasoning.trim();
        }
        const toolCall = {
          callId: record.callId || record.id || `call-${step.toolCalls.length + 1}`,
          name: String(record.name || 'Tool'),
          summary: buildToolArgumentsSummary(record.name, record.arguments, pd.argumentsDisplayText),
          argumentsText: formatToolArgumentsDetail(record.arguments),
          status: 'running',
          resultTitle: '',
          resultOutput: '',
          resultTruncated: false,
          resultTotalChars: 0
        };
        step.toolCalls.push(toolCall);
        if (toolCall.callId) {
          toolCallById.set(toolCall.callId, toolCall);
        }
        if (ts > targetTurn.endedAt) targetTurn.endedAt = ts;
        continue;
      }

      if (record.type === 'function_call_result') {
        const resultInfo = extractToolResultContent(record);
        const matchedCall = record.callId ? toolCallById.get(record.callId) : null;
        if (matchedCall) {
          matchedCall.status = resultInfo.status;
          matchedCall.resultTitle = resultInfo.title;
          matchedCall.resultOutput = resultInfo.output;
          matchedCall.resultTruncated = resultInfo.outputTruncated;
          matchedCall.resultTotalChars = resultInfo.outputTotalChars;
        }
        if (currentTurn && ts > currentTurn.endedAt) currentTurn.endedAt = ts;
        continue;
      }

      if (record.type === 'message' && record.role === 'assistant') {
        const targetTurn = resolveTurnForRequest(reqId, ts);
        const stepKey = pd.messageId || (reqId ? `${reqId}:step-${pd.stepSeq || targetTurn.steps.length + 1}` : record.id);
        const usage = extractStepUsage(record);
        const step = ensureStepInTurn(targetTurn, stepKey, {
          stepSeq: pd.stepSeq,
          timestamp: ts,
          model: usage?.model || pd.requestModelName || pd.model || ''
        });
        if (usage && !step.usage) {
          step.usage = usage;
        }
        const replyText = extractPlainTextFromContent(record.content).trim();
        if (replyText) {
          step.assistantText = step.assistantText ? `${step.assistantText}\n\n${replyText}` : replyText;
          targetTurn.assistantReply = targetTurn.assistantReply
            ? `${targetTurn.assistantReply}\n\n${replyText}`
            : replyText;
        }
        if (record.status === 'completed' || targetTurn._hasTurnMetrics) {
          targetTurn.status = 'completed';
        }
        if (ts > targetTurn.endedAt) targetTurn.endedAt = ts;
        continue;
      }
    }

    // 2. 向下兼容 Claude Code JSONL 格式（type: 'user' | 'assistant'）
    if ((record.type === 'user' || record.type === 'assistant') && record.message) {
      if (!detectedProvider) detectedProvider = 'claude';
      const msg = record.message;
      const contentList = Array.isArray(msg.content) ? msg.content : null;

      if (record.type === 'user') {
        // 先匹配其中的 tool_result
        let hasToolResult = false;
        const userTextParts = [];
        if (contentList) {
          for (const block of contentList) {
            if (block?.type === 'tool_result' && block.tool_use_id) {
              hasToolResult = true;
              const matched = toolCallById.get(block.tool_use_id);
              if (matched) {
                const rawOut = extractPlainTextFromContent(block.content);
                const trunc = truncateText(stripAnsiCodes(rawOut), MAX_TOOL_OUTPUT_CHARS);
                matched.status = block.is_error ? 'failed' : 'completed';
                matched.resultOutput = trunc.text;
                matched.resultTruncated = trunc.truncated;
                matched.resultTotalChars = trunc.totalChars;
              }
            } else if (block?.type === 'text' && typeof block.text === 'string') {
              userTextParts.push(block.text);
            }
          }
        } else if (typeof msg.content === 'string') {
          userTextParts.push(msg.content);
        }
        const promptText = userTextParts.join('\n').trim();
        if (!hasToolResult && promptText && !isSyntheticUserPrompt(promptText)) {
          if (currentTurn && currentTurn.status === 'running') {
            currentTurn.status = 'completed';
          }
          startNewTurn(ts, promptText);
        }
        continue;
      }

      if (record.type === 'assistant') {
        const targetTurn = currentTurn || startNewTurn(ts, '');
        const stepKey = msg.id || record.uuid || `claude-step-${targetTurn.steps.length + 1}`;
        const usage = extractStepUsage(record);
        const step = ensureStepInTurn(targetTurn, stepKey, {
          timestamp: ts,
          model: usage?.model || msg.model || ''
        });
        if (usage && !step.usage) {
          step.usage = usage;
        }
        if (contentList) {
          for (const block of contentList) {
            if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
              step.reasoning = step.reasoning ? `${step.reasoning}\n${block.thinking.trim()}` : block.thinking.trim();
            } else if (block?.type === 'tool_use') {
              const tc = {
                callId: block.id || `call-${step.toolCalls.length + 1}`,
                name: String(block.name || 'Tool'),
                summary: buildToolArgumentsSummary(block.name, block.input, ''),
                argumentsText: formatToolArgumentsDetail(block.input),
                status: 'running',
                resultTitle: '',
                resultOutput: '',
                resultTruncated: false,
                resultTotalChars: 0
              };
              step.toolCalls.push(tc);
              if (tc.callId) toolCallById.set(tc.callId, tc);
            } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              const txt = block.text.trim();
              step.assistantText = step.assistantText ? `${step.assistantText}\n\n${txt}` : txt;
              targetTurn.assistantReply = targetTurn.assistantReply ? `${targetTurn.assistantReply}\n\n${txt}` : txt;
            }
          }
        } else if (typeof msg.content === 'string' && msg.content.trim()) {
          const txt = msg.content.trim();
          step.assistantText = txt;
          targetTurn.assistantReply = targetTurn.assistantReply ? `${targetTurn.assistantReply}\n\n${txt}` : txt;
        }
        if (msg.stop_reason === 'end_turn') {
          targetTurn.status = 'completed';
        }
        if (ts > targetTurn.endedAt) targetTurn.endedAt = ts;
      }
    }
  }

  // 过滤没有任何实质内容的空轮次，并计算每轮和全会话汇总指标
  const finalizedTurns = [];
  let sessionInputTokens = 0;
  let sessionOutputTokens = 0;
  let sessionThinkingTokens = 0;
  let sessionTotalTokens = 0;
  let sessionCacheHitTokens = 0;
  let sessionCacheMissTokens = 0;
  let sessionCacheWriteTokens = 0;
  let sessionCredit = 0;
  let sessionHasCredit = false;
  let sessionModelCalls = 0;
  let sessionDurationMs = 0;
  let latestContextTokens = 0;
  let latestModel = '';
  let latestModelId = '';

  for (const rawTurn of turns) {
    if (!rawTurn.userPrompt && rawTurn.steps.length === 0 && !rawTurn.assistantReply) {
      continue;
    }
    const turnMetrics = aggregateMetricsFromSteps(rawTurn.steps);
    const effectiveDurationMs =
      rawTurn.durationMs > 0
        ? rawTurn.durationMs
        : rawTurn.endedAt > rawTurn.startedAt && rawTurn.startedAt > 0
          ? rawTurn.endedAt - rawTurn.startedAt
          : turnMetrics.modelDurationMs;

    const reasoningCount = rawTurn.steps.filter((s) => Boolean(s.reasoning)).length;
    const toolCallCount = rawTurn.steps.reduce((acc, s) => acc + s.toolCalls.length, 0);

    sessionInputTokens += turnMetrics.inputTokens;
    sessionOutputTokens += turnMetrics.outputTokens;
    sessionThinkingTokens += turnMetrics.thinkingTokens;
    sessionTotalTokens += turnMetrics.totalTokens;
    sessionCacheHitTokens += turnMetrics.cacheHitTokens;
    sessionCacheMissTokens += turnMetrics.cacheMissTokens;
    sessionCacheWriteTokens += turnMetrics.cacheWriteTokens;
    sessionModelCalls += turnMetrics.modelCallCount;
    sessionDurationMs += effectiveDurationMs;
    if (turnMetrics.hasCredit) {
      sessionCredit += turnMetrics.credit;
      sessionHasCredit = true;
    }
    if (turnMetrics.contextTokens > 0) {
      latestContextTokens = turnMetrics.contextTokens;
    }
    if (turnMetrics.model) latestModel = turnMetrics.model;
    if (turnMetrics.modelId) latestModelId = turnMetrics.modelId;

    // 最后一轮如果还没有 assistantReply 且没有 turn-metrics，则视为 running；其余归为 completed
    const isLastRaw = rawTurn === turns[turns.length - 1];
    const hasPendingTool = rawTurn.steps.some((s) => s.toolCalls.some((tc) => tc.status === 'running'));
    const status =
      isLastRaw && (rawTurn.status === 'running' || hasPendingTool) && !rawTurn._hasTurnMetrics && !rawTurn.assistantReply
        ? 'running'
        : 'completed';

    finalizedTurns.push({
      turnIndex: finalizedTurns.length + 1,
      id: rawTurn.id,
      requestId: rawTurn.requestId,
      startedAt: rawTurn.startedAt ? new Date(rawTurn.startedAt).toISOString() : null,
      endedAt: rawTurn.endedAt ? new Date(rawTurn.endedAt).toISOString() : null,
      status,
      userPrompt: rawTurn.userPrompt,
      assistantReply: rawTurn.assistantReply,
      reasoningCount,
      toolCallCount,
      durationMs: effectiveDurationMs,
      metrics: {
        inputTokens: turnMetrics.inputTokens,
        outputTokens: turnMetrics.outputTokens,
        thinkingTokens: turnMetrics.thinkingTokens,
        totalTokens: turnMetrics.totalTokens,
        contextTokens: turnMetrics.contextTokens,
        cacheHitTokens: turnMetrics.cacheHitTokens,
        cacheMissTokens: turnMetrics.cacheMissTokens,
        cacheWriteTokens: turnMetrics.cacheWriteTokens,
        cacheHitRate: turnMetrics.cacheHitRate,
        credit: turnMetrics.credit,
        hasCredit: turnMetrics.hasCredit,
        modelCallCount: turnMetrics.modelCallCount,
        model: turnMetrics.model,
        modelId: turnMetrics.modelId
      },
      steps: rawTurn.steps.map((step, idx) => ({
        id: step.id,
        stepIndex: idx + 1,
        stepSeq: step.stepSeq || idx + 1,
        timestamp: step.timestamp ? new Date(step.timestamp).toISOString() : null,
        model: step.usage?.model || step.model || '',
        reasoning: step.reasoning,
        toolCalls: step.toolCalls,
        assistantText: step.assistantText,
        usage: step.usage
      }))
    });
  }

  const maxTurns = Number(options.maxTurns || 0);
  const slicedTurns =
    maxTurns > 0 && finalizedTurns.length > maxTurns
      ? finalizedTurns.slice(-maxTurns)
      : finalizedTurns;

  return {
    provider: detectedProvider || 'unknown',
    sessionId: detectedSessionId,
    title: sessionTitle,
    cwd: sessionCwd,
    model: latestModel,
    modelId: latestModelId,
    totalTurns: finalizedTurns.length,
    omittedTurns: finalizedTurns.length - slicedTurns.length,
    summary: {
      turns: finalizedTurns.length,
      modelCalls: sessionModelCalls,
      inputTokens: sessionInputTokens,
      outputTokens: sessionOutputTokens,
      thinkingTokens: sessionThinkingTokens,
      totalTokens: sessionTotalTokens,
      latestContextTokens,
      cacheHitTokens: sessionCacheHitTokens,
      cacheMissTokens: sessionCacheMissTokens,
      cacheWriteTokens: sessionCacheWriteTokens,
      cacheHitRate: computeCacheHitRate(sessionCacheHitTokens, sessionInputTokens),
      credit: roundDecimal(sessionCredit, 4),
      hasCredit: sessionHasCredit,
      durationMs: sessionDurationMs
    },
    turns: slicedTurns
  };
}

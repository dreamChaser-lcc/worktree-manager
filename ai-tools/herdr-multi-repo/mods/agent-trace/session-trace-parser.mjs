/**
 * 零外部依赖的 Agent 会话 JSONL 思考链路与消耗解析引擎。
 *
 * 设计约束：
 * - 纯 ECMAScript，不依赖 Node.js 内置模块（fs/path/os），可同时被 Web 后端与 Herdr App Mod 直接导入使用。
 * - 支持 CodeBuddy CLI（含新版 PTC / REPL `ptc-execution` 子工具透视展开）与 Claude Code。
 * - 精准按 messageId 去重统计每步（Step）、每轮（Turn）与整段会话（Summary）的积分（credit）、
 *   Token（输入/输出/思考）、缓存命中率（hit/miss/write）与耗时。
 * - 自动生成中文语义动作轨迹（读文件+行号、改文件+增删行数、运行命令描述、思考耗时）与每轮执行摘要。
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

/** 跨平台提取路径 basename（不依赖 node:path） */
function getPathBasename(rawPath) {
  const cleaned = String(rawPath || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

/** 计算缓存命中率（0 ~ 100 的一位小数；无输入时返回 null） */
export function computeCacheHitRate(cacheHitTokens, inputTokens) {
  const hit = toSafeNumber(cacheHitTokens);
  const totalIn = toSafeNumber(inputTokens);
  if (totalIn <= 0) return null;
  const clamped = Math.min(totalIn, hit);
  return roundDecimal((clamped / totalIn) * 100, 1);
}

/** 估算两段文本之间的净增删行数（通过剥离相同前后缀行，贴近 git diff 口径） */
function computeLineDiffCounts(oldStr, newStr) {
  const oldText = String(oldStr ?? '');
  const newText = String(newStr ?? '');
  if (!oldText && !newText) return { added: 0, removed: 0 };
  const oldLines = oldText ? oldText.split(/\r?\n/) : [];
  const newLines = newText ? newText.split(/\r?\n/) : [];

  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  return {
    added: Math.max(0, newLines.length - prefix - suffix),
    removed: Math.max(0, oldLines.length - prefix - suffix)
  };
}

/** 尝试解析 JSON 字符串参数，失败返回 null */
function tryParseObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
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
      inputTokens = rawIn;
      totalTokens = explicitTotal;
    } else {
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
  const parsedObj = tryParseObject(rawArgs);
  if (!parsedObj) {
    if (typeof rawArgs === 'string') {
      const compact = rawArgs.replace(/\s+/g, ' ').trim();
      return compact.length > 140 ? `${compact.slice(0, 140)}…` : compact;
    }
    return '';
  }
  const priorityKeys = [
    'description',
    'file_path',
    'path',
    'command',
    'pattern',
    'query',
    'url',
    'taskId',
    'target_file',
    'glob',
    'skill'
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

/** 从普通工具返回记录提取标题、正文与文件行号元数据 */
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
  const fileMeta = toolResult?.rawResponse?.file || null;
  return {
    title,
    output: truncated.text,
    outputTruncated: truncated.truncated,
    outputTotalChars: truncated.totalChars,
    status: String(record?.status || 'completed'),
    fileMeta
  };
}

/** 从 ptc-execution tool/result 提取标题与正文 */
function extractPtcResultContent(data, toolName) {
  const rawVal = data?.output?.value !== undefined ? data.output.value : data?.output;
  let rawText = '';
  let title = '';
  let fileMeta = null;

  if (typeof rawVal === 'string') {
    rawText = rawVal;
  } else if (rawVal && typeof rawVal === 'object') {
    if (typeof rawVal.content === 'string') {
      rawText = rawVal.content;
    } else if (typeof rawVal.stdout === 'string' || typeof rawVal.stderr === 'string') {
      rawText = [rawVal.stdout, rawVal.stderr].filter(Boolean).join('\n');
    } else if (typeof rawVal.output === 'string') {
      rawText = rawVal.output;
    } else if (typeof rawVal.text === 'string') {
      rawText = rawVal.text;
    } else {
      try {
        rawText = JSON.stringify(rawVal, null, 2);
      } catch {
        rawText = String(rawVal);
      }
    }
    if (rawVal.file && typeof rawVal.file === 'object') {
      fileMeta = rawVal.file;
    }
    if (typeof rawVal.title === 'string') {
      title = stripAnsiCodes(rawVal.title).trim();
    }
  }

  const cleaned = stripAnsiCodes(rawText);
  if (!title && cleaned) {
    const lowerName = String(toolName || '').toLowerCase();
    if (lowerName === 'read' || lowerName === 'read_file') {
      const lineCount = cleaned.split(/\r?\n/).length;
      title = `Read ${lineCount} lines`;
    }
  }
  const truncated = truncateText(cleaned, MAX_TOOL_OUTPUT_CHARS);
  const rawStatus = String(data?.status || 'completed').toLowerCase();
  const status = rawStatus === 'failed' || rawStatus === 'error' ? 'failed' : 'completed';

  return {
    title,
    output: truncated.text,
    outputTruncated: truncated.truncated,
    outputTotalChars: truncated.totalChars,
    status,
    fileMeta
  };
}

/** 为单条工具调用构建 Antigravity 风格中文语义元数据（动词 + 目标 + 行号/增删数） */
function buildToolDisplayMeta(toolCall) {
  const name = String(toolCall.name || 'Tool');
  const lower = name.toLowerCase();
  const input = toolCall._rawInput || tryParseObject(toolCall.argumentsText) || {};
  const fileMeta = toolCall._fileMeta || null;
  const rawFilePath =
    input.file_path || input.path || input.target_file || input.TargetFile || input.AbsolutePath || '';
  const fileName = getPathBasename(rawFilePath);

  // 1. 读文件
  if (['read', 'read_file', 'view_file', 'readfile'].includes(lower)) {
    let detail = '';
    if (fileMeta?.startLine && fileMeta?.endLine) {
      detail = `#L${fileMeta.startLine}-${fileMeta.endLine}`;
    } else if (input.offset && input.limit) {
      detail = `#L${input.offset}-${Number(input.offset) + Number(input.limit) - 1}`;
    } else if (input.StartLine && input.EndLine) {
      detail = `#L${input.StartLine}-${input.EndLine}`;
    } else if (toolCall.resultTitle) {
      const lineMatch = toolCall.resultTitle.match(/(\d+)\s*lines?/i);
      if (lineMatch) detail = `${lineMatch[1]} 行`;
    }
    return {
      category: 'read',
      verb: '读取',
      target: fileName || getPathBasename(toolCall.summary) || toolCall.summary || '文件',
      fileKey: String(rawFilePath || fileName || '').toLowerCase(),
      detail,
      addedLines: null,
      removedLines: null
    };
  }

  // 2. 编辑文件
  if (
    ['edit', 'edit_file', 'multiedit', 'multi_edit', 'replace_file_content', 'multi_replace_file_content', 'str_replace'].includes(
      lower
    )
  ) {
    let added = 0;
    let removed = 0;
    let hasDiff = false;
    if (Array.isArray(input.edits) && input.edits.length > 0) {
      for (const ed of input.edits) {
        const diff = computeLineDiffCounts(ed?.old_string ?? ed?.Target ?? '', ed?.new_string ?? ed?.Replacement ?? '');
        added += diff.added;
        removed += diff.removed;
        hasDiff = true;
      }
    } else if (
      input.old_string !== undefined ||
      input.new_string !== undefined ||
      input.Target !== undefined ||
      input.Replacement !== undefined
    ) {
      const diff = computeLineDiffCounts(
        input.old_string ?? input.Target ?? '',
        input.new_string ?? input.Replacement ?? ''
      );
      added = diff.added;
      removed = diff.removed;
      hasDiff = true;
    }
    return {
      category: 'edit',
      verb: '修改',
      target: fileName || getPathBasename(toolCall.summary) || toolCall.summary || '文件',
      fileKey: String(rawFilePath || fileName || '').toLowerCase(),
      detail: '',
      addedLines: hasDiff ? added : null,
      removedLines: hasDiff ? removed : null
    };
  }

  // 3. 新建 / 覆写文件
  if (['write', 'write_file', 'write_to_file', 'create_file'].includes(lower)) {
    const content = typeof input.content === 'string' ? input.content : typeof input.Content === 'string' ? input.Content : '';
    const lineCount = content ? content.split(/\r?\n/).length : null;
    return {
      category: 'write',
      verb: '写入',
      target: fileName || getPathBasename(toolCall.summary) || toolCall.summary || '文件',
      fileKey: String(rawFilePath || fileName || '').toLowerCase(),
      detail: '',
      addedLines: lineCount,
      removedLines: lineCount !== null ? 0 : null
    };
  }

  // 4. 命令执行
  if (['bash', 'run_command', 'execute_command', 'shell', 'terminal'].includes(lower)) {
    const desc =
      (typeof input.description === 'string' && input.description.trim()) ||
      (typeof input.toolSummary === 'string' && input.toolSummary.trim()) ||
      '';
    const cmd = (typeof input.command === 'string' && input.command.replace(/\s+/g, ' ').trim()) || '';
    const rawTarget = desc || cmd || toolCall.summary || '终端命令';
    return {
      category: 'run',
      verb: '运行',
      target: rawTarget.length > 72 ? `${rawTarget.slice(0, 72)}…` : rawTarget,
      fileKey: '',
      detail: '',
      addedLines: null,
      removedLines: null
    };
  }

  // 5. 检索 / 搜索
  if (['grep', 'glob', 'grep_search', 'find_by_name', 'search', 'websearch', 'search_web', 'list_dir', 'ls'].includes(lower)) {
    const q =
      (typeof input.pattern === 'string' && input.pattern.trim()) ||
      (typeof input.query === 'string' && input.query.trim()) ||
      (typeof input.glob === 'string' && input.glob.trim()) ||
      (fileName ? fileName : '') ||
      toolCall.summary ||
      name;
    return {
      category: 'search',
      verb: '搜索',
      target: q.length > 64 ? `${q.slice(0, 64)}…` : q,
      fileKey: '',
      detail: '',
      addedLines: null,
      removedLines: null
    };
  }

  // 6. 子 Agent 调用（含 CodeBuddy/Claude 的 Agent/Task 与 Codex 的 spawn_agent/followup_task）/ 交互提问 / Skill / 纯 JS REPL
  if (lower === 'agent' || lower === 'task' || lower === 'spawn_agent' || lower === 'followup_task') {
    const isRefWrapper = Boolean(input && input.state === 'available' && input.ref && !input.prompt && !input.description);
    const rawCodexRole =
      (typeof input.task_name === 'string' && input.task_name.trim()) ||
      (typeof input.agent_type === 'string' && input.agent_type.trim()) ||
      (typeof input.target === 'string' && input.target.trim().split('/').filter(Boolean).pop()) ||
      '';
    const subType =
      (typeof input.subagent_type === 'string' && input.subagent_type.trim()) ||
      (typeof toolCall._subagentType === 'string' && toolCall._subagentType.trim()) ||
      (rawCodexRole ? rawCodexRole.replace(/_/g, '-') : '') ||
      '';
    const rawMsgDesc =
      (typeof input.description === 'string' && input.description.trim()) ||
      (typeof input.message === 'string' && input.message.trim().split(/\r?\n/)[0].trim()) ||
      '';
    const isResume = lower === 'followup_task' || Boolean(typeof input.resume === 'string' && input.resume.trim());
    const cleanSummary = isRefWrapper ? '' : toolCall.summary;
    const rawTarget = rawMsgDesc || subType || cleanSummary || '子 Agent 任务';
    const detailParts = [];
    if (subType && subType !== rawTarget) detailParts.push(subType);
    if (isResume) detailParts.push('续聊');
    return {
      category: 'agent',
      verb: isResume ? '续聊 Agent' : '子 Agent',
      target: rawTarget.length > 72 ? `${rawTarget.slice(0, 72)}…` : rawTarget,
      fileKey: '',
      detail: detailParts.join(' · '),
      addedLines: null,
      removedLines: null
    };
  }
  if (lower === 'askuserquestion' || lower === 'ask_question') {
    return {
      category: 'ask',
      verb: '询问',
      target: toolCall.summary || '向用户确认',
      fileKey: '',
      detail: '',
      addedLines: null,
      removedLines: null
    };
  }
  if (lower === 'skill') {
    const sk = (typeof input.skill === 'string' && input.skill.trim()) || toolCall.summary || 'Skill';
    return {
      category: 'skill',
      verb: '加载技能',
      target: sk,
      fileKey: '',
      detail: '',
      addedLines: null,
      removedLines: null
    };
  }
  if (lower === 'repl') {
    const desc = (typeof input.description === 'string' && input.description.trim()) || '执行 REPL 脚本';
    return {
      category: 'run',
      verb: '执行',
      target: desc.length > 72 ? `${desc.slice(0, 72)}…` : desc,
      fileKey: '',
      detail: '',
      addedLines: null,
      removedLines: null
    };
  }

  // 7. 兜底（MCP 或其他自定义工具）
  const fallbackTarget = toolCall.summary || '';
  return {
    category: 'other',
    verb: name,
    target: fallbackTarget.length > 64 ? `${fallbackTarget.slice(0, 64)}…` : fallbackTarget,
    fileKey: '',
    detail: '',
    addedLines: null,
    removedLines: null
  };
}

/** 生成步骤语义标题（用于大弹窗左列步骤导航） */
function buildStepHeadline(step) {
  if (step.toolCalls.length > 0) {
    const first = step.toolCalls[0];
    const d = first.display || {};
    const extra = step.toolCalls.length > 1 ? ` 等 ${step.toolCalls.length} 项` : '';
    const diffSuffix =
      d.addedLines !== null && d.addedLines !== undefined
        ? ` +${d.addedLines}${d.removedLines !== null && d.removedLines !== undefined ? ` -${d.removedLines}` : ''}`
        : '';
    return `${d.verb || first.name} ${d.target || ''}${diffSuffix}${extra}`.trim();
  }
  if (step.assistantText) return '生成最终答复';
  if (step.reasoning) return '思考分析';
  return `Step ${step.stepIndex}`;
}

/** 汇总一轮的 Antigravity 风格语义摘要（如「读 4 文件 · 改 2 文件 · 跑 3 命令」）与平铺动作流 */
function buildTurnActivities(finalizedSteps) {
  const readSet = new Set();
  const editSet = new Set();
  const writeSet = new Set();
  let runCount = 0;
  let searchCount = 0;
  let agentCount = 0;
  let otherCount = 0;
  let thoughtCount = 0;

  const activities = [];

  for (const step of finalizedSteps) {
    if (step.reasoning) {
      thoughtCount += 1;
      activities.push({
        id: `act-thought-${step.id}`,
        kind: 'thought',
        stepId: step.id,
        stepIndex: step.stepIndex,
        verb: '思考',
        target: '',
        detail: '',
        durationMs: step.usage?.durationMs || 0,
        status: 'completed'
      });
    }

    for (const tc of step.toolCalls) {
      const d = tc.display || {};
      const key = d.fileKey || d.target || tc.callId;
      if (d.category === 'read') readSet.add(key);
      else if (d.category === 'edit') editSet.add(key);
      else if (d.category === 'write') writeSet.add(key);
      else if (d.category === 'run') runCount += 1;
      else if (d.category === 'search') searchCount += 1;
      else if (d.category === 'agent') agentCount += 1;
      else otherCount += 1;

      activities.push({
        id: `act-tool-${tc.callId}`,
        kind: 'tool',
        stepId: step.id,
        stepIndex: step.stepIndex,
        callId: tc.callId,
        category: d.category || 'other',
        verb: d.verb || tc.name,
        target: d.target || tc.summary || tc.name,
        detail: d.detail || '',
        addedLines: d.addedLines ?? null,
        removedLines: d.removedLines ?? null,
        durationMs: tc.durationMs || 0,
        status: tc.status || 'completed',
        subagentId: tc.subagentId || '',
        subagentType: tc.subagentType || '',
        isSubagentResume: Boolean(tc.isSubagentResume),
        requestedAt: tc.requestedAt || 0,
        sourceRequestId: tc.sourceRequestId || '',
        sourceMessageId: tc.sourceMessageId || ''
      });
    }
  }

  const summaryParts = [];
  if (readSet.size > 0) summaryParts.push(`读 ${readSet.size} 文件`);
  const modifiedCount = new Set([...editSet, ...writeSet]).size;
  if (modifiedCount > 0) summaryParts.push(`改 ${modifiedCount} 文件`);
  if (runCount > 0) summaryParts.push(`跑 ${runCount} 命令`);
  if (searchCount > 0) summaryParts.push(`搜 ${searchCount} 次`);
  if (agentCount > 0) summaryParts.push(`派 ${agentCount} 子代理`);
  if (otherCount > 0) summaryParts.push(`调 ${otherCount} 工具`);
  if (summaryParts.length === 0 && thoughtCount > 0) {
    summaryParts.push(`思考 ${thoughtCount} 段`);
  }

  return {
    activitySummary: summaryParts.join(' · '),
    activities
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
 * 解析整段会话 JSONL 文本，返回结构化的思考链路、语义动作轨迹与三层消耗统计。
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
  let detectedStoreId = '';
  let detectedAgentName = '';
  let detectedRootRequestId = '';
  let detectedIsSubAgent = false;
  let detectedAgentColor = '';

  const turns = [];
  const turnByRequestId = new Map();
  const toolCallById = new Map();
  const ptcCallById = new Map();
  const ptcChildrenByContainerId = new Map();
  const subagentLinkByMessageId = new Map(); // messageId -> { subagentId, memberName }
  let currentTurn = null;

  const parseTeammateMessagePrompt = (rawText) => {
    const raw = String(rawText || '').trim();
    if (!raw || !raw.startsWith('<teammate-message')) {
      return { turnKind: 'user', senderLabel: '', autoCollapse: false, cleanPrompt: raw };
    }
    const openMatch = raw.match(/^<teammate-message\b([^>]*)>([\s\S]*?)(?:<\/teammate-message>\s*)?$/i);
    if (!openMatch) {
      return { turnKind: 'user', senderLabel: '', autoCollapse: false, cleanPrompt: raw };
    }
    const attrs = openMatch[1] || '';
    const body = String(openMatch[2] || '').trim();
    const idMatch = attrs.match(/\bteammate_id\s*=\s*"([^"]*)"/i);
    const summaryMatch = attrs.match(/\bsummary\s*=\s*"([^"]*)"/i);
    const teammateId = String(idMatch?.[1] || '').trim();
    const summary = String(summaryMatch?.[1] || '').trim();
    const bodyFirstLine =
      body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !/^\[Framework Auto-Notification\]$/i.test(l)) || '';

    const isSystemAuto =
      teammateId.toLowerCase() === 'system' ||
      /\[Framework Auto-Notification\]/i.test(body);
    if (isSystemAuto) {
      return {
        turnKind: 'system-notification',
        senderLabel: '系统通知',
        autoCollapse: true,
        cleanPrompt: summary || bodyFirstLine || '子 Agent 状态自动通知'
      };
    }
    return {
      turnKind: 'subagent-report',
      senderLabel: teammateId ? `@${teammateId} 汇报` : '子 Agent 汇报',
      autoCollapse: false,
      cleanPrompt: summary || bodyFirstLine || '子 Agent 执行汇报'
    };
  };

  const startNewTurn = (timestamp, userPrompt = '') => {
    const turn = createEmptyTurn(turns.length + 1, timestamp);
    const parsedPrompt = parseTeammateMessagePrompt(userPrompt);
    turn.userPrompt = parsedPrompt.cleanPrompt;
    turn.turnKind = parsedPrompt.turnKind;
    turn.senderLabel = parsedPrompt.senderLabel;
    turn.autoCollapse = parsedPrompt.autoCollapse;
    turns.push(turn);
    currentTurn = turn;
    return turn;
  };

  const resolveTurnForRequest = (requestId, timestamp) => {
    if (requestId) {
      // 若刚刚由 user / teammate-message 开启了新轮次（尚未绑定 requestId），
      // 即使该 requestId 曾在更早轮次出现过（如 CodeBuddy teammate 复用同一长请求 ID），也必须归属到新轮次
      if (currentTurn && !currentTurn.requestId && currentTurn.steps.length === 0) {
        currentTurn.requestId = requestId;
        turnByRequestId.set(requestId, currentTurn);
        return currentTurn;
      }
      if (turnByRequestId.has(requestId)) {
        const matched = turnByRequestId.get(requestId);
        currentTurn = matched;
        return matched;
      }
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

  let codexContextWindow = 0;
  let codexLatestModel = '';
  let codexOwnThreadId = '';
  let codexParentThreadId = '';
  let codexOwnAgentPath = '';
  let skippingCodexForkPrefix = false;

  const extractCodexAgentMessagePrompt = (content) => {
    const raw = extractUserPromptText(content);
    if (!raw) return '';
    const payloadIdx = raw.indexOf('\nPayload:\n');
    if (payloadIdx >= 0) {
      return raw.slice(payloadIdx + '\nPayload:\n'.length).trim() || raw;
    }
    return raw;
  };

  const isCodexInjectedUserText = (text) => {
    const trimmed = String(text || '').trim();
    if (!trimmed) return true;
    return (
      trimmed.startsWith('# AGENTS.md instructions') ||
      trimmed.startsWith('<environment_context>') ||
      trimmed.startsWith('<INSTRUCTIONS>') ||
      trimmed.startsWith('<permissions instructions>') ||
      trimmed.startsWith('<collaboration_mode>') ||
      trimmed.startsWith('<skills_instructions>')
    );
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
    if (!detectedStoreId && typeof record.storeId === 'string' && record.storeId) {
      detectedStoreId = record.storeId;
    }
    if (record.providerData && typeof record.providerData === 'object') {
      const rpd = record.providerData;
      if (!detectedRootRequestId && typeof rpd.rootRequestId === 'string' && rpd.rootRequestId) {
        detectedRootRequestId = rpd.rootRequestId;
      }
      if (!detectedAgentName && typeof rpd.agent === 'string' && rpd.agent && rpd.agent !== 'cli') {
        detectedAgentName = rpd.agent;
      }
      if (rpd.isSubAgent) {
        detectedIsSubAgent = true;
      }
      if (!detectedAgentColor && typeof rpd.agentColor === 'string' && rpd.agentColor) {
        detectedAgentColor = rpd.agentColor;
      }
    }
    if (record.type === 'credit-usage' && record.providerData?.source === 'sub_agent') {
      if (!detectedProvider) detectedProvider = 'codebuddy';
      const cpd = record.providerData;
      const msgId = typeof cpd.messageId === 'string' ? cpd.messageId : '';
      const memberSessionId = typeof cpd.memberSessionId === 'string' ? cpd.memberSessionId : '';
      const memberName = typeof cpd.memberName === 'string' ? cpd.memberName : '';
      if (msgId && memberSessionId) {
        subagentLinkByMessageId.set(msgId, {
          subagentId: memberSessionId,
          memberName
        });
      }
      continue;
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

    // 0. 解析 CodeBuddy PTC / REPL 内部真实子工具事件（ptc-execution）
    if (record.type === 'ptc-execution') {
      if (!detectedProvider) detectedProvider = 'codebuddy';
      const data = record.data && typeof record.data === 'object' ? record.data : null;
      if (!data) continue;
      const containerId = record.replOrigin?.containerToolCallId || '';
      const subCallId = data.callId || record.id;
      const toolName = String(data.name || 'Tool');

      if (record.event === 'tool/call') {
        const rawInputVal = data.input?.value !== undefined ? data.input.value : data.input;
        const parsedInput = tryParseObject(rawInputVal);
        const subTool = {
          callId: subCallId,
          name: toolName,
          summary: buildToolArgumentsSummary(toolName, parsedInput || rawInputVal, ''),
          argumentsText: formatToolArgumentsDetail(parsedInput || rawInputVal),
          status: 'running',
          resultTitle: '',
          resultOutput: '',
          resultTruncated: false,
          resultTotalChars: 0,
          durationMs: 0,
          isPtcChild: true,
          _requestedAt: toSafeNumber(data.requestedAt) || ts,
          _rawInput: parsedInput,
          _fileMeta: null,
          _sourceMessageId: record.source?.modelMessageId || '',
          _sourceRequestId: record.source?.conversationRequestId || ''
        };
        ptcCallById.set(subCallId, subTool);
        if (containerId) {
          if (!ptcChildrenByContainerId.has(containerId)) {
            ptcChildrenByContainerId.set(containerId, []);
          }
          ptcChildrenByContainerId.get(containerId).push(subTool);
        }
        if (currentTurn && ts > currentTurn.endedAt) currentTurn.endedAt = ts;
      } else if (record.event === 'tool/result') {
        const matchedSub = ptcCallById.get(subCallId);
        if (matchedSub) {
          const resInfo = extractPtcResultContent(data, matchedSub.name);
          matchedSub.status = resInfo.status;
          matchedSub.resultTitle = resInfo.title;
          matchedSub.resultOutput = resInfo.output;
          matchedSub.resultTruncated = resInfo.outputTruncated;
          matchedSub.resultTotalChars = resInfo.outputTotalChars;
          matchedSub._fileMeta = resInfo.fileMeta;
          if (ts > 0 && matchedSub._requestedAt > 0 && ts >= matchedSub._requestedAt) {
            matchedSub.durationMs = ts - matchedSub._requestedAt;
          }
        }
        if (currentTurn && ts > currentTurn.endedAt) currentTurn.endedAt = ts;
      }
      continue;
    }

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
        if (currentTurn && currentTurn.status === 'running' && (currentTurn.steps.length > 0 || currentTurn.assistantReply)) {
          currentTurn.status = 'completed';
        }
        const newTurn = startNewTurn(ts, promptText);
        if (reqId) {
          // 同一 conversationRequestId 中途注入新的用户/teammate 消息时，更新映射指向最新轮次，避免后续步骤倒流回 #1
          newTurn.requestId = reqId;
          turnByRequestId.set(reqId, newTurn);
        }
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
        if (pd.isPartialAborted) {
          targetTurn.status = 'interrupted';
          targetTurn._hasTurnMetrics = true;
        } else if (!targetTurn._hasTurnMetrics) {
          targetTurn.status = 'running';
        }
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
        if (!targetTurn._hasTurnMetrics) targetTurn.status = 'running';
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
        const parsedInput = tryParseObject(record.arguments);
        const toolCall = {
          callId: record.callId || record.id || `call-${step.toolCalls.length + 1}`,
          name: String(record.name || 'Tool'),
          summary: buildToolArgumentsSummary(record.name, parsedInput || record.arguments, pd.argumentsDisplayText),
          argumentsText: formatToolArgumentsDetail(record.arguments),
          status: 'running',
          resultTitle: '',
          resultOutput: '',
          resultTruncated: false,
          resultTotalChars: 0,
          durationMs: 0,
          _requestedAt: ts,
          _rawInput: parsedInput,
          _fileMeta: null,
          _sourceMessageId: pd.messageId || '',
          _sourceRequestId: reqId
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
          matchedCall._fileMeta = resultInfo.fileMeta;
          if (ts > 0 && matchedCall._requestedAt > 0 && ts >= matchedCall._requestedAt) {
            matchedCall.durationMs = ts - matchedCall._requestedAt;
          }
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
        const errMsg = String(pd.error?.message || '').trim();
        const isInterruptedMsg =
          /interrupted by user/i.test(errMsg) ||
          /^interrupted by user$/i.test(replyText) ||
          (pd.skipRun === true && Boolean(pd.error) && !pd.error.isRetryable);
        if (isInterruptedMsg) {
          targetTurn.status = 'interrupted';
          targetTurn._hasTurnMetrics = true;
          for (const st of targetTurn.steps) {
            for (const tc of st.toolCalls) {
              if (tc.status === 'running') tc.status = 'failed';
            }
          }
        } else if (record.status === 'completed' || targetTurn._hasTurnMetrics) {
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
                if (ts > 0 && matched._requestedAt > 0 && ts >= matched._requestedAt) {
                  matched.durationMs = ts - matched._requestedAt;
                }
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
              const parsedInput = tryParseObject(block.input);
              const tc = {
                callId: block.id || `call-${step.toolCalls.length + 1}`,
                name: String(block.name || 'Tool'),
                summary: buildToolArgumentsSummary(block.name, parsedInput || block.input, ''),
                argumentsText: formatToolArgumentsDetail(block.input),
                status: 'running',
                resultTitle: '',
                resultOutput: '',
                resultTruncated: false,
                resultTotalChars: 0,
                durationMs: 0,
                _requestedAt: ts,
                _rawInput: parsedInput,
                _fileMeta: null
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
      continue;
    }

    // 3. 识别 Codex CLI rollout-*.jsonl 事件格式
    if (
      record.type === 'session_meta' ||
      record.type === 'response_item' ||
      record.type === 'token_usage_record' ||
      record.type === 'event_msg' ||
      record.type === 'turn_context'
    ) {
      if (!detectedProvider) detectedProvider = 'codex';
      const payload = record.payload && typeof record.payload === 'object' ? record.payload : {};

      if (record.type === 'session_meta') {
        const metaId = String(payload.id || payload.session_id || '');
        const subMeta = payload.source?.subagent?.thread_spawn;
        if (!codexOwnThreadId && (subMeta || payload.thread_source === 'subagent')) {
          detectedIsSubAgent = true;
          codexOwnThreadId = metaId;
          codexParentThreadId = String(subMeta?.parent_thread_id || '');
          if (!detectedSessionId && metaId) detectedSessionId = metaId;
          if (!sessionCwd && payload.cwd) sessionCwd = String(payload.cwd);
          const rawPath = String(subMeta?.agent_path || payload.agent_path || '').trim();
          if (rawPath) codexOwnAgentPath = rawPath;
          const lastSeg = rawPath ? rawPath.split('/').filter(Boolean).pop() : '';
          const normRole = lastSeg ? lastSeg.replace(/_/g, '-') : '';
          if (!detectedAgentName && (normRole || subMeta?.agent_nickname || payload.agent_nickname)) {
            detectedAgentName = normRole || String(subMeta?.agent_nickname || payload.agent_nickname);
          }
          continue;
        }
        // Codex 子代理 fork_context 会在 L1 内嵌父会话 session_meta 及全量父历史，标记跳过直至子代理自身轮次开始
        if (detectedIsSubAgent && codexParentThreadId && metaId === codexParentThreadId) {
          skippingCodexForkPrefix = true;
          continue;
        }
        if (!detectedSessionId && metaId) {
          detectedSessionId = metaId;
        }
        if (!sessionCwd && payload.cwd) sessionCwd = String(payload.cwd);
        continue;
      }

      if (skippingCodexForkPrefix) {
        const isOwnStart =
          (record.type === 'event_msg' &&
            payload.type === 'thread_settings_applied' &&
            payload.thread_id &&
            payload.thread_id === codexOwnThreadId) ||
          (record.type === 'response_item' &&
            payload.type === 'agent_message' &&
            codexOwnAgentPath &&
            payload.recipient === codexOwnAgentPath) ||
          (record.type === 'token_usage_record' &&
            payload.thread_id &&
            payload.thread_id === codexOwnThreadId);
        if (!isOwnStart) {
          continue;
        }
        skippingCodexForkPrefix = false;
      }

      if (record.type === 'turn_context') {
        if (!sessionCwd && payload.cwd) sessionCwd = String(payload.cwd);
        if (payload.model) codexLatestModel = String(payload.model);
        continue;
      }

      if (record.type === 'event_msg') {
        if (payload.type === 'token_count' && payload.info) {
          const cw = toSafeNumber(payload.info.model_context_window);
          if (cw > 0) codexContextWindow = cw;
        } else if (payload.type === 'thread_settings_applied' && payload.thread_settings?.model) {
          codexLatestModel = String(payload.thread_settings.model);
        } else if (payload.type === 'task_complete') {
          if (currentTurn) {
            const dur = toSafeNumber(payload.duration_ms);
            if (dur > 0) currentTurn.durationMs = dur;
            if (!currentTurn.assistantReply && typeof payload.last_agent_message === 'string' && payload.last_agent_message.trim()) {
              currentTurn.assistantReply = payload.last_agent_message.trim();
            }
            currentTurn._hasTurnMetrics = true;
            currentTurn.status = 'completed';
            if (ts > currentTurn.endedAt) currentTurn.endedAt = ts;
          }
        } else if (payload.type === 'turn_aborted') {
          if (currentTurn) {
            if (!currentTurn.assistantReply) {
              currentTurn.assistantReply = 'Interrupted by user';
            }
            currentTurn._hasTurnMetrics = true;
            currentTurn.status = 'interrupted';
            for (const st of currentTurn.steps) {
              for (const tc of st.toolCalls) {
                if (tc.status === 'running') tc.status = 'failed';
              }
            }
            if (ts > currentTurn.endedAt) currentTurn.endedAt = ts;
          }
        }
        continue;
      }

      if (record.type === 'token_usage_record') {
        const targetTurn = currentTurn || startNewTurn(ts, '');
        const u = payload.usage && typeof payload.usage === 'object' ? payload.usage : null;
        if (u) {
          const modelStr = String(payload.model || codexLatestModel || '').trim();
          if (modelStr) codexLatestModel = modelStr;
          const inputTokens = toSafeNumber(u.input_tokens);
          const outputTokens = toSafeNumber(u.output_tokens);
          const thinkingTokens = toSafeNumber(u.reasoning_output_tokens);
          const totalTokens = toSafeNumber(u.total_tokens) || inputTokens + outputTokens;
          const cacheHitTokens = toSafeNumber(u.cached_input_tokens);
          const cacheWriteTokens = toSafeNumber(u.cache_write_input_tokens);
          const cacheMissTokens = Math.max(0, inputTokens - cacheHitTokens);
          const stepKey = payload.response_id || `codex-usage-${i}`;
          const step =
            targetTurn.steps[targetTurn.steps.length - 1] ||
            ensureStepInTurn(targetTurn, stepKey, { timestamp: ts, model: modelStr });
          if (!step.model && modelStr) step.model = modelStr;
          step.usage = {
            inputTokens,
            outputTokens,
            thinkingTokens,
            totalTokens,
            cacheHitTokens,
            cacheMissTokens,
            cacheWriteTokens,
            cacheHitRate: computeCacheHitRate(cacheHitTokens, inputTokens),
            credit: 0,
            hasCredit: false,
            durationMs: 0,
            ttftMs: 0,
            finishReason: '',
            model: modelStr,
            modelId: modelStr
          };
          if (ts > targetTurn.endedAt) targetTurn.endedAt = ts;
        }
        continue;
      }

      if (record.type === 'response_item') {
        if (payload.type === 'agent_message') {
          const promptText = extractCodexAgentMessagePrompt(payload.content);
          if (!promptText) continue;
          if (currentTurn && currentTurn.status === 'running' && (currentTurn.steps.length > 0 || currentTurn.assistantReply)) {
            currentTurn.status = 'completed';
          }
          startNewTurn(ts, promptText);
          continue;
        }

        if (payload.type === 'message' && payload.role === 'user') {
          const promptText = extractUserPromptText(payload.content);
          if (!promptText || isCodexInjectedUserText(promptText)) {
            continue;
          }
          if (currentTurn && currentTurn.status === 'running' && (currentTurn.steps.length > 0 || currentTurn.assistantReply)) {
            currentTurn.status = 'completed';
          }
          startNewTurn(ts, promptText);
          continue;
        }

        if (payload.type === 'reasoning' || payload.type === 'magpie_reasoning') {
          const targetTurn = currentTurn || startNewTurn(ts, '');
          if (!targetTurn._hasTurnMetrics) targetTurn.status = 'running';
          const stepKey = payload.id || `codex-step-${targetTurn.steps.length + 1}`;
          const step = ensureStepInTurn(targetTurn, stepKey, { timestamp: ts, model: codexLatestModel });
          const summaryParts = Array.isArray(payload.summary)
            ? payload.summary.map((s) => (typeof s === 'string' ? s : s?.text || '')).filter(Boolean)
            : [];
          const contentText = extractPlainTextFromContent(payload.content);
          const reasoningText = [...summaryParts, contentText].filter(Boolean).join('\n').trim();
          if (reasoningText) {
            step.reasoning = step.reasoning ? `${step.reasoning}\n${reasoningText}` : reasoningText;
          }
          if (ts > targetTurn.endedAt) targetTurn.endedAt = ts;
          continue;
        }

        if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
          const targetTurn = currentTurn || startNewTurn(ts, '');
          if (!targetTurn._hasTurnMetrics) targetTurn.status = 'running';
          const stepKey = payload.id || `codex-call-${targetTurn.steps.length + 1}`;
          const step =
            (targetTurn.steps.length > 0 && !targetTurn.steps[targetTurn.steps.length - 1].assistantText
              ? targetTurn.steps[targetTurn.steps.length - 1]
              : null) || ensureStepInTurn(targetTurn, stepKey, { timestamp: ts, model: codexLatestModel });
          const rawArgs = payload.arguments !== undefined ? payload.arguments : payload.input;
          const parsedInput = tryParseObject(rawArgs);
          const toolCall = {
            callId: payload.call_id || payload.id || `codex-tc-${step.toolCalls.length + 1}`,
            name: String(payload.name || 'Tool'),
            summary: buildToolArgumentsSummary(payload.name, parsedInput || rawArgs, ''),
            argumentsText: formatToolArgumentsDetail(rawArgs),
            status: 'running',
            resultTitle: '',
            resultOutput: '',
            resultTruncated: false,
            resultTotalChars: 0,
            durationMs: 0,
            _requestedAt: ts,
            _rawInput: parsedInput,
            _fileMeta: null,
            _sourceMessageId: '',
            _sourceRequestId: ''
          };
          step.toolCalls.push(toolCall);
          if (toolCall.callId) toolCallById.set(toolCall.callId, toolCall);
          if (ts > targetTurn.endedAt) targetTurn.endedAt = ts;
          continue;
        }

        if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
          const matchedCall = payload.call_id ? toolCallById.get(payload.call_id) : null;
          if (matchedCall) {
            const rawOut =
              typeof payload.output === 'string'
                ? payload.output
                : extractPlainTextFromContent(payload.output) || JSON.stringify(payload.output || '');
            const truncated = truncateText(stripAnsiCodes(rawOut), MAX_TOOL_OUTPUT_CHARS);
            matchedCall.status = 'completed';
            matchedCall.resultOutput = truncated.text;
            matchedCall.resultTruncated = truncated.truncated;
            matchedCall.resultTotalChars = truncated.totalChars;
            if (ts > 0 && matchedCall._requestedAt > 0 && ts >= matchedCall._requestedAt) {
              matchedCall.durationMs = ts - matchedCall._requestedAt;
            }
          }
          if (currentTurn && ts > currentTurn.endedAt) currentTurn.endedAt = ts;
          continue;
        }

        if (payload.type === 'message' && payload.role === 'assistant') {
          const targetTurn = currentTurn || startNewTurn(ts, '');
          const stepKey = payload.id || `codex-msg-${i}`;
          const step =
            (targetTurn.steps.length > 0 && !targetTurn.steps[targetTurn.steps.length - 1].assistantText
              ? targetTurn.steps[targetTurn.steps.length - 1]
              : null) || ensureStepInTurn(targetTurn, stepKey, { timestamp: ts, model: codexLatestModel });
          const replyText = extractPlainTextFromContent(payload.content).trim();
          if (replyText) {
            step.assistantText = step.assistantText ? `${step.assistantText}\n\n${replyText}` : replyText;
            targetTurn.assistantReply = targetTurn.assistantReply
              ? `${targetTurn.assistantReply}\n\n${replyText}`
              : replyText;
          }
          if (payload.phase === 'final_answer' || payload.status === 'completed') {
            targetTurn.status = 'completed';
          }
          if (ts > targetTurn.endedAt) targetTurn.endedAt = ts;
          continue;
        }
      }
    }
  }

  /** 从文本中提取 CodeBuddy 返回末尾附带的 [Agent ID: agent-xxx] */
  const extractAgentIdFromText = (rawText) => {
    const str = String(rawText || '');
    const m = str.match(/\[Agent ID:\s*(agent-[A-Za-z0-9_-]+)\]/i);
    return m ? m[1] : '';
  };

  /** 将原始工具对象清理并附加语义 display 元数据 */
  const finalizeToolCall = (rawTc, containerResultText = '') => {
    const lowerName = String(rawTc.name || '').toLowerCase();
    const isAgentTool =
      lowerName === 'agent' ||
      lowerName === 'task' ||
      lowerName === 'spawn_agent' ||
      lowerName === 'followup_task';
    let subagentId = '';
    let subagentType = '';
    let isSubagentResume = false;

    if (isAgentTool) {
      const inputObj = rawTc._rawInput && typeof rawTc._rawInput === 'object' ? rawTc._rawInput : {};
      const resumeArg = typeof inputObj.resume === 'string' ? inputObj.resume.trim() : '';
      isSubagentResume = lowerName === 'followup_task' || Boolean(resumeArg);
      const linkMeta = rawTc._sourceMessageId ? subagentLinkByMessageId.get(rawTc._sourceMessageId) : null;
      const codexOutputIdMatch = String(rawTc.resultOutput || '').match(
        /"(?:agent_id|thread_id|id)"\s*:\s*"([0-9a-f]{8}-[0-9a-f-]{20,})"/i
      );
      subagentId =
        extractAgentIdFromText(rawTc.resultOutput) ||
        extractAgentIdFromText(containerResultText) ||
        (codexOutputIdMatch ? codexOutputIdMatch[1] : '') ||
        resumeArg ||
        linkMeta?.subagentId ||
        '';
      const rawCodexRole =
        (typeof inputObj.task_name === 'string' && inputObj.task_name.trim()) ||
        (typeof inputObj.agent_type === 'string' && inputObj.agent_type.trim()) ||
        (typeof inputObj.target === 'string' && inputObj.target.trim().split('/').filter(Boolean).pop()) ||
        '';
      subagentType =
        (typeof inputObj.subagent_type === 'string' && inputObj.subagent_type.trim()) ||
        (rawCodexRole ? rawCodexRole.replace(/_/g, '-') : '') ||
        linkMeta?.memberName ||
        '';
      if (subagentType) {
        rawTc._subagentType = subagentType;
      }
    }

    const display = buildToolDisplayMeta(rawTc);
    return {
      callId: rawTc.callId,
      name: rawTc.name,
      summary: rawTc.summary,
      argumentsText: rawTc.argumentsText,
      status: rawTc.status,
      resultTitle: rawTc.resultTitle,
      resultOutput: rawTc.resultOutput,
      resultTruncated: rawTc.resultTruncated,
      resultTotalChars: rawTc.resultTotalChars,
      durationMs: rawTc.durationMs || 0,
      isPtcChild: Boolean(rawTc.isPtcChild),
      subagentId,
      subagentType,
      isSubagentResume,
      requestedAt: rawTc._requestedAt || 0,
      sourceRequestId: rawTc._sourceRequestId || '',
      sourceMessageId: rawTc._sourceMessageId || '',
      display
    };
  };

  // 过滤空轮次、透视展开 PTC 子工具、计算每轮与全会话指标及语义活动流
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

    const finalizedSteps = rawTurn.steps.map((step, idx) => {
      const liftedTools = [];
      const replContainers = [];

      for (const tc of step.toolCalls) {
        const ptcChildren = tc.callId ? ptcChildrenByContainerId.get(tc.callId) : null;
        if (tc.name.toLowerCase() === 'repl' && Array.isArray(ptcChildren) && ptcChildren.length > 0) {
          const desc =
            (typeof tc._rawInput?.description === 'string' && tc._rawInput.description.trim()) ||
            tc.summary ||
            'REPL 批量执行';
          const code = typeof tc._rawInput?.code === 'string' ? tc._rawInput.code : tc.argumentsText;
          replContainers.push({
            callId: tc.callId,
            description: desc,
            code: truncateText(code, MAX_TOOL_ARGS_CHARS).text,
            output: tc.resultOutput || '',
            childCount: ptcChildren.length
          });
          for (const sub of ptcChildren) {
            liftedTools.push(finalizeToolCall(sub, tc.resultOutput || ''));
          }
        } else {
          liftedTools.push(finalizeToolCall(tc));
        }
      }

      const stepObj = {
        id: step.id,
        dedupKey: step.dedupKey,
        stepIndex: idx + 1,
        stepSeq: step.stepSeq || idx + 1,
        timestamp: step.timestamp ? new Date(step.timestamp).toISOString() : null,
        model: step.usage?.model || step.model || '',
        reasoning: step.reasoning,
        toolCalls: liftedTools,
        replContainers,
        assistantText: step.assistantText,
        usage: step.usage
      };
      stepObj.headline = buildStepHeadline(stepObj);
      return stepObj;
    });

    const turnMetrics = aggregateMetricsFromSteps(finalizedSteps);
    const effectiveDurationMs =
      rawTurn.durationMs > 0
        ? rawTurn.durationMs
        : rawTurn.endedAt > rawTurn.startedAt && rawTurn.startedAt > 0
          ? rawTurn.endedAt - rawTurn.startedAt
          : turnMetrics.modelDurationMs;

    const reasoningCount = finalizedSteps.filter((s) => Boolean(s.reasoning)).length;
    const toolCallCount = finalizedSteps.reduce((acc, s) => acc + s.toolCalls.length, 0);
    const { activitySummary, activities } = buildTurnActivities(finalizedSteps);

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

    const isLastRaw = rawTurn === turns[turns.length - 1];
    const hasPendingTool = finalizedSteps.some((s) => s.toolCalls.some((tc) => tc.status === 'running'));
    // 若明确记录了用户中断/中止事件，直接标记为 interrupted；
    // 只有收到 turn-metrics 或最终回复之后不再有新推理/工具调用时才判为 completed；
    // 若模型在轮次中途输出过过渡文本后又继续调用工具，仍必须保持 running
    const status =
      rawTurn.status === 'interrupted'
        ? 'interrupted'
        : isLastRaw && !rawTurn._hasTurnMetrics && (rawTurn.status === 'running' || hasPendingTool)
          ? 'running'
          : 'completed';

    finalizedTurns.push({
      turnIndex: finalizedTurns.length + 1,
      id: rawTurn.id,
      requestId: rawTurn.requestId,
      startedAt: rawTurn.startedAt ? new Date(rawTurn.startedAt).toISOString() : null,
      endedAt: rawTurn.endedAt ? new Date(rawTurn.endedAt).toISOString() : null,
      status,
      turnKind: rawTurn.turnKind || 'user',
      senderLabel: rawTurn.senderLabel || '',
      autoCollapse: Boolean(rawTurn.autoCollapse),
      userPrompt: rawTurn.userPrompt,
      assistantReply: rawTurn.assistantReply,
      reasoningCount,
      toolCallCount,
      durationMs: effectiveDurationMs,
      activitySummary,
      activities,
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
      steps: finalizedSteps.map(({ dedupKey: _ignored, ...rest }) => rest)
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
    storeId: detectedStoreId,
    agentName: detectedAgentName,
    rootRequestId: detectedRootRequestId,
    isSubAgent: detectedIsSubAgent,
    agentColor: detectedAgentColor,
    title: sessionTitle,
    cwd: sessionCwd,
    model: latestModel || codexLatestModel,
    modelId: latestModelId || codexLatestModel,
    modelContextWindow: codexContextWindow || 0,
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

/** 从子 Agent 首条 prompt 提取简短可读描述（当主会话输入被 ref 外置时兜底使用） */
function deriveSubagentFallbackDescription(subTrace) {
  const firstPrompt = String(subTrace?.turns?.[0]?.userPrompt || '').trim();
  if (!firstPrompt) return subTrace?.agentName || '子 Agent 任务';
  const firstLine = firstPrompt.split(/\r?\n/)[0].trim();
  return firstLine.length > 68 ? `${firstLine.slice(0, 68)}…` : firstLine;
}

/** 从子 Agent 完整 trace 中提取轻量实时摘要对象（供主会话行内预览与顶部子 Agent 胶囊使用） */
function buildSubagentBrief(entry, matchedDescription = '', forceRunning = false) {
  const subTrace = entry.trace;
  const subagentId = entry.subagentId || subTrace?.storeId || '';
  const allTurns = subTrace?.turns || [];
  const lastTurn = allTurns[allTurns.length - 1] || null;
  const allActivities = [];
  let totalSteps = 0;
  let totalToolCalls = 0;

  for (const t of allTurns) {
    totalSteps += (t.steps || []).length;
    totalToolCalls += Number(t.toolCallCount || 0);
    for (const act of t.activities || []) {
      allActivities.push(act);
    }
  }

  const lastTurnRunning = Boolean(lastTurn && lastTurn.status === 'running');
  const status = forceRunning || lastTurnRunning ? 'running' : 'completed';
  const previewActivities = allActivities.slice(-4).map((act) => ({
    id: act.id,
    kind: act.kind,
    category: act.category || (act.kind === 'thought' ? 'thought' : 'other'),
    verb: act.verb,
    target: act.target,
    detail: act.detail || '',
    addedLines: act.addedLines ?? null,
    removedLines: act.removedLines ?? null,
    durationMs: act.durationMs || 0,
    status: act.status || 'completed'
  }));
  const latestToolActivity =
    [...previewActivities].reverse().find((item) => item.kind === 'tool') ||
    previewActivities[previewActivities.length - 1] ||
    null;
  const latestActivity =
    status === 'running'
      ? previewActivities[previewActivities.length - 1] || null
      : latestToolActivity;

  const firstStartedAt = allTurns[0]?.startedAt || null;
  const lastEndedAt = lastTurn?.endedAt || entry.updatedAt || null;
  const summary = subTrace?.summary || {};

  return {
    subagentId,
    agentName: subTrace?.agentName || 'subagent',
    agentColor: subTrace?.agentColor || '',
    description: matchedDescription || deriveSubagentFallbackDescription(subTrace),
    model: subTrace?.model || '',
    modelId: subTrace?.modelId || '',
    status,
    turnsCount: allTurns.length,
    stepCount: totalSteps,
    toolCallCount: totalToolCalls,
    startedAt: firstStartedAt,
    endedAt: lastEndedAt,
    updatedAt: entry.updatedAt || lastEndedAt || null,
    durationMs: toSafeNumber(summary.durationMs),
    activitySummary: lastTurn?.activitySummary || '',
    latestActivity,
    previewActivities,
    summary: {
      turns: toSafeNumber(summary.turns),
      modelCalls: toSafeNumber(summary.modelCalls),
      inputTokens: toSafeNumber(summary.inputTokens),
      outputTokens: toSafeNumber(summary.outputTokens),
      thinkingTokens: toSafeNumber(summary.thinkingTokens),
      totalTokens: toSafeNumber(summary.totalTokens),
      latestContextTokens: toSafeNumber(summary.latestContextTokens),
      cacheHitTokens: toSafeNumber(summary.cacheHitTokens),
      cacheMissTokens: toSafeNumber(summary.cacheMissTokens),
      cacheWriteTokens: toSafeNumber(summary.cacheWriteTokens),
      cacheHitRate: summary.cacheHitRate ?? null,
      credit: roundDecimal(toSafeNumber(summary.credit), 4),
      hasCredit: Boolean(summary.hasCredit),
      durationMs: toSafeNumber(summary.durationMs)
    }
  };
}

/**
 * 纯函数：将扫描到的子 Agent trace 列表关联到主会话 trace 上。
 * - 自动回填主会话 turns[].activities[] 与 steps[].toolCalls[] 中的 Agent 动作实时摘要（subagentRef）
 * - 生成 trace.subagents[] 顶部胶囊与详情列表
 * - 生成 trace.combinedSummary（主 + 全部子 Agent 去重合并真实总积分与 Token，附主/子拆分明细）
 * - 不原地修改入参 mainTrace，安全兼容进程级缓存
 */
export function attachSubagentTracesToMainTrace(mainTrace, subagentEntries = []) {
  if (!mainTrace || typeof mainTrace !== 'object') return mainTrace;
  const entries = Array.isArray(subagentEntries) ? subagentEntries.filter((e) => e && e.trace) : [];

  const mainSummary = mainTrace.summary || {};
  if (entries.length === 0) {
    return {
      ...mainTrace,
      subagents: [],
      combinedSummary: {
        total: {
          credit: roundDecimal(toSafeNumber(mainSummary.credit), 4),
          hasCredit: Boolean(mainSummary.hasCredit),
          inputTokens: toSafeNumber(mainSummary.inputTokens),
          outputTokens: toSafeNumber(mainSummary.outputTokens),
          thinkingTokens: toSafeNumber(mainSummary.thinkingTokens),
          totalTokens: toSafeNumber(mainSummary.totalTokens),
          cacheHitTokens: toSafeNumber(mainSummary.cacheHitTokens),
          cacheMissTokens: toSafeNumber(mainSummary.cacheMissTokens),
          cacheHitRate: mainSummary.cacheHitRate ?? null,
          modelCalls: toSafeNumber(mainSummary.modelCalls)
        },
        main: {
          credit: roundDecimal(toSafeNumber(mainSummary.credit), 4),
          hasCredit: Boolean(mainSummary.hasCredit),
          totalTokens: toSafeNumber(mainSummary.totalTokens),
          inputTokens: toSafeNumber(mainSummary.inputTokens),
          cacheHitRate: mainSummary.cacheHitRate ?? null
        },
        subagents: {
          count: 0,
          runningCount: 0,
          credit: 0,
          hasCredit: false,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          cacheHitTokens: 0,
          cacheMissTokens: 0,
          cacheHitRate: null,
          modelCalls: 0
        }
      }
    };
  }

  const entryById = new Map();
  const entryList = [];
  for (const raw of entries) {
    const id = String(raw.subagentId || raw.trace?.storeId || '').trim();
    if (!id || entryById.has(id)) continue;
    const firstTurnStart = raw.trace?.turns?.[0]?.startedAt ? Date.parse(raw.trace.turns[0].startedAt) || 0 : 0;
    const normalized = {
      ...raw,
      subagentId: id,
      _firstStartMs: firstTurnStart,
      _rootRequestId: raw.trace?.rootRequestId || '',
      _agentName: raw.trace?.agentName || ''
    };
    entryById.set(id, normalized);
    entryList.push(normalized);
  }

  // 第一遍：匹配主会话每次 Agent 工具调用到具体的 subagentId，并记录描述与运行状态
  const matchedDescById = new Map();
  const runningCallById = new Set();
  const callToSubagentId = new Map(); // callId -> subagentId
  const claimedEntryIds = new Set();

  for (const turn of mainTrace.turns || []) {
    for (const act of turn.activities || []) {
      if (act.kind !== 'tool' || act.category !== 'agent') continue;
      if (act.status === 'failed' && !act.subagentId) continue;

      let matched = act.subagentId ? entryById.get(act.subagentId) : null;
      if (!matched) {
        // 兜底匹配（用于运行中尚未写完 result / credit-usage 的子 Agent）：按 rootRequestId + agentName + 启动时间差匹配
        const actReqId = act.sourceRequestId || turn.requestId || '';
        const actStart = toSafeNumber(act.requestedAt);
        const candidates = entryList.filter((cand) => {
          if (act.subagentType && cand._agentName && cand._agentName !== act.subagentType) return false;
          if (actReqId && cand._rootRequestId && cand._rootRequestId !== actReqId) return false;
          if (!act.isSubagentResume && actStart > 0 && cand._firstStartMs > 0) {
            const diff = cand._firstStartMs - actStart;
            if (diff < -5000 || diff > 120_000) return false;
          }
          return true;
        });
        const unclaimed = candidates.filter((c) => !claimedEntryIds.has(c.subagentId));
        const pool = unclaimed.length > 0 ? unclaimed : candidates;
        if (pool.length > 0) {
          pool.sort((a, b) => Math.abs((a._firstStartMs || 0) - actStart) - Math.abs((b._firstStartMs || 0) - actStart));
          matched = pool[0];
        }
      }

      if (matched) {
        claimedEntryIds.add(matched.subagentId);
        callToSubagentId.set(act.callId, matched.subagentId);
        if (act.status === 'running') {
          runningCallById.add(matched.subagentId);
        }
        const cleanTarget = String(act.target || '').trim();
        if (
          cleanTarget &&
          !cleanTarget.startsWith('{') &&
          !cleanTarget.includes('tool-results/') &&
          cleanTarget !== '子 Agent 任务' &&
          cleanTarget !== matched._agentName &&
          !matchedDescById.has(matched.subagentId)
        ) {
          matchedDescById.set(matched.subagentId, cleanTarget);
        }
      }
    }
  }

  // 构造子 Agent 轻量摘要表（按启动时间升序排列，便于顶部胶囊条自然呈现阶段顺序）
  const briefById = new Map();
  const subagentBriefs = entryList
    .slice()
    .sort((a, b) => (a._firstStartMs || 0) - (b._firstStartMs || 0))
    .map((entry) => {
      const brief = buildSubagentBrief(
        entry,
        matchedDescById.get(entry.subagentId) || '',
        runningCallById.has(entry.subagentId)
      );
      briefById.set(entry.subagentId, brief);
      return brief;
    });

  // 回填主会话 turns[].activities[] 与 steps[].toolCalls[] 的 subagentRef
  const enhancedTurns = (mainTrace.turns || []).map((turn) => {
    const nextActivities = (turn.activities || []).map((act) => {
      if (act.kind !== 'tool' || act.category !== 'agent') return act;
      const matchedId = callToSubagentId.get(act.callId) || act.subagentId || '';
      const brief = matchedId ? briefById.get(matchedId) : null;
      if (!brief) return act;
      const targetLooksRaw =
        !act.target || act.target.startsWith('{') || act.target.includes('tool-results/') || act.target === '子 Agent 任务';
      return {
        ...act,
        subagentId: brief.subagentId,
        subagentType: act.subagentType || brief.agentName,
        target: targetLooksRaw ? brief.description : act.target,
        detail: act.detail || brief.agentName,
        subagentRef: {
          subagentId: brief.subagentId,
          agentName: brief.agentName,
          model: brief.model,
          status: act.status === 'running' || brief.status === 'running' ? 'running' : 'completed',
          turnsCount: brief.turnsCount,
          stepCount: brief.stepCount,
          toolCallCount: brief.toolCallCount,
          credit: brief.summary.credit,
          hasCredit: brief.summary.hasCredit,
          totalTokens: brief.summary.totalTokens,
          cacheHitRate: brief.summary.cacheHitRate,
          durationMs: brief.durationMs,
          activitySummary: brief.activitySummary,
          latestActivity: brief.latestActivity,
          previewActivities: brief.previewActivities
        }
      };
    });

    const nextSteps = (turn.steps || []).map((step) => {
      const nextTools = (step.toolCalls || []).map((tc) => {
        const matchedId = callToSubagentId.get(tc.callId) || tc.subagentId || '';
        const brief = matchedId ? briefById.get(matchedId) : null;
        if (!brief) return tc;
        return {
          ...tc,
          subagentId: brief.subagentId,
          subagentType: tc.subagentType || brief.agentName
        };
      });
      return { ...step, toolCalls: nextTools };
    });

    return {
      ...turn,
      activities: nextActivities,
      steps: nextSteps
    };
  });

  // 汇总主 + 全部子 Agent 的真实总消耗（按 subagentId 去重）
  let subCredit = 0;
  let subHasCredit = false;
  let subInputTokens = 0;
  let subOutputTokens = 0;
  let subThinkingTokens = 0;
  let subTotalTokens = 0;
  let subCacheHitTokens = 0;
  let subCacheMissTokens = 0;
  let subModelCalls = 0;
  let subRunningCount = 0;

  for (const brief of subagentBriefs) {
    const s = brief.summary;
    if (brief.status === 'running') subRunningCount += 1;
    if (s.hasCredit) {
      subCredit += s.credit;
      subHasCredit = true;
    }
    subInputTokens += s.inputTokens;
    subOutputTokens += s.outputTokens;
    subThinkingTokens += s.thinkingTokens;
    subTotalTokens += s.totalTokens;
    subCacheHitTokens += s.cacheHitTokens;
    subCacheMissTokens += s.cacheMissTokens;
    subModelCalls += s.modelCalls;
  }

  const totalInputTokens = toSafeNumber(mainSummary.inputTokens) + subInputTokens;
  const totalOutputTokens = toSafeNumber(mainSummary.outputTokens) + subOutputTokens;
  const totalThinkingTokens = toSafeNumber(mainSummary.thinkingTokens) + subThinkingTokens;
  const totalTokens = toSafeNumber(mainSummary.totalTokens) + subTotalTokens;
  const totalCacheHitTokens = toSafeNumber(mainSummary.cacheHitTokens) + subCacheHitTokens;
  const totalCacheMissTokens = toSafeNumber(mainSummary.cacheMissTokens) + subCacheMissTokens;
  const totalHasCredit = Boolean(mainSummary.hasCredit || subHasCredit);
  const totalCredit = roundDecimal(toSafeNumber(mainSummary.credit) + subCredit, 4);

  return {
    ...mainTrace,
    turns: enhancedTurns,
    subagents: subagentBriefs,
    combinedSummary: {
      total: {
        credit: totalCredit,
        hasCredit: totalHasCredit,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        thinkingTokens: totalThinkingTokens,
        totalTokens,
        cacheHitTokens: totalCacheHitTokens,
        cacheMissTokens: totalCacheMissTokens,
        cacheHitRate: computeCacheHitRate(totalCacheHitTokens, totalInputTokens),
        modelCalls: toSafeNumber(mainSummary.modelCalls) + subModelCalls
      },
      main: {
        credit: roundDecimal(toSafeNumber(mainSummary.credit), 4),
        hasCredit: Boolean(mainSummary.hasCredit),
        totalTokens: toSafeNumber(mainSummary.totalTokens),
        inputTokens: toSafeNumber(mainSummary.inputTokens),
        outputTokens: toSafeNumber(mainSummary.outputTokens),
        thinkingTokens: toSafeNumber(mainSummary.thinkingTokens),
        cacheHitTokens: toSafeNumber(mainSummary.cacheHitTokens),
        cacheMissTokens: toSafeNumber(mainSummary.cacheMissTokens),
        cacheHitRate: mainSummary.cacheHitRate ?? null,
        modelCalls: toSafeNumber(mainSummary.modelCalls)
      },
      subagents: {
        count: subagentBriefs.length,
        runningCount: subRunningCount,
        credit: roundDecimal(subCredit, 4),
        hasCredit: subHasCredit,
        totalTokens: subTotalTokens,
        inputTokens: subInputTokens,
        outputTokens: subOutputTokens,
        thinkingTokens: subThinkingTokens,
        cacheHitTokens: subCacheHitTokens,
        cacheMissTokens: subCacheMissTokens,
        cacheHitRate: computeCacheHitRate(subCacheHitTokens, subInputTokens),
        modelCalls: subModelCalls
      }
    }
  };
}

/**
 * 轻量高速会话消耗统计解析器（专用于按需目录/需求用量统计，不构造完整思考正文与工具输出）。
 * 复用 extractStepUsage 与 messageId 去重逻辑，确保统计口径与思考链路 100% 一致，同时按模型维度拆分。
 */
export function summarizeSessionUsageJsonl(jsonlText, options = {}) {
  const text = String(jsonlText || '');
  const lines = text.split(/\r?\n/);

  let detectedProvider = options.provider || '';
  let detectedSessionId = options.sessionId || '';
  let detectedStoreId = '';
  let detectedAgentName = '';
  let isSubAgent = false;
  let sessionCwd = '';
  let sessionTitle = '';
  let firstUserPrompt = '';
  let startedAtMs = 0;
  let endedAtMs = 0;
  let turns = 0;

  const countedStepKeys = new Set();
  const modelMap = new Map(); // modelKey -> bucket

  let totalModelCalls = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  let totalTokens = 0;
  let totalCacheHitTokens = 0;
  let totalCacheMissTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalCredit = 0;
  let hasCredit = false;
  let latestModel = '';

  const recordUsage = (dedupKey, usage) => {
    if (!usage) return;
    if (dedupKey && countedStepKeys.has(dedupKey)) return;
    if (dedupKey) countedStepKeys.add(dedupKey);

    totalModelCalls += 1;
    totalInputTokens += usage.inputTokens;
    totalOutputTokens += usage.outputTokens;
    totalThinkingTokens += usage.thinkingTokens;
    totalTokens += usage.totalTokens;
    totalCacheHitTokens += usage.cacheHitTokens;
    totalCacheMissTokens += usage.cacheMissTokens;
    totalCacheWriteTokens += usage.cacheWriteTokens;
    if (usage.hasCredit) {
      totalCredit += usage.credit;
      hasCredit = true;
    }

    const modelLabel = String(usage.model || usage.modelId || '未知模型').trim() || '未知模型';
    const modelId = String(usage.modelId || usage.model || '').trim();
    latestModel = modelLabel;
    const bucketKey = (modelId || modelLabel).toLowerCase();
    let bucket = modelMap.get(bucketKey);
    if (!bucket) {
      bucket = {
        model: modelLabel,
        modelId: modelId || modelLabel,
        modelCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0,
        cacheWriteTokens: 0,
        credit: 0,
        hasCredit: false
      };
      modelMap.set(bucketKey, bucket);
    }
    bucket.modelCalls += 1;
    bucket.inputTokens += usage.inputTokens;
    bucket.outputTokens += usage.outputTokens;
    bucket.thinkingTokens += usage.thinkingTokens;
    bucket.totalTokens += usage.totalTokens;
    bucket.cacheHitTokens += usage.cacheHitTokens;
    bucket.cacheMissTokens += usage.cacheMissTokens;
    bucket.cacheWriteTokens += usage.cacheWriteTokens;
    if (usage.hasCredit) {
      bucket.credit += usage.credit;
      bucket.hasCredit = true;
    }
  };

  let codexContextWindow = 0;
  let codexLatestModel = '';
  let codexOwnThreadId = '';
  let codexParentThreadId = '';
  let codexOwnAgentPath = '';
  let skippingCodexForkPrefix = false;

  const extractCodexAgentMessagePrompt = (content) => {
    const raw = extractUserPromptText(content);
    if (!raw) return '';
    const payloadIdx = raw.indexOf('\nPayload:\n');
    if (payloadIdx >= 0) {
      return raw.slice(payloadIdx + '\nPayload:\n'.length).trim() || raw;
    }
    return raw;
  };

  const isCodexInjectedUserText = (text) => {
    const trimmed = String(text || '').trim();
    if (!trimmed) return true;
    return (
      trimmed.startsWith('# AGENTS.md instructions') ||
      trimmed.startsWith('<environment_context>') ||
      trimmed.startsWith('<INSTRUCTIONS>') ||
      trimmed.startsWith('<permissions instructions>') ||
      trimmed.startsWith('<collaboration_mode>') ||
      trimmed.startsWith('<skills_instructions>')
    );
  };

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i].trim();
    if (!rawLine) continue;
    // 快速跳过既无 usage 也非元数据的超长工具结果行，降低大文件 JSON.parse 开销
    if (
      rawLine.includes('"type":"ptc-execution"') ||
      rawLine.includes('"type":"function_call_result"') ||
      rawLine.includes('"type":"credit-usage"')
    ) {
      continue;
    }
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
    if (!detectedStoreId && typeof record.storeId === 'string' && record.storeId) {
      detectedStoreId = record.storeId;
    }
    if (!sessionCwd && typeof record.cwd === 'string' && record.cwd) {
      sessionCwd = record.cwd;
    }
    const ts =
      typeof record.timestamp === 'number'
        ? record.timestamp
        : typeof record.timestamp === 'string'
          ? Date.parse(record.timestamp) || 0
          : 0;
    if (ts > 0) {
      if (!startedAtMs || ts < startedAtMs) startedAtMs = ts;
      if (ts > endedAtMs) endedAtMs = ts;
    }

    if (record.type === 'ai-title' && typeof record.title === 'string' && record.title.trim()) {
      sessionTitle = record.title.trim();
      continue;
    }
    if (record.type === 'summary' && !sessionTitle && typeof record.summary === 'string' && record.summary.trim()) {
      sessionTitle = record.summary.trim();
      continue;
    }

    const pd = record.providerData && typeof record.providerData === 'object' ? record.providerData : null;
    if (pd) {
      if (!detectedAgentName && typeof pd.agent === 'string' && pd.agent && pd.agent !== 'cli') {
        detectedAgentName = pd.agent;
      }
      if (pd.isSubAgent) isSubAgent = true;
    }

    // CodeBuddy 格式
    if (record.type === 'message' && record.role === 'user') {
      if (!detectedProvider) detectedProvider = 'codebuddy';
      const promptText = extractUserPromptText(record.content);
      if (promptText) {
        turns += 1;
        if (!firstUserPrompt) firstUserPrompt = promptText;
      }
      continue;
    }
    if (record.type === 'function_call' || (record.type === 'message' && record.role === 'assistant')) {
      if (!detectedProvider) detectedProvider = 'codebuddy';
      const usage = extractStepUsage(record);
      if (usage) {
        const reqId = pd?.conversationRequestId || extractRequestIdFromMeta(record) || '';
        const stepKey = pd?.messageId || (reqId && pd?.stepSeq ? `${reqId}:step-${pd.stepSeq}` : record.id);
        recordUsage(stepKey, usage);
      }
      continue;
    }

    // Claude Code 格式
    if (record.type === 'user' && record.message) {
      if (!detectedProvider) detectedProvider = 'claude';
      const cList = Array.isArray(record.message.content) ? record.message.content : null;
      const isToolResult = cList && cList.some((b) => b?.type === 'tool_result');
      if (!isToolResult) {
        const promptText = extractUserPromptText(record.message.content);
        if (promptText) {
          turns += 1;
          if (!firstUserPrompt) firstUserPrompt = promptText;
        }
      }
      continue;
    }
    if (record.type === 'assistant' && record.message) {
      if (!detectedProvider) detectedProvider = 'claude';
      const usage = extractStepUsage(record);
      if (usage) {
        const stepKey = record.message.id || record.uuid || `claude-${i}`;
        recordUsage(stepKey, usage);
      }
      continue;
    }

    // Codex CLI rollout-*.jsonl 格式
    if (record.type === 'session_meta' && record.payload) {
      if (!detectedProvider) detectedProvider = 'codex';
      const metaId = String(record.payload.id || record.payload.session_id || '');
      const subMeta = record.payload.source?.subagent?.thread_spawn;
      if (!codexOwnThreadId && (subMeta || record.payload.thread_source === 'subagent')) {
        isSubAgent = true;
        codexOwnThreadId = metaId;
        codexParentThreadId = String(subMeta?.parent_thread_id || '');
        if (!detectedSessionId && metaId) detectedSessionId = metaId;
        if (!sessionCwd && record.payload.cwd) sessionCwd = String(record.payload.cwd);
        const rawPath = String(subMeta?.agent_path || record.payload.agent_path || '').trim();
        if (rawPath) codexOwnAgentPath = rawPath;
        const lastSeg = rawPath ? rawPath.split('/').filter(Boolean).pop() : '';
        const normRole = lastSeg ? lastSeg.replace(/_/g, '-') : '';
        if (!detectedAgentName && (normRole || subMeta?.agent_nickname || record.payload.agent_nickname)) {
          detectedAgentName = normRole || String(subMeta?.agent_nickname || record.payload.agent_nickname);
        }
        continue;
      }
      if (isSubAgent && codexParentThreadId && metaId === codexParentThreadId) {
        skippingCodexForkPrefix = true;
        continue;
      }
      if (!detectedSessionId && metaId) detectedSessionId = metaId;
      if (!sessionCwd && record.payload.cwd) sessionCwd = String(record.payload.cwd);
      continue;
    }
    if (skippingCodexForkPrefix) {
      const p = record.payload || {};
      const isOwnStart =
        (record.type === 'event_msg' && p.type === 'thread_settings_applied' && p.thread_id === codexOwnThreadId) ||
        (record.type === 'response_item' && p.type === 'agent_message' && codexOwnAgentPath && p.recipient === codexOwnAgentPath) ||
        (record.type === 'token_usage_record' && p.thread_id === codexOwnThreadId);
      if (!isOwnStart) continue;
      skippingCodexForkPrefix = false;
    }
    if (record.type === 'response_item' && record.payload?.type === 'agent_message') {
      if (!detectedProvider) detectedProvider = 'codex';
      const raw = extractUserPromptText(record.payload.content);
      const idx = raw.indexOf('\nPayload:\n');
      const promptText = (idx >= 0 ? raw.slice(idx + '\nPayload:\n'.length) : raw).trim();
      if (promptText) {
        turns += 1;
        if (!firstUserPrompt) firstUserPrompt = promptText;
      }
      continue;
    }
    if (record.type === 'response_item' && record.payload?.type === 'message' && record.payload?.role === 'user') {
      if (!detectedProvider) detectedProvider = 'codex';
      const promptText = extractUserPromptText(record.payload.content);
      const trimmed = String(promptText || '').trim();
      if (
        trimmed &&
        !trimmed.startsWith('# AGENTS.md instructions') &&
        !trimmed.startsWith('<environment_context>') &&
        !trimmed.startsWith('<INSTRUCTIONS>') &&
        !trimmed.startsWith('<permissions instructions>') &&
        !trimmed.startsWith('<collaboration_mode>') &&
        !trimmed.startsWith('<skills_instructions>')
      ) {
        turns += 1;
        if (!firstUserPrompt) firstUserPrompt = trimmed;
      }
      continue;
    }
    if (record.type === 'token_usage_record' && record.payload?.usage) {
      if (!detectedProvider) detectedProvider = 'codex';
      const u = record.payload.usage;
      const modelStr = String(record.payload.model || '').trim();
      const inputTokens = toSafeNumber(u.input_tokens);
      const outputTokens = toSafeNumber(u.output_tokens);
      const thinkingTokens = toSafeNumber(u.reasoning_output_tokens);
      const totalTokens = toSafeNumber(u.total_tokens) || inputTokens + outputTokens;
      const cacheHitTokens = toSafeNumber(u.cached_input_tokens);
      const cacheWriteTokens = toSafeNumber(u.cache_write_input_tokens);
      const cacheMissTokens = Math.max(0, inputTokens - cacheHitTokens);
      if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
        const stepKey = record.payload.response_id || `codex-usage-${i}`;
        recordUsage(stepKey, {
          inputTokens,
          outputTokens,
          thinkingTokens,
          totalTokens,
          cacheHitTokens,
          cacheMissTokens,
          cacheWriteTokens,
          credit: 0,
          hasCredit: false,
          model: modelStr,
          modelId: modelStr
        });
      }
    }
  }

  const models = Array.from(modelMap.values())
    .map((b) => ({
      ...b,
      credit: roundDecimal(b.credit, 4),
      cacheHitRate: computeCacheHitRate(b.cacheHitTokens, b.inputTokens)
    }))
    .sort((a, b) => (b.credit - a.credit) || (b.totalTokens - a.totalTokens));

  return {
    provider: detectedProvider || 'unknown',
    sessionId: detectedSessionId,
    storeId: detectedStoreId,
    agentName: detectedAgentName,
    isSubAgent,
    cwd: sessionCwd,
    title: sessionTitle || firstUserPrompt || '',
    model: latestModel || models[0]?.model || '',
    turns,
    startedAt: startedAtMs ? new Date(startedAtMs).toISOString() : null,
    endedAt: endedAtMs ? new Date(endedAtMs).toISOString() : null,
    summary: {
      turns,
      modelCalls: totalModelCalls,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      thinkingTokens: totalThinkingTokens,
      totalTokens,
      cacheHitTokens: totalCacheHitTokens,
      cacheMissTokens: totalCacheMissTokens,
      cacheWriteTokens: totalCacheWriteTokens,
      cacheHitRate: computeCacheHitRate(totalCacheHitTokens, totalInputTokens),
      credit: roundDecimal(totalCredit, 4),
      hasCredit
    },
    models
  };
}

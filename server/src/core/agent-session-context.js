import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  attachSubagentTracesToMainTrace,
  parseSessionTraceJsonl
} from './session-trace-parser.js';

const MODEL_PREF_CACHE_TTL_MS = 30_000;
const PROJECT_DIR_INDEX_TTL_MS = 15_000;
const TAIL_READ_BYTES = 196 * 1024;
const HEAD_META_READ_BYTES = 24 * 1024;
const MAX_TRACE_FILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_CONTEXT_WINDOW = 200_000;

let cachedModelMeta = { value: null, expiresAt: 0 };
const projectDirIndexCache = new Map(); // rootDir -> { entries: [{ name, normKey, fullPath }], expiresAt }
const sessionFileParseCache = new Map(); // filePath -> { mtimeMs, size, parsed }
const sessionTraceCache = new Map(); // filePath -> { mtimeMs, size, trace }
const sessionHeadMetaCache = new Map(); // filePath -> { mtimeMs, size, title }

/** 把路径归一化成只保留字母/数字/中文的比较键，兼容 CodeBuddy 与 Claude 的目录名编码差异 */
function normalizePathCompareKey(rawPath) {
  return String(rawPath || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z]:[\\/]+/, (match) => `${match[0]}-`)
    .replace(/[:\\/_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** 解析形如 "1M" / "960K" / "200k" / "128000" 的上下文长度字符串 */
export function parseContextLengthText(rawText) {
  if (typeof rawText === 'number' && Number.isFinite(rawText) && rawText > 0) {
    return Math.round(rawText);
  }
  const text = String(rawText || '').trim();
  if (!text) return 0;
  const match = text.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (!match) return 0;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const unit = (match[2] || '').toLowerCase();
  if (unit === 'm') return Math.round(num * 1_000_000);
  if (unit === 'k') return Math.round(num * 1_000);
  return Math.round(num);
}

/** 将 token 数格式化为紧凑人类可读文本（如 226.3K / 1M / 12.4K） */
export function formatTokenCount(tokens) {
  const n = Number(tokens || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) {
    const val = n / 1_000_000;
    return Number.isInteger(val) ? `${val}M` : `${val.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const val = n / 1_000;
    return val >= 100 && Math.abs(val - Math.round(val)) < 0.05
      ? `${Math.round(val)}K`
      : `${val.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.round(n));
}

function loadCodeBuddyModelMeta() {
  const now = Date.now();
  if (cachedModelMeta.value && cachedModelMeta.expiresAt > now) {
    return cachedModelMeta.value;
  }

  const cbHome = path.join(os.homedir(), '.codebuddy');
  const modelWindowMap = new Map(); // lowerModelId -> tokens
  const workspaceModelMap = new Map(); // normalizedPathKey -> modelId
  let globalDefaultModel = '';

  const recordModelWindow = (modelId, rawLen) => {
    const key = String(modelId || '').trim().toLowerCase();
    const tokens = parseContextLengthText(rawLen);
    if (key && tokens >= 8000) {
      modelWindowMap.set(key, tokens);
    }
  };

  try {
    const settingsPath = path.join(cbHome, 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const settingsObj = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (typeof settingsObj?.model === 'string' && settingsObj.model.trim()) {
        globalDefaultModel = settingsObj.model.trim();
      }
    }
  } catch {
    // 忽略损坏配置
  }

  try {
    const prefV2Path = path.join(cbHome, 'chat-model-preferences-v2.json');
    if (fs.existsSync(prefV2Path)) {
      const pref = JSON.parse(fs.readFileSync(prefV2Path, 'utf8'));
      if (typeof pref?.global?.lastModelId === 'string' && pref.global.lastModelId.trim()) {
        if (!globalDefaultModel) globalDefaultModel = pref.global.lastModelId.trim();
      }
      const collectByModel = (byModel) => {
        if (!byModel || typeof byModel !== 'object') return;
        for (const [mId, info] of Object.entries(byModel)) {
          recordModelWindow(mId, info?.contextLength);
        }
      };
      collectByModel(pref?.global?.byModel);
      if (pref?.workspaces && typeof pref.workspaces === 'object') {
        for (const [wsPath, wsInfo] of Object.entries(pref.workspaces)) {
          if (typeof wsInfo?.lastModelId === 'string' && wsInfo.lastModelId.trim()) {
            workspaceModelMap.set(normalizePathCompareKey(wsPath), wsInfo.lastModelId.trim());
          }
          collectByModel(wsInfo?.byModel);
        }
      }
    }
  } catch {
    // 忽略
  }

  const value = { modelWindowMap, workspaceModelMap, globalDefaultModel };
  cachedModelMeta = { value, expiresAt: now + MODEL_PREF_CACHE_TTL_MS };
  return value;
}

/** 从终端输出底部状态栏识别当前生效模型名（如 "deepseek-v4.1-flash high · ← for agents"） */
export function extractModelNameFromTerminalOutput(terminalOutput) {
  const tail = String(terminalOutput || '').slice(-1000);
  if (!tail) return '';
  const lines = tail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse();

  for (const line of lines.slice(0, 6)) {
    const cbMatch = line.match(/^([a-z0-9][a-z0-9._-]{2,48})(?:\s+(?:low|medium|high|max|auto))?\s*·/i);
    if (cbMatch) return cbMatch[1];
  }
  return '';
}

function resolveModelContextWindow(modelName, modelWindowMap) {
  const key = String(modelName || '').trim().toLowerCase();
  if (key && modelWindowMap.has(key)) {
    return modelWindowMap.get(key);
  }
  // 常见主流模型兜底窗口
  if (key.includes('gemini-2.5') || key.includes('gemini-3') || key.includes('kimi-k') || key.includes('glm-5')) {
    return 1_000_000;
  }
  if (key.includes('deepseek-v4')) return 1_000_000;
  if (key.includes('claude')) return 200_000;
  return DEFAULT_CONTEXT_WINDOW;
}

function listProjectDirIndex(projectsRootDir) {
  const now = Date.now();
  const cached = projectDirIndexCache.get(projectsRootDir);
  if (cached && cached.expiresAt > now) {
    return cached.entries;
  }
  const entries = [];
  if (fs.existsSync(projectsRootDir)) {
    try {
      for (const dirent of fs.readdirSync(projectsRootDir, { withFileTypes: true })) {
        if (!dirent.isDirectory()) continue;
        entries.push({
          name: dirent.name,
          normKey: normalizePathCompareKey(dirent.name),
          fullPath: path.join(projectsRootDir, dirent.name)
        });
      }
    } catch {
      // 忽略权限问题
    }
  }
  projectDirIndexCache.set(projectsRootDir, { entries, expiresAt: now + PROJECT_DIR_INDEX_TTL_MS });
  return entries;
}

function getDefaultCandidateRoots() {
  return [
    { provider: 'codebuddy', root: path.join(os.homedir(), '.codebuddy', 'projects') },
    { provider: 'claude', root: path.join(os.homedir(), '.claude', 'projects') }
  ];
}

/** 紧凑清理单行标题摘要 */
function normalizeCompactTitle(rawText, maxLen = 48) {
  const oneLine = String(rawText || '')
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return '';
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

/** 轻量读取会话文件头部 24KB，提取 ai-title 或首条用户提问摘要（带 mtime+size 缓存） */
function readSessionFilePreviewTitle(filePath, mtimeMs, size) {
  const cached = sessionHeadMetaCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.title;
  }
  let title = '';
  try {
    const readLen = Math.min(size, HEAD_META_READ_BYTES);
    const buffer = Buffer.alloc(readLen);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buffer, 0, readLen, 0);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buffer.toString('utf8').split(/\r?\n/);
    let firstUserPrompt = '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type === 'ai-title' && typeof obj.title === 'string' && obj.title.trim()) {
        title = normalizeCompactTitle(obj.title);
        break;
      }
      if (!firstUserPrompt && obj.type === 'message' && obj.role === 'user') {
        const content = obj.content;
        if (typeof content === 'string') {
          const cleaned = normalizeCompactTitle(content);
          if (cleaned && !cleaned.startsWith('<')) firstUserPrompt = cleaned;
        } else if (Array.isArray(content)) {
          for (const item of content) {
            const cleaned = normalizeCompactTitle(item?.text || item?.content || '');
            if (cleaned && !cleaned.startsWith('<')) {
              firstUserPrompt = cleaned;
              break;
            }
          }
        }
      } else if (!firstUserPrompt && obj.type === 'user' && obj.message) {
        const content = obj.message.content;
        if (typeof content === 'string') {
          const cleaned = normalizeCompactTitle(content);
          if (cleaned && !cleaned.startsWith('<')) firstUserPrompt = cleaned;
        } else if (Array.isArray(content)) {
          for (const item of content) {
            if (item?.type === 'text' && typeof item.text === 'string') {
              const cleaned = normalizeCompactTitle(item.text);
              if (cleaned && !cleaned.startsWith('<')) {
                firstUserPrompt = cleaned;
                break;
              }
            }
          }
        }
      }
    }
    if (!title && firstUserPrompt) {
      title = firstUserPrompt;
    }
  } catch {
    // 忽略读取失败
  }
  sessionHeadMetaCache.set(filePath, { mtimeMs, size, title });
  return title;
}

/** 列出指定工作目录下的全部 .jsonl 会话文件（按最近修改时间倒序） */
export function listSessionFilesForCwd(cwd, { candidateRoots, limit = 20 } = {}) {
  const targetNormKey = normalizePathCompareKey(cwd);
  if (!targetNormKey) return [];

  const roots = Array.isArray(candidateRoots) && candidateRoots.length > 0
    ? candidateRoots
    : getDefaultCandidateRoots();

  const matches = [];
  for (const { provider, root } of roots) {
    const dirEntries = listProjectDirIndex(root);
    const matchedDir = dirEntries.find((entry) => entry.normKey === targetNormKey);
    if (!matchedDir) continue;
    try {
      const files = fs.readdirSync(matchedDir.fullPath, { withFileTypes: true });
      for (const fileEnt of files) {
        if (!fileEnt.isFile() || !fileEnt.name.endsWith('.jsonl')) continue;
        const fullFilePath = path.join(matchedDir.fullPath, fileEnt.name);
        const stat = fs.statSync(fullFilePath);
        if (stat.size <= 0) continue;
        matches.push({
          provider,
          filePath: fullFilePath,
          sessionId: fileEnt.name.replace(/\.jsonl$/i, ''),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          updatedAt: new Date(stat.mtimeMs).toISOString()
        });
      }
    } catch {
      // 忽略读取异常
    }
  }

  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limited = limit > 0 ? matches.slice(0, limit) : matches;
  return limited.map((item) => ({
    ...item,
    title: readSessionFilePreviewTitle(item.filePath, item.mtimeMs, item.size)
  }));
}

/** 找出给定 cwd 下最新活跃的 .jsonl 会话文件（兼容 CodeBuddy 与 Claude Code） */
function findLatestSessionFileForCwd(cwd, candidateRoots) {
  const list = listSessionFilesForCwd(cwd, { candidateRoots, limit: 1 });
  return list[0] || null;
}

/** 从单条 JSONL 对象提取当前上下文总 token 与模型名 */
function extractUsageFromRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const usage = record.message?.usage || record.usage || null;
  if (!usage || typeof usage !== 'object') return null;

  const inputTokens = Number(usage.input_tokens || 0);
  const outputTokens = Number(usage.output_tokens || 0);
  const totalTokens = Number(usage.total_tokens || 0);
  const cacheRead = Number(usage.cache_read_input_tokens || 0);
  const cacheCreate = Number(usage.cache_creation_input_tokens || 0);

  let usedTokens = 0;
  if (totalTokens > 0) {
    // CodeBuddy 格式：input_tokens 已包含 cache_read，total_tokens = input_tokens + output_tokens
    usedTokens = totalTokens;
  } else if (inputTokens > 0 || cacheRead > 0 || cacheCreate > 0) {
    // Claude Code 格式：总上下文 = input_tokens + cache_read + cache_creation + output_tokens
    usedTokens = inputTokens + cacheRead + cacheCreate + outputTokens;
  }
  if (usedTokens <= 0) return null;

  const model =
    (typeof record.message?.model === 'string' && record.message.model.trim()) ||
    (typeof record.model === 'string' && record.model.trim()) ||
    '';

  return { usedTokens, inputTokens, outputTokens, cacheRead, model };
}

/**
 * 统一的上下文告警级别判定：
 * - 当已有精确的 usedTokens / maxTokens 时，严格以真实上下文占用百分比为准（≥85% 危险、≥60% 警告），
 *   避免大窗口/压缩后的长轮次会话（如 161K / 1M = 16% · 40 轮）被误判为爆掉；
 * - 仅在没有真实 token 数据时，才回退按对话轮数估算告警级别。
 */
export function resolveContextWarningLevel({ usedTokens = 0, maxTokens = 0, percent = 0, turns = 0 } = {}) {
  if (usedTokens > 0 && maxTokens > 0) {
    if (percent >= 85) return 'danger';
    if (percent >= 60) return 'warning';
    return 'normal';
  }
  if (turns >= 25) return 'danger';
  if (turns >= 15) return 'warning';
  return 'normal';
}

/** 解析单个会话 JSONL（尾部快速提取最新 token + 与思考链路同口径的轮数计数） */
function parseSessionFileSnapshot(fileMeta) {
  const cachedTrace = sessionTraceCache.get(fileMeta.filePath);
  const traceHit =
    cachedTrace && cachedTrace.mtimeMs === fileMeta.mtimeMs && cachedTrace.size === fileMeta.size
      ? cachedTrace.trace
      : null;

  const cached = sessionFileParseCache.get(fileMeta.filePath);
  if (cached && cached.mtimeMs === fileMeta.mtimeMs && cached.size === fileMeta.size) {
    if (traceHit && cached.parsed.turns !== (traceHit.summary?.turns || 0)) {
      const synced = {
        ...cached.parsed,
        turns: traceHit.summary?.turns || cached.parsed.turns
      };
      sessionFileParseCache.set(fileMeta.filePath, {
        mtimeMs: fileMeta.mtimeMs,
        size: fileMeta.size,
        parsed: synced
      });
      return synced;
    }
    return cached.parsed;
  }

  let latestUsage = null;
  let turnMetricsCount = 0;
  let userMessageCount = 0;

  try {
    // 1. 仅读取尾部 196KB 倒序提取最新一条带 usage 的记录
    const readLen = Math.min(fileMeta.size, TAIL_READ_BYTES);
    const startOffset = Math.max(0, fileMeta.size - readLen);
    const buffer = Buffer.alloc(readLen);
    const fd = fs.openSync(fileMeta.filePath, 'r');
    try {
      fs.readSync(fd, buffer, 0, readLen, startOffset);
    } finally {
      fs.closeSync(fd);
    }
    const tailText = buffer.toString('utf8');
    const tailLines = tailText.split(/\r?\n/);
    for (let i = tailLines.length - 1; i >= 0; i -= 1) {
      const line = tailLines[i].trim();
      if (!line || !line.includes('usage')) continue;
      try {
        const parsedLine = JSON.parse(line);
        const extracted = extractUsageFromRecord(parsedLine);
        if (extracted) {
          latestUsage = extracted;
          break;
        }
      } catch {
        // 截断的首行或非法行跳过
      }
    }

    // 2. 与思考链路保持同口径轮数统计：优先复用已缓存的 fullTrace，否则统计真实用户消息数（不再只认新版 turn-metrics）
    if (traceHit) {
      userMessageCount = traceHit.summary?.turns || 0;
    } else if (fileMeta.size <= 16 * 1024 * 1024) {
      const fullContent = fs.readFileSync(fileMeta.filePath, 'utf8');
      const tmMatches = fullContent.match(/"type"\s*:\s*"turn-metrics"/g);
      turnMetricsCount = tmMatches ? tmMatches.length : 0;
      const lines = fullContent.split(/\r?\n/);
      let realUserTurns = 0;
      for (const rawLine of lines) {
        if (!rawLine || !rawLine.includes('"user"')) continue;
        if (
          !rawLine.includes('"role":"user"') &&
          !rawLine.includes('"role": "user"') &&
          !rawLine.includes('"type":"user"') &&
          !rawLine.includes('"type": "user"')
        ) {
          continue;
        }
        try {
          const rec = JSON.parse(rawLine);
          if (rec.type === 'message' && rec.role === 'user') {
            const txt =
              typeof rec.content === 'string'
                ? rec.content
                : Array.isArray(rec.content)
                  ? rec.content.map((c) => c?.text || c?.content || '').join(' ')
                  : '';
            const cleaned = txt.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '').trim();
            if (cleaned && !/^<(?:command-name|command-message|local-command-|task-notification|ide_)/i.test(cleaned)) {
              realUserTurns += 1;
            }
          } else if (rec.type === 'user' && rec.message) {
            const cList = Array.isArray(rec.message.content) ? rec.message.content : null;
            const isToolResult = cList && cList.some((b) => b?.type === 'tool_result');
            if (!isToolResult) realUserTurns += 1;
          }
        } catch {
          // 跳过非法行
        }
      }
      userMessageCount = Math.max(turnMetricsCount, realUserTurns);
    }
  } catch {
    // 读取失败静默返回 null
  }

  const parsed = {
    latestUsage,
    turns: userMessageCount > 0 ? userMessageCount : turnMetricsCount
  };
  sessionFileParseCache.set(fileMeta.filePath, {
    mtimeMs: fileMeta.mtimeMs,
    size: fileMeta.size,
    parsed
  });
  return parsed;
}

/**
 * 读取指定工作目录最近一次活跃 Agent 会话的真实上下文大小与轮数。
 * 若目录无对应 JSONL 会话或尚无 token 记录，返回 null（由前端降级展示）。
 */
export function readSessionContextForCwd(cwd, { terminalOutput = '' } = {}) {
  if (!cwd) return null;
  const fileMeta = findLatestSessionFileForCwd(cwd);
  if (!fileMeta) return null;

  const parsed = parseSessionFileSnapshot(fileMeta);
  if (!parsed || (!parsed.latestUsage && parsed.turns <= 0)) {
    return null;
  }

  const modelMeta = loadCodeBuddyModelMeta();
  const cwdKey = normalizePathCompareKey(cwd);
  const terminalModel = extractModelNameFromTerminalOutput(terminalOutput);
  const model =
    parsed.latestUsage?.model ||
    terminalModel ||
    modelMeta.workspaceModelMap.get(cwdKey) ||
    modelMeta.globalDefaultModel ||
    '';
  const maxTokens = resolveModelContextWindow(model, modelMeta.modelWindowMap);
  const usedTokens = parsed.latestUsage?.usedTokens || 0;
  const percent =
    usedTokens > 0 && maxTokens > 0
      ? Math.min(100, Math.max(1, Math.round((usedTokens / maxTokens) * 100)))
      : 0;

  const turns = parsed.turns || 0;
  const level = resolveContextWarningLevel({ usedTokens, maxTokens, percent, turns });

  const usedText = formatTokenCount(usedTokens);
  const maxText = formatTokenCount(maxTokens);
  const turnSuffix = turns > 0 ? ` · ${turns} 轮` : '';
  const label =
    usedTokens > 0
      ? `上下文 ${usedText} / ${maxText}（${percent}%${turnSuffix}）`
      : `上下文（${turns} 轮）`;

  return {
    source: 'session-jsonl',
    provider: fileMeta.provider,
    sessionId: fileMeta.sessionId,
    model,
    usedTokens,
    maxTokens,
    percent,
    turns,
    label,
    level,
    updatedAt: new Date(fileMeta.mtimeMs).toISOString()
  };
}

/** 扫描并带缓存解析指定主会话目录下的 subagents/agent-*.jsonl 子 Agent 轨迹 */
function readSubagentTracesForSession(sessionFilePath, sessionId, provider) {
  if (!sessionFilePath || !sessionId) return [];
  const subagentsDir = path.join(path.dirname(sessionFilePath), sessionId, 'subagents');
  let dirEntries;
  try {
    if (!fs.existsSync(subagentsDir)) return [];
    dirEntries = fs.readdirSync(subagentsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results = [];
  for (const entry of dirEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const filePath = path.join(subagentsDir, entry.name);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (stat.size <= 0 || stat.size > MAX_TRACE_FILE_BYTES) continue;

    const subagentId = entry.name.replace(/\.jsonl$/i, '');
    let parsedTrace = null;
    const cached = sessionTraceCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      parsedTrace = cached.trace;
    } else {
      try {
        const content = fs.readFileSync(filePath, 'utf8');
        parsedTrace = parseSessionTraceJsonl(content, {
          provider,
          sessionId: subagentId
        });
        sessionTraceCache.set(filePath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          trace: parsedTrace
        });
      } catch {
        continue;
      }
    }

    if (parsedTrace) {
      results.push({
        subagentId: parsedTrace.storeId || subagentId,
        fileName: entry.name,
        filePath,
        size: stat.size,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        trace: parsedTrace
      });
    }
  }
  return results;
}

/**
 * 读取指定工作目录（或指定 sessionId）的完整结构化思考链路与三层消耗统计。
 * 带 mtime + size 进程级缓存，每 2.5 秒轮询时若文件未变则零 I/O 命中缓存。
 * 支持自动扫描挂载同会话下的 subagents/agent-*.jsonl，并在传入 subagentId 时按需返回该子 Agent 完整链路。
 */
export function readSessionTraceForCwd(
  cwd,
  { sessionId = '', subagentId = '', maxTurns = 50, terminalOutput = '', candidateRoots } = {}
) {
  if (!cwd) {
    return { available: false, reason: 'missing-cwd', trace: null, activeSubagent: null, sessions: [], sessionContext: null };
  }

  const sessionList = listSessionFilesForCwd(cwd, { candidateRoots, limit: 20 });
  if (sessionList.length === 0) {
    return { available: false, reason: 'no-session-file', trace: null, activeSubagent: null, sessions: [], sessionContext: null };
  }

  const requestedId = String(sessionId || '').trim();
  const targetMeta = requestedId
    ? sessionList.find((item) => item.sessionId === requestedId) || sessionList[0]
    : sessionList[0];

  const sessionsPublic = sessionList.map((item) => ({
    sessionId: item.sessionId,
    provider: item.provider,
    title: item.title || item.sessionId.slice(0, 8),
    size: item.size,
    updatedAt: item.updatedAt,
    isLatest: item.sessionId === sessionList[0].sessionId
  }));

  if (targetMeta.size > MAX_TRACE_FILE_BYTES) {
    return {
      available: false,
      reason: 'file-too-large',
      trace: null,
      activeSubagent: null,
      sessions: sessionsPublic,
      sessionContext: readSessionContextForCwd(cwd, { terminalOutput })
    };
  }

  let fullTrace = null;
  const cached = sessionTraceCache.get(targetMeta.filePath);
  if (cached && cached.mtimeMs === targetMeta.mtimeMs && cached.size === targetMeta.size) {
    fullTrace = cached.trace;
  } else {
    try {
      const content = fs.readFileSync(targetMeta.filePath, 'utf8');
      fullTrace = parseSessionTraceJsonl(content, {
        provider: targetMeta.provider,
        sessionId: targetMeta.sessionId
      });
      sessionTraceCache.set(targetMeta.filePath, {
        mtimeMs: targetMeta.mtimeMs,
        size: targetMeta.size,
        trace: fullTrace
      });
    } catch {
      return {
        available: false,
        reason: 'read-failed',
        trace: null,
        activeSubagent: null,
        sessions: sessionsPublic,
        sessionContext: null
      };
    }
  }

  // 扫描并挂载该主会话下的所有子 Agent 轨迹（均走 mtime+size 缓存，零重复解析）
  const subagentEntries = readSubagentTracesForSession(
    targetMeta.filePath,
    targetMeta.sessionId,
    targetMeta.provider
  );
  const enrichedTrace = attachSubagentTracesToMainTrace(fullTrace, subagentEntries);

  const modelMeta = loadCodeBuddyModelMeta();
  const cwdKey = normalizePathCompareKey(cwd);
  const terminalModel = extractModelNameFromTerminalOutput(terminalOutput);
  const model =
    enrichedTrace.modelId ||
    enrichedTrace.model ||
    terminalModel ||
    modelMeta.workspaceModelMap.get(cwdKey) ||
    modelMeta.globalDefaultModel ||
    '';
  const maxTokens = resolveModelContextWindow(model, modelMeta.modelWindowMap);
  const usedTokens = enrichedTrace.summary?.latestContextTokens || 0;
  const percent =
    usedTokens > 0 && maxTokens > 0
      ? Math.min(100, Math.max(1, Math.round((usedTokens / maxTokens) * 100)))
      : 0;
  const turnsCount = enrichedTrace.summary?.turns || 0;
  const level = resolveContextWarningLevel({ usedTokens, maxTokens, percent, turns: turnsCount });
  const usedText = formatTokenCount(usedTokens);
  const maxText = formatTokenCount(maxTokens);
  const turnSuffix = turnsCount > 0 ? ` · ${turnsCount} 轮` : '';
  const label =
    usedTokens > 0
      ? `上下文 ${usedText} / ${maxText}（${percent}%${turnSuffix}）`
      : `上下文（${turnsCount} 轮）`;

  const sessionContext = {
    source: 'session-jsonl',
    provider: targetMeta.provider,
    sessionId: targetMeta.sessionId,
    model,
    usedTokens,
    maxTokens,
    percent,
    turns: turnsCount,
    label,
    level,
    updatedAt: targetMeta.updatedAt
  };

  const limitNum = Number(maxTurns);
  const allTurns = enrichedTrace.turns || [];
  const slicedTurns =
    Number.isFinite(limitNum) && limitNum > 0 && allTurns.length > limitNum
      ? allTurns.slice(-limitNum)
      : allTurns;

  // 若前端请求查看指定子 Agent 完整链路，按需返回 activeSubagent
  const requestedSubId = String(subagentId || '').trim();
  let activeSubagent = null;
  if (requestedSubId) {
    const matchedEntry = subagentEntries.find((item) => item.subagentId === requestedSubId);
    const matchedBrief = (enrichedTrace.subagents || []).find((item) => item.subagentId === requestedSubId);
    if (matchedEntry && matchedEntry.trace) {
      const subTurnsAll = matchedEntry.trace.turns || [];
      const subTurnsSliced =
        Number.isFinite(limitNum) && limitNum > 0 && subTurnsAll.length > limitNum
          ? subTurnsAll.slice(-limitNum)
          : subTurnsAll;
      const subModel = matchedEntry.trace.modelId || matchedEntry.trace.model || '';
      const subMaxTokens = resolveModelContextWindow(subModel, modelMeta.modelWindowMap);
      const subUsedTokens = matchedEntry.trace.summary?.latestContextTokens || 0;
      const subPercent =
        subUsedTokens > 0 && subMaxTokens > 0
          ? Math.min(100, Math.max(1, Math.round((subUsedTokens / subMaxTokens) * 100)))
          : 0;
      activeSubagent = {
        subagentId: matchedEntry.subagentId,
        agentName: matchedBrief?.agentName || matchedEntry.trace.agentName || 'subagent',
        description: matchedBrief?.description || '',
        status: matchedBrief?.status || 'completed',
        updatedAt: matchedEntry.updatedAt,
        trace: {
          ...matchedEntry.trace,
          title: matchedBrief?.description || matchedEntry.trace.agentName || matchedEntry.subagentId,
          model: matchedEntry.trace.model || subModel,
          modelId: matchedEntry.trace.modelId || subModel,
          maxTokens: subMaxTokens,
          contextPercent: subPercent,
          totalTurns: subTurnsAll.length,
          omittedTurns: subTurnsAll.length - subTurnsSliced.length,
          turns: subTurnsSliced
        }
      };
    }
  }

  return {
    available: true,
    sessionId: targetMeta.sessionId,
    provider: targetMeta.provider,
    updatedAt: targetMeta.updatedAt,
    fileSize: targetMeta.size,
    sessions: sessionsPublic,
    sessionContext,
    activeSubagent,
    trace: {
      ...enrichedTrace,
      title: normalizeCompactTitle(enrichedTrace.title || targetMeta.title, 80),
      model: enrichedTrace.model || model,
      modelId: enrichedTrace.modelId || model,
      maxTokens,
      contextPercent: percent,
      contextLevel: level,
      totalTurns: allTurns.length,
      omittedTurns: allTurns.length - slicedTurns.length,
      turns: slicedTurns
    }
  };
}

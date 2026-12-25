import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  attachSubagentTracesToMainTrace,
  computeCacheHitRate,
  parseSessionTraceJsonl,
  summarizeSessionUsageJsonl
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
const sessionUsageCache = new Map(); // filePath -> { mtimeMs, size, usage }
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

  // 1) 先读取 ~/.codebuddy/models.json 中的自定义/路由模型默认上下文窗口
  try {
    const modelsJsonPath = path.join(cbHome, 'models.json');
    if (fs.existsSync(modelsJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'));
      const modelList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : [];
      for (const item of modelList) {
        if (!item || typeof item !== 'object') continue;
        const rawWindow =
          item.contextWindow?.defaultLength ||
          item.maxInputTokens ||
          item.contextLength ||
          0;
        if (!rawWindow) continue;
        if (typeof item.id === 'string' && item.id.trim()) {
          const id = item.id.trim();
          recordModelWindow(id, rawWindow);
          recordModelWindow(`custom-local:${id}`, rawWindow);
        }
        if (typeof item.name === 'string' && item.name.trim()) {
          recordModelWindow(item.name.trim(), rawWindow);
        }
      }
    }
  } catch {
    // 忽略损坏配置
  }

  // 2) 再读取 settings.json 与 chat-model-preferences-v2.json（用户显式偏好优先级高于 models.json 默认值）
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
  if (key) {
    if (modelWindowMap.has(key)) {
      return modelWindowMap.get(key);
    }
    const strippedPrefix = key.replace(/^[a-z0-9_-]+:/, '');
    if (strippedPrefix && strippedPrefix !== key && modelWindowMap.has(strippedPrefix)) {
      return modelWindowMap.get(strippedPrefix);
    }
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
    { provider: 'claude', root: path.join(os.homedir(), '.claude', 'projects') },
    { provider: 'codex', root: path.join(os.homedir(), '.codex', 'sessions') }
  ];
}

const codexSessionIndexCache = new Map(); // rootDir -> { expiresAt, entries }

/** 扫描 ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl 并从首行 session_meta 提取 cwd/sessionId（带 10s 缓存） */
function listCodexSessionIndex(codexSessionsRoot) {
  const now = Date.now();
  const cached = codexSessionIndexCache.get(codexSessionsRoot);
  if (cached && cached.expiresAt > now) {
    return cached.entries;
  }
  const entries = [];
  if (fs.existsSync(codexSessionsRoot)) {
    const walk = (dir, depth = 0) => {
      if (depth > 4) return;
      let dirents;
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of dirents) {
        const fullPath = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(fullPath, depth + 1);
          continue;
        }
        if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        if (stat.size <= 0) continue;
        let cwd = '';
        let sessionId = ent.name.replace(/\.jsonl$/i, '');
        let isSubagent = false;
        let parentSessionId = '';
        let agentName = '';
        try {
          const readLen = Math.min(stat.size, 8192);
          const buf = Buffer.alloc(readLen);
          const fd = fs.openSync(fullPath, 'r');
          try {
            fs.readSync(fd, buf, 0, readLen, 0);
          } finally {
            fs.closeSync(fd);
          }
          const headStr = buf.toString('utf8').split(/\r?\n/)[0] || '';
          if (headStr.includes('"session_meta"')) {
            // session_meta 单行常因 base_instructions 超过 4KB，优先用 JSON 字符串字段安全提取 cwd / id / subagent 关联
            const cwdMatch = headStr.match(/"cwd"\s*:\s*("(?:\\.|[^"\\])*")/);
            if (cwdMatch) {
              try {
                cwd = JSON.parse(cwdMatch[1]);
              } catch {
                // 忽略
              }
            }
            const idMatch = headStr.match(/"id"\s*:\s*("(?:\\.|[^"\\])*")/) || headStr.match(/"session_id"\s*:\s*("(?:\\.|[^"\\])*")/);
            if (idMatch) {
              try {
                sessionId = JSON.parse(idMatch[1]) || sessionId;
              } catch {
                // 忽略
              }
            }
            const parentMatch = headStr.match(/"parent_thread_id"\s*:\s*("(?:\\.|[^"\\])*")/);
            if (parentMatch) {
              try {
                parentSessionId = JSON.parse(parentMatch[1]) || '';
              } catch {
                // 忽略
              }
            }
            if (parentSessionId || /"thread_source"\s*:\s*"subagent"/.test(headStr) || /"subagent"\s*:\s*\{/.test(headStr)) {
              isSubagent = true;
              const pathMatch = headStr.match(/"agent_path"\s*:\s*("(?:\\.|[^"\\])*")/);
              const nickMatch = headStr.match(/"agent_nickname"\s*:\s*("(?:\\.|[^"\\])*")/);
              let rawPath = '';
              let rawNick = '';
              if (pathMatch) {
                try { rawPath = JSON.parse(pathMatch[1]) || ''; } catch {}
              }
              if (nickMatch) {
                try { rawNick = JSON.parse(nickMatch[1]) || ''; } catch {}
              }
              const lastSeg = rawPath ? rawPath.split('/').filter(Boolean).pop() : '';
              agentName = lastSeg ? lastSeg.replace(/_/g, '-') : rawNick || 'subagent';
            }
          }
        } catch {
          // 忽略坏行
        }
        if (!cwd) continue;
        entries.push({
          provider: 'codex',
          filePath: fullPath,
          sessionId,
          cwd,
          isSubagent,
          parentSessionId,
          agentName,
          normKey: normalizePathCompareKey(cwd),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          updatedAt: new Date(stat.mtimeMs).toISOString()
        });
      }
    };
    walk(codexSessionsRoot, 0);
  }
  codexSessionIndexCache.set(codexSessionsRoot, { entries, expiresAt: now + PROJECT_DIR_INDEX_TTL_MS });
  return entries;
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
      } else if (
        !firstUserPrompt &&
        obj.type === 'response_item' &&
        obj.payload?.type === 'message' &&
        obj.payload?.role === 'user'
      ) {
        const content = obj.payload.content;
        const extractCodexFirst = (raw) => {
          const cleaned = normalizeCompactTitle(raw);
          if (cleaned && !cleaned.startsWith('<') && !cleaned.startsWith('# AGENTS.md instructions')) {
            return cleaned;
          }
          return '';
        };
        if (typeof content === 'string') {
          const c = extractCodexFirst(content);
          if (c) firstUserPrompt = c;
        } else if (Array.isArray(content)) {
          for (const item of content) {
            const c = extractCodexFirst(item?.text || item?.content || '');
            if (c) {
              firstUserPrompt = c;
              break;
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

/** 列出指定工作目录下的全部 .jsonl 会话文件（按最近修改时间倒序；支持 CodeBuddy / Claude / Codex） */
export function listSessionFilesForCwd(cwd, { candidateRoots, limit = 20, preferredProvider = '' } = {}) {
  const targetNormKey = normalizePathCompareKey(cwd);
  if (!targetNormKey) return [];

  const roots = Array.isArray(candidateRoots) && candidateRoots.length > 0
    ? candidateRoots
    : getDefaultCandidateRoots();

  const normProvider = String(preferredProvider || '').trim().toLowerCase();
  const effectiveRoots =
    normProvider && ['codebuddy', 'claude', 'codex'].includes(normProvider)
      ? roots.filter((r) => r.provider === normProvider)
      : roots;
  const activeRoots = effectiveRoots.length > 0 ? effectiveRoots : roots;

  const matches = [];
  for (const { provider, root } of activeRoots) {
    if (provider === 'codex') {
      const codexEntries = listCodexSessionIndex(root);
      for (const entry of codexEntries) {
        if (entry.isSubagent) continue;
        if (entry.normKey !== targetNormKey) continue;
        matches.push({
          provider: 'codex',
          filePath: entry.filePath,
          sessionId: entry.sessionId,
          mtimeMs: entry.mtimeMs,
          size: entry.size,
          updatedAt: entry.updatedAt
        });
      }
      continue;
    }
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

const DEFAULT_HERDR_STATUS_DIR = path.join(os.tmpdir(), 'herdr-codebuddy-status');
const SAFE_TERMINAL_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * 读取由 herdr-codebuddy-hook 写入的终端 → 会话精准绑定元数据（<terminalId>.meta.json）。
 * 解决同一工作目录下并行开启多个 Agent 终端时互相抢占最新 .jsonl 导致对话串台的问题。
 */
export function readTerminalSessionBinding(terminalAddress, { statusDir = DEFAULT_HERDR_STATUS_DIR } = {}) {
  const id = String(terminalAddress || '').trim();
  if (!id || !SAFE_TERMINAL_ID_PATTERN.test(id)) return null;
  const metaPath = path.join(statusDir, `${id}.meta.json`);
  try {
    if (!fs.existsSync(metaPath)) return null;
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
    const transcriptPath = typeof raw.transcriptPath === 'string' ? raw.transcriptPath.trim() : '';
    const cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : '';
    if (!sessionId && !transcriptPath) return null;
    return {
      terminalId: id,
      sessionId,
      transcriptPath,
      cwd,
      updatedAt: Number(raw.updatedAt || 0)
    };
  } catch {
    return null;
  }
}

/**
 * 为指定终端在同目录会话列表中解析最精确的目标会话：
 * 1. 前端显式选择的 sessionId；
 * 2. hook 写入的 terminalAddress -> sessionId/transcriptPath 精准绑定；
 * 3. 若未绑定，则选同目录最新且未被其他活跃终端占用的会话（excludeSessionIds）；
 * 4. 兜底返回最新会话。
 */
function pickSessionFileForTerminal(
  sessionList,
  { terminalAddress = '', sessionId = '', excludeSessionIds = null, statusDir = DEFAULT_HERDR_STATUS_DIR } = {}
) {
  if (!Array.isArray(sessionList) || sessionList.length === 0) {
    return { targetMeta: null, boundByTerminal: false };
  }
  const requestedId = String(sessionId || '').trim();
  if (requestedId) {
    const exact = sessionList.find((item) => item.sessionId === requestedId);
    if (exact) return { targetMeta: exact, boundByTerminal: false };
  }

  const binding = terminalAddress ? readTerminalSessionBinding(terminalAddress, { statusDir }) : null;
  if (binding) {
    if (binding.sessionId) {
      const byId = sessionList.find((item) => item.sessionId === binding.sessionId);
      if (byId) return { targetMeta: byId, boundByTerminal: true };
    }
    if (binding.transcriptPath) {
      const normTranscript = normalizePathCompareKey(binding.transcriptPath);
      const byPath = sessionList.find((item) => normalizePathCompareKey(item.filePath) === normTranscript);
      if (byPath) return { targetMeta: byPath, boundByTerminal: true };
    }
  }

  if (excludeSessionIds && excludeSessionIds.size > 0) {
    const unclaimed = sessionList.find((item) => !excludeSessionIds.has(item.sessionId));
    if (unclaimed) return { targetMeta: unclaimed, boundByTerminal: false };
  }

  return { targetMeta: sessionList[0], boundByTerminal: false };
}

/** 从单条 JSONL 对象提取当前上下文总 token 与模型名（兼容 CodeBuddy / Claude / Codex） */
function extractUsageFromRecord(record) {
  if (!record || typeof record !== 'object') return null;

  // Codex CLI: token_usage_record
  if (record.type === 'token_usage_record' && record.payload?.usage) {
    const u = record.payload.usage;
    const inputTokens = Number(u.input_tokens || 0);
    const outputTokens = Number(u.output_tokens || 0);
    const totalTokens = Number(u.total_tokens || 0) || inputTokens + outputTokens;
    const cacheRead = Number(u.cached_input_tokens || 0);
    if (totalTokens <= 0) return null;
    const model = typeof record.payload.model === 'string' ? record.payload.model.trim() : '';
    return { usedTokens: totalTokens, inputTokens, outputTokens, cacheRead, model, contextWindow: 0 };
  }

  // Codex CLI: event_msg (token_count)
  if (record.type === 'event_msg' && record.payload?.type === 'token_count' && record.payload?.info?.last_token_usage) {
    const u = record.payload.info.last_token_usage;
    const inputTokens = Number(u.input_tokens || 0);
    const outputTokens = Number(u.output_tokens || 0);
    const totalTokens = Number(u.total_tokens || 0) || inputTokens + outputTokens;
    const cacheRead = Number(u.cached_input_tokens || 0);
    const contextWindow = Number(record.payload.info.model_context_window || 0);
    if (totalTokens <= 0) return null;
    return { usedTokens: totalTokens, inputTokens, outputTokens, cacheRead, model: '', contextWindow };
  }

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
    (typeof record.providerData?.requestModelId === 'string' && record.providerData.requestModelId.trim()) ||
    (typeof record.providerData?.model === 'string' && record.providerData.model.trim()) ||
    (typeof record.providerData?.requestModelName === 'string' && record.providerData.requestModelName.trim()) ||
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
 * 读取指定工作目录（优先按 terminalAddress 绑定会话）的真实上下文大小与轮数。
 * 若目录无对应 JSONL 会话或尚无 token 记录，返回 null（由前端降级展示）。
 */
export function readSessionContextForCwd(
  cwd,
  {
    terminalAddress = '',
    sessionId = '',
    excludeSessionIds = null,
    terminalOutput = '',
    preferredProvider = '',
    candidateRoots,
    statusDir
  } = {}
) {
  if (!cwd) return null;
  const sessionList = listSessionFilesForCwd(cwd, { candidateRoots, limit: 20, preferredProvider });
  if (sessionList.length === 0) return null;
  const { targetMeta: fileMeta, boundByTerminal } = pickSessionFileForTerminal(sessionList, {
    terminalAddress,
    sessionId,
    excludeSessionIds,
    statusDir
  });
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
  const maxTokens =
    parsed.latestUsage?.contextWindow > 0
      ? parsed.latestUsage.contextWindow
      : resolveModelContextWindow(model, modelMeta.modelWindowMap);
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
    title: fileMeta.title || '',
    boundByTerminal,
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

function resolveCodexSessionsRoot(sessionFilePath, explicitRoot = '') {
  if (explicitRoot) return explicitRoot;
  if (sessionFilePath) {
    const dirDay = path.dirname(sessionFilePath);
    const dirMonth = path.dirname(dirDay);
    const dirYear = path.dirname(dirMonth);
    if (/^\d{2}$/.test(path.basename(dirDay)) && /^\d{2}$/.test(path.basename(dirMonth)) && /^\d{4}$/.test(path.basename(dirYear))) {
      return path.dirname(dirYear);
    }
  }
  return path.join(os.homedir(), '.codex', 'sessions');
}

/** 扫描并带缓存解析指定主会话目录下的子 Agent 轨迹（支持 CodeBuddy subagents/ 与 Codex parent_thread_id 关联） */
function readSubagentTracesForSession(sessionFilePath, sessionId, provider, explicitCodexRoot = '') {
  if (!sessionFilePath || !sessionId) return [];

  // Codex 子代理保存在 ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl，通过 parent_thread_id 关联主会话
  if (provider === 'codex') {
    const codexSessionsRoot = resolveCodexSessionsRoot(sessionFilePath, explicitCodexRoot);
    const codexEntries = listCodexSessionIndex(codexSessionsRoot);
    const matchedChildren = codexEntries
      .filter((entry) => entry.isSubagent && entry.parentSessionId === sessionId)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const results = [];
    for (const child of matchedChildren) {
      if (child.size <= 0 || child.size > MAX_TRACE_FILE_BYTES) continue;
      let parsedTrace = null;
      const cached = sessionTraceCache.get(child.filePath);
      if (cached && cached.mtimeMs === child.mtimeMs && cached.size === child.size) {
        parsedTrace = cached.trace;
      } else {
        try {
          const content = fs.readFileSync(child.filePath, 'utf8');
          parsedTrace = parseSessionTraceJsonl(content, {
            provider: 'codex',
            sessionId: child.sessionId
          });
          sessionTraceCache.set(child.filePath, {
            mtimeMs: child.mtimeMs,
            size: child.size,
            trace: parsedTrace
          });
        } catch {
          continue;
        }
      }
      if (parsedTrace) {
        if (!parsedTrace.agentName && child.agentName) {
          parsedTrace.agentName = child.agentName;
        }
        results.push({
          subagentId: child.sessionId,
          fileName: path.basename(child.filePath),
          filePath: child.filePath,
          size: child.size,
          updatedAt: child.updatedAt,
          trace: parsedTrace
        });
      }
    }
    return results;
  }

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
  {
    terminalAddress = '',
    sessionId = '',
    excludeSessionIds = null,
    subagentId = '',
    maxTurns = 50,
    terminalOutput = '',
    preferredProvider = '',
    candidateRoots,
    statusDir
  } = {}
) {
  if (!cwd) {
    return { available: false, reason: 'missing-cwd', trace: null, activeSubagent: null, sessions: [], sessionContext: null };
  }

  const sessionList = listSessionFilesForCwd(cwd, { candidateRoots, limit: 20, preferredProvider });
  if (sessionList.length === 0) {
    return { available: false, reason: 'no-session-file', trace: null, activeSubagent: null, sessions: [], sessionContext: null };
  }

  const { targetMeta, boundByTerminal } = pickSessionFileForTerminal(sessionList, {
    terminalAddress,
    sessionId,
    excludeSessionIds,
    statusDir
  });

  const sessionsPublic = sessionList.map((item) => ({
    sessionId: item.sessionId,
    provider: item.provider,
    title: item.title || item.sessionId.slice(0, 8),
    size: item.size,
    updatedAt: item.updatedAt,
    isLatest: item.sessionId === sessionList[0].sessionId,
    isBound: boundByTerminal && item.sessionId === targetMeta.sessionId
  }));

  if (targetMeta.size > MAX_TRACE_FILE_BYTES) {
    return {
      available: false,
      reason: 'file-too-large',
      trace: null,
      activeSubagent: null,
      sessions: sessionsPublic,
      sessionContext: readSessionContextForCwd(cwd, {
        terminalAddress,
        sessionId: targetMeta.sessionId,
        terminalOutput,
        candidateRoots,
        statusDir
      })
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
  const maxTokens =
    enrichedTrace.modelContextWindow > 0
      ? enrichedTrace.modelContextWindow
      : resolveModelContextWindow(model, modelMeta.modelWindowMap);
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


function roundUsageDecimal(value, digits = 4) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** digits;
  return Math.round(num * factor) / factor;
}

/** 带 mtime+size 进程缓存读取单个 JSONL 的轻量用量统计 */
function readCachedSessionUsage(filePath, stat, provider, sessionId) {
  if (!filePath || !stat || stat.size <= 0 || stat.size > MAX_TRACE_FILE_BYTES) return null;
  const cached = sessionUsageCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.usage;
  }
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const usage = summarizeSessionUsageJsonl(content, { provider, sessionId });
    sessionUsageCache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      usage
    });
    return usage;
  } catch {
    return null;
  }
}

/** 扫描单个主会话旗下的全部子 Agent 用量统计（支持 CodeBuddy 与 Codex） */
function readSubagentUsagesForSession(sessionFilePath, sessionId, provider, explicitCodexRoot = '') {
  if (provider === 'codex') {
    const codexSessionsRoot = resolveCodexSessionsRoot(sessionFilePath, explicitCodexRoot);
    const codexEntries = listCodexSessionIndex(codexSessionsRoot);
    const matchedChildren = codexEntries
      .filter((entry) => entry.isSubagent && entry.parentSessionId === sessionId)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const list = [];
    for (const child of matchedChildren) {
      let stat;
      try {
        stat = fs.statSync(child.filePath);
      } catch {
        continue;
      }
      if (stat.size <= 0) continue;
      const parsed = readCachedSessionUsage(child.filePath, stat, 'codex', child.sessionId);
      if (!parsed) continue;
      list.push({
        subagentId: child.sessionId,
        agentName: parsed.agentName || child.agentName || 'subagent',
        model: parsed.model || parsed.models[0]?.model || '',
        turns: parsed.turns,
        summary: parsed.summary,
        models: parsed.models,
        updatedAt: child.updatedAt
      });
    }
    return list;
  }

  const subDir = path.join(path.dirname(sessionFilePath), sessionId, 'subagents');
  let entries;
  try {
    if (!fs.existsSync(subDir)) return [];
    entries = fs.readdirSync(subDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const list = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
    const fp = path.join(subDir, ent.name);
    let stat;
    try {
      stat = fs.statSync(fp);
    } catch {
      continue;
    }
    const subId = ent.name.replace(/\.jsonl$/i, '');
    const usage = readCachedSessionUsage(fp, stat, provider, subId);
    if (!usage) continue;
    list.push({
      subagentId: usage.storeId || subId,
      agentName: usage.agentName || 'subagent',
      model: usage.model || usage.models[0]?.model || '',
      models: usage.models,
      turns: usage.turns,
      startedAt: usage.startedAt,
      updatedAt: new Date(stat.mtimeMs).toISOString(),
      size: stat.size,
      summary: usage.summary
    });
  }
  list.sort((a, b) => String(a.startedAt || a.updatedAt).localeCompare(String(b.startedAt || b.updatedAt)));
  return list;
}

/**
 * 按需统计指定一组工作目录（如单需求聚合目录 + 旗下全部项目 worktree）下的所有会话消耗：
 * - 自动去重同一 JSONL 文件，优先归属具体子项目标签；
 * - 完整聚合主会话 + 子 Agent 消耗，提供顶部总览、按模型拆分、以及按会话展开子 Agent 明细；
 * - 仅在用户主动触发接口时调用，配合 mtime+size 缓存二次点击毫秒级响应。
 */
export function readUsageSummaryForDirectories(directoryTargets = [], { candidateRoots } = {}) {
  const normalizedTargets = [];
  const seenTargetKeys = new Set();
  for (const rawTarget of Array.isArray(directoryTargets) ? directoryTargets : []) {
    const dirPath = typeof rawTarget === 'string' ? rawTarget.trim() : String(rawTarget?.path || '').trim();
    const normKey = normalizePathCompareKey(dirPath);
    if (!normKey || seenTargetKeys.has(normKey)) continue;
    seenTargetKeys.add(normKey);
    normalizedTargets.push({
      path: dirPath,
      normKey,
      label:
        (typeof rawTarget === 'object' && rawTarget?.label ? String(rawTarget.label).trim() : '') ||
        path.basename(dirPath) ||
        dirPath,
      isRoot: Boolean(typeof rawTarget === 'object' && rawTarget?.isRoot)
    });
  }

  // 非 root 的具体子项目目录优先，确保同一文件优先标记为子项目名称而不是泛称的聚合根目录
  normalizedTargets.sort((a, b) => Number(a.isRoot) - Number(b.isRoot));

  const roots =
    Array.isArray(candidateRoots) && candidateRoots.length > 0
      ? candidateRoots
      : getDefaultCandidateRoots();

  const fileRecordByPath = new Map(); // lowerFilePath -> record
  const dirSessionCountMap = new Map(); // target.normKey -> count

  for (const target of normalizedTargets) {
    let matchedCount = 0;
    for (const { provider, root } of roots) {
      if (provider === 'codex') {
        const codexEntries = listCodexSessionIndex(root);
        for (const entry of codexEntries) {
          if (entry.isSubagent) continue;
          const isMatch =
            entry.normKey === target.normKey ||
            (target.isRoot && entry.normKey.startsWith(`${target.normKey}-`));
          if (!isMatch) continue;
          const dedupKey = entry.filePath.toLowerCase();
          if (fileRecordByPath.has(dedupKey)) continue;
          let stat;
          try {
            stat = fs.statSync(entry.filePath);
          } catch {
            continue;
          }
          if (stat.size <= 0) continue;
          let projectLabel = target.label;
          if (target.isRoot && entry.normKey !== target.normKey) {
            const suffix = entry.normKey.slice(target.normKey.length + 1);
            if (suffix) projectLabel = suffix;
          }
          fileRecordByPath.set(dedupKey, {
            provider: 'codex',
            filePath: entry.filePath,
            sessionId: entry.sessionId,
            codexRoot: root,
            projectLabel,
            targetPath: target.path,
            stat
          });
          matchedCount += 1;
        }
        continue;
      }
      const dirEntries = listProjectDirIndex(root);
      const matchedDirs = dirEntries.filter((entry) => {
        if (entry.normKey === target.normKey) return true;
        if (target.isRoot && entry.normKey.startsWith(`${target.normKey}-`)) return true;
        return false;
      });

      for (const dirEntry of matchedDirs) {
        let files;
        try {
          files = fs.readdirSync(dirEntry.fullPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const fileEnt of files) {
          if (!fileEnt.isFile() || !fileEnt.name.endsWith('.jsonl')) continue;
          const fullFilePath = path.join(dirEntry.fullPath, fileEnt.name);
          const dedupKey = fullFilePath.toLowerCase();
          if (fileRecordByPath.has(dedupKey)) continue;
          let stat;
          try {
            stat = fs.statSync(fullFilePath);
          } catch {
            continue;
          }
          if (stat.size <= 0) continue;

          // 如果是通过聚合根目录前缀匹配到的子目录，尽量从目录后缀提取子项目名
          let projectLabel = target.label;
          if (target.isRoot && dirEntry.normKey !== target.normKey) {
            const suffix = dirEntry.normKey.slice(target.normKey.length + 1);
            if (suffix) projectLabel = suffix;
          }

          fileRecordByPath.set(dedupKey, {
            provider,
            filePath: fullFilePath,
            sessionId: fileEnt.name.replace(/\.jsonl$/i, ''),
            projectLabel,
            targetPath: target.path,
            stat
          });
          matchedCount += 1;
        }
      }
    }
    dirSessionCountMap.set(target.normKey, matchedCount);
  }

  const globalModelMap = new Map(); // modelKey -> bucket
  const mergeModelBucket = (modelItem, isSubagent) => {
    const modelLabel = String(modelItem.model || modelItem.modelId || '未知模型').trim() || '未知模型';
    const modelId = String(modelItem.modelId || modelLabel).trim();
    const key = modelId.toLowerCase();
    let bucket = globalModelMap.get(key);
    if (!bucket) {
      bucket = {
        model: modelLabel,
        modelId,
        modelCalls: 0,
        mainCalls: 0,
        subagentCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        mainTotalTokens: 0,
        subagentTotalTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0,
        cacheWriteTokens: 0,
        netTokens: 0,
        mainNetTokens: 0,
        subagentNetTokens: 0,
        credit: 0,
        mainCredit: 0,
        subagentCredit: 0,
        hasCredit: false
      };
      globalModelMap.set(key, bucket);
    }
    const itemCalls = Number(modelItem.modelCalls || 0);
    const itemInput = Number(modelItem.inputTokens || 0);
    const itemOutput = Number(modelItem.outputTokens || 0);
    const itemThinking = Number(modelItem.thinkingTokens || 0);
    const itemTotal = Number(modelItem.totalTokens || 0);
    const itemCacheHit = Number(modelItem.cacheHitTokens || 0);
    const itemCacheMiss = Number(modelItem.cacheMissTokens || 0);
    const itemCacheWrite = Number(modelItem.cacheWriteTokens || 0);
    const itemNet = itemCacheMiss + itemOutput;

    bucket.modelCalls += itemCalls;
    if (isSubagent) {
      bucket.subagentCalls += itemCalls;
      bucket.subagentTotalTokens += itemTotal;
      bucket.subagentNetTokens += itemNet;
    } else {
      bucket.mainCalls += itemCalls;
      bucket.mainTotalTokens += itemTotal;
      bucket.mainNetTokens += itemNet;
    }
    bucket.inputTokens += itemInput;
    bucket.outputTokens += itemOutput;
    bucket.thinkingTokens += itemThinking;
    bucket.totalTokens += itemTotal;
    bucket.cacheHitTokens += itemCacheHit;
    bucket.cacheMissTokens += itemCacheMiss;
    bucket.cacheWriteTokens += itemCacheWrite;
    bucket.netTokens += itemNet;
    if (modelItem.hasCredit) {
      const c = Number(modelItem.credit || 0);
      bucket.credit += c;
      if (isSubagent) bucket.subagentCredit += c;
      else bucket.mainCredit += c;
      bucket.hasCredit = true;
    }
  };

  let mainCredit = 0;
  let mainHasCredit = false;
  let mainInputTokens = 0;
  let mainOutputTokens = 0;
  let mainThinkingTokens = 0;
  let mainTotalTokens = 0;
  let mainCacheHitTokens = 0;
  let mainCacheMissTokens = 0;
  let mainModelCalls = 0;
  let totalTurns = 0;

  let subCredit = 0;
  let subHasCredit = false;
  let subInputTokens = 0;
  let subOutputTokens = 0;
  let subThinkingTokens = 0;
  let subTotalTokens = 0;
  let subCacheHitTokens = 0;
  let subCacheMissTokens = 0;
  let subModelCalls = 0;
  let totalSubagentCount = 0;

  const sessionDetails = [];

  for (const rec of fileRecordByPath.values()) {
    const mainUsage = readCachedSessionUsage(rec.filePath, rec.stat, rec.provider, rec.sessionId);
    if (!mainUsage) continue;

    const ms = mainUsage.summary;
    const subUsages = readSubagentUsagesForSession(rec.filePath, rec.sessionId, rec.provider, rec.codexRoot || '');

    // 跳过完全空的 0 调用、0 轮次占位会话
    if (ms.modelCalls === 0 && ms.totalTokens === 0 && mainUsage.turns === 0 && subUsages.length === 0) {
      continue;
    }

    totalTurns += mainUsage.turns;
    mainModelCalls += ms.modelCalls;
    mainInputTokens += ms.inputTokens;
    mainOutputTokens += ms.outputTokens;
    mainThinkingTokens += ms.thinkingTokens;
    mainTotalTokens += ms.totalTokens;
    mainCacheHitTokens += ms.cacheHitTokens;
    mainCacheMissTokens += ms.cacheMissTokens;
    if (ms.hasCredit) {
      mainCredit += ms.credit;
      mainHasCredit = true;
    }
    for (const mItem of mainUsage.models) {
      mergeModelBucket(mItem, false);
    }

    let sessSubCredit = 0;
    let sessSubHasCredit = false;
    let sessSubInput = 0;
    let sessSubOutput = 0;
    let sessSubThinking = 0;
    let sessSubTotal = 0;
    let sessSubCacheHit = 0;
    let sessSubCacheMiss = 0;
    let sessSubCalls = 0;
    const sessionModelNames = new Set(mainUsage.models.map((m) => m.model).filter(Boolean));

    const publicSubagents = subUsages.map((su) => {
      const ss = su.summary;
      totalSubagentCount += 1;
      sessSubCalls += ss.modelCalls;
      sessSubInput += ss.inputTokens;
      sessSubOutput += ss.outputTokens;
      sessSubThinking += ss.thinkingTokens;
      sessSubTotal += ss.totalTokens;
      sessSubCacheHit += ss.cacheHitTokens;
      sessSubCacheMiss += ss.cacheMissTokens;
      if (ss.hasCredit) {
        sessSubCredit += ss.credit;
        sessSubHasCredit = true;
      }
      for (const mItem of su.models) {
        if (mItem.model) sessionModelNames.add(mItem.model);
        mergeModelBucket(mItem, true);
      }
      return {
        subagentId: su.subagentId,
        agentName: su.agentName,
        model: su.model,
        models: su.models.map((m) => m.model),
        turns: su.turns,
        modelCalls: ss.modelCalls,
        credit: roundUsageDecimal(ss.credit, 4),
        hasCredit: ss.hasCredit,
        inputTokens: ss.inputTokens,
        outputTokens: ss.outputTokens,
        thinkingTokens: ss.thinkingTokens,
        totalTokens: ss.totalTokens,
        cacheHitTokens: ss.cacheHitTokens,
        cacheMissTokens: ss.cacheMissTokens,
        cacheHitRate: ss.cacheHitRate,
        updatedAt: su.updatedAt
      };
    });

    subModelCalls += sessSubCalls;
    subInputTokens += sessSubInput;
    subOutputTokens += sessSubOutput;
    subThinkingTokens += sessSubThinking;
    subTotalTokens += sessSubTotal;
    subCacheHitTokens += sessSubCacheHit;
    subCacheMissTokens += sessSubCacheMiss;
    if (sessSubHasCredit) {
      subCredit += sessSubCredit;
      subHasCredit = true;
    }

    const sessTotalInput = ms.inputTokens + sessSubInput;
    const sessTotalOutput = ms.outputTokens + sessSubOutput;
    const sessTotalThinking = ms.thinkingTokens + sessSubThinking;
    const sessTotalTokens = ms.totalTokens + sessSubTotal;
    const sessTotalCacheHit = ms.cacheHitTokens + sessSubCacheHit;
    const sessTotalCacheMiss = ms.cacheMissTokens + sessSubCacheMiss;
    const sessTotalHasCredit = Boolean(ms.hasCredit || sessSubHasCredit);
    const sessTotalCredit = roundUsageDecimal((ms.hasCredit ? ms.credit : 0) + sessSubCredit, 4);

    sessionDetails.push({
      sessionId: rec.sessionId,
      provider: mainUsage.provider || rec.provider,
      title: normalizeCompactTitle(mainUsage.title || rec.sessionId.slice(0, 8), 80),
      projectLabel: rec.projectLabel,
      cwd: mainUsage.cwd || rec.targetPath,
      startedAt: mainUsage.startedAt,
      updatedAt: new Date(rec.stat.mtimeMs).toISOString(),
      mtimeMs: rec.stat.mtimeMs,
      size: rec.stat.size,
      turns: mainUsage.turns,
      models: Array.from(sessionModelNames),
      total: {
        credit: sessTotalCredit,
        hasCredit: sessTotalHasCredit,
        inputTokens: sessTotalInput,
        outputTokens: sessTotalOutput,
        thinkingTokens: sessTotalThinking,
        totalTokens: sessTotalTokens,
        cacheHitTokens: sessTotalCacheHit,
        cacheMissTokens: sessTotalCacheMiss,
        cacheHitRate: computeCacheHitRate(sessTotalCacheHit, sessTotalInput),
        modelCalls: ms.modelCalls + sessSubCalls
      },
      main: {
        credit: roundUsageDecimal(ms.credit, 4),
        hasCredit: ms.hasCredit,
        totalTokens: ms.totalTokens,
        inputTokens: ms.inputTokens,
        outputTokens: ms.outputTokens,
        thinkingTokens: ms.thinkingTokens,
        cacheHitTokens: ms.cacheHitTokens,
        cacheMissTokens: ms.cacheMissTokens,
        cacheHitRate: ms.cacheHitRate,
        modelCalls: ms.modelCalls
      },
      mainModels: (mainUsage.models || [])
        .map((mItem) => ({
          model: mItem.model || mItem.modelId || '未知模型',
          modelId: mItem.modelId || mItem.model || '',
          modelCalls: Number(mItem.modelCalls || 0),
          credit: roundUsageDecimal(mItem.credit || 0, 4),
          hasCredit: Boolean(mItem.hasCredit),
          inputTokens: Number(mItem.inputTokens || 0),
          outputTokens: Number(mItem.outputTokens || 0),
          thinkingTokens: Number(mItem.thinkingTokens || 0),
          totalTokens: Number(mItem.totalTokens || 0),
          cacheHitTokens: Number(mItem.cacheHitTokens || 0),
          cacheMissTokens: Number(mItem.cacheMissTokens || 0),
          cacheHitRate: computeCacheHitRate(mItem.cacheHitTokens, mItem.inputTokens)
        }))
        .sort((a, b) => {
          if (b.credit !== a.credit) return b.credit - a.credit;
          if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
          return b.modelCalls - a.modelCalls;
        }),
      subagentsSummary: {
        count: publicSubagents.length,
        credit: roundUsageDecimal(sessSubCredit, 4),
        hasCredit: sessSubHasCredit,
        totalTokens: sessSubTotal,
        inputTokens: sessSubInput,
        outputTokens: sessSubOutput,
        thinkingTokens: sessSubThinking,
        cacheHitTokens: sessSubCacheHit,
        cacheMissTokens: sessSubCacheMiss,
        cacheHitRate: computeCacheHitRate(sessSubCacheHit, sessSubInput),
        modelCalls: sessSubCalls
      },
      subagents: publicSubagents
    });
  }

  sessionDetails.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const totalInputTokens = mainInputTokens + subInputTokens;
  const totalOutputTokens = mainOutputTokens + subOutputTokens;
  const totalThinkingTokens = mainThinkingTokens + subThinkingTokens;
  const totalTokens = mainTotalTokens + subTotalTokens;
  const totalCacheHitTokens = mainCacheHitTokens + subCacheHitTokens;
  const totalCacheMissTokens = mainCacheMissTokens + subCacheMissTokens;
  const totalHasCredit = Boolean(mainHasCredit || subHasCredit);
  const totalCredit = roundUsageDecimal(mainCredit + subCredit, 4);
  const totalNetTokens = totalCacheMissTokens + totalOutputTokens;

  const models = Array.from(globalModelMap.values())
    .map((b) => {
      const creditVal = roundUsageDecimal(b.credit, 4);
      const creditSharePercent =
        totalCredit > 0 && b.hasCredit ? roundUsageDecimal((creditVal / totalCredit) * 100, 1) : 0;
      const tokenSharePercent =
        totalTokens > 0 ? roundUsageDecimal((b.totalTokens / totalTokens) * 100, 1) : 0;
      const netTokenSharePercent =
        totalNetTokens > 0 ? roundUsageDecimal((b.netTokens / totalNetTokens) * 100, 1) : 0;
      return {
        ...b,
        credit: creditVal,
        mainCredit: roundUsageDecimal(b.mainCredit, 4),
        subagentCredit: roundUsageDecimal(b.subagentCredit, 4),
        creditSharePercent,
        tokenSharePercent,
        netTokenSharePercent,
        cacheHitRate: computeCacheHitRate(b.cacheHitTokens, b.inputTokens)
      };
    })
    .sort((a, b) => (b.credit - a.credit) || (b.netTokens - a.netTokens) || (b.totalTokens - a.totalTokens));

  return {
    scannedAt: new Date().toISOString(),
    scannedDirectories: normalizedTargets.map((t) => ({
      label: t.label,
      path: t.path,
      isRoot: t.isRoot,
      sessionCount: dirSessionCountMap.get(t.normKey) || 0
    })),
    summary: {
      sessionCount: sessionDetails.length,
      subagentCount: totalSubagentCount,
      totalTurns,
      totalModelCalls: mainModelCalls + subModelCalls,
      total: {
        credit: totalCredit,
        hasCredit: totalHasCredit,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        thinkingTokens: totalThinkingTokens,
        totalTokens,
        netTokens: totalNetTokens,
        cacheHitTokens: totalCacheHitTokens,
        cacheMissTokens: totalCacheMissTokens,
        cacheHitRate: computeCacheHitRate(totalCacheHitTokens, totalInputTokens)
      },
      main: {
        credit: roundUsageDecimal(mainCredit, 4),
        hasCredit: mainHasCredit,
        totalTokens: mainTotalTokens,
        inputTokens: mainInputTokens,
        outputTokens: mainOutputTokens,
        thinkingTokens: mainThinkingTokens,
        netTokens: mainCacheMissTokens + mainOutputTokens,
        cacheHitTokens: mainCacheHitTokens,
        cacheMissTokens: mainCacheMissTokens,
        cacheHitRate: computeCacheHitRate(mainCacheHitTokens, mainInputTokens),
        modelCalls: mainModelCalls
      },
      subagents: {
        credit: roundUsageDecimal(subCredit, 4),
        hasCredit: subHasCredit,
        totalTokens: subTotalTokens,
        inputTokens: subInputTokens,
        outputTokens: subOutputTokens,
        thinkingTokens: subThinkingTokens,
        netTokens: subCacheMissTokens + subOutputTokens,
        cacheHitTokens: subCacheHitTokens,
        cacheMissTokens: subCacheMissTokens,
        cacheHitRate: computeCacheHitRate(subCacheHitTokens, subInputTokens),
        modelCalls: subModelCalls
      }
    },
    models,
    sessions: sessionDetails.map(({ mtimeMs: _ignored, ...rest }) => rest)
  };
}

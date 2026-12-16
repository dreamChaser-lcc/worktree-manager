import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MODEL_PREF_CACHE_TTL_MS = 30_000;
const PROJECT_DIR_INDEX_TTL_MS = 15_000;
const TAIL_READ_BYTES = 196 * 1024;
const DEFAULT_CONTEXT_WINDOW = 200_000;

let cachedModelMeta = { value: null, expiresAt: 0 };
const projectDirIndexCache = new Map(); // rootDir -> { entries: [{ name, normKey, fullPath }], expiresAt }
const sessionFileParseCache = new Map(); // filePath -> { mtimeMs, size, parsed }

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

/** 找出给定 cwd 下最新活跃的 .jsonl 会话文件（兼容 CodeBuddy 与 Claude Code） */
function findLatestSessionFileForCwd(cwd) {
  const targetNormKey = normalizePathCompareKey(cwd);
  if (!targetNormKey) return null;

  const candidateRoots = [
    { provider: 'codebuddy', root: path.join(os.homedir(), '.codebuddy', 'projects') },
    { provider: 'claude', root: path.join(os.homedir(), '.claude', 'projects') }
  ];

  let bestMatch = null;
  for (const { provider, root } of candidateRoots) {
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
        if (!bestMatch || stat.mtimeMs > bestMatch.mtimeMs) {
          bestMatch = {
            provider,
            filePath: fullFilePath,
            sessionId: fileEnt.name.replace(/\.jsonl$/i, ''),
            mtimeMs: stat.mtimeMs,
            size: stat.size
          };
        }
      }
    } catch {
      // 忽略读取异常
    }
  }
  return bestMatch;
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

/** 解析单个会话 JSONL（尾部快速提取最新 token + 缓存轮数计数） */
function parseSessionFileSnapshot(fileMeta) {
  const cached = sessionFileParseCache.get(fileMeta.filePath);
  if (cached && cached.mtimeMs === fileMeta.mtimeMs && cached.size === fileMeta.size) {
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

    // 2. 轻量正则统计全文件真实对话轮数（小于 16MB 时读全文计数，有 mtime+size 缓存只算一次）
    if (fileMeta.size <= 16 * 1024 * 1024) {
      const fullContent = fs.readFileSync(fileMeta.filePath, 'utf8');
      const tmMatches = fullContent.match(/"type"\s*:\s*"turn-metrics"/g);
      turnMetricsCount = tmMatches ? tmMatches.length : 0;
      if (turnMetricsCount === 0) {
        const userMatches = fullContent.match(/"role"\s*:\s*"user"/g);
        userMessageCount = userMatches ? userMatches.length : 0;
      }
    }
  } catch {
    // 读取失败静默返回 null
  }

  const parsed = {
    latestUsage,
    turns: turnMetricsCount > 0 ? turnMetricsCount : userMessageCount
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
  const level = percent >= 85 || turns >= 25 ? 'danger' : percent >= 60 || turns >= 15 ? 'warning' : 'normal';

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

#!/usr/bin/env node
/**
 * 独立运行的本地 JSONL 会话思考链路读取脚本（供 Herdr App agent-trace Mod 调用）。
 *
 * 特点：
 * - 零第三方依赖，直接复用同目录的 session-trace-parser.js；
 * - 完全不依赖 worktree-manager 平台后端运行；
 * - 兼容 CodeBuddy CLI（~/.codebuddy/projects）、Codex CLI（~/.codex/sessions）与 Claude Code（~/.claude/projects）；
 * - 支持多仓工作区父目录智能匹配（若当前 cwd 在需求根目录，可自动匹配旗下子仓库的活跃会话）；
 * - 支持 CodeBuddy（subagents/*.jsonl）与 Codex（parent_thread_id）子代理自动挂载。
 *
 * 用法：node trace-cli.mjs <cwd> [sessionId] [maxTurns] [subagentId]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  attachSubagentTracesToMainTrace,
  parseSessionTraceJsonl
} from './session-trace-parser.mjs';

const HEAD_META_READ_BYTES = 24 * 1024;
const MAX_TRACE_FILE_BYTES = 32 * 1024 * 1024;

function normalizePathCompareKey(rawPath) {
  return String(rawPath || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z]:[\\/]+/, (match) => `${match[0]}-`)
    .replace(/[:\\/_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function normalizeCompactTitle(rawText, maxLen = 48) {
  const oneLine = String(rawText || '')
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return '';
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

function isCodexInjectedUserText(text) {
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
}

function readPreviewTitle(filePath, size) {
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
    let firstPrompt = '';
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
        return normalizeCompactTitle(obj.title);
      }
      if (!firstPrompt && obj.type === 'response_item' && obj.payload?.type === 'message' && obj.payload?.role === 'user') {
        const content = obj.payload.content;
        if (typeof content === 'string') {
          const cleaned = normalizeCompactTitle(content);
          if (cleaned && !isCodexInjectedUserText(cleaned)) firstPrompt = cleaned;
        } else if (Array.isArray(content)) {
          for (const item of content) {
            const raw = String(item?.text || item?.content || '').trim();
            if (!raw || isCodexInjectedUserText(raw)) continue;
            const cleaned = normalizeCompactTitle(raw);
            if (cleaned) {
              firstPrompt = cleaned;
              break;
            }
          }
        }
      } else if (!firstPrompt && obj.type === 'message' && obj.role === 'user') {
        const content = obj.content;
        if (typeof content === 'string') {
          const cleaned = normalizeCompactTitle(content);
          if (cleaned && !cleaned.startsWith('<')) firstPrompt = cleaned;
        } else if (Array.isArray(content)) {
          for (const item of content) {
            const cleaned = normalizeCompactTitle(item?.text || item?.content || '');
            if (cleaned && !cleaned.startsWith('<')) {
              firstPrompt = cleaned;
              break;
            }
          }
        }
      } else if (!firstPrompt && obj.type === 'user' && obj.message) {
        const content = obj.message.content;
        if (typeof content === 'string') {
          const cleaned = normalizeCompactTitle(content);
          if (cleaned && !cleaned.startsWith('<')) firstPrompt = cleaned;
        } else if (Array.isArray(content)) {
          for (const item of content) {
            if (item?.type === 'text' && typeof item.text === 'string') {
              const cleaned = normalizeCompactTitle(item.text);
              if (cleaned && !cleaned.startsWith('<')) {
                firstPrompt = cleaned;
                break;
              }
            }
          }
        }
      }
    }
    return firstPrompt;
  } catch {
    return '';
  }
}

let cachedCodexEntries = null;

function listCodexSessionEntries() {
  if (cachedCodexEntries) return cachedCodexEntries;
  const codexRoot = path.join(os.homedir(), '.codex', 'sessions');
  const entries = [];
  if (!fs.existsSync(codexRoot)) {
    cachedCodexEntries = entries;
    return entries;
  }

  const parseJsonStringField = (head, fieldRegex) => {
    const m = head.match(fieldRegex);
    if (!m) return '';
    try {
      return String(JSON.parse(`"${m[1]}"`) || '').trim();
    } catch {
      return '';
    }
  };

  const walk = (dirPath, depth) => {
    if (depth > 4) return;
    let items;
    try {
      items = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const fullPath = path.join(dirPath, item.name);
      if (item.isDirectory()) {
        walk(fullPath, depth + 1);
        continue;
      }
      if (!item.isFile() || !item.name.endsWith('.jsonl')) continue;
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size <= 0) continue;
        const readLen = Math.min(stat.size, 8192);
        const buf = Buffer.alloc(readLen);
        const fd = fs.openSync(fullPath, 'r');
        try {
          fs.readSync(fd, buf, 0, readLen, 0);
        } finally {
          fs.closeSync(fd);
        }
        const firstLine = buf.toString('utf8').split(/\r?\n/)[0] || '';
        if (!firstLine.includes('"session_meta"')) continue;

        let cwdVal = '';
        let sidVal = '';
        let parentSessionId = '';
        let isSubagent = false;
        let agentName = '';

        try {
          const parsed = JSON.parse(firstLine);
          if (parsed?.type === 'session_meta' && parsed.payload) {
            cwdVal = String(parsed.payload.cwd || '').trim();
            sidVal = String(parsed.payload.id || parsed.payload.session_id || '').trim();
            const sub = parsed.payload.source?.subagent?.thread_spawn;
            if (sub || parsed.payload.thread_source === 'subagent') {
              isSubagent = true;
              parentSessionId = String(sub?.parent_thread_id || '').trim();
              const rawPath = String(sub?.agent_path || parsed.payload.agent_path || '').trim();
              const lastSeg = rawPath ? rawPath.split('/').filter(Boolean).pop() : '';
              agentName = (lastSeg ? lastSeg.replace(/_/g, '-') : '') || String(sub?.agent_nickname || parsed.payload.agent_nickname || '').trim();
            }
          }
        } catch {
          cwdVal = parseJsonStringField(firstLine, /"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/);
          sidVal =
            parseJsonStringField(firstLine, /"id"\s*:\s*"((?:\\.|[^"\\])*)"/) ||
            parseJsonStringField(firstLine, /"session_id"\s*:\s*"((?:\\.|[^"\\])*)"/);
          parentSessionId = parseJsonStringField(firstLine, /"parent_thread_id"\s*:\s*"((?:\\.|[^"\\])*)"/);
          if (parentSessionId || firstLine.includes('"thread_spawn"') || firstLine.includes('"thread_source":"subagent"')) {
            isSubagent = true;
            const rawPath = parseJsonStringField(firstLine, /"agent_path"\s*:\s*"((?:\\.|[^"\\])*)"/);
            const lastSeg = rawPath ? rawPath.split('/').filter(Boolean).pop() : '';
            agentName =
              (lastSeg ? lastSeg.replace(/_/g, '-') : '') ||
              parseJsonStringField(firstLine, /"agent_nickname"\s*:\s*"((?:\\.|[^"\\])*)"/);
          }
        }

        if (!cwdVal) continue;
        const normKey = normalizePathCompareKey(cwdVal);
        if (!normKey) continue;
        const fallbackSid = item.name.replace(/\.jsonl$/i, '').replace(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/, '');
        entries.push({
          provider: 'codex',
          filePath: fullPath,
          sessionId: sidVal || fallbackSid,
          parentSessionId,
          isSubagent,
          agentName,
          cwd: cwdVal,
          normKey,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          updatedAt: new Date(stat.mtimeMs).toISOString()
        });
      } catch {
        // 忽略单个文件异常
      }
    }
  };

  walk(codexRoot, 0);
  cachedCodexEntries = entries;
  return entries;
}

function collectSessionFiles(cwd, limit = 15) {
  const targetNormKey = normalizePathCompareKey(cwd);
  if (!targetNormKey) return [];

  const roots = [
    { provider: 'codebuddy', root: path.join(os.homedir(), '.codebuddy', 'projects') },
    { provider: 'claude', root: path.join(os.homedir(), '.claude', 'projects') }
  ];

  const exactMatches = [];
  const childMatches = [];

  for (const { provider, root } of roots) {
    if (!fs.existsSync(root)) continue;
    let dirs;
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirs) {
      if (!dirent.isDirectory()) continue;
      const dirNormKey = normalizePathCompareKey(dirent.name);
      const isExact = dirNormKey === targetNormKey;
      const isChild = !isExact && dirNormKey.startsWith(`${targetNormKey}-`);
      if (!isExact && !isChild) continue;

      const fullDir = path.join(root, dirent.name);
      let files;
      try {
        files = fs.readdirSync(fullDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const fileEnt of files) {
        if (!fileEnt.isFile() || !fileEnt.name.endsWith('.jsonl')) continue;
        const fullFilePath = path.join(fullDir, fileEnt.name);
        try {
          const stat = fs.statSync(fullFilePath);
          if (stat.size <= 0) continue;
          const item = {
            provider,
            filePath: fullFilePath,
            sessionId: fileEnt.name.replace(/\.jsonl$/i, ''),
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            updatedAt: new Date(stat.mtimeMs).toISOString()
          };
          if (isExact) exactMatches.push(item);
          else childMatches.push(item);
        } catch {
          // 忽略单个文件异常
        }
      }
    }
  }

  // 同时扫描 Codex CLI 本地会话（排除子代理文件，避免污染主会话列表）
  for (const entry of listCodexSessionEntries()) {
    if (entry.isSubagent) continue;
    const isExact = entry.normKey === targetNormKey;
    const isChild = !isExact && entry.normKey.startsWith(`${targetNormKey}-`);
    if (!isExact && !isChild) continue;
    const item = {
      provider: 'codex',
      filePath: entry.filePath,
      sessionId: entry.sessionId,
      mtimeMs: entry.mtimeMs,
      size: entry.size,
      updatedAt: entry.updatedAt
    };
    if (isExact) exactMatches.push(item);
    else childMatches.push(item);
  }

  const chosen = exactMatches.length > 0 ? exactMatches : childMatches;
  chosen.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return chosen.slice(0, limit).map((item) => ({
    ...item,
    title: readPreviewTitle(item.filePath, item.size) || item.sessionId.slice(0, 8)
  }));
}

function readSubagentEntries(sessionFilePath, sessionId, provider) {
  if (provider === 'codex') {
    const matchedChildren = listCodexSessionEntries()
      .filter((entry) => entry.isSubagent && entry.parentSessionId === sessionId)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const results = [];
    for (const child of matchedChildren) {
      if (child.size <= 0 || child.size > MAX_TRACE_FILE_BYTES) continue;
      try {
        const content = fs.readFileSync(child.filePath, 'utf8');
        const trace = parseSessionTraceJsonl(content, { provider: 'codex', sessionId: child.sessionId });
        if (!trace.agentName && child.agentName) {
          trace.agentName = child.agentName;
        }
        results.push({
          subagentId: child.sessionId,
          fileName: path.basename(child.filePath),
          mtimeMs: child.mtimeMs,
          updatedAt: child.updatedAt,
          trace
        });
      } catch {
        // 跳过单个损坏文件
      }
    }
    return results;
  }

  const subDir = path.join(path.dirname(sessionFilePath), sessionId, 'subagents');
  let entries;
  try {
    if (!fs.existsSync(subDir)) return [];
    entries = fs.readdirSync(subDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
    const fp = path.join(subDir, ent.name);
    let stat;
    try {
      stat = fs.statSync(fp);
    } catch {
      continue;
    }
    if (stat.size <= 0 || stat.size > MAX_TRACE_FILE_BYTES) continue;
    try {
      const subId = ent.name.replace(/\.jsonl$/i, '');
      const content = fs.readFileSync(fp, 'utf8');
      const trace = parseSessionTraceJsonl(content, { provider, sessionId: subId });
      results.push({
        subagentId: trace.storeId || subId,
        fileName: ent.name,
        mtimeMs: stat.mtimeMs,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
        trace
      });
    } catch {
      // 跳过单个损坏文件
    }
  }
  return results;
}

function main() {
  const cwd = String(process.argv[2] || '').trim();
  const requestedSessionId = String(process.argv[3] || '').trim();
  const rawMaxTurns = process.argv[4];
  const requestedSubagentId = String(process.argv[5] || '').trim();
  const maxTurns =
    rawMaxTurns !== undefined && rawMaxTurns !== '' && Number.isFinite(Number(rawMaxTurns))
      ? Math.max(0, Math.min(200, Math.round(Number(rawMaxTurns))))
      : 40;

  if (!cwd) {
    process.stdout.write(JSON.stringify({ available: false, reason: 'missing-cwd', sessions: [], trace: null, activeSubagent: null }));
    return;
  }

  const sessions = collectSessionFiles(cwd, 15);
  if (sessions.length === 0) {
    process.stdout.write(JSON.stringify({ available: false, reason: 'no-session-file', cwd, sessions: [], trace: null, activeSubagent: null }));
    return;
  }

  const target = requestedSessionId
    ? sessions.find((s) => s.sessionId === requestedSessionId) || sessions[0]
    : sessions[0];

  const sessionsPublic = sessions.map((s) => ({
    sessionId: s.sessionId,
    provider: s.provider,
    title: s.title,
    updatedAt: s.updatedAt,
    size: s.size,
    isLatest: s.sessionId === sessions[0].sessionId
  }));

  if (target.size > MAX_TRACE_FILE_BYTES) {
    process.stdout.write(
      JSON.stringify({
        available: false,
        reason: 'file-too-large',
        cwd,
        sessionId: target.sessionId,
        sessions: sessionsPublic,
        trace: null,
        activeSubagent: null
      })
    );
    return;
  }

  try {
    const rawContent = fs.readFileSync(target.filePath, 'utf8');
    const parsedFull = parseSessionTraceJsonl(rawContent, {
      provider: target.provider,
      sessionId: target.sessionId
    });
    const subagentEntries = readSubagentEntries(target.filePath, target.sessionId, target.provider);
    const enriched = attachSubagentTracesToMainTrace(parsedFull, subagentEntries);

    const allTurns = enriched.turns || [];
    const slicedTurns =
      maxTurns > 0 && allTurns.length > maxTurns ? allTurns.slice(-maxTurns) : allTurns;

    let latestMtimeMs = target.mtimeMs;
    for (const se of subagentEntries) {
      if (se.mtimeMs > latestMtimeMs) latestMtimeMs = se.mtimeMs;
    }

    let activeSubagent = null;
    if (requestedSubagentId) {
      const matchedEntry = subagentEntries.find((item) => item.subagentId === requestedSubagentId);
      const matchedBrief = (enriched.subagents || []).find((item) => item.subagentId === requestedSubagentId);
      if (matchedEntry && matchedEntry.trace) {
        const subTurnsAll = matchedEntry.trace.turns || [];
        const subTurnsSliced =
          maxTurns > 0 && subTurnsAll.length > maxTurns ? subTurnsAll.slice(-maxTurns) : subTurnsAll;
        activeSubagent = {
          subagentId: matchedEntry.subagentId,
          agentName: matchedBrief?.agentName || matchedEntry.trace.agentName || 'subagent',
          description: matchedBrief?.description || '',
          status: matchedBrief?.status || 'completed',
          updatedAt: matchedEntry.updatedAt,
          trace: {
            ...matchedEntry.trace,
            title: matchedBrief?.description || matchedEntry.trace.agentName || matchedEntry.subagentId,
            totalTurns: subTurnsAll.length,
            omittedTurns: subTurnsAll.length - subTurnsSliced.length,
            turns: subTurnsSliced
          }
        };
      }
    }

    process.stdout.write(
      JSON.stringify({
        available: true,
        cwd,
        sessionId: target.sessionId,
        provider: target.provider,
        updatedAt: new Date(latestMtimeMs).toISOString(),
        sessions: sessionsPublic,
        activeSubagent,
        trace: {
          ...enriched,
          title: normalizeCompactTitle(enriched.title || target.title, 72),
          totalTurns: allTurns.length,
          omittedTurns: allTurns.length - slicedTurns.length,
          turns: slicedTurns
        }
      })
    );
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        available: false,
        reason: 'read-failed',
        error: String(err?.message || err),
        cwd,
        sessions: sessionsPublic,
        trace: null,
        activeSubagent: null
      })
    );
  }
}

main();

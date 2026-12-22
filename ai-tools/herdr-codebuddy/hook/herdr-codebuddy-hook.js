#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/*
 * CodeBuddy hook 事件 → Herdr 的 agent 状态（OSC 7501）。
 *
 * Herdr 只解析「终端输出」里的 OSC 7501，而 hook 的 stdout 是父进程给的管道，
 * 写进去到不了终端；herdr-core 也没有设置状态的 API（hc 只有 server.status）。
 * 所以这里不自己上报：把状态落到一个按终端分文件的小文件里，
 * 由启动 CodeBuddy 的 supervisor（codebuddy-herdr-supervisor.js，stdout 就是 pty）
 * 轮询后写成 OSC 7501。
 *
 * 早期版本调用 `hc pane report-agent` + HERDR_ENV/HERDR_PANE_ID：
 * 那是 Herdr TUI 的约定，herdr app/0.9.x 只注入 HC_TERMINAL_ID / HC_TERMINAL_SOCKET，
 * hook 每次都在第一行 return，从未上报过（日志为空）。
 */

// Which state each event reports; the supervisor turns it into OSC 7501.
const EVENTS = {
  SessionStart: { state: 'idle' },
  UserPromptSubmit: { state: 'working' },
  // Nothing fires for the answer to a prompt, so the tool events are the only
  // thing that clears `blocked`, and a long approved tool keeps it.
  PreToolUse: { state: 'working' },
  PostToolUse: { state: 'working' },
  PostToolUseFailure: { state: 'working' },
  // The auto-mode classifier denies without a tool event following.
  PermissionDenied: { state: 'working' },
  // Herdr 语义：done = 这一轮跑完（用户看到后自动回落成 idle），blocked = 在等你。
  Stop: { state: 'done' },
  // A turn that ends on an API error sends no Stop.
  StopFailure: { state: 'done' },
  Notification: { state: 'blocked' },
  // /clear pairs this with a SessionStart(clear); reporting nothing avoids
  // a stale state landing after the next session's first event.
  SessionEnd: {},
};

const STATUS_DIR = path.join(os.tmpdir(), 'herdr-codebuddy-status');
const KNOWN_STATES = new Set(['working', 'blocked', 'idle', 'done']);

// What one hook event should report, or null when it maps to nothing.
// Pure: reads the event only, no env, no I/O.
function decide(event) {
  const name = event?.hook_event_name;
  if (!Object.hasOwn(EVENTS, name)) return null;
  // CodeBuddy applies the matcher already; this survives a hand-edited
  // settings.json that matches an unrelated notification.
  if (name === 'Notification' && event.notification_type !== 'permission_prompt') return null;

  // 'compact' keeps the turn running, so it stays working; /clear's
  // SessionEnd is skipped entirely (see the SessionEnd row above).
  let state = EVENTS[name].state;
  if (name === 'SessionStart' && event.source === 'compact') state = 'working';
  if (name === 'SessionEnd' && event.reason === 'clear') return null;
  if (!state || !KNOWN_STATES.has(state)) return null;

  return { name, state, message: name === 'Notification' ? 'CodeBuddy permission required' : null };
}

// The state file the supervisor watches; one per Herdr terminal.
function resolveStateFile(terminalId) {
  const normalizedId = String(terminalId || '').trim();
  if (!normalizedId) return null;
  return path.join(STATUS_DIR, `${normalizedId}.state`);
}

// Per-terminal session binding metadata for worktree-manager / Herdr UI
// so multiple CodeBuddy terminals in the same cwd never hijack each other's session trace.
function resolveMetaFile(terminalId) {
  const normalizedId = String(terminalId || '').trim();
  if (!normalizedId || !/^[A-Za-z0-9._-]+$/.test(normalizedId)) return null;
  return path.join(STATUS_DIR, `${normalizedId}.meta.json`);
}

function writeState(stateFile, state) {
  fs.mkdirSync(STATUS_DIR, { recursive: true });
  fs.writeFileSync(stateFile, state, 'utf8');
}

function writeTerminalMeta(terminalId, event) {
  const metaFile = resolveMetaFile(terminalId);
  if (!metaFile || !event || typeof event !== 'object') return;
  const sessionId = typeof event.session_id === 'string' ? event.session_id.trim() : '';
  const transcriptPath = typeof event.transcript_path === 'string' ? event.transcript_path.trim() : '';
  const cwd = typeof event.cwd === 'string' ? event.cwd.trim() : '';
  if (!sessionId && !transcriptPath) return;

  fs.mkdirSync(STATUS_DIR, { recursive: true });
  const payload = {
    terminalId: String(terminalId).trim(),
    sessionId,
    transcriptPath,
    cwd,
    eventName: typeof event.hook_event_name === 'string' ? event.hook_event_name : '',
    updatedAt: Date.now(),
  };
  fs.writeFileSync(metaFile, JSON.stringify(payload), 'utf8');
}

async function main() {
  const terminalId = process.env.HC_TERMINAL_ID;
  const stateFile = resolveStateFile(terminalId);
  if (!stateFile) return;

  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  let event;
  try {
    event = JSON.parse(input);
  } catch {
    return;
  }

  // Record terminal -> session binding even if this event doesn't change OSC 7501 state.
  if (event?.hook_event_name !== 'SessionEnd') {
    try {
      writeTerminalMeta(terminalId, event);
    } catch {
      // Ignore metadata write failures so hook never disrupts CodeBuddy.
    }
  }

  const report = decide(event);
  if (!report) return;

  try {
    writeState(stateFile, report.state);
  } catch {
    // Herdr's contract says to ignore failures; a missing temp dir is not
    // worth failing a CodeBuddy turn over.
  }
}

module.exports = { EVENTS, decide, resolveStateFile, resolveMetaFile, writeTerminalMeta };

if (require.main === module) main().catch(() => {});

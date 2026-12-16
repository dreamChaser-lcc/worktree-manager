#!/usr/bin/env node
'use strict';

const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/*
 * 启动 CodeBuddy，并把 hook 写下的状态转成 Herdr 的 OSC 7501。
 *
 * 为什么非要这一层：Herdr 只解析「终端输出」里的 OSC 7501，
 * hook 的 stdout 是管道、往 CONOUT$ 写也到不了 pty，只有本进程的 stdout
 * 就是 hc 给的那个 pty。子进程用 stdio inherit，CodeBuddy 的 TUI 直接吃
 * 这个 pty；本进程只往同一个 stdout 里补一小段 OSC（终端会消费掉，不显示）。
 *
 * 状态来源：~/.codebuddy/hooks/herdr-codebuddy-hook.js 按 hook 事件写
 * %TEMP%/herdr-codebuddy-status/<HC_TERMINAL_ID>.state。
 * 没有 HC_TERMINAL_ID（不在 herdr 里跑）时不做任何上报，行为等同普通启动。
 */

const STATUS_DIR = path.join(os.tmpdir(), 'herdr-codebuddy-status');
const KNOWN_STATES = new Set(['working', 'blocked', 'idle', 'done']);
const POLL_INTERVAL_MS = 200;

const terminalId = String(process.env.HC_TERMINAL_ID || '').trim();
const stateFile = terminalId ? path.join(STATUS_DIR, `${terminalId}.state`) : null;

// Herdr 的 OSC 7501：state=working/blocked/idle/done，app 是 agent 名。
function reportState(state) {
  if (!KNOWN_STATES.has(state)) return;
  process.stdout.write(`\u001b]7501;state=${state}:app=codebuddy\u001b\\`);
}

function readStateFile() {
  if (!stateFile) return null;
  try {
    const stateText = fs.readFileSync(stateFile, 'utf8').trim();
    return KNOWN_STATES.has(stateText) ? stateText : null;
  } catch {
    return null;
  }
}

// 上一次同名终端留下的状态必须丢掉，否则新会话一开就是旧的 working。
function clearStaleState() {
  if (!stateFile) return;
  try {
    fs.unlinkSync(stateFile);
  } catch {
    // 没有旧文件是常态
  }
}

function clearOwnState() {
  if (!stateFile) return;
  try {
    fs.unlinkSync(stateFile);
  } catch {
    // 进程已经退出时文件可能已经不在
  }
}

function startWatcher() {
  if (!stateFile) return null;
  clearStaleState();
  reportState('idle');

  let lastReportedState = 'idle';
  return setInterval(() => {
    const nextState = readStateFile();
    if (!nextState || nextState === lastReportedState) return;
    lastReportedState = nextState;
    reportState(nextState);
  }, POLL_INTERVAL_MS);
}

// 优先 codebuddy（平台与旧配置都用它）；本机也装了 CodeBuddy CN 的 buddycn，作为兜底。
function resolveCodebuddyCommand() {
  for (const candidateCommand of ['codebuddy', 'buddycn']) {
    try {
      execFileSync('where.exe', [candidateCommand], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
      return candidateCommand;
    } catch {
      // 继续试下一个
    }
  }
  return null;
}

function main() {
  const watcherTimer = startWatcher();
  const codebuddyCommand = resolveCodebuddyCommand();

  if (!codebuddyCommand) {
    process.stderr.write('codebuddy-herdr: 未找到 codebuddy / buddycn 命令，请先安装 CodeBuddy CLI\r\n');
    if (watcherTimer) clearInterval(watcherTimer);
    clearOwnState();
    process.exit(1);
  }

  const child = spawn('cmd.exe', ['/c', codebuddyCommand, ...process.argv.slice(2)], {
    stdio: 'inherit',
    windowsHide: false,
  });

  child.on('error', (error) => {
    process.stderr.write(`codebuddy-herdr: 启动 codebuddy 失败: ${error.message}\r\n`);
    if (watcherTimer) clearInterval(watcherTimer);
    clearOwnState();
    process.exit(1);
  });

  child.on('exit', (code) => {
    if (watcherTimer) clearInterval(watcherTimer);
    clearOwnState();
    process.exit(code ?? 0);
  });

  // Ctrl+C 由 pty 里的 CodeBuddy 自己接管；这一层收到 SIGINT 不能先死掉。
  process.on('SIGINT', () => {});
}

module.exports = { reportState, readStateFile, clearStaleState, KNOWN_STATES };

if (require.main === module) main();
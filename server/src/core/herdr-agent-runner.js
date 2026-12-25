import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveHerdrAppExecutable } from './herdr-app-opener.js';
import { ValidationError } from './errors.js';

const execFileAsync = promisify(execFile);

// 静态环境探测缓存（CLI 是否安装、hc/herdr 可执行路径），避免每次 overview 串行拉起 6+ 个 where.exe
const STATIC_DETECT_TTL_MS = 60_000;
const commandAvailableCache = new Map();
let cachedHcExecutable = { value: null, expiresAt: 0 };
let cachedHerdrAppExecutable = { value: null, expiresAt: 0 };

/** 内置常用 Agent CLI 预设（解耦不绑定单一工具，设置页可自由增删改） */
export const DEFAULT_AGENT_CLI_PRESET_LIST = [
  { id: 'codebuddy', label: 'CodeBuddy CLI', command: 'codebuddy', args: [], builtin: true },
  { id: 'claude', label: 'Claude Code', command: 'claude', args: [], builtin: true },
  { id: 'codex', label: 'Codex CLI', command: 'codex', args: [], builtin: true },
  { id: 'gemini', label: 'Gemini CLI', command: 'gemini', args: [], builtin: true },
  { id: 'opencode', label: 'OpenCode', command: 'opencode', args: [], builtin: true }
];

/**
 * 按 CLI 命令名解析不同权限模式对应的启动参数。
 * 默认 permissionMode = 'bypass'（全部权限，自动跳过权限确认）。
 */
export function resolveAgentPermissionArgs(commandText, permissionMode = 'bypass') {
  const mode = String(permissionMode || 'bypass').trim();
  if (mode === 'default') return [];
  const baseName = path
    .basename(String(commandText || '').trim())
    .replace(/\.(exe|cmd|bat|ps1)$/i, '')
    .toLowerCase();

  if (baseName === 'codebuddy') {
    if (mode === 'bypass') return ['--permission-mode', 'bypassPermissions'];
    if (mode === 'acceptEdits') return ['--permission-mode', 'acceptEdits'];
  }
  if (baseName === 'claude') {
    if (mode === 'bypass') return ['--dangerously-skip-permissions'];
    if (mode === 'acceptEdits') return ['--permission-mode', 'acceptEdits'];
  }
  if (baseName === 'codex') {
    if (mode === 'bypass') return ['--dangerously-bypass-approvals-and-sandbox'];
    if (mode === 'acceptEdits') return ['--full-auto'];
  }
  if (baseName === 'gemini') {
    if (mode === 'bypass') return ['--yolo'];
  }
  return [];
}

/** 按 CLI 命令名解析“复用最近上下文”参数（仅支持的 CLI 追加） */
export function resolveAgentContinueArgs(commandText, continueLastSession = false) {
  if (!continueLastSession) return [];
  const baseName = path
    .basename(String(commandText || '').trim())
    .replace(/\.(exe|cmd|bat|ps1)$/i, '')
    .toLowerCase();
  if (baseName === 'codebuddy' || baseName === 'claude') {
    return ['--continue'];
  }
  if (baseName === 'codex') {
    return ['resume', '--last'];
  }
  return [];
}

/** 合并 CLI 自定义参数、复用上下文参数与权限模式参数（已有显式参数时不重复追加） */
export function buildAgentLaunchArgv(cliItem, permissionMode = 'bypass', { continueLastSession = false } = {}) {
  const baseCommand = String(cliItem?.command || '').trim();
  const customArgs = Array.isArray(cliItem?.args) ? cliItem.args.map((item) => String(item)) : [];
  const alreadyHasContinueFlag = customArgs.some((arg) =>
    ['-c', '--continue', '--resume', 'resume'].includes(arg)
  );
  const alreadyHasPermissionFlag = customArgs.some((arg) =>
    ['--permission-mode', '--dangerously-skip-permissions', '-y', '--yolo', '--full-auto', '--dangerously-bypass-approvals-and-sandbox'].includes(arg)
  );
  const continueArgs = alreadyHasContinueFlag ? [] : resolveAgentContinueArgs(baseCommand, continueLastSession);
  const permArgs = alreadyHasPermissionFlag ? [] : resolveAgentPermissionArgs(baseCommand, permissionMode);
  return [baseCommand, ...continueArgs, ...permArgs, ...customArgs];
}

const SAFE_TERMINAL_ADDRESS_PATTERN = /^[A-Za-z0-9._-]+$/;

/** 规范化目录路径便于跨斜杠/大小写比较 */
export function normalizeFolderPath(folderPath) {
  return String(folderPath || '')
    .trim()
    .replace(/[\\/]+$/, '')
    .replace(/\//g, '\\')
    .toLowerCase();
}

/** 探测命令是否在 PATH 或绝对路径上可用（仅只读探测，带 60s 进程缓存避免重复拉起 where.exe） */
export function detectCommandAvailable(commandText, { bypassCache = false } = {}) {
  const normalizedCommand = String(commandText || '').trim();
  if (!normalizedCommand) return false;
  if (path.isAbsolute(normalizedCommand)) {
    return fs.existsSync(normalizedCommand);
  }
  const cacheKey = normalizedCommand.toLowerCase();
  const now = Date.now();
  if (!bypassCache) {
    const cached = commandAvailableCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
  }
  const lookupBin = process.platform === 'win32' ? 'where.exe' : 'which';
  let available = false;
  try {
    const result = spawnSync(lookupBin, [normalizedCommand], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 3000
    });
    available = result.status === 0;
  } catch {
    available = false;
  }
  commandAvailableCache.set(cacheKey, { value: available, expiresAt: now + STATIC_DETECT_TTL_MS });
  return available;
}

/** 异步探测命令是否可用（首次冷启动并发执行，不阻塞事件循环） */
async function detectCommandAvailableAsync(commandText) {
  const normalizedCommand = String(commandText || '').trim();
  if (!normalizedCommand) return false;
  if (path.isAbsolute(normalizedCommand)) {
    return fs.existsSync(normalizedCommand);
  }
  const cacheKey = normalizedCommand.toLowerCase();
  const now = Date.now();
  const cached = commandAvailableCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  const lookupBin = process.platform === 'win32' ? 'where.exe' : 'which';
  let available = false;
  try {
    await execFileAsync(lookupBin, [normalizedCommand], {
      windowsHide: true,
      timeout: 3000
    });
    available = true;
  } catch {
    available = false;
  }
  commandAvailableCache.set(cacheKey, { value: available, expiresAt: now + STATIC_DETECT_TTL_MS });
  return available;
}

/** 合并用户自定义 CLI 与内置预设，并附带本机安装探测结果 */
export function buildAgentCliListWithAvailability(configuredCliList) {
  const baseList =
    Array.isArray(configuredCliList) && configuredCliList.length > 0
      ? configuredCliList
      : DEFAULT_AGENT_CLI_PRESET_LIST;

  return baseList.map((cliItem) => ({
    id: String(cliItem.id || '').trim(),
    label: String(cliItem.label || cliItem.command || '').trim(),
    command: String(cliItem.command || '').trim(),
    args: Array.isArray(cliItem.args) ? cliItem.args.map((arg) => String(arg)) : [],
    builtin: Boolean(cliItem.builtin),
    available: detectCommandAvailable(cliItem.command)
  }));
}

/** 并发异步版 CLI 可用性探测（冷启动 5 个 CLI 并行探测，命中缓存时 < 1ms） */
export async function buildAgentCliListWithAvailabilityAsync(configuredCliList) {
  const baseList =
    Array.isArray(configuredCliList) && configuredCliList.length > 0
      ? configuredCliList
      : DEFAULT_AGENT_CLI_PRESET_LIST;

  return Promise.all(
    baseList.map(async (cliItem) => ({
      id: String(cliItem.id || '').trim(),
      label: String(cliItem.label || cliItem.command || '').trim(),
      command: String(cliItem.command || '').trim(),
      args: Array.isArray(cliItem.args) ? cliItem.args.map((arg) => String(arg)) : [],
      builtin: Boolean(cliItem.builtin),
      available: await detectCommandAvailableAsync(cliItem.command)
    }))
  );
}

function resolveHerdrAppExecutableCached() {
  const now = Date.now();
  if (cachedHerdrAppExecutable.expiresAt > now) {
    return cachedHerdrAppExecutable.value;
  }
  const resolved = resolveHerdrAppExecutable();
  cachedHerdrAppExecutable = { value: resolved, expiresAt: now + STATIC_DETECT_TTL_MS };
  return resolved;
}

/** 定位 hc（herdr-core）可执行文件：PATH → 常见安装路径 → herdr-app 同级兄弟目录（带 60s 缓存） */
export function resolveHcExecutable({ bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && cachedHcExecutable.expiresAt > now) {
    return cachedHcExecutable.value;
  }
  const lookupBin = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const stdoutText = execFileSync(lookupBin, ['hc'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const firstMatch = String(stdoutText || '')
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^"|"$/g, ''))
      .find(Boolean);
    if (firstMatch && fs.existsSync(firstMatch)) {
      cachedHcExecutable = { value: firstMatch, expiresAt: now + STATIC_DETECT_TTL_MS };
      return firstMatch;
    }
  } catch {
    // 继续尝试常见路径
  }

  const candidatePathList = [];
  const herdrAppPath = resolveHerdrAppExecutableCached();
  if (herdrAppPath) {
    const appDir = path.dirname(herdrAppPath);
    candidatePathList.push(path.join(appDir, 'hc.exe'));
    candidatePathList.push(path.join(path.dirname(appDir), 'herdr-core', 'hc.exe'));
  }
  candidatePathList.push('D:\\softwares\\herdr-core\\hc.exe');
  if (process.env.LOCALAPPDATA) {
    candidatePathList.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'herdr-core', 'hc.exe'));
  }
  for (const candidatePath of candidatePathList) {
    if (candidatePath && fs.existsSync(candidatePath)) {
      cachedHcExecutable = { value: candidatePath, expiresAt: now + STATIC_DETECT_TTL_MS };
      return candidatePath;
    }
  }
  cachedHcExecutable = { value: null, expiresAt: now + STATIC_DETECT_TTL_MS };
  return null;
}

/** 查询 herdr-app 当前布局（未运行时返回 null） */
export function readHerdrAppLayout(appExecutable) {
  if (!appExecutable) return null;
  try {
    const rawText = execFileSync(appExecutable, ['ls'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 6000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const parsed = JSON.parse(rawText);
    return parsed && Array.isArray(parsed.spaces) ? parsed : null;
  } catch {
    return null;
  }
}

async function readHerdrAppLayoutAsync(appExecutable) {
  if (!appExecutable) return null;
  try {
    const { stdout } = await execFileAsync(appExecutable, ['ls'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
    const parsed = JSON.parse(stdout);
    return parsed && Array.isArray(parsed.spaces) ? parsed : null;
  } catch {
    return null;
  }
}

/** 查询 hc 存活终端列表（失败或未安装时返回空数组） */
export function readHcTerminalList(hcExecutable) {
  if (!hcExecutable) return [];
  try {
    const rawText = execFileSync(hcExecutable, ['ls', '--json'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 6000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const parsed = JSON.parse(rawText);
    return parsed && Array.isArray(parsed.terminals) ? parsed.terminals : [];
  } catch {
    return [];
  }
}

async function readHcTerminalListAsync(hcExecutable) {
  if (!hcExecutable) return [];
  try {
    const { stdout } = await execFileAsync(hcExecutable, ['ls', '--json'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    });
    const parsed = JSON.parse(stdout);
    return parsed && Array.isArray(parsed.terminals) ? parsed.terminals : [];
  } catch {
    return [];
  }
}

const KNOWN_AGENT_NAME_PATTERN = /(?:^|[\s(/\\_-])(codebuddy|claude|codex|gemini|opencode)(?:$|[\s)\\/_.-])/i;
const SHELL_PROCESS_NAME_SET = new Set([
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'cmd',
  'cmd.exe',
  'bash',
  'bash.exe',
  'sh',
  'zsh',
  'fish',
  'nu',
  'wsl',
  'wsl.exe',
  'windowsterminal.exe',
  'conhost.exe',
  'node',
  'node.exe'
]);
const AGENT_TAB_HINT_PATTERN = /(codebuddy|claude|codex|gemini|opencode|需求开发|缺陷修复|需求调整|接力会话|恢复会话|需求管家)/i;
const AGENT_SCREEN_SIGNATURE_PATTERN = /(bypass permissions on|ctrl\+o to expand|Worked for \d+|CodeBuddy Code|Claude Code|OpenAI Codex|codex-cli|context left|for agents|deepseek-v|glm-5|kimi-k|minimax-m|gpt-[56]|claude-(?:sonnet|opus|haiku))/i;

/**
 * 综合 Herdr 元数据（paneApp / agent 进程 / turn / labels / tabName）与可选终端屏幕输出，
 * 精准判定一个 Herdr 终端是否为 Agent 终端（区分普通命令行 / dev server 终端）。
 */
export function detectHerdrTerminalAgentInfo(terminalItem = {}, { outputText = '' } = {}) {
  const paneApp = String(terminalItem.paneApp || terminalItem.app || '').trim();
  const procName = path.basename(String(terminalItem.agent || '').trim()).toLowerCase();
  const labels = terminalItem.labels && typeof terminalItem.labels === 'object' ? terminalItem.labels : {};
  const tabName = String(terminalItem.tabName || '').trim();
  const turn = Number(terminalItem.turn || 0);

  if (paneApp) {
    return { isAgentTerminal: true, agentKind: paneApp.toLowerCase(), reason: 'herdr-app' };
  }
  if (procName && !SHELL_PROCESS_NAME_SET.has(procName)) {
    const match = procName.match(KNOWN_AGENT_NAME_PATTERN);
    return { isAgentTerminal: true, agentKind: match ? match[1].toLowerCase() : procName, reason: 'process' };
  }
  if (turn > 0) {
    return { isAgentTerminal: true, agentKind: 'agent', reason: 'hc-turn' };
  }
  if (labels.cli || labels.requirementId || labels.flowkitTaskId || labels.role) {
    return {
      isAgentTerminal: true,
      agentKind: String(labels.cli || 'agent').toLowerCase(),
      reason: 'labels'
    };
  }
  if (tabName && AGENT_TAB_HINT_PATTERN.test(tabName)) {
    const match = tabName.match(KNOWN_AGENT_NAME_PATTERN);
    return {
      isAgentTerminal: true,
      agentKind: match ? match[1].toLowerCase() : 'agent',
      reason: 'tab-name'
    };
  }
  if (outputText) {
    const cleanedTail = String(outputText)
      .slice(-2400)
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
    if (AGENT_SCREEN_SIGNATURE_PATTERN.test(cleanedTail)) {
      const match = cleanedTail.match(KNOWN_AGENT_NAME_PATTERN);
      return {
        isAgentTerminal: true,
        agentKind: match ? match[1].toLowerCase() : 'agent',
        reason: 'screen-signature'
      };
    }
  }
  return { isAgentTerminal: false, agentKind: 'shell', reason: 'shell-only' };
}

function mergeHerdrEnvironmentSnapshot(herdrAppExecutable, hcExecutable, layout, hcTerminalList) {
  const terminalMetaMap = new Map();
  if (layout && Array.isArray(layout.spaces)) {
    for (const spaceItem of layout.spaces) {
      for (const tabItem of spaceItem.tabs || []) {
        for (const paneTerm of tabItem.terminals || []) {
          if (!paneTerm.terminal) continue;
          terminalMetaMap.set(paneTerm.terminal, {
            spaceId: spaceItem.id,
            spaceName: spaceItem.name || '',
            spaceFolder: spaceItem.folder || '',
            tabId: tabItem.id,
            tabName: tabItem.name || '',
            tabActive: Boolean(tabItem.active),
            paneId: paneTerm.pane || '',
            paneApp: paneTerm.app || '',
            paneStatus: paneTerm.status || ''
          });
        }
      }
    }
  }

  const terminals = hcTerminalList.map((hcItem) => {
    const layoutMeta = terminalMetaMap.get(hcItem.address) || {};
    const baseItem = {
      address: hcItem.address,
      agent: hcItem.agent || '',
      cwd: hcItem.cwd || '',
      state: hcItem.state || 'live',
      turn: Number(hcItem.turn || 0),
      where: hcItem.where || '',
      labels: hcItem.labels && typeof hcItem.labels === 'object' ? hcItem.labels : {},
      spaceId: layoutMeta.spaceId || null,
      spaceName: layoutMeta.spaceName || '',
      spaceFolder: layoutMeta.spaceFolder || '',
      tabId: layoutMeta.tabId || null,
      tabName: layoutMeta.tabName || '',
      paneApp: layoutMeta.paneApp || '',
      paneStatus: layoutMeta.paneStatus || ''
    };
    const agentInfo = detectHerdrTerminalAgentInfo(baseItem);
    return {
      ...baseItem,
      isAgentTerminal: agentInfo.isAgentTerminal,
      agentKind: agentInfo.agentKind
    };
  });

  return {
    herdrAppInstalled: Boolean(herdrAppExecutable),
    herdrAppRunning: Boolean(layout),
    hcInstalled: Boolean(hcExecutable),
    spaces: layout ? layout.spaces : [],
    terminals
  };
}

/**
 * 综合 herdr-app 布局与 hc 终端状态，返回统一的活跃终端快照（同步兼容版）。
 */
export function inspectHerdrEnvironment() {
  const herdrAppExecutable = resolveHerdrAppExecutableCached();
  const hcExecutable = resolveHcExecutable();
  const layout = readHerdrAppLayout(herdrAppExecutable);
  const hcTerminalList = readHcTerminalList(hcExecutable);
  return mergeHerdrEnvironmentSnapshot(herdrAppExecutable, hcExecutable, layout, hcTerminalList);
}

/**
 * 并发异步版环境快照：herdr-app ls 与 hc ls --json 并行查询且不阻塞事件循环。
 */
export async function inspectHerdrEnvironmentAsync() {
  const herdrAppExecutable = resolveHerdrAppExecutableCached();
  const hcExecutable = resolveHcExecutable();
  const [layout, hcTerminalList] = await Promise.all([
    readHerdrAppLayoutAsync(herdrAppExecutable),
    readHcTerminalListAsync(hcExecutable)
  ]);
  return mergeHerdrEnvironmentSnapshot(herdrAppExecutable, hcExecutable, layout, hcTerminalList);
}

/** 读取某个终端的当前屏幕与历史输出（hc read） */
export function readHerdrTerminalOutput(address, maxChars = 12000) {
  const trimmedAddress = String(address || '').trim();
  if (!SAFE_TERMINAL_ADDRESS_PATTERN.test(trimmedAddress)) {
    throw new ValidationError(`非法的终端地址：${address}`);
  }
  const hcExecutable = resolveHcExecutable();
  if (!hcExecutable) {
    throw new ValidationError('未找到 hc（herdr-core）可执行文件，无法读取终端输出');
  }
  try {
    const outputText = execFileSync(hcExecutable, ['read', trimmedAddress], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const text = String(outputText || '');
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch (readError) {
    const message = String(readError.stderr || readError.message || '').trim();
    throw new ValidationError(`读取终端 ${trimmedAddress} 输出失败：${message}`);
  }
}

/** 向运行中的终端发送文本并回车（hc send） */
const ANSI_CSI_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * 探测 CodeBuddy CLI 终端当前输入焦点是否停留在某个子 Agent 视图或子 Agent 选择面板中。
 * 当焦点停在子 Agent 上时，直接 hc send 会把主会话消息误发给该子 Agent。
 */
export function detectCodeBuddySubagentFocus(terminalOutput) {
  const cleaned = String(terminalOutput || '').replace(ANSI_CSI_PATTERN, '');
  if (!cleaned.trim()) {
    return { inSubagentFocus: false, targetAgent: '', reason: '' };
  }
  const tailLines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-14);

  for (let i = tailLines.length - 1; i >= 0; i -= 1) {
    const line = tailLines[i];
    // 1. 子 Agent 对话输入栏："> Message @flowkit-analyst-1...    @flowkit-analyst-1"
    const msgPromptMatch = line.match(/^>\s*Message\s+@([A-Za-z0-9._-]+)/i);
    if (msgPromptMatch) {
      return {
        inSubagentFocus: true,
        targetAgent: msgPromptMatch[1].replace(/\.+$/, ''),
        reason: 'subagent-message-prompt'
      };
    }
    // 2. 子 Agent 输入栏末尾显式标出 @agent-name（且非普通正文）
    const promptTailMatch = line.match(/^>.*\s@([A-Za-z0-9._-]+)\s*$/);
    if (promptTailMatch && !/↵\s*send/i.test(line)) {
      return {
        inSubagentFocus: true,
        targetAgent: promptTailMatch[1].replace(/\.+$/, ''),
        reason: 'subagent-prompt-badge'
      };
    }
  }

  // 3. 子 Agent 选择列表面板（"↑/↓ to select · Enter to view"）且当前高亮行不是 main
  const hasAgentPickerHint = tailLines.some((line) =>
    /↑\/↓\s*to select\s*·\s*Enter to view/i.test(line)
  );
  if (hasAgentPickerHint) {
    const selectedLine = tailLines.find((line) => /^[>❯]\s+\S+/.test(line) && !/^[>❯]\s+main\b/i.test(line));
    if (selectedLine) {
      const atMatch = selectedLine.match(/@([A-Za-z0-9._-]+)/);
      return {
        inSubagentFocus: true,
        targetAgent: atMatch ? atMatch[1] : selectedLine.replace(/^[>❯]\s+/, '').slice(0, 32),
        reason: 'subagent-picker-panel'
      };
    }
  }

  return { inSubagentFocus: false, targetAgent: '', reason: '' };
}

/** 向 Herdr 终端发送按键序列（hc keys <address> <keys...>） */
export function sendKeysToHerdrTerminal(address, keys = ['esc']) {
  const trimmedAddress = String(address || '').trim();
  if (!SAFE_TERMINAL_ADDRESS_PATTERN.test(trimmedAddress)) {
    throw new ValidationError(`非法的终端地址：${address}`);
  }
  const keyList = (Array.isArray(keys) ? keys : [keys])
    .map((k) => String(k || '').trim())
    .filter(Boolean);
  if (keyList.length === 0) {
    throw new ValidationError('按键列表不能为空');
  }
  const hcExecutable = resolveHcExecutable();
  if (!hcExecutable) {
    throw new ValidationError('未找到 hc（herdr-core）可执行文件，无法发送按键');
  }
  try {
    execFileSync(hcExecutable, ['keys', trimmedAddress, ...keyList], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { sent: true, address: trimmedAddress, keys: keyList };
  } catch (err) {
    const message = String(err.stderr || err.message || '').trim();
    throw new ValidationError(`向终端 ${trimmedAddress} 发送按键失败：${message}`);
  }
}

/**
 * 若检测到 CodeBuddy CLI 终端当前输入焦点停留在子 Agent 上，自动发送 Esc 退回主会话并复核屏幕。
 */
export async function ensureHerdrTerminalMainFocus(address, { maxAttempts = 3, delayMs = 240 } = {}) {
  let screen = '';
  try {
    screen = readHerdrTerminalOutput(address, 2400);
  } catch {
    return { inMain: true, switched: false, previousAgent: '', remainingAgent: '', attempts: 0 };
  }

  let focus = detectCodeBuddySubagentFocus(screen);
  if (!focus.inSubagentFocus) {
    return { inMain: true, switched: false, previousAgent: '', remainingAgent: '', attempts: 0 };
  }

  const initialAgent = focus.targetAgent || 'subagent';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      sendKeysToHerdrTerminal(address, ['esc']);
    } catch {
      return {
        inMain: false,
        switched: false,
        previousAgent: initialAgent,
        remainingAgent: focus.targetAgent || initialAgent,
        attempts: attempt
      };
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      screen = readHerdrTerminalOutput(address, 2400);
      focus = detectCodeBuddySubagentFocus(screen);
      if (!focus.inSubagentFocus) {
        return {
          inMain: true,
          switched: true,
          previousAgent: initialAgent,
          remainingAgent: '',
          attempts: attempt
        };
      }
    } catch {
      // 容错重试
    }
  }

  return {
    inMain: false,
    switched: false,
    previousAgent: initialAgent,
    remainingAgent: focus.targetAgent || initialAgent,
    attempts: maxAttempts
  };
}

/**
 * 检测 Codex TUI（ratatui）是否在 hc send 粘贴后吞掉了尾部 Enter，导致消息仍滞留在 `› <text>` 输入行未提交。
 */
export function hasUnsubmittedCodexDraft(terminalOutput, sentText) {
  const cleaned = String(terminalOutput || '').replace(ANSI_CSI_PATTERN, '');
  const needle = String(sentText || '')
    .replace(/\r?\n+/g, ' ')
    .trim()
    .slice(0, 16);
  if (!cleaned.trim() || !needle) return false;
  const tailLines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-10);

  // 取最后一条以 Codex 提示符 `›` 或 `>` 开头的输入行
  for (let i = tailLines.length - 1; i >= 0; i -= 1) {
    const line = tailLines[i];
    if (/^[›>]\s*/.test(line)) {
      const draftBody = line.replace(/^[›>]\s*/, '').trim();
      return Boolean(draftBody && draftBody.includes(needle));
    }
  }
  return false;
}

/** 向 Herdr 终端发送消息（hc send），可选在发送前自动检测并按 Esc 切回主会话，并在 Codex 吞掉回车时自动补发 Enter */
export async function sendTextToHerdrTerminal(address, text, { ensureMainFocus = false, agentKind = '' } = {}) {
  const trimmedAddress = String(address || '').trim();
  if (!SAFE_TERMINAL_ADDRESS_PATTERN.test(trimmedAddress)) {
    throw new ValidationError(`非法的终端地址：${address}`);
  }
  const messageText = String(text || '')
    .replace(/\r?\n+/g, ' ')
    .trim();
  if (!messageText) {
    throw new ValidationError('发送内容不能为空');
  }
  const hcExecutable = resolveHcExecutable();
  if (!hcExecutable) {
    throw new ValidationError('未找到 hc（herdr-core）可执行文件，无法发送指令');
  }

  let switchedFromSubagent = null;
  let preScreen = '';
  if (ensureMainFocus) {
    try {
      preScreen = readHerdrTerminalOutput(trimmedAddress, 2400);
    } catch {
      preScreen = '';
    }
    const focusRes = await ensureHerdrTerminalMainFocus(trimmedAddress);
    if (!focusRes.inMain) {
      const targetLabel = focusRes.remainingAgent ? `@${focusRes.remainingAgent}` : '子 Agent';
      throw new ValidationError(
        `检测到 Herdr 终端 ${trimmedAddress} 当前焦点停留在 ${targetLabel}，自动按 Esc 切回主会话未成功，已阻止发送以防误发；请先在 Herdr 中按 Esc 切回 main 后重试。`
      );
    }
    if (focusRes.switched) {
      switchedFromSubagent = focusRes.previousAgent || 'subagent';
    }
  }

  try {
    execFileSync(hcExecutable, ['send', trimmedAddress, messageText], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 12000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (sendError) {
    const message = String(sendError.stderr || sendError.message || '').trim();
    throw new ValidationError(`向终端 ${trimmedAddress} 发送消息失败：${message}`);
  }

  // Codex TUI 在 bracketed paste 结束瞬间常吞掉 hc send 紧跟的 Enter，导致文本滞留输入框未提交；
  // 延迟 200ms 复核输入行，若文本仍在 `›` 输入行内则精准补发一次 enter。
  const isCodexTarget =
    String(agentKind || '').toLowerCase() === 'codex' ||
    /OpenAI Codex|codex-cli/i.test(preScreen);
  if (isCodexTarget) {
    await new Promise((resolve) => setTimeout(resolve, 220));
    try {
      const postScreen = readHerdrTerminalOutput(trimmedAddress, 1800);
      if (hasUnsubmittedCodexDraft(postScreen, messageText)) {
        sendKeysToHerdrTerminal(trimmedAddress, ['enter']);
      }
    } catch {
      // 容错忽略，不影响主流程返回
    }
  }

  return { sent: true, address: trimmedAddress, switchedFromSubagent };
}

/** 结束某个终端进程（hc kill） */
export function killHerdrTerminal(address) {
  const trimmedAddress = String(address || '').trim();
  if (!SAFE_TERMINAL_ADDRESS_PATTERN.test(trimmedAddress)) {
    throw new ValidationError(`非法的终端地址：${address}`);
  }
  const hcExecutable = resolveHcExecutable();
  if (!hcExecutable) {
    throw new ValidationError('未找到 hc（herdr-core）可执行文件，无法关闭终端');
  }
  try {
    execFileSync(hcExecutable, ['kill', trimmedAddress], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { killed: true, address: trimmedAddress };
  } catch (killError) {
    const message = String(killError.stderr || killError.message || '').trim();
    throw new ValidationError(`关闭终端 ${trimmedAddress} 失败：${message}`);
  }
}

/** 读取单个 Herdr 终端元数据（hc get <address> --json），失败返回 null */
function readHerdrTerminalMeta(hcExecutable, address) {
  try {
    const raw = execFileSync(hcExecutable, ['get', address, '--json'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return JSON.parse(String(raw || '{}'));
  } catch {
    return null;
  }
}

/** 识别 Herdr 终端内运行的 Agent CLI 类型（codebuddy / codex / claude / ''） */
export function detectTerminalAgentApp(meta, screenText = '') {
  const statusApp = String(meta?.status?.app || '').trim().toLowerCase();
  if (statusApp === 'codebuddy' || statusApp === 'codex' || statusApp === 'claude') {
    return statusApp;
  }
  const labelCli = String(meta?.labels?.cli || '').trim().toLowerCase();
  if (labelCli === 'codebuddy' || labelCli === 'codex' || labelCli === 'claude') {
    return labelCli;
  }
  const cmdBlob = [
    ...(Array.isArray(meta?.argv) ? meta.argv : []),
    ...(Array.isArray(meta?.foreground?.argv) ? meta.foreground.argv : []),
    String(meta?.agent || '')
  ]
    .join(' ')
    .toLowerCase();
  if (cmdBlob.includes('codebuddy') || cmdBlob.includes('buddycn')) return 'codebuddy';
  if (cmdBlob.includes('codex')) return 'codex';
  if (cmdBlob.includes('claude')) return 'claude';

  const cleaned = String(screenText || '').replace(ANSI_CSI_PATTERN, '');
  if (/bypass permissions on|← for agents|Press Esc again to stop/i.test(cleaned)) return 'codebuddy';
  if (/Ask Codex to do anything|OpenAI Codex|codex-cli/i.test(cleaned)) return 'codex';
  return '';
}

/** 检测终端屏幕是否出现 CodeBuddy 的双按 Esc 中断确认提示 */
export function hasCodeBuddyDoubleEscPrompt(screenText) {
  const cleaned = String(screenText || '').replace(ANSI_CSI_PATTERN, '');
  return /Press Esc again to stop/i.test(cleaned);
}

/** 判断屏幕尾部是否仍处于 Agent 活跃执行态（避免状态延迟导致误判） */
function isAgentScreenWorking(screenText, agentApp) {
  const cleaned = String(screenText || '').replace(ANSI_CSI_PATTERN, '');
  const tail = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-14)
    .join('\n');
  if (!tail) return false;
  if (/Press Esc again to stop/i.test(tail)) return true;
  if (/esc to interrupt/i.test(tail)) return true;
  if (agentApp === 'codebuddy') {
    return /(?:Waking…|Thinking\.\.\.|waiting for model|\(\d+s\s*·\s*(?:preparing|waiting|thinking|running))/i.test(tail);
  }
  if (agentApp === 'codex') {
    return /Working\s*\(\d+s|Running\s+/i.test(tail);
  }
  return false;
}

/**
 * 中断某个终端中正在执行的 Agent 回合（不关闭终端进程）：
 * - 对 CodeBuddy / Codex / Claude 等 TUI Agent CLI：直接通过 `hc keys <t> esc` 发送 Esc
 *   （避免无 OSC 7501 status 时 `hc interrupt` 误发 Ctrl+C 导致停不住）；
 *   同时兼容新版 CodeBuddy 的双按 Esc 防误触机制（首按提示 `Press Esc again to stop`，
 *   在 ~2s 窗口期内精准补发第 2 次 Esc，并轮询核实是否真正退出 working 状态）。
 * - 对普通 Shell 终端：沿用 `hc interrupt --timeout 3 --json` 发送 Ctrl+C。
 */
export async function interruptHerdrTerminal(address) {
  const trimmedAddress = String(address || '').trim();
  if (!SAFE_TERMINAL_ADDRESS_PATTERN.test(trimmedAddress)) {
    throw new ValidationError(`非法的终端地址：${address}`);
  }
  const hcExecutable = resolveHcExecutable();
  if (!hcExecutable) {
    throw new ValidationError('未找到 hc（herdr-core）可执行文件，无法暂停终端');
  }

  const initialMeta = readHerdrTerminalMeta(hcExecutable, trimmedAddress);
  let initialScreen = '';
  try {
    initialScreen = readHerdrTerminalOutput(trimmedAddress, 2400);
  } catch {
    initialScreen = '';
  }

  const agentApp = detectTerminalAgentApp(initialMeta, initialScreen);

  // 非 Agent 的普通命令行终端，直接走 hc interrupt（发 Ctrl+C）
  if (!agentApp) {
    try {
      const rawOut = execFileSync(hcExecutable, ['interrupt', '--timeout', '3', '--json', trimmedAddress], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let parsed = null;
      try {
        parsed = JSON.parse(String(rawOut || '{}'));
      } catch {
        parsed = null;
      }
      const outcome = String(parsed?.outcome || 'unknown');
      return {
        interrupted: true,
        stopped: outcome === 'stopped' || outcome === 'exited',
        outcome,
        key: String(parsed?.key || 'ctrl+c'),
        agentApp: '',
        address: trimmedAddress,
        detail: String(rawOut || '').trim()
      };
    } catch (interruptError) {
      const message = String(interruptError.stderr || interruptError.message || '').trim();
      throw new ValidationError(`暂停终端 ${trimmedAddress} 失败：${message}`);
    }
  }

  const initialState = String(initialMeta?.status?.state || '').toLowerCase();
  const initiallyWorking =
    initialState === 'working' ||
    isAgentScreenWorking(initialScreen, agentApp) ||
    (!initialState && agentApp !== '');

  // 若 Agent 已明确处于空闲/已完成态且屏幕无运行中标志，仅发 1 次 Esc（防 CodeBuddy 空闲双击触发 Rewind）
  if (!initiallyWorking && (initialState === 'idle' || initialState === 'done')) {
    sendKeysToHerdrTerminal(trimmedAddress, ['esc']);
    return {
      interrupted: true,
      stopped: true,
      outcome: 'already_idle',
      key: 'esc',
      agentApp,
      address: trimmedAddress,
      detail: '终端当前已处于空闲状态'
    };
  }

  const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const checkStopped = () => {
    const meta = readHerdrTerminalMeta(hcExecutable, trimmedAddress);
    const state = String(meta?.status?.state || '').toLowerCase();
    let screen = '';
    try {
      screen = readHerdrTerminalOutput(trimmedAddress, 2400);
    } catch {
      screen = '';
    }
    const doubleEscPrompt = hasCodeBuddyDoubleEscPrompt(screen);
    const screenWorking = isAgentScreenWorking(screen, agentApp);
    if (doubleEscPrompt) {
      return { stopped: false, doubleEscPrompt: true, state, screenWorking };
    }
    if (state && state !== 'working' && !screenWorking) {
      return { stopped: true, doubleEscPrompt: false, state, screenWorking };
    }
    if (!state && !screenWorking) {
      return { stopped: true, doubleEscPrompt: false, state, screenWorking };
    }
    return { stopped: false, doubleEscPrompt: false, state, screenWorking };
  };

  let keyPressCount = 0;

  // 第 1 次 Esc
  sendKeysToHerdrTerminal(trimmedAddress, ['esc']);
  keyPressCount += 1;
  await waitMs(280);

  let statusCheck = checkStopped();
  if (statusCheck.stopped) {
    return {
      interrupted: true,
      stopped: true,
      outcome: 'stopped',
      key: 'esc',
      agentApp,
      address: trimmedAddress,
      detail: '已通过 Esc 暂停当前对话'
    };
  }

  // 检测到 `Press Esc again to stop` 或仍处于运行态：在 ~2s 防误触窗口期内立即补发第 2 次 Esc
  if (statusCheck.doubleEscPrompt || statusCheck.state === 'working' || statusCheck.screenWorking) {
    sendKeysToHerdrTerminal(trimmedAddress, ['esc']);
    keyPressCount += 1;
  }

  // 轮询确认真正退出 working（最多 ~4.5s，兼容 CodeBuddy preparing 阶段延迟生效）
  for (let i = 0; i < 9; i += 1) {
    await waitMs(500);
    statusCheck = checkStopped();
    if (statusCheck.stopped) {
      return {
        interrupted: true,
        stopped: true,
        outcome: 'stopped',
        key: keyPressCount >= 2 ? 'esc+esc' : 'esc',
        agentApp,
        address: trimmedAddress,
        detail: keyPressCount >= 2 ? '已通过连续 Esc×2 暂停当前对话' : '已通过 Esc 暂停当前对话'
      };
    }
    // 若中途屏幕再次出现双按提示（例如首轮刚好压在浮层/焦点切换上），立即再补一次 Esc
    if (statusCheck.doubleEscPrompt && keyPressCount < 4) {
      sendKeysToHerdrTerminal(trimmedAddress, ['esc']);
      keyPressCount += 1;
    }
  }

  return {
    interrupted: true,
    stopped: false,
    outcome: 'still_working',
    key: keyPressCount >= 2 ? 'esc+esc' : 'esc',
    agentApp,
    address: trimmedAddress,
    detail: '已发送中断按键，但终端仍在执行中'
  };
}

/** 给终端打业务标签（失败不阻断主流程） */
function labelHerdrTerminalQuietly(hcExecutable, address, labelMap) {
  if (!hcExecutable || !address || !labelMap) return;
  const pairs = Object.entries(labelMap)
    .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
    .map(([key, value]) => `${key}=${String(value).replace(/\s+/g, '_')}`);
  if (pairs.length === 0) return;
  try {
    execFileSync(hcExecutable, ['label', address, ...pairs], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'ignore', 'ignore']
    });
  } catch {
    // 标签为增强能力，失败不影响派发
  }
}

/** 确保 herdr-app 运行并可读布局 */
async function ensureHerdrAppRunning(appExecutable) {
  const existingLayout = readHerdrAppLayout(appExecutable);
  if (existingLayout) return existingLayout;
  const child = spawn(appExecutable, [], { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 800));
    const nextLayout = readHerdrAppLayout(appExecutable);
    if (nextLayout) return nextLayout;
  }
  throw new ValidationError('已尝试启动 Herdr 客户端，但等待超时；请手动打开 Herdr 后重试');
}

/**
 * Windows 下 herdr-app 会通过 powershell.exe -Command "& 'cli' ... '<task>'" 启动终端，
 * 如果 task 包含换行符、引号或反引号，PowerShell 会报 ParserError 导致 CLI 无法启动。
 * 因此把多行/含特殊字符的指令落盘为 UTF-8 Markdown 文件，只向 CLI 传递一句纯单行读取指令。
 */
function prepareSafeTaskArgument(rawTaskPrompt, customPromptDir) {
  const trimmed = String(rawTaskPrompt || '').trim();
  if (!trimmed) return { taskArg: '', promptFilePath: null };
  const hasUnsafeChars = /[\r\n'"`$]/.test(trimmed) || trimmed.length > 140;
  if (!hasUnsafeChars) {
    return { taskArg: trimmed, promptFilePath: null };
  }
  const promptDir = customPromptDir
    ? path.resolve(String(customPromptDir).trim())
    : path.join(os.tmpdir(), 'wtm-agent-prompts');
  fs.mkdirSync(promptDir, { recursive: true });
  const fileName = `task-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.md`;
  const promptFilePath = path.join(promptDir, fileName);
  fs.writeFileSync(promptFilePath, `${trimmed}\n`, 'utf8');
  const posixPath = promptFilePath.replace(/\\/g, '/');
  return {
    taskArg: `请立即读取文件 ${posixPath} 并严格按其中的全部指令执行`,
    promptFilePath
  };
}

/**
 * 在 Herdr 中按需建 Space 或新开 Tab 拉起任意 Agent CLI，并自动注入首条任务指令。
 * 完全不绑定特定 Agent 的私有协议。
 */
export async function launchAgentTabInHerdr({
  folder,
  spaceName,
  tabName,
  argv,
  taskPrompt,
  promptDir,
  labels,
  focus = true,
  matchSpaceByNameOnly = false
}) {
  const appExecutable = resolveHerdrAppExecutable();
  if (!appExecutable) {
    throw new ValidationError('未找到 Herdr 客户端（herdr-app.exe），请先安装 Herdr 桌面端');
  }
  const resolvedFolder = path.resolve(String(folder || '').trim());
  if (!resolvedFolder || !fs.existsSync(resolvedFolder)) {
    throw new ValidationError(`目标工作目录不存在：${folder}`);
  }
  if (!Array.isArray(argv) || argv.length === 0 || !String(argv[0] || '').trim()) {
    throw new ValidationError('缺少要启动的 Agent CLI 命令（argv）');
  }

  const hcExecutable = resolveHcExecutable();
  const beforeAddresses = new Set(readHcTerminalList(hcExecutable).map((item) => item.address));
  const layout = await ensureHerdrAppRunning(appExecutable);

  const normalizedFolder = normalizeFolderPath(resolvedFolder);
  const matchedSpace = (layout.spaces || []).find((spaceItem) => {
    if (spaceItem.machine) return false;
    if (spaceName && spaceItem.name === spaceName) return true;
    if (!matchSpaceByNameOnly && spaceItem.folder && normalizeFolderPath(spaceItem.folder) === normalizedFolder) {
      return true;
    }
    return false;
  });

  const { taskArg, promptFilePath } = prepareSafeTaskArgument(taskPrompt, promptDir);
  const payload = {
    folder: resolvedFolder,
    argv: argv.map((item) => String(item)),
    focus: Boolean(focus)
  };
  if (taskArg) {
    payload.task = taskArg;
  }

  const commandName = matchedSpace ? 'tab.new' : 'space.new';
  if (matchedSpace) {
    payload.space = matchedSpace.id;
    if (tabName) payload.name = String(tabName).trim();
  } else {
    if (spaceName) payload.name = String(spaceName).trim();
    if (tabName) payload.tab = String(tabName).trim();
  }

  try {
    execFileSync(appExecutable, ['do', commandName, JSON.stringify(payload)], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (launchError) {
    const message = String(launchError.stderr || launchError.stdout || launchError.message || '').trim();
    throw new ValidationError(`在 Herdr 中拉起 Agent 失败（${commandName}）：${message}`);
  }

  // 尝试找到刚刚新建出来的终端地址并打标签
  let createdTerminalAddress = null;
  if (hcExecutable) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    const afterList = readHcTerminalList(hcExecutable);
    const createdItem = afterList.find((item) => !beforeAddresses.has(item.address));
    if (createdItem) {
      createdTerminalAddress = createdItem.address;
      labelHerdrTerminalQuietly(hcExecutable, createdTerminalAddress, labels);
    }
  }

  return {
    launched: true,
    commandName,
    createdSpace: !matchedSpace,
    spaceId: matchedSpace ? matchedSpace.id : null,
    folder: resolvedFolder,
    tabName: tabName || '',
    argv: payload.argv,
    terminalAddress: createdTerminalAddress
  };
}

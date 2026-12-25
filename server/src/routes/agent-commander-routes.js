import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
import { persistenceManager } from '../storage/persistence-manager.js';
import { executeGitCommand } from '../core/git-executor.js';
import { generateWorkspaceFileForTask } from '../core/workspace-file-generator.js';
import { executeCreationFlow } from './worktree-routes.js';
import {
  buildAgentCliListWithAvailability,
  buildAgentCliListWithAvailabilityAsync,
  buildAgentLaunchArgv,
  detectCodeBuddySubagentFocus,
  detectHerdrTerminalAgentInfo,
  ensureHerdrTerminalMainFocus,
  inspectHerdrEnvironmentAsync,
  interruptHerdrTerminal,
  killHerdrTerminal,
  launchAgentTabInHerdr,
  normalizeFolderPath,
  readHerdrTerminalOutput,
  sendTextToHerdrTerminal
} from '../core/herdr-agent-runner.js';
import { NotFoundError, ValidationError } from '../core/errors.js';
import {
  readSessionContextForCwd,
  readSessionTraceForCwd,
  readTerminalSessionBinding,
  readUsageSummaryForDirectories
} from '../core/agent-session-context.js';

// 缓存终端地址 -> 元信息（cwd / 是否为 Agent 终端 / 屏幕动态识别结果），避免普通 shell 终端错挂 Agent 思考链路
const terminalCwdCache = new Map();
const terminalMetaCache = new Map(); // address -> { cwd, tabName, agent, paneApp, turn, labels, isAgentTerminal, agentKind, screenDetectedAgent }

/** 收集同目录下已被其他活跃终端通过 hook 绑定的 sessionId，防止尚未触发 hook 的旧终端被新终端串台抢占 */
function collectOtherClaimedSessionIdsForCwd(cwd, selfAddress) {
  const result = new Set();
  const targetNorm = normalizeFolderPath(cwd);
  if (!targetNorm) return result;
  for (const [addr, meta] of terminalMetaCache.entries()) {
    if (!addr || addr === selfAddress) continue;
    if (normalizeFolderPath(meta?.cwd) !== targetNorm) continue;
    const binding = readTerminalSessionBinding(addr);
    if (binding?.sessionId) result.add(binding.sessionId);
  }
  return result;
}

function updateTerminalMetaCache(termItem) {
  if (!termItem?.address) return;
  if (termItem.cwd) {
    terminalCwdCache.set(termItem.address, termItem.cwd);
  }
  const prev = terminalMetaCache.get(termItem.address);
  const info = detectHerdrTerminalAgentInfo(termItem);
  const isAgentTerminal = Boolean(info.isAgentTerminal || prev?.screenDetectedAgent);
  terminalMetaCache.set(termItem.address, {
    cwd: termItem.cwd || prev?.cwd || '',
    tabName: termItem.tabName || prev?.tabName || '',
    agent: termItem.agent || prev?.agent || '',
    paneApp: termItem.paneApp || prev?.paneApp || '',
    turn: Number(termItem.turn || 0),
    labels: termItem.labels || prev?.labels || {},
    isAgentTerminal,
    agentKind: info.isAgentTerminal ? info.agentKind : prev?.screenDetectedAgent ? prev.agentKind : 'shell',
    screenDetectedAgent: Boolean(prev?.screenDetectedAgent)
  });
}

const routeDirectory = path.dirname(fileURLToPath(import.meta.url));
const repoRootDirectory = path.resolve(routeDirectory, '../../..');
const flowkitScriptPath = path.join(repoRootDirectory, 'ai-tools', 'flowkit', 'scripts', 'flowkit.mjs');

const FLOWKIT_PHASE_LABEL_MAP = {
  'P0-intake': '登记输入',
  'P1-research': '需求分析与调研',
  'P2-plan': '方案',
  'P3-implement': '开发',
  'P4-selfcheck': '自检',
  'P5-verify': '验收',
  'P6-wrapup': '文档与经验沉淀',
  done: '已完成'
};

const BUG_ROUND_STATUS_LABEL_MAP = {
  locating: '定位中',
  fixing: '修复中',
  verifying: '验证中',
  'awaiting-confirm': '待确认',
  done: '已完成'
};

const TURN_WARNING_THRESHOLD = 15;
const TURN_DANGER_THRESHOLD = 25;
const STEWARD_SPACE_NAME = '🤖 需求管家';

function readFlowkitWorkspaceDir() {
  const configPath = process.env.FLOWKIT_CONFIG || path.join(os.homedir(), '.flowkit', 'config.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (typeof parsed.workspaceDir === 'string' && parsed.workspaceDir.trim() && fs.existsSync(parsed.workspaceDir)) {
      return path.resolve(parsed.workspaceDir);
    }
  } catch {
    // 未初始化时静默返回 null
  }
  return null;
}

/** 读取全部 flowkit 任务并解析阶段、Gate、轮次与自测文件存在性 */
function readAllFlowkitTaskSummaries() {
  const workspaceDir = readFlowkitWorkspaceDir();
  if (!workspaceDir) return [];
  const tasksDir = path.join(workspaceDir, 'tasks');
  if (!fs.existsSync(tasksDir)) return [];

  const summaryList = [];
  for (const entry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const taskDir = path.join(tasksDir, entry.name);
    const taskJsonPath = path.join(taskDir, 'task.json');
    if (!fs.existsSync(taskJsonPath)) continue;
    try {
      const taskObject = JSON.parse(fs.readFileSync(taskJsonPath, 'utf8'));
      const taskType = taskObject.taskType || 'requirement';
      const roundList =
        Array.isArray(taskObject.roundList) && taskObject.roundList.length > 0
          ? taskObject.roundList
          : [{ round: 1, type: taskType, status: taskObject.phase === 'done' ? 'done' : null }];
      const currentRoundItem = roundList[roundList.length - 1];
      const currentRoundStatus =
        currentRoundItem.type === 'bug'
          ? currentRoundItem.status || (currentRoundItem.finishedAt ? 'done' : 'locating')
          : null;

      let gateWaiting = null;
      let gateLabel = '';
      if (currentRoundItem.type === 'bug' && currentRoundStatus === 'awaiting-confirm') {
        gateWaiting = 'bug-confirm';
        gateLabel = `第 ${currentRoundItem.round} 轮修复待确认`;
      } else if (taskObject.phase === 'P2-plan' && !taskObject.gates?.g1) {
        gateWaiting = 'g1';
        gateLabel = '待确认方案 (G1)';
      } else if (taskObject.phase === 'P5-verify' && !taskObject.gates?.g2) {
        gateWaiting = 'g2';
        gateLabel = '待确认验收 (G2)';
      }

      const selfTestExists = fs.existsSync(path.join(taskDir, 'self-test.json'));
      summaryList.push({
        taskId: taskObject.id || entry.name,
        title: taskObject.title || '',
        taskType,
        phase: taskObject.phase || '',
        phaseLabel: FLOWKIT_PHASE_LABEL_MAP[taskObject.phase] || taskObject.phase || '',
        verifyLevel: taskObject.verifyLevel || null,
        gates: taskObject.gates || { g1: false, g2: false },
        roundCount: roundList.length,
        currentRound: currentRoundItem.round,
        currentRoundType: currentRoundItem.type || taskType,
        currentRoundStatus,
        currentRoundStatusLabel: currentRoundStatus ? BUG_ROUND_STATUS_LABEL_MAP[currentRoundStatus] || '' : '',
        gateWaiting,
        gateLabel,
        hasSelfTest: selfTestExists,
        selfTestRelativePath: selfTestExists ? `tasks/${taskObject.id || entry.name}/self-test.json` : null,
        requirementTaskId: taskObject.requirement?.taskId ? String(taskObject.requirement.taskId) : null,
        repos: Array.isArray(taskObject.repos) ? taskObject.repos : [],
        updatedAt: taskObject.updatedAt || taskObject.createdAt || ''
      });
    } catch {
      // 跳过损坏文件
    }
  }
  return summaryList;
}

/** 计算需求任务的默认工作目录（与原 CodeBuddy 一致：优先第一个项目的 worktree）与可选目录列表 */
function resolveRequirementDirectoryOptions(requirementRecord) {
  const projectList = Array.isArray(requirementRecord.projectList) ? requirementRecord.projectList : [];
  const firstWorktreeProject = projectList.find((item) => item && item.worktreePath);
  const firstRepoProject = projectList.find((item) => item && item.repoPath);
  const defaultProjectPath = firstWorktreeProject?.worktreePath || firstRepoProject?.repoPath || '';

  let workspaceRoot = '';
  if (requirementRecord.workspaceFilePath) {
    workspaceRoot = path.dirname(requirementRecord.workspaceFilePath);
  } else if (firstWorktreeProject?.worktreePath) {
    workspaceRoot = projectList.length > 1 ? path.dirname(firstWorktreeProject.worktreePath) : firstWorktreeProject.worktreePath;
  } else {
    workspaceRoot = defaultProjectPath;
  }

  const options = [];
  const seenNormalizedSet = new Set();

  for (const [index, projectItem] of projectList.entries()) {
    const targetPath = projectItem.worktreePath || projectItem.repoPath;
    if (!targetPath) continue;
    const norm = normalizeFolderPath(targetPath);
    if (seenNormalizedSet.has(norm)) continue;
    seenNormalizedSet.add(norm);
    const projectLabel = projectItem.projectName || path.basename(targetPath);
    const roleSuffix = index === 0 ? '默认 · 第一个项目' : projectItem.worktreePath ? 'worktree' : '主仓库';
    options.push({
      label: `${projectLabel}（${roleSuffix}）`,
      path: targetPath,
      isDefault: index === 0,
      isRoot: false
    });
  }

  if (workspaceRoot && !seenNormalizedSet.has(normalizeFolderPath(workspaceRoot))) {
    options.push({
      label: '需求聚合根目录（跨项目）',
      path: workspaceRoot,
      isDefault: options.length === 0,
      isRoot: true
    });
  }

  const defaultFolder = options[0]?.path || workspaceRoot || '';
  return { workspaceRoot, defaultFolder, directoryOptions: options };
}

/** 匹配属于该需求的 Herdr 终端 */
function matchTerminalsForRequirement(allTerminals, requirementRecord, workspaceRoot, flowkitTaskId) {
  const candidateFolderSet = new Set();
  if (workspaceRoot) candidateFolderSet.add(normalizeFolderPath(workspaceRoot));
  for (const projectItem of requirementRecord.projectList || []) {
    if (projectItem.worktreePath) candidateFolderSet.add(normalizeFolderPath(projectItem.worktreePath));
  }

  const matchedTerminals = allTerminals.filter((terminalItem) => {
    if (terminalItem.labels?.requirementId && String(terminalItem.labels.requirementId) === String(requirementRecord.id)) {
      return true;
    }
    if (flowkitTaskId && terminalItem.labels?.flowkitTaskId === flowkitTaskId) {
      return true;
    }
    const cwdNorm = normalizeFolderPath(terminalItem.cwd);
    const spaceNorm = normalizeFolderPath(terminalItem.spaceFolder);
    for (const folderNorm of candidateFolderSet) {
      if (!folderNorm) continue;
      if (
        cwdNorm === folderNorm ||
        cwdNorm.startsWith(`${folderNorm}\\`) ||
        spaceNorm === folderNorm
      ) {
        return true;
      }
    }
    return false;
  });

  // 收集同一工作目录下已通过 hook 精准绑定的 sessionId，防止尚未触发 hook 的旧终端被新终端抢占最新会话
  const claimedSessionsByCwd = new Map();
  for (const terminalItem of matchedTerminals) {
    const binding = readTerminalSessionBinding(terminalItem.address);
    if (!binding?.sessionId) continue;
    const cwdKey = normalizeFolderPath(terminalItem.cwd);
    if (!claimedSessionsByCwd.has(cwdKey)) claimedSessionsByCwd.set(cwdKey, new Map());
    claimedSessionsByCwd.get(cwdKey).set(terminalItem.address, binding.sessionId);
  }

  return matchedTerminals.map((terminalItem) => {
    updateTerminalMetaCache(terminalItem);
    const cachedMeta = terminalMetaCache.get(terminalItem.address);
    const isAgentTerminal = Boolean(terminalItem.isAgentTerminal || cachedMeta?.isAgentTerminal);
    const agentKind = isAgentTerminal ? (terminalItem.agentKind || cachedMeta?.agentKind || 'agent') : 'shell';
    if (!isAgentTerminal) {
      return {
        ...terminalItem,
        isAgentTerminal: false,
        agentKind: 'shell',
        turn: 0,
        sessionContext: null,
        contextWarningLevel: 'normal'
      };
    }
    const cwdKey = normalizeFolderPath(terminalItem.cwd);
    const claimedMap = claimedSessionsByCwd.get(cwdKey);
    const excludeSessionIds = new Set();
    if (claimedMap) {
      for (const [addr, sid] of claimedMap.entries()) {
        if (addr !== terminalItem.address) excludeSessionIds.add(sid);
      }
    }
    const sessionContext = readSessionContextForCwd(terminalItem.cwd, {
      terminalAddress: terminalItem.address,
      excludeSessionIds,
      preferredProvider: agentKind
    });
    const rawTabName = String(terminalItem.tabName || '').trim();
    const compactSessionTitle = sessionContext?.title
      ? sessionContext.title.length > 18
        ? `${sessionContext.title.slice(0, 18)}…`
        : sessionContext.title
      : '';
    const enrichedTabName =
      /^\d+$/.test(rawTabName) && compactSessionTitle ? `${rawTabName} · ${compactSessionTitle}` : terminalItem.tabName;
    if (enrichedTabName !== terminalItem.tabName) {
      terminalItem = { ...terminalItem, tabName: enrichedTabName };
    }
      const effectiveTurn = Math.max(
        Number(terminalItem.turn || 0),
        Number(sessionContext?.turns || 0)
      );
      const hasPreciseContext =
        Boolean(sessionContext) &&
        Number(sessionContext.usedTokens || 0) > 0 &&
        Number(sessionContext.maxTokens || 0) > 0;
      let contextWarningLevel = 'normal';
      if (hasPreciseContext) {
        contextWarningLevel = sessionContext.level || 'normal';
      } else {
        contextWarningLevel =
          effectiveTurn >= TURN_DANGER_THRESHOLD
            ? 'danger'
            : effectiveTurn >= TURN_WARNING_THRESHOLD
              ? 'warning'
              : 'normal';
        if (sessionContext?.level === 'danger') {
          contextWarningLevel = 'danger';
        } else if (sessionContext?.level === 'warning' && contextWarningLevel === 'normal') {
          contextWarningLevel = 'warning';
        }
      }
      return {
        ...terminalItem,
        isAgentTerminal: true,
        agentKind,
        turn: effectiveTurn,
        sessionContext,
        contextWarningLevel
      };
    })
    // Agent 终端始终排在普通命令行终端前面，保证默认选中真正的 Agent 终端
    .sort((a, b) => Number(Boolean(b.isAgentTerminal)) - Number(Boolean(a.isAgentTerminal)));
}

/**
 * 三级匹配平台需求对应的 flowkit 任务：
 * 1) requirement.taskId 精确匹配（linked）
 * 2) repos[].worktreePath 与平台需求的 worktreePath / workspaceRoot 路径重合（worktree）
 * 3) 需求标题去除首尾空白后完全一致（title）
 */
function matchFlowkitForRequirement(flowkitTaskList, requirementRecord, workspaceRoot) {
  const reqIdStr = String(requirementRecord.id);
  const byId = flowkitTaskList.find((taskItem) => taskItem.requirementTaskId === reqIdStr);
  if (byId) return { ...byId, matchSource: 'linked' };

  const reqFolderSet = new Set();
  if (workspaceRoot) reqFolderSet.add(normalizeFolderPath(workspaceRoot));
  for (const proj of requirementRecord.projectList || []) {
    if (proj.worktreePath) reqFolderSet.add(normalizeFolderPath(proj.worktreePath));
  }

  if (reqFolderSet.size > 0) {
    const byWorktree = flowkitTaskList.find((taskItem) =>
      (taskItem.repos || []).some((repo) => {
        const wtNorm = normalizeFolderPath(repo.worktreePath);
        if (!wtNorm) return false;
        if (reqFolderSet.has(wtNorm)) return true;
        const parentNorm = normalizeFolderPath(path.dirname(repo.worktreePath));
        return Boolean(workspaceRoot) && parentNorm === normalizeFolderPath(workspaceRoot);
      })
    );
    if (byWorktree) return { ...byWorktree, matchSource: 'worktree' };
  }

  const trimmedReqName = String(requirementRecord.requirementName || '').trim();
  if (trimmedReqName) {
    const byTitle = flowkitTaskList.find(
      (taskItem) => String(taskItem.title || '').trim() === trimmedReqName
    );
    if (byTitle) return { ...byTitle, matchSource: 'title' };
  }

  return null;
}

/**
 * 通过异步子进程调用 flowkit.mjs link 将平台需求正式写回 task.json（遵守状态只走脚本的约定）。
 * 必须使用异步 execFile 而非 execFileSync：flowkit.mjs link 会反调本机平台 API 查询需求，
 * 若同步阻塞 Node.js 主线程会导致平台无法响应自身子进程请求而死锁超时。
 */
async function runFlowkitLink(flowkitTaskId, requirementTaskId, platformApiBaseUrl) {
  if (!fs.existsSync(flowkitScriptPath)) {
    throw new NotFoundError('未找到 flowkit.mjs 脚本');
  }
  const childEnv = {
    ...process.env,
    ...(platformApiBaseUrl ? { WORKTREE_MANAGER_API: platformApiBaseUrl } : {})
  };
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [flowkitScriptPath, 'link', String(flowkitTaskId).trim(), '--requirement', String(requirementTaskId).trim()],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 12000,
        env: childEnv
      }
    );
    return JSON.parse(stdout);
  } catch (execError) {
    const rawStderr = String(execError.stderr || execError.message || '').trim();
    try {
      const parsedError = JSON.parse(rawStderr);
      throw new ValidationError(parsedError.error || '关联 flowkit 任务失败', { details: parsedError });
    } catch (innerError) {
      if (innerError instanceof ValidationError) throw innerError;
      throw new ValidationError(`关联 flowkit 任务失败：${rawStderr}`);
    }
  }
}

/** 异步运行 flowkit.mjs handoff 获取精简交接摘要（不阻塞 Koa 事件循环） */
async function runFlowkitHandoff({ taskId, cwd }) {
  if (!fs.existsSync(flowkitScriptPath)) {
    throw new NotFoundError('未找到 flowkit.mjs 脚本');
  }
  const argList = [flowkitScriptPath, 'handoff'];
  if (taskId) argList.push(String(taskId).trim());
  if (cwd) argList.push('--cwd', String(cwd).trim());

  try {
    const { stdout } = await execFileAsync(process.execPath, argList, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 12000,
      env: process.env
    });
    return JSON.parse(stdout);
  } catch (execError) {
    const rawStderr = String(execError.stderr || execError.message || '').trim();
    try {
      const parsedError = JSON.parse(rawStderr);
      throw new ValidationError(parsedError.error || '生成交接摘要失败', { details: parsedError });
    } catch (innerError) {
      if (innerError instanceof ValidationError) throw innerError;
      throw new ValidationError(`生成交接摘要失败：${rawStderr}`);
    }
  }
}

/** 构造派发给 Agent CLI 的首条指令文本 */
function buildDispatchPrompt({ action, requirementRecord, flowkitTask, userPrompt, handoffPromptText, cliId = '' }) {
  const requirementName = requirementRecord.requirementName || requirementRecord.id;
  const branchName = requirementRecord.branchName || '';
  const extraText = String(userPrompt || '').trim();
  const isCodex = String(cliId || '').trim().toLowerCase() === 'codex';
  const skillTrigger = (skillName) =>
    isCodex
      ? `$${skillName}（请务必先读取并严格遵循 ~/.codex/skills/${skillName}/SKILL.md 与 $flowkit 工作流规则执行，不要跳过 Flowkit 阶段）`
      : `/${skillName}`;

  if (action === 'resume') {
    return extraText;
  }

  if (action === 'handoff') {
    const codexHeader = isCodex && flowkitTask ? `${skillTrigger('flowkit')}\n\n` : '';
    const parts = [
      `${codexHeader}${handoffPromptText || `请继续处理需求「${requirementName}」（分支 ${branchName}）。`}`
    ];
    if (extraText) parts.push('', '本次补充指示：', extraText);
    return parts.join('\n');
  }

  if (action === 'start') {
    return [
      `${skillTrigger('fk-start')} 关联平台需求「${requirementName}」（平台任务ID: ${requirementRecord.id}，分支: ${branchName}）`,
      extraText ? `需求说明：\n${extraText}` : '请先读取平台需求关联的项目与知识库，开始 P0/P1 需求分析与调研。'
    ].join('\n\n');
  }

  if (action === 'fix') {
    const taskRef = flowkitTask ? `（已有 flowkit 任务：${flowkitTask.taskId}）` : '';
    return [
      `${skillTrigger('fk-fix')} 针对需求「${requirementName}」${taskRef} 开启或继续缺陷修复轮次`,
      extraText ? `缺陷信息：\n${extraText}` : '请读取任务已有资料与项目画像，开始静态定位与归属判定。'
    ].join('\n\n');
  }

  // adjust: 需求调整（若该需求尚未建 flowkit 任务，则自动引导走 fk-start；已有任务则继续走 flowkit）
  const adjustHeader = flowkitTask
    ? `${isCodex ? `${skillTrigger('flowkit')}\n\n` : ''}${handoffPromptText || `请按 flowkit 工作流针对需求「${requirementName}」（分支 ${branchName}）进行需求调整。`}`
    : `${skillTrigger('fk-start')} 关联平台需求「${requirementName}」（平台任务ID: ${requirementRecord.id}，分支: ${branchName}），并按以下调整说明启动需求流程。`;
  return [
    adjustHeader,
    '',
    '## 本次需求调整说明',
    extraText || '请先汇报当前进度并询问需要调整的具体内容。'
  ].join('\n');
}

/** 读取本机 git config user.name 并清洗为合法分支前缀，读不到退回 feat */
function readGitBranchPrefix() {
  try {
    const rawName = execFileSync('git', ['config', '--get', 'user.name'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    const cleaned = rawName
      .toLowerCase()
      .replace(/\s+/g, '_')
      .replace(/[^a-z0-9._-]/g, '');
    return cleaned || 'feat';
  } catch {
    return 'feat';
  }
}

/** 探测仓库默认基线分支（origin/HEAD → origin/master → origin/main → 当前分支） */
async function detectDefaultBaseRef(repoPath) {
  try {
    const remoteResult = await executeGitCommand(repoPath, ['remote']);
    const remoteNameList = remoteResult.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (remoteNameList.length > 0) {
      const preferredRemote = remoteNameList.includes('origin') ? 'origin' : remoteNameList[0];
      try {
        const headResult = await executeGitCommand(repoPath, [
          'symbolic-ref',
          `refs/remotes/${preferredRemote}/HEAD`
        ]);
        const baseRef = headResult.stdout.trim().replace('refs/remotes/', '');
        if (baseRef) return baseRef;
      } catch {
        // 回退候选分支
      }
      for (const candidate of ['master', 'main']) {
        try {
          await executeGitCommand(repoPath, [
            'rev-parse',
            '--verify',
            '--quiet',
            `refs/remotes/${preferredRemote}/${candidate}`
          ]);
          return `${preferredRemote}/${candidate}`;
        } catch {
          // 继续尝试
        }
      }
    }
    const localBranch = await executeGitCommand(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return localBranch.stdout.trim() || null;
  } catch {
    return null;
  }
}

/** 汇总本机常用项目仓库清单（最近主仓库 + 历史需求涉及项目） */
async function collectKnownProjects(activeRequirementList) {
  const knownProjectMap = new Map();
  const recentRepoResult = await persistenceManager.listRecentRepos(20);
  const recentRepoList = Array.isArray(recentRepoResult)
    ? recentRepoResult
    : Array.isArray(recentRepoResult?.repositories)
      ? recentRepoResult.repositories
      : [];
  for (const repoRecord of recentRepoList) {
    const repoPath = String(repoRecord.repoPath || repoRecord.path || '').trim();
    if (!repoPath) continue;
    const key = normalizeFolderPath(repoPath);
    if (!knownProjectMap.has(key)) {
      knownProjectMap.set(key, {
        projectName: path.basename(repoPath),
        repoPath
      });
    }
  }
  for (const reqRecord of activeRequirementList) {
    for (const proj of reqRecord.projectList || []) {
      const repoPath = String(proj.repoPath || '').trim();
      if (!repoPath) continue;
      const key = normalizeFolderPath(repoPath);
      if (!knownProjectMap.has(key)) {
        knownProjectMap.set(key, {
          projectName: proj.projectName || path.basename(repoPath),
          repoPath
        });
      }
    }
  }
  return Array.from(knownProjectMap.values());
}

/** 清洗目录名中的 Windows 非法路径字符 */
function sanitizePathSegment(rawName) {
  return String(rawName || '')
    .replace(/[<>:"/\\|?*]+/g, '_')
    .replace(/[\s.]+$/g, '')
    .trim() || 'requirement';
}

/**
 * 为需求派发确定提示词存放目录：
 * 优先放到需求工作区聚合目录下的 `.wtm-prompts`（不进子项目 git worktree，不污染 git status）；
 * 如果聚合目录本身就是 git 仓库（含 .git）或不可用，则回退到平台数据目录下的 `agent-prompts`。
 */
function resolveRequirementPromptDir(workspaceRoot) {
  const dataRoot = persistenceManager.getDataRootPath();
  const fallbackDir = dataRoot ? path.join(dataRoot, 'agent-prompts') : '';
  const candidateRoot = String(workspaceRoot || '').trim();
  if (candidateRoot && fs.existsSync(candidateRoot)) {
    const isGitRepoRoot = fs.existsSync(path.join(candidateRoot, '.git'));
    if (!isGitRepoRoot) {
      return path.join(candidateRoot, '.wtm-prompts');
    }
  }
  return fallbackDir || undefined;
}

/**
 * Agent 指挥台路由：完全解耦的 Herdr + hc + flowkit 调度与可视化接口。
 */
export function registerAgentCommanderRoutes(router) {
  router.get('/api/agent-commander/overview', async (context) => {
    const agentCliSettings = persistenceManager.getAgentCliSettings();
    // 并发执行：Herdr/hc 环境快照、CLI 安装探测、需求列表读取全部并行，不再串行卡顿
    const [environment, agentCliList, requirementResult] = await Promise.all([
      inspectHerdrEnvironmentAsync(),
      buildAgentCliListWithAvailabilityAsync(agentCliSettings.agentCliList),
      persistenceManager.listRequirementTaskRecords({
        status: 'all',
        page: 1,
        pageSize: 200
      })
    ]);
    const defaultAgentCliId =
      agentCliSettings.defaultAgentCliId ||
      (agentCliList.find((item) => item.available) || agentCliList[0] || {}).id ||
      '';
    const activeRequirementList = (requirementResult.records || []).filter((item) => !item.deletedAt);
    const flowkitTaskList = readAllFlowkitTaskSummaries();

    for (const term of environment.terminals || []) {
      updateTerminalMetaCache(term);
    }

    const items = activeRequirementList.map((requirementRecord) => {
      const { workspaceRoot, defaultFolder, directoryOptions } = resolveRequirementDirectoryOptions(requirementRecord);
      const matchedFlowkit = matchFlowkitForRequirement(flowkitTaskList, requirementRecord, workspaceRoot);
      const terminals = matchTerminalsForRequirement(
        environment.terminals,
        requirementRecord,
        workspaceRoot,
        matchedFlowkit ? matchedFlowkit.taskId : null
      );
      const maxTurn = terminals.reduce((maxVal, item) => Math.max(maxVal, Number(item.turn || 0)), 0);
      const hasContextWarning = terminals.some(
        (term) => term.contextWarningLevel === 'warning' || term.contextWarningLevel === 'danger'
      );
      return {
        id: requirementRecord.id,
        requirementName: requirementRecord.requirementName || '',
        requirementUrl: requirementRecord.requirementUrl || '',
        branchName: requirementRecord.branchName || '',
        reservedContent: requirementRecord.reservedContent || '',
        stageTag: requirementRecord.stageTag || '',
        lifecycle: requirementRecord.lifecycle || '',
        workspaceFilePath: requirementRecord.workspaceFilePath || '',
        workspaceRoot,
        defaultFolder,
        directoryOptions,
        projectList: requirementRecord.projectList || [],
        createdAt: requirementRecord.createdAt || '',
        updatedAt: requirementRecord.updatedAt || requirementRecord.createdAt || '',
        flowkit: matchedFlowkit,
        terminals,
        maxTurn,
        hasContextWarning,
        needsAttention: Boolean(matchedFlowkit?.gateWaiting) || hasContextWarning
      };
    });

    // 排序：待确认 Gate 最前 → 真实上下文高占用预警 → 有活跃终端 → 更新时间倒序
    items.sort((firstItem, secondItem) => {
      const firstGate = firstItem.flowkit?.gateWaiting ? 1 : 0;
      const secondGate = secondItem.flowkit?.gateWaiting ? 1 : 0;
      if (firstGate !== secondGate) return secondGate - firstGate;
      const firstWarn = firstItem.hasContextWarning ? 1 : 0;
      const secondWarn = secondItem.hasContextWarning ? 1 : 0;
      if (firstWarn !== secondWarn) return secondWarn - firstWarn;
      const firstLive = firstItem.terminals.length > 0 ? 1 : 0;
      const secondLive = secondItem.terminals.length > 0 ? 1 : 0;
      if (firstLive !== secondLive) return secondLive - firstLive;
      return String(firstItem.updatedAt) < String(secondItem.updatedAt) ? 1 : -1;
    });

    const stewardTerminals = environment.terminals.filter(
      (item) =>
        item.spaceName === STEWARD_SPACE_NAME ||
        item.labels?.role === 'steward' ||
        String(item.tabName || '').startsWith('需求管家')
    );

    const knownProjects = await collectKnownProjects(activeRequirementList);

    // 仅统计关联到平台需求任务的唯一活跃终端（排除本机其他无关项目与需求管家终端）
    const requirementTerminalAddrSet = new Set();
    for (const item of items) {
      for (const term of item.terminals || []) {
        if (term.address) requirementTerminalAddrSet.add(term.address);
      }
    }

    const kpi = {
      runningTerminals: requirementTerminalAddrSet.size,
      totalHerdrTerminals: environment.terminals.length,
      waitingGates: items.filter((item) => Boolean(item.flowkit?.gateWaiting)).length,
      highTurnTerminals: items.reduce(
        (count, item) =>
          count +
          (item.terminals || []).filter(
            (term) =>
              term.contextWarningLevel === 'warning' ||
              term.contextWarningLevel === 'danger'
          ).length,
        0
      )
    };

    context.body = {
      environment: {
        herdrAppInstalled: environment.herdrAppInstalled,
        herdrAppRunning: environment.herdrAppRunning,
        hcInstalled: environment.hcInstalled
      },
      agentCliList,
      defaultAgentCliId,
      kpi,
      knownProjects,
      allFlowkitTasks: flowkitTaskList.map((item) => ({
        taskId: item.taskId,
        title: item.title,
        phase: item.phase,
        phaseLabel: item.phaseLabel,
        requirementTaskId: item.requirementTaskId
      })),
      stewardTerminals,
      items
    };
  });

  /**
   * 建需求前的一次性上下文准备接口：
   * 返回本机 git 用户名分支前缀、常用项目仓库、各仓库默认基线分支及最近需求防重列表。
   */
  router.get('/api/agent-commander/prepare-requirement', async (context) => {
    const requirementResult = await persistenceManager.listRequirementTaskRecords({
      status: 'all',
      page: 1,
      pageSize: 200
    });
    const activeRequirementList = (requirementResult.records || []).filter((item) => !item.deletedAt);
    const knownProjects = await collectKnownProjects(activeRequirementList);

    const requestedNames = String(context.query.projects || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const targetProjects =
      requestedNames.length > 0
        ? knownProjects.filter(
            (proj) =>
              requestedNames.includes(proj.projectName.toLowerCase()) ||
              requestedNames.includes(normalizeFolderPath(proj.repoPath))
          )
        : knownProjects.slice(0, 12);

    const projectsWithBase = await Promise.all(
      targetProjects.map(async (proj) => ({
        ...proj,
        defaultBaseRef: fs.existsSync(proj.repoPath) ? await detectDefaultBaseRef(proj.repoPath) : null
      }))
    );

    const now = new Date();
    const mmdd = `${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const branchPrefix = readGitBranchPrefix();

    context.body = {
      branchPrefix,
      todayMmdd: mmdd,
      suggestedBranchPattern: `${branchPrefix}/${mmdd}_<short_name>`,
      defaultDependencyStrategy: 'install',
      defaultStageTag: '待开发',
      workspaceDirectory: persistenceManager.getWorkspaceDirectoryPath(),
      workspaceLayoutEnabled: persistenceManager.getWorkspaceLayoutEnabled(),
      knownProjects: projectsWithBase,
      recentRequirements: activeRequirementList.slice(0, 10).map((item) => ({
        id: item.id,
        requirementName: item.requirementName,
        branchName: item.branchName,
        lifecycle: item.lifecycle || '待开发'
      }))
    };
  });

  /**
   * 真正的一站式建需求接口：
   * 支持项目名自动解析路径、防重、写需求记录、按需为每个项目建 worktree + 独立安装依赖、生成 .code-workspace。
   */
  router.post('/api/agent-commander/create-requirement-one-stop', async (context) => {
    const body = context.request.body || {};
    const requirementName = String(body.requirementName || '').trim();
    const branchName = String(body.branchName || '').trim();
    const requirementUrl = String(body.requirementUrl || '').trim();
    const reservedContent = String(body.reservedContent || '').trim();
    const stageTag = ['待开发', '开发中', '测试中'].includes(body.stageTag) ? body.stageTag : '待开发';
    const globalCreateWorktree = body.createWorktree !== false;
    const globalBranchMode = body.branchMode === 'existing' ? 'existing' : 'new';
    const globalBaseRef = typeof body.baseRef === 'string' ? body.baseRef.trim() : '';
    const globalDependencyStrategy = ['install', 'skip', 'share'].includes(body.dependencyStrategy)
      ? body.dependencyStrategy
      : 'install';
    const shouldGenerateWorkspace = body.generateWorkspace !== false;
    const allowDuplicate = Boolean(body.allowDuplicate);

    if (!requirementName) throw new ValidationError('缺少需求名称（requirementName）');
    if (!branchName) throw new ValidationError('缺少开发分支名（branchName）');
    if (!Array.isArray(body.projectList) || body.projectList.length === 0) {
      throw new ValidationError('请至少指定一个涉及项目（projectList）');
    }

    const requirementResult = await persistenceManager.listRequirementTaskRecords({
      status: 'all',
      page: 1,
      pageSize: 500
    });
    const activeRequirementList = (requirementResult.records || []).filter((item) => !item.deletedAt);
    const knownProjects = await collectKnownProjects(activeRequirementList);

    if (!allowDuplicate) {
      const duplicatedTask = activeRequirementList.find(
        (item) => item.requirementName === requirementName && item.branchName === branchName
      );
      if (duplicatedTask) {
        context.body = {
          ok: true,
          duplicated: true,
          task: duplicatedTask,
          worktreeResults: [],
          workspaceFilePath: duplicatedTask.workspaceFilePath || null
        };
        return;
      }
    }

    // 解析每个项目的 repoPath（支持只传 projectName 自动匹配本机常用仓库）
    const resolvedProjects = body.projectList.map((rawItem) => {
      const item = typeof rawItem === 'string' ? { projectName: rawItem } : rawItem || {};
      let repoPath = String(item.repoPath || '').trim();
      let projectName = String(item.projectName || '').trim();
      if (!repoPath && projectName) {
        const matched = knownProjects.find(
          (kp) => kp.projectName.toLowerCase() === projectName.toLowerCase()
        );
        if (matched) repoPath = matched.repoPath;
      }
      if (!repoPath) {
        throw new ValidationError(`无法解析项目「${projectName || '(空)'}」的主仓库路径，请提供 repoPath`);
      }
      if (!projectName) projectName = path.basename(repoPath);
      return {
        projectName,
        repoPath: path.resolve(repoPath),
        worktreePath: item.worktreePath ? path.resolve(String(item.worktreePath).trim()) : null,
        createWorktree:
          typeof item.createWorktree === 'boolean' ? item.createWorktree : globalCreateWorktree,
        branchMode: item.branchMode === 'existing' ? 'existing' : globalBranchMode,
        baseRef: typeof item.baseRef === 'string' && item.baseRef.trim() ? item.baseRef.trim() : globalBaseRef,
        dependencyStrategy: ['install', 'skip', 'share'].includes(item.dependencyStrategy)
          ? item.dependencyStrategy
          : globalDependencyStrategy
      };
    });

    // 1. 创建需求任务记录
    const timestampIso = new Date().toISOString();
    const taskRecord = {
      id: randomUUID(),
      requirementName,
      requirementUrl,
      branchName,
      reservedContent,
      projectList: resolvedProjects.map((proj) => ({
        projectName: proj.projectName,
        repoPath: proj.repoPath,
        worktreePath: proj.worktreePath
      })),
      stageTag,
      lifecycle: stageTag,
      workspaceFilePath: null,
      createdAt: timestampIso,
      updatedAt: timestampIso
    };
    await persistenceManager.insertRequirementTaskRecord(taskRecord);

    // 2. 按需为每个项目创建 worktree 并处理依赖
    const workspaceRootDir = persistenceManager.getWorkspaceDirectoryPath();
    const safeReqDirName = sanitizePathSegment(requirementName);
    const worktreeResults = [];

    for (const proj of resolvedProjects) {
      if (!proj.createWorktree || proj.worktreePath) {
        worktreeResults.push({
          projectName: proj.projectName,
          repoPath: proj.repoPath,
          skipped: true,
          worktreePath: proj.worktreePath,
          reason: proj.worktreePath ? '已指定现有 worktree' : '用户选择暂不创建 worktree'
        });
        continue;
      }
      const targetPath = path.join(workspaceRootDir, safeReqDirName, proj.projectName);
      let effectiveBaseRef = proj.baseRef;
      if (proj.branchMode === 'new' && !effectiveBaseRef) {
        effectiveBaseRef = (await detectDefaultBaseRef(proj.repoPath)) || '';
      }
      try {
        const created = await executeCreationFlow({
          repoPath: proj.repoPath,
          targetPath,
          branchMode: proj.branchMode,
          branchName,
          baseRef: effectiveBaseRef || undefined,
          dependencyStrategy: proj.dependencyStrategy,
          shouldCopyIgnoredFiles: true,
          shouldOpenInEditor: false,
          editorCommand: persistenceManager.getEditorCommand(),
          ignoreFilePatterns: undefined,
          requirementTaskId: taskRecord.id,
          startedAtIso: new Date().toISOString()
        });
        worktreeResults.push({
          projectName: proj.projectName,
          repoPath: proj.repoPath,
          created: true,
          worktreePath: created.worktree?.path || targetPath,
          baseRef: effectiveBaseRef || null,
          dependency: created.dependency || null,
          warnings: created.warnings || []
        });
      } catch (wtError) {
        worktreeResults.push({
          projectName: proj.projectName,
          repoPath: proj.repoPath,
          created: false,
          error: wtError.message
        });
      }
    }

    // 3. 重新读取任务记录（含刚关联的 worktreePath）并生成 .code-workspace
    const latestTask = (await persistenceManager.findRequirementTaskById(taskRecord.id)) || taskRecord;
    let workspaceFilePath = latestTask.workspaceFilePath || null;
    if (shouldGenerateWorkspace) {
      try {
        const wsResult = await generateWorkspaceFileForTask(
          latestTask,
          persistenceManager.getWorkspaceDirectoryPath(),
          { groupWorktreesByRequirement: persistenceManager.getWorkspaceLayoutEnabled() }
        );
        if (wsResult && wsResult.workspaceFilePath) {
          workspaceFilePath = wsResult.workspaceFilePath;
          await persistenceManager.updateRequirementTaskRecord(latestTask.id, {
            workspaceFilePath,
            updatedAt: new Date().toISOString()
          });
          latestTask.workspaceFilePath = workspaceFilePath;
        }
      } catch {
        // 工作区文件生成失败不阻断整体返回
      }
    }

    context.body = {
      ok: true,
      duplicated: false,
      task: latestTask,
      worktreeResults,
      workspaceFilePath
    };
  });

  router.get('/api/agent-commander/handoff', async (context) => {
    const taskId = typeof context.query.taskId === 'string' ? context.query.taskId.trim() : '';
    const cwd = typeof context.query.cwd === 'string' ? context.query.cwd.trim() : '';
    context.body = await runFlowkitHandoff({ taskId, cwd });
  });

  router.post('/api/agent-commander/dispatch', async (context) => {
    const body = context.request.body || {};
    const requirementTaskId = String(body.requirementTaskId || '').trim();
    const action = String(body.action || 'fix').trim();
    const sessionMode = body.sessionMode === 'send' ? 'send' : 'new';
    const userPrompt = String(body.prompt || '').trim();
    const focus = body.focus !== false;

    if (!requirementTaskId) {
      throw new ValidationError('缺少 requirementTaskId');
    }
    const requirementRecord = await persistenceManager.findRequirementTaskById(requirementTaskId);
    if (!requirementRecord) {
      throw new NotFoundError(`未找到需求任务：${requirementTaskId}`);
    }

    const { workspaceRoot, defaultFolder } = resolveRequirementDirectoryOptions(requirementRecord);
    const targetFolder = String(body.targetFolder || defaultFolder || workspaceRoot || '').trim();
    if (!targetFolder) {
      throw new ValidationError('该需求没有可用的 worktree 或仓库目录，请先创建 worktree');
    }

    const flowkitTaskList = readAllFlowkitTaskSummaries();
    const matchedFlowkit = matchFlowkitForRequirement(flowkitTaskList, requirementRecord, workspaceRoot);

    let handoffPromptText = '';
    if ((action === 'handoff' || action === 'adjust') && matchedFlowkit) {
      try {
        const handoffData = await runFlowkitHandoff({ taskId: matchedFlowkit.taskId });
        handoffPromptText = handoffData.promptText || '';
      } catch {
        // 降级为普通提示
      }
    }

    // 提前解析目标 CLI，确保 buildDispatchPrompt 可按 CLI 适配 Skill 触发语法（如 Codex 的 $fk-start）
    const agentCliSettings = persistenceManager.getAgentCliSettings();
    const agentCliList = buildAgentCliListWithAvailability(agentCliSettings.agentCliList);
    const chosenCli =
      agentCliList.find((item) => item.id === body.cliId) ||
      agentCliList.find((item) => item.id === agentCliSettings.defaultAgentCliId) ||
      agentCliList.find((item) => item.available) ||
      agentCliList[0];

    const targetTerminalMeta = body.terminalAddress ? terminalMetaCache.get(body.terminalAddress) : null;
    const effectiveCliId =
      sessionMode === 'send' && targetTerminalMeta?.agentKind
        ? targetTerminalMeta.agentKind
        : chosenCli?.id || body.cliId || '';

    const taskPrompt = buildDispatchPrompt({
      action,
      requirementRecord,
      flowkitTask: matchedFlowkit,
      userPrompt,
      handoffPromptText,
      cliId: effectiveCliId
    });

    // 发送到已有活跃终端
    if (sessionMode === 'send' && body.terminalAddress) {
      const sendResult = await sendTextToHerdrTerminal(body.terminalAddress, taskPrompt, {
        ensureMainFocus: true,
        agentKind: targetTerminalMeta?.agentKind || effectiveCliId
      });
      context.body = { ok: true, mode: 'send', ...sendResult, prompt: taskPrompt };
      return;
    }

    if (!chosenCli) {
      throw new ValidationError('没有可用的 Agent CLI 配置，请先在设置页添加');
    }

    const actionTabLabelMap = {
      resume: '恢复会话',
      start: '需求开发',
      fix: '缺陷修复',
      adjust: '需求调整',
      handoff: '接力会话'
    };
    const tabName = `${actionTabLabelMap[action] || 'Agent'}(${chosenCli.id})`;
    const permissionMode = String(body.permissionMode || 'bypass').trim();
    const continueLastSession =
      typeof body.continueLastSession === 'boolean' ? body.continueLastSession : action !== 'handoff';
    const launchArgv = buildAgentLaunchArgv(chosenCli, permissionMode, { continueLastSession });

    const launchResult = await launchAgentTabInHerdr({
      folder: targetFolder,
      spaceName: requirementRecord.requirementName || requirementRecord.id,
      tabName,
      argv: launchArgv,
      taskPrompt,
      promptDir: resolveRequirementPromptDir(workspaceRoot),
      labels: {
        requirementId: requirementRecord.id,
        flowkitTaskId: matchedFlowkit ? matchedFlowkit.taskId : '',
        cli: chosenCli.id,
        action,
        permissionMode
      },
      focus
    });

    // 换新会话接力时，如用户勾选同时关闭旧终端
    let killedOldTerminal = null;
    if (body.killOldTerminalAddress) {
      try {
        killedOldTerminal = killHerdrTerminal(body.killOldTerminalAddress);
      } catch {
        // 关闭旧终端失败不影响新终端启动成功
      }
    }

    context.body = {
      ok: true,
      mode: 'new',
      cli: chosenCli,
      launchResult,
      killedOldTerminal
    };
  });

  /** 拉起或复用「🤖 需求管家 Agent」：在 Herdr 专用 Space 里帮用户解析需求并调用平台建需求任务与 worktree */
  router.post('/api/agent-commander/steward', async (context) => {
    const body = context.request.body || {};
    const rawRequirementText = String(body.requirementText || '').trim();
    const suggestedBranchName = String(body.branchName || '').trim();
    const selectedProjects = Array.isArray(body.selectedProjects)
      ? body.selectedProjects
          .map((item) => ({
            projectName: String(item?.projectName || path.basename(String(item?.repoPath || ''))).trim(),
            repoPath: String(item?.repoPath || '').trim()
          }))
          .filter((item) => item.repoPath)
      : [];
    const reuseTerminalAddress = String(body.terminalAddress || '').trim();
    const focus = body.focus === true;

    const projectSectionLines =
      selectedProjects.length > 0
        ? [
            '## 涉及项目（用户已预选）',
            ...selectedProjects.map((proj) => `- ${proj.projectName}：\`${proj.repoPath}\``)
          ]
        : ['## 涉及项目', '（用户未预选，请根据需求内容识别或向用户确认项目主仓库路径）'];

    const stewardPrompt = [
      '你是用户的「需求创建 Agent（需求管家）」，**只负责创建需求任务与 worktree**，不要开启 /fk-start，也不要在当前会话中开展需求开发。',
      '',
      '## 两步极简执行规则（Skill 优先，省 Token）',
      '1. **准备 + 一次性汇总确认**（不要分多轮追问）：',
      '   - 优先直接从用户粘贴的文本中提取「需求标题」与「需求链接」；**禁止未经确认擅自调用 TAPD MCP**（避免额外消耗 token）。如果识别不到需求标题，先问用户直接提供名称或确认是否允许调用 TAPD MCP 拉取；',
      '   - 优先通过 `worktree-manager` Skill 脚本 `node ai-tools/skill/worktree-manager/scripts/requirement-cli.mjs prepare`（或直接 `GET http://127.0.0.1:5210/api/agent-commander/prepare-requirement`；若无命令行能力再退回 MCP `prepare_requirement_context`）一次获取本机 git 用户名推荐分支前缀、常用项目与各仓库默认基线分支；',
      '   - 把以下 7 项汇总成一份清晰清单，一次性向用户确认（用 `❓ Q1` + `➡️ 推荐答案` 格式）：',
      '     ① 需求标题与链接；② 涉及项目（未指明时列出推荐项）；③ 开发分支名（用户给了按用户的，没给按 `<gitUser>/<MMDD>_<short_name>` 推荐）；④ 是否建 worktree（默认是）；⑤ 分支模式与逐项目基线分支（如 `project-a ← origin/master`，允许按项目单独修改）；⑥ 依赖策略（默认 `install` 独立安装，Windows 不再推荐共享目录）；⑦ 初始阶段（默认「待开发」）。',
      '2. **确认后一步创建并干净收尾**：',
      '   - 用户确认后，优先调用 `node ai-tools/skill/worktree-manager/scripts/requirement-cli.mjs create --file <payload.json>`（或 `POST http://127.0.0.1:5210/api/agent-commander/create-requirement-one-stop`；无命令行能力时再退回 MCP `create_requirement_task`）一次性建好需求任务、worktree、独立安装依赖与工作区文件；',
      '   - 汇报创建结果后直接结束，**严禁询问是否开启 /fk-start 或在当前终端直接做需求开发**（后续由用户在「Agent 工作台 → 需求开发与修复」另起开发 Agent）。',
      '',
      ...projectSectionLines,
      '',
      '## 用户提供的需求信息',
      rawRequirementText || '（用户暂未填写具体内容，请主动询问需求链接或标题）',
      suggestedBranchName ? `\n用户指定分支名：${suggestedBranchName}` : ''
    ]
      .filter((line) => line !== null && line !== undefined)
      .join('\n');

    // 若指定了已运行的管家终端，直接通过 hc send 发送，避免重复开新终端
    if (reuseTerminalAddress) {
      const sendResult = await sendTextToHerdrTerminal(reuseTerminalAddress, stewardPrompt, { ensureMainFocus: true });
      context.body = {
        ok: true,
        mode: 'send',
        terminalAddress: reuseTerminalAddress,
        sendResult
      };
      return;
    }

    const agentCliSettings = persistenceManager.getAgentCliSettings();
    const agentCliList = buildAgentCliListWithAvailability(agentCliSettings.agentCliList);
    const chosenCli =
      agentCliList.find((item) => item.id === body.cliId) ||
      agentCliList.find((item) => item.id === agentCliSettings.defaultAgentCliId) ||
      agentCliList.find((item) => item.available) ||
      agentCliList[0];

    if (!chosenCli) {
      throw new ValidationError('没有可用的 Agent CLI 配置，请先在设置页添加');
    }

    const permissionMode = String(body.permissionMode || 'bypass').trim();
    const continueLastSession = body.continueLastSession !== false;
    const launchArgv = buildAgentLaunchArgv(chosenCli, permissionMode, { continueLastSession });

    const dataRoot = persistenceManager.getDataRootPath();
    const stewardPromptDir = dataRoot ? path.join(dataRoot, 'agent-prompts') : undefined;

    const launchResult = await launchAgentTabInHerdr({
      folder: repoRootDirectory,
      spaceName: STEWARD_SPACE_NAME,
      tabName: `需求管家(${chosenCli.id})`,
      argv: launchArgv,
      taskPrompt: stewardPrompt,
      promptDir: stewardPromptDir,
      labels: {
        role: 'steward',
        cli: chosenCli.id,
        permissionMode
      },
      focus,
      matchSpaceByNameOnly: true
    });

    context.body = {
      ok: true,
      mode: 'new',
      cli: chosenCli,
      terminalAddress: launchResult.terminalAddress || null,
      launchResult
    };
  });

  router.post('/api/agent-commander/link-flowkit', async (context) => {
    const body = context.request.body || {};
    const requirementTaskId = String(body.requirementTaskId || '').trim();
    const flowkitTaskId = String(body.flowkitTaskId || '').trim();
    if (!requirementTaskId || !flowkitTaskId) {
      throw new ValidationError('缺少 requirementTaskId 或 flowkitTaskId');
    }
    const requirementRecord = await persistenceManager.findRequirementTaskById(requirementTaskId);
    if (!requirementRecord) {
      throw new NotFoundError(`未找到需求任务：${requirementTaskId}`);
    }
    const localPort = context.socket?.localPort;
    const platformApiBaseUrl = localPort ? `http://127.0.0.1:${localPort}` : undefined;
    const linkResult = await runFlowkitLink(flowkitTaskId, requirementTaskId, platformApiBaseUrl);
    context.body = { ok: true, linkResult };
  });

  router.get('/api/agent-commander/terminal/:address/output', async (context) => {
    const address = String(context.params.address || '').trim();
    const output = readHerdrTerminalOutput(address);
    const cachedMeta = terminalMetaCache.get(address) || {};
    const cachedCwd = cachedMeta.cwd || terminalCwdCache.get(address) || '';
    const detected = detectHerdrTerminalAgentInfo(cachedMeta, { outputText: output });
    const isAgentTerminal = Boolean(detected.isAgentTerminal);
    if (address) {
      terminalMetaCache.set(address, {
        ...cachedMeta,
        cwd: cachedCwd,
        isAgentTerminal,
        agentKind: detected.agentKind,
        screenDetectedAgent: detected.reason === 'screen-signature' ? true : Boolean(cachedMeta.screenDetectedAgent && isAgentTerminal)
      });
    }
    const excludeSessionIds = collectOtherClaimedSessionIdsForCwd(cachedCwd, address);
    const sessionContext =
      isAgentTerminal && cachedCwd
        ? readSessionContextForCwd(cachedCwd, {
            terminalAddress: address,
            excludeSessionIds,
            terminalOutput: output,
            preferredProvider: detected.agentKind
          })
        : null;
    const subagentFocus = isAgentTerminal ? detectCodeBuddySubagentFocus(output) : { inSubagentFocus: false, targetAgent: '', reason: '' };
    context.body = {
      address,
      output,
      isAgentTerminal,
      agentKind: detected.agentKind,
      subagentFocus,
      sessionContext
    };
  });

  router.get('/api/agent-commander/terminal/:address/trace', async (context) => {
    const address = String(context.params.address || '').trim();
    let cachedMeta = terminalMetaCache.get(address) || null;
    let targetCwd =
      (typeof context.query.cwd === 'string' && context.query.cwd.trim()) ||
      cachedMeta?.cwd ||
      terminalCwdCache.get(address) ||
      '';

    if ((!targetCwd || !cachedMeta) && address) {
      try {
        const envSnapshot = await inspectHerdrEnvironmentAsync();
        for (const term of envSnapshot.terminals || []) {
          updateTerminalMetaCache(term);
        }
        cachedMeta = terminalMetaCache.get(address) || null;
        targetCwd = targetCwd || cachedMeta?.cwd || terminalCwdCache.get(address) || '';
      } catch {
        // 容错降级
      }
    }

    // 校验终端是否运行了 Agent：普通 shell / dev server 终端不串台挂载同目录其他终端的思考链路
    let isAgentTerminal = cachedMeta ? Boolean(cachedMeta.isAgentTerminal) : true;
    if (cachedMeta && !isAgentTerminal && address) {
      try {
        const sampleOutput = readHerdrTerminalOutput(address, 2400);
        const recheck = detectHerdrTerminalAgentInfo(cachedMeta, { outputText: sampleOutput });
        if (recheck.isAgentTerminal) {
          isAgentTerminal = true;
          terminalMetaCache.set(address, {
            ...cachedMeta,
            isAgentTerminal: true,
            agentKind: recheck.agentKind,
            screenDetectedAgent: true
          });
        }
      } catch {
        // 保持非 Agent 判定
      }
    }

    const forceTrace = context.query.force === '1' || context.query.force === 'true';
    if (!isAgentTerminal && !forceTrace) {
      context.body = {
        address,
        cwd: targetCwd,
        available: false,
        isAgentTerminal: false,
        reason: 'not-agent-terminal',
        trace: null,
        activeSubagent: null,
        sessions: [],
        sessionContext: null
      };
      return;
    }

    const sessionId = typeof context.query.sessionId === 'string' ? context.query.sessionId.trim() : '';
    const subagentId = typeof context.query.subagentId === 'string' ? context.query.subagentId.trim() : '';
    const rawMaxTurns = context.query.maxTurns;
    const maxTurns =
      rawMaxTurns !== undefined && rawMaxTurns !== '' && Number.isFinite(Number(rawMaxTurns))
        ? Math.max(0, Math.min(200, Math.round(Number(rawMaxTurns))))
        : 50;

    const excludeSessionIds = collectOtherClaimedSessionIdsForCwd(targetCwd, address);
    const result = readSessionTraceForCwd(targetCwd, {
      terminalAddress: address,
      sessionId,
      excludeSessionIds,
      subagentId,
      maxTurns,
      preferredProvider: cachedMeta?.agentKind || ''
    });
    context.body = {
      address,
      cwd: targetCwd,
      isAgentTerminal: true,
      ...result
    };
  });

  router.post('/api/agent-commander/terminal/:address/send', async (context) => {
    const address = String(context.params.address || '').trim();
    const text = context.request.body?.text;
    const ensureMainFocus = context.request.body?.ensureMainFocus !== false;
    const cachedMeta = terminalMetaCache.get(address);
    context.body = await sendTextToHerdrTerminal(address, text, {
      ensureMainFocus,
      agentKind: cachedMeta?.agentKind || ''
    });
  });

  router.post('/api/agent-commander/terminal/:address/focus-main', async (context) => {
    context.body = await ensureHerdrTerminalMainFocus(context.params.address);
  });

  router.post('/api/agent-commander/terminal/:address/interrupt', async (context) => {
    context.body = await interruptHerdrTerminal(context.params.address);
  });

  router.post('/api/agent-commander/terminal/:address/kill', async (context) => {
    context.body = killHerdrTerminal(context.params.address);
  });

  /** 按需统计单个需求工作目录下所有会话（含历史接力与子 Agent）的 Token、积分与模型分布 */
  router.get('/api/agent-commander/requirements/:id/usage', async (context) => {
    const taskId = String(context.params.id || '').trim();
    const requirementRecord = await persistenceManager.findRequirementTaskById(taskId);
    if (!requirementRecord) {
      throw new NotFoundError(`未找到需求任务：${taskId}`);
    }
    const { workspaceRoot } = resolveRequirementDirectoryOptions(requirementRecord);
    const directoryTargets = [];
    for (const proj of requirementRecord.projectList || []) {
      if (proj?.worktreePath) {
        directoryTargets.push({
          label: proj.projectName || path.basename(proj.worktreePath),
          path: proj.worktreePath,
          isRoot: false
        });
      }
    }
    if (workspaceRoot) {
      directoryTargets.push({
        label: '需求工作区',
        path: workspaceRoot,
        isRoot: true
      });
    }
    // 若该需求尚未创建任何 worktree 且无独立 workspaceRoot，则回退扫描关联主仓库目录
    if (directoryTargets.length === 0) {
      for (const proj of requirementRecord.projectList || []) {
        if (proj?.repoPath) {
          directoryTargets.push({
            label: proj.projectName || path.basename(proj.repoPath),
            path: proj.repoPath,
            isRoot: false
          });
        }
      }
    }

    const result = readUsageSummaryForDirectories(directoryTargets);
    context.body = {
      requirementTaskId: requirementRecord.id,
      requirementName: requirementRecord.requirementName || '',
      ...result
    };
  });
}

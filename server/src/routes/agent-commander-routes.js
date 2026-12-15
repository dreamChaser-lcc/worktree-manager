import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { persistenceManager } from '../storage/persistence-manager.js';
import {
  buildAgentCliListWithAvailability,
  buildAgentLaunchArgv,
  inspectHerdrEnvironment,
  interruptHerdrTerminal,
  killHerdrTerminal,
  launchAgentTabInHerdr,
  normalizeFolderPath,
  readHerdrTerminalOutput,
  sendTextToHerdrTerminal
} from '../core/herdr-agent-runner.js';
import { NotFoundError, ValidationError } from '../core/errors.js';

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

  return allTerminals
    .filter((terminalItem) => {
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
    })
    .map((terminalItem) => {
      const turnCount = Number(terminalItem.turn || 0);
      const contextWarningLevel =
        turnCount >= TURN_DANGER_THRESHOLD
          ? 'danger'
          : turnCount >= TURN_WARNING_THRESHOLD
            ? 'warning'
            : 'normal';
      return {
        ...terminalItem,
        contextWarningLevel
      };
    });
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

/** 通过 flowkit.mjs link 将平台需求正式写回 task.json（遵守状态只走脚本的约定） */
function runFlowkitLink(flowkitTaskId, requirementTaskId) {
  if (!fs.existsSync(flowkitScriptPath)) {
    throw new NotFoundError('未找到 flowkit.mjs 脚本');
  }
  try {
    const stdoutText = execFileSync(
      process.execPath,
      [flowkitScriptPath, 'link', String(flowkitTaskId).trim(), '--requirement', String(requirementTaskId).trim()],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 12000,
        env: process.env
      }
    );
    return JSON.parse(stdoutText);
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

/** 运行 flowkit.mjs handoff 获取精简交接摘要 */
function runFlowkitHandoff({ taskId, cwd }) {
  if (!fs.existsSync(flowkitScriptPath)) {
    throw new NotFoundError('未找到 flowkit.mjs 脚本');
  }
  const argList = [flowkitScriptPath, 'handoff'];
  if (taskId) argList.push(String(taskId).trim());
  if (cwd) argList.push('--cwd', String(cwd).trim());

  try {
    const stdoutText = execFileSync(process.execPath, argList, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 12000,
      env: process.env
    });
    return JSON.parse(stdoutText);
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
function buildDispatchPrompt({ action, requirementRecord, flowkitTask, userPrompt, handoffPromptText }) {
  const requirementName = requirementRecord.requirementName || requirementRecord.id;
  const branchName = requirementRecord.branchName || '';
  const extraText = String(userPrompt || '').trim();

  if (action === 'resume') {
    return extraText;
  }

  if (action === 'handoff') {
    const parts = [handoffPromptText || `请继续处理需求「${requirementName}」（分支 ${branchName}）。`];
    if (extraText) parts.push('', '本次补充指示：', extraText);
    return parts.join('\n');
  }

  if (action === 'start') {
    return [
      `/fk-start 关联平台需求「${requirementName}」（平台任务ID: ${requirementRecord.id}，分支: ${branchName}）`,
      extraText ? `需求说明：\n${extraText}` : '请先读取平台需求关联的项目与知识库，开始 P0/P1 需求分析与调研。'
    ].join('\n\n');
  }

  if (action === 'fix') {
    const taskRef = flowkitTask ? `（已有 flowkit 任务：${flowkitTask.taskId}）` : '';
    return [
      `/fk-fix 针对需求「${requirementName}」${taskRef} 开启或继续缺陷修复轮次`,
      extraText ? `缺陷信息：\n${extraText}` : '请读取任务已有资料与环境信息，开始复现与归属定位。'
    ].join('\n\n');
  }

  // adjust: 需求调整
  return [
    handoffPromptText ? handoffPromptText : `请针对需求「${requirementName}」（分支 ${branchName}）进行需求调整。`,
    '',
    '## 本次需求调整说明',
    extraText || '请先汇报当前进度并询问需要调整的具体内容。'
  ].join('\n');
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
    const environment = inspectHerdrEnvironment();
    const agentCliSettings = persistenceManager.getAgentCliSettings();
    const agentCliList = buildAgentCliListWithAvailability(agentCliSettings.agentCliList);
    const defaultAgentCliId =
      agentCliSettings.defaultAgentCliId ||
      (agentCliList.find((item) => item.available) || agentCliList[0] || {}).id ||
      '';

    const requirementResult = await persistenceManager.listRequirementTaskRecords({
      status: 'all',
      page: 1,
      pageSize: 200
    });
    const activeRequirementList = (requirementResult.records || []).filter((item) => !item.deletedAt);
    const flowkitTaskList = readAllFlowkitTaskSummaries();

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
      return {
        id: requirementRecord.id,
        requirementName: requirementRecord.requirementName || '',
        branchName: requirementRecord.branchName || '',
        stageTag: requirementRecord.stageTag || '',
        lifecycle: requirementRecord.lifecycle || '',
        workspaceRoot,
        defaultFolder,
        directoryOptions,
        projectList: requirementRecord.projectList || [],
        updatedAt: requirementRecord.updatedAt || requirementRecord.createdAt || '',
        flowkit: matchedFlowkit,
        terminals,
        maxTurn,
        needsAttention: Boolean(matchedFlowkit?.gateWaiting) || maxTurn >= TURN_WARNING_THRESHOLD
      };
    });

    // 排序：待确认 Gate 最前 → 高轮数预警 → 有活跃终端 → 更新时间倒序
    items.sort((firstItem, secondItem) => {
      const firstGate = firstItem.flowkit?.gateWaiting ? 1 : 0;
      const secondGate = secondItem.flowkit?.gateWaiting ? 1 : 0;
      if (firstGate !== secondGate) return secondGate - firstGate;
      const firstWarn = firstItem.maxTurn >= TURN_WARNING_THRESHOLD ? 1 : 0;
      const secondWarn = secondItem.maxTurn >= TURN_WARNING_THRESHOLD ? 1 : 0;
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

    // 汇总常用项目仓库（最近主仓库 + 历史需求涉及项目），供需求管家弹窗预填与多选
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
    const knownProjects = Array.from(knownProjectMap.values());

    const kpi = {
      runningTerminals: environment.terminals.length,
      waitingGates: items.filter((item) => Boolean(item.flowkit?.gateWaiting)).length,
      highTurnTerminals: environment.terminals.filter((item) => Number(item.turn || 0) >= TURN_WARNING_THRESHOLD).length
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

  router.get('/api/agent-commander/handoff', async (context) => {
    const taskId = typeof context.query.taskId === 'string' ? context.query.taskId.trim() : '';
    const cwd = typeof context.query.cwd === 'string' ? context.query.cwd.trim() : '';
    context.body = runFlowkitHandoff({ taskId, cwd });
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
        const handoffData = runFlowkitHandoff({ taskId: matchedFlowkit.taskId });
        handoffPromptText = handoffData.promptText || '';
      } catch {
        // 降级为普通提示
      }
    }

    const taskPrompt = buildDispatchPrompt({
      action,
      requirementRecord,
      flowkitTask: matchedFlowkit,
      userPrompt,
      handoffPromptText
    });

    // 发送到已有活跃终端
    if (sessionMode === 'send' && body.terminalAddress) {
      const sendResult = sendTextToHerdrTerminal(body.terminalAddress, taskPrompt);
      context.body = { ok: true, mode: 'send', ...sendResult, prompt: taskPrompt };
      return;
    }

    // 挑选 Agent CLI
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
      '你是用户的「需求管家 Agent」，负责帮用户把原始需求整理并调用 worktree-manager 平台创建需求任务与 worktree。',
      '',
      '## 执行规则',
      '1. 优先使用 worktree-manager MCP 工具（create_requirement_task / list_requirement_tasks / check_git_repository）；如未配置 MCP，也可使用 ai-tools/skill/worktree-manager/scripts/create-requirement.mjs。',
      '2. 如果用户未明确提供开发分支名（branchName），**严禁自行编造**，先用简洁问题向用户确认分支名。',
      '3. 建完需求任务和 worktree 后，汇报生成的目录与工作区文件，并询问用户是否立即在 Herdr 里启动开发 Agent（/fk-start）。',
      '',
      ...projectSectionLines,
      '',
      '## 用户提供的需求信息',
      rawRequirementText || '（用户暂未填写具体内容，请主动询问需求链接/标题与分支名）',
      suggestedBranchName ? `\n用户指定分支名：${suggestedBranchName}` : ''
    ]
      .filter((line) => line !== null && line !== undefined)
      .join('\n');

    // 若指定了已运行的管家终端，直接通过 hc send 发送，避免重复开新终端
    if (reuseTerminalAddress) {
      const sendResult = sendTextToHerdrTerminal(reuseTerminalAddress, stewardPrompt);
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
    const linkResult = runFlowkitLink(flowkitTaskId, requirementTaskId);
    context.body = { ok: true, linkResult };
  });

  router.get('/api/agent-commander/terminal/:address/output', async (context) => {
    const output = readHerdrTerminalOutput(context.params.address);
    context.body = { address: context.params.address, output };
  });

  router.post('/api/agent-commander/terminal/:address/send', async (context) => {
    const text = context.request.body?.text;
    context.body = sendTextToHerdrTerminal(context.params.address, text);
  });

  router.post('/api/agent-commander/terminal/:address/interrupt', async (context) => {
    context.body = interruptHerdrTerminal(context.params.address);
  });

  router.post('/api/agent-commander/terminal/:address/kill', async (context) => {
    context.body = killHerdrTerminal(context.params.address);
  });
}

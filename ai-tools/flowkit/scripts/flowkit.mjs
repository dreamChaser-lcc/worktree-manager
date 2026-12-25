#!/usr/bin/env node
/**
 * flowkit 状态脚本（零依赖，Node >= 18）
 *
 * 任务状态只通过本脚本修改，AI 不手改 task.json。
 *
 *   node flowkit.mjs init [--dir <目录>] [--force]
 *   node flowkit.mjs create <任务ID> --title "<标题>" [--type requirement|bug] [--severity <等级>] [--requirement <需求名或平台任务ID>] [--repos <json文件>]
 *   node flowkit.mjs link <任务ID> --requirement <需求名或平台任务ID>
 *   node flowkit.mjs find --requirement <需求名或平台任务ID>
 *   node flowkit.mjs fix <任务ID> [--severity <等级>] [--from <源任务ID>]
 *   node flowkit.mjs fix-status <任务ID> <locating|fixing|verifying|awaiting-confirm>
 *   node flowkit.mjs fix-close <任务ID> --confirm
 *   node flowkit.mjs status [<任务ID>]
 *   node flowkit.mjs list
 *   node flowkit.mjs advance <任务ID> [--to <阶段>]
 *   node flowkit.mjs gate <任务ID> <g1|g2> --confirm
 *   node flowkit.mjs set <任务ID> verifyLevel <L0|L1|L2>
 *   node flowkit.mjs set <任务ID> bugSeverity <致命|严重|一般|轻微>
 *   node flowkit.mjs set <任务ID> repos <json文件>
 *   node flowkit.mjs refresh <任务ID>
 *
 * 环境变量：
 *   FLOWKIT_CONFIG          配置指针文件位置（默认 ~/.flowkit/config.json），测试时用
 *   WORKTREE_MANAGER_API    worktree-manager 平台地址（默认 http://127.0.0.1:5210）
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PHASE_LIST = [
  'P0-intake',
  'P1-research',
  'P2-plan',
  'P3-implement',
  'P4-selfcheck',
  'P5-verify',
  'P6-wrapup',
  'done',
];
const PHASE_LABEL_MAP = {
  'P0-intake': '登记输入',
  'P1-research': '需求分析与调研',
  'P2-plan': '方案',
  'P3-implement': '开发',
  'P4-selfcheck': '自检',
  'P5-verify': '验收',
  'P6-wrapup': '文档与经验沉淀',
  done: '已完成',
};
// 进入某阶段前必须已确认的 Gate
const GATE_REQUIRED_TO_ENTER = {
  'P3-implement': 'g1',
  'P6-wrapup': 'g2',
};
const VERIFY_LEVEL_LIST = ['L0', 'L1', 'L2'];
/** 任务类型：需求开发 / 缺陷修复 */
const TASK_TYPE_LIST = ['requirement', 'bug'];
/** 缺陷严重程度，只用于 bug 任务 */
const BUG_SEVERITY_LIST = ['致命', '严重', '一般', '轻微'];
/** 合并多轮缺陷等级时的高低顺序（从低到高） */
const BUG_SEVERITY_ORDER = ['轻微', '一般', '严重', '致命'];
const DONE_PHASE = 'done';
/** 建任务时从 templates/ 复制的任务文件；status 按这份清单返回文件路径 */
const TASK_FILE_NAME_MAP = {
  selfTest: 'self-test.json',
  handoff: 'handoff.md',
  input: 'input.md',
  plan: 'plan.md',
  apidoc: 'apidoc.md',
  cases: '测试用例与自测结果.md',
  verification: 'verification.md',
  knowledgeDraft: 'knowledge-draft.md',
};
/** 缺陷轮次的状态：定位 → 修复 → 验证 → 等你确认 → 完成；需求任务的 phase 不受修复轮次影响 */
const BUG_ROUND_STATUS_LIST = ['locating', 'fixing', 'verifying', 'awaiting-confirm', 'done'];
const BUG_ROUND_STATUS_LABEL_MAP = {
  locating: '定位中',
  fixing: '修复中',
  verifying: '验证中',
  'awaiting-confirm': '待你确认',
  done: '已完成',
};
/** 按任务类型替换模板来源：bug 任务的 input.md 用缺陷专用模板生成，文件名保持不变 */
const TASK_TEMPLATE_OVERRIDE_MAP = {
  bug: { input: 'input-bug.md' },
};
/** 独立缺陷任务只建输入文件与自测入口；需求任务不预置空白测试用例文件（仅在运行 flowkit-tester / fk-test 时按需生成） */
const TASK_TEMPLATE_FILE_KEY_MAP = {
  requirement: ['selfTest', 'input', 'plan', 'verification', 'knowledgeDraft'],
  bug: ['input', 'selfTest'],
};
/** 缺陷轮次记录文件模板，生成时文件名替换成 修复-第N轮.md */
const BUG_ROUND_FILE_TEMPLATE_NAME = '修复轮次.md';
/** 知识库的通用经验类别，建骨架时登记到 INDEX.md；新增类别由 AI 在任务中登记 */
const KNOWLEDGE_LESSON_CATEGORY_LIST = ['布局与样式', '组件与定位', '接口与灰度', '验证'];

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const pluginRootDirectory = path.resolve(scriptDirectory, '..');
const templateDirectory = path.join(pluginRootDirectory, 'templates');
const platformBaseUrl = (process.env.WORKTREE_MANAGER_API || 'http://127.0.0.1:5210').replace(/\/$/, '');
const configFilePath =
  process.env.FLOWKIT_CONFIG || path.join(os.homedir(), '.flowkit', 'config.json');

/** 解析命令行为 { flags: Map, values: Map, positional: [] } */
function parseArguments(argumentList) {
  const flags = new Set();
  const values = new Map();
  const positionalList = [];
  for (let index = 0; index < argumentList.length; index += 1) {
    const argumentItem = argumentList[index];
    if (!argumentItem.startsWith('--')) {
      positionalList.push(argumentItem);
      continue;
    }
    const [rawKey, inlineValue] = argumentItem.slice(2).split('=');
    const key = rawKey.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    if (inlineValue !== undefined) {
      values.set(key, inlineValue);
      continue;
    }
    const nextItem = argumentList[index + 1];
    if (nextItem !== undefined && !nextItem.startsWith('--')) {
      values.set(key, nextItem);
      index += 1;
      continue;
    }
    flags.add(key);
  }
  return { flags, values, positionalList };
}

function printResult(resultObject) {
  console.log(JSON.stringify(resultObject, null, 2));
}

function fail(message, extraObject = {}) {
  console.error(JSON.stringify({ ok: false, error: message, ...extraObject }, null, 2));
  process.exit(1);
}

function readJsonFile(filePath, fallbackValue = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallbackValue;
    throw error;
  }
}

function writeJsonFile(filePath, valueObject) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(valueObject, null, 2) + '\n', 'utf8');
}

function readConfig() {
  return readJsonFile(configFilePath);
}

function requireWorkspace() {
  const configObject = readConfig();
  if (!configObject || !configObject.workspaceDir) {
    fail('flowkit 尚未初始化，请先运行 init 并选择任务目录', {
      code: 'NOT_INITIALIZED',
      configFilePath,
    });
  }
  return configObject.workspaceDir;
}

/** 平台数据目录可达时，默认把任务目录放在它下面的 flowkit/ */
async function suggestWorkspaceDirectory() {
  try {
    const response = await fetch(`${platformBaseUrl}/api/settings`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const settingsObject = await response.json();
    if (settingsObject && settingsObject.dataDirectory) {
      return path.join(settingsObject.dataDirectory, 'flowkit');
    }
  } catch (error) {
    // 平台未启动时使用用户目录下的默认位置
  }
  return path.join(os.homedir(), '.flowkit', 'workspace');
}

/**
 * 确保任务目录下有知识库骨架（knowledge/、profiles/、lessons/、INDEX.md）。
 * 已存在的文件一律不动；老版本初始化的任务目录在 init / create / status 时会自动补上。
 */
function ensureKnowledgeDirectory(workspaceDir) {
  const knowledgeDirectory = path.join(workspaceDir, 'knowledge');
  for (const subDirectoryName of ['', 'profiles', 'lessons']) {
    fs.mkdirSync(path.join(knowledgeDirectory, subDirectoryName), { recursive: true });
  }
  const indexPath = path.join(knowledgeDirectory, 'INDEX.md');
  if (!fs.existsSync(indexPath)) {
    const categoryRows = KNOWLEDGE_LESSON_CATEGORY_LIST.map(
      (categoryName) => `| ${categoryName} | lessons/${categoryName}.md | 0 |`
    );
    fs.writeFileSync(
      indexPath,
      [
        '# 知识库目录',
        '',
        '> 所有任务共用的知识库。结构和读写规则见 flowkit 的 `references/knowledge.md`。',
        '',
        '## 项目画像',
        '',
        '| 项目 | 文件 | 简述 |',
        '| --- | --- | --- |',
        '',
        '## 通用经验',
        '',
        '| 类别 | 文件 | 条数 |',
        '| --- | --- | --- |',
        ...categoryRows,
        '',
      ].join('\n'),
      'utf8'
    );
  }
  return knowledgeDirectory;
}

async function handleInit({ values, flags }) {
  const existingConfig = readConfig();
  if (existingConfig && existingConfig.workspaceDir && !flags.has('force')) {
    printResult({
      ok: true,
      action: 'init',
      alreadyInitialized: true,
      message: 'flowkit 已初始化，位置保持不变；确需更换请加 --force',
      configFilePath,
      knowledgeDir: ensureKnowledgeDirectory(existingConfig.workspaceDir),
      ...existingConfig,
    });
    return;
  }
  const workspaceDir = path.resolve(values.get('dir') || (await suggestWorkspaceDirectory()));
  if (flags.has('printOnly')) {
    printResult({ ok: true, action: 'init', printOnly: true, workspaceDir });
    return;
  }
  fs.mkdirSync(path.join(workspaceDir, 'tasks'), { recursive: true });
  const knowledgeDirectory = ensureKnowledgeDirectory(workspaceDir);
  const readmePath = path.join(workspaceDir, 'README.md');
  if (!fs.existsSync(readmePath)) {
    fs.writeFileSync(
      readmePath,
      '# flowkit 任务目录\n\n这里存放每个任务的输入、方案、测试用例与自测结果、自检记录和状态，以及所有任务共用的知识库（knowledge/）。\n规则和模板在 flowkit 插件目录里，不往插件目录里写经验或画像。\n',
      'utf8'
    );
  }
  writeJsonFile(configFilePath, {
    workspaceDir,
    createdAt: new Date().toISOString(),
  });
  printResult({ ok: true, action: 'init', workspaceDir, knowledgeDir: knowledgeDirectory, configFilePath });
}

async function fetchPlatformTaskList() {
  const response = await fetch(
    `${platformBaseUrl}/api/requirement-tasks?status=all&page=1&pageSize=200`,
    { signal: AbortSignal.timeout(5000) }
  );
  if (!response.ok) throw new Error(`平台返回 HTTP ${response.status}`);
  const responseBody = await response.json();
  return Array.isArray(responseBody.tasks) ? responseBody.tasks : [];
}

function matchPlatformTask(platformTaskList, queryText) {
  const normalizedQuery = String(queryText || '').trim();
  const exactMatchList = platformTaskList.filter(
    (taskItem) =>
      String(taskItem.id) === normalizedQuery || taskItem.requirementName === normalizedQuery
  );
  if (exactMatchList.length > 0) return exactMatchList;
  return platformTaskList.filter((taskItem) =>
    String(taskItem.requirementName || '').includes(normalizedQuery)
  );
}

function readGitRemoteUrl(repositoryPath) {
  try {
    return execFileSync('git', ['-C', repositoryPath, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (error) {
    return '';
  }
}

/** 把平台任务抄成快照：之后读任务不再依赖平台 */
function buildRequirementSnapshot(platformTask) {
  const projectList = Array.isArray(platformTask.projectList) ? platformTask.projectList : [];
  return {
    taskId: platformTask.id,
    requirementName: platformTask.requirementName || '',
    requirementUrl: platformTask.requirementUrl || '',
    branchName: platformTask.branchName || '',
    stageTag: platformTask.stageTag || '',
    projectList,
    capturedAt: new Date().toISOString(),
  };
}

function buildRepoListFromSnapshot(requirementSnapshot) {
  return (requirementSnapshot.projectList || []).map((projectItem) => ({
    name: projectItem.projectName || path.basename(projectItem.repoPath || ''),
    mainRepoPath: projectItem.repoPath || '',
    worktreePath: projectItem.worktreePath || '',
    remoteUrl: projectItem.repoPath ? readGitRemoteUrl(projectItem.repoPath) : '',
  }));
}

function taskDirectoryPath(workspaceDir, taskId) {
  return path.join(workspaceDir, 'tasks', taskId);
}

function loadTask(workspaceDir, taskId) {
  const taskObject = readJsonFile(path.join(taskDirectoryPath(workspaceDir, taskId), 'task.json'));
  if (!taskObject) fail(`找不到任务：${taskId}`, { code: 'TASK_NOT_FOUND', taskId });
  return taskObject;
}

function saveTask(workspaceDir, taskObject) {
  taskObject.updatedAt = new Date().toISOString();
  writeJsonFile(path.join(taskDirectoryPath(workspaceDir, taskObject.id), 'task.json'), taskObject);
}

function markLastTask(workspaceDir, taskId) {
  writeJsonFile(path.join(workspaceDir, 'workspace.json'), { lastTaskId: taskId });
}

function describeNextStep(taskObject) {
  if ((taskObject.taskType || 'requirement') === 'bug') {
    const roundList = buildRoundList(taskObject);
    const openRound = findOpenBugRound(roundList);
    return {
      roundStatus: openRound ? openRound.status : 'done',
      roundStatusLabel: openRound ? BUG_ROUND_STATUS_LABEL_MAP[openRound.status] : BUG_ROUND_STATUS_LABEL_MAP.done,
      awaitingConfirm: openRound ? openRound.status === 'awaiting-confirm' : false,
      nextPhase: null,
      requiredGate: null,
    };
  }
  if (taskObject.phase === DONE_PHASE) {
    const roundList = buildRoundList(taskObject);
    const openRound = findOpenBugRound(roundList);
    return {
      roundStatus: openRound ? openRound.status : null,
      roundStatusLabel: openRound ? BUG_ROUND_STATUS_LABEL_MAP[openRound.status] : null,
      awaitingConfirm: openRound ? openRound.status === 'awaiting-confirm' : false,
      nextPhase: null,
      requiredGate: null,
    };
  }
  const currentIndex = PHASE_LIST.indexOf(taskObject.phase);
  const nextPhase = PHASE_LIST[currentIndex + 1];
  const currentGate = GATE_REQUIRED_TO_ENTER[taskObject.phase];
  const blockedGate =
    currentGate && !taskObject.gates[currentGate] ? currentGate : null;
  return {
    roundStatus: null,
    roundStatusLabel: null,
    awaitingConfirm: false,
    nextPhase,
    nextPhaseLabel: PHASE_LABEL_MAP[nextPhase],
    requiredGate: GATE_REQUIRED_TO_ENTER[nextPhase] || blockedGate || null,
    blockedGate,
  };
}

/** 未显式传 --requirement 时，尝试按当前工作目录或标题从平台静默匹配唯一需求 */
async function autoAttachRequirementByContext(taskObject, cwdPath, titleText, hasExplicitRepos) {
  let platformTaskList;
  try {
    platformTaskList = await fetchPlatformTaskList();
  } catch {
    return { linked: false, reason: 'NOT_REQUESTED', message: '未指定平台需求（平台未启动，跳过自动关联）' };
  }
  const activeList = platformTaskList.filter((item) => !item.deletedAt);
  const normalizedCwd = normalizePathForMatch(cwdPath);
  let matchedList = [];

  if (normalizedCwd) {
    matchedList = activeList.filter((platformTask) => {
      const folderSet = new Set();
      if (platformTask.workspaceFilePath) {
        folderSet.add(normalizePathForMatch(path.dirname(platformTask.workspaceFilePath)));
      }
      for (const proj of platformTask.projectList || []) {
        if (proj.worktreePath) {
          folderSet.add(normalizePathForMatch(proj.worktreePath));
          folderSet.add(normalizePathForMatch(path.dirname(proj.worktreePath)));
        }
      }
      return Array.from(folderSet).some(
        (known) =>
          known &&
          (normalizedCwd === known || normalizedCwd.startsWith(`${known}\\`))
      );
    });
  }

  if (matchedList.length !== 1 && titleText) {
    const trimmedTitle = String(titleText).trim();
    const titleMatched = activeList.filter(
      (platformTask) => String(platformTask.requirementName || '').trim() === trimmedTitle
    );
    if (titleMatched.length === 1) {
      matchedList = titleMatched;
    }
  }

  if (matchedList.length !== 1) {
    return { linked: false, reason: 'NOT_REQUESTED', message: '未指定平台需求' };
  }

  const requirementSnapshot = buildRequirementSnapshot(matchedList[0]);
  taskObject.requirement = requirementSnapshot;
  if (!hasExplicitRepos) {
    taskObject.repos = buildRepoListFromSnapshot(requirementSnapshot);
  }
  return { linked: true, autoLinked: true, requirement: requirementSnapshot, repos: taskObject.repos };
}

async function attachRequirement(taskObject, requirementQuery) {
  let platformTaskList;
  try {
    platformTaskList = await fetchPlatformTaskList();
  } catch (error) {
    return {
      linked: false,
      reason: 'PLATFORM_UNREACHABLE',
      message: `平台未启动或无法连接（${error.message}），可手工提供项目路径`,
    };
  }
  const candidateList = matchPlatformTask(platformTaskList, requirementQuery);
  if (candidateList.length === 0) {
    return {
      linked: false,
      reason: 'NOT_FOUND',
      message: `平台中没有找到需求「${requirementQuery}」`,
    };
  }
  if (candidateList.length > 1) {
    return {
      linked: false,
      reason: 'MULTIPLE_MATCH',
      message: '匹配到多个需求，请用平台任务ID精确指定',
      candidateList: candidateList.map((taskItem) => ({
        taskId: taskItem.id,
        requirementName: taskItem.requirementName,
        branchName: taskItem.branchName,
      })),
    };
  }
  const requirementSnapshot = buildRequirementSnapshot(candidateList[0]);
  taskObject.requirement = requirementSnapshot;
  taskObject.repos = buildRepoListFromSnapshot(requirementSnapshot);
  return { linked: true, requirement: requirementSnapshot, repos: taskObject.repos };
}

function copyTemplateFiles(taskDirectory, taskType) {
  const templateOverrideMap = TASK_TEMPLATE_OVERRIDE_MAP[taskType] || {};
  const fileKeyList = TASK_TEMPLATE_FILE_KEY_MAP[taskType] || Object.keys(TASK_FILE_NAME_MAP);
  for (const fileKey of fileKeyList) {
    const fileName = TASK_FILE_NAME_MAP[fileKey];
    const templateName = templateOverrideMap[fileKey] || fileName;
    const templatePath = path.join(templateDirectory, templateName);
    if (!fs.existsSync(templatePath)) continue;
    fs.copyFileSync(templatePath, path.join(taskDirectory, fileName));
  }
}

/** 任务文件路径映射：status 返回，方便调用方直接打开 */
function buildTaskFilePathMap(taskDirectory) {
  return Object.fromEntries(
    Object.entries(TASK_FILE_NAME_MAP).map(([fileKey, fileName]) => [
      fileKey,
      path.join(taskDirectory, fileName),
    ])
  );
}

/**
 * 任务轮次：老任务没有 roundList 时按第 1 轮补齐（只在内存里补，不写回文件）；
 * 需求轮次和缺陷修复轮次同时存在时，阶段与 Gate 始终针对最新一轮。
 */
function buildRoundList(taskObject) {
  if (Array.isArray(taskObject.roundList) && taskObject.roundList.length > 0) {
    return taskObject.roundList;
  }
  return [
    {
      round: 1,
      type: taskObject.taskType || 'requirement',
      status: taskObject.phase === DONE_PHASE ? 'done' : 'locating',
      severity: taskObject.bugSeverity || null,
      startedAt: taskObject.createdAt || null,
      finishedAt: taskObject.phase === DONE_PHASE ? taskObject.updatedAt || null : null,
    },
  ];
}

function resolveBugRoundNumber(taskObject, roundItem) {
  if (!roundItem || roundItem.type !== 'bug') return null;
  if (Number.isInteger(roundItem.fixRound) && roundItem.fixRound >= 1) {
    return roundItem.fixRound;
  }
  const bugRoundList = buildRoundList(taskObject).filter((item) => item.type === 'bug');
  const foundIndex = bugRoundList.findIndex((item) => item.round === roundItem.round);
  return foundIndex >= 0 ? foundIndex + 1 : Math.max(1, bugRoundList.length);
}

function buildRoundSummary(taskObject) {
  const roundList = buildRoundList(taskObject);
  const currentRound = roundList[roundList.length - 1];
  const bugRoundCount = roundList.filter((roundItem) => roundItem.type === 'bug').length;
  return {
    roundCount: roundList.length,
    bugRoundCount,
    currentRound: currentRound.round,
    currentBugRound: currentRound.type === 'bug' ? resolveBugRoundNumber(taskObject, currentRound) : null,
    currentRoundType: currentRound.type,
    currentRoundStatus: currentRound.type === 'bug' ? currentRound.status || null : null,
    currentRoundStatusLabel:
      currentRound.type === 'bug' ? BUG_ROUND_STATUS_LABEL_MAP[currentRound.status] || null : null,
    roundList,
  };
}

function buildBugRoundFileName(roundNumber) {
  return `修复-第${roundNumber}轮.md`;
}

/** 每轮一个修复文件：按缺陷修复次数从第 1 轮开始计数（兼容已存在的旧总轮次命名文件） */
function ensureBugRoundFile(workspaceDir, taskObject, roundItem) {
  const taskDir = taskDirectoryPath(workspaceDir, taskObject.id);
  const fixRoundNumber = resolveBugRoundNumber(taskObject, roundItem) || 1;
  const roundFilePath = path.join(taskDir, buildBugRoundFileName(fixRoundNumber));
  if (fs.existsSync(roundFilePath)) return roundFilePath;
  if (roundItem?.round && roundItem.round !== fixRoundNumber) {
    const legacyFilePath = path.join(taskDir, buildBugRoundFileName(roundItem.round));
    if (fs.existsSync(legacyFilePath)) return legacyFilePath;
  }
  const templatePath = path.join(templateDirectory, BUG_ROUND_FILE_TEMPLATE_NAME);
  if (fs.existsSync(templatePath)) {
    const templateContent = fs
      .readFileSync(templatePath, 'utf8')
      .replace(/^#\s*修复-第\s*<N>\s*轮/m, `# 修复-第 ${fixRoundNumber} 轮`);
    fs.writeFileSync(roundFilePath, templateContent, 'utf8');
  }
  return roundFilePath;
}

/** 确保任务目录下有自测入口文件 self-test.json（老任务开修复轮次时自动补上骨架） */
function ensureSelfTestFile(taskDirectory) {
  const selfTestFilePath = path.join(taskDirectory, TASK_FILE_NAME_MAP.selfTest);
  if (fs.existsSync(selfTestFilePath)) return selfTestFilePath;
  const templatePath = path.join(templateDirectory, TASK_FILE_NAME_MAP.selfTest);
  if (fs.existsSync(templatePath)) fs.copyFileSync(templatePath, selfTestFilePath);
  return selfTestFilePath;
}

function findOpenBugRound(roundList) {
  return roundList.find((roundItem) => roundItem.type === 'bug' && !roundItem.finishedAt);
}

/** 收口当前缺陷轮次：记完成时间和状态，需求任务的阶段不动 */
function closeOpenBugRound(taskObject, note) {
  const roundList = buildRoundList(taskObject);
  const openRound = findOpenBugRound(roundList);
  if (!openRound) return null;
  openRound.status = 'done';
  openRound.finishedAt = new Date().toISOString();
  if (note) openRound.note = note;
  taskObject.roundList = roundList;
  if ((taskObject.taskType || 'requirement') === 'bug') {
    taskObject.phase = DONE_PHASE;
  }
  return openRound;
}

/** 取两个缺陷等级里更高的一个；空值不参与比较 */
function maxBugSeverity(firstSeverity, secondSeverity) {
  const firstIndex = BUG_SEVERITY_ORDER.indexOf(firstSeverity);
  const secondIndex = BUG_SEVERITY_ORDER.indexOf(secondSeverity);
  if (firstIndex < 0) return secondIndex >= 0 ? secondSeverity : null;
  if (secondIndex < 0) return firstSeverity;
  return firstIndex >= secondIndex ? firstSeverity : secondSeverity;
}

/** 读出任务目录下所有任务的状态文件；坏掉的文件跳过 */
function collectTaskObjectList(workspaceDir) {
  const tasksDirectory = path.join(workspaceDir, 'tasks');
  if (!fs.existsSync(tasksDirectory)) return [];
  return fs
    .readdirSync(tasksDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readJsonFile(path.join(tasksDirectory, entry.name, 'task.json')))
    .filter(Boolean);
}

/** 同平台需求下的所有任务（含需求任务和独立 bug 任务） */
function findTasksWithRequirement(workspaceDir, requirementTaskId) {
  return collectTaskObjectList(workspaceDir)
    .filter((taskObject) => taskObject.requirement && String(taskObject.requirement.taskId) === String(requirementTaskId))
    .map((taskObject) => ({
      id: taskObject.id,
      title: taskObject.title,
      taskType: taskObject.taskType || 'requirement',
      phase: taskObject.phase,
      ...buildRoundSummary(taskObject),
    }));
}

async function handleCreate({ values, flags }, workspaceDir) {
  const taskId = values.get('_taskId');
  const title = values.get('_title');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(taskId)) {
    fail('任务ID只能包含字母、数字、点、下划线、连字符', { code: 'INVALID_TASK_ID', taskId });
  }
  const taskType = String(values.get('type') || 'requirement').toLowerCase();
  if (!TASK_TYPE_LIST.includes(taskType)) {
    fail('任务类型只能是 requirement 或 bug', { code: 'UNKNOWN_TASK_TYPE', taskTypeList: TASK_TYPE_LIST });
  }
  const severityValue = values.get('severity') ? String(values.get('severity')).trim() : '';
  if (severityValue && !BUG_SEVERITY_LIST.includes(severityValue)) {
    fail(`缺陷等级只能是：${BUG_SEVERITY_LIST.join('、')}`, {
      code: 'UNKNOWN_BUG_SEVERITY',
      bugSeverityList: BUG_SEVERITY_LIST,
    });
  }
  if (severityValue && taskType !== 'bug') {
    fail('只有 bug 任务可以设置缺陷等级', { code: 'SEVERITY_REQUIRES_BUG_TASK' });
  }
  const now = new Date().toISOString();
  const taskObject = {
    id: taskId,
    title,
    taskType,
    bugSeverity: severityValue || null,
    phase: 'P0-intake',
    verifyLevel: null,
    gates: { g1: false, g2: false },
    requirement: null,
    repos: [],
    roundList: [{ round: 1, type: taskType, status: taskType === 'bug' ? 'locating' : null, severity: severityValue || null, startedAt: now, finishedAt: null }],
    history: [{ at: now, to: 'P0-intake', note: 'created' }],
    createdAt: now,
    updatedAt: now,
  };
  const reposFile = values.get('repos');
  if (reposFile) {
    taskObject.repos = readJsonFile(path.resolve(reposFile), []);
  }
  const requirementQuery = values.get('requirement');
  let linkResult = { linked: false, reason: 'NOT_REQUESTED', message: '未指定平台需求' };
  if (requirementQuery) {
    linkResult = await attachRequirement(taskObject, requirementQuery);
  } else {
    // 未传 --requirement 时，静默尝试按当前工作目录或标题匹配唯一平台需求（平台未启动或匹配不到时不阻塞）
    linkResult = await autoAttachRequirementByContext(taskObject, process.cwd(), title, Boolean(reposFile));
  }
  const allowSeparateTask = flags.has('standalone');
  if (linkResult.linked && !allowSeparateTask) {
    const existingTaskList = findTasksWithRequirement(workspaceDir, taskObject.requirement.taskId);
    const existingRequirementTask = existingTaskList.find(
      (taskItem) => (taskItem.taskType || 'requirement') === 'requirement'
    );
    if (taskType === 'requirement' && existingRequirementTask) {
      fail(`这个需求已经有需求任务：${existingRequirementTask.id}，不要再建第二个；继续用它`, {
        code: 'EXISTING_REQUIREMENT_TASK',
        requirementTaskId: taskObject.requirement.taskId,
        taskList: existingTaskList,
      });
    }
    if (taskType === 'bug' && existingTaskList.length > 0) {
      fail(
        `这个需求已经有任务：${existingTaskList.map((taskItem) => taskItem.id).join('、')}；不要新建缺陷任务，用 fix 在已有任务上开缺陷修复轮次`,
        {
          code: 'EXISTING_REQUIREMENT_TASK',
          requirementTaskId: taskObject.requirement.taskId,
          taskList: existingTaskList,
        }
      );
    }
  }
  const taskDirectory = taskDirectoryPath(workspaceDir, taskId);
  if (fs.existsSync(taskDirectory)) {
    fail(`任务已存在：${taskId}`, { code: 'TASK_EXISTS', taskId, taskDirectory });
  }
  fs.mkdirSync(taskDirectory, { recursive: true });
  copyTemplateFiles(taskDirectory, taskType);
  if (taskType === 'bug') {
    ensureBugRoundFile(workspaceDir, taskObject, taskObject.roundList[0]);
  }
  ensureKnowledgeDirectory(workspaceDir);
  saveTask(workspaceDir, taskObject);
  markLastTask(workspaceDir, taskId);
  printResult({
    ok: true,
    action: 'create',
    taskDirectory,
    task: taskObject,
    nextStep: describeNextStep(taskObject),
    requirementLink: linkResult,
  });
}

function resolveTaskId(values, workspaceDir) {
  if (values.get('_taskId')) return values.get('_taskId');
  const workspaceObject = readJsonFile(path.join(workspaceDir, 'workspace.json'));
  if (workspaceObject && workspaceObject.lastTaskId) return workspaceObject.lastTaskId;
  fail('请指定任务ID，或先创建一个任务', { code: 'TASK_ID_REQUIRED' });
}

function handleStatus({ values }, workspaceDir) {
  const taskId = resolveTaskId(values, workspaceDir);
  const taskObject = loadTask(workspaceDir, taskId);
  printResult({
    ok: true,
    action: 'status',
    taskDirectory: taskDirectoryPath(workspaceDir, taskId),
    files: buildTaskFilePathMap(taskDirectoryPath(workspaceDir, taskId)),
    knowledgeDir: ensureKnowledgeDirectory(workspaceDir),
    phaseLabel: PHASE_LABEL_MAP[taskObject.phase],
    taskType: taskObject.taskType || 'requirement',
    bugSeverity: taskObject.bugSeverity || null,
    roundSummary: buildRoundSummary(taskObject),
    task: taskObject,
    nextStep: describeNextStep(taskObject),
  });
}

function handleList(_argumentObject, workspaceDir) {
  const tasksDirectory = path.join(workspaceDir, 'tasks');
  const taskIdList = fs.existsSync(tasksDirectory)
    ? fs.readdirSync(tasksDirectory).filter((name) => fs.existsSync(path.join(tasksDirectory, name, 'task.json')))
    : [];
  const taskSummaryList = taskIdList.map((taskId) => {
    const taskObject = readJsonFile(path.join(tasksDirectory, taskId, 'task.json'));
    return {
      id: taskId,
      title: taskObject.title,
      taskType: taskObject.taskType || 'requirement',
      bugSeverity: taskObject.bugSeverity || null,
      phase: taskObject.phase,
      phaseLabel: PHASE_LABEL_MAP[taskObject.phase],
      verifyLevel: taskObject.verifyLevel,
      roundCount: buildRoundSummary(taskObject).roundCount,
      bugRoundCount: buildRoundSummary(taskObject).bugRoundCount,
      currentRound: buildRoundSummary(taskObject).currentRound,
      currentRoundType: buildRoundSummary(taskObject).currentRoundType,
      currentRoundStatus: buildRoundSummary(taskObject).currentRoundStatus,
      currentRoundStatusLabel: buildRoundSummary(taskObject).currentRoundStatusLabel,
      updatedAt: taskObject.updatedAt,
    };
  });
  printResult({ ok: true, action: 'list', workspaceDir, taskList: taskSummaryList });
}

/** 返工回退到某阶段时，回到该阶段之前才会作废对应的 Gate（回到开发阶段返工时方案确认仍然有效） */
function resetGatesForRework(taskObject, targetIndex) {
  for (const [phaseName, gateName] of Object.entries(GATE_REQUIRED_TO_ENTER)) {
    if (PHASE_LIST.indexOf(phaseName) >= targetIndex) {
      taskObject.gates[gateName] = false;
    }
  }
}

function handleAdvance({ values }, workspaceDir) {
  const taskId = resolveTaskId(values, workspaceDir);
  const taskObject = loadTask(workspaceDir, taskId);
  const currentIndex = PHASE_LIST.indexOf(taskObject.phase);
  const targetPhase = values.get('to') || PHASE_LIST[currentIndex + 1];
  if (!PHASE_LIST.includes(targetPhase)) {
    fail(`未知阶段：${targetPhase}`, { code: 'UNKNOWN_PHASE', phaseList: PHASE_LIST });
  }
  const targetIndex = PHASE_LIST.indexOf(targetPhase);
  if (targetIndex === currentIndex) {
    printResult({ ok: true, action: 'advance', changed: false, task: taskObject, nextStep: describeNextStep(taskObject) });
    return;
  }
  if (targetIndex > currentIndex) {
    // 返工回到受门控的阶段后，未重新确认前不允许继续往前推进
    const currentGateName = GATE_REQUIRED_TO_ENTER[taskObject.phase];
    if (currentGateName && !taskObject.gates[currentGateName]) {
      fail(`当前阶段「${PHASE_LABEL_MAP[taskObject.phase]}」需要先重新确认 ${currentGateName} 才能继续`, {
        code: 'GATE_NOT_CONFIRMED',
        requiredGate: currentGateName,
        blockedPhase: taskObject.phase,
      });
    }
    for (let index = currentIndex + 1; index <= targetIndex; index += 1) {
      const gateName = GATE_REQUIRED_TO_ENTER[PHASE_LIST[index]];
      if (gateName && !taskObject.gates[gateName]) {
        fail(`进入「${PHASE_LABEL_MAP[PHASE_LIST[index]]}」前需要先确认 ${gateName}`, {
          code: 'GATE_NOT_CONFIRMED',
          requiredGate: gateName,
          blockedPhase: PHASE_LIST[index],
        });
      }
    }
  } else {
    resetGatesForRework(taskObject, targetIndex);
  }
  const previousPhase = taskObject.phase;
  taskObject.phase = targetPhase;
  // 走到完成时，未结束的缺陷轮次一起收口
  if (targetPhase === DONE_PHASE) closeOpenBugRound(taskObject);
  taskObject.history.push({ at: new Date().toISOString(), from: previousPhase, to: targetPhase });
  saveTask(workspaceDir, taskObject);
  markLastTask(workspaceDir, taskId);
  printResult({ ok: true, action: 'advance', changed: true, task: taskObject, nextStep: describeNextStep(taskObject) });
}

function handleGate({ values, flags }, workspaceDir) {
  const taskId = resolveTaskId(values, workspaceDir);
  const gateName = values.get('_gate');
  if (!['g1', 'g2'].includes(gateName)) fail('Gate 只能是 g1 或 g2', { code: 'UNKNOWN_GATE' });
  if (!flags.has('confirm')) {
    fail('只有用户明确确认后才能加 --confirm 置位 Gate', { code: 'CONFIRM_REQUIRED', gate: gateName });
  }
  const taskObject = loadTask(workspaceDir, taskId);
  taskObject.gates[gateName] = true;
  taskObject.history.push({ at: new Date().toISOString(), gate: gateName, confirmed: true });
  saveTask(workspaceDir, taskObject);
  printResult({ ok: true, action: 'gate', task: taskObject, nextStep: describeNextStep(taskObject) });
}

function handleSet({ values }, workspaceDir) {
  const taskId = resolveTaskId(values, workspaceDir);
  const taskObject = loadTask(workspaceDir, taskId);
  const fieldName = values.get('_field');
  if (fieldName === 'verifyLevel') {
    const levelValue = String(values.get('_value') || '').toUpperCase();
    if (!VERIFY_LEVEL_LIST.includes(levelValue)) {
      fail('验收等级只能是 L0、L1、L2', { code: 'UNKNOWN_VERIFY_LEVEL' });
    }
    taskObject.verifyLevel = levelValue;
  } else if (fieldName === 'bugSeverity') {
    if ((taskObject.taskType || 'requirement') !== 'bug') {
      fail('只有 bug 任务可以设置缺陷等级', { code: 'SEVERITY_REQUIRES_BUG_TASK' });
    }
    const severityValue = String(values.get('_value') || '').trim();
    if (!BUG_SEVERITY_LIST.includes(severityValue)) {
      fail(`缺陷等级只能是：${BUG_SEVERITY_LIST.join('、')}`, {
        code: 'UNKNOWN_BUG_SEVERITY',
        bugSeverityList: BUG_SEVERITY_LIST,
      });
    }
    taskObject.bugSeverity = severityValue;
  } else if (fieldName === 'repos') {
    taskObject.repos = readJsonFile(path.resolve(values.get('_value')), []);
  } else {
    fail('只能设置 verifyLevel、bugSeverity 或 repos', { code: 'UNKNOWN_FIELD' });
  }
  saveTask(workspaceDir, taskObject);
  printResult({ ok: true, action: 'set', field: fieldName, task: taskObject });
}

/**
 * 在需求任务上开一个缺陷修复轮次：需求任务的阶段和 G1/G2 都不动，轮次单独记状态。
 * 同一需求再次出缺陷时用它，不要新建任务；--from 用于吸收之前建的独立 bug 任务。
 */
function handleFix({ values }, workspaceDir) {
  const taskId = resolveTaskId(values, workspaceDir);
  const taskObject = loadTask(workspaceDir, taskId);
  if ((taskObject.taskType || 'requirement') === 'bug') {
    fail('缺陷任务本身不用开轮次，用 fix-status / fix-close 更新它自己的状态', {
      code: 'FIX_REQUIRES_REQUIREMENT_TASK',
      taskId,
    });
  }
  const severityValue = String(values.get('severity') || '').trim();
  if (severityValue && !BUG_SEVERITY_LIST.includes(severityValue)) {
    fail(`缺陷等级只能是：${BUG_SEVERITY_LIST.join('、')}`, {
      code: 'UNKNOWN_BUG_SEVERITY',
      bugSeverityList: BUG_SEVERITY_LIST,
    });
  }
  const sourceTaskId = values.get('from') ? String(values.get('from')).trim() : '';
  if (sourceTaskId && !fs.existsSync(taskDirectoryPath(workspaceDir, sourceTaskId))) {
    fail(`要归并的任务不存在：${sourceTaskId}`, { code: 'SOURCE_TASK_NOT_FOUND', sourceTaskId });
  }
  const now = new Date().toISOString();
  const roundList = buildRoundList(taskObject);
  const openBugRound = findOpenBugRound(roundList);
  if (openBugRound) {
    openBugRound.severity = maxBugSeverity(openBugRound.severity, severityValue);
    taskObject.roundList = roundList;
    taskObject.bugSeverity = maxBugSeverity(taskObject.bugSeverity, severityValue);
    const roundFilePath = ensureBugRoundFile(workspaceDir, taskObject, openBugRound);
    const selfTestFilePath = ensureSelfTestFile(taskDirectoryPath(workspaceDir, taskId));
    saveTask(workspaceDir, taskObject);
    markLastTask(workspaceDir, taskId);
    printResult({
      ok: true,
      action: 'fix',
      reusedOpenRound: true,
      taskDirectory: taskDirectoryPath(workspaceDir, taskId),
      roundFilePath,
      selfTestFilePath,
      round: openBugRound,
      roundSummary: buildRoundSummary(taskObject),
      mergedFrom: sourceTaskId || null,
      task: taskObject,
      nextStep: describeNextStep(taskObject),
    });
    return;
  }
  const nextFixRound = roundList.filter((item) => item.type === 'bug').length + 1;
  const activeRound = {
    round: roundList.length + 1,
    fixRound: nextFixRound,
    type: 'bug',
    status: 'locating',
    severity: severityValue || null,
    note: values.get('note') || null,
    startedAt: now,
    finishedAt: null,
  };
  roundList.push(activeRound);
  taskObject.roundList = roundList;
  taskObject.bugSeverity = maxBugSeverity(taskObject.bugSeverity, severityValue);
  taskObject.history.push({
    at: now,
    note: `round ${activeRound.round}: 缺陷修复开始${sourceTaskId ? `（合并 ${sourceTaskId}）` : ''}`,
  });
  if (sourceTaskId) {
    const sourceTaskObject = loadTask(workspaceDir, sourceTaskId);
    sourceTaskObject.mergedInto = taskId;
    sourceTaskObject.history.push({ at: now, note: `merged into ${taskId}` });
    saveTask(workspaceDir, sourceTaskObject);
  }
  const roundFilePath = ensureBugRoundFile(workspaceDir, taskObject, activeRound);
  const selfTestFilePath = ensureSelfTestFile(taskDirectoryPath(workspaceDir, taskId));
  saveTask(workspaceDir, taskObject);
  markLastTask(workspaceDir, taskId);
  printResult({
    ok: true,
    action: 'fix',
    taskDirectory: taskDirectoryPath(workspaceDir, taskId),
    roundFilePath,
    selfTestFilePath,
    round: activeRound,
    roundSummary: buildRoundSummary(taskObject),
    mergedFrom: sourceTaskId || null,
    task: taskObject,
    nextStep: describeNextStep(taskObject),
  });
}

/** 更新当前缺陷轮次的状态：定位中 / 修复中 / 验证中 / 待用户确认 */
function handleFixStatus({ values }, workspaceDir) {
  const taskId = resolveTaskId(values, workspaceDir);
  const taskObject = loadTask(workspaceDir, taskId);
  const statusValue = String(values.get('_status') || '').trim();
  if (!BUG_ROUND_STATUS_LIST.includes(statusValue) || statusValue === 'done') {
    fail('轮次状态只能是 locating、fixing、verifying、awaiting-confirm；完成用 fix-close', {
      code: 'UNKNOWN_BUG_ROUND_STATUS',
      bugRoundStatusList: BUG_ROUND_STATUS_LIST.filter((statusItem) => statusItem !== 'done'),
    });
  }
  const roundList = buildRoundList(taskObject);
  const openRound = findOpenBugRound(roundList);
  if (!openRound) {
    fail('当前没有进行中的缺陷轮次', { code: 'NO_OPEN_BUG_ROUND', taskId });
  }
  openRound.status = statusValue;
  taskObject.roundList = roundList;
  saveTask(workspaceDir, taskObject);
  printResult({
    ok: true,
    action: 'fix-status',
    round: openRound,
    roundSummary: buildRoundSummary(taskObject),
    nextStep: describeNextStep(taskObject),
  });
}

/** 用户确认后关闭当前缺陷轮次；需求任务的阶段不变，独立缺陷任务置为完成 */
function handleFixClose({ values, flags }, workspaceDir) {
  const taskId = resolveTaskId(values, workspaceDir);
  const taskObject = loadTask(workspaceDir, taskId);
  if (!flags.has('confirm')) {
    fail('关闭轮次需要用户确认，加 --confirm', { code: 'CONFIRM_REQUIRED' });
  }
  const closedRound = closeOpenBugRound(taskObject, values.get('note') || null);
  if (!closedRound) {
    fail('当前没有进行中的缺陷轮次', { code: 'NO_OPEN_BUG_ROUND', taskId });
  }
  taskObject.history.push({ at: new Date().toISOString(), note: `round ${closedRound.round} closed: 用户确认` });
  saveTask(workspaceDir, taskObject);
  printResult({
    ok: true,
    action: 'fix-close',
    round: closedRound,
    roundSummary: buildRoundSummary(taskObject),
    task: taskObject,
    nextStep: describeNextStep(taskObject),
  });
}

/** 查同一平台需求下已有的任务：建任务前先查，避免同需求出现两个任务 */
async function handleFind({ values }, workspaceDir) {
  const requirementQuery = values.get('requirement');
  if (!requirementQuery) {
    fail('请用 --requirement 提供需求名或平台任务ID', { code: 'REQUIREMENT_REQUIRED' });
  }
  let platformTaskList;
  try {
    platformTaskList = await fetchPlatformTaskList();
  } catch (error) {
    fail(`平台未启动或无法连接：${error.message}`, { code: 'PLATFORM_UNREACHABLE' });
  }
  const candidateList = matchPlatformTask(platformTaskList, requirementQuery);
  if (candidateList.length === 0) {
    printResult({ ok: true, action: 'find', found: false, reason: 'NOT_FOUND', taskList: [] });
    return;
  }
  if (candidateList.length > 1) {
    printResult({
      ok: true,
      action: 'find',
      found: false,
      reason: 'MULTIPLE_MATCH',
      candidateList: candidateList.map((taskItem) => ({
        taskId: taskItem.id,
        requirementName: taskItem.requirementName,
        branchName: taskItem.branchName,
      })),
      taskList: [],
    });
    return;
  }
  const requirementTaskId = candidateList[0].id;
  printResult({
    ok: true,
    action: 'find',
    found: true,
    requirementTaskId,
    requirementName: candidateList[0].requirementName,
    taskList: findTasksWithRequirement(workspaceDir, requirementTaskId),
  });
}

async function handleRefresh({ values }, workspaceDir) {
  const taskId = resolveTaskId(values, workspaceDir);
  const taskObject = loadTask(workspaceDir, taskId);
  if (!taskObject.requirement || !taskObject.requirement.taskId) {
    fail('该任务没有关联平台需求，无法刷新', { code: 'NO_REQUIREMENT_LINK' });
  }
  let platformTaskList;
  try {
    platformTaskList = await fetchPlatformTaskList();
  } catch (error) {
    fail(`平台未启动或无法连接：${error.message}`, { code: 'PLATFORM_UNREACHABLE' });
  }
  const matchedTask = platformTaskList.find(
    (taskItem) => String(taskItem.id) === String(taskObject.requirement.taskId)
  );
  if (!matchedTask) {
    fail('平台上已找不到该需求；任务里已有的快照仍然保留，可以继续使用', {
      code: 'REQUIREMENT_DELETED',
      keptSnapshot: taskObject.requirement,
    });
  }
  taskObject.requirement = buildRequirementSnapshot(matchedTask);
  taskObject.repos = buildRepoListFromSnapshot(taskObject.requirement);
  saveTask(workspaceDir, taskObject);
  printResult({ ok: true, action: 'refresh', task: taskObject });
}

/** 给已存在的任务关联或更换平台需求（用于建任务时匹配到多个、或当时平台未启动的情况） */
async function handleLink({ values }, workspaceDir) {
  const taskId = resolveTaskId(values, workspaceDir);
  const requirementQuery = values.get('requirement');
  if (!requirementQuery) fail('请用 --requirement 提供需求名或平台任务ID', { code: 'REQUIREMENT_REQUIRED' });
  const taskObject = loadTask(workspaceDir, taskId);
  const linkResult = await attachRequirement(taskObject, requirementQuery);
  if (!linkResult.linked) {
    fail(linkResult.message, { code: linkResult.reason, candidateList: linkResult.candidateList || [] });
  }
  saveTask(workspaceDir, taskObject);
  markLastTask(workspaceDir, taskId);
  printResult({ ok: true, action: 'link', task: taskObject });
}

function normalizePathForMatch(directoryPath) {
  return String(directoryPath || '')
    .trim()
    .replace(/[\\/]+$/, '')
    .replace(/\//g, '\\')
    .toLowerCase();
}

/** 根据当前工作目录反查关联的 flowkit 任务（匹配 worktreePath 或其共同父目录） */
function findTaskByWorkingDirectory(workspaceDir, cwdPath) {
  const normalizedCwd = normalizePathForMatch(cwdPath);
  if (!normalizedCwd) return null;
  const candidateList = [];
  for (const taskObject of collectTaskObjectList(workspaceDir)) {
    const pathSet = new Set();
    for (const repoItem of taskObject.repos || []) {
      if (repoItem.worktreePath) {
        pathSet.add(normalizePathForMatch(repoItem.worktreePath));
        pathSet.add(normalizePathForMatch(path.dirname(repoItem.worktreePath)));
      }
    }
    const projectList = taskObject.requirement && Array.isArray(taskObject.requirement.projectList)
      ? taskObject.requirement.projectList
      : [];
    for (const projectItem of projectList) {
      if (projectItem.worktreePath) {
        pathSet.add(normalizePathForMatch(projectItem.worktreePath));
        pathSet.add(normalizePathForMatch(path.dirname(projectItem.worktreePath)));
      }
    }
    const matched = Array.from(pathSet).some(
      (knownPath) =>
        knownPath &&
        (normalizedCwd === knownPath ||
          normalizedCwd.startsWith(`${knownPath}\\`) ||
          knownPath.startsWith(`${normalizedCwd}\\`))
    );
    if (matched) candidateList.push(taskObject);
  }
  if (candidateList.length === 0) return null;
  candidateList.sort((firstTask, secondTask) =>
    String(firstTask.updatedAt || '') < String(secondTask.updatedAt || '') ? 1 : -1
  );
  return candidateList[0];
}

/** 提取 Markdown 文件中某个二级标题小节的正文（截断避免过长） */
function extractMarkdownSection(filePath, headingTitle, maxChars = 1500) {
  if (!fs.existsSync(filePath)) return '';
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  let capturing = false;
  const capturedLines = [];
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (capturing) break;
      if (line.replace(/^##\s+/, '').trim() === headingTitle) {
        capturing = true;
      }
      continue;
    }
    if (capturing) capturedLines.push(line);
  }
  const text = capturedLines.join('\n').trim();
  if (!text) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…（已截断，完整内容见源文件）` : text;
}

/** 生成跨会话 / 跨 CLI 的精简交接摘要，避免新会话一上来吞几千行历史文档 */
function handleHandoff({ values, flags }, workspaceDir) {
  let taskId = values.get('_taskId');
  const cwdPath = values.get('cwd');
  if (!taskId && cwdPath) {
    const matchedTask = findTaskByWorkingDirectory(workspaceDir, cwdPath);
    if (!matchedTask) {
      fail(`未能按目录匹配到 flowkit 任务：${cwdPath}`, { code: 'TASK_NOT_FOUND_FOR_CWD', cwd: cwdPath });
    }
    taskId = matchedTask.id;
  }
  if (!taskId) {
    taskId = resolveTaskId(values, workspaceDir);
  }
  const taskObject = loadTask(workspaceDir, taskId);
  const taskDirectory = taskDirectoryPath(workspaceDir, taskId);
  const files = buildTaskFilePathMap(taskDirectory);
  const roundSummary = buildRoundSummary(taskObject);
  const nextStep = describeNextStep(taskObject);
  const knowledgeDir = ensureKnowledgeDirectory(workspaceDir);

  const clarifications = extractMarkdownSection(files.input, '需求澄清结论', 1400);
  const handoffNote = fs.existsSync(files.handoff)
    ? fs.readFileSync(files.handoff, 'utf8').trim().slice(0, 2000)
    : '';
  const selfTestObject = readJsonFile(files.selfTest);
  const selfTestSummary = selfTestObject
    ? {
        safetyNotes: Array.isArray(selfTestObject.safetyNotes) ? selfTestObject.safetyNotes : [],
        prerequisites: Array.isArray(selfTestObject.prerequisites) ? selfTestObject.prerequisites : [],
        entries: Array.isArray(selfTestObject.entries)
          ? selfTestObject.entries.slice(0, 6).map((item) => ({
              label: item.label || '',
              env: item.env || '',
              url: item.url || '',
              navPath: item.navPath || '',
            }))
          : [],
      }
    : null;

  const latestRoundFilePath = (() => {
    if (roundSummary.currentRoundType !== 'bug') return null;
    const preferredPath = path.join(
      taskDirectory,
      buildBugRoundFileName(roundSummary.currentBugRound || roundSummary.currentRound)
    );
    if (fs.existsSync(preferredPath)) return preferredPath;
    return path.join(taskDirectory, buildBugRoundFileName(roundSummary.currentRound));
  })();

  const promptLines = [
    `# flowkit 任务接力上下文：${taskObject.title || taskId}`,
    '',
    `- 任务 ID：\`${taskId}\`（类型：${taskObject.taskType || 'requirement'}，当前阶段：${PHASE_LABEL_MAP[taskObject.phase] || taskObject.phase}，验收等级：${taskObject.verifyLevel || '未定'}）`,
    `- 轮次：${roundSummary.currentRoundType === 'bug' ? `缺陷修复第 ${roundSummary.currentBugRound || 1} 轮（${roundSummary.currentRoundStatusLabel || roundSummary.currentRoundStatus}，任务总第 ${roundSummary.currentRound} 轮）` : `第 ${roundSummary.currentRound} 轮（需求开发）`}，共 ${roundSummary.roundCount} 轮`,
    `- Gate：G1 方案确认=${taskObject.gates?.g1 ? '已确认' : '未确认'}，G2 验收确认=${taskObject.gates?.g2 ? '已确认' : '未确认'}`,
  ];
  if (taskObject.requirement) {
    promptLines.push(
      `- 关联平台需求：${taskObject.requirement.requirementName}（ID: \`${taskObject.requirement.taskId}\`，分支：\`${taskObject.requirement.branchName || ''}\`）`
    );
  }
  if ((taskObject.repos || []).length > 0) {
    promptLines.push(
      `- 涉及项目：${taskObject.repos.map((repo) => `${repo.name}（${repo.worktreePath || repo.mainRepoPath}）`).join('；')}`
    );
  }
  if (clarifications) {
    promptLines.push('', '## 需求澄清结论（摘要）', clarifications);
  }
  if (handoffNote) {
    promptLines.push('', '## 上一会话临场交接笔记（handoff.md）', handoffNote);
  }
  if (selfTestSummary && (selfTestSummary.safetyNotes.length > 0 || selfTestSummary.entries.length > 0)) {
    promptLines.push('', '## 自测入口与安全约定');
    for (const note of selfTestSummary.safetyNotes) promptLines.push(`- [红线] ${note}`);
    for (const entry of selfTestSummary.entries) {
      promptLines.push(`- ${entry.label}${entry.env ? `（${entry.env}）` : ''}：${entry.url}`);
    }
  }
  promptLines.push(
    '',
    '## 详细文档路径（按需读取，不必一次全读）',
    `- 任务目录：\`${taskDirectory}\``,
    `- 状态脚本：\`${path.join(pluginRootDirectory, 'scripts', 'flowkit.mjs')}\``,
    `- 知识库：\`${knowledgeDir}\``,
    `- 输入：\`${files.input}\``,
    `- 方案：\`${files.plan}\``,
    `- 用例与结果：\`${files.cases}\``,
    `- 自测信息：\`${files.selfTest}\``,
    ...(latestRoundFilePath && fs.existsSync(latestRoundFilePath)
      ? [`- 当前修复轮次：\`${latestRoundFilePath}\``]
      : []),
    '',
    '请先基于以上精简上下文继续工作，只在需要核对细节时按路径读取对应文件；遵守 flowkit 门控与不擅自 git 提交/推送的规则。'
  );
  const promptText = promptLines.join('\n');

  if (flags.has('markdown')) {
    console.log(promptText);
    return;
  }

  printResult({
    ok: true,
    action: 'handoff',
    taskId,
    title: taskObject.title || '',
    taskType: taskObject.taskType || 'requirement',
    phase: taskObject.phase,
    phaseLabel: PHASE_LABEL_MAP[taskObject.phase],
    verifyLevel: taskObject.verifyLevel || null,
    gates: taskObject.gates || { g1: false, g2: false },
    roundSummary,
    nextStep,
    requirement: taskObject.requirement || null,
    repos: taskObject.repos || [],
    taskDirectory,
    knowledgeDir,
    files,
    latestRoundFile: latestRoundFilePath && fs.existsSync(latestRoundFilePath) ? latestRoundFilePath : null,
    hasHandoffNote: Boolean(handoffNote),
    selfTestSummary,
    promptText,
  });
}

async function main() {
  const [commandName, ...restArgumentList] = process.argv.slice(2);
  const argumentObject = parseArguments(restArgumentList);
  if (commandName === 'init') {
    await handleInit(argumentObject);
    return;
  }
  const workspaceDir = requireWorkspace();
  const positionalList = argumentObject.positionalList;
  argumentObject.values.set('_taskId', positionalList[0]);
  if (commandName === 'create') {
    argumentObject.values.set('_title', argumentObject.values.get('title'));
    if (!argumentObject.values.get('_title')) fail('请用 --title 提供任务标题', { code: 'TITLE_REQUIRED' });
    await handleCreate(argumentObject, workspaceDir);
  } else if (commandName === 'link') {
    await handleLink(argumentObject, workspaceDir);
  } else if (commandName === 'status') {
    handleStatus(argumentObject, workspaceDir);
  } else if (commandName === 'list') {
    handleList(argumentObject, workspaceDir);
  } else if (commandName === 'advance') {
    handleAdvance(argumentObject, workspaceDir);
  } else if (commandName === 'gate') {
    argumentObject.values.set('_gate', positionalList[1]);
    handleGate(argumentObject, workspaceDir);
  } else if (commandName === 'set') {
    argumentObject.values.set('_field', positionalList[1]);
    argumentObject.values.set('_value', argumentObject.values.get('file') || positionalList[2]);
    handleSet(argumentObject, workspaceDir);
  } else if (commandName === 'fix') {
    handleFix(argumentObject, workspaceDir);
  } else if (commandName === 'fix-status') {
    argumentObject.values.set('_status', positionalList[1]);
    handleFixStatus(argumentObject, workspaceDir);
  } else if (commandName === 'fix-close') {
    handleFixClose(argumentObject, workspaceDir);
  } else if (commandName === 'find') {
    await handleFind(argumentObject, workspaceDir);
  } else if (commandName === 'refresh') {
    await handleRefresh(argumentObject, workspaceDir);
  } else if (commandName === 'handoff') {
    handleHandoff(argumentObject, workspaceDir);
  } else {
    fail(`未知命令：${commandName || '(空)'}`, {
      code: 'UNKNOWN_COMMAND',
      usage: [
        'init [--dir <目录>] [--force]',
        'create <任务ID> --title "<标题>" [--type requirement|bug] [--severity <等级>] [--requirement <需求名或任务ID>] [--repos <json文件>] [--standalone]',
        'link <任务ID> --requirement <需求名或任务ID>',
        'find --requirement <需求名或任务ID>',
        'fix <任务ID> [--severity <等级>] [--from <源任务ID>] [--note "<说明>"]',
        'fix-status <任务ID> <locating|fixing|verifying|awaiting-confirm>',
        'fix-close <任务ID> --confirm [--note "<说明>"]',
        'handoff [<任务ID>] [--cwd <目录>] [--markdown]',
        'status [<任务ID>]',
        'list',
        'advance <任务ID> [--to <阶段>]',
        'gate <任务ID> <g1|g2> --confirm',
        'set <任务ID> verifyLevel <L0|L1|L2>',
        'set <任务ID> bugSeverity <致命|严重|一般|轻微>',
        'set <任务ID> repos <json文件>',
        'refresh <任务ID>',
      ],
    });
  }
}

main().catch((error) => {
  fail(error && error.message ? error.message : String(error));
});

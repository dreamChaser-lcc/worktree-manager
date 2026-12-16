import Router from '@koa/router';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NotFoundError, ValidationError } from '../core/errors.js';
import { openDirectoryInEditor } from '../core/editor-opener.js';
import { persistenceManager } from '../storage/persistence-manager.js';

/** 单个文档超过这个字节数就不返回内容，避免把大文件整个塞给浏览器 */
const FLOWKIT_DOCUMENT_MAX_BYTE_COUNT = 2 * 1024 * 1024;
/** 单个图片附件超过这个字节数就不返回内容 */
const FLOWKIT_ASSET_MAX_BYTE_COUNT = 10 * 1024 * 1024;
/** 允许通过 /api/flowkit/asset 读取的图片扩展名与 MIME 类型 */
const FLOWKIT_ASSET_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon'
};
/** 标准任务文档：决定页签的先后顺序和显示名；任务目录里的其他文件会排在它们后面 */
const FLOWKIT_TASK_DOCUMENT_LIST = [
  { key: 'input', fileName: 'input.md', label: '输入' },
  { key: 'plan', fileName: 'plan.md', label: '方案' },
  { key: 'apidoc', fileName: 'apidoc.md', label: '接口文档', optional: true },
  { key: 'cases', fileName: '测试用例与自测结果.md', label: '测试用例与自测结果' },
  { key: 'selfTest', fileName: 'self-test.json', label: '自测信息' },
  { key: 'verification', fileName: 'verification.md', label: '自检记录' },
  { key: 'knowledgeDraft', fileName: 'knowledge-draft.md', label: '知识库候选' }
];
/** 进入这些阶段（或缺陷轮次进入验证/待确认/已完成）时，若存在 self-test.json，把「自测信息」置顶 */
const FLOWKIT_SELF_TEST_PRIORITY_PHASE_SET = new Set(['P5-verify', 'P6-wrapup', 'done']);
const FLOWKIT_SELF_TEST_PRIORITY_ROUND_STATUS_SET = new Set(['verifying', 'awaiting-confirm', 'done']);
const FLOWKIT_TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** flowkit 的位置指针，与 flowkit 的 flowkit.mjs 用同一个环境变量，便于测试覆盖 */
function flowkitConfigFilePath() {
  return process.env.FLOWKIT_CONFIG || path.join(os.homedir(), '.flowkit', 'config.json');
}

/** 读位置指针得到任务目录；没有指针或内容不合法时返回 null */
function readFlowkitWorkspaceDirectory() {
  try {
    const configText = fs.readFileSync(flowkitConfigFilePath(), 'utf8');
    const configObject = JSON.parse(configText);
    if (typeof configObject.workspaceDir !== 'string' || !configObject.workspaceDir.trim()) {
      return null;
    }
    return path.isAbsolute(configObject.workspaceDir) ? path.resolve(configObject.workspaceDir) : null;
  } catch {
    return null;
  }
}

/** 取任务目录的真实路径（解析符号链接后），目录不存在时给出明确的错误 */
function ensureFlowkitWorkspaceDirectory() {
  const workspaceDirectory = readFlowkitWorkspaceDirectory();
  if (!workspaceDirectory) {
    throw new NotFoundError('flowkit 还没有初始化，先运行 /fk-start', {
      details: { code: 'FLOWKIT_NOT_INITIALIZED' }
    });
  }
  if (!fs.existsSync(workspaceDirectory)) {
    throw new NotFoundError(`flowkit 任务目录不存在：${workspaceDirectory}`, {
      details: { code: 'FLOWKIT_WORKSPACE_MISSING' }
    });
  }
  return fs.realpathSync(workspaceDirectory);
}

/** 把相对路径解析到任务目录内；越界（../、绝对路径）直接拒绝 */
function resolveWorkspacePath(workspaceDirectory, relativePath) {
  const relativeText = String(relativePath || '').trim();
  if (!relativeText) {
    throw new ValidationError('缺少文件路径', { details: { code: 'FLOWKIT_PATH_REQUIRED' } });
  }
  const resolvedTargetPath = path.resolve(workspaceDirectory, relativeText.replace(/\\/g, '/'));
  const workspacePrefix = workspaceDirectory.endsWith(path.sep)
    ? workspaceDirectory
    : `${workspaceDirectory}${path.sep}`;
  if (!resolvedTargetPath.startsWith(workspacePrefix)) {
    throw new ValidationError('只能访问 flowkit 任务目录里的文件', {
      details: { code: 'FLOWKIT_PATH_OUT_OF_WORKSPACE', path: relativeText }
    });
  }
  return resolvedTargetPath;
}

/** 解析符号链接后再校验一次，防止目录内的链接指向外面；解析失败一律拒绝 */
function resolveRealWorkspacePath(workspaceDirectory, targetPath) {
  let realTargetPath;
  try {
    realTargetPath = fs.realpathSync(targetPath);
  } catch {
    throw new ValidationError('目标文件解析失败，已拒绝访问', {
      details: { code: 'FLOWKIT_PATH_UNRESOLVABLE', path: targetPath }
    });
  }
  const workspacePrefix = workspaceDirectory.endsWith(path.sep)
    ? workspaceDirectory
    : `${workspaceDirectory}${path.sep}`;
  if (!realTargetPath.startsWith(workspacePrefix)) {
    throw new ValidationError('目标文件解析后不在 flowkit 任务目录内', {
      details: { code: 'FLOWKIT_SYMLINK_OUT_OF_WORKSPACE' }
    });
  }
  return realTargetPath;
}

function readTaskSummary(workspaceDirectory, taskId) {
  const taskJsonPath = path.join(workspaceDirectory, 'tasks', taskId, 'task.json');
  try {
    const taskObject = JSON.parse(fs.readFileSync(taskJsonPath, 'utf8'));
    const taskType = taskObject.taskType || 'requirement';
    const roundList =
      Array.isArray(taskObject.roundList) && taskObject.roundList.length > 0
        ? taskObject.roundList
        : [
            {
              round: 1,
              type: taskType,
              status: taskObject.phase === 'done' ? 'done' : undefined,
              finishedAt: taskObject.phase === 'done' ? taskObject.updatedAt || null : null
            }
          ];
    const currentRoundItem = roundList[roundList.length - 1];
    const bugRoundStatusLabelMap = {
      locating: '定位中',
      fixing: '修复中',
      verifying: '验证中',
      'awaiting-confirm': '待确认',
      done: '已完成'
    };
    const currentRoundStatus =
      currentRoundItem.type === 'bug'
        ? currentRoundItem.status || (currentRoundItem.finishedAt ? 'done' : 'locating')
        : null;
    return {
      id: typeof taskObject.id === 'string' ? taskObject.id : taskId,
      title: taskObject.title || '',
      taskType,
      bugSeverity: taskObject.bugSeverity || null,
      phase: taskObject.phase || '',
      verifyLevel: taskObject.verifyLevel || null,
      gates: taskObject.gates || { g1: false, g2: false },
      roundCount: roundList.length,
      bugRoundCount: roundList.filter((roundItem) => roundItem.type === 'bug').length,
      currentRound: currentRoundItem.round,
      currentRoundType: currentRoundItem.type || taskType,
      currentRoundStatus,
      currentRoundStatusLabel: currentRoundStatus ? bugRoundStatusLabelMap[currentRoundStatus] || null : null,
      updatedAt: taskObject.updatedAt || taskObject.createdAt || ''
    };
  } catch {
    return null;
  }
}

/** 任务列表：按最后更新时间倒序；坏掉的任务文件夹跳过，不影响整页 */
function readFlowkitTaskList(workspaceDirectory) {
  const tasksDirectory = path.join(workspaceDirectory, 'tasks');
  if (!fs.existsSync(tasksDirectory)) {
    return [];
  }
  const taskList = [];
  for (const entry of fs.readdirSync(tasksDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !FLOWKIT_TASK_ID_PATTERN.test(entry.name)) continue;
    const summary = readTaskSummary(workspaceDirectory, entry.name);
    if (summary) taskList.push(summary);
  }
  taskList.sort((firstTask, secondTask) => (firstTask.updatedAt < secondTask.updatedAt ? 1 : -1));
  return taskList;
}

/** 知识库概况：画像文件、经验类别；具体内容按需再读 */
function readFlowkitKnowledgeSummary(workspaceDirectory) {
  const knowledgeDirectory = path.join(workspaceDirectory, 'knowledge');
  const profileDirectory = path.join(knowledgeDirectory, 'profiles');
  const lessonDirectory = path.join(knowledgeDirectory, 'lessons');
  const profileNameList = fs.existsSync(profileDirectory)
    ? fs
        .readdirSync(profileDirectory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => entry.name.replace(/\.md$/, ''))
    : [];
  const lessonCategoryList = fs.existsSync(lessonDirectory)
    ? fs
        .readdirSync(lessonDirectory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
        .map((entry) => entry.name.replace(/\.md$/, ''))
    : [];
  return {
    exists: fs.existsSync(knowledgeDirectory),
    indexFile: fs.existsSync(path.join(knowledgeDirectory, 'INDEX.md')) ? 'knowledge/INDEX.md' : null,
    profileNameList,
    lessonCategoryList
  };
}

function shouldPromoteSelfTestDocument(taskSummary) {
  if (!taskSummary) return false;
  if (FLOWKIT_SELF_TEST_PRIORITY_PHASE_SET.has(taskSummary.phase)) return true;
  if (
    taskSummary.currentRoundType === 'bug' &&
    FLOWKIT_SELF_TEST_PRIORITY_ROUND_STATUS_SET.has(taskSummary.currentRoundStatus)
  ) {
    return true;
  }
  return false;
}

/**
 * 任务详情页的文档清单：标准文档按固定顺序在前（缺失的也保留，页签置灰提示缺什么），
 * 任务目录里其余的文件（接口文档副本、task.json 等）按文件名排在后面，全部可读。
 * 优先级置顶规则：
 * - 任务进入验收/沉淀/已完成（或缺陷轮次进入验证/待确认/已完成）且存在 self-test.json 时，把“自测信息”排第一位；
 * - 否则任务已完成时把“测试用例与自测结果”排第一位。
 */
function buildFlowkitTaskDocumentList(taskDirectory, taskId, taskSummary) {
  const standardDocumentList = FLOWKIT_TASK_DOCUMENT_LIST.map((documentItem) => {
    const documentPath = path.join(taskDirectory, documentItem.fileName);
    const documentExists = fs.existsSync(documentPath);
    return {
      ...documentItem,
      relativePath: `tasks/${taskId}/${documentItem.fileName}`,
      exists: documentExists,
      sizeByteCount: documentExists ? fs.statSync(documentPath).size : 0
    };
  }).filter((documentItem) => !documentItem.optional || documentItem.exists);
  const standardFileNameSet = new Set(FLOWKIT_TASK_DOCUMENT_LIST.map((documentItem) => documentItem.fileName));
  const extraFileNameList = fs
    .readdirSync(taskDirectory, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isFile() || standardFileNameSet.has(entry.name)) return false;
      const ext = path.extname(entry.name).toLowerCase();
      return !FLOWKIT_ASSET_MIME_MAP[ext];
    })
    .map((entry) => entry.name)
    .sort((firstName, secondName) => firstName.localeCompare(secondName, 'zh-Hans'));
  const extraDocumentList = extraFileNameList.map((fileName) => ({
    key: `file:${fileName}`,
    fileName,
    label: fileName,
    relativePath: `tasks/${taskId}/${fileName}`,
    exists: true,
    sizeByteCount: fs.statSync(path.join(taskDirectory, fileName)).size
  }));
  const documentList = [...standardDocumentList, ...extraDocumentList];
  const selfTestDocumentIndex = documentList.findIndex((documentItem) => documentItem.key === 'selfTest');
  const hasSelfTestDocument = selfTestDocumentIndex >= 0 && documentList[selfTestDocumentIndex].exists;
  if (shouldPromoteSelfTestDocument(taskSummary) && hasSelfTestDocument) {
    if (selfTestDocumentIndex > 0) {
      const [selfTestDocumentItem] = documentList.splice(selfTestDocumentIndex, 1);
      documentList.unshift(selfTestDocumentItem);
    }
    return documentList;
  }
  if (taskSummary && taskSummary.phase === 'done') {
    const casesDocumentIndex = documentList.findIndex((documentItem) => documentItem.key === 'cases');
    if (casesDocumentIndex > 0) {
      const [casesDocumentItem] = documentList.splice(casesDocumentIndex, 1);
      documentList.unshift(casesDocumentItem);
    }
  }
  return documentList;
}

/**
 * flowkit 文档路由：给平台的“需求文档”页读任务记录和知识库。
 * 读取接口只有 GET；唯一的写操作是“在编辑器中打开”，只接受任务目录里的文件。
 */
export function registerFlowkitDocsRoutes(router) {
  router.get('/api/flowkit/overview', async (context) => {
    let workspaceDirectory;
    try {
      workspaceDirectory = ensureFlowkitWorkspaceDirectory();
    } catch (workspaceError) {
      if (workspaceError instanceof NotFoundError) {
        context.body = { initialized: false, reason: workspaceError.details?.code || null };
        return;
      }
      throw workspaceError;
    }
    context.body = {
      initialized: true,
      workspaceDir: workspaceDirectory,
      taskList: readFlowkitTaskList(workspaceDirectory),
      knowledge: readFlowkitKnowledgeSummary(workspaceDirectory)
    };
  });

  router.get('/api/flowkit/tasks/:taskId', async (context) => {
    const taskId = context.params.taskId;
    if (!FLOWKIT_TASK_ID_PATTERN.test(taskId)) {
      throw new ValidationError('任务 ID 不合法', { details: { code: 'FLOWKIT_TASK_ID_INVALID', taskId } });
    }
    const workspaceDirectory = ensureFlowkitWorkspaceDirectory();
    const taskDirectory = resolveWorkspacePath(workspaceDirectory, path.join('tasks', taskId));
    if (!fs.existsSync(taskDirectory)) {
      throw new NotFoundError(`任务不存在：${taskId}`, { details: { code: 'FLOWKIT_TASK_NOT_FOUND', taskId } });
    }
    const taskSummary = readTaskSummary(workspaceDirectory, taskId);
    if (!taskSummary) {
      throw new NotFoundError(`任务的状态文件读不出来：${taskId}`, {
        details: { code: 'FLOWKIT_TASK_STATE_BROKEN', taskId }
      });
    }
    const documentList = buildFlowkitTaskDocumentList(taskDirectory, taskId, taskSummary);
    context.body = { task: taskSummary, documentList };
  });

  router.get('/api/flowkit/file', async (context) => {
    const workspaceDirectory = ensureFlowkitWorkspaceDirectory();
    const targetPath = resolveWorkspacePath(workspaceDirectory, context.query.path);
    // 用 lstat 判断存在：它不跟随符号链接，链接指向目录外时仍能被下面的真实路径校验拦下
    let targetStat;
    try {
      targetStat = fs.lstatSync(targetPath);
    } catch {
      throw new NotFoundError('文件不存在', { details: { code: 'FLOWKIT_FILE_NOT_FOUND', path: context.query.path } });
    }
    const realTargetPath = resolveRealWorkspacePath(workspaceDirectory, targetPath);
    const realFileStat = fs.statSync(realTargetPath);
    if (!realFileStat.isFile()) {
      throw new ValidationError('只能读取文件，不能读取目录', {
        details: { code: 'FLOWKIT_PATH_IS_DIRECTORY', path: context.query.path }
      });
    }
    if (realFileStat.size > FLOWKIT_DOCUMENT_MAX_BYTE_COUNT) {
      throw new ValidationError('文件超过 2 MB，不在页面里展示', {
        details: { code: 'FLOWKIT_FILE_TOO_LARGE', path: context.query.path, sizeByteCount: realFileStat.size }
      });
    }
    context.body = {
      path: context.query.path,
      content: fs.readFileSync(realTargetPath, 'utf8')
    };
  });

  /** 判断真实文件路径是否落在受控白名单目录内（Windows 忽略大小写） */
  function isRealPathWithinDirectory(realTargetPath, allowedDirectoryPath) {
    if (!allowedDirectoryPath || typeof allowedDirectoryPath !== 'string') return false;
    let realAllowedDir;
    try {
      realAllowedDir = fs.realpathSync(allowedDirectoryPath);
    } catch {
      return false;
    }
    const normalizedTarget = process.platform === 'win32' ? realTargetPath.toLowerCase() : realTargetPath;
    const normalizedAllowed = process.platform === 'win32' ? realAllowedDir.toLowerCase() : realAllowedDir;
    const prefix = normalizedAllowed.endsWith(path.sep) ? normalizedAllowed : `${normalizedAllowed}${path.sep}`;
    return normalizedTarget.startsWith(prefix);
  }

  /**
   * 解析受控本机图片路径（仅允许读取图片文件，且真实路径必须落在以下白名单目录之一）：
   * 1. 平台设置的工作区根目录（<workspaces>/<需求名>/.wtm-screenshots/ 等）
   * 2. 任意已登记需求任务关联的项目 worktreePath 及其父目录
   * 3. flowkit 任务目录
   * 4. 历史遗留的用户目录下 ego-shots/（兼容旧轮次记录里的历史截图）
   */
  async function resolveAllowedLocalImagePath(rawLocalPath, flowkitWorkspaceDirectory) {
    if (typeof rawLocalPath !== 'string' || !rawLocalPath.trim()) {
      throw new ValidationError('缺少图片路径参数', { details: { code: 'FLOWKIT_ASSET_PATH_REQUIRED' } });
    }
    let normalizedInput = rawLocalPath.trim();
    if (normalizedInput.startsWith('file:///')) {
      normalizedInput = decodeURIComponent(normalizedInput.slice('file:///'.length));
    }
    if (!path.isAbsolute(normalizedInput)) {
      throw new ValidationError('localPath 必须是绝对路径', {
        details: { code: 'FLOWKIT_ASSET_NOT_ABSOLUTE', path: rawLocalPath }
      });
    }
    const resolvedCandidate = path.resolve(normalizedInput);
    if (!fs.existsSync(resolvedCandidate)) {
      throw new NotFoundError('图片文件不存在', {
        details: { code: 'FLOWKIT_ASSET_NOT_FOUND', path: rawLocalPath }
      });
    }
    let realTargetPath;
    try {
      realTargetPath = fs.realpathSync(resolvedCandidate);
    } catch {
      throw new ValidationError('目标图片路径解析失败', {
        details: { code: 'FLOWKIT_PATH_UNRESOLVABLE', path: rawLocalPath }
      });
    }

    const allowedRoots = [];
    const configuredWorkspaceDir = persistenceManager.getWorkspaceDirectoryPath();
    if (configuredWorkspaceDir) allowedRoots.push(configuredWorkspaceDir);
    if (flowkitWorkspaceDirectory) allowedRoots.push(flowkitWorkspaceDirectory);
    allowedRoots.push(path.join(os.homedir(), 'ego-shots'));

    try {
      const taskList = await persistenceManager.listRequirementTasks({ status: 'all' });
      for (const reqTask of taskList || []) {
        for (const proj of reqTask.projectList || []) {
          if (proj?.worktreePath) {
            allowedRoots.push(proj.worktreePath);
            allowedRoots.push(path.dirname(proj.worktreePath));
          }
        }
      }
    } catch {
      // 需求列表查询失败不阻塞已配置的工作区白名单校验
    }

    const isAllowed = allowedRoots.some((rootDir) => isRealPathWithinDirectory(realTargetPath, rootDir));
    if (!isAllowed) {
      throw new ValidationError('该本机图片不在允许访问的需求工作区或截图白名单目录内', {
        details: { code: 'FLOWKIT_ASSET_OUT_OF_ALLOWLIST', path: rawLocalPath }
      });
    }
    return realTargetPath;
  }

  router.get('/api/flowkit/asset', async (context) => {
    const workspaceDirectory = ensureFlowkitWorkspaceDirectory();
    const rawLocalPath = typeof context.query.localPath === 'string' ? context.query.localPath.trim() : '';
    let realTargetPath;

    if (rawLocalPath) {
      realTargetPath = await resolveAllowedLocalImagePath(rawLocalPath, workspaceDirectory);
    } else {
      const targetPath = resolveWorkspacePath(workspaceDirectory, context.query.path);
      try {
        fs.lstatSync(targetPath);
      } catch {
        throw new NotFoundError('图片文件不存在', {
          details: { code: 'FLOWKIT_ASSET_NOT_FOUND', path: context.query.path }
        });
      }
      realTargetPath = resolveRealWorkspacePath(workspaceDirectory, targetPath);
    }

    const realFileStat = fs.statSync(realTargetPath);
    if (!realFileStat.isFile()) {
      throw new ValidationError('只能读取文件，不能读取目录', {
        details: { code: 'FLOWKIT_PATH_IS_DIRECTORY', path: rawLocalPath || context.query.path }
      });
    }
    const ext = path.extname(realTargetPath).toLowerCase();
    const mimeType = FLOWKIT_ASSET_MIME_MAP[ext];
    if (!mimeType) {
      throw new ValidationError('不支持的图片格式', {
        details: { code: 'FLOWKIT_ASSET_UNSUPPORTED_TYPE', path: rawLocalPath || context.query.path, ext }
      });
    }
    if (realFileStat.size > FLOWKIT_ASSET_MAX_BYTE_COUNT) {
      throw new ValidationError('图片超过 10 MB，不在页面里展示', {
        details: { code: 'FLOWKIT_ASSET_TOO_LARGE', path: rawLocalPath || context.query.path, sizeByteCount: realFileStat.size }
      });
    }
    context.type = mimeType;
    context.set('Cache-Control', 'private, max-age=60');
    context.body = fs.createReadStream(realTargetPath);
  });

  router.post('/api/flowkit/open-in-editor', async (context) => {
    const workspaceDirectory = ensureFlowkitWorkspaceDirectory();
    const requestBody = context.request.body || {};
    const targetPath = resolveWorkspacePath(workspaceDirectory, requestBody.path);
    if (!fs.existsSync(targetPath)) {
      throw new NotFoundError('文件不存在', { details: { code: 'FLOWKIT_FILE_NOT_FOUND', path: requestBody.path } });
    }
    const realTargetPath = resolveRealWorkspacePath(workspaceDirectory, targetPath);
    const editorResult = openDirectoryInEditor(realTargetPath, persistenceManager.getEditorCommand());
    context.body = { opened: true, ...editorResult };
  });
}

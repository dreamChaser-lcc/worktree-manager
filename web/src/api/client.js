/** REST API 封装：统一错误抛出（error.details 携带拦截详情） */
async function requestJson(method, pathWithQuery, requestBody) {
  const requestOptions = { method, headers: { 'Content-Type': 'application/json' } };
  if (requestBody !== undefined) {
    requestOptions.body = JSON.stringify(requestBody);
  }
  const response = await fetch(pathWithQuery, requestOptions);
  const responseBody = await response.json().catch(() => ({}));
  if (!response.ok) {
    const requestError = new Error(responseBody.error || `请求失败(${response.status})`);
    requestError.status = response.status;
    requestError.details = responseBody.details || null;
    throw requestError;
  }
  return responseBody;
}

export function getJson(pathWithQuery) {
  return requestJson('GET', pathWithQuery);
}

export function postJson(pathWithQuery, requestBody) {
  return requestJson('POST', pathWithQuery, requestBody);
}

export function putJson(pathWithQuery, requestBody) {
  return requestJson('PUT', pathWithQuery, requestBody);
}

export function deleteRequest(pathWithQuery) {
  return requestJson('DELETE', pathWithQuery);
}

export function fetchDriveList() {
  return getJson('/api/filesystem/drives');
}

export function fetchDirectoryListing(directoryPath) {
  return getJson(`/api/filesystem/directory?path=${encodeURIComponent(directoryPath)}`);
}

export function fetchRepositoryCheck(directoryPath) {
  return getJson(`/api/filesystem/repository-check?path=${encodeURIComponent(directoryPath)}`);
}

export function fetchBranchOverview(repoPath) {
  return getJson(`/api/branches?repoPath=${encodeURIComponent(repoPath)}`);
}

export function fetchDefaultBaseRef(repoPath) {
  return getJson(`/api/branches/default-base?repoPath=${encodeURIComponent(repoPath)}`);
}

export function createWorktree(createPayload) {
  return postJson('/api/worktrees/create', createPayload);
}

export function fetchWorktreeList(repoPath) {
  return getJson(`/api/worktrees?repoPath=${encodeURIComponent(repoPath)}`);
}

export function removeWorktree(repoPath, targetPath, force, deleteDirectory) {
  return deleteRequest(
    `/api/worktrees?repoPath=${encodeURIComponent(repoPath)}&targetPath=${encodeURIComponent(targetPath)}&force=${force ? 'true' : 'false'}&deleteDirectory=${deleteDirectory === false ? 'false' : 'true'}`
  );
}

export function pruneWorktreeRecords(repoPath) {
  return postJson('/api/worktrees/prune', { repoPath });
}

export function openDirectoryInEditor(targetPath) {
  return postJson('/api/worktrees/open-editor', { targetPath });
}

export function fetchRecentRepositories() {
  return getJson('/api/recent-repos');
}

export function fetchTaskList() {
  return getJson('/api/tasks');
}

export function fetchTaskDetail(jobId) {
  return getJson(`/api/tasks/${encodeURIComponent(jobId)}`);
}

export function fetchWorktreeHistory() {
  return getJson('/api/worktree-history');
}

export function clearWorktreeHistory() {
  return deleteRequest('/api/worktree-history');
}

export function fetchSettings() {
  return getJson('/api/settings');
}

export function fetchInstalledEditors() {
  return getJson('/api/editors/installed');
}

export function updateSettings(settingsPayload) {
  return putJson('/api/settings', settingsPayload);
}

export function fetchRequirementTaskList(listParams = {}) {
  const queryText = new URLSearchParams({
    status: listParams.status || 'all',
    page: listParams.page || 1,
    pageSize: listParams.pageSize || 1000
  }).toString();
  return getJson(`/api/requirement-tasks?${queryText}`);
}

/**
 * 需求任务列表分页查询：状态 tab + 页码，可选筛选条件
 * （stageTag 阶段标签取 待开发/开发中/测试中/unset；timeField 取 createdAt/updatedAt）
 */
export function fetchRequirementTaskPage({ status, page, pageSize, timeField, startDate, endDate, stageTag }) {
  const queryParams = new URLSearchParams({ status, page, pageSize });
  if (stageTag) {
    queryParams.set('stageTag', stageTag);
  }
  if (timeField) {
    queryParams.set('timeField', timeField);
  }
  if (startDate) {
    queryParams.set('startDate', startDate);
  }
  if (endDate) {
    queryParams.set('endDate', endDate);
  }
  return getJson(`/api/requirement-tasks?${queryParams.toString()}`);
}

/** 标记/取消需求任务发布 */
export function setRequirementPublished(taskId, published) {
  return postJson(`/api/requirement-tasks/${encodeURIComponent(taskId)}/publish`, { published });
}

/** 设置阶段标签（待开发/开发中/测试中，null 清除）—— 旧接口，状态请用 setRequirementLifecycle */
export function setRequirementStage(taskId, stageTag) {
  return postJson(`/api/requirement-tasks/${encodeURIComponent(taskId)}/stage`, { stageTag });
}

/** 设置生命周期（待开发 / 开发中 / 测试中 / 已发布）：唯一的状态修改入口 */
export function setRequirementLifecycle(taskId, lifecycle) {
  return requestJson('PATCH', `/api/requirement-tasks/${encodeURIComponent(taskId)}/lifecycle`, { lifecycle });
}

/** 拖拽排序持久化 */
export function reorderRequirementTasks(orderedIds) {
  return postJson('/api/requirement-tasks/reorder', { orderedIds });
}

export function createRequirementTask(taskPayload) {
  return postJson('/api/requirement-tasks', taskPayload);
}

export function updateRequirementTask(taskId, taskPayload) {
  return putJson(`/api/requirement-tasks/${encodeURIComponent(taskId)}`, taskPayload);
}

export function deleteRequirementTask(taskId, force) {
  const forceQuery = force ? '?force=true' : '';
  return requestJson('DELETE', `/api/requirement-tasks/${encodeURIComponent(taskId)}${forceQuery}`);
}

export function restoreRequirementTask(taskId) {
  return postJson(`/api/requirement-tasks/${encodeURIComponent(taskId)}/restore`, {});
}

export function permanentDeleteRequirementTask(taskId, force) {
  const forceQuery = force ? '?force=true' : '';
  return requestJson('DELETE', `/api/requirement-tasks/${encodeURIComponent(taskId)}/permanent${forceQuery}`);
}

export function deleteTaskRecord(jobId) {
  return requestJson('DELETE', `/api/tasks/${encodeURIComponent(jobId)}`);
}

export function generateRequirementWorkspace(taskId) {
  return postJson(`/api/requirement-tasks/${encodeURIComponent(taskId)}/generate-workspace`, {});
}

export function fetchRequirementTaskLocate(taskId) {
  return getJson(`/api/requirement-tasks/${encodeURIComponent(taskId)}/locate`);
}

export function revealInExplorer(targetPath) {
  return postJson('/api/filesystem/reveal', { targetPath });
}

/**
 * 在 herdr 里打开（或复用）工作区，工作目录为 targetPath 所在目录；label 用作工作区名。
 * startServer 为 false 且服务未运行时，接口返回 { needsServerStart: true }，由界面确认后再传 true 重试。
 */
export function openInHerdr(targetPath, label, startServer = false) {
  return postJson('/api/filesystem/open-herdr', { targetPath, label, startServer });
}

/** 关闭该需求在 herdr 里的工作区（删掉对应终端） */
export function closeInHerdr(targetPath, label) {
  return postJson('/api/filesystem/close-herdr', { targetPath, label });
}

/** 在 herdr app（PC 客户端）里打开该需求的终端，工作目录为 targetPath 所在目录 */
export function openInHerdrApp(targetPath, label, taskId) {
  return postJson('/api/filesystem/open-herdr-app', { targetPath, label, taskId });
}

/** 关闭该需求在 herdr app 里的 space（space 内的终端会一并结束） */
export function closeHerdrAppSpace(targetPath) {
  return postJson('/api/filesystem/close-herdr-app', { targetPath });
}

export function fetchRequirementDependencyCheck(taskId) {
  return getJson(`/api/requirement-tasks/${encodeURIComponent(taskId)}/dependency-check`);
}

export function startRequirementIndependentInstall(taskId, worktreePath, customScript) {
  return postJson(`/api/requirement-tasks/${encodeURIComponent(taskId)}/install-independent`, {
    worktreePath,
    customScript: typeof customScript === 'string' && customScript.trim() !== '' ? customScript.trim() : undefined
  });
}

export function restoreSharedDependencies(taskId, worktreePath) {
  return postJson(`/api/requirement-tasks/${encodeURIComponent(taskId)}/restore-shared`, { worktreePath });
}

/** flowkit 文档：任务目录概况（是否初始化、任务列表、知识库概况） */
export function fetchFlowkitOverview() {
  return getJson('/api/flowkit/overview');
}

/** flowkit 文档：单个任务的状态与可查看的文档清单 */
export function fetchFlowkitTaskDetail(taskId) {
  return getJson(`/api/flowkit/tasks/${encodeURIComponent(taskId)}`);
}

/** flowkit 文档：按相对路径读任务目录里的文件（服务端会做路径与大小校验） */
export function fetchFlowkitFile(relativePath) {
  return getJson(`/api/flowkit/file?path=${encodeURIComponent(relativePath)}`);
}

/** flowkit 文档：用设置里的编辑器打开任务目录里的文件 */
export function openFlowkitFileInEditor(relativePath) {
  return postJson('/api/flowkit/open-in-editor', { path: relativePath });
}

/** Agent 指挥台：聚合需求、flowkit 阶段/Gate、Herdr 终端与可用 CLI */
export function fetchAgentCommanderOverview() {
  return getJson('/api/agent-commander/overview');
}

/** Agent 指挥台：获取精简的 flowkit 交接摘要（可按 taskId 或 cwd） */
export function fetchFlowkitHandoff({ taskId, cwd } = {}) {
  const params = new URLSearchParams();
  if (taskId) params.set('taskId', taskId);
  if (cwd) params.set('cwd', cwd);
  return getJson(`/api/agent-commander/handoff?${params.toString()}`);
}

/** Agent 指挥台：派发开发 / Bug 修复 / 需求调整 / 换新会话接力 */
export function dispatchAgentTask(payload) {
  return postJson('/api/agent-commander/dispatch', payload);
}

/** Agent 指挥台：在 Herdr 专用 Space 拉起「需求管家 Agent」 */
export function launchRequirementSteward(payload) {
  return postJson('/api/agent-commander/steward', payload);
}

/** Agent 指挥台：读取 Herdr 终端屏幕输出（hc read） */
export function fetchHerdrTerminalOutput(address) {
  return getJson(`/api/agent-commander/terminal/${encodeURIComponent(address)}/output`);
}

/** Agent 指挥台：读取终端对应会话的结构化思考链路与三层消耗统计（JSONL，支持按需加载指定子 Agent 完整链路） */
export function fetchHerdrTerminalTrace(address, { sessionId, subagentId, cwd, maxTurns } = {}) {
  const params = new URLSearchParams();
  if (sessionId) params.set('sessionId', sessionId);
  if (subagentId) params.set('subagentId', subagentId);
  if (cwd) params.set('cwd', cwd);
  if (maxTurns !== undefined && maxTurns !== null) params.set('maxTurns', String(maxTurns));
  const queryStr = params.toString();
  return getJson(
    `/api/agent-commander/terminal/${encodeURIComponent(address)}/trace${queryStr ? `?${queryStr}` : ''}`
  );
}

/** Agent 指挥台：向 Herdr 终端发送消息（hc send；支持发送前自动检测并切回主会话） */
export function sendHerdrTerminalMessage(address, text, { ensureMainFocus = true } = {}) {
  return postJson(`/api/agent-commander/terminal/${encodeURIComponent(address)}/send`, {
    text,
    ensureMainFocus
  });
}

/** Agent 指挥台：向 Herdr 终端发送 Esc 切回主会话焦点 */
export function focusMainInHerdrTerminal(address) {
  return postJson(`/api/agent-commander/terminal/${encodeURIComponent(address)}/focus-main`, {});
}

/** Agent 指挥台：暂停/中断 Herdr 终端当前执行（hc interrupt，不关终端） */
export function interruptHerdrTerminal(address) {
  return postJson(`/api/agent-commander/terminal/${encodeURIComponent(address)}/interrupt`, {});
}

/** Agent 指挥台：将已有 flowkit 任务手动关联（或写回）到当前平台需求 */
export function linkFlowkitTaskToRequirement(requirementTaskId, flowkitTaskId) {
  return postJson('/api/agent-commander/link-flowkit', { requirementTaskId, flowkitTaskId });
}

/** Agent 指挥台：关闭 Herdr 终端（hc kill） */
export function killHerdrTerminal(address) {
  return postJson(`/api/agent-commander/terminal/${encodeURIComponent(address)}/kill`, {});
}

/** Agent 指挥台：按需统计指定需求工作目录下所有会话的 Token、积分与模型使用情况 */
export function fetchRequirementUsageSummary(requirementTaskId) {
  return getJson(`/api/agent-commander/requirements/${encodeURIComponent(requirementTaskId)}/usage`);
}

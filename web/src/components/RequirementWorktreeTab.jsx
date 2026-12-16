import React, { useEffect, useMemo, useState } from 'react';
import {
  closeHerdrAppSpace,
  closeInHerdr,
  deleteRequirementTask,
  fetchBranchOverview,
  fetchDefaultBaseRef,
  fetchRequirementDependencyCheck,
  fetchRequirementTaskList,
  fetchRequirementTaskLocate,
  generateRequirementWorkspace,
  openDirectoryInEditor,
  openInHerdr,
  openInHerdrApp,
  restoreSharedDependencies,
  revealInExplorer,
  setRequirementLifecycle,
  startRequirementIndependentInstall
} from '../api/client.js';
import { DependencyInstallDialog } from './DependencyInstallDialog.jsx';
import { RequirementTaskForm } from './RequirementTaskForm.jsx';
import { RequirementTaskDetailDialog } from './RequirementTaskDetailDialog.jsx';
import { SearchableSelect } from './SearchableSelect.jsx';
import { TaskLogPanel } from './TaskLogPanel.jsx';
import { usePendingActions } from '../utils/usePendingActions.js';
import { toast } from '../utils/toast.js';
import {
  buildGitLabMergeRequestUrl,
  buildMergeRequestTitle,
  isUnsupportedPlatformWebUrl,
  UNSUPPORTED_PLATFORM_MESSAGE
} from '../utils/gitlab-merge-request.js';

function isSameLoosePath(firstPath, secondPath) {
  const norm = (v) => String(v || '').replace(/\//g, '\\').toLowerCase();
  return norm(firstPath) === norm(secondPath);
}

const DEPENDENCY_MODE_META = {
  independent: { label: '独立安装', cls: 'agent-badge-accent' },
  shared: { label: '共享主目录', cls: 'agent-badge-success' },
  missing: { label: '未安装依赖', cls: 'agent-badge-warning' },
  none: { label: '未关联 worktree', cls: '' },
  unknown: { label: '检测失败', cls: 'agent-badge-danger' }
};

/**
 * 方案 A 单需求「🌿 Worktree 与依赖」内嵌 Tab：
 * 把原「需求任务」里的单需求操作（工作区文件、Herdr、项目 worktree 分支定位、依赖检查/独立安装/恢复共享、
 * 编辑需求、移入回收站）聚合到当前需求上下文内，告别来回切页。
 */
export function RequirementWorktreeTab({
  requirementItem,
  initialBrowsePath,
  workspaceDirectory,
  workspaceLayoutEnabled,
  onRequirementChanged,
  onRequirementDeleted,
  onOpenTablePage
}) {
  const [locateData, setLocateData] = useState(null);
  const [depData, setDepData] = useState(null);
  const [fullTaskRecord, setFullTaskRecord] = useState(null);
  const [detailDialogOpen, setDetailDialogOpen] = useState(false);
  const [mergeRequestPanel, setMergeRequestPanel] = useState(null);
  const [installDialogProject, setInstallDialogProject] = useState(null);
  const [installJobMap, setInstallJobMap] = useState({});
  const [editModalOpen, setEditModalOpen] = useState(false);
  const pending = usePendingActions();

  const setNoticeText = (msg) => {
    if (msg) toast.success(msg);
  };
  const setErrorText = (msg) => {
    if (msg) toast.error(msg);
  };

  const taskId = requirementItem?.id || '';

  // 合并 overview 与完整任务记录（兼容后端尚未重启时 overview 未带 workspaceFilePath 的情况）
  const mergedTask = useMemo(() => {
    if (!requirementItem) return null;
    if (!fullTaskRecord || fullTaskRecord.id !== requirementItem.id) return requirementItem;
    return {
      ...fullTaskRecord,
      ...requirementItem,
      workspaceFilePath: requirementItem.workspaceFilePath || fullTaskRecord.workspaceFilePath || '',
      requirementUrl: requirementItem.requirementUrl || fullTaskRecord.requirementUrl || '',
      reservedContent: requirementItem.reservedContent || fullTaskRecord.reservedContent || ''
    };
  }, [requirementItem, fullTaskRecord]);

  async function refreshLocateAndDeps() {
    if (!taskId) return;
    await pending.run(`wt-inspect:${taskId}`, async () => {
      setErrorText('');
      try {
        const requests = [
          fetchRequirementTaskLocate(taskId).catch((err) => ({ error: err.message, projectList: [] })),
          fetchRequirementDependencyCheck(taskId).catch((err) => ({ error: err.message, projectList: [] }))
        ];
        if (!requirementItem?.workspaceFilePath) {
          requests.push(fetchRequirementTaskList('all').catch(() => null));
        }
        const [locateRes, depRes, listRes] = await Promise.all(requests);
        setLocateData(locateRes);
        setDepData(depRes);
        if (listRes && Array.isArray(listRes.tasks)) {
          const matched = listRes.tasks.find((item) => item.id === taskId);
          if (matched) setFullTaskRecord(matched);
        }
      } catch (err) {
        setErrorText(err.message);
      }
    });
  }

  useEffect(() => {
    setLocateData(null);
    setDepData(null);
    setFullTaskRecord(null);
    setDetailDialogOpen(false);
    setMergeRequestPanel(null);
    setNoticeText('');
    setErrorText('');
    setEditModalOpen(false);
    refreshLocateAndDeps();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  if (!mergedTask) return null;

  const projectList = mergedTask.projectList || [];
  const locateProjectList = locateData?.projectList || [];
  const depProjectList = depData?.projectList || [];

  async function handleOpenMergeRequestPanel(projectIndex, projectEntry, locateEntry) {
    const repositoryWebUrl = (locateEntry && locateEntry.gitWebUrl) || null;
    const webUrlUnsupported = isUnsupportedPlatformWebUrl(repositoryWebUrl);
    const shouldLoadBranchList = Boolean(repositoryWebUrl) && !webUrlUnsupported;
    setMergeRequestPanel({
      projectIndex,
      projectName: projectEntry.projectName || '',
      repoPath: projectEntry.repoPath || '',
      repositoryWebUrl,
      sourceBranch: mergedTask.branchName || '',
      targetBranchList: [],
      targetBranch: '',
      pending: shouldLoadBranchList,
      errorText: null,
      unsupported: webUrlUnsupported,
      missingWebUrl: !repositoryWebUrl
    });
    if (!shouldLoadBranchList) return;

    try {
      const [branchOverview, defaultBase] = await Promise.all([
        fetchBranchOverview(projectEntry.repoPath),
        fetchDefaultBaseRef(projectEntry.repoPath)
      ]);
      const preferredRemoteName = (defaultBase && defaultBase.remoteName) || 'origin';
      const remoteBranchPrefix = `${preferredRemoteName}/`;
      const targetBranchList = Array.from(
        new Set(
          (branchOverview.remoteBranches || [])
            .filter((remoteBranchName) => remoteBranchName.startsWith(remoteBranchPrefix))
            .map((remoteBranchName) => remoteBranchName.slice(remoteBranchPrefix.length))
            .filter(Boolean)
        )
      );
      const defaultBaseRef = (defaultBase && defaultBase.baseRef) || '';
      const detectedTargetBranch = defaultBaseRef.startsWith(remoteBranchPrefix)
        ? defaultBaseRef.slice(remoteBranchPrefix.length)
        : targetBranchList[0] || '';

      setMergeRequestPanel((prev) =>
        prev && prev.projectIndex === projectIndex
          ? {
              ...prev,
              pending: false,
              targetBranchList,
              targetBranch: detectedTargetBranch,
              errorText: targetBranchList.length === 0 ? '该仓库没有可用的远程分支，无法确定合并目标' : null
            }
          : prev
      );
    } catch (branchLoadError) {
      setMergeRequestPanel((prev) =>
        prev && prev.projectIndex === projectIndex
          ? { ...prev, pending: false, errorText: branchLoadError.message }
          : prev
      );
    }
  }

  function handleConfirmMergeRequest() {
    if (!mergeRequestPanel) return;
    const mergeRequestUrl = buildGitLabMergeRequestUrl({
      repositoryWebUrl: mergeRequestPanel.repositoryWebUrl,
      sourceBranch: mergeRequestPanel.sourceBranch,
      targetBranch: mergeRequestPanel.targetBranch
    });
    if (!mergeRequestUrl) {
      setMergeRequestPanel((prev) =>
        prev ? { ...prev, errorText: '缺少仓库地址或分支信息，无法生成合并请求链接' } : prev
      );
      return;
    }
    window.open(mergeRequestUrl, '_blank', 'noopener');
    setMergeRequestPanel(null);
  }

  async function handleOpenPathInEditor(targetPath, label) {
    if (!targetPath) return;
    setErrorText('');
    await pending.run(`open-editor:${targetPath}`, async () => {
      try {
        await openDirectoryInEditor(targetPath);
        setNoticeText(`已在编辑器中打开${label || '目录'}`);
      } catch (err) {
        setErrorText(err.message);
      }
    });
  }

  async function handleRevealPath(targetPath) {
    if (!targetPath) return;
    setErrorText('');
    await pending.run(`reveal:${targetPath}`, async () => {
      try {
        await revealInExplorer(targetPath);
      } catch (err) {
        setErrorText(err.message);
      }
    });
  }

  async function handleRegenerateWorkspace() {
    setErrorText('');
    setNoticeText('');
    await pending.run(`ws-regen:${taskId}`, async () => {
      try {
        const res = await generateRequirementWorkspace(taskId);
        if (res.workspaceFilePath) {
          setFullTaskRecord((prev) => ({ ...(prev || mergedTask), workspaceFilePath: res.workspaceFilePath }));
        }
        setNoticeText(`已生成工作区文件：${res.workspaceFilePath || ''}`);
        if (onRequirementChanged) await onRequirementChanged();
      } catch (err) {
        setErrorText(err.message);
      }
    });
  }

  async function handleHerdrAppAction(mode) {
    const targetPath = requirementItem.workspaceRoot || requirementItem.defaultFolder;
    if (!targetPath) return;
    setErrorText('');
    setNoticeText('');
    await pending.run(`herdr-app:${mode}`, async () => {
      try {
        if (mode === 'open') {
          await openInHerdrApp(targetPath, requirementItem.requirementName, taskId);
          setNoticeText('已在 Herdr 客户端打开当前需求空间');
        } else {
          await closeHerdrAppSpace(targetPath);
          setNoticeText('已关闭 Herdr 客户端中的该需求空间');
        }
        if (onRequirementChanged) await onRequirementChanged();
      } catch (err) {
        setErrorText(err.message);
      }
    });
  }

  async function handleConfirmIndependentInstall(customScriptText) {
    if (!installDialogProject) return;
    const targetWorktreePath = installDialogProject.worktreePath;
    setErrorText('');
    setNoticeText('');
    await pending.run(`indep-install:${targetWorktreePath}`, async () => {
      try {
        const res = await startRequirementIndependentInstall(
          taskId,
          targetWorktreePath,
          customScriptText
        );
        setInstallDialogProject(null);
        if (res.jobId) {
          setInstallJobMap((prev) => ({
            ...prev,
            [targetWorktreePath]: {
              jobId: res.jobId,
              installMode: res.installMode || 'default',
              projectName: installDialogProject.projectName
            }
          }));
        }
        setNoticeText(`已为 ${installDialogProject.projectName} 启动独立依赖安装`);
      } catch (err) {
        setErrorText(err.message);
      }
    });
  }

  async function handleRestoreShared(projectItem) {
    if (!projectItem?.worktreePath) return;
    setErrorText('');
    setNoticeText('');
    await pending.run(`restore-shared:${projectItem.worktreePath}`, async () => {
      try {
        await restoreSharedDependencies(taskId, projectItem.worktreePath);
        setNoticeText(`已为 ${projectItem.projectName} 恢复主仓库共享依赖链接`);
        await refreshLocateAndDeps();
      } catch (err) {
        setErrorText(err.message);
      }
    });
  }

  async function handleDeleteToTrash() {
    const confirmed = window.confirm(
      `确定将「${requirementItem.requirementName || requirementItem.id}」移入回收站吗？（不会删除磁盘 worktree，可随时在「需求总表 → 已删除」中恢复）`
    );
    if (!confirmed) return;
    setErrorText('');
    await pending.run(`delete-req:${taskId}`, async () => {
      try {
        await deleteRequirementTask(taskId);
        if (onRequirementDeleted) await onRequirementDeleted(taskId);
      } catch (err) {
        setErrorText(err.message);
      }
    });
  }

  return (
    <div className="wt-tab-root">
      {/* 顶部工作区与需求元数据卡片 */}
      <div className="wt-summary-card">
        <div className="wt-summary-head">
          <div>
            <div className="agent-pane-title">工作区与需求配置</div>
            <div className="agent-pane-sub">
              聚合目录：{mergedTask.workspaceRoot || '未生成'}
              {mergedTask.workspaceFilePath ? ` · 工作区文件：${mergedTask.workspaceFilePath}` : ''}
            </div>
          </div>
          <div className="agent-pane-actions">
            <button
              type="button"
              className="button-secondary"
              onClick={refreshLocateAndDeps}
              disabled={pending.isPending(`wt-inspect:${taskId}`)}
            >
              {pending.isPending(`wt-inspect:${taskId}`) ? '检测中…' : '刷新分支与依赖'}
            </button>
            <button type="button" className="button-secondary" onClick={() => setDetailDialogOpen(true)}>
              查看详情
            </button>
            <button type="button" className="button-secondary" onClick={() => setEditModalOpen(true)}>
              ✏️ 编辑需求
            </button>
            {onOpenTablePage ? (
              <button type="button" className="button-ghost" onClick={onOpenTablePage}>
                前往需求总表 →
              </button>
            ) : null}
          </div>
        </div>

        <div className="wt-action-bar">
          <button
            type="button"
            className="button-secondary"
            onClick={handleRegenerateWorkspace}
            disabled={pending.isPending(`ws-regen:${taskId}`)}
          >
            {pending.isPending(`ws-regen:${taskId}`)
              ? '生成中…'
              : mergedTask.workspaceFilePath
                ? '重新生成工作区'
                : '生成 .code-workspace'}
          </button>
          {mergedTask.workspaceRoot ? (
            <button
              type="button"
              className="button-secondary"
              onClick={() => handleRevealPath(mergedTask.workspaceFilePath || mergedTask.workspaceRoot)}
            >
              📂 打开聚合目录
            </button>
          ) : null}
          <button
            type="button"
            className="button-ghost"
            onClick={() => handleHerdrAppAction('close')}
            disabled={pending.isPending('herdr-app:close')}
          >
            关闭 Herdr 空间
          </button>
          <button
            type="button"
            className="button-ghost wt-danger-btn"
            onClick={handleDeleteToTrash}
            disabled={pending.isPending(`delete-req:${taskId}`)}
          >
            🗑 移入回收站
          </button>
        </div>

        {mergedTask.reservedContent ? (
          <div className="wt-note-box">
            <span className="form-hint">备注：</span>
            <span>{mergedTask.reservedContent}</span>
          </div>
        ) : null}
      </div>

      {/* 高风险依赖汇总提醒 */}
      {(() => {
        const highRiskList = depProjectList.filter((item) => item?.riskLevel === 'high');
        if (highRiskList.length === 0) return null;
        return (
          <div className="alert-error">
            依赖风险提醒：{highRiskList.map((item) => `${item.projectName}（${item.riskMessage}）`).join('；')}。建议执行「独立安装依赖」。
          </div>
        );
      })()}

      {/* 项目与 Worktree 卡片列表 */}
      <div className="wt-project-list">
        {projectList.length === 0 ? (
          <div className="agent-empty-box">
            <p className="flowkit-selftest-empty-title">当前需求暂未关联项目仓库</p>
            <p className="form-hint">点击上方「✏️ 编辑需求」可为该需求添加关联项目与 worktree。</p>
          </div>
        ) : (
          projectList.map((proj, index) => {
            const locateEntry = locateProjectList[index] || locateProjectList.find((item) => item.repoPath === proj.repoPath);
            const depEntry = depProjectList[index] || depProjectList.find((item) => isSameLoosePath(item.worktreePath, proj.worktreePath));
            const worktreeList = locateEntry?.worktreeList || [];
            const matchedWt = proj.worktreePath
              ? worktreeList.find((w) => isSameLoosePath(w.path, proj.worktreePath))
              : null;
            const depMode = depEntry?.dependencyMode || '';
            const depMeta = depEntry
              ? depEntry.riskLevel === 'high'
                ? { label: `高风险 · ${DEPENDENCY_MODE_META[depMode]?.label || '依赖异常'}`, cls: 'agent-badge-danger' }
                : DEPENDENCY_MODE_META[depMode] || { label: depMode || '依赖未知', cls: '' }
              : null;
            const installJob = proj.worktreePath ? installJobMap[proj.worktreePath] : null;

            return (
              <div key={`${proj.repoPath || index}-${proj.worktreePath || index}`} className="wt-project-card">
                <div className="wt-project-head">
                  <div className="wt-project-title-row">
                    <strong>{proj.projectName || `项目 ${index + 1}`}</strong>
                    {matchedWt ? (
                      <>
                        <span
                          className={
                            matchedWt.branch === requirementItem.branchName
                              ? 'agent-badge agent-badge-success'
                              : 'agent-badge agent-badge-warning'
                          }
                        >
                          分支：{matchedWt.branch || '(detached)'}
                        </span>
                        {matchedWt.isDirty ? (
                          <span className="agent-badge agent-badge-warning">有未提交修改</span>
                        ) : (
                          <span className="agent-badge">工作区干净</span>
                        )}
                      </>
                    ) : locateData ? (
                      <span className="agent-badge agent-badge-warning">
                        {proj.worktreePath ? 'worktree 未命中' : '未绑定 worktree'}
                      </span>
                    ) : (
                      <span className="agent-badge">分支检测中…</span>
                    )}
                    {depMeta ? (
                      <span
                        className={`agent-badge ${depMeta.cls}`}
                        title={depEntry?.riskMessage || depMeta.label}
                      >
                        依赖：{depMeta.label}
                        {depEntry?.packageManager ? ` (${depEntry.packageManager})` : ''}
                      </span>
                    ) : (
                      <span className="agent-badge">依赖检测中…</span>
                    )}
                  </div>
                  <div className="agent-pane-actions">
                    {proj.repoPath ? (
                      <button
                        type="button"
                        className="button-secondary"
                        disabled={
                          !locateEntry ||
                          !locateEntry.gitWebUrl ||
                          isUnsupportedPlatformWebUrl(locateEntry.gitWebUrl)
                        }
                        title={
                          !locateEntry
                            ? '正在查询仓库地址'
                            : !locateEntry.gitWebUrl
                              ? '该项目没有可用的远程仓库地址'
                              : isUnsupportedPlatformWebUrl(locateEntry.gitWebUrl)
                                ? UNSUPPORTED_PLATFORM_MESSAGE
                                : `打开 GitLab 新建合并请求页：${mergedTask.branchName || ''}`
                        }
                        onClick={() => handleOpenMergeRequestPanel(index, proj, locateEntry)}
                      >
                        提 MR
                      </button>
                    ) : null}
                    {proj.worktreePath ? (
                      <>
                        <button
                          type="button"
                          className="button-secondary"
                          onClick={() => handleOpenPathInEditor(proj.worktreePath, proj.projectName)}
                        >
                          编辑器打开
                        </button>
                        <button
                          type="button"
                          className="button-ghost"
                          onClick={() => handleRevealPath(proj.worktreePath)}
                        >
                          目录
                        </button>
                        {depMode === 'independent' ? (
                          <>
                            <button
                              type="button"
                              className="button-secondary"
                              onClick={() => handleRestoreShared(proj)}
                              disabled={pending.isPending(`restore-shared:${proj.worktreePath}`)}
                            >
                              {pending.isPending(`restore-shared:${proj.worktreePath}`)
                                ? '恢复中…'
                                : '🔗 恢复共享依赖'}
                            </button>
                            <button
                              type="button"
                              className="button-ghost"
                              onClick={() =>
                                setInstallDialogProject({
                                  projectName: proj.projectName,
                                  worktreePath: proj.worktreePath,
                                  packageManagerName: depEntry?.packageManager || ''
                                })
                              }
                            >
                              重新独立安装
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className={depEntry?.riskLevel === 'high' ? 'button-primary' : 'button-secondary'}
                            onClick={() =>
                              setInstallDialogProject({
                                projectName: proj.projectName,
                                worktreePath: proj.worktreePath,
                                packageManagerName: depEntry?.packageManager || ''
                              })
                            }
                          >
                            📦 独立安装依赖
                          </button>
                        )}
                      </>
                    ) : null}
                  </div>
                </div>

                <div className="wt-project-paths">
                  <div className="wt-path-row">
                    <span className="wt-path-label">Worktree</span>
                    <code className="wt-path-val">{proj.worktreePath || '（尚未创建）'}</code>
                  </div>
                  <div className="wt-path-row">
                    <span className="wt-path-label">主仓库</span>
                    <code className="wt-path-val">{proj.repoPath || '—'}</code>
                  </div>
                  {depEntry?.riskMessage ? (
                    <div className="wt-path-row">
                      <span className="wt-path-label">依赖状态</span>
                      <span
                        className={
                          depEntry.riskLevel === 'high' ? 'wt-dep-msg wt-dep-msg-danger' : 'wt-dep-msg'
                        }
                      >
                        {depEntry.riskMessage}
                      </span>
                    </div>
                  ) : null}
                </div>

                {installJob ? (
                  <div style={{ marginTop: 10 }}>
                    <TaskLogPanel
                      jobId={installJob.jobId}
                      title={
                        installJob.installMode === 'custom'
                          ? `自定义脚本安装：${installJob.projectName}`
                          : `独立安装：${installJob.projectName}`
                      }
                      onFinished={() => {
                        refreshLocateAndDeps();
                      }}
                    />
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* 提 MR 浮层（与「查看详情」里的提 MR 完全一致） */}
      {mergeRequestPanel ? (
        <div
          className="herdr-confirm-overlay"
          onClick={() => setMergeRequestPanel(null)}
        >
          <div className="herdr-confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="herdr-confirm-title">提 MR — {mergeRequestPanel.projectName || '未命名项目'}</div>
            {mergeRequestPanel.missingWebUrl ? (
              <p className="herdr-confirm-text">该项目没有可用的远程仓库地址，无法生成合并请求链接。</p>
            ) : mergeRequestPanel.unsupported ? (
              <p className="herdr-confirm-text">{UNSUPPORTED_PLATFORM_MESSAGE}。</p>
            ) : (
              <>
                <p className="herdr-confirm-text">
                  会打开 GitLab 的新建合并请求页，源分支、目标分支和标题都已预填；在页面上确认后点「创建合并请求」即可。
                </p>
                <div className="project-detail-line">
                  <span className="detail-line-label">源分支</span>
                  <span className="detail-line-value">{mergeRequestPanel.sourceBranch}</span>
                </div>
                <div className="project-detail-line">
                  <span className="detail-line-label">目标分支</span>
                  <span className="detail-line-value">
                    <SearchableSelect
                      value={mergeRequestPanel.targetBranch}
                      onChange={(nextTargetBranch) =>
                        setMergeRequestPanel((prev) =>
                          prev ? { ...prev, targetBranch: nextTargetBranch } : prev
                        )
                      }
                      placeholder={
                        mergeRequestPanel.pending
                          ? '加载中...'
                          : mergeRequestPanel.targetBranchList.length === 0
                            ? '无可用远程分支'
                            : '请选择目标分支'
                      }
                      filterPlaceholder="输入筛选目标分支..."
                      emptyText="无匹配分支"
                      disabled={mergeRequestPanel.pending || mergeRequestPanel.targetBranchList.length === 0}
                      options={mergeRequestPanel.targetBranchList.map((branch) => ({
                        value: branch,
                        label: branch
                      }))}
                    />
                  </span>
                </div>
                <div className="project-detail-line">
                  <span className="detail-line-label">标题</span>
                  <span className="detail-line-value">
                    {mergeRequestPanel.targetBranch
                      ? buildMergeRequestTitle(mergeRequestPanel.sourceBranch, mergeRequestPanel.targetBranch)
                      : '—'}
                  </span>
                </div>
                {mergeRequestPanel.errorText ? (
                  <div className="alert-error">{mergeRequestPanel.errorText}</div>
                ) : null}
              </>
            )}
            <div className="herdr-confirm-actions">
              <button type="button" className="button-secondary" onClick={() => setMergeRequestPanel(null)}>
                取消
              </button>
              {!mergeRequestPanel.missingWebUrl && !mergeRequestPanel.unsupported ? (
                <button
                  type="button"
                  className="button-primary"
                  disabled={mergeRequestPanel.pending || !mergeRequestPanel.targetBranch}
                  onClick={handleConfirmMergeRequest}
                >
                  打开 GitLab 创建页
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* 独立安装弹窗 */}
      {installDialogProject ? (
        <DependencyInstallDialog
          projectName={installDialogProject.projectName}
          worktreePath={installDialogProject.worktreePath}
          packageManagerName={installDialogProject.packageManagerName}
          submitting={pending.isPending(`indep-install:${installDialogProject.worktreePath}`)}
          onCancel={() => setInstallDialogProject(null)}
          onConfirmInstall={handleConfirmIndependentInstall}
        />
      ) : null}

      {/* 完整查看详情弹窗（与「需求总表 → 查看」完全一致，含提 MR、CodeBuddy 旧实例、herdr 全量控制） */}
      {detailDialogOpen ? (
        <RequirementTaskDetailDialog
          requirementTask={mergedTask}
          locateTaskResponse={locateData}
          dependencyTaskResponse={depData}
          conflictProjectKeySet={new Set()}
          installJobEntryMap={Object.fromEntries(
            projectList
              .map((proj, idx) => {
                const job = proj.worktreePath ? installJobMap[proj.worktreePath] : null;
                return job ? [`${taskId}:${idx}`, job] : null;
              })
              .filter(Boolean)
          )}
          installRunningKeyMap={{}}
          sharedRestoreKeyMap={Object.fromEntries(
            projectList.map((proj, idx) => [
              `${taskId}:${idx}`,
              Boolean(proj.worktreePath && pending.isPending(`restore-shared:${proj.worktreePath}`))
            ])
          )}
          pathActionPending={pending}
          workspaceRegenerationPending={pending}
          onClose={() => setDetailDialogOpen(false)}
          onOpenDirectory={(targetPath) => handleOpenPathInEditor(targetPath, '目录')}
          onRevealPath={(targetPath) => handleRevealPath(targetPath)}
          onOpenInHerdr={async (targetPath, label, startServer = false) => {
            try {
              const res = await openInHerdr(targetPath, label, startServer);
              if (res.needsServerStart) return { ok: true, needsServerStart: true, text: '' };
              return {
                ok: true,
                text: res.created
                  ? `已在 herdr 新建工作区「${res.label}」`
                  : `已切换到 herdr 工作区「${res.label}」`
              };
            } catch (err) {
              return { ok: false, text: err.message };
            }
          }}
          onCloseInHerdr={async (targetPath, label) => {
            try {
              const res = await closeInHerdr(targetPath, label);
              return { ok: true, text: res.message || `已关闭 herdr 工作区（${res.closedCount || 0} 个终端）` };
            } catch (err) {
              return { ok: false, text: err.message };
            }
          }}
          onOpenInHerdrApp={async (targetPath, label, reqId) => {
            try {
              const res = await openInHerdrApp(targetPath, label, reqId);
              return {
                ok: true,
                text: res.created
                  ? `已在 herdr app 新建 space「${res.spaceName}」`
                  : `已切换到 herdr app 已有 space「${res.spaceName}」`
              };
            } catch (err) {
              return { ok: false, text: err.message };
            }
          }}
          onCloseHerdrAppSpace={async (targetPath) => {
            try {
              const res = await closeHerdrAppSpace(targetPath);
              return { ok: true, text: res.message || `已关闭 herdr app space「${res.spaceName || ''}」` };
            } catch (err) {
              return { ok: false, text: err.message };
            }
          }}
          onSetLifecycle={async (_task, nextLifecycle) => {
            try {
              await setRequirementLifecycle(taskId, nextLifecycle);
              if (onRequirementChanged) await onRequirementChanged();
              return { ok: true, text: `已更新为「${nextLifecycle}」` };
            } catch (err) {
              return { ok: false, text: err.message };
            }
          }}
          onRegenerateWorkspace={() => handleRegenerateWorkspace()}
          onRestoreShared={(_idx, proj) => handleRestoreShared(proj)}
          onRequestIndependentInstall={(_idx, proj) => {
            const depEntry = depProjectList.find((item) => isSameLoosePath(item.worktreePath, proj.worktreePath));
            setInstallDialogProject({
              projectName: proj.projectName,
              worktreePath: proj.worktreePath,
              packageManagerName: depEntry?.packageManager || ''
            });
          }}
          onInstallFinished={() => refreshLocateAndDeps()}
        />
      ) : null}

      {/* 编辑需求弹窗 */}
      {editModalOpen ? (
        <div className="commander-modal-overlay" role="presentation" onClick={() => setEditModalOpen(false)}>
          <div
            className="commander-modal commander-modal-wide"
            role="dialog"
            aria-modal="true"
            aria-label="编辑需求任务"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="commander-modal-header">
              <h3 className="commander-modal-title">编辑需求任务</h3>
              <button
                type="button"
                className="button-ghost commander-modal-close"
                aria-label="关闭"
                onClick={() => setEditModalOpen(false)}
              >
                ×
              </button>
            </div>
            <div className="commander-modal-scroll-body">
              <RequirementTaskForm
                initialRecord={mergedTask}
                initialBrowsePath={initialBrowsePath}
                workspaceDirectory={workspaceDirectory}
                workspaceLayoutEnabled={workspaceLayoutEnabled}
                onCancel={() => setEditModalOpen(false)}
                onSaved={async () => {
                  setEditModalOpen(false);
                  setNoticeText('需求配置已更新');
                  if (onRequirementChanged) await onRequirementChanged();
                  await refreshLocateAndDeps();
                }}
              />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

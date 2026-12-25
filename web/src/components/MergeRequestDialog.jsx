import React, { useEffect, useMemo, useState } from 'react';
import { fetchBranchOverview, fetchDefaultBaseRef } from '../api/client.js';
import {
  UNSUPPORTED_PLATFORM_MESSAGE,
  buildGitLabMergeRequestUrl,
  buildMergeRequestTitle,
  isUnsupportedPlatformWebUrl
} from '../utils/gitlab-merge-request.js';
import { SearchableSelect } from './SearchableSelect.jsx';

export const DEFAULT_MR_PRESET_BRANCHES = ['master', 'pre', 'prod-txnj', 'pre-txnj', 'test', 'dev'];
const MR_PRESET_STORAGE_KEY = 'wtm.mrPresetTargetBranches';

function normalizeBranchList(list) {
  if (!Array.isArray(list)) {
    return [...DEFAULT_MR_PRESET_BRANCHES];
  }
  const seen = new Set();
  const result = [];
  for (const rawItem of list) {
    const branch = String(rawItem || '').trim();
    if (branch && !seen.has(branch)) {
      seen.add(branch);
      result.push(branch);
    }
  }
  return result;
}

function loadPresetBranches() {
  try {
    const raw = window.localStorage.getItem(MR_PRESET_STORAGE_KEY);
    if (raw === null) {
      return [...DEFAULT_MR_PRESET_BRANCHES];
    }
    const parsed = JSON.parse(raw);
    return normalizeBranchList(parsed);
  } catch {
    return [...DEFAULT_MR_PRESET_BRANCHES];
  }
}

function savePresetBranches(branches) {
  try {
    window.localStorage.setItem(MR_PRESET_STORAGE_KEY, JSON.stringify(branches));
  } catch {
    // 忽略隐私模式或配额异常
  }
}

function resolveDefaultTargetBranch(presetBranches) {
  if (presetBranches.includes('master')) {
    return 'master';
  }
  return presetBranches[0] || '';
}

/**
 * 共享「提 MR」弹窗：
 * - 打开即用，不自动拉远程分支，默认选中 master（若已删除则取首个预选分支）
 * - 顶部提供可配置的预选分支快捷胶囊（持久化到 localStorage）
 * - 保留原目标分支下拉框，并支持按需点击「拉取远程分支」合并远程分支
 */
export default function MergeRequestDialog({ panel, onClose }) {
  const [presetBranches, setPresetBranches] = useState(() => loadPresetBranches());
  const [targetBranch, setTargetBranch] = useState('');
  const [remoteBranches, setRemoteBranches] = useState([]);
  const [remoteLoaded, setRemoteLoaded] = useState(false);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [errorText, setErrorText] = useState(null);
  const [editingPresets, setEditingPresets] = useState(false);
  const [newPresetInput, setNewPresetInput] = useState('');
  const [keepOpenAfterOpen, setKeepOpenAfterOpen] = useState(false);
  const [openedTargets, setOpenedTargets] = useState([]);

  useEffect(() => {
    if (!panel) {
      return;
    }
    const latestPresets = loadPresetBranches();
    setPresetBranches(latestPresets);
    setTargetBranch(resolveDefaultTargetBranch(latestPresets));
    setRemoteBranches([]);
    setRemoteLoaded(false);
    setRemoteLoading(false);
    setErrorText(null);
    setEditingPresets(false);
    setNewPresetInput('');
    setKeepOpenAfterOpen(false);
    setOpenedTargets([]);
  }, [panel]);

  const combinedBranchOptions = useMemo(() => {
    const seen = new Set();
    const options = [];
    for (const branch of presetBranches) {
      if (!seen.has(branch)) {
        seen.add(branch);
        options.push({ value: branch, label: branch });
      }
    }
    for (const branch of remoteBranches) {
      if (!seen.has(branch)) {
        seen.add(branch);
        options.push({ value: branch, label: branch });
      }
    }
    if (targetBranch && !seen.has(targetBranch)) {
      options.unshift({ value: targetBranch, label: targetBranch });
    }
    return options;
  }, [presetBranches, remoteBranches, targetBranch]);

  if (!panel) {
    return null;
  }

  const repositoryWebUrl = panel.repositoryWebUrl || null;
  const missingWebUrl = !repositoryWebUrl;
  const unsupported = isUnsupportedPlatformWebUrl(repositoryWebUrl);

  async function handleFetchRemoteBranches() {
    if (!panel.repoPath || remoteLoading) {
      return;
    }
    setRemoteLoading(true);
    setErrorText(null);
    try {
      const [branchOverview, defaultBase] = await Promise.all([
        fetchBranchOverview(panel.repoPath),
        fetchDefaultBaseRef(panel.repoPath)
      ]);
      const preferredRemoteName = (defaultBase && defaultBase.remoteName) || 'origin';
      const remoteBranchPrefix = `${preferredRemoteName}/`;
      const fetchedList = Array.from(
        new Set(
          (branchOverview.remoteBranches || [])
            .filter((remoteBranchName) => remoteBranchName.startsWith(remoteBranchPrefix))
            .map((remoteBranchName) => remoteBranchName.slice(remoteBranchPrefix.length))
            .filter(Boolean)
        )
      );
      setRemoteBranches(fetchedList);
      setRemoteLoaded(true);
      if (fetchedList.length === 0) {
        setErrorText('该仓库未查询到可用的远程分支');
      } else if (!targetBranch) {
        const defaultBaseRef = (defaultBase && defaultBase.baseRef) || '';
        const detectedTarget = defaultBaseRef.startsWith(remoteBranchPrefix)
          ? defaultBaseRef.slice(remoteBranchPrefix.length)
          : fetchedList[0];
        setTargetBranch(detectedTarget || '');
      }
    } catch (branchLoadError) {
      setErrorText(branchLoadError.message || '拉取远程分支失败');
    } finally {
      setRemoteLoading(false);
    }
  }

  function handleAddPresetBranch() {
    const trimmed = newPresetInput.trim();
    if (!trimmed) {
      return;
    }
    if (!presetBranches.includes(trimmed)) {
      const next = [...presetBranches, trimmed];
      setPresetBranches(next);
      savePresetBranches(next);
    }
    setTargetBranch(trimmed);
    setNewPresetInput('');
  }

  function handleRemovePresetBranch(branchToRemove) {
    const next = presetBranches.filter((item) => item !== branchToRemove);
    setPresetBranches(next);
    savePresetBranches(next);
  }

  function handleResetPresetBranches() {
    const next = [...DEFAULT_MR_PRESET_BRANCHES];
    setPresetBranches(next);
    savePresetBranches(next);
    if (!targetBranch) {
      setTargetBranch(resolveDefaultTargetBranch(next));
    }
  }

  function handleConfirmMergeRequest() {
    const mergeRequestUrl = buildGitLabMergeRequestUrl({
      repositoryWebUrl,
      sourceBranch: panel.sourceBranch,
      targetBranch
    });
    if (!mergeRequestUrl) {
      setErrorText('缺少仓库地址或分支信息，无法生成合并请求链接');
      return;
    }
    window.open(mergeRequestUrl, '_blank', 'noopener');
    if (keepOpenAfterOpen) {
      setErrorText(null);
      setOpenedTargets((prev) => (prev.includes(targetBranch) ? prev : [...prev, targetBranch]));
      return;
    }
    onClose();
  }

  return (
    <div
      className="herdr-confirm-overlay"
      onClick={(clickEvent) => {
        clickEvent.stopPropagation();
        onClose();
      }}
    >
      <div className="herdr-confirm-dialog mr-dialog" onClick={(clickEvent) => clickEvent.stopPropagation()}>
        <div className="herdr-confirm-title">提 MR — {panel.projectName || '未命名项目'}</div>
        {missingWebUrl ? (
          <p className="herdr-confirm-text">该项目没有可用的远程仓库地址，无法生成合并请求链接。</p>
        ) : unsupported ? (
          <p className="herdr-confirm-text">{UNSUPPORTED_PLATFORM_MESSAGE}。</p>
        ) : (
          <>
            <p className="herdr-confirm-text">
              会打开 GitLab 的新建合并请求页，源分支、目标分支和标题都已预填；在页面上确认后点「创建合并请求」即可。
            </p>
            <div className="project-detail-line">
              <span className="detail-line-label">源分支</span>
              <span className="detail-line-value">{panel.sourceBranch}</span>
            </div>
            <div className="project-detail-line mr-target-line">
              <span className="detail-line-label">目标分支</span>
              <div className="detail-line-value mr-target-control">
                <div className="mr-preset-bar">
                  <div className="mr-preset-chips">
                    {presetBranches.map((branch) => {
                      const isActive = targetBranch === branch;
                      const isOpened = openedTargets.includes(branch);
                      return (
                        <span
                          key={branch}
                          className={`mr-preset-chip ${isActive ? 'is-active' : ''} ${isOpened ? 'is-opened' : ''}`}
                        >
                          <button
                            type="button"
                            className="mr-preset-chip-btn"
                            title={isOpened ? `本次已打开 ${branch} 的 MR 创建页` : undefined}
                            onClick={() => setTargetBranch(branch)}
                          >
                            {isOpened ? <span className="mr-preset-opened-mark">✓</span> : null}
                            {branch}
                          </button>
                          {editingPresets ? (
                            <button
                              type="button"
                              className="mr-preset-chip-remove"
                              title={`删除预选分支 ${branch}`}
                              aria-label={`删除预选分支 ${branch}`}
                              onClick={() => handleRemovePresetBranch(branch)}
                            >
                              ×
                            </button>
                          ) : null}
                        </span>
                      );
                    })}
                    <button
                      type="button"
                      className={`mr-preset-manage-btn ${editingPresets ? 'is-active' : ''}`}
                      onClick={() => setEditingPresets((prev) => !prev)}
                    >
                      {editingPresets ? '完成' : '配置'}
                    </button>
                  </div>
                  {editingPresets ? (
                    <div className="mr-preset-editor">
                      <input
                        type="text"
                        className="mr-preset-input"
                        value={newPresetInput}
                        placeholder="输入分支名，回车添加"
                        onChange={(e) => setNewPresetInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddPresetBranch();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="button-secondary mr-preset-editor-btn"
                        disabled={!newPresetInput.trim()}
                        onClick={handleAddPresetBranch}
                      >
                        添加
                      </button>
                      <button
                        type="button"
                        className="button-secondary mr-preset-editor-btn"
                        onClick={handleResetPresetBranches}
                      >
                        恢复默认
                      </button>
                    </div>
                  ) : null}
                </div>
                <div className="mr-target-select-row">
                  <div className="mr-target-select-wrap">
                    <SearchableSelect
                      value={targetBranch}
                      onChange={setTargetBranch}
                      placeholder={combinedBranchOptions.length === 0 ? '请添加预选或拉取远程分支' : '请选择目标分支'}
                      filterPlaceholder="输入筛选目标分支..."
                      emptyText="无匹配分支"
                      disabled={combinedBranchOptions.length === 0}
                      options={combinedBranchOptions}
                    />
                  </div>
                  <button
                    type="button"
                    className="button-secondary mr-fetch-remote-btn"
                    disabled={remoteLoading || !panel.repoPath}
                    title={
                      remoteLoaded
                        ? `已拉取 ${remoteBranches.length} 个远程分支，点击重新拉取`
                        : '按需拉取远程仓库分支并合并到下拉列表'
                    }
                    onClick={handleFetchRemoteBranches}
                  >
                    {remoteLoading ? '拉取中...' : remoteLoaded ? `刷新远程(${remoteBranches.length})` : '拉取远程分支'}
                  </button>
                </div>
              </div>
            </div>
            <div className="project-detail-line">
              <span className="detail-line-label">标题</span>
              <span className="detail-line-value">
                {targetBranch ? buildMergeRequestTitle(panel.sourceBranch, targetBranch) : '—'}
              </span>
            </div>
            {openedTargets.length > 0 ? (
              <div className="mr-opened-hint">
                已打开 MR：{openedTargets.join('、')}，可继续切换下一个目标分支
              </div>
            ) : null}
            {errorText ? <div className="alert-error">{errorText}</div> : null}
          </>
        )}
        <div className="herdr-confirm-actions mr-dialog-actions">
          {!missingWebUrl && !unsupported ? (
            <label
              className="mr-keep-open-toggle"
              title="开启后点击「打开 GitLab 创建页」不会关闭本弹窗，方便连续向多个目标分支提 MR"
            >
              <input
                type="checkbox"
                checked={keepOpenAfterOpen}
                onChange={(e) => setKeepOpenAfterOpen(e.target.checked)}
              />
              <span>提完不关闭弹窗</span>
            </label>
          ) : (
            <span />
          )}
          <div className="mr-dialog-action-btns">
            <button type="button" className="button-secondary" onClick={onClose}>
              {openedTargets.length > 0 ? '关闭' : '取消'}
            </button>
            {!missingWebUrl && !unsupported ? (
              <button
                type="button"
                className="button-primary"
                disabled={!targetBranch}
                onClick={handleConfirmMergeRequest}
              >
                打开 GitLab 创建页
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

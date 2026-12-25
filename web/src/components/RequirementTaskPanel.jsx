import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RequirementTaskForm } from './RequirementTaskForm.jsx';
import { RequirementTaskDetailDialog } from './RequirementTaskDetailDialog.jsx';
import { DependencyInstallDialog } from './DependencyInstallDialog.jsx';
import { TaskLifecycleTag } from './TaskLifecycleTag.jsx';
import { usePendingActions } from '../utils/usePendingActions.js';
import { formatDateTimeText } from '../utils/format-date-time.js';
import { toast } from '../utils/toast.js';
import {
  fetchRequirementTaskList,
  updateRequirementTask,
  deleteRequirementTask,
  restoreRequirementTask,
  permanentDeleteRequirementTask,
  generateRequirementWorkspace,
  fetchRequirementTaskLocate,
  fetchRequirementDependencyCheck,
  startRequirementIndependentInstall,
  restoreSharedDependencies,
  revealInExplorer,
  openDirectoryInEditor,
  openInHerdr,
  closeInHerdr,
  openInHerdrApp,
  closeHerdrAppSpace,
  fetchRequirementTaskPage,
  setRequirementLifecycle,
  reorderRequirementTasks
} from '../api/client.js';

// 时间格式统一走 Intl，不再手写 ISO 字符串截取
const formatTimeText = formatDateTimeText;

/**
 * 需求任务列表 tab：statusKey 与后端 status 查询参数一一对应。
 * 状态只有一个来源 lifecycle：
 * 待提测 = lifecycle ∈ {待开发, 开发中}；已提测 = 测试中；已发布 = 已发布；
 * 已删除 = deletedAt 有值（软删，独立 tab，不再混进业务 tab）。
 */
const REQUIREMENT_STATUS_TAB_LIST = [
  { statusKey: 'pending-test', label: '待提测' },
  { statusKey: 'tested', label: '已提测' },
  { statusKey: 'published', label: '已发布' },
  { statusKey: 'deleted', label: '已删除' },
  { statusKey: 'all', label: '全部' }
];

/** 默认停留在「待提测」 */
const DEFAULT_STATUS_TAB = 'pending-test';

/** 列表筛选默认值：不限阶段、按创建时间、不限日期 */
const DEFAULT_LIST_FILTER = { stageTag: '', timeField: 'createdAt', startDate: '', endDate: '' };

/** 阶段标签筛选项：value 为空表示不筛选，unset 表示记录尚未设置阶段标签 */
const STAGE_TAG_FILTER_OPTION_LIST = [
  { value: '', label: '全部阶段' },
  { value: '待开发', label: '待开发' },
  { value: '开发中', label: '开发中' },
  { value: '测试中', label: '测试中' },
  { value: '已发布', label: '已发布' }
  ];

/** 列表是否处于筛选态（阶段标签或日期任一非空） */
function hasActiveListFilter(listFilter) {
  return Boolean(listFilter.stageTag) || Boolean(listFilter.startDate) || Boolean(listFilter.endDate);
}

/** 由 YYYY-MM 推出该月最后一天的日期文本（YYYY-MM-DD），供「快捷月份」一键填充范围 */
function resolveMonthEndDateText(monthText) {
  const [yearText, monthNumberText] = monthText.split('-');
  const lastDayNumber = new Date(Number(yearText), Number(monthNumberText), 0).getDate();
  return `${monthText}-${String(lastDayNumber).padStart(2, '0')}`;
}

/** 把已应用的筛选条件描述成一行文案（如「开发中 · 创建时间 2026-11-01 ~ 2026-11-30」） */
function describeListFilter(listFilter) {
  const summaryPartList = [];
  if (listFilter.stageTag) {
    const stageTagOption = STAGE_TAG_FILTER_OPTION_LIST.find(
      (optionItem) => optionItem.value === listFilter.stageTag
    );
    summaryPartList.push(stageTagOption ? stageTagOption.label : listFilter.stageTag);
  }
  if (listFilter.startDate || listFilter.endDate) {
    const fieldText = listFilter.timeField === 'createdAt' ? '创建时间' : '更新时间';
    const rangeText = [listFilter.startDate, listFilter.endDate].filter(Boolean).join(' ~ ');
    summaryPartList.push(`${fieldText} ${rangeText}`);
  }
  return summaryPartList.join(' · ');
}

/**
 * 行内"更多"下拉：hover 展开、移出收起。
 * 菜单用 fixed 定位（JS 计算按钮位置），避免被表格滚动容器（overflow:auto）裁剪；
 * 底部空间不足时自动向上展开。fixed 元素在无 transform 祖先时不受 overflow 裁剪，
 * 且 DOM 仍在容器内，鼠标移向菜单不会触发 mouseleave。
 */
function RowActionsMore({ children }) {
  const triggerReference = useRef(null);
  const [dropdownStyle, setDropdownStyle] = useState(null);

  function updateDropdownPosition() {
    const triggerRect = triggerReference.current.getBoundingClientRect();
    const menuHeight = React.Children.count(children) * 33 + 10;
    let top = triggerRect.bottom;
    if (top + menuHeight > window.innerHeight - 8) {
      top = triggerRect.top - menuHeight;
    }
    setDropdownStyle({
      top: Math.max(8, top),
      left: Math.max(8, triggerRect.right - 140)
    });
  }

  return (
    <div
      className="actions-more"
      onMouseEnter={updateDropdownPosition}
      onMouseLeave={() => setDropdownStyle(null)}
    >
      <button ref={triggerReference} type="button" className="button-secondary actions-more-trigger">
        更多 <span className="actions-more-arrow">▾</span>
      </button>
      {dropdownStyle ? (
        <div className="actions-dropdown" style={dropdownStyle}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 跨需求分支冲突检测：同一主仓库在多个需求中被关联、且需求分支相同时视为冲突
 * （同一分支只能签出在一个 worktree，重复关联会互相抢占）。返回冲突键集合 `${repoPath}|${branchName}`。
 */
function buildConflictKeySet(taskList) {
  const keyTaskIdMap = {};
  taskList.forEach((taskEntry) => {
    (taskEntry.projectList || []).forEach((projectEntry) => {
      if (!projectEntry.repoPath) {
        return;
      }
      const conflictKey = `${String(projectEntry.repoPath).replace(/\//g, '\\').toLowerCase()}|${taskEntry.branchName}`;
      if (!keyTaskIdMap[conflictKey]) {
        keyTaskIdMap[conflictKey] = new Set();
      }
      keyTaskIdMap[conflictKey].add(taskEntry.id);
    });
  });
  const conflictKeySet = new Set();
  Object.entries(keyTaskIdMap).forEach(([conflictKey, taskIdSet]) => {
    if (taskIdSet.size > 1) {
      conflictKeySet.add(conflictKey);
    }
  });
  return conflictKeySet;
}

/** 汇总恢复时忽略文件/目录的复制结果：成功项列清单、失败项列原因，均无时不占位 */
function buildRestoreIgnoredCopyText(restoredWorktreeList) {
  const copiedTextList = restoredWorktreeList
    .filter((restoredItem) => restoredItem.ignoredCopyText)
    .map((restoredItem) => `${restoredItem.projectName}：${restoredItem.ignoredCopyText}`);
  const failedTextList = restoredWorktreeList
    .filter((restoredItem) => restoredItem.ignoredCopyErrorText)
    .map((restoredItem) => `${restoredItem.projectName}：${restoredItem.ignoredCopyErrorText}`);
  const summaryPartList = [];
  if (copiedTextList.length > 0) {
    summaryPartList.push(`忽略内容已复制（${copiedTextList.join('；')}）`);
  }
  if (failedTextList.length > 0) {
    summaryPartList.push(`忽略内容复制失败（${failedTextList.join('；')}）`);
  }
  return summaryPartList.join('；');
}

/** 从已勾选的需求列表中提取去重后的关联项目名（保留首次出现的顺序与大小写） */
function extractUniqueProjectNames(selectedTasks) {
  const seenLowerSet = new Set();
  const uniqueNameList = [];
  for (const taskEntry of selectedTasks || []) {
    for (const projectEntry of taskEntry?.projectList || []) {
      const rawName =
        String(projectEntry?.projectName || '').trim() ||
        String(projectEntry?.repoPath || projectEntry?.worktreePath || '')
          .replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .pop() ||
        '';
      const cleanedName = rawName.trim();
      if (!cleanedName) continue;
      const dedupeKey = cleanedName.toLowerCase();
      if (seenLowerSet.has(dedupeKey)) continue;
      seenLowerSet.add(dedupeKey);
      uniqueNameList.push(cleanedName);
    }
  }
  return uniqueNameList;
}

/** 需求任务面板：以需求为维度维护分支与多项目 worktree 列表，支持查看/编辑/删除/打开/工作区文件 */
export function RequirementTaskPanel({ initialBrowsePath, workspaceDirectory, workspaceLayoutEnabled }) {
  const [taskList, setTaskList] = useState([]);
  const [listError, setListError] = useState(null);
  // 列表时间筛选：draft 为输入中的条件，applied 为实际参与请求的条件（点「查询」才生效）
  const [listFilterDraft, setListFilterDraft] = useState({ ...DEFAULT_LIST_FILTER });
  const [listFilterApplied, setListFilterApplied] = useState({ ...DEFAULT_LIST_FILTER });
  // 查询条件面板默认收起（避免长期占位），点「筛选」展开；快捷月份（YYYY-MM）仅用于一键填充日期范围
  const [filterPanelExpanded, setFilterPanelExpanded] = useState(false);
  const [quickMonthText, setQuickMonthText] = useState('');
  // 状态 tab 与分页：pending-test（待提测，默认）/ tested（已提测）/ published（已发布）/ all（全部）
  const [activeStatusTab, setActiveStatusTab] = useState(DEFAULT_STATUS_TAB);
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 20;
  const [totalTasks, setTotalTasks] = useState(0);
  const [formState, setFormState] = useState(null); // null | { mode: 'new' } | { mode: 'edit', record }
  // 需求明细弹窗当前展示的任务 id（null 表示弹窗关闭）
  const [detailDialogTaskId, setDetailDialogTaskId] = useState(null);
  const [confirmDeleteTask, setConfirmDeleteTask] = useState(null);
  const [confirmPermanentTask, setConfirmPermanentTask] = useState(null);
  // 删除/彻底删除确认弹窗：强制删除勾选（有未提交修改时丢弃修改）与失败详情（弹窗内展示并引导重试）
  const [deleteForceChecked, setDeleteForceChecked] = useState(false);
  const [deleteFailedMessage, setDeleteFailedMessage] = useState(null);
  const [permanentForceChecked, setPermanentForceChecked] = useState(false);
  const [permanentFailedMessage, setPermanentFailedMessage] = useState(null);
  // 需求总表的操作反馈统一走右上角悬浮通知，不再占顶部 DOM 流
  const setActionMessage = (payload) => {
    if (!payload || !payload.text) return;
    if (payload.type === 'error') toast.error(payload.text);
    else if (payload.type === 'warning') toast.warning(payload.text);
    else toast.success(payload.text);
  };
  // 需求任务面板：刷新进行中标记（禁用按钮 + spinner，明确告知刷新动作在执行）
  const [refreshing, setRefreshing] = useState(false);
  // 打开明细弹窗时按需获取的分支定位数据（taskId → locate 响应）
  const [locateDataMap, setLocateDataMap] = useState({});
  // 打开明细弹窗时按需获取的依赖检查数据（taskId → dependency-check 响应）
  const [dependencyDataMap, setDependencyDataMap] = useState({});
  // 各项目已启动的独立安装任务（`${taskId}:${projectIndex}` → { jobId, installMode }）
  const [installJobMap, setInstallJobMap] = useState({});
  // 独立安装选项弹窗：null | { taskEntry, projectIndex, projectEntry }
  const [installDialogState, setInstallDialogState] = useState(null);
  // 安装请求发起中的 key 集合（`${taskId}:${projectIndex}`），用于禁用按钮防连点
  const [installStartingKeyMap, setInstallStartingKeyMap] = useState({});
  // 恢复共享进行中（同步长操作：删独立 node_modules + 重建 junction，可能耗时较久）
  const [sharedRestoreKeyMap, setSharedRestoreKeyMap] = useState({});
  // 安装任务运行中（启动成功 → 任务落终态），用于依赖行按钮禁用与 loading 反馈
  const [installRunningKeyMap, setInstallRunningKeyMap] = useState({});
  // 删除/彻底删除确认弹窗的提交中标记（确认按钮 spinner 与禁用）
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);
  const [permanentDeleting, setPermanentDeleting] = useState(false);
  // 恢复 / 工作区重新生成 / 打开与显示 等异步按钮的 pending 管理
  const restorePending = usePendingActions();
  const workspaceRegenPending = usePendingActions();
  const pathActionPending = usePendingActions();
  // 备注就地编辑：编辑中的任务 id 与草稿文本（列表行内直接改，无需进编辑表单）
  const [remarkEditingTaskId, setRemarkEditingTaskId] = useState(null);
  const [remarkEditingText, setRemarkEditingText] = useState('');
  const [remarkSaving, setRemarkSaving] = useState(false);
  // 「已提测」Tab 批量勾选汇总关联项目
  const isTestedTab = activeStatusTab === 'tested';
  const [selectedTestedTaskIdList, setSelectedTestedTaskIdList] = useState([]);
  const [projectSummaryDialog, setProjectSummaryDialog] = useState(null);
  const selectAllCheckboxRef = useRef(null);
  // 跨需求分支冲突：同一项目仓库在不同需求中关联了相同分支
  const conflictProjectKeySet = useMemo(() => buildConflictKeySet(taskList), [taskList]);
  // 明细弹窗当前展示的任务对象（随列表刷新自动取最新数据；任务被移除时弹窗自然关闭）
  const detailDialogTaskEntry = useMemo(
    () => taskList.find((taskEntryItem) => taskEntryItem.id === detailDialogTaskId) || null,
    [taskList, detailDialogTaskId]
  );

  // 切换离开「已提测」Tab 时清空勾选；在「已提测」刷新/翻页后仅保留当前列表内存在的已选项
  useEffect(() => {
    if (!isTestedTab) {
      setSelectedTestedTaskIdList([]);
      return;
    }
    const validIdSet = new Set(taskList.map((item) => item.id));
    setSelectedTestedTaskIdList((prevList) => {
      const filtered = prevList.filter((id) => validIdSet.has(id));
      return filtered.length === prevList.length ? prevList : filtered;
    });
  }, [isTestedTab, taskList]);

  const selectedTestedTaskIdSet = useMemo(
    () => new Set(selectedTestedTaskIdList),
    [selectedTestedTaskIdList]
  );
  const isAllTestedSelected =
    isTestedTab && taskList.length > 0 && selectedTestedTaskIdList.length === taskList.length;
  const isSomeTestedSelected =
    isTestedTab &&
    selectedTestedTaskIdList.length > 0 &&
    selectedTestedTaskIdList.length < taskList.length;

  useEffect(() => {
    if (selectAllCheckboxRef.current) {
      selectAllCheckboxRef.current.indeterminate = isSomeTestedSelected;
    }
  }, [isSomeTestedSelected]);

  function handleToggleTestedTaskSelection(taskId) {
    setSelectedTestedTaskIdList((prevList) =>
      prevList.includes(taskId) ? prevList.filter((id) => id !== taskId) : [...prevList, taskId]
    );
  }

  function handleToggleSelectAllTestedTasks() {
    if (isAllTestedSelected) {
      setSelectedTestedTaskIdList([]);
    } else {
      setSelectedTestedTaskIdList(taskList.map((item) => item.id));
    }
  }

  function handleOpenProjectSummaryDialog() {
    if (selectedTestedTaskIdList.length === 0) {
      setActionMessage({ type: 'warning', text: '请先勾选至少一条已提测需求。' });
      return;
    }
    const selectedTasks = taskList.filter((item) => selectedTestedTaskIdSet.has(item.id));
    const uniqueProjectList = extractUniqueProjectNames(selectedTasks);
    setProjectSummaryDialog({
      selectedTaskCount: selectedTasks.length,
      projectCount: uniqueProjectList.length,
      text: uniqueProjectList.join('\n')
    });
  }

  function refreshTaskList() {
    return fetchRequirementTaskPage({
      status: activeStatusTab,
      page: currentPage,
      pageSize,
      stageTag: listFilterApplied.stageTag,
      timeField: listFilterApplied.timeField,
      startDate: listFilterApplied.startDate,
      endDate: listFilterApplied.endDate
    })
      .then((listData) => {
        const nextTasks = listData.tasks || [];
        const nextTotal = listData.total || 0;
        if (currentPage > 1 && nextTasks.length === 0 && nextTotal > 0) {
          setCurrentPage(Math.max(1, Math.ceil(nextTotal / pageSize)));
          return;
        }
        setTaskList(nextTasks);
        setTotalTasks(nextTotal);
        setListError(null);
      })
      .catch((loadError) => {
        setListError(loadError.message);
        toast.error(`加载需求列表失败：${loadError.message}`);
      });
  }

  useEffect(() => {
    refreshTaskList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeStatusTab, currentPage, listFilterApplied]);

  /** 应用时间筛选：回到第 1 页并按新条件重新查询，随后收起筛选面板给列表腾位置 */
  function handleApplyListFilter() {
    setCurrentPage(1);
    setListFilterApplied({ ...listFilterDraft });
    setFilterPanelExpanded(false);
  }

  /** 重置时间筛选：清空字段、日期与快捷月份后重新查询 */
  function handleResetListFilter() {
    setListFilterDraft({ ...DEFAULT_LIST_FILTER });
    setQuickMonthText('');
    setCurrentPage(1);
    setListFilterApplied({ ...DEFAULT_LIST_FILTER });
  }

  /** 更新时间筛选草稿的单个字段（timeField / startDate / endDate）；手改日期时清掉快捷月份，避免两处显示不一致 */
  function handleListFilterDraftChange(fieldName, fieldValue) {
    if (fieldName === 'startDate' || fieldName === 'endDate') {
      setQuickMonthText('');
    }
    setListFilterDraft((previousFilter) => ({ ...previousFilter, [fieldName]: fieldValue }));
  }

  /** 快捷月份：选中某月即把范围填成该月首末日（仍需点「查询」才生效） */
  function handleQuickMonthChange(monthText) {
    setQuickMonthText(monthText);
    if (!monthText) {
      return;
    }
    setListFilterDraft((previousFilter) => ({
      ...previousFilter,
      startDate: `${monthText}-01`,
      endDate: resolveMonthEndDateText(monthText)
    }));
  }

  function handleSaved(responseData) {
    setFormState(null);
    let messageText = '需求任务已保存。';
    const workspaceFilePath = responseData && responseData.workspace && responseData.workspace.workspaceFilePath;
    if (workspaceFilePath) {
      messageText += ` 工作区文件：${workspaceFilePath}`;
      const excludedProjectList = (responseData.workspace && responseData.workspace.excludedProjectList) || [];
      if (excludedProjectList.length > 0) {
        messageText += `（未纳入：${excludedProjectList
          .map((excludedProject) => `${excludedProject.projectName}(${excludedProject.reason})`)
          .join('、')}）`;
      }
    } else if (responseData && responseData.workspace === null) {
      messageText += ' 未生成工作区文件。';
    }
    setActionMessage({ type: 'success', text: messageText });
    refreshTaskList();
  }

  async function handleRegenerateWorkspace(taskId) {
    await workspaceRegenPending.run(`ws-regen:${taskId}`, async () => {
      try {
        const regenerateResult = await generateRequirementWorkspace(taskId);
        const workspaceResult = regenerateResult.workspace || {};
        let messageText = `工作区文件已生成：${workspaceResult.workspaceFilePath || ''}`;
        const excludedProjectList = workspaceResult.excludedProjectList || [];
        if (excludedProjectList.length > 0) {
          messageText += `（未纳入：${excludedProjectList
            .map((excludedProject) => `${excludedProject.projectName}(${excludedProject.reason})`)
            .join('、')}）`;
        }
        setActionMessage({ type: 'success', text: messageText });
        refreshTaskList();
      } catch (regenerateError) {
        setActionMessage({ type: 'error', text: regenerateError.message });
      }
    });
  }

  /** 打开需求明细弹窗；打开时实时获取分支定位与依赖检查数据 */
  function handleOpenDetailDialog(taskEntry) {
    setDetailDialogTaskId(taskEntry.id);
    loadDetailDialogData(taskEntry.id);
  }

  /** 关闭需求明细弹窗 */
  function handleCloseDetailDialog() {
    setDetailDialogTaskId(null);
  }

  /** 拉取指定需求的分支定位与依赖检查数据（明细弹窗与手动刷新共用）；返回全部完成的 Promise */
  function loadDetailDialogData(taskId) {
    return Promise.all([
      fetchRequirementTaskLocate(taskId)
        .then((locateData) => setLocateDataMap((previousMap) => ({ ...previousMap, [taskId]: locateData })))
        .catch((locateError) => setActionMessage({ type: 'error', text: `分支定位失败: ${locateError.message}` })),
      fetchRequirementDependencyCheck(taskId)
        .then((dependencyData) =>
          setDependencyDataMap((previousMap) => ({ ...previousMap, [taskId]: dependencyData }))
        )
        .catch((dependencyError) => setActionMessage({ type: 'error', text: `依赖检查失败: ${dependencyError.message}` }))
    ]);
  }

  /** 刷新：需求列表 + 明细弹窗的分支定位与依赖检查一并重拉，期间按钮展示 loading；同时清掉上一次操作的提示 */
  /** 复制文本到剪贴板（http 局域网环境降级 execCommand）；labelText 用于成功提示（分支名/需求名称） */
  async function handleCopyText(copyText, labelText) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(copyText);
      } else {
        const helperTextArea = document.createElement('textarea');
        helperTextArea.value = copyText;
        helperTextArea.style.position = 'fixed';
        helperTextArea.style.opacity = '0';
        document.body.appendChild(helperTextArea);
        helperTextArea.select();
        document.execCommand('copy');
        document.body.removeChild(helperTextArea);
      }
      setActionMessage({ type: 'success', text: `已复制${labelText}: ${copyText}` });
    } catch (copyError) {
      setActionMessage({ type: 'error', text: '复制失败: ' + copyError.message });
    }
  }

  /** 上移/下移排序：乐观更新本地顺序，持久化到后端 */
  function handleMoveTask(taskEntry, direction) {
    const currentIndex = taskList.findIndex((taskEntryItem) => taskEntryItem.id === taskEntry.id);
    const targetIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;
    if (targetIndex < 0 || targetIndex >= taskList.length) {
      return;
    }
    const reorderedList = [...taskList];
    const [movedEntry] = reorderedList.splice(currentIndex, 1);
    reorderedList.splice(targetIndex, 0, movedEntry);
    setTaskList(reorderedList);
    reorderRequirementTasks(reorderedList.map((taskEntryItem) => taskEntryItem.id)).catch((reorderError) => {
      setActionMessage({ type: 'error', text: '排序保存失败: ' + reorderError.message });
      refreshTaskList();
    });
  }

  /** 设置生命周期（待开发 / 开发中 / 测试中 / 已发布）：状态的唯一写入入口 */
  async function handleSetLifecycle(taskEntry, lifecycle) {
    try {
      await setRequirementLifecycle(taskEntry.id, lifecycle);
      if (lifecycle !== '测试中') {
        setSelectedTestedTaskIdList((prev) => prev.filter((id) => id !== taskEntry.id));
      }
      setActionMessage({ type: 'success', text: `已切换生命周期：${lifecycle}` });
      await refreshTaskList();
      return { ok: true, text: `已切换生命周期：${lifecycle}` };
    } catch (lifecycleError) {
      setActionMessage({ type: 'error', text: lifecycleError.message });
      return { ok: false, text: lifecycleError.message };
    }
  }
  async function handleRefreshAll() {
    if (refreshing) {
      return;
    }
    setRefreshing(true);
    setActionMessage(null);
    try {
      await Promise.all([
        refreshTaskList(),
        detailDialogTaskId ? loadDetailDialogData(detailDialogTaskId) : Promise.resolve()
      ]);
    } finally {
      setRefreshing(false);
    }
  }

  /** 按 key 增删布尔标记的通用写法（loading/运行态集合用） */
  function setKeyFlag(mapSetter, actionKey, flagValue) {
    mapSetter((previousMap) => {
      const nextMap = { ...previousMap };
      if (flagValue) {
        nextMap[actionKey] = true;
      } else {
        delete nextMap[actionKey];
      }
      return nextMap;
    });
  }

  /** 对项目 worktree 发起独立安装（共享 junction 会先断开再安装；customScriptText 非空走自定义脚本） */
  async function handleStartIndependentInstall(taskEntry, projectIndex, projectEntry, customScriptText) {
    const installActionKey = `${taskEntry.id}:${projectIndex}`;
    setInstallStartingKeyMap((previousMap) => ({ ...previousMap, [installActionKey]: true }));
    try {
      const installResult = await startRequirementIndependentInstall(
        taskEntry.id,
        projectEntry.worktreePath,
        customScriptText
      );
      setInstallJobMap((previousMap) => ({
        ...previousMap,
        [installActionKey]: { jobId: installResult.jobId, installMode: installResult.installMode }
      }));
      // 任务运行中：依赖行按钮进入「安装中...」禁用态，落终态后由 onFinished 解除并刷新
      setKeyFlag(setInstallRunningKeyMap, installActionKey, true);
      const installModeText = installResult.installMode === 'custom' ? '自定义脚本安装' : '默认安装';
      setActionMessage({
        type: 'success',
        text: `${installModeText}任务已启动（${installResult.packageManager}${installResult.junctionRemoved ? '，已断开共享链接' : ''}），日志见下方；完成后状态自动刷新。`
      });
      setInstallDialogState(null);
      refreshDependencyCheck(taskEntry.id);
    } catch (installError) {
      // 409 等错误保留弹窗，方便用户看到原因后直接重试或取消
      setActionMessage({ type: 'error', text: installError.message });
    } finally {
      setInstallStartingKeyMap((previousMap) => {
        const nextMap = { ...previousMap };
        delete nextMap[installActionKey];
        return nextMap;
      });
    }
  }

  /**
   * 在 herdr 里打开（或复用）当前需求的工作区：工作目录取工作区文件所在目录。
   * 返回 { ok, text } 供弹窗就地展示结果（弹窗遮罩会盖住列表顶部提示）。
   */
  async function handleOpenInHerdr(targetPath, label, startServer = false) {
    return pathActionPending.run(`herdr:${targetPath}`, async () => {
      try {
        const herdrResult = await openInHerdr(targetPath, label, startServer);
        // 服务未启动：把决定权交回界面，由确认弹窗决定是否拉起 herdr
        if (herdrResult.needsServerStart) {
          return { ok: true, needsServerStart: true, text: '' };
        }
        // clientAction：launched = 刚拉起终端窗口，activated = 已把现有窗口切到前台
        const clientActionText =
          herdrResult.clientAction === 'launched'
            ? '，已启动 herdr 终端'
            : herdrResult.clientAction === 'activated'
              ? '，已切到 herdr 窗口'
              : '';
        return {
          ok: true,
          text: herdrResult.created
            ? `已在 herdr 新建工作区「${herdrResult.label}」${clientActionText}，目录：${herdrResult.targetPath}`
            : `已切换到 herdr 工作区「${herdrResult.label}」${clientActionText}`
        };
      } catch (herdrError) {
        return { ok: false, text: herdrError.message };
      }
    });
  }

  /** 在 herdr app（PC 客户端）里打开该需求的终端，工作目录取工作区文件所在目录 */
  async function handleOpenInHerdrApp(targetPath, label, taskId) {
    return pathActionPending.run(`herdr-app:${targetPath}`, async () => {
      try {
        const appResult = await openInHerdrApp(targetPath, label, taskId);
        const frontText = appResult.windowActivated ? '，已切到前台' : '（窗口未能激活，请手动切换）';
        const actionText = appResult.created
          ? `已在 herdr app 新建 space「${appResult.spaceName}」并切换过去`
          : `已切换到 herdr app 已有 space「${appResult.spaceName}」`;
        return {
          ok: true,
          text: `${actionText}${frontText}。目录：${appResult.targetPath}`
        };
      } catch (appError) {
        return { ok: false, text: appError.message };
      }
    });
  }

  /** 关闭该需求在 herdr app 里的 space（space 内的终端会一并结束） */
  async function handleCloseHerdrAppSpace(targetPath) {
    return pathActionPending.run(`herdr-app-close:${targetPath}`, async () => {
      try {
        const closeResult = await closeHerdrAppSpace(targetPath);
        return {
          ok: true,
          text: closeResult.closed
            ? `已关闭 herdr app space「${closeResult.spaceName}」（${closeResult.terminalCount} 个终端）`
            : closeResult.message || '未找到可关闭的 herdr app space'
        };
      } catch (closeError) {
        return { ok: false, text: closeError.message };
      }
    });
  }

  /** 关闭该需求在 herdr 里的工作区（删掉对应终端，工作区内窗格进程一并结束） */
  async function handleCloseInHerdr(targetPath, label) {
    return pathActionPending.run(`herdr-close:${targetPath}`, async () => {
      try {
        const closeResult = await closeInHerdr(targetPath, label);
        return {
          ok: true,
          text:
            closeResult.closedCount > 0
              ? `已关闭 herdr 工作区「${closeResult.label}」（${closeResult.closedCount} 个终端）`
              : closeResult.message || '未找到可关闭的 herdr 工作区'
        };
      } catch (closeError) {
        return { ok: false, text: closeError.message };
      }
    });
  }

  /** 在资源管理器中显示路径（文件定位选中，目录直接打开） */
  async function handleRevealPath(targetPath) {
    await pathActionPending.run(`reveal:${targetPath}`, async () => {
      try {
        await revealInExplorer(targetPath);
      } catch (revealError) {
        setActionMessage({ type: 'error', text: revealError.message });
      }
    });
  }

  /** 拼装删除失败详情：逐项目给出原因与未提交文件清单，并引导勾选强制删除重试 */
  function buildDeleteFailedText(deleteError) {
    const failedList = (deleteError.details && deleteError.details.failedList) || [];
    const detailLineList = failedList.map((failedItem) => {
      const uncommittedFileList = failedItem.uncommittedFiles || [];
      const fileText =
        uncommittedFileList.length > 0
          ? `；未提交内容（${uncommittedFileList.length} 处）：${uncommittedFileList
              .slice(0, 5)
              .join('、')}${uncommittedFileList.length > 5 ? ` 等` : ''}`
          : '';
      return `${failedItem.projectName}：${failedItem.reason}${fileText}`;
    });
    return [
      deleteError.message,
      ...detailLineList,
      deleteError.status === 409 ? '处理建议：先到 worktree 里提交或还原上述修改后重试；确认放弃修改可勾选“强制删除”后重试。' : ''
    ].filter(Boolean).join('\n');
  }

  async function handleDeleteConfirmed(taskEntry, forceRemoval) {
    setDeleteSubmitting(true);
    try {
      const deleteResult = await deleteRequirementTask(taskEntry.id, forceRemoval);
      const removedCount = (deleteResult.removedWorktreeList || []).length;
      setConfirmDeleteTask(null);
      setDeleteForceChecked(false);
      setDeleteFailedMessage(null);
      setDetailDialogTaskId((previousTaskId) => (previousTaskId === taskEntry.id ? null : previousTaskId));
      setActionMessage({
        type: 'success',
        text: `已删除需求任务并移除 ${removedCount} 个关联 worktree（含文件目录）；git 分支（本地与远程）均已保留，可点击“恢复”重建 worktree。`
      });
      refreshTaskList();
    } catch (deleteError) {
      // 失败时弹窗保留：详情与“强制删除”入口都在弹窗内，避免用户失去重试路径
      setDeleteFailedMessage(buildDeleteFailedText(deleteError));
      if (deleteError.status === 409) {
        refreshTaskList();
      }
    } finally {
      setDeleteSubmitting(false);
    }
  }

  async function handleRestore(taskEntry) {
    await restorePending.run(`restore:${taskEntry.id}`, async () => {
      try {
        const restoreResult = await restoreRequirementTask(taskEntry.id);
        const restoredWorktreeList = restoreResult.restoredWorktreeList || [];
        const skippedCount = (restoreResult.skippedWorktreeList || []).length;
        const branchSummaryText = restoredWorktreeList
          .map((restoredItem) => `${restoredItem.projectName}(${restoredItem.branchName})`)
          .join('、');
        const sharedDependencyCount = restoredWorktreeList.filter(
          (restoredItem) => restoredItem.dependencyAction === 'shared'
        ).length;
        const unhandledDependencyList = restoredWorktreeList.filter(
          (restoredItem) => restoredItem.dependencyAction !== 'shared'
        );
        const dependencySummaryText =
          restoredWorktreeList.length > 0
            ? `依赖：${sharedDependencyCount} 个已重建共享链接${
                unhandledDependencyList.length > 0
                  ? `，${unhandledDependencyList.length} 个未处理（${unhandledDependencyList
                      .map((restoredItem) => `${restoredItem.projectName}：${restoredItem.dependencyReason}`)
                      .join('；')}；可在明细中点“独立安装”）`
                  : ''
              }`
            : '';
        const ignoredCopySummaryText = buildRestoreIgnoredCopyText(restoredWorktreeList);
        setActionMessage({
          type: 'success',
          text: `恢复完成：重建 ${restoredWorktreeList.length} 个 worktree${branchSummaryText ? ` — ${branchSummaryText}` : ''}；${dependencySummaryText}${ignoredCopySummaryText ? `；${ignoredCopySummaryText}` : ''}${skippedCount ? `（${skippedCount} 个此前已恢复）` : ''}工作区文件已重新生成。`
        });
        refreshTaskList();
      } catch (restoreError) {
        const failedList = (restoreError.details && restoreError.details.failedList) || [];
        const failedReasonText = failedList
          .map((failedItem) => `${failedItem.projectName}：${failedItem.reason}`)
          .join('；');
        setActionMessage({
          type: 'error',
          text: `${restoreError.message}${failedReasonText ? ` —— ${failedReasonText}` : ''}`
        });
      }
    });
  }

  /** 重新拉取指定需求的依赖检查数据（安装/恢复共享后刷新状态） */
  function refreshDependencyCheck(taskId) {
    fetchRequirementDependencyCheck(taskId)
      .then((dependencyData) =>
        setDependencyDataMap((previousMap) => ({ ...previousMap, [taskId]: dependencyData }))
      )
      .catch(() => {});
  }

  /**
   * 独立安装任务落终态：解除「安装中」标记并刷新依赖状态（无需手动刷新）；
   * 桌面端（Electron 壳注入）另发系统原生通知，浏览器模式无此桥接自动跳过。
   */
  function handleIndependentInstallFinished(taskEntry, projectIndex, projectEntry, finishStatus) {
    setKeyFlag(setInstallRunningKeyMap, `${taskEntry.id}:${projectIndex}`, false);
    refreshDependencyCheck(taskEntry.id);
    if (window.desktopBridge && typeof window.desktopBridge.notify === 'function') {
      const installSucceeded = finishStatus === 'success';
      window.desktopBridge.notify(
        installSucceeded ? '依赖安装完成' : '依赖安装失败',
        `${projectEntry.projectName}：${installSucceeded ? '可回到明细查看依赖状态' : '请在日志中排查失败原因'}`
      );
    }
  }

  /** 恢复共享：删除独立安装的 node_modules，重建与主仓库的 junction 共享（同步长操作，按钮带 loading） */
  async function handleRestoreShared(taskEntry, projectIndex, projectEntry) {
    const restoreActionKey = `${taskEntry.id}:${projectIndex}`;
    setKeyFlag(setSharedRestoreKeyMap, restoreActionKey, true);
    try {
      const restoreResult = await restoreSharedDependencies(taskEntry.id, projectEntry.worktreePath);
      setActionMessage({
        type: 'success',
        text: `已恢复共享主目录依赖${restoreResult.removedIndependentModules ? '（独立安装的 node_modules 已移除）' : ''}。`
      });
      refreshDependencyCheck(taskEntry.id);
    } catch (restoreError) {
      setActionMessage({ type: 'error', text: restoreError.message });
    } finally {
      setKeyFlag(setSharedRestoreKeyMap, restoreActionKey, false);
    }
  }

  async function handlePermanentDeleteConfirmed(taskEntry, forceRemoval) {
    setPermanentDeleting(true);
    try {
      const deleteResult = await permanentDeleteRequirementTask(taskEntry.id, forceRemoval);
      const removedCount = (deleteResult.removedWorktreeList || []).length;
      setConfirmPermanentTask(null);
      setPermanentForceChecked(false);
      setPermanentFailedMessage(null);
      setDetailDialogTaskId((previousTaskId) => (previousTaskId === taskEntry.id ? null : previousTaskId));
      setActionMessage({
        type: 'success',
        text: `已彻底删除：任务记录与 ${removedCount} 个关联 worktree（含文件目录）均已移除${deleteResult.workspaceFileDeleted ? '，工作区文件一并删除' : ''}；git 分支（本地与远程）保留。`
      });
      refreshTaskList();
    } catch (deleteError) {
      // 失败时弹窗保留：详情与“强制删除”入口都在弹窗内
      setPermanentFailedMessage(buildDeleteFailedText(deleteError));
      if (deleteError.status === 409) {
        refreshTaskList();
      }
    } finally {
      setPermanentDeleting(false);
    }
  }

  async function handleOpenWorktree(worktreePath) {
    await pathActionPending.run(`open:${worktreePath}`, async () => {
      try {
        await openDirectoryInEditor(worktreePath);
        setActionMessage({ type: 'success', text: `已请求编辑器打开：${worktreePath}` });
      } catch (openError) {
        setActionMessage({ type: 'error', text: openError.message });
      }
    });
  }

  /** 备注就地编辑：进入编辑态（其余任务的编辑态自动关闭） */
  function handleStartRemarkEdit(taskEntry) {
    setRemarkEditingTaskId(taskEntry.id);
    setRemarkEditingText(taskEntry.reservedContent || '');
  }

  /**
   * 保存备注：复用需求更新接口，携带现有完整字段 + 新备注（generateWorkspace=false 不触发工作区文件重建）。
   * 保存成功后刷新列表并退出编辑态。
   */
  async function handleSaveRemark(taskEntry) {
    setRemarkSaving(true);
    try {
      await updateRequirementTask(taskEntry.id, {
        requirementName: taskEntry.requirementName || '',
        requirementUrl: taskEntry.requirementUrl,
        branchName: taskEntry.branchName,
        reservedContent: remarkEditingText.trim(),
        projectList: taskEntry.projectList,
        generateWorkspace: false
      });
      setRemarkEditingTaskId(null);
      setRemarkEditingText('');
      setActionMessage({ type: 'success', text: '备注已更新。' });
      refreshTaskList();
    } catch (saveError) {
      setActionMessage({ type: 'error', text: `备注保存失败: ${saveError.message}` });
    } finally {
      setRemarkSaving(false);
    }
  }

  return (
    <div>
      <header className="page-header">
        <h2 className="page-title">需求任务</h2>
        <p className="page-subtitle">按生命周期跟踪需求分支，点「查看」在右侧打开明细</p>
      </header>
      <div className="status-tab-row">
          {REQUIREMENT_STATUS_TAB_LIST.map((statusTabItem) => (
            <button
              key={statusTabItem.statusKey}
              type="button"
              className={
                activeStatusTab === statusTabItem.statusKey ? 'status-tab status-tab-active' : 'status-tab'
              }
              onClick={() => {
                setActiveStatusTab(statusTabItem.statusKey);
                setCurrentPage(1);
              }}
            >
              {statusTabItem.label}
            </button>
          ))}
          <div className="status-tab-actions">
            {isTestedTab ? (
              <>
                {selectedTestedTaskIdList.length > 0 ? (
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => setSelectedTestedTaskIdList([])}
                  >
                    清空勾选
                  </button>
                ) : null}
                <button
                  type="button"
                  className={selectedTestedTaskIdList.length > 0 ? 'button-primary' : 'button-secondary'}
                  disabled={selectedTestedTaskIdList.length === 0}
                  title={
                    selectedTestedTaskIdList.length > 0
                      ? '汇总勾选需求涉及的关联项目（自动去重并换行展示）'
                      : '请先在下方列表勾选需求'
                  }
                  onClick={handleOpenProjectSummaryDialog}
                >
                  {selectedTestedTaskIdList.length > 0
                    ? `生成关联项目 (${selectedTestedTaskIdList.length})`
                    : '生成关联项目'}
                </button>
              </>
            ) : null}
            <button
              type="button"
              className="button-primary"
              onClick={() => { setFormState({ mode: 'new' }); setActionMessage(null); }}
            >
              新建需求任务
            </button>
    
          <button type="button" className="button-secondary" disabled={refreshing} onClick={handleRefreshAll}>
            {refreshing ? (
              <span>
                <span className="button-spinner" />
                刷新中...
              </span>
            ) : (
              '刷新'
            )}
          </button>
          <button
            type="button"
            className={
              hasActiveListFilter(listFilterApplied)
                ? 'button-secondary filter-toggle-button filter-toggle-active'
                : 'button-secondary filter-toggle-button'
            }
            onClick={() => setFilterPanelExpanded((previousExpanded) => !previousExpanded)}
          >
            {filterPanelExpanded ? '收起筛选' : '筛选'}
          </button>
          </div>
        </div>

      {filterPanelExpanded ? (
        <div className="list-filter-row">
          <label className="filter-field">
            <span className="filter-label">任务状态</span>
            <select
              className="form-input filter-control"
              value={listFilterDraft.stageTag}
              onChange={(changeEvent) => handleListFilterDraftChange('stageTag', changeEvent.target.value)}
            >
              {STAGE_TAG_FILTER_OPTION_LIST.map((stageTagOption) => (
                <option key={stageTagOption.value || 'all'} value={stageTagOption.value}>
                  {stageTagOption.label}
                </option>
              ))}
            </select>
          </label>
          <label className="filter-field">
            <span className="filter-label">时间字段</span>
            <select
              className="form-input filter-control"
              value={listFilterDraft.timeField}
              onChange={(changeEvent) => handleListFilterDraftChange('timeField', changeEvent.target.value)}
            >
              <option value="createdAt">创建时间</option>
              <option value="updatedAt">更新时间</option>
            </select>
          </label>
          <label className="filter-field">
            <span className="filter-label">快捷月份</span>
            <input
              type="month"
              className="form-input filter-control"
              value={quickMonthText}
              onChange={(changeEvent) => handleQuickMonthChange(changeEvent.target.value)}
            />
          </label>
          <label className="filter-field">
            <span className="filter-label">开始日期</span>
            <input
              type="date"
              className="form-input filter-control"
              value={listFilterDraft.startDate}
              onChange={(changeEvent) => handleListFilterDraftChange('startDate', changeEvent.target.value)}
            />
          </label>
          <label className="filter-field">
            <span className="filter-label">结束日期</span>
            <input
              type="date"
              className="form-input filter-control"
              value={listFilterDraft.endDate}
              onChange={(changeEvent) => handleListFilterDraftChange('endDate', changeEvent.target.value)}
            />
          </label>
          <button type="button" className="button-primary" onClick={handleApplyListFilter}>
            查询
          </button>
          <button type="button" className="button-secondary" onClick={handleResetListFilter}>
            重置
          </button>
        </div>
      ) : hasActiveListFilter(listFilterApplied) ? (
        <div className="filter-collapsed-hint">
          当前筛选：{describeListFilter(listFilterApplied)}
          <button type="button" className="text-link-button" onClick={handleResetListFilter}>
            清除
          </button>
        </div>
      ) : null}

      {formState ? (
        <div className="picker-overlay">
          <div className="picker-dialog requirement-form-dialog" onClick={(clickEvent) => clickEvent.stopPropagation()}>
            <div className="picker-toolbar">
              <span className="picker-current-path">
                {formState.mode === 'edit' ? '编辑需求任务' : '新建需求任务'}
              </span>
              <button type="button" className="button-secondary" onClick={() => setFormState(null)}>
                关闭
              </button>
            </div>
            <div className="requirement-form-body">
              <RequirementTaskForm
                initialRecord={formState.mode === 'edit' ? formState.record : null}
                initialBrowsePath={initialBrowsePath}
                workspaceDirectory={workspaceDirectory}
                workspaceLayoutEnabled={workspaceLayoutEnabled}
                onCancel={() => setFormState(null)}
                onSaved={handleSaved}
              />
            </div>
          </div>
        </div>
      ) : null}

      {taskList.length === 0 && !listError && !formState ? (
        <div className="section-empty">暂无需求任务，点击“新建需求任务”创建第一条记录。</div>
      ) : null}



      {taskList.length > 0 ? (
        <div className="table-scroll">
        <table
          className={
            isTestedTab
              ? 'record-table requirement-task-table requirement-task-table-selectable'
              : 'record-table requirement-task-table'
          }
        >
          <thead>
            <tr>
              {isTestedTab ? (
                <th className="requirement-select-col">
                  <input
                    ref={selectAllCheckboxRef}
                    type="checkbox"
                    className="requirement-row-checkbox"
                    aria-label="全选当前页已提测需求"
                    title={isAllTestedSelected ? '取消全选' : '全选当前页'}
                    checked={isAllTestedSelected}
                    onChange={handleToggleSelectAllTestedTasks}
                  />
                </th>
              ) : null}
              <th>需求链接</th>
              <th>开发分支</th>
              <th>项目数</th>
              <th>时间（更新/创建）</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {taskList.map((taskEntry) => (
              <React.Fragment key={taskEntry.id}>
                <tr
                  className={
                    taskEntry.deletedAt
                      ? 'requirement-deleted-row'
                      : isTestedTab && selectedTestedTaskIdSet.has(taskEntry.id)
                        ? 'requirement-selected-row'
                        : ''
                  }
                >
                  {isTestedTab ? (
                    <td className="requirement-select-col">
                      <input
                        type="checkbox"
                        className="requirement-row-checkbox"
                        aria-label={`勾选需求 ${taskEntry.requirementName || taskEntry.branchName || taskEntry.id}`}
                        checked={selectedTestedTaskIdSet.has(taskEntry.id)}
                        onChange={() => handleToggleTestedTaskSelection(taskEntry.id)}
                      />
                    </td>
                  ) : null}
                  <td className="requirement-link-cell">
                    <div className="requirement-name-row">
                      <a href={taskEntry.requirementUrl} target="_blank" rel="noreferrer">
                        {taskEntry.requirementName || taskEntry.requirementUrl}
                      </a>
                      <button
                        type="button"
                        className="button-secondary copy-text-button"
                        title="复制需求名称"
                        onClick={() =>
                          handleCopyText(taskEntry.requirementName || taskEntry.requirementUrl, '需求名称')
                        }
                      >
                        复制
                      </button>
                    </div>
                    {taskEntry.deletedAt ? (
                      <div className="requirement-status-row">
                        <span
                          className="badge-status badge-deleted"
                          title={`删除于 ${formatTimeText(taskEntry.deletedAt)}${
                            taskEntry.lifecycleBeforeDelete ? ` · 删除前「${taskEntry.lifecycleBeforeDelete}」` : ''
                          }`}
                        >
                          已删除
                        </span>
                      </div>
                    ) : (
                      <div className="requirement-status-row">
                        <TaskLifecycleTag
                          currentLifecycle={taskEntry.lifecycle}
                          onSelectLifecycle={(nextLifecycle) => handleSetLifecycle(taskEntry, nextLifecycle)}
                        />
                      </div>
                    )}
                  </td>
                  <td>
                    <div className="branch-name-cell">
                      <span className="branch-name-text">{taskEntry.branchName}</span>
                      <button
                        type="button"
                        className="button-secondary copy-text-button"
                        title="复制分支名"
                        onClick={() => handleCopyText(taskEntry.branchName, '分支名')}
                      >
                        复制
                      </button>
                    </div>
                  </td>
                  <td>{taskEntry.projectList.length}</td>
                  <td className="time-cell">
                    <div className="time-line">
                      <span className="time-label">更新</span>
                      <span className="time-value">{formatTimeText(taskEntry.updatedAt)}</span>
                    </div>
                    <div className="time-line">
                      <span className="time-label">创建</span>
                      <span className="time-value">{formatTimeText(taskEntry.createdAt)}</span>
                    </div>
                  </td>
                  <td>
                    <div className="cell-actions">
                      <button
                        type="button"
                        className="button-secondary"
                        onClick={() => handleOpenDetailDialog(taskEntry)}
                      >
                        查看
                      </button>
                      {taskEntry.deletedAt ? (
                        <RowActionsMore>
                            <button
                              type="button"
                              className="actions-dropdown-item"
                              disabled={restorePending.isPending(`restore:${taskEntry.id}`)}
                              onClick={() => handleRestore(taskEntry)}
                            >
                              {restorePending.isPending(`restore:${taskEntry.id}`) ? '恢复中...' : '恢复'}
                            </button>
                            <button
                              type="button"
                              className="actions-dropdown-item dropdown-item-danger"
                              onClick={() => {
                                setConfirmPermanentTask(taskEntry);
                                setPermanentForceChecked(false);
                                setPermanentFailedMessage(null);
                              }}
                            >
                              彻底删除
                            </button>
                        </RowActionsMore>
                      ) : (
                        <RowActionsMore>
                            {activeStatusTab !== 'all' && taskEntry.lifecycle !== '已发布' ? (
                              <button
                                type="button"
                                className="actions-dropdown-item"
                                disabled={taskList.findIndex((taskEntryItem) => taskEntryItem.id === taskEntry.id) === 0}
                                onClick={() => handleMoveTask(taskEntry, 'up')}
                              >
                                上移
                              </button>
                            ) : null}
                            {activeStatusTab !== 'all' && taskEntry.lifecycle !== '已发布' ? (
                              <button
                                type="button"
                                className="actions-dropdown-item"
                                disabled={
                                  taskList.findIndex((taskEntryItem) => taskEntryItem.id === taskEntry.id) ===
                                  taskList.length - 1
                                }
                                onClick={() => handleMoveTask(taskEntry, 'down')}
                              >
                                下移
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="actions-dropdown-item"
                              onClick={() => { setFormState({ mode: 'edit', record: taskEntry }); setActionMessage(null); }}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="actions-dropdown-item dropdown-item-danger"
                              onClick={() => {
                                setConfirmDeleteTask(taskEntry);
                                setDeleteForceChecked(false);
                                setDeleteFailedMessage(null);
                              }}
                            >
                              删除
                            </button>
                        </RowActionsMore>
                      )}</div>
                  </td>
                </tr>
                {/* 备注行按需渲染：无备注且未在编辑时不占行，避免每条任务固定多一行 */}
                {taskEntry.reservedContent || remarkEditingTaskId === taskEntry.id ? (
                <tr className="remark-row">
                  <td colSpan={isTestedTab ? 6 : 5}>
                    {remarkEditingTaskId === taskEntry.id ? (
                      <div className="remark-edit-area">
                        <textarea
                          className="reserved-textarea"
                          value={remarkEditingText}
                          autoFocus
                          placeholder="填写需求背景、联调约定等（可留空）"
                          onChange={(changeEvent) => setRemarkEditingText(changeEvent.target.value)}
                        />
                        <div className="picker-footer">
                          <button
                            type="button"
                            className="button-secondary"
                            disabled={remarkSaving}
                            onClick={() => setRemarkEditingTaskId(null)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="button-primary"
                            disabled={remarkSaving}
                            onClick={() => handleSaveRemark(taskEntry)}
                          >
                            {remarkSaving ? '保存中...' : '保存备注'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="remark-line">
                        <span className="detail-line-label">备注</span>
                        <span
                          className={
                            taskEntry.reservedContent ? 'remark-text' : 'remark-text remark-text-empty'
                          }
                        >
                          {taskEntry.reservedContent || '（无备注）'}
                          <button
                            type="button"
                            className="remark-pencil"
                            title="编辑备注"
                            aria-label="编辑备注"
                            onClick={() => handleStartRemarkEdit(taskEntry)}
                          >
                            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
                              <path
                                d="M11.33 2.22a1.55 1.55 0 0 1 2.2 2.2L5.2 12.76l-3.03.82.82-3.03 8.34-8.33z"
                                stroke="currentColor"
                                strokeWidth="1.3"
                                strokeLinejoin="round"
                              />
                            </svg>
                          </button>
                        </span>
                      </div>
                    )}
                  </td>
                </tr>
                ) : null}
              </React.Fragment>
            ))}
          </tbody>
        </table>
        </div>
      ) : null}

      {totalTasks > 0 ? (
        <div className="pagination-row">
          <span className="pagination-total">共 {totalTasks} 条</span>
          <button
            type="button"
            className="button-secondary"
            disabled={currentPage <= 1}
            onClick={() => setCurrentPage(currentPage - 1)}
          >
            上一页
          </button>
          <span className="pagination-page">第 {currentPage} 页</span>
          <button
            type="button"
            className="button-secondary"
            disabled={currentPage * pageSize >= totalTasks}
            onClick={() => setCurrentPage(currentPage + 1)}
          >
            下一页
          </button>
        </div>
      ) : null}

      {detailDialogTaskEntry ? (
        <RequirementTaskDetailDialog
          requirementTask={detailDialogTaskEntry}
          locateTaskResponse={locateDataMap[detailDialogTaskEntry.id]}
          dependencyTaskResponse={dependencyDataMap[detailDialogTaskEntry.id]}
          conflictProjectKeySet={conflictProjectKeySet}
          installJobEntryMap={installJobMap}
          installRunningKeyMap={installRunningKeyMap}
          sharedRestoreKeyMap={sharedRestoreKeyMap}
          pathActionPending={pathActionPending}
          workspaceRegenerationPending={workspaceRegenPending}
          onClose={handleCloseDetailDialog}
          onOpenDirectory={handleOpenWorktree}
          onRevealPath={handleRevealPath}
          onOpenInHerdr={handleOpenInHerdr}
          onCloseInHerdr={handleCloseInHerdr}
          onOpenInHerdrApp={handleOpenInHerdrApp}
          onCloseHerdrAppSpace={handleCloseHerdrAppSpace}
          onSetLifecycle={handleSetLifecycle}
          onRegenerateWorkspace={handleRegenerateWorkspace}
          onRestoreShared={(projectIndex, projectEntry) =>
            handleRestoreShared(detailDialogTaskEntry, projectIndex, projectEntry)
          }
          onRequestIndependentInstall={(projectIndex, projectEntry) =>
            setInstallDialogState({ taskEntry: detailDialogTaskEntry, projectIndex, projectEntry })
          }
          onInstallFinished={(projectIndex, projectEntry, finishStatus) =>
            handleIndependentInstallFinished(detailDialogTaskEntry, projectIndex, projectEntry, finishStatus)
          }
        />
      ) : null}

      {confirmDeleteTask ? (
        <div className="picker-overlay">
          <div className="picker-dialog" onClick={(clickEvent) => clickEvent.stopPropagation()}>
            <div className="picker-toolbar">
              <span className="picker-current-path">删除需求任务确认</span>
              <button type="button" className="button-secondary" onClick={() => setConfirmDeleteTask(null)}>
                取消
              </button>
            </div>
            {deleteFailedMessage ? <div className="alert-error">{deleteFailedMessage}</div> : null}
            <div className="alert-warning">
              <div>执行删除将会做以下事情：</div>
              <div>
                1. 删除该需求关联的 {confirmDeleteTask.projectList.filter((p) => p.worktreePath).length} 个
                worktree，并一并删除 worktree 的文件目录：
              </div>
              <pre className="conflict-file-view">
                {confirmDeleteTask.projectList
                  .filter((projectEntry) => projectEntry.worktreePath)
                  .map((projectEntry) => `${projectEntry.projectName}：${projectEntry.worktreePath}`)
                  .join('\n') || '（无已关联的 worktree）'}
              </pre>
              <div>
                2. <b>git 分支不受影响</b>：本地与远程分支均会保留，删除后可随时点击“恢复”按原路径重建 worktree（目录会重新生成）。
              </div>
            </div>
            <label className="radio-label">
              <input
                type="checkbox"
                checked={deleteForceChecked}
                onChange={(changeEvent) => setDeleteForceChecked(changeEvent.target.checked)}
              />
              强制删除（worktree 存在未提交修改时直接丢弃，不可恢复；建议先提交或还原）
            </label>
            <div className="picker-footer">
              <button type="button" className="button-secondary" onClick={() => setConfirmDeleteTask(null)}>
                取消
              </button>
              <button
                type="button"
                className={deleteForceChecked ? 'button-danger' : 'button-primary'}
                disabled={deleteSubmitting}
                onClick={() => handleDeleteConfirmed(confirmDeleteTask, deleteForceChecked)}
              >
                {deleteSubmitting ? (
                  <span>
                    <span className="button-spinner" />
                    删除中...
                  </span>
                ) : deleteForceChecked ? (
                  '确认强制删除'
                ) : (
                  '确认删除'
                )}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {confirmPermanentTask ? (
        <div className="picker-overlay">
          <div className="picker-dialog" onClick={(clickEvent) => clickEvent.stopPropagation()}>
            <div className="picker-toolbar">
              <span className="picker-current-path">彻底删除确认（不可恢复）</span>
              <button type="button" className="button-secondary" onClick={() => setConfirmPermanentTask(null)}>
                取消
              </button>
            </div>
            {permanentFailedMessage ? <div className="alert-error">{permanentFailedMessage}</div> : null}
            <div className="alert-error">
              <div>执行彻底删除将会做以下事情，且<b>无法恢复</b>：</div>
              <div>
                1. 删除该需求关联的 {confirmPermanentTask.projectList.filter((p) => p.worktreePath).length} 个
                worktree，并一并删除 worktree 的文件目录：
              </div>
              <pre className="conflict-file-view">
                {confirmPermanentTask.projectList
                  .filter((projectEntry) => projectEntry.worktreePath)
                  .map((projectEntry) => `${projectEntry.projectName}：${projectEntry.worktreePath}`)
                  .join('\n') || '（无已关联的 worktree）'}
              </pre>
              <div>2. 删除需求任务记录本身与工作区文件（{confirmPermanentTask.workspaceFilePath || '无'}）。</div>
              <div>
                3. <b>git 分支不受影响</b>：本地与远程分支均会保留（如需连分支一起清理，请用 git 命令自行处理）。
              </div>
            </div>
            <label className="radio-label">
              <input
                type="checkbox"
                checked={permanentForceChecked}
                onChange={(changeEvent) => setPermanentForceChecked(changeEvent.target.checked)}
              />
              强制删除（worktree 存在未提交修改时直接丢弃，不可恢复；建议先提交或还原）
            </label>
            <div className="picker-footer">
              <button type="button" className="button-secondary" onClick={() => setConfirmPermanentTask(null)}>
                取消
              </button>
              <button
                type="button"
                className="button-danger"
                disabled={permanentDeleting}
                onClick={() => handlePermanentDeleteConfirmed(confirmPermanentTask, permanentForceChecked)}
              >
                {permanentDeleting ? (
                  <span>
                    <span className="button-spinner" />
                    删除中...
                  </span>
                ) : (
                  '确认彻底删除'
                )}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {projectSummaryDialog ? (
        <div className="picker-overlay" onClick={() => setProjectSummaryDialog(null)}>
          <div
            className="picker-dialog tested-projects-summary-dialog"
            onClick={(clickEvent) => clickEvent.stopPropagation()}
          >
            <div className="picker-toolbar">
              <span className="picker-current-path">关联项目汇总</span>
              <button
                type="button"
                className="button-secondary"
                onClick={() => setProjectSummaryDialog(null)}
              >
                关闭
              </button>
            </div>
            <div className="tested-projects-summary-body">
              <div className="tested-projects-summary-meta">
                已勾选 <strong>{projectSummaryDialog.selectedTaskCount}</strong> 条已提测需求，去重后共涉及{' '}
                <strong>
                  {projectSummaryDialog.text
                    .split(/\r?\n/)
                    .map((line) => line.trim())
                    .filter(Boolean).length}
                </strong>{' '}
                个项目（每行一个，可直接编辑微调）：
              </div>
              <textarea
                className="tested-projects-summary-textarea"
                rows={Math.max(5, Math.min(14, projectSummaryDialog.text.split(/\r?\n/).length + 1))}
                value={projectSummaryDialog.text}
                placeholder="所选需求暂无关联项目"
                onChange={(changeEvent) =>
                  setProjectSummaryDialog((prev) =>
                    prev ? { ...prev, text: changeEvent.target.value } : prev
                  )
                }
              />
            </div>
            <div className="picker-footer">
              <button
                type="button"
                className="button-secondary"
                onClick={() => setProjectSummaryDialog(null)}
              >
                关闭
              </button>
              <button
                type="button"
                className="button-primary"
                disabled={!projectSummaryDialog.text.trim()}
                onClick={() => handleCopyText(projectSummaryDialog.text.trim(), '关联项目清单')}
              >
                一键复制
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {installDialogState ? (
        <DependencyInstallDialog
          projectName={installDialogState.projectEntry.projectName || '（未命名项目）'}
          worktreePath={installDialogState.projectEntry.worktreePath}
          packageManagerName={
            dependencyDataMap[installDialogState.taskEntry.id] &&
            dependencyDataMap[installDialogState.taskEntry.id].projectList[installDialogState.projectIndex]
              ? dependencyDataMap[installDialogState.taskEntry.id].projectList[installDialogState.projectIndex]
                  .packageManager
              : null
          }
          submitting={Boolean(
            installStartingKeyMap[
              `${installDialogState.taskEntry.id}:${installDialogState.projectIndex}`
            ]
          )}
          onCancel={() => setInstallDialogState(null)}
          onConfirmInstall={(customScriptText) =>
            handleStartIndependentInstall(
              installDialogState.taskEntry,
              installDialogState.projectIndex,
              installDialogState.projectEntry,
              customScriptText
            )
          }
        />
      ) : null}
    </div>
  );
}

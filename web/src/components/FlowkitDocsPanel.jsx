import React, { useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import {
  fetchFlowkitFile,
  fetchFlowkitOverview,
  fetchFlowkitTaskDetail,
  openFlowkitFileInEditor
} from '../api/client.js';
import { usePendingActions } from '../utils/usePendingActions.js';
import { formatDateTimeText } from '../utils/format-date-time.js';
import { FlowkitSelfTestCard } from './FlowkitSelfTestCard.jsx';

/** 阶段显示名：与服务端的状态脚本保持一致 */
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

const FLOWKIT_VIEW_TAB_LIST = [
  { key: 'tasks', label: '任务记录' },
  { key: 'knowledge', label: '知识库' }
];

/** 任务类型显示名：缺陷任务带等级 */
const FLOWKIT_TASK_TYPE_LABEL_MAP = {
  requirement: '需求',
  bug: '缺陷'
};

function buildTaskTypeText(taskItem) {
  const typeLabel = FLOWKIT_TASK_TYPE_LABEL_MAP[taskItem.taskType] || FLOWKIT_TASK_TYPE_LABEL_MAP.requirement;
  const roundText =
    Number(taskItem.roundCount) > 1
      ? ` · ${taskItem.roundCount} 轮${taskItem.bugRoundCount ? `（含 ${taskItem.bugRoundCount} 次缺陷修复）` : ''}`
      : '';
  const roundStatusText =
    taskItem.currentRoundType === 'bug' &&
    taskItem.currentRoundStatus &&
    taskItem.currentRoundStatus !== 'done' &&
    taskItem.currentRoundStatusLabel
      ? ` · ${taskItem.currentRoundStatusLabel}`
      : '';
  if (taskItem.taskType === 'bug' && taskItem.bugSeverity) {
    return `${typeLabel} · ${taskItem.bugSeverity}${roundText}${roundStatusText}`;
  }
  return `${typeLabel}${roundText}${roundStatusText}`;
}

const FLOWKIT_PHASE_FILTER_OPTION_LIST = ['全部', ...Object.keys(FLOWKIT_PHASE_LABEL_MAP)];
const FLOWKIT_LEVEL_FILTER_OPTION_LIST = ['全部', 'L0', 'L1', 'L2'];

/** 归一化相对路径，解析 ./ 与 ../，超出根基准则返回 null */
function resolveRelativeAssetPath(baseDir, rawSrc) {
  const cleanedSrc = rawSrc.trim().replace(/\\/g, '/');
  const baseSegments = baseDir ? baseDir.split('/').filter(Boolean) : [];
  const srcSegments = cleanedSrc.split('/').filter(Boolean);
  const stack = [...baseSegments];
  for (const segment of srcSegments) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.join('/');
}

/**
 * 处理 Markdown 渲染后的图片标签：
 * - 任务目录内的相对路径（如 assets/xxx.png）改写为 /api/flowkit/asset?path=...
 * - TAPD 站内相对路径（/tfl/...）转为可点击的 TAPD 外链提示，避免本地 404 裂图
 * - 本机磁盘绝对路径（C:\...）转为可读文本提示
 */
function transformFlowkitMarkdownHtml(rawHtml, currentRelativePath) {
  if (!rawHtml || typeof DOMParser === 'undefined') return rawHtml;
  const parser = new DOMParser();
  const parsedDoc = parser.parseFromString(rawHtml, 'text/html');
  const normalizedDocPath = String(currentRelativePath || '').replace(/\\/g, '/');
  const lastSlashIndex = normalizedDocPath.lastIndexOf('/');
  const baseDir = lastSlashIndex >= 0 ? normalizedDocPath.slice(0, lastSlashIndex) : '';

  for (const imgElement of Array.from(parsedDoc.querySelectorAll('img'))) {
    const rawSrc = (imgElement.getAttribute('src') || '').trim();
    if (!rawSrc) continue;

    if (rawSrc.startsWith('/tfl/')) {
      const linkElement = parsedDoc.createElement('a');
      linkElement.className = 'flowkit-markdown-broken-img';
      linkElement.href = `https://www.tapd.cn${rawSrc}`;
      linkElement.target = '_blank';
      linkElement.rel = 'noopener noreferrer';
      linkElement.textContent = '🖼 TAPD 站内图片（需在 TAPD 登录态下查看）↗';
      imgElement.replaceWith(linkElement);
      continue;
    }

    if (/^[A-Za-z]:[\\/]/.test(rawSrc) || rawSrc.startsWith('file://')) {
      const cleanLocalPath = rawSrc.replace(/^file:\/\/\/?/i, '');
      if (/\.(png|jpe?g|gif|webp|svg)$/i.test(cleanLocalPath)) {
        imgElement.setAttribute('src', `/api/flowkit/asset?localPath=${encodeURIComponent(cleanLocalPath)}`);
        imgElement.setAttribute('loading', 'lazy');
      } else {
        const spanElement = parsedDoc.createElement('span');
        spanElement.className = 'flowkit-markdown-broken-img';
        spanElement.textContent = `🖼 本机路径图片（不支持的格式）：${rawSrc}`;
        imgElement.replaceWith(spanElement);
      }
      continue;
    }

    if (!/^(https?:|data:|blob:|\/)/i.test(rawSrc)) {
      const assetRelativePath = resolveRelativeAssetPath(baseDir, rawSrc);
      if (assetRelativePath) {
        imgElement.setAttribute('src', `/api/flowkit/asset?path=${encodeURIComponent(assetRelativePath)}`);
        imgElement.setAttribute('loading', 'lazy');
      }
    }
  }

  // 兼容历史文档中以行内代码写入的本机截图路径（如 `D:\...\round4-before.png`），自动附带渲染预览图
  for (const codeElement of Array.from(parsedDoc.querySelectorAll('code'))) {
    if (codeElement.closest('pre')) continue;
    const rawCodeText = (codeElement.textContent || '').trim();
    if (!/^[A-Za-z]:[\\/].+\.(png|jpe?g|gif|webp)$/i.test(rawCodeText)) continue;
    const previewWrapper = parsedDoc.createElement('div');
    previewWrapper.className = 'flowkit-inline-shot-preview';
    previewWrapper.style.marginTop = '6px';
    const previewImg = parsedDoc.createElement('img');
    previewImg.setAttribute('src', `/api/flowkit/asset?localPath=${encodeURIComponent(rawCodeText)}`);
    previewImg.setAttribute('alt', rawCodeText);
    previewImg.setAttribute('loading', 'lazy');
    previewImg.setAttribute('data-inline-preview', '1');
    previewWrapper.appendChild(previewImg);
    codeElement.insertAdjacentElement('afterend', previewWrapper);
  }

  return parsedDoc.body.innerHTML;
}

/** 知识库条目：目录、项目画像、各类别经验，点击后按相对路径读取 */
function buildKnowledgeEntryList(knowledgeSummary) {
  if (!knowledgeSummary) {
    return [];
  }
  const entryList = [];
  if (knowledgeSummary.indexFile) {
    entryList.push({ key: 'index', label: '知识库目录', relativePath: knowledgeSummary.indexFile });
  }
  for (const profileName of knowledgeSummary.profileNameList || []) {
    entryList.push({
      key: `profile:${profileName}`,
      label: `项目画像：${profileName}`,
      relativePath: `knowledge/profiles/${profileName}.md`
    });
  }
  for (const categoryName of knowledgeSummary.lessonCategoryList || []) {
    entryList.push({
      key: `lesson:${categoryName}`,
      label: `通用经验：${categoryName}`,
      relativePath: `knowledge/lessons/${categoryName}.md`
    });
  }
  return entryList;
}

/** 需求文档面板：只读查看 flowkit 的任务记录与知识库，可把当前文件在本机编辑器里打开 */
export function FlowkitDocsPanel() {
  const [overview, setOverview] = useState(null);
  const [overviewError, setOverviewError] = useState(null);
  const [viewTab, setViewTab] = useState('tasks');
  const [phaseFilter, setPhaseFilter] = useState('全部');
  const [levelFilter, setLevelFilter] = useState('全部');
  const [selectedTaskId, setSelectedTaskId] = useState('');
  const [taskDetail, setTaskDetail] = useState(null);
  const [selectedDocumentKey, setSelectedDocumentKey] = useState('');
  const [documentContent, setDocumentContent] = useState('');
  const [currentRelativePath, setCurrentRelativePath] = useState('');
  const [contentError, setContentError] = useState(null);
  const [openError, setOpenError] = useState(null);
  const articleElementRef = useRef(null);
  const [outlineItemList, setOutlineItemList] = useState([]);
  const [outlineVisible, setOutlineVisible] = useState(true);
  const [showRawSelfTest, setShowRawSelfTest] = useState(false);
  const pending = usePendingActions();

  async function refreshOverview() {
    await pending.run('flowkit-overview', async () => {
      try {
        setOverview(await fetchFlowkitOverview());
        setOverviewError(null);
      } catch (loadError) {
        setOverviewError(loadError.message);
      }
    });
  }

  useEffect(() => {
    refreshOverview();
  }, []);

  const filteredTaskList = useMemo(() => {
    if (!overview || !overview.taskList) {
      return [];
    }
    return overview.taskList.filter((taskItem) => {
      const phaseMatched = phaseFilter === '全部' || taskItem.phase === phaseFilter;
      const levelMatched = levelFilter === '全部' || taskItem.verifyLevel === levelFilter;
      return phaseMatched && levelMatched;
    });
  }, [overview, phaseFilter, levelFilter]);

  const knowledgeEntryList = useMemo(
    () => buildKnowledgeEntryList(overview && overview.knowledge),
    [overview]
  );

  const isTasksView = viewTab === 'tasks';
  const isSelfTestView = isTasksView && selectedDocumentKey === 'selfTest' && !showRawSelfTest;

  const renderedDocumentHtml = useMemo(() => {
    if (!documentContent || isSelfTestView) return '';
    if (selectedDocumentKey === 'selfTest' && showRawSelfTest) {
      return marked.parse(`\`\`\`json\n${documentContent}\n\`\`\``);
    }
    return transformFlowkitMarkdownHtml(marked.parse(documentContent), currentRelativePath);
  }, [documentContent, isSelfTestView, selectedDocumentKey, showRawSelfTest, currentRelativePath]);

  // 正文渲染后给标题补锚点并生成右侧目录，同时为失效图片挂载兜底提示
  useEffect(() => {
    const articleElement = articleElementRef.current;
    if (!articleElement) {
      setOutlineItemList([]);
      return;
    }
    const headingElementList = Array.from(articleElement.querySelectorAll('h1, h2, h3, h4'));
    const nextOutlineItemList = headingElementList.map((headingElement, headingIndex) => {
      const headingId = `flowkit-heading-${headingIndex}`;
      headingElement.id = headingId;
      return {
        id: headingId,
        level: Number(headingElement.tagName.slice(1)),
        text: headingElement.textContent || ''
      };
    });
    setOutlineItemList(nextOutlineItemList);

    const imageElementList = Array.from(articleElement.querySelectorAll('img'));
    const cleanupList = imageElementList.map((imgElement) => {
      const handleImageError = () => {
        if (imgElement.getAttribute('data-inline-preview') === '1') {
          const wrapper = imgElement.closest('.flowkit-inline-shot-preview');
          if (wrapper) wrapper.remove();
          else imgElement.remove();
          return;
        }
        const failedSrc = imgElement.getAttribute('src') || '';
        const spanElement = document.createElement('span');
        spanElement.className = 'flowkit-markdown-broken-img';
        spanElement.textContent = `🖼 图片加载失败：${imgElement.getAttribute('alt') || failedSrc}`;
        imgElement.replaceWith(spanElement);
      };
      imgElement.addEventListener('error', handleImageError, { once: true });
      return () => imgElement.removeEventListener('error', handleImageError);
    });
    return () => {
      for (const cleanup of cleanupList) cleanup();
    };
  }, [renderedDocumentHtml]);

  /** 点目录项：在正文滚动容器里定位到对应标题 */
  function handleOutlineItemClick(headingId) {
    const headingElement = document.getElementById(headingId);
    if (!headingElement) return;
    headingElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function loadDocument(relativePath, documentKey) {
    setContentError(null);
    try {
      const fileData = await fetchFlowkitFile(relativePath);
      setDocumentContent(fileData.content || '');
      setCurrentRelativePath(relativePath);
      if (documentKey) setSelectedDocumentKey(documentKey);
    } catch (loadError) {
      setDocumentContent('');
      setContentError(loadError.message);
    }
  }

  async function handleSelectTask(taskItem) {
    await pending.run(`flowkit-task:${taskItem.id}`, async () => {
      setSelectedTaskId(taskItem.id);
      setTaskDetail(null);
      setSelectedDocumentKey('');
      setDocumentContent('');
      setShowRawSelfTest(false);
      setContentError(null);
      try {
        const detailData = await fetchFlowkitTaskDetail(taskItem.id);
        setTaskDetail(detailData);
        const firstExistingDocument = (detailData.documentList || []).find((item) => item.exists);
        if (firstExistingDocument) {
          await loadDocument(firstExistingDocument.relativePath, firstExistingDocument.key);
        }
      } catch (loadError) {
        setContentError(loadError.message);
      }
    });
  }

  async function handleSelectDocument(documentItem) {
    if (!documentItem.exists) return;
    setShowRawSelfTest(false);
    await pending.run(`flowkit-doc:${documentItem.key}`, async () => {
      await loadDocument(documentItem.relativePath, documentItem.key);
    });
  }

  async function handleSelectKnowledge(entryItem) {
    await pending.run(`flowkit-knowledge:${entryItem.key}`, async () => {
      setSelectedDocumentKey(entryItem.key);
      await loadDocument(entryItem.relativePath, '');
    });
  }

  async function handleOpenInEditor() {
    if (!currentRelativePath) return;
    await pending.run('flowkit-open-editor', async () => {
      try {
        await openFlowkitFileInEditor(currentRelativePath);
        setOpenError(null);
      } catch (openFailure) {
        setOpenError(openFailure.message);
      }
    });
  }

  const hasContent = Boolean(documentContent);

  return (
    <div className="flowkit-docs">
      <header className="page-header">
        <div>
          <h2 className="page-title">需求文档</h2>
          <p className="form-hint">
            flowkit 的任务记录与知识库，只读。记录存放在 flowkit 的任务目录里，用编辑器打开后可以直接修改。
          </p>
        </div>
        <div className="flowkit-docs-header-actions">
          <div className="flowkit-docs-tabs" role="tablist" aria-label="文档分区">
            {FLOWKIT_VIEW_TAB_LIST.map((tabItem) => (
              <button
                key={tabItem.key}
                type="button"
                role="tab"
                aria-selected={viewTab === tabItem.key}
                className={
                  viewTab === tabItem.key
                    ? 'button-ghost flowkit-docs-tab flowkit-docs-tab-active'
                    : 'button-ghost flowkit-docs-tab'
                }
                onClick={() => {
                  setViewTab(tabItem.key);
                  setContentError(null);
                }}
              >
                {tabItem.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="button-secondary"
            onClick={refreshOverview}
            disabled={pending.isPending('flowkit-overview')}
          >
            {pending.isPending('flowkit-overview') ? '刷新中…' : '刷新'}
          </button>
        </div>
      </header>

      {overviewError ? <div className="alert-error">{overviewError}</div> : null}
      {!overview && !overviewError ? <p className="form-hint">加载中…</p> : null}

      {overview && !overview.initialized ? (
        <div className="alert-warning">
          flowkit 还没有初始化：先运行 <code>/fk-start</code> 选择任务目录，记录会自动出现在这里。
        </div>
      ) : null}

      {overview && overview.initialized ? (
        <div className="flowkit-docs-body">
          {isTasksView ? (
            <aside className="flowkit-docs-list">
              <div className="flowkit-docs-filters">
                <label className="form-label" htmlFor="flowkit-phase-filter">
                  阶段
                </label>
                <select
                  id="flowkit-phase-filter"
                  className="form-input"
                  value={phaseFilter}
                  onChange={(changeEvent) => setPhaseFilter(changeEvent.target.value)}
                >
                  {FLOWKIT_PHASE_FILTER_OPTION_LIST.map((phaseKey) => (
                    <option key={phaseKey} value={phaseKey}>
                      {phaseKey === '全部' ? '全部' : FLOWKIT_PHASE_LABEL_MAP[phaseKey]}
                    </option>
                  ))}
                </select>
                <label className="form-label" htmlFor="flowkit-level-filter">
                  验收等级
                </label>
                <select
                  id="flowkit-level-filter"
                  className="form-input"
                  value={levelFilter}
                  onChange={(changeEvent) => setLevelFilter(changeEvent.target.value)}
                >
                  {FLOWKIT_LEVEL_FILTER_OPTION_LIST.map((levelKey) => (
                    <option key={levelKey} value={levelKey}>
                      {levelKey}
                    </option>
                  ))}
                </select>
              </div>
              {filteredTaskList.length === 0 ? (
                <p className="form-hint">没有符合条件的任务。</p>
              ) : (
                <ul className="flowkit-docs-item-list">
                  {filteredTaskList.map((taskItem) => (
                    <li key={taskItem.id}>
                      <button
                        type="button"
                        className={
                          selectedTaskId === taskItem.id
                            ? 'flowkit-docs-item flowkit-docs-item-active'
                            : 'flowkit-docs-item'
                        }
                        onClick={() => handleSelectTask(taskItem)}
                      >
                        <span className="flowkit-docs-item-title">{taskItem.title || taskItem.id}</span>
                        <span className="flowkit-docs-item-meta">
                          {buildTaskTypeText(taskItem)} ·{' '}
                          {FLOWKIT_PHASE_LABEL_MAP[taskItem.phase] || taskItem.phase}
                          {taskItem.verifyLevel ? ` · ${taskItem.verifyLevel}` : ''}
                          {taskItem.updatedAt ? ` · ${formatDateTimeText(taskItem.updatedAt)}` : ''}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </aside>
          ) : (
            <aside className="flowkit-docs-list">
              {knowledgeEntryList.length === 0 ? (
                <p className="form-hint">知识库里还没有内容。</p>
              ) : (
                <ul className="flowkit-docs-item-list">
                  {knowledgeEntryList.map((entryItem) => (
                    <li key={entryItem.key}>
                      <button
                        type="button"
                        className={
                          selectedDocumentKey === entryItem.key
                            ? 'flowkit-docs-item flowkit-docs-item-active'
                            : 'flowkit-docs-item'
                        }
                        onClick={() => handleSelectKnowledge(entryItem)}
                      >
                        <span className="flowkit-docs-item-title">{entryItem.label}</span>
                        <span className="flowkit-docs-item-meta">{entryItem.relativePath}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </aside>
          )}

          <section className="flowkit-docs-content">
            {isTasksView && taskDetail ? (
              <div className="flowkit-docs-task-header">
                <div>
                  <h3 className="flowkit-docs-task-title">{taskDetail.task.title || taskDetail.task.id}</h3>
                  <p className="flowkit-docs-item-meta">
                    {taskDetail.task.id} · {buildTaskTypeText(taskDetail.task)} ·{' '}
                    {FLOWKIT_PHASE_LABEL_MAP[taskDetail.task.phase] || taskDetail.task.phase}
                    {taskDetail.task.verifyLevel ? ` · ${taskDetail.task.verifyLevel}` : ''} · 方案确认
                    {taskDetail.task.gates.g1 ? '已确认' : '未确认'} · 验收确认
                    {taskDetail.task.gates.g2 ? '已确认' : '未确认'}
                  </p>
                </div>
              </div>
            ) : null}

            {isTasksView && taskDetail ? (
              <div className="flowkit-docs-document-tabs" role="tablist" aria-label="任务文档">
                {(taskDetail.documentList || []).map((documentItem) => (
                  <button
                    key={documentItem.key}
                    type="button"
                    role="tab"
                    aria-selected={selectedDocumentKey === documentItem.key}
                    disabled={!documentItem.exists}
                    title={documentItem.exists ? documentItem.relativePath : '还没有这个文件'}
                    className={
                      selectedDocumentKey === documentItem.key
                        ? 'button-ghost flowkit-docs-document-tab flowkit-docs-tab-active'
                        : 'button-ghost flowkit-docs-document-tab'
                    }
                    onClick={() => handleSelectDocument(documentItem)}
                  >
                    {documentItem.label}
                  </button>
                ))}
              </div>
            ) : null}

            {!isTasksView ? null : taskDetail ? null : (
              <p className="form-hint">从左侧选一个任务。</p>
            )}
            {!isTasksView && !hasContent && !contentError ? (
              <p className="form-hint">从左侧选一项知识库内容。</p>
            ) : null}

            {contentError ? <div className="alert-error">{contentError}</div> : null}
            {openError ? <div className="alert-error">{openError}</div> : null}

            {hasContent ? (
              <div className="flowkit-docs-document">
                <div className="flowkit-docs-document-bar">
                  <span className="flowkit-docs-document-path">{currentRelativePath}</span>
                  <div className="flowkit-docs-document-actions">
                    {isTasksView && selectedDocumentKey === 'selfTest' ? (
                      <button
                        type="button"
                        className="button-ghost"
                        onClick={() => setShowRawSelfTest(!showRawSelfTest)}
                      >
                        {showRawSelfTest ? '查看自测卡片' : '查看原始 JSON'}
                      </button>
                    ) : null}
                    {!isSelfTestView && outlineItemList.length > 0 ? (
                      <button
                        type="button"
                        className="button-ghost"
                        onClick={() => setOutlineVisible(!outlineVisible)}
                        aria-pressed={outlineVisible}
                      >
                        {outlineVisible ? '隐藏目录' : '显示目录'}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="button-ghost"
                      onClick={handleOpenInEditor}
                      disabled={pending.isPending('flowkit-open-editor')}
                    >
                      {pending.isPending('flowkit-open-editor') ? '打开中…' : '在编辑器中打开'}
                    </button>
                  </div>
                </div>
                <div className="flowkit-docs-document-body">
                  {isSelfTestView ? (
                    <FlowkitSelfTestCard taskId={selectedTaskId} rawContent={documentContent} />
                  ) : (
                    <>
                      <article
                        ref={articleElementRef}
                        className="flowkit-markdown"
                        dangerouslySetInnerHTML={{ __html: renderedDocumentHtml }}
                      />
                      {outlineVisible && outlineItemList.length > 0 ? (
                        <aside className="flowkit-docs-outline" aria-label="文档目录">
                          <ul className="flowkit-docs-outline-list">
                            {outlineItemList.map((outlineItem) => (
                              <li key={outlineItem.id}>
                                <button
                                  type="button"
                                  className={`flowkit-docs-outline-item flowkit-docs-outline-item-level-${outlineItem.level}`}
                                  onClick={() => handleOutlineItemClick(outlineItem.id)}
                                  title={outlineItem.text}
                                >
                                  {outlineItem.text}
                                </button>
                              </li>
                            ))}
                          </ul>
                        </aside>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}
    </div>
  );
}

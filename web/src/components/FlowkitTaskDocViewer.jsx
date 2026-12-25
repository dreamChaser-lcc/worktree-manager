import React, { useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import {
  fetchFlowkitFile,
  fetchFlowkitTaskDetail,
  openFlowkitFileInEditor
} from '../api/client.js';
import { usePendingActions } from '../utils/usePendingActions.js';
import { toast } from '../utils/toast.js';
import {
  MARKDOWN_THEME_OPTIONS,
  readMarkdownTheme,
  setMarkdownTheme,
  subscribeMarkdownTheme
} from '../utils/markdown-theme.js';
import { FlowkitSelfTestCard } from './FlowkitSelfTestCard.jsx';

/** 阶段显示名：与服务端的状态脚本保持一致 */
export const FLOWKIT_PHASE_LABEL_MAP = {
  'P0-intake': '登记输入',
  'P1-research': '需求分析与调研',
  'P2-plan': '方案',
  'P3-implement': '开发',
  'P4-selfcheck': '自检',
  'P5-verify': '验收',
  'P6-wrapup': '文档与经验沉淀',
  done: '已完成'
};

const FLOWKIT_TASK_TYPE_LABEL_MAP = {
  requirement: '需求',
  bug: '缺陷'
};

export function buildFlowkitTaskTypeText(taskItem) {
  if (!taskItem) return '';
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
 * - 本机磁盘绝对路径（含 .wtm-screenshots 与历史路径）走受控白名单图片接口渲染
 */
export function transformFlowkitMarkdownHtml(rawHtml, currentRelativePath) {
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

  // 兼容历史文档中以行内代码写入的本机截图路径，自动附带渲染预览图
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

  // 自动将未包裹在链接中的「TAPD 11XXXXXXXX00XXXXXXX」19 位缺陷 ID 转为可点击 TAPD 外链
  if (typeof NodeFilter !== 'undefined') {
    const tapdPattern = /\bTAPD(?:\s*[#:：-]?\s*)(11(\d{8})\d{9})\b/gi;
    const textNodes = [];
    const walker = parsedDoc.createTreeWalker(parsedDoc.body, NodeFilter.SHOW_TEXT);
    let currentNode = walker.nextNode();
    while (currentNode) {
      const parentEl = currentNode.parentElement;
      if (
        parentEl &&
        !parentEl.closest('a, pre, code, script, style') &&
        tapdPattern.test(currentNode.nodeValue || '')
      ) {
        textNodes.push(currentNode);
      }
      tapdPattern.lastIndex = 0;
      currentNode = walker.nextNode();
    }
    for (const textNode of textNodes) {
      const rawText = textNode.nodeValue || '';
      const fragment = parsedDoc.createDocumentFragment();
      let lastIndex = 0;
      tapdPattern.lastIndex = 0;
      let match = tapdPattern.exec(rawText);
      while (match) {
        if (match.index > lastIndex) {
          fragment.appendChild(parsedDoc.createTextNode(rawText.slice(lastIndex, match.index)));
        }
        const [fullText, tapdId, workspaceId] = match;
        const linkElement = parsedDoc.createElement('a');
        linkElement.href = `https://www.tapd.cn/${workspaceId}/bugtrace/bugs/view/${tapdId}`;
        linkElement.target = '_blank';
        linkElement.rel = 'noopener noreferrer';
        linkElement.textContent = `${fullText} ↗`;
        fragment.appendChild(linkElement);
        lastIndex = match.index + fullText.length;
        match = tapdPattern.exec(rawText);
      }
      if (lastIndex < rawText.length) {
        fragment.appendChild(parsedDoc.createTextNode(rawText.slice(lastIndex)));
      }
      textNode.replaceWith(fragment);
    }
  }

  return parsedDoc.body.innerHTML;
}

/**
 * 单需求内嵌 flowkit 文档与自测查看器（供方案 A「需求文档与自测」Tab 复用）。
 * 支持查看该任务的全部文档 Tab（自测卡片、输入、方案、接口文档、测试用例、自检、知识库候选、修复轮次）、
 * 截图预览、右侧目录跳转，以及一键在编辑器中打开。
 */
export function FlowkitTaskDocViewer({ taskId, onOpenFullDocs, onCopyHandoff, handoffPending }) {
  const [taskDetail, setTaskDetail] = useState(null);
  const [selectedDocumentKey, setSelectedDocumentKey] = useState('');
  const [documentContent, setDocumentContent] = useState('');
  const [currentRelativePath, setCurrentRelativePath] = useState('');
  const [contentError, setContentError] = useState(null);
  const [showRawSelfTest, setShowRawSelfTest] = useState(false);
  const [outlineItemList, setOutlineItemList] = useState([]);
  const [outlineVisible, setOutlineVisible] = useState(true);
  const [mdTheme, setMdTheme] = useState(() => readMarkdownTheme());
  const articleElementRef = useRef(null);
  const pending = usePendingActions();

  useEffect(() => subscribeMarkdownTheme(setMdTheme), []);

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
      toast.error(`读取文档失败：${loadError.message}`);
    }
  }

  async function loadTaskDetail(targetTaskId, { keepCurrentKey = false } = {}) {
    if (!targetTaskId) {
      setTaskDetail(null);
      setSelectedDocumentKey('');
      setDocumentContent('');
      setCurrentRelativePath('');
      return;
    }
    await pending.run(`embedded-fk-task:${targetTaskId}`, async () => {
      setContentError(null);
      setShowRawSelfTest(false);
      try {
        const detailData = await fetchFlowkitTaskDetail(targetTaskId);
        setTaskDetail(detailData);
        const docList = detailData.documentList || [];
        const targetDoc =
          (keepCurrentKey && docList.find((item) => item.key === selectedDocumentKey && item.exists)) ||
          docList.find((item) => item.exists);
        if (targetDoc) {
          await loadDocument(targetDoc.relativePath, targetDoc.key);
        } else {
          setSelectedDocumentKey('');
          setDocumentContent('');
          setCurrentRelativePath('');
        }
      } catch (loadError) {
        setTaskDetail(null);
        setDocumentContent('');
        setContentError(loadError.message);
        toast.error(`加载 flowkit 任务失败：${loadError.message}`);
      }
    });
  }

  useEffect(() => {
    loadTaskDetail(taskId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  const isSelfTestView = selectedDocumentKey === 'selfTest' && !showRawSelfTest;

  const renderedDocumentHtml = useMemo(() => {
    if (!documentContent || isSelfTestView) return '';
    if (selectedDocumentKey === 'selfTest' && showRawSelfTest) {
      return marked.parse(`\`\`\`json\n${documentContent}\n\`\`\``);
    }
    return transformFlowkitMarkdownHtml(marked.parse(documentContent), currentRelativePath);
  }, [documentContent, isSelfTestView, selectedDocumentKey, showRawSelfTest, currentRelativePath]);

  useEffect(() => {
    const articleElement = articleElementRef.current;
    if (!articleElement) {
      setOutlineItemList([]);
      return undefined;
    }
    const headingElementList = Array.from(articleElement.querySelectorAll('h1, h2, h3, h4'));
    const nextOutlineItemList = headingElementList.map((headingElement, headingIndex) => {
      const headingId = `embedded-fk-heading-${headingIndex}`;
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

  async function handleSelectDocument(documentItem) {
    if (!documentItem.exists) return;
    setShowRawSelfTest(false);
    await pending.run(`embedded-fk-doc:${documentItem.key}`, async () => {
      await loadDocument(documentItem.relativePath, documentItem.key);
    });
  }

  async function handleOpenInEditor() {
    if (!currentRelativePath) return;
    await pending.run('embedded-fk-open', async () => {
      try {
        await openFlowkitFileInEditor(currentRelativePath);
        toast.success('已在编辑器中打开当前文档');
      } catch (openFailure) {
        toast.error(`打开编辑器失败：${openFailure.message}`);
      }
    });
  }

  function handleOutlineClick(headingId) {
    const headingElement = document.getElementById(headingId);
    if (!headingElement) return;
    headingElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  return (
    <div className="embedded-fk-viewer">
      <div className="embedded-fk-topbar">
        <div className="embedded-fk-meta">
          {taskDetail ? (
            <>
              <span className="agent-badge agent-badge-accent">
                {FLOWKIT_PHASE_LABEL_MAP[taskDetail.task.phase] || taskDetail.task.phase}
              </span>
              <span className="agent-badge">{buildFlowkitTaskTypeText(taskDetail.task)}</span>
              {taskDetail.task.verifyLevel ? (
                <span className="agent-badge">{taskDetail.task.verifyLevel}</span>
              ) : null}
              <span className="agent-badge">
                G1 {taskDetail.task.gates?.g1 ? '已确认' : '未确认'}
              </span>
              <span className="agent-badge">
                G2 {taskDetail.task.gates?.g2 ? '已确认' : '未确认'}
              </span>
              <code className="embedded-fk-id">{taskDetail.task.id}</code>
            </>
          ) : (
            <span className="form-hint">正在加载 flowkit 任务文档…</span>
          )}
        </div>
        <div className="agent-pane-actions">
          <button
            type="button"
            className="button-ghost"
            onClick={() => loadTaskDetail(taskId, { keepCurrentKey: true })}
            disabled={pending.isPending(`embedded-fk-task:${taskId}`)}
          >
            刷新文档
          </button>
          {onCopyHandoff ? (
            <button
              type="button"
              className="button-secondary"
              onClick={onCopyHandoff}
              disabled={handoffPending}
            >
              📋 复制 Handoff
            </button>
          ) : null}
          {onOpenFullDocs ? (
            <button type="button" className="button-ghost" onClick={onOpenFullDocs}>
              知识库与全量文档 →
            </button>
          ) : null}
        </div>
      </div>

      {taskDetail ? (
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

      {documentContent ? (
        <div className="flowkit-docs-document embedded-fk-document">
          <div className="flowkit-docs-document-bar">
            <span className="flowkit-docs-document-path">{currentRelativePath}</span>
            <div className="flowkit-docs-document-actions">
              {selectedDocumentKey === 'selfTest' ? (
                <button
                  type="button"
                  className="button-ghost"
                  onClick={() => setShowRawSelfTest(!showRawSelfTest)}
                >
                  {showRawSelfTest ? '查看自测卡片' : '查看原始 JSON'}
                </button>
              ) : null}
              {!isSelfTestView ? (
                <select
                  className="md-theme-select"
                  aria-label="切换 Markdown 阅读主题"
                  title="切换 Markdown 阅读主题"
                  value={mdTheme}
                  onChange={(e) => setMarkdownTheme(e.target.value)}
                >
                  {MARKDOWN_THEME_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      主题：{opt.label}
                    </option>
                  ))}
                </select>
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
                disabled={pending.isPending('embedded-fk-open')}
              >
                {pending.isPending('embedded-fk-open') ? '打开中…' : '在编辑器中打开'}
              </button>
            </div>
          </div>
          <div className={`flowkit-docs-document-body flowkit-md-theme-${mdTheme}`}>
            {isSelfTestView ? (
              <FlowkitSelfTestCard taskId={taskId} rawContent={documentContent} />
            ) : (
              <>
                <article
                  ref={articleElementRef}
                  className={`flowkit-markdown flowkit-markdown-${mdTheme}`}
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
                            onClick={() => handleOutlineClick(outlineItem.id)}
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
      ) : taskDetail && !contentError ? (
        <div className="agent-empty-box">
          <p className="flowkit-selftest-empty-title">该 flowkit 任务暂无已生成文档</p>
          <p className="form-hint">随着 Agent 推进到 P1/P2/P5，方案、接口契约与自测卡片会自动出现在上方标签页中。</p>
        </div>
      ) : null}
    </div>
  );
}

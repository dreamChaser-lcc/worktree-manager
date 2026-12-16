import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { marked } from 'marked';
import { fetchHerdrTerminalTrace } from '../api/client.js';

/** 格式化 Token 数量（如 238.1K / 11.1M / 449） */
function formatTokens(count) {
  const n = Number(count || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) {
    const val = n / 1_000_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 1_000) {
    const val = n / 1_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.round(n));
}

/** 格式化积分数值（保留最多 2 位小数，去尾零） */
function formatCredit(val) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 100) return n.toFixed(1).replace(/\.0$/, '');
  return n.toFixed(2).replace(/\.?0+$/, '');
}

/** 格式化耗时（ms -> 18.6s / 2m 15s） */
function formatDuration(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return `${sec.toFixed(1).replace(/\.0$/, '')}s`;
  const mins = Math.floor(sec / 60);
  const remSec = Math.round(sec % 60);
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

/** 格式化短时间（HH:mm:ss） */
function formatClockTime(isoText) {
  if (!isoText) return '';
  const d = new Date(isoText);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** 格式化会话下拉项时间（MM-DD HH:mm） */
function formatSessionTime(isoText) {
  if (!isoText) return '';
  const d = new Date(isoText);
  if (Number.isNaN(d.getTime())) return '';
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

/** 按缓存命中率返回语义色级别：good (>=70%) | mid (50~70%) | warn (<50%) */
function getCacheTone(rate) {
  if (rate === null || rate === undefined) return 'mid';
  if (rate >= 70) return 'good';
  if (rate < 50) return 'warn';
  return 'mid';
}

/** 判断某一步是否为低缓存命中或单步高积分消耗步骤 */
function isStepSpike(step) {
  const u = step?.usage;
  if (!u) return false;
  return Boolean(
    (u.cacheHitRate !== null && u.cacheHitRate < 50 && u.inputTokens >= 10_000) ||
      (u.hasCredit && u.credit >= 5)
  );
}

/** 将 Markdown 安全渲染为 HTML（移除脚本与内联事件处理器，外链新窗口打开） */
function renderSafeMarkdownHtml(markdownText) {
  const text = String(markdownText || '').trim();
  if (!text) return '';
  try {
    const rawHtml = marked.parse(text, { gfm: true, breaks: true });
    if (typeof DOMParser === 'undefined') return rawHtml;
    const parser = new DOMParser();
    const doc = parser.parseFromString(String(rawHtml), 'text/html');
    for (const badTag of doc.querySelectorAll('script, iframe, object, embed, style')) {
      badTag.remove();
    }
    for (const el of doc.querySelectorAll('*')) {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = String(attr.value || '').trim().toLowerCase();
        if (name.startsWith('on') || ((name === 'href' || name === 'src') && val.startsWith('javascript:'))) {
          el.removeAttribute(attr.name);
        }
      }
      if (el.tagName === 'A') {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }
    return doc.body.innerHTML;
  } catch {
    return '';
  }
}

/** 迷你缓存命中比例条 */
function MiniCacheBar({ rate }) {
  if (rate === null || rate === undefined) return null;
  const tone = getCacheTone(rate);
  return (
    <span className="trace-bar-track">
      <span
        className={`trace-bar-fill trace-bar-fill-${tone}`}
        style={{ width: `${Math.max(3, Math.min(100, rate))}%` }}
      />
    </span>
  );
}

/**
 * 轮次思考链路与消耗检查器弹窗（工程检查器大弹窗）：
 * - 顶部：本轮大数字账单（总积分 / 缓存命中率+进条 / Token 入出思）+ ← 上一轮 / 下一轮 → 翻页
 * - 左列：该轮全部执行步骤目录（支持「仅看异常步」筛选，低缓存/高耗步左侧橙色高亮）
 * - 右列：选中步骤的完整思考正文、工具调用入参/输出代码与精准消耗账单
 */
function TraceInspectorModal({ trace, turnIndex, onSelectTurn, onClose }) {
  const turns = trace?.turns || [];
  const currentIdx = turns.findIndex((t) => t.turnIndex === turnIndex);
  const turn = currentIdx >= 0 ? turns[currentIdx] : null;

  const [selectedStepId, setSelectedStepId] = useState('');
  const [onlySpike, setOnlySpike] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const detailScrollRef = useRef(null);

  useEffect(() => {
    setOnlySpike(false);
    setPromptExpanded(false);
    if (turn && turn.steps.length > 0) {
      const firstSpike = turn.steps.find(isStepSpike);
      setSelectedStepId((firstSpike || turn.steps[0]).id);
    } else {
      setSelectedStepId('');
    }
  }, [turnIndex, turn?.steps?.length]);

  // 切换选中步骤时自动将右侧详情区滚回顶部
  useEffect(() => {
    if (detailScrollRef.current) {
      detailScrollRef.current.scrollTop = 0;
    }
  }, [selectedStepId]);

  // 键盘支持：Esc 关闭弹窗，← / → 切换上一轮 / 下一轮
  useEffect(() => {
    if (!turn) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const active = document.activeElement;
        if (active && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) return;
        event.preventDefault();
        const nextIdx = event.key === 'ArrowLeft' ? currentIdx - 1 : currentIdx + 1;
        if (nextIdx >= 0 && nextIdx < turns.length) {
          onSelectTurn(turns[nextIdx].turnIndex);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [turn, currentIdx, turns, onSelectTurn, onClose]);

  if (!turn || typeof document === 'undefined') return null;

  const m = turn.metrics || {};
  const spikeCount = turn.steps.filter(isStepSpike).length;
  const visibleSteps = onlySpike ? turn.steps.filter(isStepSpike) : turn.steps;
  const activeStep = visibleSteps.find((s) => s.id === selectedStepId) || visibleSteps[0] || null;
  const au = activeStep?.usage || null;
  const activeStepReplyHtml = useMemo(
    () => renderSafeMarkdownHtml(activeStep?.assistantText),
    [activeStep?.assistantText]
  );

  return createPortal(
    <div className="trace-modal-overlay" role="presentation" onClick={onClose}>
      <div
        className="trace-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`轮次 #${turn.turnIndex} 思考链路与消耗检查器`}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="trace-modal-header">
          <div className="trace-modal-header-left">
            <span className="trace-modal-turn-badge">T{turn.turnIndex}</span>
            <div className="trace-modal-titles">
              <h3 className="trace-modal-title">轮次思考链路与消耗检查器</h3>
              <span className="trace-modal-subtitle">
                {m.model || trace.model || 'Agent'} · {formatClockTime(turn.startedAt)}
                {turn.durationMs ? ` · 总耗时 ${formatDuration(turn.durationMs)}` : ''}
                {m.modelCallCount ? ` · ${m.modelCallCount} 次模型请求` : ''}
              </span>
            </div>
          </div>

          <div className="trace-modal-header-actions">
            <div className="trace-modal-pager">
              <button
                type="button"
                className="trace-modal-pager-btn"
                disabled={currentIdx <= 0}
                onClick={() => currentIdx > 0 && onSelectTurn(turns[currentIdx - 1].turnIndex)}
                title="上一轮（键盘 ←）"
              >
                ← 上一轮
              </button>
              <span className="trace-modal-pager-info">
                {currentIdx + 1} / {turns.length}
              </span>
              <button
                type="button"
                className="trace-modal-pager-btn"
                disabled={currentIdx >= turns.length - 1}
                onClick={() =>
                  currentIdx < turns.length - 1 && onSelectTurn(turns[currentIdx + 1].turnIndex)
                }
                title="下一轮（键盘 →）"
              >
                下一轮 →
              </button>
            </div>
            <button
              type="button"
              className="trace-modal-close-btn"
              onClick={onClose}
              aria-label="关闭弹窗"
              title="关闭（Esc）"
            >
              ×
            </button>
          </div>
        </header>

        {/* 本轮 3 格账单概览 */}
        <div className="trace-modal-kpi-bar">
          <div className="trace-modal-kpi">
            <span className="trace-modal-kpi-label">本轮总积分</span>
            <strong className={`trace-modal-kpi-val ${m.credit >= 20 ? 'trace-tone-warn' : ''}`}>
              {m.hasCredit ? `${formatCredit(m.credit)} 积分` : '—'}
            </strong>
          </div>
          <div className="trace-modal-kpi">
            <span className="trace-modal-kpi-label">本轮缓存命中</span>
            <div className="trace-modal-kpi-row">
              <strong className={`trace-modal-kpi-val trace-tone-${getCacheTone(m.cacheHitRate)}`}>
                {m.cacheHitRate !== null && m.cacheHitRate !== undefined ? `${m.cacheHitRate}%` : '—'}
              </strong>
              <MiniCacheBar rate={m.cacheHitRate} />
              <span className="trace-modal-kpi-sub">
                命中 {formatTokens(m.cacheHitTokens)} / 未命中 {formatTokens(m.cacheMissTokens)}
              </span>
            </div>
          </div>
          <div className="trace-modal-kpi">
            <span className="trace-modal-kpi-label">本轮累计 Token</span>
            <div className="trace-modal-kpi-row">
              <strong className="trace-modal-kpi-val">{formatTokens(m.totalTokens)}</strong>
              <span className="trace-modal-kpi-sub">
                入 {formatTokens(m.inputTokens)} · 出 {formatTokens(m.outputTokens)}
                {m.thinkingTokens > 0 ? ` · 思 ${formatTokens(m.thinkingTokens)}` : ''}
              </span>
            </div>
          </div>
        </div>

        {/* 完整用户指令折叠条 */}
        {turn.userPrompt ? (
          <div className="trace-modal-prompt-bar">
            <span className="trace-modal-prompt-tag">指令</span>
            <div
              className={
                promptExpanded
                  ? 'trace-modal-prompt-text'
                  : 'trace-modal-prompt-text trace-modal-prompt-single'
              }
            >
              {turn.userPrompt}
            </div>
            {turn.userPrompt.length > 90 || turn.userPrompt.includes('\n') ? (
              <button
                type="button"
                className="trace-modal-inline-btn"
                onClick={() => setPromptExpanded((v) => !v)}
              >
                {promptExpanded ? '收起' : '展开'}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* 弹窗内部双栏：左列步骤导航目录 + 右列选中步骤详情 */}
        <div className="trace-modal-split">
          <aside className="trace-modal-nav">
            <div className="trace-modal-nav-head">
              <span>执行步骤（{visibleSteps.length}）</span>
              {spikeCount > 0 ? (
                <button
                  type="button"
                  className={
                    onlySpike
                      ? 'trace-modal-filter-btn trace-modal-filter-btn-active'
                      : 'trace-modal-filter-btn'
                  }
                  onClick={() => setOnlySpike((v) => !v)}
                  title="筛出缓存命中率低于 50% 或单步消耗 ≥5 积分的步骤"
                >
                  {onlySpike ? '显示全部' : `仅异常 (${spikeCount})`}
                </button>
              ) : null}
            </div>

            <div className="trace-modal-nav-list">
              {visibleSteps.length === 0 ? (
                <div className="trace-empty-state">暂无匹配步骤</div>
              ) : (
                visibleSteps.map((step) => {
                  const u = step.usage;
                  const spike = isStepSpike(step);
                  const selected = activeStep && step.id === activeStep.id;
                  const primaryTool = step.toolCalls[0];
                  const label = primaryTool
                    ? `${primaryTool.name}${step.toolCalls.length > 1 ? ` +${step.toolCalls.length - 1}` : ''}`
                    : step.assistantText
                      ? '最终回复'
                      : '纯思考';
                  const sub = primaryTool
                    ? primaryTool.summary
                    : (step.reasoning || '').slice(0, 56);

                  return (
                    <button
                      key={step.id}
                      type="button"
                      onClick={() => setSelectedStepId(step.id)}
                      className={`trace-modal-nav-item ${selected ? 'trace-modal-nav-item-active' : ''} ${spike ? 'trace-modal-nav-item-spike' : ''}`}
                    >
                      <div className="trace-modal-nav-top">
                        <span className="trace-modal-step-num">S{step.stepIndex}</span>
                        <span className="trace-modal-step-kind">{label}</span>
                        {u?.hasCredit ? (
                          <strong className={`trace-modal-step-cr ${spike ? 'trace-tone-warn' : ''}`}>
                            {formatCredit(u.credit)} 积分
                          </strong>
                        ) : null}
                      </div>
                      {sub ? <div className="trace-modal-nav-sub">{sub}</div> : null}
                      {u ? (
                        <div className="trace-modal-nav-foot">
                          <span className={`trace-tone-${getCacheTone(u.cacheHitRate)}`}>
                            缓存 {u.cacheHitRate ?? '-'}%
                          </span>
                          <span>入 {formatTokens(u.inputTokens)}</span>
                          {u.durationMs ? <span>{formatDuration(u.durationMs)}</span> : null}
                        </div>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          <section className="trace-modal-detail">
            {activeStep ? (
              <>
                <div className="trace-modal-detail-head">
                  <div>
                    <strong>Step {activeStep.stepIndex} 详情</strong>
                    {activeStep.timestamp ? (
                      <span className="trace-modal-detail-time">
                        {' '}
                        · {formatClockTime(activeStep.timestamp)}
                      </span>
                    ) : null}
                  </div>
                  {au ? (
                    <div className="trace-modal-detail-badges">
                      {au.hasCredit ? (
                        <span
                          className={`trace-stat-tag ${isStepSpike(activeStep) ? 'trace-stat-tag-warn' : ''}`}
                        >
                          积分 {formatCredit(au.credit)}
                        </span>
                      ) : null}
                      {au.cacheHitRate !== null ? (
                        <span className={`trace-stat-tag trace-stat-tag-${getCacheTone(au.cacheHitRate)}`}>
                          缓存 {au.cacheHitRate}%（命中 {formatTokens(au.cacheHitTokens)} / 未命中{' '}
                          {formatTokens(au.cacheMissTokens)}）
                        </span>
                      ) : null}
                      <span className="trace-stat-tag">
                        入 {formatTokens(au.inputTokens)} / 出 {formatTokens(au.outputTokens)}
                        {au.thinkingTokens > 0 ? ` / 思 ${formatTokens(au.thinkingTokens)}` : ''}
                      </span>
                      {au.durationMs > 0 ? (
                        <span className="trace-stat-tag">{formatDuration(au.durationMs)}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                <div ref={detailScrollRef} className="trace-modal-detail-scroll">
                  {activeStep.reasoning ? (
                    <div className="trace-modal-section">
                      <div className="trace-modal-section-title">思考过程（Reasoning）</div>
                      <div className="trace-modal-reasoning-box">{activeStep.reasoning}</div>
                    </div>
                  ) : null}

                  {activeStep.toolCalls.length > 0 ? (
                    <div className="trace-modal-section">
                      <div className="trace-modal-section-title">
                        工具调用（{activeStep.toolCalls.length}）
                      </div>
                      <div className="trace-modal-tool-stack">
                        {activeStep.toolCalls.map((tc) => (
                          <div key={tc.callId} className="trace-modal-tool-card">
                            <div className="trace-modal-tool-head">
                              <span className="trace-modal-tool-name">{tc.name}</span>
                              <span className="trace-modal-tool-arg" title={tc.summary}>
                                {tc.summary}
                              </span>
                              {tc.resultTitle ? (
                                <span className="trace-modal-tool-res">{tc.resultTitle}</span>
                              ) : null}
                            </div>
                            {tc.argumentsText ? (
                              <div>
                                <div className="trace-modal-code-label">入参</div>
                                <pre className="trace-modal-code">{tc.argumentsText}</pre>
                              </div>
                            ) : null}
                            {tc.resultOutput ? (
                              <div>
                                <div className="trace-modal-code-label">
                                  返回输出
                                  {tc.resultTruncated
                                    ? `（已截断，完整共 ${tc.resultTotalChars.toLocaleString()} 字符）`
                                    : ''}
                                </div>
                                <pre className="trace-modal-code">{tc.resultOutput}</pre>
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {activeStep.assistantText ? (
                    <div className="trace-modal-section">
                      <div className="trace-modal-section-title">本步产出答复</div>
                      <div
                        className="trace-modal-reply-preview trace-assistant-reply"
                        dangerouslySetInnerHTML={{ __html: activeStepReplyHtml }}
                      />
                    </div>
                  ) : null}

                  {!activeStep.reasoning &&
                  activeStep.toolCalls.length === 0 &&
                  !activeStep.assistantText ? (
                    <div className="trace-empty-state">本步骤无正文或工具详情</div>
                  ) : null}
                </div>
              </>
            ) : (
              <div className="trace-empty-state">本轮暂无可检视步骤</div>
            )}
          </section>
        </div>
      </div>
    </div>,
    document.body
  );
}

/** 主窗口单轮问答卡片（清爽全宽，思考链路点击弹窗查看，绝不拉长主对话流） */
function TraceTurnCard({ turn, onOpenInspector }) {
  const replyHtml = useMemo(() => renderSafeMarkdownHtml(turn.assistantReply), [turn.assistantReply]);
  const m = turn.metrics || {};
  const spikeCount = turn.steps.filter(isStepSpike).length;

  return (
    <article className={turn.status === 'running' ? 'trace-card trace-card-running' : 'trace-card'}>
      <header className="trace-card-head">
        <div className="trace-card-head-left">
          <span className="trace-card-idx">#{turn.turnIndex}</span>
          {turn.status === 'running' ? <span className="trace-live-dot" title="执行中" /> : null}
          <span className="trace-card-prompt" title={turn.userPrompt}>
            {turn.userPrompt || '（会话延续）'}
          </span>
        </div>
        <div className="trace-card-head-right">
          {m.model ? <span className="trace-card-model">{m.model}</span> : null}
          {turn.startedAt ? (
            <span className="trace-card-time">{formatClockTime(turn.startedAt)}</span>
          ) : null}
        </div>
      </header>

      <div className="trace-card-body">
        {turn.assistantReply ? (
          <div className="trace-assistant-reply" dangerouslySetInnerHTML={{ __html: replyHtml }} />
        ) : (
          <div className="trace-running-placeholder">
            {turn.status === 'running'
              ? 'Agent 正在推理或执行工具，点击下方「检视链路」可实时查看当前思考步骤…'
              : '（本轮无文本答复，可点击下方「检视链路」查看工具执行记录）'}
          </div>
        )}
      </div>

      <footer className="trace-card-foot">
        <div className="trace-card-metrics">
          {m.hasCredit ? (
            <span
              className={`trace-card-metric-item ${m.credit >= 20 ? 'trace-tone-warn' : ''}`}
              title={`本轮 ${m.modelCallCount} 次模型请求合计消耗 ${m.credit} 积分`}
            >
              积分 <strong>{formatCredit(m.credit)}</strong>
            </span>
          ) : null}

          {m.totalTokens > 0 ? (
            <span
              className="trace-card-metric-item"
              title={`输入 ${m.inputTokens.toLocaleString()} / 输出 ${m.outputTokens.toLocaleString()}${m.thinkingTokens ? ` / 思考 ${m.thinkingTokens.toLocaleString()}` : ''}`}
            >
              Token <strong>{formatTokens(m.totalTokens)}</strong>
              <em>
                (入 {formatTokens(m.inputTokens)} / 出 {formatTokens(m.outputTokens)}
                {m.thinkingTokens > 0 ? ` / 思 ${formatTokens(m.thinkingTokens)}` : ''})
              </em>
            </span>
          ) : null}

          {m.cacheHitRate !== null && m.cacheHitRate !== undefined ? (
            <span
              className="trace-card-metric-item"
              title={`缓存命中 ${m.cacheHitTokens.toLocaleString()} / 未命中 ${m.cacheMissTokens.toLocaleString()}`}
            >
              缓存 <strong className={`trace-tone-${getCacheTone(m.cacheHitRate)}`}>{m.cacheHitRate}%</strong>
              <MiniCacheBar rate={m.cacheHitRate} />
            </span>
          ) : null}

          {turn.durationMs > 0 ? (
            <span className="trace-card-metric-item">{formatDuration(turn.durationMs)}</span>
          ) : null}
        </div>

        <button
          type="button"
          className={spikeCount > 0 ? 'trace-inspect-btn trace-inspect-btn-warn' : 'trace-inspect-btn'}
          onClick={() => onOpenInspector(turn.turnIndex)}
          title="弹出工程检查器，查看本轮每步思考正文、工具调用与单步积分/缓存明细"
        >
          <span>
            检视链路（{turn.steps.length} 步
            {turn.toolCallCount > 0 ? ` · ${turn.toolCallCount} 工具` : ''}）
          </span>
          {spikeCount > 0 ? (
            <span className="trace-spike-dot" title={`含 ${spikeCount} 个低缓存或高消耗步骤`} />
          ) : null}
          <span>↗</span>
        </button>
      </footer>
    </article>
  );
}

/**
 * 通用 Agent 会话双视图组件（复用于「Agent 终端」与「🤖 需求管家」）：
 * - 默认展示「问答卡片流 + 点击弹出步骤目录检查器大弹窗」（含三层积分/Token/缓存命中统计）
 * - 右上角可一键切换「原始终端」（黑底等宽 hc read 屏幕快照）
 * - 支持同目录历史会话切换；无本地 JSONL 时自动平滑回退原始终端
 */
export function AgentSessionViewer({
  terminalAddress,
  terminalCwd = '',
  terminalOutput = '',
  autoRefresh = true,
  refreshNonce = 0,
  onSessionContextUpdate,
  emptyRawPlaceholder = '（终端暂无可见输出，等待 Agent 输出或点「手动刷新」）',
  extraClassName = ''
}) {
  const [viewMode, setViewMode] = useState('trace');
  const [userPickedMode, setUserPickedMode] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [maxTurns, setMaxTurns] = useState(40);
  const [inspectorTurnIndex, setInspectorTurnIndex] = useState(null);
  const [traceState, setTraceState] = useState({
    loading: false,
    available: false,
    reason: '',
    sessionId: '',
    sessions: [],
    trace: null
  });

  const traceScrollRef = useRef(null);
  const rawOutputRef = useRef(null);
  const stickToBottomRef = useRef(true);
  const onSessionContextUpdateRef = useRef(onSessionContextUpdate);
  onSessionContextUpdateRef.current = onSessionContextUpdate;

  // 切换终端时重置会话与弹窗状态
  useEffect(() => {
    setSelectedSessionId('');
    setMaxTurns(40);
    setInspectorTurnIndex(null);
    setUserPickedMode(false);
    setViewMode('trace');
    stickToBottomRef.current = true;
    setTraceState({
      loading: Boolean(terminalAddress),
      available: false,
      reason: '',
      sessionId: '',
      sessions: [],
      trace: null
    });
  }, [terminalAddress]);

  // 拉取结构化思考链路
  useEffect(() => {
    if (!terminalAddress) return undefined;
    let cancelled = false;

    const loadTrace = async ({ silent = false } = {}) => {
      if (!silent) {
        setTraceState((prev) => ({ ...prev, loading: true }));
      }
      try {
        const res = await fetchHerdrTerminalTrace(terminalAddress, {
          sessionId: selectedSessionId || undefined,
          cwd: terminalCwd || undefined,
          maxTurns
        });
        if (cancelled) return;
        const available = Boolean(res?.available && res?.trace);
        setTraceState({
          loading: false,
          available,
          reason: res?.reason || '',
          sessionId: res?.sessionId || '',
          sessions: Array.isArray(res?.sessions) ? res.sessions : [],
          trace: res?.trace || null
        });
        if (res?.sessionContext && onSessionContextUpdateRef.current) {
          onSessionContextUpdateRef.current(res.sessionContext);
        }
        if (!userPickedMode) {
          setViewMode(available ? 'trace' : 'raw');
        }
      } catch {
        if (cancelled) return;
        setTraceState((prev) => ({ ...prev, loading: false }));
      }
    };

    loadTrace({ silent: false });
    if (!autoRefresh) return () => { cancelled = true; };

    const timer = window.setInterval(() => {
      if (!document.hidden) loadTrace({ silent: true });
    }, 2500);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [terminalAddress, terminalCwd, selectedSessionId, maxTurns, autoRefresh, refreshNonce, userPickedMode]);

  function handleTraceScroll(event) {
    const el = event.currentTarget;
    const distToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distToBottom < 80;
  }

  const traceSignature = useMemo(() => {
    const t = traceState.trace;
    if (!t) return '';
    const lastTurn = t.turns?.[t.turns.length - 1];
    const lastStep = lastTurn?.steps?.[lastTurn.steps.length - 1];
    return `${t.sessionId}:${t.totalTurns}:${lastTurn?.steps?.length || 0}:${lastTurn?.assistantReply?.length || 0}:${lastStep?.toolCalls?.length || 0}`;
  }, [traceState.trace]);

  useEffect(() => {
    if (viewMode !== 'trace') return;
    const el = traceScrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [traceSignature, viewMode]);

  useEffect(() => {
    if (viewMode !== 'raw') return;
    const el = rawOutputRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [terminalOutput, viewMode]);

  const effectiveMode = viewMode === 'trace' && traceState.available ? 'trace' : 'raw';
  const summary = traceState.trace?.summary || null;
  const summaryCacheTone = getCacheTone(summary?.cacheHitRate);

  function handleSelectMode(nextMode) {
    setUserPickedMode(true);
    setViewMode(nextMode);
  }

  return (
    <div className={`agent-session-viewer ${extraClassName}`.trim()}>
      {/* 顶部双视图切换 + 会话总计消耗栏（第一层消耗统计） */}
      <div className="trace-topbar">
        <div className="trace-topbar-left">
          <div className="trace-mode-switch" role="tablist" aria-label="终端显示视图">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === 'trace'}
              className={effectiveMode === 'trace' ? 'trace-mode-btn trace-mode-btn-active' : 'trace-mode-btn'}
              disabled={!traceState.available}
              onClick={() => handleSelectMode('trace')}
              title={
                traceState.available
                  ? '查看问答卡片与弹窗思考链路检查器'
                  : '当前终端未检测到本地 JSONL 会话日志，已自动回退原始终端'
              }
            >
              思考链路
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === 'raw'}
              className={effectiveMode === 'raw' ? 'trace-mode-btn trace-mode-btn-active' : 'trace-mode-btn'}
              onClick={() => handleSelectMode('raw')}
              title="查看 Herdr 原始终端屏幕纯文本（hc read）"
            >
              原始终端
            </button>
          </div>

          {summary ? (
            <div className="trace-summary-bar">
              {summary.hasCredit ? (
                <span
                  className="trace-summary-chip trace-summary-chip-credit"
                  title={`本会话累计消耗 ${summary.credit} 积分（${summary.turns} 轮 · ${summary.modelCalls} 次模型调用）`}
                >
                  总积分 <strong>{formatCredit(summary.credit)}</strong>
                </span>
              ) : null}
              <span
                className="trace-summary-chip"
                title={`累计输入 ${summary.inputTokens.toLocaleString()} · 输出 ${summary.outputTokens.toLocaleString()}${summary.thinkingTokens ? ` · 思考 ${summary.thinkingTokens.toLocaleString()}` : ''}`}
              >
                累计 <strong>{formatTokens(summary.totalTokens)}</strong> tok
              </span>
              {summary.cacheHitRate !== null ? (
                <span
                  className={`trace-summary-chip trace-summary-chip-${summaryCacheTone}`}
                  title={`整段会话缓存命中 ${summary.cacheHitTokens.toLocaleString()} / 未命中 ${summary.cacheMissTokens.toLocaleString()}`}
                >
                  均缓存 <strong>{summary.cacheHitRate}%</strong>
                </span>
              ) : null}
            </div>
          ) : terminalAddress && !traceState.loading && !traceState.available ? (
            <span className="trace-fallback-hint">
              无本地 JSONL 日志，已自动显示原始终端
            </span>
          ) : null}
        </div>

        <div className="trace-topbar-right">
          {traceState.sessions.length > 0 ? (
            <select
              className="trace-session-select"
              aria-label="选择同目录会话"
              value={selectedSessionId}
              onChange={(e) => {
                stickToBottomRef.current = true;
                setInspectorTurnIndex(null);
                setSelectedSessionId(e.target.value);
              }}
              title="默认自动追踪当前工作目录最新活跃会话，也可切换查看历史会话"
            >
              <option value="">
                自动追踪最新（{traceState.sessions[0]?.title || traceState.sessions[0]?.sessionId?.slice(0, 8)}）
              </option>
              {traceState.sessions.map((item) => (
                <option key={item.sessionId} value={item.sessionId}>
                  {formatSessionTime(item.updatedAt)} · {item.title || item.sessionId.slice(0, 8)}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      </div>

      {/* 主体区域：方案 C 清爽问答卡片流 + 检查器弹窗 OR 原始终端 */}
      {effectiveMode === 'trace' && traceState.trace ? (
        <>
          <div
            ref={traceScrollRef}
            className="trace-card-list"
            onScroll={handleTraceScroll}
          >
            {traceState.trace.omittedTurns > 0 ? (
              <div className="trace-omitted-banner">
                <span>已折叠更早的 {traceState.trace.omittedTurns} 轮（顶部总计已含全量统计）</span>
                <button
                  type="button"
                  className="button-ghost trace-expand-btn"
                  onClick={() => setMaxTurns(0)}
                >
                  加载全部 {traceState.trace.totalTurns} 轮
                </button>
              </div>
            ) : null}

            {traceState.trace.turns.length === 0 ? (
              <div className="trace-empty-state">
                当前会话已创建，正在等待首轮思考与回复落盘…（也可点击上方「原始终端」查看实时 TUI）
              </div>
            ) : (
              traceState.trace.turns.map((turn) => (
                <TraceTurnCard
                  key={`${traceState.trace.sessionId}-${turn.turnIndex}`}
                  turn={turn}
                  onOpenInspector={setInspectorTurnIndex}
                />
              ))
            )}
          </div>

          {inspectorTurnIndex !== null ? (
            <TraceInspectorModal
              trace={traceState.trace}
              turnIndex={inspectorTurnIndex}
              onSelectTurn={setInspectorTurnIndex}
              onClose={() => setInspectorTurnIndex(null)}
            />
          ) : null}
        </>
      ) : (
        <pre ref={rawOutputRef} className="agent-term-output agent-session-raw-output">
          {terminalOutput || emptyRawPlaceholder}
        </pre>
      )}
    </div>
  );
}

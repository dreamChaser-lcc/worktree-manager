import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { marked } from 'marked';
import { fetchHerdrTerminalTrace } from '../api/client.js';
import { UsageRulesModal } from './UsageRulesModal.jsx';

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

/** 计算净新消耗 Token（未命中缓存的新输入 + 输出，输出已含思考 Token 不重复计入） */
function calcNetTokens(metrics) {
  if (!metrics) return 0;
  if (typeof metrics.netTokens === 'number' && Number.isFinite(metrics.netTokens)) {
    return Math.max(0, metrics.netTokens);
  }
  const miss = Number(metrics.cacheMissTokens || 0);
  const out = Number(metrics.outputTokens || 0);
  if (miss > 0 || out > 0) return Math.max(0, miss + out);
  const input = Number(metrics.inputTokens || 0);
  const hit = Number(metrics.cacheHitTokens || 0);
  return Math.max(0, Math.max(0, input - hit) + out);
}

/** 判断某一步是否为低缓存命中或单步高消耗步骤 */
function isStepSpike(step) {
  const u = step?.usage;
  if (!u) return false;
  const net = calcNetTokens(u);
  return Boolean(
    (u.cacheHitRate !== null && u.cacheHitRate < 50 && u.inputTokens >= 10_000) ||
      (u.hasCredit ? u.credit >= 5 : net >= 50_000)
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
function TraceInspectorModal({ trace, turnIndex, initialStepId = '', modalTitlePrefix = '', onSelectTurn, onClose }) {
  const turns = trace?.turns || [];
  const currentIdx = turns.findIndex((t) => t.turnIndex === turnIndex);
  const turn = currentIdx >= 0 ? turns[currentIdx] : null;

  const [selectedStepId, setSelectedStepId] = useState('');
  const [onlySpike, setOnlySpike] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [replCodeExpanded, setReplCodeExpanded] = useState(false);
  const detailScrollRef = useRef(null);

  useEffect(() => {
    setOnlySpike(false);
    setPromptExpanded(false);
    setReplCodeExpanded(false);
    if (turn && turn.steps.length > 0) {
      if (initialStepId && turn.steps.some((s) => s.id === initialStepId)) {
        setSelectedStepId(initialStepId);
      } else {
        const firstSpike = turn.steps.find(isStepSpike);
        setSelectedStepId((firstSpike || turn.steps[0]).id);
      }
    } else {
      setSelectedStepId('');
    }
  }, [turnIndex, initialStepId, turn?.steps?.length]);

  // 切换选中步骤时自动将右侧详情区滚回顶部并重置 REPL 代码折叠
  useEffect(() => {
    setReplCodeExpanded(false);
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
              <h3 className="trace-modal-title">
                {modalTitlePrefix ? `${modalTitlePrefix} · 思考链路与消耗检查器` : '轮次思考链路与消耗检查器'}
              </h3>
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

        {/* 本轮 3 格账单概览（有积分显示积分；无积分自动切为「本轮净新消耗」） */}
        <div className="trace-modal-kpi-bar">
          {m.hasCredit ? (
            <div className="trace-modal-kpi">
              <span className="trace-modal-kpi-label">本轮总积分</span>
              <strong className={`trace-modal-kpi-val ${m.credit >= 20 ? 'trace-tone-warn' : ''}`}>
                {`${formatCredit(m.credit)} 积分`}
              </strong>
            </div>
          ) : (
            <div
              className="trace-modal-kpi"
              title="净新消耗 = 未命中缓存的新输入 + 输出（已含思考 Token），最贴近实际费用/配额消耗"
            >
              <span className="trace-modal-kpi-label">本轮净新消耗（未命中+输出）</span>
              <div className="trace-modal-kpi-row">
                <strong
                  className={`trace-modal-kpi-val ${calcNetTokens(m) >= 150_000 ? 'trace-tone-warn' : ''}`}
                >
                  {formatTokens(calcNetTokens(m))}
                </strong>
                <span className="trace-modal-kpi-sub">
                  未命中 {formatTokens(m.cacheMissTokens)} · 出 {formatTokens(m.outputTokens)}
                  {m.thinkingTokens > 0 ? `（含思 ${formatTokens(m.thinkingTokens)}）` : ''}
                </span>
              </div>
            </div>
          )}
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
                  const label =
                    step.headline ||
                    (primaryTool
                      ? `${primaryTool.name}${step.toolCalls.length > 1 ? ` +${step.toolCalls.length - 1}` : ''}`
                      : step.assistantText
                        ? '生成最终答复'
                        : '思考分析');
                  const sub =
                    step.toolCalls.length > 1
                      ? step.toolCalls
                          .map((tc) => `${tc.display?.verb || tc.name} ${tc.display?.target || ''}`.trim())
                          .join(' · ')
                      : primaryTool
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
                        ) : u && calcNetTokens(u) > 0 ? (
                          <strong
                            className={`trace-modal-step-cr ${spike ? 'trace-tone-warn' : ''}`}
                            title={`净新消耗 = 未命中 ${formatTokens(u.cacheMissTokens)} + 输出 ${formatTokens(u.outputTokens)}`}
                          >
                            净 {formatTokens(calcNetTokens(u))}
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
                      ) : calcNetTokens(au) > 0 ? (
                        <span
                          className={`trace-stat-tag ${isStepSpike(activeStep) ? 'trace-stat-tag-warn' : ''}`}
                          title="净新消耗 = 未命中缓存输入 + 输出（已含思考 Token）"
                        >
                          净新 {formatTokens(calcNetTokens(au))}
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
                        {activeStep.toolCalls.map((tc) => {
                          const d = tc.display || {};
                          return (
                            <div key={tc.callId} className="trace-modal-tool-card">
                              <div className="trace-modal-tool-head">
                                <span className={`trace-act-tag trace-act-tag-${d.category || 'other'}`}>
                                  {d.verb || tc.name}
                                </span>
                                <span className="trace-modal-tool-name">
                                  {d.target || tc.name}
                                </span>
                                {d.detail ? (
                                  <span className="trace-act-detail">{d.detail}</span>
                                ) : null}
                                {d.addedLines !== null && d.addedLines !== undefined ? (
                                  <span className="trace-diff-counts">
                                    <span className="trace-diff-add">+{d.addedLines}</span>
                                    {d.removedLines !== null && d.removedLines !== undefined ? (
                                      <span className="trace-diff-del">-{d.removedLines}</span>
                                    ) : null}
                                  </span>
                                ) : null}
                                {tc.isPtcChild ? (
                                  <span className="trace-ptc-badge" title="由 CodeBuddy PTC/REPL 批量编排执行">
                                    PTC
                                  </span>
                                ) : null}
                                <span className="trace-modal-tool-res-right">
                                  {tc.durationMs > 0 ? formatDuration(tc.durationMs) : ''}
                                  {tc.durationMs > 0 && tc.resultTitle ? ' · ' : ''}
                                  {tc.resultTitle || ''}
                                </span>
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
                          );
                        })}
                      </div>
                    </div>
                  ) : null}

                  {Array.isArray(activeStep.replContainers) && activeStep.replContainers.length > 0 ? (
                    <div className="trace-modal-section">
                      <button
                        type="button"
                        className="trace-repl-toggle"
                        onClick={() => setReplCodeExpanded((v) => !v)}
                      >
                        <span>{replCodeExpanded ? '▾' : '▸'}</span>
                        <span>
                          原始 REPL 编排代码（{activeStep.replContainers.length} 段 ·{' '}
                          {activeStep.replContainers.reduce((n, r) => n + (r.childCount || 0), 0)} 个子工具）
                        </span>
                      </button>
                      {replCodeExpanded ? (
                        <div className="trace-modal-tool-stack">
                          {activeStep.replContainers.map((rc) => (
                            <div key={rc.callId} className="trace-modal-tool-card">
                              <div className="trace-modal-code-label">{rc.description}</div>
                              <pre className="trace-modal-code">{rc.code}</pre>
                            </div>
                          ))}
                        </div>
                      ) : null}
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

/** 主窗口单轮问答卡片（清爽全宽 + Antigravity 风格轻折叠动作条，支持行内透视子 Agent 实时进展） */
function TraceTurnCard({
  turn,
  onOpenInspector,
  onOpenSubagent,
  onChatWithSubagent
}) {
  const [manualActOpen, setManualActOpen] = useState(null);
  const [systemExpanded, setSystemExpanded] = useState(false);
  const replyHtml = useMemo(() => renderSafeMarkdownHtml(turn.assistantReply), [turn.assistantReply]);
  const m = turn.metrics || {};
  const spikeCount = turn.steps.filter(isStepSpike).length;
  const activities = Array.isArray(turn.activities) ? turn.activities : [];
  const hasActivities = activities.length > 0;
  // 已完成轮次默认折叠仅占 1 行；运行中轮次自动展开紧凑语义动作行，方便实时盯进度
  const actExpanded = manualActOpen !== null ? manualActOpen : turn.status === 'running';
  const isSystemCollapsed = Boolean(turn.autoCollapse) && turn.status !== 'running' && !systemExpanded;

  if (isSystemCollapsed) {
    const netTok = calcNetTokens(m);
    return (
      <article className="trace-card trace-card-system-collapsed">
        <button
          type="button"
          className="trace-system-collapse-btn"
          onClick={() => setSystemExpanded(true)}
          title="系统自动唤醒通知（点击展开查看完整内容与消耗明细）"
        >
          <span className="trace-card-head-left">
            <span className="trace-card-idx">#{turn.turnIndex}</span>
            <span className="trace-card-sender-badge trace-card-sender-system">
              {turn.senderLabel || '系统通知'}
            </span>
            <span className="trace-system-collapse-prompt">{turn.userPrompt || '子 Agent 自动通知'}</span>
          </span>
          <span className="trace-system-collapse-meta">
            {m.hasCredit ? <span>{formatCredit(m.credit)} 分</span> : netTok > 0 ? <span>净 {formatTokens(netTok)}</span> : null}
            {m.totalTokens > 0 ? <span>{formatTokens(m.totalTokens)} tok</span> : null}
            {turn.durationMs > 0 ? <span>{formatDuration(turn.durationMs)}</span> : null}
            <span className="trace-act-caret">▾ 展开</span>
          </span>
        </button>
      </article>
    );
  }

  return (
    <article className={turn.status === 'running' ? 'trace-card trace-card-running' : 'trace-card'}>
      <header className="trace-card-head">
        <div className="trace-card-head-left">
          <span className="trace-card-idx">#{turn.turnIndex}</span>
          {turn.status === 'running' ? <span className="trace-live-dot" title="执行中" /> : null}
          {turn.senderLabel ? (
            <span
              className={
                turn.turnKind === 'system-notification'
                  ? 'trace-card-sender-badge trace-card-sender-system'
                  : 'trace-card-sender-badge trace-card-sender-subagent'
              }
            >
              {turn.senderLabel}
            </span>
          ) : null}
          <span className="trace-card-prompt" title={turn.userPrompt}>
            {turn.userPrompt || '（会话延续）'}
          </span>
        </div>
        <div className="trace-card-head-right">
          {m.model ? <span className="trace-card-model">{m.model}</span> : null}
          {turn.startedAt ? (
            <span className="trace-card-time">{formatClockTime(turn.startedAt)}</span>
          ) : null}
          {turn.autoCollapse ? (
            <button
              type="button"
              className="trace-card-collapse-btn"
              onClick={() => setSystemExpanded(false)}
              title="折叠回紧凑灰条"
            >
              ▴ 折叠
            </button>
          ) : null}
        </div>
      </header>

      {/* Antigravity 风格轻折叠执行轨迹条 */}
      {hasActivities ? (
        <div className="trace-act-section">
          <button
            type="button"
            className="trace-act-summary-btn"
            onClick={() => setManualActOpen(!actExpanded)}
            aria-expanded={actExpanded}
            title="点击展开/收起本轮紧凑执行轨迹（点击任一动作直达大弹窗查看完整思考与代码输出）"
          >
            <span className="trace-act-summary-left">
              {turn.status === 'running' ? (
                <span className="trace-live-dot" />
              ) : turn.status === 'interrupted' ? (
                <span className="trace-tone-warn">⏹</span>
              ) : (
                <span className="trace-act-check">✓</span>
              )}
              <strong className="trace-act-worked">
                {turn.status === 'running'
                  ? turn.durationMs > 0
                    ? `正在执行 ${formatDuration(turn.durationMs)}`
                    : '正在执行'
                  : turn.status === 'interrupted'
                    ? turn.durationMs > 0
                      ? `已暂停 ${formatDuration(turn.durationMs)}`
                      : '已暂停'
                    : turn.durationMs > 0
                      ? `已执行 ${formatDuration(turn.durationMs)}`
                      : '执行完成'}
              </strong>
              {turn.activitySummary ? (
                <span className="trace-act-summary-text">· {turn.activitySummary}</span>
              ) : null}
            </span>
            <span className="trace-act-caret">{actExpanded ? '▴ 收起轨迹' : '▾ 展开轨迹'}</span>
          </button>

          {actExpanded ? (
            <div className="trace-act-list">
              {activities.map((act) => {
                if (act.kind === 'thought') {
                  return (
                    <button
                      key={act.id}
                      type="button"
                      className="trace-act-row trace-act-row-thought"
                      onClick={() => onOpenInspector(turn.turnIndex, act.stepId)}
                      title="点击在检查器弹窗中查看完整思考正文"
                    >
                      <span className="trace-act-thought-text">
                        思考{act.durationMs > 0 ? ` ${formatDuration(act.durationMs)}` : ''}
                      </span>
                      <span className="trace-act-chevron">›</span>
                    </button>
                  );
                }
                if (act.category === 'agent' && act.subagentRef) {
                  const ref = act.subagentRef;
                  const subPayload = {
                    subagentId: ref.subagentId,
                    agentName: ref.agentName,
                    description: act.target || ref.agentName
                  };
                  const previewList = Array.isArray(ref.previewActivities) ? ref.previewActivities.slice(-3) : [];
                  return (
                    <div
                      key={act.id}
                      className={
                        ref.status === 'running'
                          ? 'trace-subagent-inline trace-subagent-inline-running'
                          : 'trace-subagent-inline'
                      }
                    >
                      <div className="trace-subagent-inline-head">
                        <button
                          type="button"
                          className="trace-subagent-inline-main"
                          onClick={() => onOpenSubagent && onOpenSubagent(subPayload)}
                          title="点击切入该子 Agent 完整思考链路与工具明细"
                        >
                          <span className="trace-act-tag trace-act-tag-agent">{act.verb}</span>
                          <span className="trace-subagent-role">@{ref.agentName}</span>
                          <span className="trace-act-target">{act.target}</span>
                          <span className="trace-subagent-meta">
                            {ref.model ? <span>{ref.model}</span> : null}
                            <span>
                              {ref.stepCount} 步 · {ref.toolCallCount} 工具
                            </span>
                            {ref.hasCredit ? <span>{formatCredit(ref.credit)} 积分</span> : null}
                            {ref.turnsCount > 1 ? <span>{ref.turnsCount} 轮</span> : null}
                          </span>
                        </button>
                        <div className="trace-subagent-inline-actions">
                          {ref.status === 'running' ? (
                            <span className="trace-subagent-live-badge">
                              <span className="trace-live-dot" />
                              执行中
                            </span>
                          ) : act.durationMs > 0 || ref.durationMs > 0 ? (
                            <span className="trace-act-dur">
                              {formatDuration(act.durationMs || ref.durationMs)}
                            </span>
                          ) : null}
                          <button
                            type="button"
                            className="trace-subagent-mini-btn"
                            onClick={() => onOpenSubagent && onOpenSubagent(subPayload)}
                            title="进入子 Agent 视图查看完整思考过程与每次工具调用"
                          >
                            查看链路 ↗
                          </button>
                          {onChatWithSubagent ? (
                            <button
                              type="button"
                              className="trace-subagent-mini-btn trace-subagent-mini-btn-accent"
                              onClick={() => onChatWithSubagent(subPayload)}
                              title={`锁定底部输入框定向向 @${ref.agentName} (${ref.subagentId}) 续聊追问`}
                            >
                              与它对话
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="trace-subagent-mini-btn trace-subagent-mini-btn-ghost"
                            onClick={() => onOpenInspector(turn.turnIndex, act.stepId)}
                            title="在主会话检查器中查看此次派发给子 Agent 的原始提示词与返回文本"
                          >
                            主参
                          </button>
                        </div>
                      </div>

                      {previewList.length > 0 || ref.activitySummary ? (
                        <div
                          className="trace-subagent-preview"
                          onClick={() => onOpenSubagent && onOpenSubagent(subPayload)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              onOpenSubagent && onOpenSubagent(subPayload);
                            }
                          }}
                          title="点击展开该子 Agent 的完整思考链路"
                        >
                          {ref.activitySummary ? (
                            <div className="trace-subagent-preview-summary">
                              最新进度：{ref.activitySummary}
                            </div>
                          ) : null}
                          {previewList.map((pa) => (
                            <div key={pa.id} className="trace-subagent-preview-row">
                              <span className={`trace-act-tag trace-act-tag-${pa.category || 'other'}`}>
                                {pa.verb}
                              </span>
                              <span className="trace-subagent-preview-target">
                                {pa.kind === 'thought'
                                  ? pa.durationMs > 0
                                    ? `推理 ${formatDuration(pa.durationMs)}`
                                    : '推理思考中…'
                                  : pa.target}
                              </span>
                              {pa.detail ? <span className="trace-act-detail">{pa.detail}</span> : null}
                              {pa.addedLines !== null && pa.addedLines !== undefined ? (
                                <span className="trace-diff-counts">
                                  <span className="trace-diff-add">+{pa.addedLines}</span>
                                  {pa.removedLines !== null && pa.removedLines !== undefined ? (
                                    <span className="trace-diff-del">-{pa.removedLines}</span>
                                  ) : null}
                                </span>
                              ) : null}
                              <span className="trace-act-right">
                                {pa.status === 'running' ? <span className="trace-live-dot" /> : null}
                                {pa.durationMs > 0 ? (
                                  <span className="trace-act-dur">{formatDuration(pa.durationMs)}</span>
                                ) : null}
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                }
                return (
                  <button
                    key={act.id}
                    type="button"
                    className="trace-act-row"
                    onClick={() => onOpenInspector(turn.turnIndex, act.stepId)}
                    title={`点击在检查器弹窗中查看 Step ${act.stepIndex} 的完整参数与返回输出`}
                  >
                    <span className={`trace-act-tag trace-act-tag-${act.category || 'other'}`}>
                      {act.verb}
                    </span>
                    <span className="trace-act-target">{act.target}</span>
                    {act.detail ? <span className="trace-act-detail">{act.detail}</span> : null}
                    {act.addedLines !== null && act.addedLines !== undefined ? (
                      <span className="trace-diff-counts">
                        <span className="trace-diff-add">+{act.addedLines}</span>
                        {act.removedLines !== null && act.removedLines !== undefined ? (
                          <span className="trace-diff-del">-{act.removedLines}</span>
                        ) : null}
                      </span>
                    ) : null}
                    <span className="trace-act-right">
                      {act.status === 'running' ? <span className="trace-live-dot" /> : null}
                      {act.durationMs > 0 ? (
                        <span className="trace-act-dur">{formatDuration(act.durationMs)}</span>
                      ) : null}
                      <span className="trace-act-chevron">›</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="trace-card-body">
        {turn.assistantReply ? (
          <div className="trace-assistant-reply" dangerouslySetInnerHTML={{ __html: replyHtml }} />
        ) : (
          <div className="trace-running-placeholder">
            {turn.status === 'running'
              ? 'Agent 正在推理或执行工具，上方实时显示执行轨迹，点击任意动作可查看详情…'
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
          ) : calcNetTokens(m) > 0 ? (
            <span
              className={`trace-card-metric-item ${calcNetTokens(m) >= 150_000 ? 'trace-tone-warn' : ''}`}
              title={`本轮净新消耗 = 未命中 ${(m.cacheMissTokens || 0).toLocaleString()} + 输出 ${(m.outputTokens || 0).toLocaleString()}${m.thinkingTokens ? `（含思考 ${m.thinkingTokens.toLocaleString()}）` : ''}`}
            >
              净新 <strong>{formatTokens(calcNetTokens(m))}</strong>
              <em>
                (未命中 {formatTokens(m.cacheMissTokens)} / 出 {formatTokens(m.outputTokens)}
                {m.thinkingTokens > 0 ? ` · 思 ${formatTokens(m.thinkingTokens)}` : ''})
              </em>
            </span>
          ) : null}

          {m.totalTokens > 0 ? (
            <span
              className="trace-card-metric-item"
              title={`总计 ${m.totalTokens.toLocaleString()}（输入 ${m.inputTokens.toLocaleString()} / 命中 ${m.cacheHitTokens.toLocaleString()} / 未命中 ${m.cacheMissTokens.toLocaleString()} / 输出 ${m.outputTokens.toLocaleString()}${m.thinkingTokens ? ` / 思考 ${m.thinkingTokens.toLocaleString()}` : ''}）`}
            >
              {m.hasCredit ? 'Token' : '总 Token'} <strong>{formatTokens(m.totalTokens)}</strong>
              {m.hasCredit ? (
                <em>
                  (入 {formatTokens(m.inputTokens)} / 出 {formatTokens(m.outputTokens)}
                  {m.thinkingTokens > 0 ? ` / 思 ${formatTokens(m.thinkingTokens)}` : ''})
                </em>
              ) : null}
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
          onClick={() => onOpenInspector(turn.turnIndex, '')}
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
  isAgentTerminal = true,
  isFullscreen,
  onToggleFullscreen,
  autoRefresh = true,
  refreshNonce = 0,
  onSessionContextUpdate,
  onTargetSubagentChange,
  onSubagentsUpdate,
  onRequestFocusComposer,
  emptyRawPlaceholder = '（终端暂无可见输出，等待输出或点「手动刷新」）',
  extraClassName = ''
}) {
  const [viewMode, setViewMode] = useState('trace');
  const [userPickedMode, setUserPickedMode] = useState(false);
  const [localFullscreen, setLocalFullscreen] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [activeSubagentId, setActiveSubagentId] = useState('');
  const [maxTurns, setMaxTurns] = useState(40);
  const [inspectorTarget, setInspectorTarget] = useState(null); // { turnIndex, stepId } | null
  const [rulesModalOpen, setRulesModalOpen] = useState(false);
  const [traceState, setTraceState] = useState({
    loading: false,
    available: false,
    reason: '',
    sessionId: '',
    sessions: [],
    trace: null,
    activeSubagent: null
  });

  const traceScrollRef = useRef(null);
  const rawOutputRef = useRef(null);
  const stickToBottomRef = useRef(true);
  const onSessionContextUpdateRef = useRef(onSessionContextUpdate);
  onSessionContextUpdateRef.current = onSessionContextUpdate;
  const onTargetSubagentChangeRef = useRef(onTargetSubagentChange);
  onTargetSubagentChangeRef.current = onTargetSubagentChange;
  const onSubagentsUpdateRef = useRef(onSubagentsUpdate);
  onSubagentsUpdateRef.current = onSubagentsUpdate;

  // 切换终端或终端 Agent 身份变化时重置会话、子 Agent 与视图模式（普通终端默认展示原始输出）
  useEffect(() => {
    setSelectedSessionId('');
    setActiveSubagentId('');
    setMaxTurns(40);
    setInspectorTarget(null);
    setUserPickedMode(false);
    setViewMode(isAgentTerminal ? 'trace' : 'raw');
    stickToBottomRef.current = true;
    if (onTargetSubagentChangeRef.current) {
      onTargetSubagentChangeRef.current(null);
    }
    if (onSubagentsUpdateRef.current) {
      onSubagentsUpdateRef.current([]);
    }
    setTraceState({
      loading: Boolean(terminalAddress && isAgentTerminal),
      available: false,
      reason: isAgentTerminal ? '' : 'not-agent-terminal',
      sessionId: '',
      sessions: [],
      trace: null,
      activeSubagent: null
    });
  }, [terminalAddress, isAgentTerminal]);

  // 拉取结构化思考链路（普通终端跳过拉取，避免误挂同目录其他 Agent 终端的聊天内容）
  useEffect(() => {
    if (!terminalAddress || !isAgentTerminal) return undefined;
    let cancelled = false;

    const loadTrace = async ({ silent = false } = {}) => {
      if (!silent) {
        setTraceState((prev) => ({ ...prev, loading: true }));
      }
      try {
        const res = await fetchHerdrTerminalTrace(terminalAddress, {
          sessionId: selectedSessionId || undefined,
          subagentId: activeSubagentId || undefined,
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
          trace: res?.trace || null,
          activeSubagent: res?.activeSubagent || null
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
  }, [terminalAddress, isAgentTerminal, terminalCwd, selectedSessionId, activeSubagentId, maxTurns, autoRefresh, refreshNonce, userPickedMode]);

  const subagents = useMemo(
    () => (Array.isArray(traceState.trace?.subagents) ? traceState.trace.subagents : []),
    [traceState.trace]
  );

  // 仅当处于当前活跃主会话（未切到历史旧会话）时上报子 Agent 列表，避免跨主会话误传旧 ID
  useEffect(() => {
    if (!onSubagentsUpdateRef.current) return;
    const isLatestSession =
      !selectedSessionId ||
      (traceState.sessions[0] && traceState.sessions[0].sessionId === selectedSessionId);
    onSubagentsUpdateRef.current(isLatestSession ? subagents : []);
  }, [subagents, selectedSessionId, traceState.sessions]);

  // 若切换会话后选中的子 Agent 已不在新会话中，自动回退主会话
  useEffect(() => {
    if (!activeSubagentId) return;
    if (traceState.trace && subagents.length > 0 && !subagents.some((s) => s.subagentId === activeSubagentId)) {
      setActiveSubagentId('');
      setInspectorTarget(null);
      if (onTargetSubagentChangeRef.current) {
        onTargetSubagentChangeRef.current(null);
      }
    }
  }, [activeSubagentId, subagents, traceState.trace]);

  function handleSelectSubagentView(subInfo, { focusComposer = false } = {}) {
    stickToBottomRef.current = true;
    setInspectorTarget(null);
    if (!subInfo || !subInfo.subagentId) {
      setActiveSubagentId('');
      if (onTargetSubagentChangeRef.current) {
        onTargetSubagentChangeRef.current(null);
      }
      return;
    }
    setUserPickedMode(true);
    setViewMode('trace');
    setActiveSubagentId(subInfo.subagentId);
    if (onTargetSubagentChangeRef.current) {
      onTargetSubagentChangeRef.current({
        subagentId: subInfo.subagentId,
        agentName: subInfo.agentName || 'subagent',
        description: subInfo.description || ''
      });
    }
    if (focusComposer && onRequestFocusComposer) {
      onRequestFocusComposer();
    }
  }

  function handleChatWithSubagent(subInfo) {
    if (!subInfo || !subInfo.subagentId) return;
    if (onTargetSubagentChangeRef.current) {
      onTargetSubagentChangeRef.current({
        subagentId: subInfo.subagentId,
        agentName: subInfo.agentName || 'subagent',
        description: subInfo.description || ''
      });
    }
    if (onRequestFocusComposer) {
      onRequestFocusComposer();
    }
  }

  function handleTraceScroll(event) {
    const el = event.currentTarget;
    const distToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distToBottom < 80;
  }

  const activeSubBrief = useMemo(
    () => (activeSubagentId ? subagents.find((s) => s.subagentId === activeSubagentId) || null : null),
    [activeSubagentId, subagents]
  );
  const viewingSubagent = Boolean(activeSubagentId);
  const displayTrace = viewingSubagent
    ? traceState.activeSubagent?.subagentId === activeSubagentId
      ? traceState.activeSubagent.trace
      : null
    : traceState.trace;

  const traceSignature = useMemo(() => {
    const t = displayTrace;
    if (!t) return '';
    const lastTurn = t.turns?.[t.turns.length - 1];
    const lastStep = lastTurn?.steps?.[lastTurn.steps.length - 1];
    return `${activeSubagentId || 'main'}:${t.sessionId}:${t.totalTurns}:${lastTurn?.steps?.length || 0}:${lastTurn?.assistantReply?.length || 0}:${lastStep?.toolCalls?.length || 0}`;
  }, [displayTrace, activeSubagentId]);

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

  const controlledFullscreen = typeof isFullscreen === 'boolean';
  const effectiveFullscreen = controlledFullscreen ? isFullscreen : localFullscreen;

  function handleToggleFullscreen() {
    if (onToggleFullscreen) {
      onToggleFullscreen(!effectiveFullscreen);
    } else {
      setLocalFullscreen((prev) => !prev);
    }
  }

  // 全屏时支持按 Esc 退出（若已打开检查器或规则弹窗，由弹窗优先处理 Esc，不误退全屏）
  useEffect(() => {
    if (!effectiveFullscreen || inspectorTarget !== null || rulesModalOpen) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (onToggleFullscreen) {
          onToggleFullscreen(false);
        } else {
          setLocalFullscreen(false);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [effectiveFullscreen, inspectorTarget, rulesModalOpen, onToggleFullscreen]);

  const effectiveMode = isAgentTerminal && viewMode === 'trace' && traceState.available ? 'trace' : 'raw';
  const combined = traceState.trace?.combinedSummary || null;
  const activeSummary = viewingSubagent
    ? displayTrace?.summary || activeSubBrief?.summary || null
    : combined?.total || traceState.trace?.summary || null;
  const hasSubagentCost = !viewingSubagent && Boolean(combined && combined.subagents?.count > 0);
  const summaryCacheTone = getCacheTone(activeSummary?.cacheHitRate);

  function handleSelectMode(nextMode) {
    setUserPickedMode(true);
    setViewMode(nextMode);
  }

  return (
    <div
      className={`agent-session-viewer ${!controlledFullscreen && effectiveFullscreen ? 'agent-session-viewer-fullscreen' : ''} ${extraClassName}`.trim()}
    >
      {/* 顶部双视图切换 + 会话总计消耗栏（主视角合并主+子并拆解提示；子 Agent 视角独立展示） */}
      <div className="trace-topbar">
        <div className="trace-topbar-left">
          <div className="trace-mode-switch" role="tablist" aria-label="终端显示视图">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === 'trace'}
              className={effectiveMode === 'trace' ? 'trace-mode-btn trace-mode-btn-active' : 'trace-mode-btn'}
              disabled={!isAgentTerminal || !traceState.available}
              onClick={() => handleSelectMode('trace')}
              title={
                !isAgentTerminal
                  ? '该终端为普通命令行窗口（未检测到运行中的 Agent），已显示原始终端输出'
                  : traceState.available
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

          {!isAgentTerminal ? (
            <span className="trace-fallback-hint">
              普通命令行终端（未运行 Agent）· 显示原始窗口输出
            </span>
          ) : activeSummary ? (
            <div className="trace-summary-bar">
              {activeSummary.hasCredit ? (
                <span
                  className="trace-summary-chip trace-summary-chip-credit"
                  title={
                    hasSubagentCost
                      ? `主会话 ${formatCredit(combined.main.credit)} 积分 + ${combined.subagents.count} 个子 Agent ${formatCredit(combined.subagents.credit)} 积分 = 共 ${formatCredit(combined.total.credit)} 积分`
                      : `累计消耗 ${activeSummary.credit} 积分（${activeSummary.modelCalls || 0} 次模型调用）`
                  }
                >
                  {viewingSubagent ? '子积分' : '总积分'}{' '}
                  <strong>{formatCredit(activeSummary.credit)}</strong>
                  {hasSubagentCost ? (
                    <em className="trace-summary-split">
                      主 {formatCredit(combined.main.credit)} / 子 {formatCredit(combined.subagents.credit)}
                    </em>
                  ) : null}
                </span>
              ) : calcNetTokens(activeSummary) > 0 ? (
                <span
                  className="trace-summary-chip trace-summary-chip-credit"
                  title={
                    hasSubagentCost
                      ? `净新消耗（未命中输入+输出）= ${calcNetTokens(activeSummary).toLocaleString()}（未命中 ${(activeSummary.cacheMissTokens || 0).toLocaleString()} + 输出 ${(activeSummary.outputTokens || 0).toLocaleString()}）\n主会话 ${formatTokens(calcNetTokens(combined.main))} + ${combined.subagents.count} 个子 Agent ${formatTokens(calcNetTokens(combined.subagents))}`
                      : `净新消耗（未命中输入+输出）= ${calcNetTokens(activeSummary).toLocaleString()}\n未命中 ${(activeSummary.cacheMissTokens || 0).toLocaleString()} · 输出 ${(activeSummary.outputTokens || 0).toLocaleString()}${activeSummary.thinkingTokens ? `（含思考 ${activeSummary.thinkingTokens.toLocaleString()}）` : ''} · 缓存命中 ${(activeSummary.cacheHitTokens || 0).toLocaleString()}`
                  }
                >
                  {viewingSubagent ? '子净新' : '净新'}{' '}
                  <strong>{formatTokens(calcNetTokens(activeSummary))}</strong>
                  {hasSubagentCost ? (
                    <em className="trace-summary-split">
                      主 {formatTokens(calcNetTokens(combined.main))} / 子{' '}
                      {formatTokens(calcNetTokens(combined.subagents))}
                    </em>
                  ) : (
                    <em className="trace-summary-split">
                      未命中 {formatTokens(activeSummary.cacheMissTokens)} / 出{' '}
                      {formatTokens(activeSummary.outputTokens)}
                    </em>
                  )}
                </span>
              ) : null}
              <span
                className="trace-summary-chip"
                title={
                  hasSubagentCost
                    ? `总 Token ${activeSummary.totalTokens.toLocaleString()}（主 ${formatTokens(combined.main.totalTokens)} / 子 ${formatTokens(combined.subagents.totalTokens)}）\n输入 ${(activeSummary.inputTokens || 0).toLocaleString()} · 命中 ${(activeSummary.cacheHitTokens || 0).toLocaleString()} · 未命中 ${(activeSummary.cacheMissTokens || 0).toLocaleString()} · 输出 ${(activeSummary.outputTokens || 0).toLocaleString()}${activeSummary.thinkingTokens ? `（含思考 ${activeSummary.thinkingTokens.toLocaleString()}）` : ''}`
                    : `累计输入 ${(activeSummary.inputTokens || 0).toLocaleString()} · 命中 ${(activeSummary.cacheHitTokens || 0).toLocaleString()} · 未命中 ${(activeSummary.cacheMissTokens || 0).toLocaleString()} · 输出 ${(activeSummary.outputTokens || 0).toLocaleString()}${activeSummary.thinkingTokens ? ` · 思考 ${activeSummary.thinkingTokens.toLocaleString()}` : ''}`
                }
              >
                累计 <strong>{formatTokens(activeSummary.totalTokens)}</strong> tok
                {!activeSummary.hasCredit && hasSubagentCost ? (
                  <em className="trace-summary-split">
                    主 {formatTokens(combined.main.totalTokens)} / 子 {formatTokens(combined.subagents.totalTokens)}
                  </em>
                ) : null}
              </span>
              {activeSummary.cacheHitRate !== null && activeSummary.cacheHitRate !== undefined ? (
                <span
                  className={`trace-summary-chip trace-summary-chip-${summaryCacheTone}`}
                  title={
                    hasSubagentCost
                      ? `合并均缓存 ${activeSummary.cacheHitRate}%（主 ${combined.main.cacheHitRate ?? '—'}% / 子 ${combined.subagents.cacheHitRate ?? '—'}%）`
                      : `缓存命中 ${(activeSummary.cacheHitTokens || 0).toLocaleString()} / 未命中 ${(activeSummary.cacheMissTokens || 0).toLocaleString()}`
                  }
                >
                  均缓存 <strong>{activeSummary.cacheHitRate}%</strong>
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
                setInspectorTarget(null);
                setActiveSubagentId('');
                if (onTargetSubagentChangeRef.current) {
                  onTargetSubagentChangeRef.current(null);
                }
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
          <button
            type="button"
            className="trace-fullscreen-btn"
            onClick={() => setRulesModalOpen(true)}
            title="查看 Token 计费公式、272K 翻倍红线与上下文传递规则"
          >
            📘 计费规则
          </button>
          <button
            type="button"
            className={
              effectiveFullscreen
                ? 'trace-fullscreen-btn trace-fullscreen-btn-active'
                : 'trace-fullscreen-btn'
            }
            onClick={handleToggleFullscreen}
            title={effectiveFullscreen ? '退出全屏显示（Esc）' : '全屏展开对话记录与输入框'}
            aria-label={effectiveFullscreen ? '退出全屏' : '全屏显示'}
          >
            {effectiveFullscreen ? '⤡ 退出全屏' : '⤢ 全屏'}
          </button>
        </div>
      </div>

      {/* 顶部子 Agent 快捷切换胶囊条（检测到子 Agent 时自动出现） */}
      {effectiveMode === 'trace' && subagents.length > 0 ? (
        <div className="trace-subagent-bar" role="tablist" aria-label="主会话与子 Agent 视角切换">
          <button
            type="button"
            role="tab"
            aria-selected={!viewingSubagent}
            className={!viewingSubagent ? 'trace-subagent-pill trace-subagent-pill-active' : 'trace-subagent-pill'}
            onClick={() => handleSelectSubagentView(null)}
            title="查看主会话完整问答与编排轨迹（底部输入框恢复发给主 Agent）"
          >
            <span className="trace-subagent-pill-name">主会话</span>
            {combined?.main?.hasCredit ? (
              <span className="trace-subagent-pill-meta">{formatCredit(combined.main.credit)}分</span>
            ) : combined?.main && calcNetTokens(combined.main) > 0 ? (
              <span className="trace-subagent-pill-meta">净 {formatTokens(calcNetTokens(combined.main))}</span>
            ) : null}
          </button>

          {subagents.map((sa, idx) => {
            const isSelected = activeSubagentId === sa.subagentId;
            const saNet = calcNetTokens(sa.summary);
            const saCostHint = sa.summary?.hasCredit
              ? `${formatCredit(sa.summary.credit)} 积分`
              : `净新 ${formatTokens(saNet)}（未命中 ${formatTokens(sa.summary?.cacheMissTokens)} / 出 ${formatTokens(sa.summary?.outputTokens)}）· 总 ${formatTokens(sa.summary?.totalTokens)} tok`;
            return (
              <button
                key={sa.subagentId}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={
                  isSelected
                    ? 'trace-subagent-pill trace-subagent-pill-active'
                    : sa.status === 'running'
                      ? 'trace-subagent-pill trace-subagent-pill-running'
                      : 'trace-subagent-pill'
                }
                onClick={() => handleSelectSubagentView(sa)}
                title={`@${sa.agentName} (${sa.subagentId})\n${sa.description}\n模型：${sa.model || '未知'} · ${sa.stepCount} 步 · ${sa.toolCallCount} 工具 · ${saCostHint}\n点击切入查看其思考链路，并锁定底部输入框向它续聊`}
              >
                {sa.status === 'running' ? (
                  <span className="trace-live-dot" />
                ) : (
                  <span className="trace-act-check">✓</span>
                )}
                <span className="trace-subagent-pill-name">
                  @{sa.agentName}
                  {subagents.filter((x) => x.agentName === sa.agentName).length > 1 ? ` #${idx + 1}` : ''}
                </span>
                {sa.turnsCount > 1 ? (
                  <span className="trace-subagent-pill-round">{sa.turnsCount}轮</span>
                ) : null}
                {sa.summary.hasCredit ? (
                  <span className="trace-subagent-pill-meta">{formatCredit(sa.summary.credit)}分</span>
                ) : saNet > 0 ? (
                  <span className="trace-subagent-pill-meta">净 {formatTokens(saNet)}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      {/* 主体区域：方案 C 清爽问答卡片流 + 检查器弹窗 OR 原始终端 */}
      {effectiveMode === 'trace' && traceState.trace ? (
        <>
          {viewingSubagent ? (
            <div className="trace-subagent-banner">
              <div className="trace-subagent-banner-left">
                <span className="trace-act-tag trace-act-tag-agent">子 Agent</span>
                <strong className="trace-subagent-banner-name">
                  @{activeSubBrief?.agentName || traceState.activeSubagent?.agentName || 'subagent'}
                </strong>
                <code className="trace-subagent-banner-id">{activeSubagentId}</code>
                {activeSubBrief?.description ? (
                  <span className="trace-subagent-banner-desc" title={activeSubBrief.description}>
                    {activeSubBrief.description}
                  </span>
                ) : null}
                {activeSubBrief?.model ? (
                  <span className="trace-card-model">{activeSubBrief.model}</span>
                ) : null}
              </div>
              <div className="trace-subagent-banner-actions">
                {onRequestFocusComposer ? (
                  <button
                    type="button"
                    className="trace-subagent-mini-btn trace-subagent-mini-btn-accent"
                    onClick={() => handleChatWithSubagent(activeSubBrief || { subagentId: activeSubagentId, agentName: 'subagent' })}
                    title="聚焦底部输入框，向该子 Agent 发送续聊追问"
                  >
                    向它追问 ↵
                  </button>
                ) : null}
                <button
                  type="button"
                  className="trace-subagent-mini-btn"
                  onClick={() => handleSelectSubagentView(null)}
                >
                  ← 返回主会话
                </button>
              </div>
            </div>
          ) : null}

          <div
            ref={traceScrollRef}
            className="trace-card-list"
            onScroll={handleTraceScroll}
          >
            {viewingSubagent && !displayTrace ? (
              <div className="trace-empty-state">正在加载子 Agent 完整思考链路…</div>
            ) : displayTrace ? (
              <>
                {displayTrace.omittedTurns > 0 ? (
                  <div className="trace-omitted-banner">
                    <span>已折叠更早的 {displayTrace.omittedTurns} 轮（顶部总计已含全量统计）</span>
                    <button
                      type="button"
                      className="button-ghost trace-expand-btn"
                      onClick={() => setMaxTurns(0)}
                    >
                      加载全部 {displayTrace.totalTurns} 轮
                    </button>
                  </div>
                ) : null}

                {displayTrace.turns.length === 0 ? (
                  <div className="trace-empty-state">
                    {viewingSubagent
                      ? '该子 Agent 已启动，正在等待首步思考与工具记录落盘…'
                      : '当前会话已创建，正在等待首轮思考与回复落盘…（也可点击上方「原始终端」查看实时 TUI）'}
                  </div>
                ) : (
                  displayTrace.turns.map((turn) => (
                    <TraceTurnCard
                      key={`${activeSubagentId || displayTrace.sessionId}-${turn.turnIndex}`}
                      turn={turn}
                      onOpenInspector={(tIdx, sId = '') => setInspectorTarget({ turnIndex: tIdx, stepId: sId })}
                      onOpenSubagent={
                        viewingSubagent ? null : (subInfo) => handleSelectSubagentView(subInfo)
                      }
                      onChatWithSubagent={
                        viewingSubagent ? null : (subInfo) => handleChatWithSubagent(subInfo)
                      }
                    />
                  ))
                )}
              </>
            ) : null}
          </div>

          {inspectorTarget !== null && displayTrace ? (
            <TraceInspectorModal
              trace={displayTrace}
              turnIndex={inspectorTarget.turnIndex}
              initialStepId={inspectorTarget.stepId}
              modalTitlePrefix={
                viewingSubagent
                  ? `子 Agent @${activeSubBrief?.agentName || traceState.activeSubagent?.agentName || 'subagent'}`
                  : ''
              }
              onSelectTurn={(nextTurnIdx) => setInspectorTarget({ turnIndex: nextTurnIdx, stepId: '' })}
              onClose={() => setInspectorTarget(null)}
            />
          ) : null}
        </>
      ) : (
        <pre ref={rawOutputRef} className="agent-term-output agent-session-raw-output">
          {terminalOutput || emptyRawPlaceholder}
        </pre>
      )}
      <UsageRulesModal open={rulesModalOpen} onClose={() => setRulesModalOpen(false)} />
    </div>
  );
}

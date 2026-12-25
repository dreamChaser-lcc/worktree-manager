import React, { useEffect, useState } from 'react';
import { fetchRequirementUsageSummary } from '../api/client.js';
import { UsageRulesModal } from './UsageRulesModal.jsx';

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

function formatCredit(val) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 100) return n.toFixed(1).replace(/\.0$/, '');
  return n.toFixed(2).replace(/\.?0+$/, '');
}

function formatDateTime(isoText) {
  if (!isoText) return '—';
  const d = new Date(isoText);
  if (Number.isNaN(d.getTime())) return '—';
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

function getCacheTone(rate) {
  if (rate === null || rate === undefined) return 'mid';
  if (rate >= 70) return 'good';
  if (rate < 50) return 'warn';
  return 'mid';
}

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

function formatProviderLabel(provider) {
  const key = String(provider || '').toLowerCase();
  if (key === 'codex') return 'Codex';
  if (key === 'codebuddy') return 'CodeBuddy';
  if (key === 'claude') return 'Claude';
  return '';
}

/**
 * 单需求内联第 4 个子 Tab：消耗统计（按需点击获取，绝不自动轮询扫描）。
 * 展示该需求工作区及全部关联项目 worktree 下所有会话（含历史接力与子 Agent）的：
 * 1) 顶部 KPI 总览（总积分 + 主/子拆分、累计 Token、均缓存、会话/子代理规模）
 * 2) 按模型汇总表（积分占比、Token 入/出/思、缓存命中率、调用次数）
 * 3) 会话明细列表（支持点击展开旗下各个子 Agent 消耗明细）
 */
export function RequirementUsageTab({ requirementItem }) {
  const reqId = requirementItem?.id || '';
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [data, setData] = useState(null);
  const [expandedSessions, setExpandedSessions] = useState(() => new Set());
  const [dirsExpanded, setDirsExpanded] = useState(false);
  const [rulesModalOpen, setRulesModalOpen] = useState(false);

  // 切换需求时自动重置，保持「点击获取才扫描」的按需体验
  useEffect(() => {
    setLoading(false);
    setErrorText('');
    setData(null);
    setExpandedSessions(new Set());
    setDirsExpanded(false);
  }, [reqId]);

  async function handleFetchUsage() {
    if (!reqId || loading) return;
    setLoading(true);
    setErrorText('');
    try {
      const res = await fetchRequirementUsageSummary(reqId);
      setData(res);
      setExpandedSessions(new Set());
    } catch (err) {
      setErrorText(err?.message || '获取消耗统计失败');
    } finally {
      setLoading(false);
    }
  }

  function toggleSessionExpand(sessionId) {
    setExpandedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }

  if (!requirementItem) {
    return null;
  }

  const targetPreviewPaths = [];
  for (const proj of requirementItem.projectList || []) {
    if (proj?.worktreePath) {
      targetPreviewPaths.push(`${proj.projectName || '项目'}：${proj.worktreePath}`);
    }
  }
  if (requirementItem.workspaceRoot && targetPreviewPaths.length === 0) {
    targetPreviewPaths.push(`需求工作区：${requirementItem.workspaceRoot}`);
  }

  // 尚未点击获取：展示按需获取引导卡
  if (!data && !loading) {
    return (
      <div className="usage-tab-root">
        <div className="usage-idle-card">
          <div className="usage-idle-title">需求工作目录消耗统计</div>
          <p className="usage-idle-desc">
            按需扫描当前需求工作区及关联项目 worktree 下的全部本地会话（含历史接力会话与所有子 Agent），汇总总积分、Token、缓存命中率与各模型消耗分布。
          </p>
          {targetPreviewPaths.length > 0 ? (
            <div className="usage-idle-paths">
              {targetPreviewPaths.map((line) => (
                <div key={line} className="usage-idle-path-item">
                  <code>{line}</code>
                </div>
              ))}
            </div>
          ) : null}
          {errorText ? <div className="alert-error">{errorText}</div> : null}
          <div className="usage-idle-actions">
            <button
              type="button"
              className="button-primary"
              onClick={handleFetchUsage}
              disabled={loading}
            >
              📊 获取统计
            </button>
            <button
              type="button"
              className="button-secondary"
              onClick={() => setRulesModalOpen(true)}
            >
              📘 计费与上下文规则
            </button>
          </div>
        </div>
        <UsageRulesModal open={rulesModalOpen} onClose={() => setRulesModalOpen(false)} />
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="usage-tab-root">
        <div className="usage-idle-card">
          <div className="usage-idle-title">正在扫描该需求下的全部会话日志…</div>
          <p className="usage-idle-desc">
            正在聚合主会话与子 Agent 的积分、Token 与模型调用明细（已启用增量缓存，后续重新获取将瞬时返回）。
          </p>
        </div>
      </div>
    );
  }

  const summary = data?.summary;
  const total = summary?.total || {};
  const mainPart = summary?.main || {};
  const subPart = summary?.subagents || {};
  const models = Array.isArray(data?.models) ? data.models : [];
  const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
  const scannedDirs = Array.isArray(data?.scannedDirectories) ? data.scannedDirectories : [];
  const cacheTone = getCacheTone(total.cacheHitRate);
  const totalNetTokens = calcNetTokens(total);
  const mainNetTokens = calcNetTokens(mainPart);
  const subNetTokens = calcNetTokens(subPart);
  const hasSubagentsInSummary = Number(summary?.subagentCount || 0) > 0;
  const nonCreditSessionCount = sessions.filter((s) => !s?.total?.hasCredit).length;

  return (
    <div className="usage-tab-root">
      {/* 顶部操作与统计时间条 */}
      <div className="usage-toolbar">
        <div className="usage-toolbar-meta">
          <span>统计时间：{formatDateTime(data?.scannedAt)}</span>
          <span>·</span>
          <span>扫描 {scannedDirs.length} 个工作目录</span>
          {scannedDirs.length > 0 ? (
            <button
              type="button"
              className="usage-dir-toggle-btn"
              onClick={() => setDirsExpanded((prev) => !prev)}
              aria-expanded={dirsExpanded}
              title={scannedDirs.map((d) => `${d.label} (${d.sessionCount} 会话): ${d.path}`).join('\n')}
            >
              {dirsExpanded ? '收起目录范围 ▴' : '查看目录范围 ▾'}
            </button>
          ) : null}
        </div>
        <div className="usage-toolbar-actions">
          <button
            type="button"
            className="button-secondary usage-rules-trigger-btn"
            onClick={() => setRulesModalOpen(true)}
            title="查看 Token 计费公式、272K 翻倍红线、单价表与上下文传递机制"
          >
            📘 计费与上下文规则
          </button>
          <button
            type="button"
            className="button-secondary usage-refresh-btn"
            onClick={handleFetchUsage}
            disabled={loading}
          >
            {loading ? '统计中…' : '🔄 重新获取'}
          </button>
        </div>
      </div>

      {dirsExpanded && scannedDirs.length > 0 ? (
        <div className="usage-dir-panel">
          {scannedDirs.map((d) => (
            <div key={d.path} className="usage-dir-row">
              <span className="usage-session-project">{d.label}</span>
              <code className="usage-dir-path">{d.path}</code>
              <span className="usage-dir-count">{d.sessionCount} 个会话</span>
            </div>
          ))}
        </div>
      ) : null}

      {errorText ? <div className="alert-error">{errorText}</div> : null}

      {sessions.length === 0 ? (
        <div className="usage-idle-card">
          <div className="usage-idle-title">未检测到本地会话记录</div>
          <p className="usage-idle-desc">
            当前需求关联的工作目录下尚未找到 CodeBuddy、Codex CLI 或 Claude Code 的本地 JSONL 会话日志。
          </p>
        </div>
      ) : (
        <>
          {/* 1. 顶部 KPI 总览（有积分展示总积分；无积分自动切为「净新消耗 + 主/子总 Token」） */}
          <div className="usage-kpi-grid">
            {total.hasCredit ? (
              <div className="usage-kpi-card">
                <span className="usage-kpi-label">需求总积分</span>
                <strong className="usage-kpi-value usage-kpi-accent">
                  {formatCredit(total.credit)}
                </strong>
                <span className="usage-kpi-sub">
                  主会话 {formatCredit(mainPart.credit)} · 子 Agent {formatCredit(subPart.credit)}
                  {nonCreditSessionCount > 0 ? ` · 另有 ${nonCreditSessionCount} 个无积分会话` : ''}
                </span>
              </div>
            ) : (
              <div
                className="usage-kpi-card"
                title="净新消耗 = 未命中缓存的新输入 + 输出（已含思考 Token），最贴近实际 API 费用/配额消耗"
              >
                <span className="usage-kpi-label">净新消耗（未命中+输出）</span>
                <strong className="usage-kpi-value usage-kpi-accent">
                  {formatTokens(totalNetTokens)}
                </strong>
                <span className="usage-kpi-sub">
                  未命中 {formatTokens(total.cacheMissTokens)} · 出 {formatTokens(total.outputTokens)}
                  {total.thinkingTokens > 0 ? `（含思 ${formatTokens(total.thinkingTokens)}）` : ''}
                </span>
                {hasSubagentsInSummary ? (
                  <span className="usage-kpi-sub">
                    主会话 {formatTokens(mainNetTokens)} · 子 Agent {formatTokens(subNetTokens)}
                  </span>
                ) : null}
              </div>
            )}

            <div className="usage-kpi-card">
              <span className="usage-kpi-label">累计总 Token</span>
              <strong className="usage-kpi-value">{formatTokens(total.totalTokens)}</strong>
              {!total.hasCredit && hasSubagentsInSummary ? (
                <>
                  <span className="usage-kpi-sub">
                    主会话 {formatTokens(mainPart.totalTokens)} · 子 Agent {formatTokens(subPart.totalTokens)}
                  </span>
                  <span className="usage-kpi-sub">
                    入 {formatTokens(total.inputTokens)} · 出 {formatTokens(total.outputTokens)}
                  </span>
                </>
              ) : (
                <span className="usage-kpi-sub">
                  {total.hasCredit ? `净新 ${formatTokens(totalNetTokens)} · ` : ''}
                  入 {formatTokens(total.inputTokens)} · 出 {formatTokens(total.outputTokens)}
                  {total.thinkingTokens > 0 ? `（含思 ${formatTokens(total.thinkingTokens)}）` : ''}
                </span>
              )}
            </div>

            <div className="usage-kpi-card">
              <span className="usage-kpi-label">整体缓存命中率</span>
              <div className="usage-kpi-inline">
                <strong className={`usage-kpi-value trace-tone-${cacheTone}`}>
                  {total.cacheHitRate !== null && total.cacheHitRate !== undefined
                    ? `${total.cacheHitRate}%`
                    : '—'}
                </strong>
                {total.cacheHitRate !== null && total.cacheHitRate !== undefined ? (
                  <span className="trace-bar-track">
                    <span
                      className={`trace-bar-fill trace-bar-fill-${cacheTone}`}
                      style={{ width: `${Math.max(3, Math.min(100, total.cacheHitRate))}%` }}
                    />
                  </span>
                ) : null}
              </div>
              <span className="usage-kpi-sub">
                命中 {formatTokens(total.cacheHitTokens)} / 未命中 {formatTokens(total.cacheMissTokens)}
              </span>
            </div>

            <div className="usage-kpi-card">
              <span className="usage-kpi-label">会话与调用规模</span>
              <strong className="usage-kpi-value">{summary.sessionCount} 个会话</strong>
              <span className="usage-kpi-sub">
                {summary.subagentCount} 个子 Agent · {summary.totalTurns} 轮 · {summary.totalModelCalls} 次请求
              </span>
            </div>
          </div>

          {/* 2. 按模型汇总表 */}
          <section className="usage-section">
            <div className="usage-section-head">
              <h4 className="usage-section-title">按模型汇总（{models.length} 个模型）</h4>
            </div>
            <div className="usage-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>{total.hasCredit ? '积分（占比）' : '净新消耗（占比）'}</th>
                    <th>累计 Token（未命中 / 命中 / 出）</th>
                    <th>缓存命中</th>
                    <th>调用次数（主 / 子）</th>
                  </tr>
                </thead>
                <tbody>
                  {models.map((m) => {
                    const mNet = calcNetTokens(m);
                    const sharePct = total.hasCredit
                      ? m.hasCredit
                        ? m.creditSharePercent
                        : m.tokenSharePercent
                      : typeof m.netTokenSharePercent === 'number'
                        ? m.netTokenSharePercent
                        : m.tokenSharePercent;
                    const mTone = getCacheTone(m.cacheHitRate);
                    return (
                      <tr key={m.modelId || m.model}>
                        <td>
                          <span className="usage-model-name">{m.model}</span>
                        </td>
                        <td>
                          <div className="usage-share-cell">
                            <span className="usage-num-strong">
                              {total.hasCredit
                                ? m.hasCredit
                                  ? `${formatCredit(m.credit)} 分`
                                  : `净新 ${formatTokens(mNet)}`
                                : formatTokens(mNet)}
                            </span>
                            <span className="usage-share-pct">{sharePct}%</span>
                            <span className="usage-share-track">
                              <span
                                className="usage-share-fill"
                                style={{ width: `${Math.max(2, Math.min(100, sharePct))}%` }}
                              />
                            </span>
                          </div>
                          {total.hasCredit && m.hasCredit && (m.mainCredit > 0 || m.subagentCredit > 0) ? (
                            <div className="usage-cell-sub">
                              主 {formatCredit(m.mainCredit)} / 子 {formatCredit(m.subagentCredit)}
                            </div>
                          ) : !m.hasCredit && (m.mainNetTokens > 0 || m.subagentNetTokens > 0) ? (
                            <div className="usage-cell-sub">
                              主 {formatTokens(m.mainNetTokens)} / 子 {formatTokens(m.subagentNetTokens)}
                            </div>
                          ) : null}
                        </td>
                        <td>
                          <div className="usage-num-strong">{formatTokens(m.totalTokens)}</div>
                          <div className="usage-cell-sub">
                            未命中 {formatTokens(m.cacheMissTokens)} · 命中 {formatTokens(m.cacheHitTokens)} · 出{' '}
                            {formatTokens(m.outputTokens)}
                            {m.thinkingTokens > 0 ? `（思 ${formatTokens(m.thinkingTokens)}）` : ''}
                          </div>
                        </td>
                        <td>
                          <span className={`usage-num-strong trace-tone-${mTone}`}>
                            {m.cacheHitRate !== null && m.cacheHitRate !== undefined
                              ? `${m.cacheHitRate}%`
                              : '—'}
                          </span>
                        </td>
                        <td>
                          <div className="usage-num-strong">{m.modelCalls} 次</div>
                          <div className="usage-cell-sub">
                            主 {m.mainCalls} / 子 {m.subagentCalls}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* 3. 会话明细列表（支持展开每个会话旗下的子 Agent 消耗） */}
          <section className="usage-section">
            <div className="usage-section-head">
              <h4 className="usage-section-title">会话明细（共 {sessions.length} 条，按最近活跃倒序）</h4>
            </div>
            <div className="usage-session-list">
              {sessions.map((sess) => {
                const isExpanded = expandedSessions.has(sess.sessionId);
                const hasSubs = Array.isArray(sess.subagents) && sess.subagents.length > 0;
                const mainModels = Array.isArray(sess.mainModels) ? sess.mainModels : [];
                const canExpandDetail = hasSubs || mainModels.length > 1;
                const sTone = getCacheTone(sess.total?.cacheHitRate);
                const mainRowItems =
                  mainModels.length > 0
                    ? mainModels
                    : sess.main && (sess.main.modelCalls > 0 || sess.main.totalTokens > 0)
                      ? [
                          {
                            model: sess.models?.[0] || '—',
                            modelId: sess.models?.[0] || '',
                            modelCalls: sess.main.modelCalls || 0,
                            credit: sess.main.credit || 0,
                            hasCredit: Boolean(sess.main.hasCredit),
                            inputTokens: sess.main.inputTokens || 0,
                            outputTokens: sess.main.outputTokens || 0,
                            thinkingTokens: sess.main.thinkingTokens || 0,
                            totalTokens: sess.main.totalTokens || 0,
                            cacheHitTokens: sess.main.cacheHitTokens || 0,
                            cacheMissTokens: sess.main.cacheMissTokens || 0,
                            cacheHitRate: sess.main.cacheHitRate
                          }
                        ]
                      : [];
                const sessProviderLabel = formatProviderLabel(sess.provider);
                const sessTotalNet = calcNetTokens(sess.total);
                const sessMainNet = calcNetTokens(sess.main);
                const sessSubNet = calcNetTokens(sess.subagentsSummary);
                const sessHasCredit = Boolean(sess.total?.hasCredit);
                const expandBtnLabel = (() => {
                  const parts = [];
                  if (mainRowItems.length > 1) parts.push(`主会话 ${mainRowItems.length} 模型`);
                  else if (mainRowItems.length === 1 && hasSubs) parts.push('主会话');
                  if (hasSubs) parts.push(`${sess.subagents.length} 个子 Agent`);
                  const detailText = parts.join(' + ');
                  return isExpanded ? `▴ 收起明细（${detailText}）` : `▾ 展开明细（${detailText}）`;
                })();
                return (
                  <div key={sess.sessionId} className="usage-session-card">
                    <div className="usage-session-head">
                      <div className="usage-session-title-row">
                        <span className="usage-session-project">{sess.projectLabel}</span>
                        {sessProviderLabel ? (
                          <span className={`usage-provider-badge usage-provider-${String(sess.provider || '').toLowerCase()}`}>
                            {sessProviderLabel}
                          </span>
                        ) : null}
                        <span className="usage-session-title" title={sess.title}>
                          {sess.title || sess.sessionId.slice(0, 8)}
                        </span>
                        <code className="usage-session-id" title={sess.sessionId}>
                          {sess.sessionId.slice(0, 8)}
                        </code>
                        <span className="usage-session-time">{formatDateTime(sess.updatedAt)}</span>
                      </div>
                      <div className="usage-session-models">
                        {(sess.models || []).map((modelName) => (
                          <span key={modelName} className="trace-card-model">
                            {modelName}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="usage-session-foot">
                      <div className="usage-session-metrics">
                        {sessHasCredit ? (
                          <span className="usage-metric-chip usage-metric-chip-accent">
                            合计 <strong>{formatCredit(sess.total.credit)}</strong> 积分
                            {hasSubs ? (
                              <em>
                                （主 {formatCredit(sess.main?.credit)} / 子{' '}
                                {formatCredit(sess.subagentsSummary?.credit)}）
                              </em>
                            ) : null}
                          </span>
                        ) : (
                          <span
                            className="usage-metric-chip usage-metric-chip-accent"
                            title="净新消耗 = 未命中缓存输入 + 输出（已含思考 Token）"
                          >
                            净新 <strong>{formatTokens(sessTotalNet)}</strong>
                            <em>
                              （未命中 {formatTokens(sess.total?.cacheMissTokens)} / 出{' '}
                              {formatTokens(sess.total?.outputTokens)}
                              {sess.total?.thinkingTokens > 0
                                ? ` · 思 ${formatTokens(sess.total.thinkingTokens)}`
                                : ''}
                              {hasSubs ? ` · 主 ${formatTokens(sessMainNet)} / 子 ${formatTokens(sessSubNet)}` : ''}）
                            </em>
                          </span>
                        )}
                        <span className="usage-metric-chip">
                          总 Token <strong>{formatTokens(sess.total?.totalTokens)}</strong>
                          <em>
                            {!sessHasCredit && hasSubs
                              ? `（主 ${formatTokens(sess.main?.totalTokens)} / 子 ${formatTokens(sess.subagentsSummary?.totalTokens)}）`
                              : `（入 ${formatTokens(sess.total?.inputTokens)} / 出 ${formatTokens(sess.total?.outputTokens)}${sess.total?.thinkingTokens > 0 ? ` / 思 ${formatTokens(sess.total.thinkingTokens)}` : ''}）`}
                          </em>
                        </span>
                        {sess.total?.cacheHitRate !== null && sess.total?.cacheHitRate !== undefined ? (
                          <span
                            className="usage-metric-chip"
                            title={`缓存命中 ${formatTokens(sess.total?.cacheHitTokens)} / 未命中 ${formatTokens(sess.total?.cacheMissTokens)}`}
                          >
                            缓存{' '}
                            <strong className={`trace-tone-${sTone}`}>{sess.total.cacheHitRate}%</strong>
                          </span>
                        ) : null}
                        <span className="usage-metric-chip">
                          {sess.turns} 轮 · {sess.total?.modelCalls || 0} 次请求
                        </span>
                      </div>

                      {canExpandDetail ? (
                        <button
                          type="button"
                          className="usage-expand-sub-btn"
                          onClick={() => toggleSessionExpand(sess.sessionId)}
                          aria-expanded={isExpanded}
                        >
                          {expandBtnLabel}
                        </button>
                      ) : null}
                    </div>

                    {canExpandDetail && isExpanded ? (
                      <div className="usage-subagent-table-wrap">
                        <table className="usage-table usage-subagent-table">
                          <thead>
                            <tr>
                              <th>角色 / 来源</th>
                              <th>使用模型</th>
                              <th>{sessHasCredit ? '积分' : '净新消耗（未命中 / 出）'}</th>
                              <th>总 Token（命中 / 未命中 / 出）</th>
                              <th>缓存命中</th>
                              <th>轮数 / 请求</th>
                            </tr>
                          </thead>
                          <tbody>
                            {mainRowItems.map((mm, idx) => {
                              const mmTone = getCacheTone(mm.cacheHitRate);
                              const mmNet = calcNetTokens(mm);
                              return (
                                <tr key={`main-${mm.modelId || mm.model}-${idx}`} className="usage-main-detail-row">
                                  <td>
                                    <span className="usage-main-role-badge">主会话</span>
                                  </td>
                                  <td>
                                    <span className="usage-model-name">{mm.model || '—'}</span>
                                  </td>
                                  <td>
                                    {sessHasCredit ? (
                                      <span className="usage-num-strong">
                                        {mm.hasCredit ? `${formatCredit(mm.credit)} 分` : `净新 ${formatTokens(mmNet)}`}
                                      </span>
                                    ) : (
                                      <>
                                        <span className="usage-num-strong">{formatTokens(mmNet)}</span>
                                        <span className="usage-cell-sub-inline">
                                          （未命中 {formatTokens(mm.cacheMissTokens)} / 出 {formatTokens(mm.outputTokens)}
                                          {mm.thinkingTokens > 0 ? ` · 思 ${formatTokens(mm.thinkingTokens)}` : ''}）
                                        </span>
                                      </>
                                    )}
                                  </td>
                                  <td>
                                    <span className="usage-num-strong">{formatTokens(mm.totalTokens)}</span>
                                    <span className="usage-cell-sub-inline">
                                      （命中 {formatTokens(mm.cacheHitTokens)} / 未命中 {formatTokens(mm.cacheMissTokens)} / 出{' '}
                                      {formatTokens(mm.outputTokens)}）
                                    </span>
                                  </td>
                                  <td>
                                    <span className={`usage-num-strong trace-tone-${mmTone}`}>
                                      {mm.cacheHitRate !== null && mm.cacheHitRate !== undefined
                                        ? `${mm.cacheHitRate}%`
                                        : '—'}
                                    </span>
                                  </td>
                                  <td>
                                    {mainRowItems.length === 1 && sess.turns > 0
                                      ? `${sess.turns} 轮 / ${mm.modelCalls} 次`
                                      : `${mm.modelCalls} 次`}
                                  </td>
                                </tr>
                              );
                            })}
                            {(sess.subagents || []).map((sa) => {
                              const saTone = getCacheTone(sa.cacheHitRate);
                              const saNet = calcNetTokens(sa);
                              return (
                                <tr key={sa.subagentId}>
                                  <td>
                                    <span className="trace-subagent-role">@{sa.agentName}</span>
                                    <code className="usage-sub-id">{sa.subagentId.slice(0, 14)}</code>
                                  </td>
                                  <td>
                                    <span className="usage-model-name">
                                      {sa.model || (sa.models || []).join(', ') || '—'}
                                    </span>
                                  </td>
                                  <td>
                                    {sessHasCredit ? (
                                      <span className="usage-num-strong">
                                        {sa.hasCredit ? `${formatCredit(sa.credit)} 分` : `净新 ${formatTokens(saNet)}`}
                                      </span>
                                    ) : (
                                      <>
                                        <span className="usage-num-strong">{formatTokens(saNet)}</span>
                                        <span className="usage-cell-sub-inline">
                                          （未命中 {formatTokens(sa.cacheMissTokens)} / 出 {formatTokens(sa.outputTokens)}
                                          {sa.thinkingTokens > 0 ? ` · 思 ${formatTokens(sa.thinkingTokens)}` : ''}）
                                        </span>
                                      </>
                                    )}
                                  </td>
                                  <td>
                                    <span className="usage-num-strong">{formatTokens(sa.totalTokens)}</span>
                                    <span className="usage-cell-sub-inline">
                                      （命中 {formatTokens(sa.cacheHitTokens)} / 未命中 {formatTokens(sa.cacheMissTokens)} / 出{' '}
                                      {formatTokens(sa.outputTokens)}）
                                    </span>
                                  </td>
                                  <td>
                                    <span className={`usage-num-strong trace-tone-${saTone}`}>
                                      {sa.cacheHitRate !== null && sa.cacheHitRate !== undefined
                                        ? `${sa.cacheHitRate}%`
                                        : '—'}
                                    </span>
                                  </td>
                                  <td>
                                    {sa.turns} 轮 / {sa.modelCalls} 次
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        </>
      )}
      <UsageRulesModal open={rulesModalOpen} onClose={() => setRulesModalOpen(false)} />
    </div>
  );
}

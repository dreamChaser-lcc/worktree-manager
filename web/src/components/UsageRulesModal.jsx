import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';

const MODEL_PRICING_ROWS = [
  {
    model: 'gpt-6.2-astra',
    low: { in: '$8.00', out: '$40.00', cacheRead: '$0.40' },
    high: { in: '$16.00', out: '$60.00', cacheRead: '$0.80' }
  },
  {
    model: 'gpt-6.2-sol',
    low: { in: '$2.00', out: '$10.00', cacheRead: '$0.10' },
    high: { in: '$4.00', out: '$15.00', cacheRead: '$0.20' }
  },
  {
    model: 'gpt-6.1-sol',
    low: { in: '$2.00', out: '$10.00', cacheRead: '$0.10' },
    high: { in: '$4.00', out: '$15.00', cacheRead: '$0.20' }
  },
  {
    model: 'gpt-6.1-terra',
    low: { in: '$1.00', out: '$5.00', cacheRead: '$0.05' },
    high: { in: '$2.00', out: '$7.50', cacheRead: '$0.10' }
  },
  {
    model: 'gpt-6-astra',
    low: { in: '$10.00', out: '$50.00', cacheRead: '$1.00' },
    high: { in: '$20.00', out: '$75.00', cacheRead: '$2.00' }
  },
  {
    model: 'gpt-6',
    low: { in: '$10.00', out: '$50.00', cacheRead: '$1.00' },
    high: { in: '$20.00', out: '$75.00', cacheRead: '$2.00' }
  },
  {
    model: 'gpt-6-sol',
    low: { in: '$2.00', out: '$10.00', cacheRead: '$0.20' },
    high: { in: '$4.00', out: '$15.00', cacheRead: '$0.40' }
  },
  {
    model: 'gpt-5.6-sol',
    low: { in: '$5.00', out: '$30.00', cacheRead: '$0.50' },
    high: { in: '$10.00', out: '$45.00', cacheRead: '$1.00' }
  },
  {
    model: 'gpt-5.6-terra',
    low: { in: '$2.00', out: '$12.00', cacheRead: '$0.20' },
    high: { in: '$4.00', out: '$18.00', cacheRead: '$0.40' }
  },
  {
    model: 'codex-auto-review',
    low: { in: '$0.20', out: '$1.20', cacheRead: '$0.02' },
    high: { in: '$0.40', out: '$1.80', cacheRead: '$0.04' }
  }
];

/**
 * 统一的「上下文传递、272K 阶梯红线与 Token / 美元计费规则」说明弹窗。
 * 可在「消耗统计」Tab 与「Agent 终端」顶栏一键打开查阅。
 */
export function UsageRulesModal({ open, onClose }) {
  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div className="trace-modal-overlay" role="presentation" onClick={onClose}>
      <div
        className="trace-modal-dialog usage-rules-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="计费公式与上下文规则说明"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="trace-modal-header">
          <div className="trace-modal-header-left">
            <span className="trace-modal-turn-badge">规则</span>
            <div className="trace-modal-titles">
              <h3 className="trace-modal-title">Token 计费公式、272K 阶梯红线与上下文传递规则</h3>
              <span className="trace-modal-subtitle">
                帮助你快速看懂「当前上下文」「累计 Token」「净新消耗」与实际美元费用之间的关系
              </span>
            </div>
          </div>
          <div className="trace-modal-header-actions">
            <button
              type="button"
              className="trace-modal-close-btn"
              onClick={onClose}
              aria-label="关闭规则弹窗"
              title="关闭（Esc）"
            >
              ×
            </button>
          </div>
        </header>

        <div className="usage-rules-body">
          {/* 1. 每次会话如何把上下文传给模型 */}
          <section className="usage-rules-section">
            <h4 className="usage-rules-heading">1. 每次会话如何把上下文传给模型？</h4>
            <div className="usage-rules-grid">
              <div className="usage-rules-card">
                <div className="usage-rules-card-title">当前上下文水位 = 下一笔单次请求输入长度</div>
                <p className="usage-rules-text">
                  大模型本身没有记忆。每次你发新消息或 Agent 调用工具，客户端都会把
                  <strong>「系统指令 + 工具定义 + 本会话此前全部对话与工具返回」</strong>
                  整包重新作为这一次请求的输入（<code>input_tokens</code>）发给模型。
                </p>
                <p className="usage-rules-text">
                  终端顶栏显示的 <code>上下文 133.3K / 950K</code> 就是当前这杯水的实时水位——
                  <strong>它就是用来判断是否触发 272K 翻倍阶梯的唯一指标</strong>。
                </p>
              </div>

              <div className="usage-rules-card">
                <div className="usage-rules-card-title">累计总 Token = 历史每次端出去的总流量</div>
                <p className="usage-rules-text">
                  「消耗统计」和顶部栏里的 <code>累计 16.3M tok</code>，是把本会话所有模型请求（比如 89 次）
                  每次发出去的输入 + 输出全部累加得到的<strong>历史总流量</strong>，用于最终算账，
                  <strong>不用于判断 272K 阶梯</strong>。
                </p>
                <p className="usage-rules-text">
                  <strong>子 Agent 隔离</strong>：主会话和每个子 Agent 各自拥有独立的「小水杯」，互不叠加；
                  阶段结束只回传精简摘要，从而打断上下文滚雪球。
                </p>
              </div>
            </div>
          </section>

          {/* 2. 核心计算公式 */}
          <section className="usage-rules-section">
            <h4 className="usage-rules-heading">2. 净新消耗与美元（$）费用计算公式</h4>
            <div className="usage-rules-formula-box">
              <div className="usage-rules-formula-row">
                <span className="usage-rules-formula-label">净新消耗</span>
                <code className="usage-rules-formula-code">
                  净新消耗 = 未命中缓存输入 (cacheMissTokens) + 输出 (outputTokens，已含思考 Token，不重复计入)
                </code>
              </div>
              <div className="usage-rules-formula-row">
                <span className="usage-rules-formula-label">原始费用 ($)</span>
                <code className="usage-rules-formula-code">
                  原始费用 = (未命中输入 / 100万) × 输入单价 + (缓存命中 / 100万) × 缓存读单价 + (输出 / 100万) × 输出单价
                </code>
              </div>
              <div className="usage-rules-formula-row">
                <span className="usage-rules-formula-label">实际扣费</span>
                <code className="usage-rules-formula-code">
                  实付额度 ($) = 原始费用 × 所选分组倍率（缓存写为 $0.00 免费；换算人民币再乘渠道充值汇率）
                </code>
              </div>
            </div>
            <p className="usage-rules-hint">
              说明：单次请求的缓存命中部分（读）单价通常只有未命中输入的 <strong>1/10 ~ 1/20</strong>（如{' '}
              <code>gpt-6.1-sol</code> 缓存读仅 $0.10/1M，输入为 $2.00/1M，省 95%），因此平台在无积分模式下优先高亮
              <strong>「净新消耗（未命中+输出）」</strong>，最贴近真实费用大头。
            </p>
          </section>

          {/* 3. 272K 翻倍红线警示 */}
          <section className="usage-rules-section">
            <h4 className="usage-rules-heading">3. 272K 高价红线警示（全项一起涨，不只是输入！）</h4>
            <div className="usage-rules-alert">
              <div className="usage-rules-alert-title">
                单次请求上下文一旦超过 272K，整笔请求的 3 项计费全部涨价：
              </div>
              <ul className="usage-rules-list">
                <li>
                  <strong>未命中输入：翻倍（2×）</strong>（例如 <code>gpt-6.1-sol</code> 从 $2.00 → $4.00 / 1M）
                </li>
                <li>
                  <strong>缓存读：同样翻倍（2×）</strong>（从 $0.10 → $0.20 / 1M）
                </li>
                <li>
                  <strong>输出（含思考）：涨 1.5 倍</strong>（从 $10.00 → $15.00 / 1M）
                </li>
              </ul>
              <p className="usage-rules-alert-foot">
                <strong>关键提醒：</strong>哪怕你缓存命中率很高（<strong>90%+</strong>），一旦单次上下文超过{' '}
                <strong>272K</strong>，占大头的<strong>缓存读也会跟着翻倍</strong>，整笔请求的实际总花费几乎直接翻{' '}
                <strong>1.9 ~ 2 倍</strong>！
              </p>
            </div>
          </section>

          {/* 4. 模型阶梯单价参考表 */}
          <section className="usage-rules-section">
            <div className="usage-rules-section-head">
              <h4 className="usage-rules-heading">4. 常用模型原始单价参考（$/1M tokens，未乘分组倍率）</h4>
              <span className="usage-rules-tag">缓存写均为 $0.00</span>
            </div>
            <div className="usage-table-wrap">
              <table className="usage-table usage-rules-price-table">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>≤ 272K（输入 / 输出 / 缓存读）</th>
                    <th>&gt; 272K（输入 / 输出 / 缓存读）</th>
                  </tr>
                </thead>
                <tbody>
                  {MODEL_PRICING_ROWS.map((row) => (
                    <tr key={row.model}>
                      <td>
                        <span className="usage-model-name">{row.model}</span>
                      </td>
                      <td className="usage-rules-mono">
                        输入 <strong>{row.low.in}</strong> · 输出 <strong>{row.low.out}</strong> · 缓存读{' '}
                        <strong>{row.low.cacheRead}</strong>
                      </td>
                      <td className="usage-rules-mono usage-rules-high-tier">
                        输入 <strong>{row.high.in}</strong> · 输出 <strong>{row.high.out}</strong> · 缓存读{' '}
                        <strong>{row.high.cacheRead}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 5. 日常省钱操作建议 */}
          <section className="usage-rules-section">
            <h4 className="usage-rules-heading">5. 日常守住 272K 红线与省 Token 建议</h4>
            <ul className="usage-rules-tips">
              <li>
                <strong>盯紧顶栏水位（220K~250K 及时接力）</strong>：虽然模型窗口显示 950K / 1M，但价格红线是{' '}
                <code>272K</code>。看到顶栏 <code>上下文</code> 接近 220K~250K 且后面还要继续大改时，点一次
                <strong>「换新会话接力（Handoff）」</strong>清零上下文，即可把后续单价继续锁死在低价档。
              </li>
              <li>
                <strong>事后核查单步是否超标</strong>：在「思考链路」点击任一轮的「检视链路」，查看左侧每一步下方的{' '}
                <code>入 XXXK</code>；只要单步 <code>入 ≤ 272K</code>，就没有触发翻倍高价档。
              </li>
              <li>
                <strong>主会话保持轻量 + 同角色复用</strong>：保持主会话只做编排不翻源码，并开启「自动复用子 Agent」，
                既避免主会话滚胖（尤其 Codex 子代理会继承父上下文），又避免同一角色反复新建交冷启动费。
              </li>
              <li>
                <strong>按角色分层选模型</strong>：高价旗舰（<code>astra</code>，4~5× 价）适合关键调研/疑难攻关，
                常规编码用 <code>sol</code>、纯文档/简单检查用 <code>terra</code>（0.5× 价）性价比最高。
              </li>
            </ul>
          </section>
        </div>
      </div>
    </div>,
    document.body
  );
}

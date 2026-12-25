// Agent Trace Mod for Herdr App
// Standalone native GPUI panel & inspector modal for viewing CodeBuddy / Claude
// thinking chains, tool calls, credits, tokens, and cache hit rates without
// depending on any external web server.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  exec,
  appHome,
  checking,
  theme,
  props,
  openOverlay,
  closeOverlay
} from "herdr";

const normPath = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
const baseName = (p) => normPath(p).split("/").pop() || p || "";

function fmtTok(count) {
  const n = Number(count || 0);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    const v = n / 1_000_000;
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    const v = n / 1_000;
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(n));
}

function fmtCredit(val) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 100) return n.toFixed(1).replace(/\.0$/, "");
  return n.toFixed(2).replace(/\.?0+$/, "");
}

function fmtDur(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return `${sec.toFixed(1).replace(/\.0$/, "")}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function fmtClock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function fmtSessionTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function calcNetTok(metrics) {
  if (!metrics) return 0;
  if (typeof metrics.netTokens === "number" && Number.isFinite(metrics.netTokens)) {
    return Math.max(0, metrics.netTokens);
  }
  const miss = Number(metrics.cacheMissTokens || 0);
  const out = Number(metrics.outputTokens || 0);
  if (miss > 0 || out > 0) return Math.max(0, miss + out);
  const input = Number(metrics.inputTokens || 0);
  const hit = Number(metrics.cacheHitTokens || 0);
  return Math.max(0, Math.max(0, input - hit) + out);
}

function isStepSpike(step) {
  const u = step?.usage;
  if (!u) return false;
  return Boolean(
    (u.cacheHitRate !== null && u.cacheHitRate < 50 && u.inputTokens >= 10_000) ||
      (u.hasCredit ? u.credit >= 5 : calcNetTok(u) >= 50_000)
  );
}

function compactPreview(rawText, maxChars = 190) {
  const cleaned = String(rawText || "")
    .replace(/```[\s\S]*?```/g, "[代码块]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

function currentLocation() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null
      ? f.terminal?.includes("/")
        ? f.terminal.split("/")[0]
        : null
      : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || "", on };
}

function cacheColor(t, rate) {
  if (rate === null || rate === undefined) return t.muted;
  if (rate >= 70) return t.ansi2 || t.done || t.accent;
  if (rate < 50) return t.ansi3 || t.blocked || t.accent;
  return t.foreground;
}

function alphaBg(hex, suffix = "22") {
  if (typeof hex === "string" && /^#[0-9a-fA-F]{6}$/.test(hex)) return hex + suffix;
  return hex;
}

function categoryColor(t, category) {
  if (category === "read" || category === "agent") return t.accent;
  if (category === "edit" || category === "write") return t.ansi2 || t.done || t.accent;
  if (category === "run") return t.ansi3 || t.blocked || t.accent;
  if (category === "search") return t.ansi6 || t.accent;
  return t.muted;
}

export default class AgentTrace extends View {
  init(_props, cx) {
    const p = props();

    // 1) 大屏工程检查器弹窗模式
    if (p?.modal && p?.trace) {
      this.modal = true;
      this.trace = p.trace;
      this.turnIndex = p.turnIndex;
      this.modalTitlePrefix = p.modalTitlePrefix || "";
      this.onlySpike = false;
      this.promptExpanded = false;
      this.replExpanded = false;
      this.selectedStepId = this.pickInitialStepId(this.trace, this.turnIndex, p.initialStepId || "");
      this.modalFocus = cx.focus_handle();
      this.modalFocus.focus();
      return;
    }

    // 2) 右侧边栏面板模式
    this.modal = false;
    this.cwd = "";
    this.remoteOn = null;
    this.selectedSessionId = "";
    this.activeSubagentId = "";
    this.showSessionPicker = false;
    this.newestFirst = true;
    this.autoRefresh = true;
    this.loading = false;
    this.inFlight = false;
    this.error = "";
    this.available = false;
    this.reason = "";
    this.sessions = [];
    this.trace = null;
    this.activeSubagent = null;
    this.lastUpdatedAt = "";
    this.maxTurns = 40;
    this.expandedActTurns = new Map(); // turnIndex -> boolean 手动覆写展开态
    this.expandedSystemTurns = new Set(); // turnIndex -> boolean 系统自动通知展开态

    if (checking()) return;

    this.syncLocationAndLoad(cx, { force: true });
    cx.timer.every(3000, (tickCx) => {
      const loc = currentLocation();
      const locChanged = loc.cwd !== this.cwd || loc.on !== this.remoteOn;
      if (locChanged) {
        this.selectedSessionId = "";
        this.activeSubagentId = "";
        this.activeSubagent = null;
        this.showSessionPicker = false;
        this.syncLocationAndLoad(tickCx, { force: true });
      } else if (this.autoRefresh) {
        this.syncLocationAndLoad(tickCx, { silent: true });
      }
    });
  }

  pickInitialStepId(trace, turnIndex, preferredStepId = "") {
    const turn = (trace?.turns || []).find((t) => t.turnIndex === turnIndex);
    if (!turn || !Array.isArray(turn.steps) || turn.steps.length === 0) return "";
    if (preferredStepId && turn.steps.some((s) => s.id === preferredStepId)) {
      return preferredStepId;
    }
    const spike = turn.steps.find(isStepSpike);
    return (spike || turn.steps[0]).id;
  }

  async syncLocationAndLoad(cx, { force = false, silent = false } = {}) {
    if (this.inFlight) return;
    const loc = currentLocation();
    this.cwd = loc.cwd;
    this.remoteOn = loc.on;

    if (!loc.cwd) {
      this.available = false;
      this.reason = "missing-cwd";
      this.trace = null;
      this.sessions = [];
      cx.notify();
      return;
    }

    if (loc.on) {
      this.available = false;
      this.reason = "remote-not-supported";
      this.trace = null;
      this.sessions = [];
      cx.notify();
      return;
    }

    this.inFlight = true;
    if (!silent) {
      this.loading = true;
      this.error = "";
      cx.notify();
    }

    try {
      const scriptPath = `${normPath(appHome())}/mods/agent-trace/trace-cli.mjs`;
      const args = [
        scriptPath,
        loc.cwd,
        this.selectedSessionId || "",
        String(this.maxTurns),
        this.activeSubagentId || ""
      ];
      const res = await exec("node", args, { timeout: 12000 });
      if (res.code !== 0) {
        this.error = (res.stderr || res.stdout || "解析脚本执行失败").trim().slice(0, 240);
        this.available = false;
      } else {
        const parsed = JSON.parse((res.stdout || "{}").trim() || "{}");
        this.error = "";
        this.available = Boolean(parsed.available && parsed.trace);
        this.reason = parsed.reason || "";
        this.sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
        const hasSubList = Array.isArray(parsed.trace?.subagents) ? parsed.trace.subagents : [];
        if (this.activeSubagentId && !hasSubList.some((s) => s.subagentId === this.activeSubagentId)) {
          this.activeSubagentId = "";
        }
        if (
          force ||
          parsed.updatedAt !== this.lastUpdatedAt ||
          !this.trace ||
          this.selectedSessionId ||
          this.activeSubagentId
        ) {
          this.trace = parsed.trace || null;
          this.activeSubagent = parsed.activeSubagent || null;
          this.lastUpdatedAt = parsed.updatedAt || "";
        }
      }
    } catch (err) {
      this.error = String(err?.message || err || "读取本地会话失败").slice(0, 240);
    } finally {
      this.inFlight = false;
      this.loading = false;
      cx.notify();
    }
  }

  selectSubagentView(subagentId, cx) {
    const nextId = String(subagentId || "").trim();
    if (this.activeSubagentId === nextId) return;
    this.activeSubagentId = nextId;
    this.activeSubagent = null;
    this.expandedActTurns = new Map();
    this.syncLocationAndLoad(cx, { force: true });
  }

  openInspectorModal(turnIndex, initialStepId = "") {
    const viewingSub = Boolean(this.activeSubagentId && this.activeSubagent?.trace);
    const targetTrace = viewingSub ? this.activeSubagent.trace : this.trace;
    if (!targetTrace) return;
    openOverlay({
      mod: "agent-trace",
      kind: "dialog",
      width: 1060,
      height: 740,
      props: {
        modal: true,
        trace: targetTrace,
        turnIndex,
        initialStepId,
        modalTitlePrefix: viewingSub ? `子 Agent @${this.activeSubagent.agentName}` : ""
      }
    });
  }

  selectModalTurn(nextTurnIndex, cx) {
    this.turnIndex = nextTurnIndex;
    this.onlySpike = false;
    this.promptExpanded = false;
    this.replExpanded = false;
    this.selectedStepId = this.pickInitialStepId(this.trace, nextTurnIndex, "");
    cx.notify();
  }

  renderModal(t) {
    const close = () => closeOverlay(props().overlay);
    const turns = this.trace?.turns || [];
    const currentIdx = turns.findIndex((item) => item.turnIndex === this.turnIndex);
    const turn = currentIdx >= 0 ? turns[currentIdx] : turns[turns.length - 1] || null;
    if (!turn) {
      return v_flex()
        .id("at-modal-empty")
        .size_full()
        .items_center()
        .justify_center()
        .rounded(10)
        .bg(t.background)
        .border_1()
        .border_color(t.border)
        .text_color(t.muted)
        .child("暂无可检视的轮次数据");
    }

    const m = turn.metrics || {};
    const spikeCount = turn.steps.filter(isStepSpike).length;
    const visibleSteps = this.onlySpike ? turn.steps.filter(isStepSpike) : turn.steps;
    const activeStep = visibleSteps.find((s) => s.id === this.selectedStepId) || visibleSteps[0] || null;
    const au = activeStep?.usage || null;
    const warnColor = t.ansi3 || t.blocked || t.accent;
    const goodColor = t.ansi2 || t.done || t.accent;
    const cyanColor = t.ansi6 || t.accent;

    const btn = (id, label, onClick, { active = false, disabled = false, tone = null } = {}) =>
      div()
        .id(id)
        .h(24)
        .px(8)
        .flex_none()
        .flex()
        .items_center()
        .rounded(5)
        .text_size(11)
        .bg(active ? (tone ? alphaBg(tone, "2a") : t.selected) : t.raised)
        .text_color(disabled ? t.dim : tone && active ? tone : active ? t.accent : t.foreground)
        .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick))
        .child(label);

    return v_flex()
      .id("at-modal")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .rounded(10)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(12.5)
      .track_focus(this.modalFocus)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          close();
          cx.stop_propagation();
        } else if (e.key === "left" && currentIdx > 0) {
          this.selectModalTurn(turns[currentIdx - 1].turnIndex, cx);
          cx.stop_propagation();
        } else if (e.key === "right" && currentIdx < turns.length - 1) {
          this.selectModalTurn(turns[currentIdx + 1].turnIndex, cx);
          cx.stop_propagation();
        }
      })
      // 1) 顶栏：轮次号 + 标题 + 上/下一轮翻页 + 关闭
      .child(
        h_flex()
          .h(44)
          .flex_none()
          .px(16)
          .gap(10)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .bg(t.chrome)
          .child(
            div()
              .px(8)
              .py(2)
              .rounded(99)
              .bg(alphaBg(t.accent, "26"))
              .text_color(t.accent)
              .text_size(11.5)
              .font_semibold()
              .child(`T${turn.turnIndex}`)
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(1)
              .child(
                div()
                  .font_semibold()
                  .text_size(13)
                  .child(
                    this.modalTitlePrefix
                      ? `${this.modalTitlePrefix} · 思考链路与消耗检查器`
                      : "轮次思考链路与消耗检查器"
                  )
              )
              .child(
                div()
                  .text_size(11)
                  .text_color(t.dim)
                  .truncate()
                  .child(
                    `${m.model || this.trace.model || "Agent"} · ${fmtClock(turn.startedAt)}${
                      turn.durationMs ? ` · 总耗时 ${fmtDur(turn.durationMs)}` : ""
                    }${m.modelCallCount ? ` · ${m.modelCallCount} 次模型请求` : ""}`
                  )
              )
          )
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .flex_none()
              .child(
                btn(
                  "at-modal-prev",
                  "← 上一轮",
                  (_e, cx) => currentIdx > 0 && this.selectModalTurn(turns[currentIdx - 1].turnIndex, cx),
                  { disabled: currentIdx <= 0 }
                )
              )
              .child(div().px(4).text_size(11).text_color(t.dim).child(`${currentIdx + 1}/${turns.length}`))
              .child(
                btn(
                  "at-modal-next",
                  "下一轮 →",
                  (_e, cx) =>
                    currentIdx < turns.length - 1 &&
                    this.selectModalTurn(turns[currentIdx + 1].turnIndex, cx),
                  { disabled: currentIdx >= turns.length - 1 }
                )
              )
          )
          .child(
            div()
              .id("at-modal-close")
              .size(26)
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .text_size(16)
              .text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => close())
              .child("×")
          )
      )
      // 2) 3 格本轮账单条
      .child(
        h_flex()
          .flex_none()
          .px(16)
          .py(10)
          .gap(14)
          .border_b(1)
          .border_color(t.border)
          .bg(t.raised)
          .child(
            v_flex()
              .w(210)
              .gap(2)
              .child(
                div()
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(m.hasCredit ? "本轮总积分" : "本轮净新消耗 (未命中+出)")
              )
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(
                    div()
                      .text_size(15)
                      .font_semibold()
                      .text_color(
                        m.hasCredit
                          ? m.credit >= 20
                            ? warnColor
                            : t.foreground
                          : calcNetTok(m) >= 150_000
                            ? warnColor
                            : t.foreground
                      )
                      .child(m.hasCredit ? `${fmtCredit(m.credit)} 积分` : fmtTok(calcNetTok(m)))
                  )
                  .when(!m.hasCredit && calcNetTok(m) > 0, (r) =>
                    r.child(
                      div()
                        .text_size(10.5)
                        .text_color(t.dim)
                        .truncate()
                        .child(`未命中 ${fmtTok(m.cacheMissTokens)} · 出 ${fmtTok(m.outputTokens)}`)
                    )
                  )
              )
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(div().text_size(10.5).text_color(t.dim).child("本轮缓存命中"))
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(
                    div()
                      .text_size(15)
                      .font_semibold()
                      .text_color(cacheColor(t, m.cacheHitRate))
                      .child(
                        m.cacheHitRate !== null && m.cacheHitRate !== undefined
                          ? `${m.cacheHitRate}%`
                          : "—"
                      )
                  )
                  .child(
                    div()
                      .text_size(11)
                      .text_color(t.dim)
                      .truncate()
                      .child(`命中 ${fmtTok(m.cacheHitTokens)} / 未命中 ${fmtTok(m.cacheMissTokens)}`)
                  )
              )
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(div().text_size(10.5).text_color(t.dim).child("本轮累计 Token"))
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(div().text_size(15).font_semibold().child(fmtTok(m.totalTokens)))
                  .child(
                    div()
                      .text_size(11)
                      .text_color(t.dim)
                      .truncate()
                      .child(
                        `入 ${fmtTok(m.inputTokens)} · 出 ${fmtTok(m.outputTokens)}${
                          m.thinkingTokens > 0 ? ` · 思 ${fmtTok(m.thinkingTokens)}` : ""
                        }`
                      )
                  )
              )
          )
      )
      // 3) 完整用户指令折叠行
      .when(Boolean(turn.userPrompt), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(16)
            .py(7)
            .gap(8)
            .items_start()
            .border_b(1)
            .border_color(t.border)
            .bg(t.background)
            .child(
              div()
                .px(6)
                .py(1)
                .rounded(4)
                .bg(t.raised)
                .text_size(10.5)
                .text_color(t.muted)
                .flex_none()
                .child("指令")
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_size(11.5)
                .text_color(t.muted)
                .when(!this.promptExpanded, (p) => p.truncate())
                .child(turn.userPrompt)
            )
            .when(turn.userPrompt.length > 80 || turn.userPrompt.includes("\n"), (row) =>
              row.child(
                div()
                  .id("at-modal-prompt-toggle")
                  .flex_none()
                  .cursor_pointer()
                  .text_size(11)
                  .text_color(t.accent)
                  .on_click((_e, cx) => {
                    this.promptExpanded = !this.promptExpanded;
                    cx.notify();
                  })
                  .child(this.promptExpanded ? "收起" : "展开")
              )
            )
        )
      )
      // 4) 主体左右双栏：左列步骤导航目录 + 右列选中步骤详情
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .overflow_hidden()
          // 左列步骤导航目录
          .child(
            v_flex()
              .w(290)
              .flex_none()
              .h_full()
              .min_h(0)
              .border_r(1)
              .border_color(t.border)
              .bg(t.chrome)
              .child(
                h_flex()
                  .h(34)
                  .flex_none()
                  .px(10)
                  .items_center()
                  .justify_between()
                  .border_b(1)
                  .border_color(t.border)
                  .child(
                    div()
                      .text_size(11.5)
                      .font_semibold()
                      .text_color(t.muted)
                      .child(`执行步骤 (${visibleSteps.length})`)
                  )
                  .when(spikeCount > 0, (hdr) =>
                    hdr.child(
                      btn(
                        "at-modal-spike-filter",
                        this.onlySpike ? "显示全部" : `仅异常 (${spikeCount})`,
                        (_e, cx) => {
                          this.onlySpike = !this.onlySpike;
                          const nextList = this.onlySpike ? turn.steps.filter(isStepSpike) : turn.steps;
                          if (nextList.length > 0 && !nextList.some((s) => s.id === this.selectedStepId)) {
                            this.selectedStepId = nextList[0].id;
                          }
                          cx.notify();
                        },
                        { active: this.onlySpike, tone: warnColor }
                      )
                    )
                  )
              )
              .child(
                div()
                  .relative()
                  .flex_1()
                  .min_h(0)
                  .overflow_hidden()
                  .child(
                    v_flex()
                      .id("at-modal-nav-scroll")
                      .absolute()
                      .inset_0()
                      .overflow_y_scroll()
                      .p(8)
                      .gap(5)
                      .children(
                        visibleSteps.map((step) => {
                          const u = step.usage;
                          const spike = isStepSpike(step);
                          const selected = activeStep && step.id === activeStep.id;
                          const primaryTool = step.toolCalls[0];
                          const kindLabel =
                            step.headline ||
                            (primaryTool
                              ? `${primaryTool.name}${step.toolCalls.length > 1 ? ` +${step.toolCalls.length - 1}` : ""}`
                              : step.assistantText
                                ? "生成最终答复"
                                : "思考分析");
                          const sub =
                            step.toolCalls.length > 1
                              ? step.toolCalls
                                  .map((tc) => `${tc.display?.verb || tc.name} ${tc.display?.target || ""}`.trim())
                                  .join(" · ")
                              : primaryTool
                                ? primaryTool.summary
                                : compactPreview(step.reasoning, 46);

                          return v_flex()
                            .id(`at-step-${step.id}`)
                            .flex_none()
                            .p(8)
                            .gap(3)
                            .rounded(6)
                            .cursor_pointer()
                            .border_1()
                            .border_color(selected ? t.accent : spike ? warnColor : t.border)
                            .bg(selected ? t.selected : t.background)
                            .hover((s) => s.bg(selected ? t.selected : t.hover))
                            .on_click((_e, cx) => {
                              this.selectedStepId = step.id;
                              this.replExpanded = false;
                              cx.notify();
                            })
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .child(div().text_size(11).font_semibold().text_color(t.dim).child(`S${step.stepIndex}`))
                                .child(
                                  div()
                                    .flex_1()
                                    .min_w(0)
                                    .truncate()
                                    .text_size(11.5)
                                    .font_semibold()
                                    .text_color(primaryTool ? cyanColor : t.foreground)
                                    .child(kindLabel)
                                )
                                .when(Boolean(u?.hasCredit), (r) =>
                                  r.child(
                                    div()
                                      .flex_none()
                                      .text_size(11)
                                      .font_semibold()
                                      .text_color(spike ? warnColor : t.foreground)
                                      .child(`${fmtCredit(u.credit)} 积分`)
                                  )
                                )
                                .when(!u?.hasCredit && calcNetTok(u) > 0, (r) =>
                                  r.child(
                                    div()
                                      .flex_none()
                                      .text_size(11)
                                      .font_semibold()
                                      .text_color(spike ? warnColor : t.foreground)
                                      .child(`净 ${fmtTok(calcNetTok(u))}`)
                                  )
                                )
                            )
                            .when(Boolean(sub), (card) =>
                              card.child(div().text_size(10.5).text_color(t.muted).truncate().child(sub))
                            )
                            .when(Boolean(u), (card) =>
                              card.child(
                                h_flex()
                                  .gap(8)
                                  .text_size(10.5)
                                  .child(
                                    div()
                                      .text_color(cacheColor(t, u.cacheHitRate))
                                      .child(`缓存 ${u.cacheHitRate ?? "-"}%`)
                                  )
                                  .child(div().text_color(t.dim).child(`入 ${fmtTok(u.inputTokens)}`))
                                  .when(Boolean(u.durationMs), (f) =>
                                    f.child(div().text_color(t.dim).child(fmtDur(u.durationMs)))
                                  )
                              )
                            );
                        })
                      )
                  )
              )
          )
          // 右列：选中步骤详情
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .h_full()
              .min_h(0)
              .bg(t.background)
              .when(!activeStep, (col) =>
                col.child(div().p(24).text_color(t.dim).child("本轮暂无可检视步骤"))
              )
              .when(Boolean(activeStep), (col) => {
                const detailChildren = [];

                if (activeStep.reasoning) {
                  detailChildren.push(
                    v_flex()
                      .flex_none()
                      .gap(6)
                      .child(div().text_size(11).font_semibold().text_color(t.dim).child("思考过程（Reasoning）"))
                      .child(
                        div()
                          .p(12)
                          .rounded(6)
                          .bg(t.raised)
                          .border_l(3)
                          .border_color(t.accent)
                          .text_size(12.5)
                          .text_color(t.foreground)
                          .child(activeStep.reasoning)
                      )
                  );
                }

                if (activeStep.toolCalls.length > 0) {
                  detailChildren.push(
                    v_flex()
                      .flex_none()
                      .gap(8)
                      .child(
                        div()
                          .text_size(11)
                          .font_semibold()
                          .text_color(t.dim)
                          .child(`工具调用 (${activeStep.toolCalls.length})`)
                      )
                      .children(
                        activeStep.toolCalls.map((tc) => {
                          const d = tc.display || {};
                          const catColor = categoryColor(t, d.category);
                          const delColor = t.ansi1 || warnColor;
                          return v_flex()
                            .id(`at-tc-${tc.callId}`)
                            .flex_none()
                            .p(10)
                            .gap(6)
                            .rounded(6)
                            .bg(t.raised)
                            .border_1()
                            .border_color(t.border)
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .child(
                                  div()
                                    .flex_none()
                                    .px(5)
                                    .py(1)
                                    .rounded(4)
                                    .bg(alphaBg(catColor, "26"))
                                    .text_size(10.5)
                                    .font_semibold()
                                    .text_color(catColor)
                                    .child(d.verb || tc.name)
                                )
                                .child(
                                  div()
                                    .flex_1()
                                    .min_w(0)
                                    .truncate()
                                    .text_size(12)
                                    .font_semibold()
                                    .text_color(t.foreground)
                                    .child(d.target || tc.summary || tc.name)
                                )
                                .when(Boolean(d.detail), (row) =>
                                  row.child(div().flex_none().text_size(11).text_color(t.dim).child(d.detail))
                                )
                                .when(d.addedLines !== null && d.addedLines !== undefined, (row) =>
                                  row.child(
                                    h_flex()
                                      .gap(4)
                                      .flex_none()
                                      .text_size(11)
                                      .font_semibold()
                                      .child(div().text_color(goodColor).child(`+${d.addedLines}`))
                                      .when(d.removedLines !== null && d.removedLines !== undefined, (df) =>
                                        df.child(div().text_color(delColor).child(`-${d.removedLines}`))
                                      )
                                  )
                                )
                                .when(Boolean(tc.isPtcChild), (row) =>
                                  row.child(
                                    div()
                                      .flex_none()
                                      .px(5)
                                      .py(1)
                                      .rounded(99)
                                      .bg(alphaBg(t.accent, "22"))
                                      .text_size(9.5)
                                      .font_semibold()
                                      .text_color(t.accent)
                                      .child("PTC")
                                  )
                                )
                                .when(Boolean(tc.durationMs || tc.resultTitle), (row) =>
                                  row.child(
                                    div()
                                      .flex_none()
                                      .text_size(10.5)
                                      .text_color(t.dim)
                                      .child(
                                        [tc.durationMs ? fmtDur(tc.durationMs) : "", tc.resultTitle || ""]
                                          .filter(Boolean)
                                          .join(" · ")
                                      )
                                  )
                                )
                            )
                            .when(Boolean(tc.argumentsText), (box) =>
                              box.child(
                                v_flex()
                                  .gap(3)
                                  .child(div().text_size(10.5).text_color(t.dim).child("入参"))
                                  .child(
                                    div()
                                      .p(8)
                                      .rounded(5)
                                      .bg(t.chrome)
                                      .border_1()
                                      .border_color(t.border)
                                      .text_size(11)
                                      .text_color(t.foreground)
                                      .child(
                                        tc.argumentsText.length > 3500
                                          ? `${tc.argumentsText.slice(0, 3500)}\n… (已截断)`
                                          : tc.argumentsText
                                      )
                                  )
                              )
                            )
                            .when(Boolean(tc.resultOutput), (box) =>
                              box.child(
                                v_flex()
                                  .gap(3)
                                  .child(
                                    div()
                                      .text_size(10.5)
                                      .text_color(t.dim)
                                      .child(
                                        tc.resultTruncated
                                          ? `返回输出（已截断，完整共 ${tc.resultTotalChars} 字符）`
                                          : "返回输出"
                                      )
                                  )
                                  .child(
                                    div()
                                      .p(8)
                                      .rounded(5)
                                      .bg(t.chrome)
                                      .border_1()
                                      .border_color(t.border)
                                      .text_size(11)
                                      .text_color(t.muted)
                                      .child(
                                        tc.resultOutput.length > 5000
                                          ? `${tc.resultOutput.slice(0, 5000)}\n… (已截断)`
                                          : tc.resultOutput
                                      )
                                  )
                              )
                            );
                        })
                      )
                  );
                }

                if (Array.isArray(activeStep.replContainers) && activeStep.replContainers.length > 0) {
                  const totalChildren = activeStep.replContainers.reduce((n, r) => n + (r.childCount || 0), 0);
                  detailChildren.push(
                    v_flex()
                      .flex_none()
                      .gap(6)
                      .child(
                        div()
                          .id("at-modal-repl-toggle")
                          .cursor_pointer()
                          .text_size(11.5)
                          .text_color(t.muted)
                          .hover((s) => s.text_color(t.foreground))
                          .on_click((_e, cx) => {
                            this.replExpanded = !this.replExpanded;
                            cx.notify();
                          })
                          .child(
                            `${this.replExpanded ? "▾" : "▸"} 原始 REPL 编排代码 (${activeStep.replContainers.length} 段 · ${totalChildren} 个子工具)`
                          )
                      )
                      .when(this.replExpanded, (box) =>
                        box.children(
                          activeStep.replContainers.map((rc) =>
                            v_flex()
                              .id(`at-rc-${rc.callId}`)
                              .p(10)
                              .gap(4)
                              .rounded(6)
                              .bg(t.chrome)
                              .border_1()
                              .border_color(t.border)
                              .child(div().text_size(11).text_color(t.dim).child(rc.description || "REPL"))
                              .child(div().text_size(11).text_color(t.foreground).child(rc.code || ""))
                          )
                        )
                      )
                  );
                }

                if (activeStep.assistantText) {
                  detailChildren.push(
                    v_flex()
                      .flex_none()
                      .gap(6)
                      .child(div().text_size(11).font_semibold().text_color(t.dim).child("本步产出答复"))
                      .child(
                        div()
                          .p(12)
                          .rounded(6)
                          .bg(t.raised)
                          .border_1()
                          .border_color(t.border)
                          .text_size(12.5)
                          .text_color(t.foreground)
                          .child(activeStep.assistantText)
                      )
                  );
                }

                if (detailChildren.length === 0) {
                  detailChildren.push(div().p(16).text_color(t.dim).child("本步骤无正文或工具详情"));
                }

                return col
                  .child(
                    h_flex()
                      .flex_none()
                      .px(16)
                      .py(9)
                      .gap(8)
                      .items_center()
                      .justify_between()
                      .border_b(1)
                      .border_color(t.border)
                      .child(
                        div()
                          .text_size(12.5)
                          .font_semibold()
                          .child(
                            `Step ${activeStep.stepIndex} 详情${
                              activeStep.timestamp ? ` · ${fmtClock(activeStep.timestamp)}` : ""
                            }`
                          )
                      )
                      .when(Boolean(au), (hdr) =>
                        hdr.child(
                          h_flex()
                            .gap(6)
                            .items_center()
                            .flex_wrap()
                            .when(Boolean(au.hasCredit), (b) =>
                              b.child(
                                div()
                                  .px(7)
                                  .py(2)
                                  .rounded(99)
                                  .bg(isStepSpike(activeStep) ? alphaBg(warnColor, "28") : t.raised)
                                  .text_size(11)
                                  .font_semibold()
                                  .text_color(isStepSpike(activeStep) ? warnColor : t.foreground)
                                  .child(`积分 ${fmtCredit(au.credit)}`)
                              )
                            )
                            .when(au.cacheHitRate !== null, (b) =>
                              b.child(
                                div()
                                  .px(7)
                                  .py(2)
                                  .rounded(99)
                                  .bg(alphaBg(cacheColor(t, au.cacheHitRate), "24"))
                                  .text_size(11)
                                  .font_semibold()
                                  .text_color(cacheColor(t, au.cacheHitRate))
                                  .child(
                                    `缓存 ${au.cacheHitRate}% (${fmtTok(au.cacheHitTokens)}/${fmtTok(au.inputTokens)})`
                                  )
                              )
                            )
                            .child(
                              div()
                                .px(7)
                                .py(2)
                                .rounded(99)
                                .bg(t.raised)
                                .text_size(11)
                                .text_color(t.muted)
                                .child(
                                  `入 ${fmtTok(au.inputTokens)} / 出 ${fmtTok(au.outputTokens)}${
                                    au.thinkingTokens > 0 ? ` / 思 ${fmtTok(au.thinkingTokens)}` : ""
                                  }`
                                )
                            )
                            .when(Boolean(au.durationMs), (b) =>
                              b.child(div().text_size(11).text_color(t.dim).child(fmtDur(au.durationMs)))
                            )
                        )
                      )
                  )
                  .child(
                    div()
                      .relative()
                      .flex_1()
                      .min_h(0)
                      .overflow_hidden()
                      .child(
                        v_flex()
                          .id("at-modal-detail-scroll")
                          .absolute()
                          .inset_0()
                          .overflow_y_scroll()
                          .p(16)
                          .gap(14)
                          .children(detailChildren)
                      )
                  );
              })
          )
      );
  }

  render() {
    const t = theme();
    if (this.modal) return this.renderModal(t);

    const warnColor = t.ansi3 || t.blocked || t.accent;
    const subagents = Array.isArray(this.trace?.subagents) ? this.trace.subagents : [];
    const viewingSub = Boolean(this.activeSubagentId);
    const activeSubBrief = viewingSub
      ? subagents.find((s) => s.subagentId === this.activeSubagentId) || null
      : null;
    const displayTrace = viewingSub
      ? this.activeSubagent?.subagentId === this.activeSubagentId
        ? this.activeSubagent.trace
        : null
      : this.trace;
    const combined = this.trace?.combinedSummary || null;
    const summary = viewingSub
      ? displayTrace?.summary || activeSubBrief?.summary || null
      : combined?.total || this.trace?.summary || null;
    const hasSubCost = !viewingSub && Boolean(combined && combined.subagents?.count > 0);
    const rawTurns = displayTrace?.turns || [];
    const displayTurns = this.newestFirst ? [...rawTurns].reverse() : rawTurns;

    const smallBtn = (id, label, onClick, active = false) =>
      div()
        .id(id)
        .h(22)
        .px(7)
        .flex_none()
        .flex()
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .text_size(11)
        .bg(active ? t.selected : t.raised)
        .text_color(active ? t.accent : t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(onClick)
        .child(label);

    return v_flex()
      .id("agent-trace-panel")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .rounded(10)
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(12.5)
      // 1) 顶部栏：目录标题 + 排序/自动刷新/手动刷新
      .child(
        h_flex()
          .h(36)
          .flex_none()
          .px(10)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .bg(t.chrome)
          .child(svg("mods/agent-trace/trace.svg").size(14).flex_none().text_color(t.accent))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .font_semibold()
              .text_size(12)
              .child(this.cwd ? `Trace · ${baseName(this.cwd)}` : "Agent Trace")
          )
          .child(
            smallBtn(
              "at-order-btn",
              this.newestFirst ? "最新在前" : "时间正序",
              (_e, cx) => {
                this.newestFirst = !this.newestFirst;
                cx.notify();
              }
            )
          )
          .child(
            smallBtn(
              "at-auto-btn",
              this.autoRefresh ? "自动:开" : "自动:关",
              (_e, cx) => {
                this.autoRefresh = !this.autoRefresh;
                cx.notify();
              },
              this.autoRefresh
            )
          )
          .child(
            smallBtn("at-refresh-btn", this.loading ? "…" : "刷新", (_e, cx) =>
              this.syncLocationAndLoad(cx, { force: true })
            )
          )
      )
      // 2) 会话总计消耗条（第一层统计） + 历史会话切换
      .when(Boolean(summary), (panel) =>
        panel.child(
          v_flex()
            .flex_none()
            .px(10)
            .py(8)
            .gap(6)
            .border_b(1)
            .border_color(t.border)
            .bg(t.raised)
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .flex_wrap()
                .when(Boolean(summary.hasCredit), (row) =>
                  row.child(
                    div()
                      .px(7)
                      .py(2)
                      .rounded(99)
                      .bg(alphaBg(t.accent, "24"))
                      .text_size(11)
                      .font_semibold()
                      .text_color(t.accent)
                      .child(
                        hasSubCost
                          ? `总积分 ${fmtCredit(summary.credit)} (主 ${fmtCredit(combined.main.credit)} / 子 ${fmtCredit(combined.subagents.credit)})`
                          : `${viewingSub ? "子积分" : "总积分"} ${fmtCredit(summary.credit)}`
                      )
                  )
                )
                .when(!summary.hasCredit && calcNetTok(summary) > 0, (row) =>
                  row.child(
                    div()
                      .px(7)
                      .py(2)
                      .rounded(99)
                      .bg(alphaBg(t.accent, "24"))
                      .text_size(11)
                      .font_semibold()
                      .text_color(t.accent)
                      .child(
                        hasSubCost
                          ? `净新 ${fmtTok(calcNetTok(summary))} (主 ${fmtTok(calcNetTok(combined.main))} / 子 ${fmtTok(calcNetTok(combined.subagents))})`
                          : `${viewingSub ? "子净新" : "净新"} ${fmtTok(calcNetTok(summary))}`
                      )
                  )
                )
                .child(
                  div()
                    .px(7)
                    .py(2)
                    .rounded(99)
                    .bg(t.background)
                    .text_size(11)
                    .text_color(t.muted)
                    .child(
                      !summary.hasCredit && hasSubCost
                        ? `累计 ${fmtTok(summary.totalTokens)} tok (主 ${fmtTok(combined.main.totalTokens)} / 子 ${fmtTok(combined.subagents.totalTokens)})`
                        : `累计 ${fmtTok(summary.totalTokens)} tok`
                    )
                )
                .when(summary.cacheHitRate !== null && summary.cacheHitRate !== undefined, (row) =>
                  row.child(
                    div()
                      .px(7)
                      .py(2)
                      .rounded(99)
                      .bg(alphaBg(cacheColor(t, summary.cacheHitRate), "22"))
                      .text_size(11)
                      .font_semibold()
                      .text_color(cacheColor(t, summary.cacheHitRate))
                      .child(`均缓存 ${summary.cacheHitRate}%`)
                  )
                )
                .child(
                  div()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(
                      `${viewingSub ? (displayTrace?.summary?.turns || activeSubBrief?.turnsCount || 0) : (this.trace?.summary?.turns || 0)} 轮 · ${summary.modelCalls || 0} 次请求`
                    )
                )
            )
            // 顶部子 Agent 胶囊切换条
            .when(subagents.length > 0, (bar) =>
              bar.child(
                h_flex()
                  .gap(5)
                  .items_center()
                  .flex_wrap()
                  .child(
                    div()
                      .id("at-sub-main")
                      .px(8)
                      .py(2)
                      .rounded(99)
                      .cursor_pointer()
                      .text_size(10.5)
                      .font_semibold()
                      .border_1()
                      .border_color(!viewingSub ? t.accent : t.border)
                      .bg(!viewingSub ? t.accent : t.background)
                      .text_color(!viewingSub ? t.background : t.muted)
                      .on_click((_e, cx) => this.selectSubagentView("", cx))
                      .child(
                        combined?.main?.hasCredit
                          ? `主会话 · ${fmtCredit(combined.main.credit)}分`
                          : combined?.main && calcNetTok(combined.main) > 0
                            ? `主会话 · 净${fmtTok(calcNetTok(combined.main))}`
                            : "主会话"
                      )
                  )
                  .children(
                    subagents.map((sa, idx) => {
                      const active = this.activeSubagentId === sa.subagentId;
                      const dup = subagents.filter((x) => x.agentName === sa.agentName).length > 1;
                      const saNet = calcNetTok(sa.summary);
                      const costSeg = sa.summary?.hasCredit
                        ? ` · ${fmtCredit(sa.summary.credit)}分`
                        : saNet > 0
                          ? ` · 净${fmtTok(saNet)}`
                          : "";
                      const label = `${sa.status === "running" ? "● " : "✓ "}@${sa.agentName}${dup ? ` #${idx + 1}` : ""}${sa.turnsCount > 1 ? ` ${sa.turnsCount}轮` : ""}${costSeg}`;
                      return div()
                        .id(`at-sub-pill-${sa.subagentId}`)
                        .px(8)
                        .py(2)
                        .rounded(99)
                        .cursor_pointer()
                        .text_size(10.5)
                        .font_semibold()
                        .border_1()
                        .border_color(active || sa.status === "running" ? t.accent : t.border)
                        .bg(
                          active
                            ? t.accent
                            : sa.status === "running"
                              ? alphaBg(t.accent, "22")
                              : t.background
                        )
                        .text_color(active ? t.background : sa.status === "running" ? t.accent : t.foreground)
                        .on_click((_e, cx) => this.selectSubagentView(sa.subagentId, cx))
                        .child(label);
                    })
                  )
              )
            )
            .when(viewingSub, (bar) =>
              bar.child(
                h_flex()
                  .px(8)
                  .py(4)
                  .rounded(6)
                  .bg(alphaBg(t.accent, "1c"))
                  .border_1()
                  .border_color(alphaBg(t.accent, "66"))
                  .items_center()
                  .justify_between()
                  .gap(6)
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_size(11)
                      .text_color(t.accent)
                      .child(
                        `子 Agent @${activeSubBrief?.agentName || this.activeSubagent?.agentName || "subagent"} · ${this.activeSubagentId.slice(0, 14)}${activeSubBrief?.description ? ` · ${activeSubBrief.description}` : ""}`
                      )
                  )
                  .child(
                    div()
                      .id("at-sub-back-main")
                      .flex_none()
                      .cursor_pointer()
                      .text_size(10.5)
                      .font_semibold()
                      .text_color(t.accent)
                      .on_click((_e, cx) => this.selectSubagentView("", cx))
                      .child("← 返回主会话")
                  )
              )
            )
            .when(this.sessions.length > 1, (bar) =>
              bar.child(
                v_flex()
                  .gap(4)
                  .child(
                    h_flex()
                      .items_center()
                      .justify_between()
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .truncate()
                          .text_size(11)
                          .text_color(t.dim)
                          .child(
                            this.selectedSessionId
                              ? `当前会话：${this.trace?.title || this.selectedSessionId.slice(0, 8)}`
                              : `自动追踪最新：${this.trace?.title || this.sessions[0]?.title || ""}`
                          )
                      )
                      .child(
                        div()
                          .id("at-session-toggle")
                          .flex_none()
                          .cursor_pointer()
                          .text_size(11)
                          .text_color(t.accent)
                          .on_click((_e, cx) => {
                            this.showSessionPicker = !this.showSessionPicker;
                            cx.notify();
                          })
                          .child(this.showSessionPicker ? "收起 ▴" : `切换会话 (${this.sessions.length}) ▾`)
                      )
                  )
                  .when(this.showSessionPicker, (picker) =>
                    picker.child(
                      v_flex()
                        .gap(3)
                        .pt(2)
                        .child(
                          div()
                            .id("at-sess-auto")
                            .px(8)
                            .py(4)
                            .rounded(5)
                            .cursor_pointer()
                            .text_size(11)
                            .bg(!this.selectedSessionId ? t.selected : t.background)
                            .text_color(!this.selectedSessionId ? t.accent : t.muted)
                            .hover((s) => s.bg(t.hover))
                            .on_click((_e, cx) => {
                              this.selectedSessionId = "";
                              this.activeSubagentId = "";
                              this.activeSubagent = null;
                              this.showSessionPicker = false;
                              this.syncLocationAndLoad(cx, { force: true });
                            })
                            .child("● 自动追踪当前目录最新活跃会话")
                        )
                        .children(
                          this.sessions.slice(0, 8).map((sItem) => {
                            const active = this.selectedSessionId === sItem.sessionId;
                            return div()
                              .id(`at-sess-${sItem.sessionId}`)
                              .px(8)
                              .py(4)
                              .rounded(5)
                              .cursor_pointer()
                              .text_size(11)
                              .truncate()
                              .bg(active ? t.selected : t.background)
                              .text_color(active ? t.accent : t.foreground)
                              .hover((s) => s.bg(t.hover))
                              .on_click((_e, cx) => {
                                this.selectedSessionId = sItem.sessionId;
                                this.activeSubagentId = "";
                                this.activeSubagent = null;
                                this.showSessionPicker = false;
                                this.syncLocationAndLoad(cx, { force: true });
                              })
                              .child(`${fmtSessionTime(sItem.updatedAt)} · ${sItem.title}`);
                          })
                        )
                    )
                  )
              )
            )
        )
      )
      // 3) 主内容滚动区：方案 C 清爽问答卡片列表（点击「检视链路 ↗」弹原生大屏检查器）
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .overflow_hidden()
          .when(Boolean(this.error), (body) =>
            body.child(div().p(14).text_size(12).text_color(t.ansi1 || warnColor).child(`读取失败：${this.error}`))
          )
          .when(!this.error && !this.available, (body) =>
            body.child(
              v_flex()
                .p(16)
                .gap(6)
                .child(
                  div()
                    .font_semibold()
                    .text_color(t.foreground)
                    .child(
                      this.loading
                        ? "正在读取本地会话思考链路…"
                        : this.reason === "remote-not-supported"
                          ? "当前聚焦终端位于远程机器"
                          : "当前目录暂无本地 Agent 会话日志"
                    )
                )
                .child(
                  div()
                    .text_size(11.5)
                    .text_color(t.dim)
                    .child(
                      this.reason === "remote-not-supported"
                        ? "Trace 面板目前直接读取本机 ~/.codebuddy、~/.codex 与 ~/.claude 会话 JSONL。"
                        : `检测目录：${this.cwd || "(未聚焦终端)"}\n在当前终端运行 CodeBuddy / Codex CLI / Claude Code 并产生对话后，这里会自动展示每轮思考链路、积分/净新 Token 与缓存命中率。`
                    )
                )
            )
          )
          .when(!this.error && this.available, (body) =>
            body.child(
              v_flex()
                .id("at-turns-scroll")
                .absolute()
                .inset_0()
                .overflow_y_scroll()
                .p(10)
                .gap(8)
                .when(Boolean(displayTrace?.omittedTurns), (list) =>
                  list.child(
                    h_flex()
                      .flex_none()
                      .px(10)
                      .py(6)
                      .rounded(6)
                      .bg(t.raised)
                      .items_center()
                      .justify_between()
                      .child(
                        div()
                          .text_size(11)
                          .text_color(t.dim)
                          .child(`已折叠更早的 ${displayTrace.omittedTurns} 轮`)
                      )
                      .child(
                        div()
                          .id("at-load-all")
                          .cursor_pointer()
                          .text_size(11)
                          .text_color(t.accent)
                          .on_click((_e, cx) => {
                            this.maxTurns = 0;
                            this.syncLocationAndLoad(cx, { force: true });
                          })
                          .child(`加载全部 ${displayTrace.totalTurns} 轮`)
                      )
                  )
                )
                .children(
                  displayTurns.map((turn) => {
                    const m = turn.metrics || {};
                    const spikeCount = turn.steps.filter(isStepSpike).length;
                    const replyPreview = compactPreview(turn.assistantReply, 180);
                    const activities = Array.isArray(turn.activities) ? turn.activities : [];
                    const hasAct = activities.length > 0;
                    const manualOpen = this.expandedActTurns.has(turn.turnIndex)
                      ? this.expandedActTurns.get(turn.turnIndex)
                      : null;
                    const actOpen = manualOpen !== null ? manualOpen : turn.status === "running";
                    const goodColor = t.ansi2 || t.done || t.accent;
                    const delColor = t.ansi1 || warnColor;
                    const isSystemCollapsed =
                      Boolean(turn.autoCollapse) &&
                      turn.status !== "running" &&
                      !this.expandedSystemTurns.has(turn.turnIndex);

                    if (isSystemCollapsed) {
                      const costText = m.hasCredit
                        ? `${fmtCredit(m.credit)}分`
                        : calcNetTok(m) > 0
                          ? `净${fmtTok(calcNetTok(m))}`
                          : "";
                      return h_flex()
                        .id(`at-turn-sys-${turn.turnIndex}`)
                        .flex_none()
                        .px(10)
                        .py(6)
                        .gap(6)
                        .items_center()
                        .rounded(7)
                        .border_1()
                        .border_color(t.border)
                        .bg(t.raised)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => {
                          this.expandedSystemTurns.add(turn.turnIndex);
                          cx.notify();
                        })
                        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`#${turn.turnIndex}`))
                        .child(
                          div()
                            .flex_none()
                            .px(5)
                            .py(1)
                            .rounded(4)
                            .bg(t.background)
                            .text_size(10)
                            .text_color(t.muted)
                            .child(turn.senderLabel || "系统通知")
                        )
                        .child(
                          div()
                            .flex_1()
                            .min_w(0)
                            .truncate()
                            .text_size(11)
                            .text_color(t.muted)
                            .child(turn.userPrompt || "子 Agent 自动通知")
                        )
                        .when(Boolean(costText), (r) =>
                          r.child(div().flex_none().text_size(10.5).text_color(t.dim).child(costText))
                        )
                        .child(div().flex_none().text_size(10.5).text_color(t.dim).child("▾ 展开"));
                    }

                    return v_flex()
                      .id(`at-turn-card-${turn.turnIndex}`)
                      .flex_none()
                      .rounded(8)
                      .border_1()
                      .border_color(turn.status === "running" ? t.accent : t.border)
                      .bg(t.chrome)
                      .overflow_hidden()
                      // 卡片头
                      .child(
                        h_flex()
                          .px(10)
                          .py(7)
                          .gap(6)
                          .items_center()
                          .bg(t.raised)
                          .border_b(1)
                          .border_color(t.border)
                          .child(
                            div()
                              .flex_none()
                              .text_size(11)
                              .font_semibold()
                              .text_color(t.dim)
                              .child(`#${turn.turnIndex}`)
                          )
                          .when(Boolean(turn.senderLabel), (hdr) =>
                            hdr.child(
                              div()
                                .flex_none()
                                .px(5)
                                .py(1)
                                .rounded(4)
                                .bg(turn.turnKind === "system-notification" ? t.background : alphaBg(t.accent, "24"))
                                .text_size(10)
                                .font_semibold()
                                .text_color(turn.turnKind === "system-notification" ? t.muted : t.accent)
                                .child(turn.senderLabel)
                            )
                          )
                          .child(
                            div()
                              .flex_1()
                              .min_w(0)
                              .truncate()
                              .text_size(12)
                              .font_semibold()
                              .child(turn.userPrompt || "（会话延续）")
                          )
                          .child(
                            div()
                              .flex_none()
                              .text_size(10.5)
                              .text_color(t.dim)
                              .child(fmtClock(turn.startedAt))
                          )
                          .when(Boolean(turn.autoCollapse), (hdr) =>
                            hdr.child(
                              div()
                                .id(`at-turn-sys-collapse-${turn.turnIndex}`)
                                .flex_none()
                                .cursor_pointer()
                                .text_size(10.5)
                                .text_color(t.dim)
                                .on_click((_e, cx) => {
                                  this.expandedSystemTurns.delete(turn.turnIndex);
                                  cx.notify();
                                })
                                .child("▴ 折叠")
                            )
                          )
                      )
                      // Antigravity 风格轻折叠语义执行轨迹条
                      .when(hasAct, (card) =>
                        card.child(
                          v_flex()
                            .border_b(1)
                            .border_color(t.border)
                            .bg(t.background)
                            .child(
                              h_flex()
                                .id(`at-act-toggle-${turn.turnIndex}`)
                                .px(10)
                                .py(6)
                                .gap(6)
                                .items_center()
                                .justify_between()
                                .cursor_pointer()
                                .hover((s) => s.bg(t.hover))
                                .on_click((_e, cx) => {
                                  this.expandedActTurns.set(turn.turnIndex, !actOpen);
                                  cx.notify();
                                })
                                .child(
                                  h_flex()
                                    .gap(5)
                                    .items_center()
                                    .flex_1()
                                    .min_w(0)
                                    .child(
                                      div()
                                        .flex_none()
                                        .text_size(11)
                                        .font_semibold()
                                        .text_color(
                                          turn.status === "running"
                                            ? t.accent
                                            : turn.status === "interrupted"
                                              ? warnColor
                                              : goodColor
                                        )
                                        .child(
                                          turn.status === "running"
                                            ? "●"
                                            : turn.status === "interrupted"
                                              ? "⏹"
                                              : "✓"
                                        )
                                    )
                                    .child(
                                      div()
                                        .flex_none()
                                        .text_size(11)
                                        .font_semibold()
                                        .text_color(t.foreground)
                                        .child(
                                          turn.status === "running"
                                            ? "正在执行"
                                            : turn.status === "interrupted"
                                              ? turn.durationMs > 0
                                                ? `已暂停 ${fmtDur(turn.durationMs)}`
                                                : "已暂停"
                                              : turn.durationMs > 0
                                                ? `已执行 ${fmtDur(turn.durationMs)}`
                                                : "执行完成"
                                        )
                                    )
                                    .when(Boolean(turn.activitySummary), (r) =>
                                      r.child(
                                        div()
                                          .flex_1()
                                          .min_w(0)
                                          .truncate()
                                          .text_size(11)
                                          .text_color(t.muted)
                                          .child(`· ${turn.activitySummary}`)
                                      )
                                    )
                                )
                                .child(
                                  div()
                                    .flex_none()
                                    .text_size(10.5)
                                    .text_color(t.dim)
                                    .child(actOpen ? "▴ 收起" : "▾ 轨迹")
                                )
                            )
                            .when(actOpen, (sec) =>
                              sec.child(
                                v_flex()
                                  .ml(12)
                                  .pl(8)
                                  .pr(8)
                                  .pb(7)
                                  .gap(2)
                                  .border_l(2)
                                  .border_color(t.border)
                                  .children(
                                    activities.map((act) => {
                                      if (act.kind === "thought") {
                                        return h_flex()
                                          .id(`at-act-row-${turn.turnIndex}-${act.id}`)
                                          .px(6)
                                          .py(3)
                                          .rounded(4)
                                          .items_center()
                                          .justify_between()
                                          .cursor_pointer()
                                          .hover((s) => s.bg(t.hover))
                                          .on_click(() => this.openInspectorModal(turn.turnIndex, act.stepId))
                                          .child(
                                            div()
                                              .text_size(11)
                                              .text_color(t.dim)
                                              .child(`思考${act.durationMs > 0 ? ` ${fmtDur(act.durationMs)}` : ""}`)
                                          )
                                          .child(div().text_size(11).text_color(t.dim).child("›"));
                                      }
                                      if (act.category === "agent" && act.subagentRef && !viewingSub) {
                                        const ref = act.subagentRef;
                                        const previewList = Array.isArray(ref.previewActivities)
                                          ? ref.previewActivities.slice(-3)
                                          : [];
                                        return v_flex()
                                          .id(`at-act-sub-${turn.turnIndex}-${act.id}`)
                                          .my(2)
                                          .rounded(6)
                                          .border_1()
                                          .border_color(ref.status === "running" ? t.accent : t.border)
                                          .bg(ref.status === "running" ? alphaBg(t.accent, "16") : t.raised)
                                          .overflow_hidden()
                                          .child(
                                            h_flex()
                                              .px(7)
                                              .py(4)
                                              .gap(5)
                                              .items_center()
                                              .cursor_pointer()
                                              .hover((s) => s.bg(t.hover))
                                              .on_click((_e, cx) => this.selectSubagentView(ref.subagentId, cx))
                                              .child(
                                                div()
                                                  .flex_none()
                                                  .px(4)
                                                  .py(1)
                                                  .rounded(3)
                                                  .bg(alphaBg(t.accent, "26"))
                                                  .text_size(10)
                                                  .font_semibold()
                                                  .text_color(t.accent)
                                                  .child(`@${ref.agentName}`)
                                              )
                                              .child(
                                                div()
                                                  .flex_1()
                                                  .min_w(0)
                                                  .truncate()
                                                  .text_size(11)
                                                  .font_semibold()
                                                  .text_color(t.foreground)
                                                  .child(act.target)
                                              )
                                              .child(
                                                div()
                                                  .flex_none()
                                                  .text_size(10)
                                                  .text_color(ref.status === "running" ? t.accent : t.dim)
                                                  .child(
                                                    `${ref.status === "running" ? "● " : ""}${ref.stepCount}步${ref.hasCredit ? ` · ${fmtCredit(ref.credit)}分` : ""}`
                                                  )
                                              )
                                              .child(
                                                div()
                                                  .flex_none()
                                                  .text_size(10.5)
                                                  .font_semibold()
                                                  .text_color(t.accent)
                                                  .child("查看 ↗")
                                              )
                                          )
                                          .when(previewList.length > 0, (card) =>
                                            card.child(
                                              v_flex()
                                                .px(7)
                                                .py(4)
                                                .gap(2)
                                                .border_t(1)
                                                .border_color(t.border)
                                                .bg(t.background)
                                                .cursor_pointer()
                                                .on_click((_e, cx) => this.selectSubagentView(ref.subagentId, cx))
                                                .children(
                                                  previewList.map((pa) => {
                                                    const pColor = categoryColor(t, pa.category);
                                                    return h_flex()
                                                      .gap(5)
                                                      .items_center()
                                                      .child(
                                                        div()
                                                          .flex_none()
                                                          .px(3)
                                                          .rounded(3)
                                                          .bg(alphaBg(pColor, "22"))
                                                          .text_size(9.5)
                                                          .font_semibold()
                                                          .text_color(pColor)
                                                          .child(pa.verb)
                                                      )
                                                      .child(
                                                        div()
                                                          .flex_1()
                                                          .min_w(0)
                                                          .truncate()
                                                          .text_size(10.5)
                                                          .text_color(t.muted)
                                                          .child(
                                                            pa.kind === "thought"
                                                              ? pa.durationMs > 0
                                                                ? `推理 ${fmtDur(pa.durationMs)}`
                                                                : "推理中…"
                                                              : pa.target
                                                          )
                                                      );
                                                  })
                                                )
                                            )
                                          );
                                      }
                                      const catColor = categoryColor(t, act.category);
                                      return h_flex()
                                        .id(`at-act-row-${turn.turnIndex}-${act.id}`)
                                        .px(6)
                                        .py(3)
                                        .gap(6)
                                        .rounded(4)
                                        .items_center()
                                        .cursor_pointer()
                                        .hover((s) => s.bg(t.hover))
                                        .on_click(() => this.openInspectorModal(turn.turnIndex, act.stepId))
                                        .child(
                                          div()
                                            .flex_none()
                                            .px(4)
                                            .py(1)
                                            .rounded(3)
                                            .bg(alphaBg(catColor, "26"))
                                            .text_size(10)
                                            .font_semibold()
                                            .text_color(catColor)
                                            .child(act.verb)
                                        )
                                        .child(
                                          div()
                                            .flex_1()
                                            .min_w(0)
                                            .truncate()
                                            .text_size(11)
                                            .text_color(t.foreground)
                                            .child(act.target)
                                        )
                                        .when(Boolean(act.detail), (r) =>
                                          r.child(div().flex_none().text_size(10.5).text_color(t.dim).child(act.detail))
                                        )
                                        .when(act.addedLines !== null && act.addedLines !== undefined, (r) =>
                                          r.child(
                                            h_flex()
                                              .gap(3)
                                              .flex_none()
                                              .text_size(10.5)
                                              .font_semibold()
                                              .child(div().text_color(goodColor).child(`+${act.addedLines}`))
                                              .when(act.removedLines !== null && act.removedLines !== undefined, (df) =>
                                                df.child(div().text_color(delColor).child(`-${act.removedLines}`))
                                              )
                                          )
                                        )
                                        .when(act.durationMs > 0, (r) =>
                                          r.child(div().flex_none().text_size(10).text_color(t.dim).child(fmtDur(act.durationMs)))
                                        )
                                        .child(div().flex_none().text_size(11).text_color(t.dim).child("›"));
                                    })
                                  )
                              )
                            )
                        )
                      )
                      // 卡片回复预览
                      .child(
                        div()
                          .px(10)
                          .py(8)
                          .text_size(11.5)
                          .text_color(replyPreview ? t.muted : t.dim)
                          .child(
                            replyPreview ||
                              (turn.status === "running"
                                ? "Agent 正在思考或执行工具，上方实时显示执行轨迹…"
                                : "（本轮无文本答复，点击下方查看工具步骤）")
                          )
                      )
                      // 卡片底栏：消耗指标 + 检视链路大弹窗入口
                      .child(
                        h_flex()
                          .px(10)
                          .py(7)
                          .gap(6)
                          .items_center()
                          .justify_between()
                          .border_t(1)
                          .border_color(t.border)
                          .bg(t.raised)
                          .child(
                            h_flex()
                              .gap(8)
                              .items_center()
                              .flex_wrap()
                              .flex_1()
                              .min_w(0)
                              .when(Boolean(m.hasCredit), (r) =>
                                r.child(
                                  div()
                                    .text_size(11)
                                    .font_semibold()
                                    .text_color(m.credit >= 20 ? warnColor : t.foreground)
                                    .child(`${fmtCredit(m.credit)} 积分`)
                                )
                              )
                              .when(!m.hasCredit && calcNetTok(m) > 0, (r) =>
                                r.child(
                                  div()
                                    .text_size(11)
                                    .font_semibold()
                                    .text_color(calcNetTok(m) >= 150_000 ? warnColor : t.accent)
                                    .child(`净新 ${fmtTok(calcNetTok(m))}`)
                                )
                              )
                              .when(m.totalTokens > 0, (r) =>
                                r.child(div().text_size(11).text_color(t.muted).child(`${fmtTok(m.totalTokens)} tok`))
                              )
                              .when(m.cacheHitRate !== null && m.cacheHitRate !== undefined, (r) =>
                                r.child(
                                  div()
                                    .text_size(11)
                                    .font_semibold()
                                    .text_color(cacheColor(t, m.cacheHitRate))
                                    .child(`缓存 ${m.cacheHitRate}%`)
                                )
                              )
                              .when(Boolean(turn.durationMs), (r) =>
                                r.child(div().text_size(10.5).text_color(t.dim).child(fmtDur(turn.durationMs)))
                              )
                          )
                          .child(
                            h_flex()
                              .id(`at-open-modal-${turn.turnIndex}`)
                              .flex_none()
                              .h(24)
                              .px(8)
                              .gap(5)
                              .items_center()
                              .rounded(5)
                              .cursor_pointer()
                              .border_1()
                              .border_color(spikeCount > 0 ? warnColor : t.accent)
                              .bg(alphaBg(t.accent, "22"))
                              .text_size(11)
                              .font_semibold()
                              .text_color(t.accent)
                              .hover((s) => s.bg(alphaBg(t.accent, "3c")))
                              .on_click(() => this.openInspectorModal(turn.turnIndex, ""))
                              .child(`检视 (${turn.steps.length}步) ↗`)
                          )
                      );
                  })
                )
            )
          )
      );
  }
}

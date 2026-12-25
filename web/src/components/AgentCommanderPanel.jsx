import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  dispatchAgentTask,
  fetchAgentCommanderOverview,
  fetchFlowkitHandoff,
  fetchHerdrTerminalOutput,
  focusMainInHerdrTerminal,
  generateRequirementWorkspace,
  interruptHerdrTerminal,
  killHerdrTerminal,
  launchRequirementSteward,
  linkFlowkitTaskToRequirement,
  openDirectoryInEditor,
  openInHerdrApp,
  sendHerdrTerminalMessage,
  setRequirementLifecycle
} from '../api/client.js';
import { usePendingActions } from '../utils/usePendingActions.js';
import { toast } from '../utils/toast.js';
import { DirectoryPicker } from './DirectoryPicker.jsx';
import { FlowkitTaskDocViewer } from './FlowkitTaskDocViewer.jsx';
import { RequirementWorktreeTab } from './RequirementWorktreeTab.jsx';
import { RequirementUsageTab } from './RequirementUsageTab.jsx';
import { RequirementTaskForm } from './RequirementTaskForm.jsx';
import { AgentSessionViewer } from './AgentSessionViewer.jsx';
import { TaskLifecycleTag } from './TaskLifecycleTag.jsx';

async function copyText(textValue) {
  const text = String(textValue || '');
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 降级
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } finally {
    document.body.removeChild(textarea);
  }
}

const PERMISSION_MODE_OPTION_LIST = [
  { value: 'bypass', label: '全部权限（自动跳过权限确认，推荐）' },
  { value: 'acceptEdits', label: '自动同意文件编辑（高危命令仍确认）' },
  { value: 'default', label: '默认权限（按 CLI 原策略逐次询问）' }
];

const LIFECYCLE_TAB_LIST = [
  { value: '全部', label: '全部' },
  { value: '待开发', label: '待开发' },
  { value: '开发中', label: '开发中' },
  { value: '测试中', label: '测试中' },
  { value: '已发布', label: '已发布' }
];

function previewLaunchCommand(cliItem, permissionMode, continueLastSession = false) {
  if (!cliItem) return '';
  const cmd = String(cliItem.command || '').trim();
  const base = cmd.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
  const extraArgs = Array.isArray(cliItem.args) ? cliItem.args : [];
  const continueArgs = !continueLastSession
    ? []
    : base === 'codebuddy' || base === 'claude'
      ? ['--continue']
      : base === 'codex'
        ? ['resume', '--last']
        : [];
  let permArgs = [];
  if (permissionMode === 'bypass') {
    if (base === 'codebuddy') permArgs = ['--permission-mode', 'bypassPermissions'];
    else if (base === 'claude') permArgs = ['--dangerously-skip-permissions'];
    else if (base === 'codex') permArgs = ['--dangerously-bypass-approvals-and-sandbox'];
    else if (base === 'gemini') permArgs = ['--yolo'];
  } else if (permissionMode === 'acceptEdits') {
    if (base === 'codebuddy' || base === 'claude') permArgs = ['--permission-mode', 'acceptEdits'];
    else if (base === 'codex') permArgs = ['--full-auto'];
  }
  return [cmd, ...continueArgs, ...permArgs, ...extraArgs].filter(Boolean).join(' ');
}

/**
 * 综合计算终端上下文占用：
 * 1) 优先使用后端从实时会话 JSONL（~/.codebuddy / ~/.claude）读取的精确 token 与轮数；
 * 2) 若当前 CLI 无本地会话 JSONL，则尝试从终端输出尾部解析 token/百分比；
 * 3) 最后回退到对话轮数估算（结合 hc turn 与屏幕内 "✔ Worked for" 次数，避免误显 0 轮）。
 */
function parseTerminalContextUsage(outputText, turnCount, sessionContext) {
  if (sessionContext && (sessionContext.usedTokens > 0 || sessionContext.turns > 0)) {
    return {
      source: sessionContext.source || 'session-jsonl',
      percent: Number(sessionContext.percent || 0),
      label: sessionContext.label || `上下文（${sessionContext.turns || 0} 轮）`,
      level: sessionContext.level || 'normal',
      model: sessionContext.model || ''
    };
  }
  const tailText = String(outputText || '').slice(-1800);
  // 匹配形如 "45.2k / 200k" 或 "120K/400K" 或 "45000 / 200000 tokens"
  const ratioMatch = tailText.match(/(\d+(?:\.\d+)?)\s*([kKmM])?\s*\/\s*(\d+(?:\.\d+)?)\s*([kKmM])?(?:\s*(?:tokens?|ctx|context))?/);
  if (ratioMatch) {
    const toNumber = (val, unit) => {
      const n = Number(val);
      if (!Number.isFinite(n)) return 0;
      if (unit && unit.toLowerCase() === 'k') return n * 1000;
      if (unit && unit.toLowerCase() === 'm') return n * 1000000;
      return n;
    };
    const used = toNumber(ratioMatch[1], ratioMatch[2]);
    const total = toNumber(ratioMatch[3], ratioMatch[4]);
    if (total >= 8000 && used <= total * 1.1) {
      const pct = Math.min(100, Math.round((used / total) * 100));
      const label = `${ratioMatch[1]}${ratioMatch[2] || ''} / ${ratioMatch[3]}${ratioMatch[4] || ''}`;
      return {
        source: 'terminal',
        percent: pct,
        label: `上下文 ${label}（${pct}%）`,
        level: pct >= 85 ? 'danger' : pct >= 60 ? 'warning' : 'normal'
      };
    }
  }
  // 匹配形如 "context: 42%" 或 "上下文 42%" 或 "42% context"
  const pctMatch =
    tailText.match(/(?:context|ctx|上下文)[^0-9\n]{0,12}(\d{1,3})\s*%/i) ||
    tailText.match(/(\d{1,3})\s*%\s*(?:context|ctx|上下文)/i);
  if (pctMatch) {
    const pct = Math.min(100, Number(pctMatch[1]));
    return {
      source: 'terminal',
      percent: pct,
      label: `上下文占用 ${pct}%`,
      level: pct >= 85 ? 'danger' : pct >= 60 ? 'warning' : 'normal'
    };
  }
  // 回退：结合 hc turn 与终端屏幕里的 "✔ Worked for" 次数估算轮数
  const workedMatches = String(outputText || '').match(/✔\s*Worked for\s+\d+/g);
  const screenTurns = workedMatches ? workedMatches.length : 0;
  const turns = Math.max(0, Number(turnCount || 0), screenTurns);
  const estimatedPct = Math.min(100, Math.round((turns / 28) * 100));
  return {
    source: 'turns',
    percent: estimatedPct,
    label: turns > 0 ? `上下文（约 ${estimatedPct}% · ${turns} 轮）` : '上下文（等待首轮回复）',
    level: turns >= 25 ? 'danger' : turns >= 15 ? 'warning' : 'normal'
  };
}

/** 汇总当前主会话内每个角色最新 1 个子 Agent 实例（供自动 resume 复用提醒） */
function buildLatestSubagentPerRole(subagents) {
  if (!Array.isArray(subagents) || subagents.length === 0) return [];
  const byRole = new Map();
  for (const sa of subagents) {
    if (!sa?.subagentId) continue;
    const role = String(sa.agentName || 'subagent').trim();
    byRole.set(role, { agentName: role, subagentId: sa.subagentId });
  }
  return Array.from(byRole.values());
}

/** 在主会话普通指令末尾附带极简角色复用映射（让老会话与长会话也不再重复新开同角色子 Agent） */
function appendSubagentReuseHint(rawText, latestRoleList) {
  const text = String(rawText || '').trim();
  if (!text || !Array.isArray(latestRoleList) || latestRoleList.length === 0) return text;
  const mappingText = latestRoleList.map((item) => `${item.agentName}=${item.subagentId}`).join(', ');
  return `${text}\n\n[本会话已有子 Agent 映射（如需调用同角色请务必传 resume 复用原实例，且必须同步调用、严禁同时传 run_in_background: true 或 name，否则会忽略 resume 重复新开）：${mappingText}]`;
}

/** 封装定向向指定子 Agent 续聊的轻量路由提示词（指示主 Agent 零重读直接 Agent({ resume }) 透传） */
function formatSubagentDirectedPrompt(rawText, targetSubagent) {
  const text = String(rawText || '').trim();
  if (!text || !targetSubagent?.subagentId) return text;
  const roleLabel = targetSubagent.agentName ? `@${targetSubagent.agentName}` : '子 Agent';
  return [
    `[定向续聊子 Agent: ${roleLabel} | Agent ID: ${targetSubagent.subagentId}]`,
    `请不要在主会话中自行重读业务源码或重写方案文件，请直接同步调用 Agent 工具并传入 resume: "${targetSubagent.subagentId}"（严禁传 run_in_background: true 或 name，否则会忽略 resume 新开实例），将下方用户消息原样转交给该子 Agent 续聊处理，并在收到后简明转述结论：`,
    '',
    text
  ].join('\n');
}

const DISPATCH_ACTION_META = {
  start: { title: '🚀 启动需求开发（/fk-start）', placeholder: '可选：补充需求文档链接、原型或首轮注意事项...' },
  fix: { title: '🐛 派发 Bug 修复（/fk-fix）', placeholder: '粘贴 TAPD 缺陷链接或简要描述缺陷现象...' },
  adjust: { title: '✏️ 发起需求调整', placeholder: '描述需要调整的功能点或变更范围...' },
  handoff: { title: '♻️ 换新会话接力（Handoff）', placeholder: '可选：给新满血会话的额外补充指示...' }
};

const COMPOSER_HEIGHT_STORAGE_KEY = 'wtm.agentComposerHeight';
const REQ_CLI_PREF_STORAGE_KEY = 'wtm.requirementAgentCliMap';
const COMPOSER_DEFAULT_HEIGHT = 64;
const COMPOSER_MIN_HEIGHT = 52;

function readSavedReqCliPrefMap() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(REQ_CLI_PREF_STORAGE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function readSavedComposerHeight() {
  try {
    const raw = Number(window.localStorage.getItem(COMPOSER_HEIGHT_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= COMPOSER_MIN_HEIGHT && raw <= 600) {
      return Math.round(raw);
    }
  } catch {
    // 忽略本地存储异常
  }
  return COMPOSER_DEFAULT_HEIGHT;
}

/**
 * Agent 聚变工作台（方案 A）：
 * 左侧需求状态筛选与需求列表；右侧单需求固定顶栏 + 3 个内联子 Tab
 * （💻 Agent 终端 / 📄 需求文档与自测 / 🌿 Worktree 与依赖），并内置「🤖 需求管家」与表单建需求入口。
 */
export function AgentCommanderPanel({
  onNavigateTab,
  initialBrowsePath,
  workspaceDirectory,
  workspaceLayoutEnabled,
  initialOverview,
  requestedSelection,
  onOverviewUpdate
}) {
  const [overview, setOverview] = useState(() => initialOverview || null);
  const [overviewError, setOverviewError] = useState(null);
  const [lifecycleTab, setLifecycleTab] = useState('开发中');
  // 顶部 KPI 胶囊快捷筛选：'' = 不限 | 'gate' = 仅看有待确认 Gate | 'active' = 仅看有活跃终端
  const [quickFilter, setQuickFilter] = useState('');
  const [keyword, setKeyword] = useState('');
  const [selectedReqId, setSelectedReqId] = useState(() => initialOverview?.items?.[0]?.id || '');
  // 单需求内联子 Tab：terminal | docs | worktrees
  const [activeSubTab, setActiveSubTab] = useState('terminal');
  const [selectedTerminalAddress, setSelectedTerminalAddress] = useState('');
  const [terminalOutput, setTerminalOutput] = useState('');
  const [liveSessionContext, setLiveSessionContext] = useState(null);
  const [liveTerminalIsAgent, setLiveTerminalIsAgent] = useState(null); // null = 跟随 overview 元信息，boolean = /output 实时探测覆写
  const [terminalSubagentFocus, setTerminalSubagentFocus] = useState(null); // { inSubagentFocus, targetAgent, reason }
  // 输入框高度支持按住顶部边缘拖拽调节并持久化记忆，双击恢复默认高度；同时支持放大为大弹窗编辑器
  const [composerHeight, setComposerHeight] = useState(readSavedComposerHeight);
  const [resizingComposer, setResizingComposer] = useState(false);
  const [expandedComposerMode, setExpandedComposerMode] = useState(null); // null | 'requirement' | 'steward'
  const expandedComposerTextareaRef = useRef(null);

  useEffect(() => {
    if (!expandedComposerMode) return;
    const timer = window.setTimeout(() => {
      const el = expandedComposerTextareaRef.current;
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    }, 20);
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setExpandedComposerMode(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [expandedComposerMode]);

  function handleStartComposerResize(event) {
    if (event.button !== undefined && event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = composerHeight;
    const maxHeight = Math.max(260, Math.round(window.innerHeight * 0.55));
    let latestHeight = startHeight;
    setResizingComposer(true);
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';

    const onPointerMove = (moveEvent) => {
      const deltaY = startY - moveEvent.clientY;
      const nextHeight = Math.max(COMPOSER_MIN_HEIGHT, Math.min(maxHeight, Math.round(startHeight + deltaY)));
      latestHeight = nextHeight;
      setComposerHeight(nextHeight);
    };

    const onPointerUp = () => {
      window.removeEventListener('mousemove', onPointerMove);
      window.removeEventListener('mouseup', onPointerUp);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      setResizingComposer(false);
      try {
        window.localStorage.setItem(COMPOSER_HEIGHT_STORAGE_KEY, String(latestHeight));
      } catch {
        // 忽略本地存储异常
      }
    };

    window.addEventListener('mousemove', onPointerMove);
    window.addEventListener('mouseup', onPointerUp);
  }

  function handleResetComposerHeight() {
    setComposerHeight(COMPOSER_DEFAULT_HEIGHT);
    try {
      window.localStorage.removeItem(COMPOSER_HEIGHT_STORAGE_KEY);
    } catch {
      // 忽略本地存储异常
    }
  }
  const activeTerminalAddressRef = useRef('');
  const [autoRefreshTerminal, setAutoRefreshTerminal] = useState(true);
  const [terminalRefreshNonce, setTerminalRefreshNonce] = useState(0);
  const [chatFullscreen, setChatFullscreen] = useState(false);
  const [stewardChatFullscreen, setStewardChatFullscreen] = useState(false);
  const [quickSendText, setQuickSendText] = useState('');
  const [targetSubagent, setTargetSubagent] = useState(null); // { subagentId, agentName, description } | null
  const [sessionSubagents, setSessionSubagents] = useState([]);
  const [autoReuseSubagents, setAutoReuseSubagents] = useState(() => {
    try {
      const saved = window.localStorage.getItem('wtm.autoReuseSubagents');
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  });
  const [stewardTargetSubagent, setStewardTargetSubagent] = useState(null);
  const [stewardSessionSubagents, setStewardSessionSubagents] = useState([]);
  const quickSendInputRef = useRef(null);
  const stewardInputRef = useRef(null);
  const [manualLinkFlowkitId, setManualLinkFlowkitId] = useState('');

  const latestSubagentsByRole = useMemo(
    () => buildLatestSubagentPerRole(sessionSubagents),
    [sessionSubagents]
  );
  const latestStewardSubagentsByRole = useMemo(
    () => buildLatestSubagentPerRole(stewardSessionSubagents),
    [stewardSessionSubagents]
  );

  function toggleAutoReuseSubagents() {
    setAutoReuseSubagents((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('wtm.autoReuseSubagents', String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }
  const [createFormModalOpen, setCreateFormModalOpen] = useState(false);

  // 派发弹窗状态
  const [dispatchDialog, setDispatchDialog] = useState(null);
  // 按需求 ID 记忆各自偏好的 Agent CLI（不同需求可混用 CodeBuddy / Codex 并随时切换）
  const [reqCliPrefMap, setReqCliPrefMap] = useState(readSavedReqCliPrefMap);
  // 工作台视图切换：tasks = 需求开发与修复；steward = 🤖 需求管家（全屏页面视图）
  const [workspaceMode, setWorkspaceMode] = useState('tasks');
  const [stewardCliId, setStewardCliId] = useState(
    () => initialOverview?.defaultAgentCliId || initialOverview?.agentCliList?.[0]?.id || ''
  );
  const [stewardPermissionMode, setStewardPermissionMode] = useState('bypass');
  const [stewardContinueSession, setStewardContinueSession] = useState(true);
  const [stewardText, setStewardText] = useState('');
  const [stewardBranch, setStewardBranch] = useState('');
  const [stewardSelectedRepoPaths, setStewardSelectedRepoPaths] = useState(() => {
    try {
      const saved = window.localStorage.getItem('stewardSelectedRepoPaths');
      const parsed = saved ? JSON.parse(saved) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const [stewardCustomRepoInput, setStewardCustomRepoInput] = useState('');
  const [stewardActiveTerminalAddress, setStewardActiveTerminalAddress] = useState('');
  const [stewardTerminalOutput, setStewardTerminalOutput] = useState('');
  const [stewardRefreshNonce, setStewardRefreshNonce] = useState(0);
  const [stewardChatInput, setStewardChatInput] = useState('');

  // 统一通知别名：所有一次性操作反馈走右上角悬浮通知，不再占用顶部 DOM 流
  const setNoticeText = (msg) => {
    if (msg) toast.success(msg);
  };
  const setActionError = (msg) => {
    if (msg) toast.error(msg);
  };
  const setStewardStatusMsg = (msg) => {
    if (msg) toast.success(msg);
  };
  const setStewardErrorMsg = (msg) => {
    if (msg) toast.error(msg);
  };

  const pending = usePendingActions();

  // 按 Esc 关闭派发弹窗
  useEffect(() => {
    if (!dispatchDialog) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setDispatchDialog(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [dispatchDialog]);

  async function refreshOverview({ silent = false } = {}) {
    const task = async () => {
      try {
        const data = await fetchAgentCommanderOverview();
        setOverview(data);
        setOverviewError(null);
        if (onOverviewUpdate) onOverviewUpdate(data);
        setSelectedReqId((currentId) => {
          if (currentId && (data.items || []).some((item) => item.id === currentId)) {
            return currentId;
          }
          return data.items?.[0]?.id || '';
        });
        setStewardCliId((currentCli) => currentCli || data.defaultAgentCliId || data.agentCliList?.[0]?.id || '');
        // 首次打开且尚未保存过偏好时，自动预填第一个常用项目
        setStewardSelectedRepoPaths((currentPaths) => {
          if (currentPaths.length > 0) return currentPaths;
          const firstKnown = data.knownProjects?.[0]?.repoPath;
          return firstKnown ? [firstKnown] : [];
        });
        setStewardActiveTerminalAddress((currentAddr) => {
          const list = data.stewardTerminals || [];
          if (currentAddr && list.some((t) => t.address === currentAddr)) return currentAddr;
          return list[0]?.address || '';
        });
      } catch (loadError) {
        if (!silent) {
          setOverviewError(loadError.message);
          toast.error(`工作台数据加载失败：${loadError.message}`);
        }
      }
    };
    if (silent) {
      await task();
    } else {
      await pending.run('commander-overview', task);
    }
  }

  useEffect(() => {
    refreshOverview({ silent: Boolean(initialOverview) });
    const timer = window.setInterval(() => {
      if (!document.hidden) refreshOverview({ silent: true });
    }, 10000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lifecycleCountMap = useMemo(() => {
    const list = overview?.items || [];
    const counts = { 全部: list.length, 待开发: 0, 开发中: 0, 测试中: 0, 已发布: 0 };
    for (const item of list) {
      const stage = item.lifecycle || item.stageTag || '待开发';
      if (Object.prototype.hasOwnProperty.call(counts, stage)) {
        counts[stage] += 1;
      }
    }
    return counts;
  }, [overview]);

  const filteredItems = useMemo(() => {
    const list = overview?.items || [];
    const q = keyword.trim().toLowerCase();
    return list.filter((item) => {
      if (quickFilter === 'gate' && !item.flowkit?.gateWaiting) return false;
      if (quickFilter === 'active' && (!item.terminals || item.terminals.length === 0)) return false;
      const stage = item.lifecycle || item.stageTag || '待开发';
      const lifecycleMatched = lifecycleTab === '全部' || stage === lifecycleTab;
      if (!lifecycleMatched) return false;
      if (!q) return true;
      return (
        item.requirementName.toLowerCase().includes(q) ||
        item.branchName.toLowerCase().includes(q) ||
        (item.flowkit?.taskId || '').toLowerCase().includes(q)
      );
    });
  }, [overview, lifecycleTab, quickFilter, keyword]);

  /** 切换顶部 KPI 胶囊快捷筛选：点击自动切回工作台并选中第一条匹配需求，再点一次取消 */
  function handleToggleQuickFilter(nextFilter) {
    if (quickFilter === nextFilter) {
      setQuickFilter('');
      return;
    }
    setWorkspaceMode('tasks');
    setQuickFilter(nextFilter);
    setLifecycleTab('全部');
    setKeyword('');
    const list = overview?.items || [];
    const firstMatched = list.find((item) =>
      nextFilter === 'gate'
        ? Boolean(item.flowkit?.gateWaiting)
        : Boolean(item.terminals && item.terminals.length > 0)
    );
    if (firstMatched) {
      setSelectedReqId(firstMatched.id);
      setActiveSubTab('terminal');
    }
  }

  const selectedItem = useMemo(
    () => filteredItems.find((item) => item.id === selectedReqId) || filteredItems[0] || null,
    [filteredItems, selectedReqId]
  );

  // 响应来自 Ctrl+K 全局命令面板的跳转意图（定位指定需求、打开需求管家或表单建需求）
  useEffect(() => {
    if (!requestedSelection || !requestedSelection.nonce) return;
    if (requestedSelection.mode === 'steward') {
      setWorkspaceMode('steward');
      return;
    }
    if (requestedSelection.mode === 'create-form') {
      setWorkspaceMode('tasks');
      setCreateFormModalOpen(true);
      return;
    }
    setWorkspaceMode('tasks');
    setQuickFilter('');
    if (requestedSelection.subTab) {
      setActiveSubTab(requestedSelection.subTab);
    }
    if (requestedSelection.reqId) {
      const matched = (overview?.items || []).find((item) => item.id === requestedSelection.reqId);
      if (matched) {
        const stage = matched.lifecycle || matched.stageTag || '待开发';
        if (lifecycleTab !== '全部' && lifecycleTab !== stage) {
          setLifecycleTab(stage);
        }
      } else {
        setLifecycleTab('全部');
      }
      setKeyword('');
      setSelectedReqId(requestedSelection.reqId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedSelection?.nonce]);

  // 选中需求变更时同步默认终端
  useEffect(() => {
    if (!selectedItem) {
      setSelectedTerminalAddress('');
      setTerminalOutput('');
      return;
    }
    const nextAddr = selectedItem.terminals.some((t) => t.address === selectedTerminalAddress)
      ? selectedTerminalAddress
      : selectedItem.terminals[0]?.address || '';
    setSelectedTerminalAddress(nextAddr);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedItem?.id]);

  const activeTerminal = useMemo(
    () => selectedItem?.terminals?.find((t) => t.address === selectedTerminalAddress) || selectedItem?.terminals?.[0] || null,
    [selectedItem, selectedTerminalAddress]
  );

  const activeTerminalIsAgent =
    liveTerminalIsAgent !== null
      ? Boolean(liveTerminalIsAgent)
      : activeTerminal
        ? activeTerminal.isAgentTerminal !== false
        : true;

  const activeStewardTerminal = useMemo(
    () =>
      (overview?.stewardTerminals || []).find((t) => t.address === stewardActiveTerminalAddress) ||
      null,
    [overview?.stewardTerminals, stewardActiveTerminalAddress]
  );

  async function loadTerminalOutput(address, { silent = false } = {}) {
    if (!address) {
      setTerminalOutput('');
      setLiveSessionContext(null);
      setLiveTerminalIsAgent(null);
      return;
    }
    const runner = async () => {
      try {
        const res = await fetchHerdrTerminalOutput(address);
        // 防止快速切换终端 Tab 时，旧终端晚返回的异步响应串台覆写新终端
        if (activeTerminalAddressRef.current !== address) return;
        setTerminalOutput((prev) => {
          const next = res.output || '';
          return prev === next ? prev : next;
        });
        if (typeof res.isAgentTerminal === 'boolean') {
          setLiveTerminalIsAgent(res.isAgentTerminal);
        }
        setTerminalSubagentFocus(res.subagentFocus || null);
        if (res.sessionContext !== undefined) {
          setLiveSessionContext(res.isAgentTerminal === false ? null : res.sessionContext || null);
        }
      } catch (err) {
        if (activeTerminalAddressRef.current !== address) return;
        if (!silent) toast.error(`读取终端输出失败：${err.message}`);
      }
    };
    if (silent) {
      await runner();
    } else {
      await pending.run(`term-read:${address}`, runner);
    }
  }

  useEffect(() => {
    const addr = activeTerminal?.address || '';
    activeTerminalAddressRef.current = addr;
    if (!addr) {
      setTerminalOutput('');
      setLiveSessionContext(null);
      setLiveTerminalIsAgent(null);
      return undefined;
    }
    setTerminalOutput('');
    setLiveTerminalIsAgent(activeTerminal.isAgentTerminal !== false);
    setLiveSessionContext(activeTerminal.isAgentTerminal === false ? null : activeTerminal?.sessionContext || null);
    loadTerminalOutput(addr);
    if (!autoRefreshTerminal) return undefined;
    const pollTimer = window.setInterval(() => {
      if (!document.hidden) loadTerminalOutput(addr, { silent: true });
    }, 2500);
    return () => window.clearInterval(pollTimer);
  }, [activeTerminal?.address, autoRefreshTerminal]);

  const contextUsage = useMemo(
    () =>
      activeTerminal && activeTerminalIsAgent
        ? parseTerminalContextUsage(
            terminalOutput,
            activeTerminal.turn,
            liveSessionContext || activeTerminal.sessionContext
          )
        : null,
    [terminalOutput, activeTerminal, activeTerminalIsAgent, liveSessionContext]
  );

  function resolvePreferredCliIdForRequirement(reqItem) {
    const availableCliIds = new Set((overview?.agentCliList || []).map((c) => c.id));
    const saved = reqItem?.id ? reqCliPrefMap[reqItem.id] : '';
    if (saved && (availableCliIds.size === 0 || availableCliIds.has(saved))) {
      return saved;
    }
    const activeKind = activeTerminal?.agentKind;
    if (activeKind && availableCliIds.has(activeKind)) {
      return activeKind;
    }
    return overview?.defaultAgentCliId || overview?.agentCliList?.[0]?.id || '';
  }

  function updateRequirementCliPref(reqId, nextCliId) {
    if (!reqId || !nextCliId) return;
    setReqCliPrefMap((prev) => {
      if (prev[reqId] === nextCliId) return prev;
      const next = { ...prev, [reqId]: nextCliId };
      try {
        window.localStorage.setItem(REQ_CLI_PREF_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // 忽略本地存储异常
      }
      return next;
    });
  }

  const selectedRequirementCliId = resolvePreferredCliIdForRequirement(selectedItem);

  function openDispatch(action) {
    if (!selectedItem) return;
    setDispatchDialog({
      action,
      requirementTaskId: selectedItem.id,
      cliId: resolvePreferredCliIdForRequirement(selectedItem),
      permissionMode: 'bypass',
      continueLastSession: action !== 'handoff',
      targetFolder:
        selectedItem.defaultFolder ||
        selectedItem.directoryOptions?.[0]?.path ||
        selectedItem.workspaceRoot ||
        '',
      sessionMode: 'new',
      terminalAddress: activeTerminal?.address || '',
      killOldTerminalAddress: action === 'handoff' && activeTerminal ? activeTerminal.address : '',
      prompt: ''
    });
  }

  async function handleQuickResumeOrHandoff(action) {
    if (!selectedItem) return;
    setActionError('');
    setNoticeText('');
    const cliId = resolvePreferredCliIdForRequirement(selectedItem);
    const targetFolder =
      selectedItem.defaultFolder ||
      selectedItem.directoryOptions?.[0]?.path ||
      selectedItem.workspaceRoot ||
      '';
    await pending.run(`commander-quick:${action}`, async () => {
      try {
        const result = await dispatchAgentTask({
          action,
          requirementTaskId: selectedItem.id,
          cliId,
          permissionMode: 'bypass',
          continueLastSession: action === 'resume',
          targetFolder,
          sessionMode: 'new',
          focus: false
        });
        setNoticeText(
          action === 'resume'
            ? `已恢复上次会话（${result.cli?.label || result.cli?.id}），正在加载终端输出…`
            : `已按 flowkit 进度拉起接力新会话（${result.cli?.label || result.cli?.id}）`
        );
        await refreshOverview({ silent: true });
        if (result.launchResult?.terminalAddress) {
          setSelectedTerminalAddress(result.launchResult.terminalAddress);
        }
      } catch (err) {
        setActionError(err.message);
      }
    });
  }

  async function handleConfirmDispatch(event) {
    event.preventDefault();
    if (!dispatchDialog) return;
    setActionError('');
    setNoticeText('');
    await pending.run('commander-dispatch', async () => {
      try {
        if (dispatchDialog.requirementTaskId && dispatchDialog.cliId) {
          updateRequirementCliPref(dispatchDialog.requirementTaskId, dispatchDialog.cliId);
        }
        const result = await dispatchAgentTask(dispatchDialog);
        setDispatchDialog(null);
        setNoticeText(
          result.mode === 'send'
            ? `已发送指令到终端 ${result.address}`
            : `已在 Herdr 拉起 ${result.cli?.label || result.cli?.id}（${result.launchResult?.tabName || '新 Tab'}）`
        );
        await refreshOverview({ silent: true });
      } catch (err) {
        setActionError(err.message);
      }
    });
  }

  // 处于需求管家页面视图且有活跃终端时，自动轮询最新对话输出
  useEffect(() => {
    if (workspaceMode !== 'steward' || !stewardActiveTerminalAddress) return undefined;
    const pollSteward = async () => {
      try {
        const res = await fetchHerdrTerminalOutput(stewardActiveTerminalAddress);
        setStewardTerminalOutput((prev) => {
          const next = res.output || '';
          return prev === next ? prev : next;
        });
      } catch {
        // 静默容错
      }
    };
    pollSteward();
    const timer = window.setInterval(() => {
      if (!document.hidden) pollSteward();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [workspaceMode, stewardActiveTerminalAddress]);

  function toggleStewardProject(repoPath) {
    setStewardSelectedRepoPaths((prev) => {
      const exists = prev.includes(repoPath);
      const next = exists ? prev.filter((item) => item !== repoPath) : [...prev, repoPath];
      try {
        window.localStorage.setItem('stewardSelectedRepoPaths', JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }

  function handleAddCustomStewardProject(directPath) {
    const trimmed = String(directPath ?? stewardCustomRepoInput).trim();
    if (!trimmed) return;
    if (!stewardSelectedRepoPaths.includes(trimmed)) {
      const next = [...stewardSelectedRepoPaths, trimmed];
      setStewardSelectedRepoPaths(next);
      try {
        window.localStorage.setItem('stewardSelectedRepoPaths', JSON.stringify(next));
      } catch {
        // ignore
      }
    }
    if (directPath === undefined) {
      setStewardCustomRepoInput('');
    }
  }

  async function handleConfirmSteward(event) {
    event.preventDefault();
    setStewardErrorMsg('');
    setStewardStatusMsg('');
    const knownProjects = overview?.knownProjects || [];
    const selectedProjects = stewardSelectedRepoPaths.map((repoPath) => {
      const matched = knownProjects.find((p) => p.repoPath === repoPath);
      return {
        projectName: matched?.projectName || repoPath.split(/[\\/]/).filter(Boolean).pop() || repoPath,
        repoPath
      };
    });
    await pending.run('commander-steward', async () => {
      try {
        const result = await launchRequirementSteward({
          cliId: stewardCliId,
          permissionMode: stewardPermissionMode,
          continueLastSession: stewardContinueSession,
          requirementText: stewardText,
          branchName: stewardBranch,
          selectedProjects,
          terminalAddress: stewardActiveTerminalAddress || undefined,
          focus: false
        });
        if (result.terminalAddress) {
          setStewardActiveTerminalAddress(result.terminalAddress);
        }
        setStewardStatusMsg(
          result.mode === 'send'
            ? `已发送给运行中的需求管家终端（${result.terminalAddress}），请在右侧对话区查看回复`
            : `已在后台拉起需求管家（${result.cli?.label || result.cli?.id}），正在右侧对话区加载输出…`
        );
        await refreshOverview({ silent: true });
      } catch (err) {
        setStewardErrorMsg(err.message);
      }
    });
  }

  async function handleStewardChatSend(textToSend, { bypassSubagent = false } = {}) {
    const text = String(textToSend || '').trim();
    if (!stewardActiveTerminalAddress || !text) return;
    let payload = text;
    if (!bypassSubagent && stewardTargetSubagent?.subagentId) {
      payload = formatSubagentDirectedPrompt(text, stewardTargetSubagent);
    } else if (autoReuseSubagents && latestStewardSubagentsByRole.length > 0) {
      payload = appendSubagentReuseHint(text, latestStewardSubagentsByRole);
    }
    setStewardErrorMsg('');
    await pending.run('steward-send', async () => {
      try {
        await sendHerdrTerminalMessage(stewardActiveTerminalAddress, payload);
        setStewardChatInput('');
        window.setTimeout(async () => {
          setStewardRefreshNonce((v) => v + 1);
          try {
            const res = await fetchHerdrTerminalOutput(stewardActiveTerminalAddress);
            setStewardTerminalOutput(res.output || '');
          } catch {
            // ignore
          }
        }, 700);
      } catch (err) {
        setStewardErrorMsg(err.message);
      }
    });
  }

  /** 多行输入框按键处理：Enter 发送；Ctrl+Enter / Shift+Enter 在光标处插入换行 */
  function handleChatInputKeyDown(event, currentText, setText, onSubmit) {
    if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart ?? currentText.length;
      const end = target.selectionEnd ?? currentText.length;
      const nextText = `${currentText.slice(0, start)}\n${currentText.slice(end)}`;
      setText(nextText);
      window.requestAnimationFrame(() => {
        target.selectionStart = start + 1;
        target.selectionEnd = start + 1;
      });
      return;
    }
    event.preventDefault();
    onSubmit(currentText);
  }

  async function handleInterruptTerminal(address, { isSteward = false } = {}) {
    if (!address) return;
    if (isSteward) {
      setStewardErrorMsg('');
    } else {
      setActionError('');
    }
    await pending.run(`term-interrupt:${address}`, async () => {
      try {
        const res = await interruptHerdrTerminal(address);
        const keyHint = res?.key === 'esc+esc' ? 'Esc×2' : res?.key || 'Esc';
        const isStopped = res?.stopped !== false;
        const msg =
          res?.outcome === 'already_idle'
            ? `终端 ${address} 当前已处于空闲状态`
            : isStopped
              ? isSteward
                ? `已暂停需求管家终端 ${address} 当前对话（${keyHint}）`
                : `已暂停终端 ${address} 当前对话（${keyHint}）`
              : `已向终端 ${address} 发送中断按键（${keyHint}），但终端仍显示运行中，可再点一次暂停或在 Herdr 中连按两次 Esc`;
        if (isSteward) {
          if (isStopped) setStewardStatusMsg(msg);
          else setStewardErrorMsg(msg);
        } else {
          if (isStopped) setNoticeText(msg);
          else setActionError(msg);
        }
        window.setTimeout(() => {
          if (isSteward) {
            setStewardRefreshNonce((v) => v + 1);
            fetchHerdrTerminalOutput(address)
              .then((outRes) => setStewardTerminalOutput(outRes.output || ''))
              .catch(() => {});
          } else {
            setTerminalRefreshNonce((v) => v + 1);
            loadTerminalOutput(address, { silent: true });
          }
        }, 400);
      } catch (err) {
        if (isSteward) {
          setStewardErrorMsg(err.message);
        } else {
          setActionError(err.message);
        }
      }
    });
  }

  async function handleKillStewardTerminal() {
    if (!stewardActiveTerminalAddress) return;
    if (!window.confirm(`确认关闭需求管家终端 ${stewardActiveTerminalAddress} 吗？`)) return;
    setStewardErrorMsg('');
    await pending.run('steward-kill', async () => {
      try {
        await killHerdrTerminal(stewardActiveTerminalAddress);
        setStewardActiveTerminalAddress('');
        setStewardTerminalOutput('');
        setStewardStatusMsg('已关闭当前需求管家终端');
        await refreshOverview({ silent: true });
      } catch (err) {
        setStewardErrorMsg(err.message);
      }
    });
  }

  async function handleQuickSend(textToSend, { bypassSubagent = false } = {}) {
    if (!activeTerminal?.address || !String(textToSend || '').trim()) return;
    const directed = activeTerminalIsAgent && !bypassSubagent && targetSubagent?.subagentId;
    let payload = textToSend;
    if (directed) {
      payload = formatSubagentDirectedPrompt(textToSend, targetSubagent);
    } else if (activeTerminalIsAgent && autoReuseSubagents && latestSubagentsByRole.length > 0) {
      payload = appendSubagentReuseHint(textToSend, latestSubagentsByRole);
    }
    setActionError('');
    setNoticeText('');
    await pending.run('commander-send', async () => {
      try {
        const sendRes = await sendHerdrTerminalMessage(activeTerminal.address, payload, {
          ensureMainFocus: Boolean(activeTerminalIsAgent)
        });
        setQuickSendText('');
        if (sendRes?.switchedFromSubagent) {
          setTerminalSubagentFocus({ inSubagentFocus: false, targetAgent: '', reason: '' });
        }
        setNoticeText(
          directed
            ? `已向终端 ${activeTerminal.address} 发送定向续聊指令（@${targetSubagent.agentName}）`
            : sendRes?.switchedFromSubagent
              ? `已自动从 @${sendRes.switchedFromSubagent} 切回主会话并发送指令`
              : `已发送到终端 ${activeTerminal.address}`
        );
        window.setTimeout(() => {
          setTerminalRefreshNonce((v) => v + 1);
          loadTerminalOutput(activeTerminal.address);
        }, 800);
      } catch (err) {
        setActionError(err.message);
      }
    });
  }

  async function handleKillTerminal(address) {
    if (!address) return;
    if (!window.confirm(`确认关闭 Herdr 终端 ${address} 吗？`)) return;
    setActionError('');
    await pending.run(`term-kill:${address}`, async () => {
      try {
        await killHerdrTerminal(address);
        setNoticeText(`已关闭终端 ${address}`);
        await refreshOverview({ silent: true });
      } catch (err) {
        setActionError(err.message);
      }
    });
  }

  async function handleFocusHerdr() {
    if (!selectedItem?.workspaceRoot) return;
    setActionError('');
    await pending.run('commander-focus-herdr', async () => {
      try {
        await openInHerdrApp(
          selectedItem.workspaceRoot,
          selectedItem.requirementName,
          selectedItem.id
        );
      } catch (err) {
        setActionError(err.message);
      }
    });
  }

  async function handleLinkFlowkit(flowkitTaskId) {
    if (!selectedItem || !flowkitTaskId) return;
    setActionError('');
    setNoticeText('');
    await pending.run('commander-link-flowkit', async () => {
      try {
        await linkFlowkitTaskToRequirement(selectedItem.id, flowkitTaskId);
        setManualLinkFlowkitId('');
        setNoticeText(`已将 flowkit 任务 ${flowkitTaskId} 写回关联到当前需求`);
        await refreshOverview({ silent: true });
      } catch (err) {
        setActionError(err.message);
      }
    });
  }

  async function handleChangeLifecycle(nextStage, targetItem = selectedItem) {
    if (!targetItem || !nextStage) return;
    const currentStage = targetItem.lifecycle || targetItem.stageTag || '待开发';
    if (currentStage === nextStage) return;
    setActionError('');
    setNoticeText('');
    await pending.run(`commander-lifecycle:${targetItem.id}`, async () => {
      try {
        await setRequirementLifecycle(targetItem.id, nextStage);
        setNoticeText(`「${targetItem.requirementName || targetItem.id}」状态已更新为「${nextStage}」`);
        await refreshOverview({ silent: true });
      } catch (err) {
        setActionError(err.message);
      }
    });
  }

  async function handleOpenWorkspaceInEditor() {
    if (!selectedItem) return;
    setActionError('');
    setNoticeText('');
    await pending.run('commander-open-editor', async () => {
      try {
        let wsPath = selectedItem.workspaceFilePath || '';
        if (!wsPath) {
          const genRes = await generateRequirementWorkspace(selectedItem.id);
          wsPath = genRes.workspaceFilePath || '';
          await refreshOverview({ silent: true });
        }
        const targetPath = wsPath || selectedItem.defaultFolder || selectedItem.workspaceRoot;
        if (!targetPath) {
          setActionError('暂无可打开的工作区文件或目录');
          return;
        }
        await openDirectoryInEditor(targetPath);
        setNoticeText(wsPath ? '已在编辑器中打开 .code-workspace 工作区' : '已在编辑器中打开当前需求工作区');
      } catch (err) {
        setActionError(err.message);
      }
    });
  }

  async function handleCopyBranchName() {
    if (!selectedItem?.branchName) return;
    const copied = await copyText(selectedItem.branchName);
    if (copied) setNoticeText(`已复制分支名：${selectedItem.branchName}`);
  }

  async function handleCopyHandoff() {
    if (!selectedItem?.flowkit?.taskId && !selectedItem?.workspaceRoot) return;
    setActionError('');
    await pending.run('commander-handoff-copy', async () => {
      try {
        const data = await fetchFlowkitHandoff({
          taskId: selectedItem.flowkit?.taskId || undefined,
          cwd: !selectedItem.flowkit?.taskId ? selectedItem.workspaceRoot : undefined
        });
        await copyText(data.promptText || '');
        setNoticeText('已复制精简 Handoff 交接上下文，可直接粘贴到任意 CLI 继续');
      } catch (err) {
        setActionError(err.message);
      }
    });
  }

  const cliList = overview?.agentCliList || [];

  return (
    <div className="agent-commander">
      <header className="agent-commander-header agent-commander-header-compact">
        <div className="agent-header-left">
          <h2 className="page-title">Agent 工作台</h2>
          {overview ? (
            <div className="agent-commander-kpi agent-commander-kpi-inline">
              <span className="agent-kpi-chip">
                <span className={overview.environment?.herdrAppRunning ? 'agent-dot agent-dot-live' : 'agent-dot'} />
                Herdr {overview.environment?.herdrAppRunning ? '运行中' : overview.environment?.herdrAppInstalled ? '未启动' : '未安装'}
              </span>
              <button
                type="button"
                className={
                  quickFilter === 'active'
                    ? 'agent-kpi-chip agent-kpi-btn agent-kpi-btn-active'
                    : 'agent-kpi-chip agent-kpi-btn'
                }
                aria-pressed={quickFilter === 'active'}
                onClick={() => handleToggleQuickFilter('active')}
                title="点击筛选仅看当前有活跃终端的需求任务（不含无关项目与需求管家），再次点击取消"
              >
                <strong>{overview.kpi?.runningTerminals || 0}</strong> 活跃终端
              </button>
              <button
                type="button"
                className={
                  quickFilter === 'gate'
                    ? 'agent-kpi-chip agent-kpi-btn agent-kpi-chip-warning agent-kpi-btn-active-warn'
                    : (overview.kpi?.waitingGates || 0) > 0
                      ? 'agent-kpi-chip agent-kpi-btn agent-kpi-chip-warning'
                      : 'agent-kpi-chip agent-kpi-btn'
                }
                aria-pressed={quickFilter === 'gate'}
                onClick={() => handleToggleQuickFilter('gate')}
                title="点击筛选仅看正等待你确认 Gate 的需求任务，再次点击取消"
              >
                <strong>{overview.kpi?.waitingGates || 0}</strong> 待确认 Gate
              </button>
              {(overview.kpi?.highTurnTerminals || 0) > 0 ? (
                <span className="agent-kpi-chip agent-kpi-chip-danger">
                  <strong>{overview.kpi.highTurnTerminals}</strong> 高轮数
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="agent-commander-header-actions">
          <div className="agent-mode-switch" role="tablist" aria-label="工作台模式">
            <button
              type="button"
              role="tab"
              aria-selected={workspaceMode === 'tasks'}
              className={
                workspaceMode === 'tasks'
                  ? 'agent-mode-tab agent-mode-tab-active'
                  : 'agent-mode-tab'
              }
              onClick={() => setWorkspaceMode('tasks')}
            >
              需求工作台
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workspaceMode === 'steward'}
              className={
                workspaceMode === 'steward'
                  ? 'agent-mode-tab agent-mode-tab-active'
                  : 'agent-mode-tab'
              }
              onClick={() => setWorkspaceMode('steward')}
            >
              🤖 需求管家
              {(overview?.stewardTerminals || []).length > 0 ? (
                <span className="agent-dot agent-dot-live" />
              ) : null}
            </button>
          </div>
          <button
            type="button"
            className="button-secondary"
            onClick={() => setCreateFormModalOpen(true)}
            title="使用传统表单新建需求任务"
          >
            + 建需求
          </button>
          <button
            type="button"
            className="button-secondary"
            onClick={() => onNavigateTab && onNavigateTab('settings')}
          >
            配置 CLI
          </button>
          <button
            type="button"
            className="button-secondary"
            onClick={() => refreshOverview()}
            disabled={pending.isPending('commander-overview')}
          >
            {pending.isPending('commander-overview') ? '刷新中…' : '刷新'}
          </button>
        </div>
      </header>

      {workspaceMode === 'steward' ? (
        <div className="steward-page-body">
          <div className="steward-page-split">
            {/* 左栏：需求信息与多选项目预填 */}
            <form className="agent-pane steward-page-form" onSubmit={handleConfirmSteward}>
              <div className="agent-pane-head">
                <div>
                  <div className="agent-pane-title">🤖 需求管家（仅负责创建需求任务与 worktree）</div>
                  <div className="agent-pane-sub">贴入 TAPD 或需求说明，管家一次汇总 7 项确认后一步建完即收尾</div>
                </div>
              </div>
              <div className="agent-pane-body">
                <div className="commander-field">
                  <div className="steward-proj-header">
                    <span className="form-label">
                      涉及项目（可选 · 多选，已选 {stewardSelectedRepoPaths.length} 个，自动记忆预填）
                    </span>
                    {stewardSelectedRepoPaths.length > 0 ? (
                      <button
                        type="button"
                        className="button-ghost flowkit-selftest-copy-mini"
                        onClick={() => {
                          setStewardSelectedRepoPaths([]);
                          try {
                            window.localStorage.setItem('stewardSelectedRepoPaths', '[]');
                          } catch {
                            // ignore
                          }
                        }}
                      >
                        清空
                      </button>
                    ) : null}
                  </div>
                  <div className="steward-project-list">
                    {Array.from(
                      new Map([
                        ...(overview?.knownProjects || []).map((p) => [p.repoPath, p]),
                        ...stewardSelectedRepoPaths.map((p) => [
                          p,
                          { projectName: p.split(/[\\/]/).filter(Boolean).pop() || p, repoPath: p }
                        ])
                      ]).values()
                    ).map((proj) => {
                      const checked = stewardSelectedRepoPaths.includes(proj.repoPath);
                      return (
                        <label
                          key={proj.repoPath}
                          className={checked ? 'steward-proj-chip steward-proj-chip-active' : 'steward-proj-chip'}
                          title={proj.repoPath}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleStewardProject(proj.repoPath)}
                          />
                          <span>{proj.projectName}</span>
                        </label>
                      );
                    })}
                  </div>
                  <DirectoryPicker
                    label=""
                    value={stewardCustomRepoInput}
                    initialPath={initialBrowsePath}
                    onChange={(pickedPath) => {
                      if (pickedPath) {
                        handleAddCustomStewardProject(pickedPath);
                      }
                    }}
                    hintText="点击「浏览」可直接从本机目录选择任意仓库加入上方多选列表（可多次选择）。"
                  />
                </div>

                <label className="commander-field">
                  <span className="form-label">开发分支名（可选，不填时管家会先向你确认）</span>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="例如：feat/1215_new_feature（留空则由管家按 git 用户名推荐）"
                    value={stewardBranch}
                    onChange={(e) => setStewardBranch(e.target.value)}
                  />
                </label>

                <label className="commander-field">
                  <span className="form-label">粘贴原始需求 / TAPD 链接 / 说明</span>
                  <textarea
                    className="form-input"
                    rows={5}
                    placeholder="直接粘贴产品需求标题、TAPD 链接或说明文字…"
                    value={stewardText}
                    onChange={(e) => setStewardText(e.target.value)}
                  />
                </label>

                <div className="commander-modal-grid">
                  <label className="commander-field">
                    <span className="form-label">选择 Agent CLI</span>
                    <select
                      className="form-input"
                      value={stewardCliId}
                      onChange={(e) => setStewardCliId(e.target.value)}
                    >
                      {cliList.map((cli) => (
                        <option key={cli.id} value={cli.id}>
                          {cli.label}（{cli.command}）{cli.available ? ' ✅' : ' ⚠️'}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="commander-field">
                    <span className="form-label">权限模式</span>
                    <select
                      className="form-input"
                      value={stewardPermissionMode}
                      onChange={(e) => setStewardPermissionMode(e.target.value)}
                    >
                      {PERMISSION_MODE_OPTION_LIST.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <label className="commander-checkbox">
                  <input
                    type="checkbox"
                    checked={stewardContinueSession}
                    onChange={(e) => setStewardContinueSession(e.target.checked)}
                  />
                  <span>复用上次需求管家上下文（<code>--continue</code>）</span>
                </label>

                <div className="commander-cmd-preview">
                  <span className="form-hint">启动命令：</span>
                  <code>
                    {previewLaunchCommand(
                      cliList.find((c) => c.id === stewardCliId),
                      stewardPermissionMode,
                      stewardContinueSession
                    )}
                  </code>
                </div>

                <div className="commander-modal-footer">
                  <button
                    type="submit"
                    className="button-primary"
                    disabled={pending.isPending('commander-steward')}
                  >
                    {pending.isPending('commander-steward')
                      ? '发送中…'
                      : stewardActiveTerminalAddress
                        ? '发送新需求给当前管家'
                        : '🚀 拉起需求管家并开始对话'}
                  </button>
                </div>
              </div>
            </form>

            {/* 右栏：全高实时对话窗口 */}
            <div className="agent-pane steward-page-chat">
              <div className="agent-pane-head">
                <div className="agent-term-tabs">
                  {(overview?.stewardTerminals || []).length > 0 ? (
                    (overview?.stewardTerminals || []).map((term) => (
                      <button
                        key={term.address}
                        type="button"
                        className={
                          stewardActiveTerminalAddress === term.address
                            ? 'button-ghost agent-term-tab agent-term-tab-active'
                            : 'button-ghost agent-term-tab'
                        }
                        onClick={() => setStewardActiveTerminalAddress(term.address)}
                      >
                        <span className="agent-dot agent-dot-live" />
                        {term.tabName || term.address} ({term.address})
                      </button>
                    ))
                  ) : (
                    <span className="agent-pane-title">需求管家实时对话</span>
                  )}
                </div>
                <div className="agent-pane-actions">
                  <button
                    type="button"
                    className="button-ghost"
                    onClick={() => {
                      refreshOverview();
                      setWorkspaceMode('tasks');
                    }}
                    title="建完需求后切回需求开发列表"
                  >
                    返回需求列表 →
                  </button>
                  {stewardActiveTerminalAddress ? (
                    <button
                      type="button"
                      className="button-ghost"
                      onClick={handleKillStewardTerminal}
                      disabled={pending.isPending('steward-kill')}
                    >
                      关闭终端
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="agent-pane-body steward-page-chat-body">
                {stewardChatFullscreen ? (
                  <div
                    className="agent-chat-fullscreen-backdrop"
                    onClick={() => setStewardChatFullscreen(false)}
                  />
                ) : null}
                <div
                  className={
                    stewardChatFullscreen
                      ? 'agent-chat-stage agent-chat-stage-fullscreen'
                      : 'agent-chat-stage'
                  }
                >
                  {stewardChatFullscreen ? (
                    <div className="agent-chat-fullscreen-bar">
                      <span className="agent-chat-fullscreen-title">
                        🤖 需求管家{stewardActiveTerminalAddress ? ` · 终端 ${stewardActiveTerminalAddress}` : ''}
                      </span>
                      <button
                        type="button"
                        className="button-ghost agent-chat-fullscreen-close"
                        onClick={() => setStewardChatFullscreen(false)}
                        title="退出全屏（Esc）"
                      >
                        ✕ 退出全屏 (Esc)
                      </button>
                    </div>
                  ) : null}
                  {stewardActiveTerminalAddress ? (
                    <AgentSessionViewer
                      terminalAddress={stewardActiveTerminalAddress}
                      terminalCwd={activeStewardTerminal?.cwd || ''}
                      terminalOutput={stewardTerminalOutput}
                      isFullscreen={stewardChatFullscreen}
                      onToggleFullscreen={setStewardChatFullscreen}
                      autoRefresh={workspaceMode === 'steward'}
                      refreshNonce={stewardRefreshNonce}
                      onTargetSubagentChange={setStewardTargetSubagent}
                      onSubagentsUpdate={setStewardSessionSubagents}
                      onRequestFocusComposer={() => stewardInputRef.current?.focus()}
                      emptyRawPlaceholder="（正在等待需求管家输出，每 2.5 秒自动刷新…）"
                      extraClassName="steward-page-output"
                    />
                  ) : (
                    <pre className="agent-term-output steward-page-output">
                      在左侧勾选涉及项目、填入需求说明后点击「🚀 拉起需求管家并开始对话」，这里会全高实时显示管家的对话输出，你可以直接回复确认分支或项目。
                    </pre>
                  )}

                  <div className={resizingComposer ? 'agent-composer agent-composer-resizing' : 'agent-composer'}>
                  <div
                    className="agent-composer-resize-handle"
                    title="按住向上拖动调高输入框，双击恢复默认高度"
                    onMouseDown={handleStartComposerResize}
                    onDoubleClick={handleResetComposerHeight}
                  >
                    <span className="agent-composer-resize-grip" />
                  </div>
                  {stewardTargetSubagent ? (
                    <div className="agent-composer-target-bar">
                      <span className="agent-composer-target-label">
                        定向续聊 <strong>@{stewardTargetSubagent.agentName}</strong>
                        <code>{stewardTargetSubagent.subagentId.slice(0, 14)}</code>
                        <span className="agent-composer-target-hint">· 将自动 resume 该子 Agent 续聊</span>
                      </span>
                      <button
                        type="button"
                        className="agent-composer-target-clear"
                        onClick={() => setStewardTargetSubagent(null)}
                      >
                        切回主 Agent ×
                      </button>
                    </div>
                  ) : null}
                  <textarea
                    ref={stewardInputRef}
                    rows={2}
                    className="agent-composer-input"
                    style={{ height: `${composerHeight}px` }}
                    placeholder={
                      !stewardActiveTerminalAddress
                        ? '请先在左侧拉起需求管家'
                        : stewardTargetSubagent
                          ? `直接向 @${stewardTargetSubagent.agentName} 追问或提出修改意见（自动 resume 续聊）…`
                          : '直接回复需求管家（例如确认分支名、补充项目…）'
                    }
                    disabled={!stewardActiveTerminalAddress}
                    value={stewardChatInput}
                    onChange={(e) => setStewardChatInput(e.target.value)}
                    onKeyDown={(e) =>
                      handleChatInputKeyDown(e, stewardChatInput, setStewardChatInput, handleStewardChatSend)
                    }
                  />
                  <div className="agent-composer-bar">
                    <div className="agent-composer-left">
                      {stewardActiveTerminalAddress ? (
                        <>
                          <button
                            type="button"
                            className="agent-quick-chip"
                            onClick={() => handleStewardChatSend('是，确认', { bypassSubagent: true })}
                            disabled={pending.isPending('steward-send')}
                          >
                            ✅ 是，确认
                          </button>
                          <button
                            type="button"
                            className="agent-quick-chip"
                            onClick={() => handleStewardChatSend('继续', { bypassSubagent: true })}
                            disabled={pending.isPending('steward-send')}
                          >
                            继续
                          </button>
                        </>
                      ) : null}
                      <span className="agent-composer-hint">Enter 发送 · Ctrl+Enter 换行</span>
                    </div>
                    <div className="agent-composer-actions">
                      <button
                        type="button"
                        className="button-ghost agent-composer-btn"
                        disabled={!stewardActiveTerminalAddress}
                        onClick={() => setExpandedComposerMode('steward')}
                        title="放大为大弹窗编辑，方便查看与编写长内容（Esc 收起并保留草稿）"
                      >
                        ⤢ 放大
                      </button>
                      <button
                        type="button"
                        className="button-ghost agent-composer-btn"
                        disabled={
                          !stewardActiveTerminalAddress ||
                          pending.isPending(`term-interrupt:${stewardActiveTerminalAddress}`)
                        }
                        onClick={() =>
                          handleInterruptTerminal(stewardActiveTerminalAddress, { isSteward: true })
                        }
                        title="发送中断信号暂停当前 Agent 生成（不关闭终端）"
                      >
                        {pending.isPending(`term-interrupt:${stewardActiveTerminalAddress}`)
                          ? '暂停中…'
                          : '⏹ 暂停'}
                      </button>
                      <button
                        type="button"
                        className="button-primary agent-composer-btn"
                        disabled={
                          !stewardActiveTerminalAddress ||
                          !stewardChatInput.trim() ||
                          pending.isPending('steward-send')
                        }
                        onClick={() => handleStewardChatSend(stewardChatInput)}
                      >
                        发送 ↵
                      </button>
                    </div>
                  </div>
                </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : (
      <div className="agent-commander-body">
        <aside className="agent-commander-list">
          <div className="agent-lifecycle-tabs" role="tablist" aria-label="需求状态筛选">
            {LIFECYCLE_TAB_LIST.map((tabItem) => {
              const isActive = lifecycleTab === tabItem.value;
              const count = lifecycleCountMap[tabItem.value] || 0;
              return (
                <button
                  key={tabItem.value}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={
                    isActive
                      ? 'agent-lifecycle-tab agent-lifecycle-tab-active'
                      : 'agent-lifecycle-tab'
                  }
                  onClick={() => setLifecycleTab(tabItem.value)}
                >
                  <span>{tabItem.label}</span>
                  <span className="agent-lifecycle-count">{count}</span>
                </button>
              );
            })}
          </div>
          {quickFilter ? (
            <div className="agent-quick-filter-banner">
              <span>
                {quickFilter === 'gate' ? '🔔 仅看：待确认 Gate' : '💻 仅看：有活跃终端'}（{filteredItems.length}）
              </span>
              <button
                type="button"
                className="agent-quick-filter-clear"
                onClick={() => setQuickFilter('')}
              >
                清除 ×
              </button>
            </div>
          ) : null}
          <input
            type="text"
            className="form-input"
            placeholder="筛选需求名、分支或 flowkit ID…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
          {!overview && !overviewError ? (
            <div className="agent-skeleton-list" aria-busy="true" aria-label="正在加载需求列表">
              <div className="agent-skeleton-card" />
              <div className="agent-skeleton-card" />
              <div className="agent-skeleton-card" />
              <div className="agent-skeleton-card" />
            </div>
          ) : filteredItems.length === 0 ? (
            <p className="form-hint">当前筛选条件下暂无需求任务，可切换状态标签或点「🤖 需求管家」新建。</p>
          ) : (
            <ul className="agent-req-list">
              {filteredItems.map((item) => {
                const isSelected = selectedItem?.id === item.id;
                const stageText = item.lifecycle || item.stageTag || '待开发';
                return (
                  <li key={item.id}>
                    <div
                      role="button"
                      tabIndex={0}
                      className={isSelected ? 'agent-req-item agent-req-item-active' : 'agent-req-item'}
                      onClick={() => setSelectedReqId(item.id)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedReqId(item.id);
                        }
                      }}
                    >
                      <span className="agent-req-item-title">{item.requirementName || item.id}</span>
                      <span className="agent-req-item-branch">{item.branchName || '未设置分支'}</span>
                      <div className="agent-req-item-tags">
                        <TaskLifecycleTag
                          currentLifecycle={stageText}
                          triggerClassName={
                            stageText === '已发布'
                              ? 'agent-badge agent-badge-success agent-badge-clickable'
                              : stageText === '测试中'
                                ? 'agent-badge agent-badge-warning agent-badge-clickable'
                                : stageText === '开发中'
                                  ? 'agent-badge agent-badge-accent agent-badge-clickable'
                                  : 'agent-badge agent-badge-clickable'
                          }
                          disabled={pending.isPending(`commander-lifecycle:${item.id}`)}
                          onSelectLifecycle={(nextStage) => handleChangeLifecycle(nextStage, item)}
                        />
                        {item.flowkit?.gateWaiting ? (
                          <span className="agent-badge agent-badge-warning">{item.flowkit.gateLabel}</span>
                        ) : item.flowkit ? (
                          <span className="agent-badge agent-badge-accent">{item.flowkit.phaseLabel}</span>
                        ) : (
                          <span className="agent-badge">未建 flowkit</span>
                        )}
                        {item.terminals.length > 0 ? (
                          <span
                            className={
                              item.terminals.some((t) => t.contextWarningLevel === 'danger')
                                ? 'agent-badge agent-badge-danger'
                                : item.terminals.some((t) => t.contextWarningLevel === 'warning')
                                  ? 'agent-badge agent-badge-warning'
                                  : 'agent-badge agent-badge-success'
                            }
                          >
                            {item.terminals.length} 终端 · {item.maxTurn} 轮
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>

        <section className="agent-commander-workspace">
          {!overview && !overviewError ? (
            <div className="agent-pane" style={{ flex: 1 }}>
              <div className="agent-pane-body">
                <div className="agent-skeleton-workspace" aria-busy="true" aria-label="正在加载工作台">
                  <div className="agent-skeleton-bar agent-skeleton-bar-lg" />
                  <div className="agent-skeleton-bar agent-skeleton-bar-sm" />
                  <div className="agent-skeleton-block" />
                  <p className="form-hint" style={{ marginTop: 8 }}>正在同步需求列表与 Herdr 终端状态…</p>
                </div>
              </div>
            </div>
          ) : !selectedItem ? (
            <div className="agent-pane" style={{ flex: 1 }}>
              <div className="agent-pane-body">
                <div className="agent-empty-box">
                  <p className="flowkit-selftest-empty-title">从左侧选择一个需求任务</p>
                  <p className="form-hint">
                    或点击右上角「🤖 需求管家」/「+ 建需求」新建需求，也可按 <code>Ctrl+K</code> 全局搜索直达。
                  </p>
                </div>
              </div>
            </div>
          ) : (
            <div className="fusion-req-shell">
              {/* 方案 A 固定单需求顶栏：标题、分支、直接切状态、打开工作区、聚焦 Herdr */}
              <div className="fusion-req-header">
                <div className="fusion-req-title-group">
                  <div className="fusion-req-title-row">
                    <h3 className="fusion-req-title" title={selectedItem.requirementName}>
                      {selectedItem.requirementName || selectedItem.id}
                    </h3>
                    {selectedItem.requirementUrl ? (
                      <a
                        className="fusion-ext-link"
                        href={selectedItem.requirementUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={selectedItem.requirementUrl}
                      >
                        需求链接 ↗
                      </a>
                    ) : null}
                  </div>
                  <div className="fusion-req-meta-row">
                    {selectedItem.branchName ? (
                      <button
                        type="button"
                        className="fusion-branch-chip"
                        onClick={handleCopyBranchName}
                        title="点击复制开发分支名"
                      >
                        <code>{selectedItem.branchName}</code>
                        <span className="fusion-branch-copy">复制</span>
                      </button>
                    ) : null}
                    <select
                      className="fusion-lifecycle-select"
                      aria-label="切换需求生命周期状态"
                      value={selectedItem.lifecycle || selectedItem.stageTag || '待开发'}
                      disabled={pending.isPending(`commander-lifecycle:${selectedItem.id}`)}
                      onChange={(e) => handleChangeLifecycle(e.target.value)}
                    >
                      <option value="待开发">待开发</option>
                      <option value="开发中">开发中</option>
                      <option value="测试中">测试中</option>
                      <option value="已发布">已发布</option>
                    </select>
                    {selectedItem.flowkit?.gateWaiting ? (
                      <span className="agent-badge agent-badge-warning">
                        🔔 {selectedItem.flowkit.gateLabel}
                      </span>
                    ) : selectedItem.flowkit ? (
                      <span className="agent-badge agent-badge-accent">
                        flowkit：{selectedItem.flowkit.phaseLabel}
                      </span>
                    ) : (
                      <span className="agent-badge">未关联 flowkit</span>
                    )}
                  </div>
                </div>
                <div className="agent-pane-actions">
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={handleOpenWorkspaceInEditor}
                    disabled={pending.isPending('commander-open-editor')}
                  >
                    打开工作区
                  </button>
                  <button type="button" className="button-secondary" onClick={handleFocusHerdr}>
                    聚焦 Herdr ↗
                  </button>
                </div>
              </div>

              {/* 方案 A 内联 3 子 Tab：终端 / 需求文档与自测 / Worktree 与依赖 */}
              <div className="fusion-subtabs" role="tablist" aria-label="单需求聚变视图">
                <div className="fusion-subtab-list">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeSubTab === 'terminal'}
                    className={
                      activeSubTab === 'terminal'
                        ? 'fusion-subtab fusion-subtab-active'
                        : 'fusion-subtab'
                    }
                    onClick={() => setActiveSubTab('terminal')}
                  >
                    <span>💻 Agent 终端</span>
                    {selectedItem.terminals.length > 0 ? (
                      <span className="fusion-subtab-count">{selectedItem.terminals.length}</span>
                    ) : null}
                    {selectedItem.flowkit?.gateWaiting ? (
                      <span className="fusion-gate-dot" title={selectedItem.flowkit.gateLabel} />
                    ) : null}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeSubTab === 'docs'}
                    className={
                      activeSubTab === 'docs'
                        ? 'fusion-subtab fusion-subtab-active'
                        : 'fusion-subtab'
                    }
                    onClick={() => setActiveSubTab('docs')}
                  >
                    <span>📄 需求文档与自测</span>
                    {selectedItem.flowkit?.hasSelfTest ? (
                      <span className="agent-dot agent-dot-live" title="已有自测信息卡片" />
                    ) : null}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeSubTab === 'worktrees'}
                    className={
                      activeSubTab === 'worktrees'
                        ? 'fusion-subtab fusion-subtab-active'
                        : 'fusion-subtab'
                    }
                    onClick={() => setActiveSubTab('worktrees')}
                  >
                    <span>🌿 Worktree 与依赖</span>
                    <span className="fusion-subtab-count">
                      {(selectedItem.projectList || []).length}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeSubTab === 'usage'}
                    className={
                      activeSubTab === 'usage'
                        ? 'fusion-subtab fusion-subtab-active'
                        : 'fusion-subtab'
                    }
                    onClick={() => setActiveSubTab('usage')}
                  >
                    <span>📊 消耗统计</span>
                  </button>
                </div>

                {activeSubTab === 'terminal' ? (
                  <div className="agent-pane-actions">
                    {cliList.length > 0 ? (
                      <select
                        className="agent-req-cli-select"
                        value={selectedRequirementCliId}
                        onChange={(e) => {
                          const nextId = e.target.value;
                          updateRequirementCliPref(selectedItem.id, nextId);
                          const chosen = cliList.find((c) => c.id === nextId);
                          if (chosen) {
                            setNoticeText(
                              `当前需求默认 Agent 已切换为 ${chosen.label}（启动开发、恢复会话或换新会话接力时将自动使用）`
                            );
                          }
                        }}
                        title="按需求切换并记忆默认 Agent CLI（不同需求可分别选用 CodeBuddy / Codex）"
                        aria-label="当前需求默认 Agent CLI"
                      >
                        {cliList.map((cli) => (
                          <option key={cli.id} value={cli.id}>
                            🤖 {cli.label}
                            {cli.available ? '' : ' (未装)'}
                          </option>
                        ))}
                      </select>
                    ) : null}
                    <button type="button" className="button-primary" onClick={() => openDispatch('fix')}>
                      🐛 派发修 Bug
                    </button>
                    <button type="button" className="button-secondary" onClick={() => openDispatch('start')}>
                      🚀 启动开发
                    </button>
                    <button type="button" className="button-secondary" onClick={() => openDispatch('adjust')}>
                      ✏️ 需求调整
                    </button>
                    <button
                      type="button"
                      className="button-ghost"
                      onClick={handleCopyHandoff}
                      disabled={pending.isPending('commander-handoff-copy') || !selectedItem.flowkit}
                      title="复制精简 Handoff 交接上下文"
                    >
                      📋 复制 Handoff
                    </button>
                  </div>
                ) : null}
              </div>

              {/* 子 Tab 1：Herdr Agent 终端控制台 */}
              {activeSubTab === 'terminal' ? (
                <div className="fusion-subtab-body">
                  {selectedItem.flowkit?.matchSource && selectedItem.flowkit.matchSource !== 'linked' ? (
                    <div className="agent-link-banner">
                      <span className="form-hint">
                        当前 flowkit 任务（<code>{selectedItem.flowkit.taskId}</code>）通过
                        {selectedItem.flowkit.matchSource === 'worktree' ? ' worktree 路径' : '标题'}
                        自动识别，尚未写回 task.json
                      </span>
                      <button
                        type="button"
                        className="button-secondary flowkit-selftest-copy-mini"
                        onClick={() => handleLinkFlowkit(selectedItem.flowkit.taskId)}
                        disabled={pending.isPending('commander-link-flowkit')}
                      >
                        {pending.isPending('commander-link-flowkit') ? '写回中…' : '🔗 一键写回关联'}
                      </button>
                    </div>
                  ) : null}

                  {selectedItem.terminals.length > 0 ? (
                    <>
                      <div className="agent-term-tabs" role="tablist" aria-label="该需求下的 Herdr 终端窗口">
                        {selectedItem.terminals.map((term) => {
                          const isAgent = term.isAgentTerminal !== false;
                          const isActive = activeTerminal?.address === term.address;
                          return (
                            <button
                              key={term.address}
                              type="button"
                              role="tab"
                              aria-selected={isActive}
                              className={
                                isActive
                                  ? 'agent-term-tab agent-term-tab-active'
                                  : isAgent
                                    ? 'agent-term-tab'
                                    : 'agent-term-tab agent-term-tab-shell'
                              }
                              onClick={() => setSelectedTerminalAddress(term.address)}
                              title={
                                isAgent
                                  ? `Agent 终端 ${term.address} · ${term.tabName || term.address}（${term.turn} 轮）`
                                  : `普通命令行终端 ${term.address} · ${term.tabName || term.address}（未检测到 Agent，显示原始窗口）`
                              }
                            >
                              {isAgent ? (
                                <span className="agent-dot agent-dot-live" />
                              ) : (
                                <span className="agent-term-shell-glyph">&gt;_</span>
                              )}
                              <span className="agent-term-tab-title">{term.tabName || term.address}</span>
                              {isAgent ? (
                                <span className="agent-term-tab-badge">{term.turn} 轮</span>
                              ) : (
                                <span className="agent-term-tab-badge agent-term-tab-badge-shell">普通终端</span>
                              )}
                            </button>
                          );
                        })}
                      </div>

                      {activeTerminal ? (
                        <>
                          <div className="agent-term-toolbar">
                            <div className="agent-term-context-box">
                              <span className="agent-pane-sub">
                                终端 <code>{activeTerminal.address}</code>
                              </span>
                              {activeTerminalIsAgent ? (
                                contextUsage ? (
                                  <span
                                    className="agent-ctx-meter"
                                    title={
                                      contextUsage.model
                                        ? `${contextUsage.label} · 当前模型：${contextUsage.model}`
                                        : contextUsage.label
                                    }
                                  >
                                    <span
                                      className={
                                        contextUsage.level === 'danger'
                                          ? 'agent-ctx-text agent-ctx-text-danger'
                                          : contextUsage.level === 'warning'
                                            ? 'agent-ctx-text agent-ctx-text-warning'
                                            : 'agent-ctx-text'
                                      }
                                    >
                                      {contextUsage.label}
                                    </span>
                                    <span className="agent-ctx-track">
                                      <span
                                        className={`agent-ctx-fill agent-ctx-fill-${contextUsage.level}`}
                                        style={{ width: `${Math.max(4, contextUsage.percent)}%` }}
                                      />
                                    </span>
                                  </span>
                                ) : null
                              ) : (
                                <span className="agent-term-shell-hint">
                                  普通命令行终端（如 dev server / shell）
                                </span>
                              )}
                            </div>
                            <div className="agent-pane-actions">
                              <button
                                type="button"
                                className="button-ghost"
                                onClick={() => setAutoRefreshTerminal((val) => !val)}
                                title="每 2.5 秒自动同步 Herdr 终端最新输出"
                              >
                                {autoRefreshTerminal ? '自动刷新：开' : '自动刷新：关'}
                              </button>
                              <button
                                type="button"
                                className="button-ghost"
                                onClick={() => {
                                  setTerminalRefreshNonce((v) => v + 1);
                                  loadTerminalOutput(activeTerminal.address);
                                }}
                                disabled={pending.isPending(`term-read:${activeTerminal.address}`)}
                              >
                                手动刷新
                              </button>
                              <button
                                type="button"
                                className="button-secondary"
                                onClick={() => handleQuickResumeOrHandoff('resume')}
                                disabled={pending.isPending('commander-quick:resume')}
                                title="不发送任何指令，单纯以 --continue 恢复该需求上次会话"
                              >
                                {pending.isPending('commander-quick:resume') ? '恢复中…' : '🔄 恢复会话'}
                              </button>
                              {activeTerminalIsAgent ? (
                                <button
                                  type="button"
                                  className={
                                    activeTerminal.contextWarningLevel !== 'normal' ||
                                    (contextUsage && contextUsage.level !== 'normal')
                                      ? 'button-primary'
                                      : 'button-secondary'
                                  }
                                  onClick={() => openDispatch('handoff')}
                                >
                                  ♻️ 换新会话接力
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="button-ghost"
                                onClick={() => handleKillTerminal(activeTerminal.address)}
                              >
                                关闭终端
                              </button>
                            </div>
                          </div>

                          {chatFullscreen ? (
                            <div
                              className="agent-chat-fullscreen-backdrop"
                              onClick={() => setChatFullscreen(false)}
                            />
                          ) : null}
                          <div
                            className={
                              chatFullscreen
                                ? 'agent-chat-stage agent-chat-stage-fullscreen'
                                : 'agent-chat-stage'
                            }
                          >
                            {chatFullscreen ? (
                              <div className="agent-chat-fullscreen-bar">
                                <span className="agent-chat-fullscreen-title">
                                  {selectedItem.requirementName}
                                  {' · '}
                                  <code>{activeTerminal.tabName || activeTerminal.address}</code>
                                  {contextUsage ? (
                                    <span className="agent-chat-fullscreen-ctx">{contextUsage.label}</span>
                                  ) : null}
                                </span>
                                <div className="agent-chat-fullscreen-actions">
                                  <button
                                    type="button"
                                    className="button-ghost agent-chat-fullscreen-close"
                                    onClick={() => {
                                      setTerminalRefreshNonce((v) => v + 1);
                                      loadTerminalOutput(activeTerminal.address);
                                    }}
                                  >
                                    刷新
                                  </button>
                                  <button
                                    type="button"
                                    className="button-ghost agent-chat-fullscreen-close"
                                    onClick={() => setChatFullscreen(false)}
                                    title="退出全屏（Esc）"
                                  >
                                    ✕ 退出全屏 (Esc)
                                  </button>
                                </div>
                              </div>
                            ) : null}

                            <AgentSessionViewer
                              terminalAddress={activeTerminal.address}
                              terminalCwd={activeTerminal.cwd || ''}
                              terminalOutput={terminalOutput}
                              isAgentTerminal={activeTerminalIsAgent}
                              isFullscreen={chatFullscreen}
                              onToggleFullscreen={setChatFullscreen}
                              autoRefresh={autoRefreshTerminal}
                              refreshNonce={terminalRefreshNonce}
                              onSessionContextUpdate={setLiveSessionContext}
                              onTargetSubagentChange={setTargetSubagent}
                              onSubagentsUpdate={setSessionSubagents}
                              onRequestFocusComposer={() => quickSendInputRef.current?.focus()}
                            />

                            <div className={resizingComposer ? 'agent-composer agent-composer-resizing' : 'agent-composer'}>
                            <div
                              className="agent-composer-resize-handle"
                              title="按住向上拖动调高输入框，双击恢复默认高度"
                              onMouseDown={handleStartComposerResize}
                              onDoubleClick={handleResetComposerHeight}
                            >
                              <span className="agent-composer-resize-grip" />
                            </div>
                            {activeTerminalIsAgent && !targetSubagent && terminalSubagentFocus?.inSubagentFocus ? (
                              <div className="agent-composer-focus-warn">
                                <span>
                                  ⚠️ 检测到 Herdr 终端当前焦点停留在{' '}
                                  <strong>@{terminalSubagentFocus.targetAgent || '子 Agent'}</strong>
                                  ，发消息时会自动按 Esc 切回主会话
                                </span>
                                <button
                                  type="button"
                                  className="agent-composer-target-clear"
                                  disabled={pending.isPending(`focus-main:${activeTerminal.address}`)}
                                  onClick={() =>
                                    pending.run(`focus-main:${activeTerminal.address}`, async () => {
                                      try {
                                        const focusRes = await focusMainInHerdrTerminal(activeTerminal.address);
                                        if (focusRes?.inMain) {
                                          setTerminalSubagentFocus({ inSubagentFocus: false, targetAgent: '', reason: '' });
                                          setNoticeText('已切回主会话焦点');
                                        } else {
                                          setActionError('自动按 Esc 切回主会话未成功，请在 Herdr 中手动按 Esc 切回 main');
                                        }
                                      } catch (err) {
                                        setActionError(err.message);
                                      }
                                    })
                                  }
                                >
                                  {pending.isPending(`focus-main:${activeTerminal.address}`)
                                    ? '切回中…'
                                    : '一键切回主会话'}
                                </button>
                              </div>
                            ) : null}
                            {activeTerminalIsAgent && targetSubagent ? (
                              <div className="agent-composer-target-bar">
                                <span className="agent-composer-target-label">
                                  定向续聊 <strong>@{targetSubagent.agentName}</strong>
                                  <code>{targetSubagent.subagentId.slice(0, 14)}</code>
                                  <span className="agent-composer-target-hint">
                                    · 自动 resume 原班子 Agent 续聊，避免主会话重读源码
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  className="agent-composer-target-clear"
                                  onClick={() => setTargetSubagent(null)}
                                >
                                  切回主 Agent ×
                                </button>
                              </div>
                            ) : null}
                            <textarea
                              ref={quickSendInputRef}
                              rows={2}
                              className="agent-composer-input"
                              style={{ height: `${composerHeight}px` }}
                              placeholder={
                                !activeTerminalIsAgent
                                  ? `向普通终端 ${activeTerminal.address} 发送命令（如 npm run dev、git status…）`
                                  : targetSubagent
                                    ? `直接向 @${targetSubagent.agentName} 追问或提出方案/代码调整意见（自动 resume 续聊）…`
                                    : '向当前 Herdr 终端发送回复或指令…'
                              }
                              value={quickSendText}
                              onChange={(e) => setQuickSendText(e.target.value)}
                              onKeyDown={(e) =>
                                handleChatInputKeyDown(e, quickSendText, setQuickSendText, handleQuickSend)
                              }
                            />
                            <div className="agent-composer-bar">
                              <div className="agent-composer-left">
                                {activeTerminalIsAgent && selectedItem.flowkit?.gateWaiting ? (
                                  <button
                                    type="button"
                                    className="agent-quick-chip agent-quick-chip-primary"
                                    onClick={() => handleQuickSend('是，确认', { bypassSubagent: true })}
                                    disabled={pending.isPending('commander-send')}
                                    title="直接发送给主 Agent 完成当前 Gate 确认并推进下一阶段"
                                  >
                                    ✅ 是，确认（{selectedItem.flowkit.gateLabel}）
                                  </button>
                                ) : null}
                                {activeTerminalIsAgent && !targetSubagent && latestSubagentsByRole.length > 0 ? (
                                  <button
                                    type="button"
                                    className={
                                      autoReuseSubagents
                                        ? 'agent-quick-chip agent-quick-chip-reuse-on'
                                        : 'agent-quick-chip'
                                    }
                                    onClick={toggleAutoReuseSubagents}
                                    title={
                                      autoReuseSubagents
                                        ? `已开启：发给主会话的指令会自动附带本会话已有角色 ID，提醒主 Agent 传 resume 复用不再重开（点击关闭）\n${latestSubagentsByRole.map((r) => `@${r.agentName} → ${r.subagentId}`).join('\n')}`
                                        : '已关闭：发给主会话时不附带子 Agent 复用映射提示（点击开启）'
                                    }
                                  >
                                    {autoReuseSubagents
                                      ? `🔁 自动复用子 Agent (${latestSubagentsByRole.length})`
                                      : '自动复用子 Agent: 关'}
                                  </button>
                                ) : null}
                                <span className="agent-composer-hint">Enter 发送 · Ctrl+Enter 换行</span>
                              </div>
                              <div className="agent-composer-actions">
                                <button
                                  type="button"
                                  className="button-ghost agent-composer-btn"
                                  onClick={() => setExpandedComposerMode('requirement')}
                                  title="放大为大弹窗编辑，方便查看与编写长内容（Esc 收起并保留草稿）"
                                >
                                  ⤢ 放大
                                </button>
                                <button
                                  type="button"
                                  className="button-ghost agent-composer-btn"
                                  onClick={() => handleInterruptTerminal(activeTerminal.address)}
                                  disabled={pending.isPending(`term-interrupt:${activeTerminal.address}`)}
                                  title="发送中断信号暂停当前 Agent 生成（不关闭终端）"
                                >
                                  {pending.isPending(`term-interrupt:${activeTerminal.address}`)
                                    ? '暂停中…'
                                    : '⏹ 暂停'}
                                </button>
                                <button
                                  type="button"
                                  className="button-primary agent-composer-btn"
                                  onClick={() => handleQuickSend(quickSendText)}
                                  disabled={pending.isPending('commander-send') || !quickSendText.trim()}
                                >
                                  发送 ↵
                                </button>
                              </div>
                            </div>
                          </div>
                          </div>
                        </>
                      ) : null}
                    </>
                  ) : (
                    <div className="agent-empty-box">
                      <p className="flowkit-selftest-empty-title">当前需求没有运行中的 Herdr Agent</p>
                      <p className="form-hint">
                        重启电脑或关闭终端后，可直接一键恢复之前的对话，或按 flowkit 磁盘进度开干净新会话接着干。
                      </p>
                      <div className="agent-pane-actions" style={{ marginTop: 12 }}>
                        <button
                          type="button"
                          className="button-primary"
                          onClick={() => handleQuickResumeOrHandoff('resume')}
                          disabled={pending.isPending('commander-quick:resume')}
                        >
                          {pending.isPending('commander-quick:resume')
                            ? '恢复中…'
                            : '🔄 恢复上次会话（--continue）'}
                        </button>
                        <button
                          type="button"
                          className="button-secondary"
                          onClick={() => handleQuickResumeOrHandoff('handoff')}
                          disabled={
                            !selectedItem.flowkit || pending.isPending('commander-quick:handoff')
                          }
                          title={
                            selectedItem.flowkit
                              ? '读取 flowkit 精简交接摘要，开满血新会话继续'
                              : '该需求尚未关联 flowkit 任务'
                          }
                        >
                          {pending.isPending('commander-quick:handoff')
                            ? '接力中…'
                            : '♻️ 按 flowkit 进度接力（Handoff）'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : null}

              {/* 子 Tab 2：需求文档与自测（全宽阅读当前需求的方案/接口/自测卡片/修复轮次） */}
              {activeSubTab === 'docs' ? (
                <div className="fusion-subtab-body">
                  {selectedItem.flowkit ? (
                    <>
                      {selectedItem.flowkit.matchSource && selectedItem.flowkit.matchSource !== 'linked' ? (
                        <div className="agent-link-banner">
                          <span className="form-hint">
                            当前通过{selectedItem.flowkit.matchSource === 'worktree' ? ' worktree 路径' : '标题'}自动识别，尚未写入 task.json
                          </span>
                          <button
                            type="button"
                            className="button-secondary flowkit-selftest-copy-mini"
                            onClick={() => handleLinkFlowkit(selectedItem.flowkit.taskId)}
                            disabled={pending.isPending('commander-link-flowkit')}
                          >
                            {pending.isPending('commander-link-flowkit') ? '写回中…' : '🔗 一键写回关联'}
                          </button>
                        </div>
                      ) : null}
                      <FlowkitTaskDocViewer
                        taskId={selectedItem.flowkit.taskId}
                        onCopyHandoff={handleCopyHandoff}
                        handoffPending={pending.isPending('commander-handoff-copy')}
                        onOpenFullDocs={() =>
                          onNavigateTab &&
                          onNavigateTab('requirement-docs', {
                            flowkitTaskId: selectedItem.flowkit.taskId
                          })
                        }
                      />
                    </>
                  ) : (
                    <div className="agent-empty-box">
                      <p className="flowkit-selftest-empty-title">当前需求尚未关联 flowkit 任务</p>
                      <p className="form-hint">
                        如果在终端运行 <code>/fk-start</code> 会自动关联；如果此前是在 IDE 里单独建的 flowkit 任务，可在下方手动绑定：
                      </p>
                      <div className="agent-link-banner" style={{ marginTop: 12 }}>
                        <select
                          className="form-input"
                          value={manualLinkFlowkitId}
                          onChange={(e) => setManualLinkFlowkitId(e.target.value)}
                        >
                          <option value="">选择已有 flowkit 任务手动关联…</option>
                          {(overview?.allFlowkitTasks || []).map((fk) => (
                            <option key={fk.taskId} value={fk.taskId}>
                              {fk.taskId}｜{fk.title || '(无标题)'}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="button-primary"
                          disabled={!manualLinkFlowkitId || pending.isPending('commander-link-flowkit')}
                          onClick={() => handleLinkFlowkit(manualLinkFlowkitId)}
                        >
                          {pending.isPending('commander-link-flowkit') ? '关联中…' : '绑定关联'}
                        </button>
                        <button
                          type="button"
                          className="button-ghost"
                          onClick={() => onNavigateTab && onNavigateTab('requirement-docs')}
                        >
                          知识库与全量文档 →
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ) : null}

              {/* 子 Tab 3：Worktree 与依赖（单需求全套仓库、分支、依赖安装、编辑与回收站操作） */}
              {activeSubTab === 'worktrees' ? (
                <div className="fusion-subtab-body">
                  <RequirementWorktreeTab
                    requirementItem={selectedItem}
                    initialBrowsePath={initialBrowsePath}
                    workspaceDirectory={workspaceDirectory}
                    workspaceLayoutEnabled={workspaceLayoutEnabled}
                    onRequirementChanged={() => refreshOverview({ silent: true })}
                    onRequirementDeleted={async () => {
                      setNoticeText('已移入回收站，可随时在「需求总表 → 已删除」中恢复');
                      setSelectedReqId('');
                      await refreshOverview({ silent: true });
                    }}
                    onOpenTablePage={() => onNavigateTab && onNavigateTab('requirements')}
                  />
                </div>
              ) : null}

              {/* 子 Tab 4：消耗统计（按需点击获取该需求目录下全部会话的 Token、积分与模型分布） */}
              {activeSubTab === 'usage' ? (
                <div className="fusion-subtab-body">
                  <RequirementUsageTab requirementItem={selectedItem} />
                </div>
              ) : null}
            </div>
          )}
        </section>
      </div>
      )}

      {/* 表单新建需求弹窗 */}
      {createFormModalOpen ? (
        <div
          className="commander-modal-overlay"
          role="presentation"
          onClick={() => setCreateFormModalOpen(false)}
        >
          <div
            className="commander-modal commander-modal-wide"
            role="dialog"
            aria-modal="true"
            aria-label="新建需求任务"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="commander-modal-header">
              <h3 className="commander-modal-title">新建需求任务</h3>
              <button
                type="button"
                className="button-ghost commander-modal-close"
                aria-label="关闭"
                onClick={() => setCreateFormModalOpen(false)}
              >
                ×
              </button>
            </div>
            <div className="commander-modal-scroll-body">
              <RequirementTaskForm
                initialBrowsePath={initialBrowsePath}
                workspaceDirectory={workspaceDirectory}
                workspaceLayoutEnabled={workspaceLayoutEnabled}
                onCancel={() => setCreateFormModalOpen(false)}
                onSaved={async (savedRecord) => {
                  setCreateFormModalOpen(false);
                  setNoticeText(`已创建需求任务「${savedRecord?.requirementName || ''}」`);
                  if (savedRecord?.id) {
                    const nextStage = savedRecord.lifecycle || savedRecord.stageTag || '待开发';
                    setLifecycleTab(nextStage);
                    setSelectedReqId(savedRecord.id);
                  }
                  await refreshOverview({ silent: true });
                }}
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* 派发任务弹窗 */}
      {expandedComposerMode ? (() => {
        const isStewardModal = expandedComposerMode === 'steward';
        const modalText = isStewardModal ? stewardChatInput : quickSendText;
        const setModalText = isStewardModal ? setStewardChatInput : setQuickSendText;
        const modalTargetSub = isStewardModal
          ? stewardTargetSubagent
          : activeTerminalIsAgent
            ? targetSubagent
            : null;
        const clearModalTargetSub = isStewardModal
          ? () => setStewardTargetSubagent(null)
          : () => setTargetSubagent(null);
        const modalSending = isStewardModal
          ? pending.isPending('steward-send')
          : pending.isPending('commander-send');
        const modalDisabled = isStewardModal ? !stewardActiveTerminalAddress : !activeTerminal;
        const modalLineCount = modalText ? modalText.split(/\r?\n/).length : 0;
        const modalTitle = isStewardModal
          ? '放大编辑 · 需求管家指令'
          : `放大编辑 · ${selectedItem?.requirementName || '当前 Herdr 终端'}`;
        const modalPlaceholder = isStewardModal
          ? modalTargetSub
            ? `直接向 @${modalTargetSub.agentName} 追问或提出修改意见（自动 resume 续聊）…`
            : '直接回复需求管家（例如确认分支名、补充项目…）'
          : !activeTerminalIsAgent
            ? `向普通终端 ${activeTerminal?.address || ''} 发送命令（如 npm run dev、git status…）`
            : modalTargetSub
              ? `直接向 @${modalTargetSub.agentName} 追问或提出方案/代码调整意见（自动 resume 续聊）…`
              : '向当前 Herdr 终端发送回复或指令…';

        const handleModalSend = async (textToSend) => {
          const trimmed = String(textToSend || '').trim();
          if (!trimmed || modalDisabled || modalSending) return;
          setExpandedComposerMode(null);
          if (isStewardModal) {
            await handleStewardChatSend(textToSend);
          } else {
            await handleQuickSend(textToSend);
          }
        };

        return (
          <div className="picker-overlay" onClick={() => setExpandedComposerMode(null)}>
            <div
              className="picker-dialog agent-composer-modal-dialog"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="picker-toolbar">
                <span className="picker-current-path">{modalTitle}</span>
                <div className="agent-composer-modal-top-meta">
                  <span className="agent-composer-hint">
                    {modalText.length} 字 · {modalLineCount} 行
                  </span>
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => setExpandedComposerMode(null)}
                  >
                    收起 (Esc)
                  </button>
                </div>
              </div>

              {modalTargetSub ? (
                <div className="agent-composer-target-bar">
                  <span className="agent-composer-target-label">
                    定向续聊 <strong>@{modalTargetSub.agentName}</strong>
                    <code>{modalTargetSub.subagentId.slice(0, 14)}</code>
                    <span className="agent-composer-target-hint">· 自动 resume 原班子 Agent 续聊</span>
                  </span>
                  <button
                    type="button"
                    className="agent-composer-target-clear"
                    onClick={clearModalTargetSub}
                  >
                    切回主 Agent ×
                  </button>
                </div>
              ) : null}

              <textarea
                ref={expandedComposerTextareaRef}
                className="agent-composer-modal-textarea"
                placeholder={modalPlaceholder}
                disabled={modalDisabled}
                value={modalText}
                onChange={(e) => setModalText(e.target.value)}
                onKeyDown={(e) => handleChatInputKeyDown(e, modalText, setModalText, handleModalSend)}
              />

              <div className="agent-composer-bar agent-composer-modal-footer">
                <div className="agent-composer-left">
                  {!isStewardModal &&
                  activeTerminalIsAgent &&
                  !targetSubagent &&
                  latestSubagentsByRole.length > 0 ? (
                    <button
                      type="button"
                      className={
                        autoReuseSubagents
                          ? 'agent-quick-chip agent-quick-chip-reuse-on'
                          : 'agent-quick-chip'
                      }
                      onClick={() => setAutoReuseSubagents((prev) => !prev)}
                    >
                      {autoReuseSubagents
                        ? `🔁 自动复用子 Agent (${latestSubagentsByRole.length})`
                        : '自动复用子 Agent: 关'}
                    </button>
                  ) : null}
                  <span className="agent-composer-hint">
                    Enter 发送 · Ctrl+Enter 换行 · Esc 收起（草稿自动保留）
                  </span>
                </div>
                <div className="agent-composer-actions">
                  <button
                    type="button"
                    className="button-secondary agent-composer-btn"
                    onClick={() => setExpandedComposerMode(null)}
                  >
                    收起
                  </button>
                  <button
                    type="button"
                    className="button-primary agent-composer-btn"
                    disabled={modalDisabled || modalSending || !modalText.trim()}
                    onClick={() => handleModalSend(modalText)}
                  >
                    {modalSending ? '发送中…' : '发送 ↵'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })() : null}

      {dispatchDialog ? (
        <div className="commander-modal-overlay" role="presentation" onClick={() => setDispatchDialog(null)}>
          <div className="commander-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="commander-modal-header">
              <h3 className="commander-modal-title">
                {DISPATCH_ACTION_META[dispatchDialog.action]?.title || '派发任务'}
              </h3>
              <button
                type="button"
                className="button-ghost commander-modal-close"
                aria-label="关闭"
                onClick={() => setDispatchDialog(null)}
              >
                ×
              </button>
            </div>
            <form className="commander-modal-form" onSubmit={handleConfirmDispatch}>
              <div className="commander-modal-grid">
                <label className="commander-field">
                  <span className="form-label">选择 Agent CLI</span>
                  <select
                    className="form-input"
                    value={dispatchDialog.cliId}
                    onChange={(e) => setDispatchDialog({ ...dispatchDialog, cliId: e.target.value })}
                  >
                    {cliList.map((cli) => (
                      <option key={cli.id} value={cli.id}>
                        {cli.label}（{cli.command}）{cli.available ? ' ✅ 已安装' : ' ⚠️ 未检测到'}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="commander-field">
                  <span className="form-label">权限模式</span>
                  <select
                    className="form-input"
                    value={dispatchDialog.permissionMode}
                    onChange={(e) => setDispatchDialog({ ...dispatchDialog, permissionMode: e.target.value })}
                  >
                    {PERMISSION_MODE_OPTION_LIST.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="commander-checkbox">
                <input
                  type="checkbox"
                  checked={Boolean(dispatchDialog.continueLastSession)}
                  onChange={(e) =>
                    setDispatchDialog({ ...dispatchDialog, continueLastSession: e.target.checked })
                  }
                />
                <span>
                  复用该目录最近一次上下文（
                  <code>
                    {dispatchDialog.cliId === 'codex'
                      ? 'resume --last'
                      : dispatchDialog.cliId === 'codebuddy' || dispatchDialog.cliId === 'claude'
                        ? '--continue'
                        : '视 CLI 支持'}
                  </code>
                  ，不每次新建上下文；接力清零时可取消）
                </span>
              </label>

              <div className="commander-cmd-preview">
                <span className="form-hint">实际启动命令：</span>
                <code>
                  {previewLaunchCommand(
                    cliList.find((c) => c.id === dispatchDialog.cliId),
                    dispatchDialog.permissionMode,
                    dispatchDialog.continueLastSession
                  )}
                </code>
              </div>

              <label className="commander-field">
                <span className="form-label">工作目录（默认第一个项目，与原 CodeBuddy 一致）</span>
                <select
                  className="form-input"
                  value={dispatchDialog.targetFolder}
                  onChange={(e) => setDispatchDialog({ ...dispatchDialog, targetFolder: e.target.value })}
                >
                  {(selectedItem?.directoryOptions || []).map((opt) => (
                    <option key={opt.path} value={opt.path}>
                      {opt.label} — {opt.path}
                    </option>
                  ))}
                </select>
              </label>

              {activeTerminal && dispatchDialog.action !== 'handoff' ? (
                <label className="commander-field">
                  <span className="form-label">会话策略</span>
                  <select
                    className="form-input"
                    value={dispatchDialog.sessionMode}
                    onChange={(e) => setDispatchDialog({ ...dispatchDialog, sessionMode: e.target.value })}
                  >
                    <option value="new">开全新干净 Herdr Tab（推荐，防上下文爆窗）</option>
                    <option value="send">发送到当前已有终端 {activeTerminal.address}</option>
                  </select>
                </label>
              ) : null}

              {dispatchDialog.action === 'handoff' && activeTerminal ? (
                <label className="commander-checkbox">
                  <input
                    type="checkbox"
                    checked={Boolean(dispatchDialog.killOldTerminalAddress)}
                    onChange={(e) =>
                      setDispatchDialog({
                        ...dispatchDialog,
                        killOldTerminalAddress: e.target.checked ? activeTerminal.address : ''
                      })
                    }
                  />
                  <span>新会话启动后顺手关闭旧终端（{activeTerminal.address}）</span>
                </label>
              ) : null}

              <label className="commander-field">
                <span className="form-label">任务说明 / TAPD 链接</span>
                <textarea
                  className="form-input"
                  rows={4}
                  placeholder={DISPATCH_ACTION_META[dispatchDialog.action]?.placeholder}
                  value={dispatchDialog.prompt}
                  onChange={(e) => setDispatchDialog({ ...dispatchDialog, prompt: e.target.value })}
                />
              </label>

              <div className="commander-modal-footer">
                <button type="button" className="button-secondary" onClick={() => setDispatchDialog(null)}>
                  取消
                </button>
                <button
                  type="submit"
                  className="button-primary"
                  disabled={pending.isPending('commander-dispatch')}
                >
                  {pending.isPending('commander-dispatch') ? '派发中…' : '在 Herdr 中启动并派发'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}

import React, { useEffect, useState } from 'react';
import { CreateWorktreeForm } from './components/CreateWorktreeForm.jsx';
import { WorktreeListPanel } from './components/WorktreeListPanel.jsx';
import { RequirementTaskPanel } from './components/RequirementTaskPanel.jsx';
import { CodebuddyPanel } from './components/CodebuddyPanel.jsx';
import { AgentCommanderPanel } from './components/AgentCommanderPanel.jsx';
import { TaskHistoryPanel } from './components/TaskHistoryPanel.jsx';
import { FlowkitDocsPanel } from './components/FlowkitDocsPanel.jsx';
import { CreationHistoryPanel } from './components/CreationHistoryPanel.jsx';
import { SettingsPanel } from './components/SettingsPanel.jsx';
import { HelpGuideDialog } from './components/HelpGuideDialog.jsx';
import { AppSidebar } from './components/AppSidebar.jsx';
import { CommandPalette } from './components/CommandPalette.jsx';
import { ToastCenter } from './components/ToastCenter.jsx';
import {
  fetchAgentCommanderOverview,
  fetchRecentRepositories,
  fetchSettings
} from './api/client.js';
import {
  THEME_DARK,
  THEME_LIGHT,
  applyThemeToDocument,
  persistThemePreference,
  resolveInitialTheme,
  subscribeSystemThemeChange
} from './utils/theme.js';

const OVERVIEW_CACHE_KEY = 'wtm_commander_overview_v1';

// 多栏与宽表类页面取消 1440px 上限铺满视口；单栏表单页（设置 / 创建 Worktree）保留舒适最大宽度
const WIDE_LAYOUT_TAB_SET = new Set([
  'agent-commander',
  'requirements',
  'requirement-docs',
  'manage',
  'codebuddy'
]);

function readCachedOverview() {
  try {
    const raw = window.sessionStorage.getItem(OVERVIEW_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && Array.isArray(parsed.items) ? parsed : null;
  } catch {
    return null;
  }
}

function writeCachedOverview(data) {
  if (!data || !Array.isArray(data.items)) return;
  try {
    window.sessionStorage.setItem(OVERVIEW_CACHE_KEY, JSON.stringify(data));
  } catch {
    // 忽略容量限制
  }
}

/** 应用外壳：左侧导航（带待确认红点与 Ctrl+K 快搜） + 右侧内容，默认直达方案 A 聚变工作台 */
export function App() {
  const [activeTab, setActiveTab] = useState('agent-commander');
  const [serverReady, setServerReady] = useState(false);
  // 全局 Agent 概览缓存：驱动侧栏待确认 Gate 红点、Ctrl+K 全局快搜与工作台零闪烁秒开
  const [globalOverview, setGlobalOverview] = useState(() => readCachedOverview());
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  // 跨页跳转至工作台指定需求/模式的指令
  const [commanderRequest, setCommanderRequest] = useState(null);
  // 跨页跳转至需求文档页并聚焦指定 flowkit 任务的指令
  const [docsFocusRequest, setDocsFocusRequest] = useState(null);

  function handleNavigateTab(tabKey, options = {}) {
    if (tabKey === 'requirement-docs' && options?.flowkitTaskId) {
      setDocsFocusRequest({ taskId: options.flowkitTaskId, nonce: Date.now() });
    }
    setActiveTab(tabKey);
  }

  function handleOverviewUpdate(nextOverview) {
    setGlobalOverview(nextOverview);
    writeCachedOverview(nextOverview);
  }
  // 主仓库目录提升至应用层：创建页/管理页共享，最近主仓库切换对两页同时生效
  const [repoPath, setRepoPath] = useState('');
  const [recentRepoList, setRecentRepoList] = useState([]);
  // 项目存放目录：目录选择器的默认起始定位，设置页可改
  const [projectDirectory, setProjectDirectory] = useState('');
  // 工作区文件目录与需求聚合目录模式（worktree 代码与工作区文件同目录）
  const [workspaceDirectory, setWorkspaceDirectory] = useState('');
  const [workspaceLayoutEnabled, setWorkspaceLayoutEnabled] = useState(true);
  // 使用指南弹窗开关：入口在页头右上角
  const [helpDialogVisible, setHelpDialogVisible] = useState(false);
  // 主题：默认跟随系统，手动切换后记住选择
  const [theme, setTheme] = useState(() => resolveInitialTheme());
  // 侧栏折叠：仅在 ≥1100px 时生效，窄窗口由媒体查询强制折叠
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  useEffect(() => {
    applyThemeToDocument(theme);
  }, [theme]);

  // 系统主题变更时跟随（用户手动选过则不覆盖）
  useEffect(() => subscribeSystemThemeChange(setTheme), []);

  const handleToggleTheme = () => {
    const nextTheme = theme === THEME_DARK ? THEME_LIGHT : THEME_DARK;
    setTheme(nextTheme);
    persistThemePreference(nextTheme);
  };

  useEffect(() => {
    fetch('/api/health')
      .then((response) => response.json())
      .then((data) => setServerReady(Boolean(data.ok)))
      .catch(() => setServerReady(false));
  }, []);

  useEffect(() => {
    fetchSettings()
      .then((settingsData) => {
        setProjectDirectory(settingsData.projectDirectory || '');
        setWorkspaceDirectory(settingsData.workspaceDirectory || '');
        setWorkspaceLayoutEnabled(settingsData.workspaceLayoutEnabled !== false);
      })
      .catch(() => {});
  }, []);

  // 启动时拉取最近主仓库（服务端持久化记录），自动回填最后使用项
  useEffect(() => {
    fetchRecentRepositories()
      .then((recentData) => {
        setRecentRepoList(recentData.repositories || []);
        if (recentData.lastUsedPath) {
          setRepoPath((currentPath) => currentPath || recentData.lastUsedPath);
        }
      })
      .catch(() => setRecentRepoList([]));
  }, []);

  // 全局 Ctrl+K / Cmd+K 唤起快速命令面板
  useEffect(() => {
    const handleGlobalKeyDown = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, []);

  // 停留在非工作台页面时后台轻量轮询 overview，保持侧栏待确认红点与 Ctrl+K 数据最新
  useEffect(() => {
    if (activeTab === 'agent-commander') return undefined;
    let cancelled = false;
    const loadSilentOverview = () => {
      if (document.hidden) return;
      fetchAgentCommanderOverview()
        .then((data) => {
          if (!cancelled) handleOverviewUpdate(data);
        })
        .catch(() => {});
    };
    loadSilentOverview();
    const timer = window.setInterval(loadSilentOverview, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeTab]);

  const waitingGateCount = globalOverview?.kpi?.waitingGates || 0;

  function navigateToCommander(payload) {
    setActiveTab('agent-commander');
    setCommanderRequest({ ...payload, nonce: Date.now() + Math.random() });
  }

  return (
    <div className={sidebarCollapsed ? 'app-frame app-frame-collapsed' : 'app-frame'}>
      <AppSidebar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        serverReady={serverReady}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onOpenHelp={() => setHelpDialogVisible(true)}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((currentValue) => !currentValue)}
        waitingGateCount={waitingGateCount}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
      />
      <div className="app-content">
        {/* 侧栏承载品牌，主内容区保留页面主标题，避免无 h1 */}
        <h1 className="app-visually-hidden">Worktree 管理器</h1>
        <main className={WIDE_LAYOUT_TAB_SET.has(activeTab) ? 'app-main app-main-wide' : 'app-main'}>
          {activeTab === 'create' ? (
            <CreateWorktreeForm
              repoPath={repoPath}
              onRepoPathChange={setRepoPath}
              recentRepoList={recentRepoList}
              initialBrowsePath={projectDirectory}
              workspaceDirectory={workspaceDirectory}
              workspaceLayoutEnabled={workspaceLayoutEnabled}
            />
          ) : null}
          {activeTab === 'manage' ? (
            <div>
              <WorktreeListPanel
                repoPath={repoPath}
                onRepoPathChange={setRepoPath}
                recentRepoList={recentRepoList}
                initialBrowsePath={projectDirectory}
              />
              <CreationHistoryPanel />
            </div>
          ) : null}
          {activeTab === 'agent-commander' ? (
            <AgentCommanderPanel
              onNavigateTab={handleNavigateTab}
              initialBrowsePath={projectDirectory}
              workspaceDirectory={workspaceDirectory}
              workspaceLayoutEnabled={workspaceLayoutEnabled}
              initialOverview={globalOverview}
              requestedSelection={commanderRequest}
              onOverviewUpdate={handleOverviewUpdate}
            />
          ) : null}
          {activeTab === 'requirements' ? (
            <RequirementTaskPanel
              initialBrowsePath={projectDirectory}
              workspaceDirectory={workspaceDirectory}
              workspaceLayoutEnabled={workspaceLayoutEnabled}
            />
          ) : null}
          {activeTab === 'settings' ? (
            <SettingsPanel
              onProjectDirectoryChange={setProjectDirectory}
              onWorkspaceLayoutChange={setWorkspaceLayoutEnabled}
            />
          ) : null}
          {activeTab === 'codebuddy' ? <CodebuddyPanel /> : null}
          {activeTab === 'task-records' ? <TaskHistoryPanel /> : null}
          {activeTab === 'requirement-docs' ? (
            <FlowkitDocsPanel focusRequest={docsFocusRequest} />
          ) : null}
        </main>
      </div>
      {helpDialogVisible ? <HelpGuideDialog onClose={() => setHelpDialogVisible(false)} /> : null}
      <CommandPalette
        open={commandPaletteOpen}
        requirements={globalOverview?.items || []}
        theme={theme}
        onClose={() => setCommandPaletteOpen(false)}
        onSelectRequirement={(reqId) => navigateToCommander({ reqId, subTab: 'terminal' })}
        onOpenSteward={() => navigateToCommander({ mode: 'steward' })}
        onOpenCreateForm={() => navigateToCommander({ mode: 'create-form' })}
        onNavigateTab={(tabKey) => setActiveTab(tabKey)}
        onToggleTheme={handleToggleTheme}
      />
      <ToastCenter />
    </div>
  );
}

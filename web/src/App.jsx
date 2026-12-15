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
import { fetchRecentRepositories, fetchSettings } from './api/client.js';
import {
  THEME_DARK,
  THEME_LIGHT,
  applyThemeToDocument,
  persistThemePreference,
  resolveInitialTheme,
  subscribeSystemThemeChange
} from './utils/theme.js';

/** 应用外壳：顶部标题 + 页签（需求任务 / 任务记录 / 创建 / 管理 / 设置），主仓库目录全局共享 */
export function App() {
  const [activeTab, setActiveTab] = useState('requirements');
  const [serverReady, setServerReady] = useState(false);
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
      />
      <div className="app-content">
        {/* 侧栏承载品牌，主内容区保留页面主标题，避免无 h1 */}
        <h1 className="app-visually-hidden">Worktree 管理器</h1>
        <main className="app-main">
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
              onNavigateTab={setActiveTab}
              initialBrowsePath={projectDirectory}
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
          {activeTab === 'requirement-docs' ? <FlowkitDocsPanel /> : null}
        </main>
      </div>
      {helpDialogVisible ? <HelpGuideDialog onClose={() => setHelpDialogVisible(false)} /> : null}
    </div>
  );
}

import React from 'react';
import { RecentRepoBar } from './RecentRepoBar.jsx';
import { THEME_DARK } from '../utils/theme.js';

/** 侧栏图标：统一 16×16、1.4 描边、currentColor，不引入图标库 */
function SidebarIcon({ iconType }) {
  const commonProps = {
    viewBox: '0 0 16 16',
    width: 15,
    height: 15,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.4,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true
  };

  if (iconType === 'requirements') {
    return (
      <svg {...commonProps}>
        <path d="M3 4h10M3 8h10M3 12h6" />
      </svg>
    );
  }
  if (iconType === 'codebuddy') {
    return (
      <svg {...commonProps}>
        <path d="M3 3.5h10v7H7.5L4.5 13v-2.5H3z" />
      </svg>
    );
  }
  if (iconType === 'history') {
    return (
      <svg {...commonProps}>
        <circle cx="8" cy="8" r="5.2" />
        <path d="M8 5.2V8l2 1.4" />
      </svg>
    );
  }
  if (iconType === 'create') {
    return (
      <svg {...commonProps}>
        <path d="M8 3.5v9M3.5 8h9" />
      </svg>
    );
  }
  if (iconType === 'manage') {
    return (
      <svg {...commonProps}>
        <path d="M4 3v5.5a4 4 0 0 0 8 0V3" />
        <circle cx="4" cy="3" r="1.1" />
        <circle cx="12" cy="3" r="1.1" />
        <circle cx="8" cy="12.6" r="1.1" />
      </svg>
    );
  }
  return (
    <svg {...commonProps}>
      <path d="M3 4.5h10M3 8h10M3 11.5h5" />
      <circle cx="12" cy="11.5" r="1.6" />
    </svg>
  );
}

/** 导航项定义：顺序即侧栏顺序 */
const NAV_ITEM_LIST = [
  { key: 'requirements', label: '需求任务', iconType: 'requirements' },
  { key: 'codebuddy', label: 'CodeBuddy', iconType: 'codebuddy' },
  { key: 'task-records', label: '任务记录', iconType: 'history' },
  { key: 'create', label: '创建 Worktree', iconType: 'create' },
  { key: 'manage', label: 'Worktree 管理', iconType: 'manage' },
  { key: 'settings', label: '设置', iconType: 'settings' }
];

/**
 * 左侧导航栏：全局唯一入口。
 *
 * - 页签从顶部横排迁到这里，消灭「顶部页签 + 页内状态页签」的双层导航；
 * - 最近主仓库切换提到顶部，所有页面共用同一份 repoPath；
 * - 底部承载服务状态、主题切换与使用指南入口。
 */
export function AppSidebar({
  activeTab,
  onTabChange,
  repoPath,
  recentRepoList,
  onRepoPathChange,
  serverReady,
  theme,
  onToggleTheme,
  onOpenHelp,
  collapsed,
  onToggleCollapse
}) {
  return (
    <aside className={collapsed ? 'app-sidebar app-sidebar-collapsed' : 'app-sidebar'}>
      <div className="app-sidebar-brand">
        <span className="app-sidebar-mark" aria-hidden="true">
          WTM
        </span>
        <span className="app-sidebar-text app-sidebar-brand-text">Worktree 管理器</span>
      </div>

      {/* 主仓库上下文全局唯一入口，页内不再重复出现 */}
      {recentRepoList && recentRepoList.length > 0 ? (
        <div className="app-sidebar-repo">
          <span className="app-sidebar-text app-sidebar-section-label">主仓库</span>
          <RecentRepoBar
            repoPath={repoPath}
            recentRepoList={recentRepoList}
            onRepoPathChange={onRepoPathChange}
          />
        </div>
      ) : null}

      <nav className="app-sidebar-nav" aria-label="主导航">
        {NAV_ITEM_LIST.map((navItem) => {
          const isActive = activeTab === navItem.key;
          return (
            <button
              key={navItem.key}
              type="button"
              className={isActive ? 'app-nav-item app-nav-item-active' : 'app-nav-item'}
              aria-current={isActive ? 'page' : undefined}
              title={navItem.label}
              onClick={() => onTabChange(navItem.key)}
            >
              <span className="app-nav-item-icon">
                <SidebarIcon iconType={navItem.iconType} />
              </span>
              <span className="app-sidebar-text app-nav-item-text">{navItem.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="app-sidebar-footer">
        <span
          className={
            serverReady
              ? 'app-sidebar-status app-sidebar-status-online'
              : 'app-sidebar-status app-sidebar-status-offline'
          }
        >
          <span className="app-sidebar-status-dot" aria-hidden="true" />
          <span className="app-sidebar-text">{serverReady ? '服务已连接' : '服务未连接'}</span>
        </span>
        <div className="app-sidebar-actions">
          <button
            type="button"
            className="button-ghost app-sidebar-action"
            onClick={onToggleTheme}
            title={theme === THEME_DARK ? '切到浅色主题' : '切到暗色主题'}
            aria-label={theme === THEME_DARK ? '切到浅色主题' : '切到暗色主题'}
          >
            <span className="app-sidebar-text">{theme === THEME_DARK ? '浅色' : '暗色'}</span>
            <span className="app-sidebar-text-hidden" aria-hidden="true">
              ◐
            </span>
          </button>
          <button
            type="button"
            className="button-ghost app-sidebar-action"
            onClick={onOpenHelp}
            title="使用指南"
            aria-label="使用指南"
          >
            <span className="app-sidebar-text">指南</span>
            <span className="app-sidebar-text-hidden" aria-hidden="true">
              ?
            </span>
          </button>
          <button
            type="button"
            className="button-ghost app-sidebar-action app-sidebar-collapse"
            onClick={onToggleCollapse}
            title={collapsed ? '展开侧栏' : '收起侧栏'}
            aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
          >
            {collapsed ? '»' : '«'}
          </button>
        </div>
      </div>
    </aside>
  );
}

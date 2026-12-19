import React, { useEffect, useState } from 'react';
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

  if (iconType === 'commander') {
    return (
      <svg {...commonProps}>
        <rect x="2.5" y="3" width="11" height="10" rx="1.6" />
        <path d="M5 7l2 1.6L5 10.2M8.5 10.2h2.5" />
      </svg>
    );
  }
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
  if (iconType === 'docs') {
    return (
      <svg {...commonProps}>
        <path d="M4 2.8h5.2L12 5.6v7.6H4z" />
        <path d="M9 3v3h3" />
        <path d="M5.8 8.6h4.4M5.8 10.8h3.2" />
      </svg>
    );
  }
  if (iconType === 'tools') {
    return (
      <svg {...commonProps}>
        <path d="M3 4.2h10M3 8h10M3 11.8h10" />
        <circle cx="5.6" cy="4.2" r="1.1" />
        <circle cx="10.4" cy="8" r="1.1" />
        <circle cx="6.8" cy="11.8" r="1.1" />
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

/** 导航项定义：顺序即侧栏顺序；带 children 的是可展开分组，分组本身不对应页面 */
const NAV_ITEM_LIST = [
  { key: 'agent-commander', label: 'Agent 工作台', iconType: 'commander' },
  { key: 'requirements', label: '需求总表', iconType: 'requirements' },
  { key: 'requirement-docs', label: '文档与知识库', iconType: 'docs' },
  {
    key: 'worktree-tools',
    label: 'Worktree 工具',
    iconType: 'tools',
    children: [
      { key: 'codebuddy', label: 'CodeBuddy（旧版）', iconType: 'codebuddy' },
      { key: 'task-records', label: '任务记录', iconType: 'history' },
      { key: 'create', label: '创建 Worktree', iconType: 'create' },
      { key: 'manage', label: 'Worktree 管理', iconType: 'manage' }
    ]
  },
  { key: 'settings', label: '设置', iconType: 'settings' }
];

/** 分组里是否包含当前页签 */
function isTabInGroup(navItem, activeTab) {
  return Boolean(navItem.children) && navItem.children.some((childItem) => childItem.key === activeTab);
}

/**
 * 左侧导航栏：只承载导航与全局开关。
 *
 * - 页签从顶部横排迁到这里，消灭「顶部页签 + 页内状态页签」的双层导航；
 * - 主仓库上下文只在「创建 Worktree / Worktree 管理」两页生效，
 *   因此不在侧栏展示，避免在其他页签上变成无效控件；
 * - 底部承载服务状态、主题切换与使用指南入口。
 */
export function AppSidebar({
  activeTab,
  onTabChange,
  serverReady,
  theme,
  onToggleTheme,
  onOpenHelp,
  collapsed,
  onToggleCollapse,
  waitingGateCount = 0,
  onOpenCommandPalette
}) {
  // 展开中的分组；当前页签落在分组内时自动展开
  const [expandedGroupKey, setExpandedGroupKey] = useState(null);

  useEffect(() => {
    const matchedGroup = NAV_ITEM_LIST.find((navItem) => isTabInGroup(navItem, activeTab));
    if (matchedGroup) setExpandedGroupKey(matchedGroup.key);
  }, [activeTab]);

  return (
    <aside className={collapsed ? 'app-sidebar app-sidebar-collapsed' : 'app-sidebar'}>
      <div
        className={collapsed ? 'app-sidebar-brand app-sidebar-brand-clickable' : 'app-sidebar-brand'}
        onClick={collapsed ? onToggleCollapse : undefined}
        title={collapsed ? '点击展开侧栏' : undefined}
        role={collapsed ? 'button' : undefined}
        tabIndex={collapsed ? 0 : undefined}
        onKeyDown={
          collapsed
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onToggleCollapse();
                }
              }
            : undefined
        }
      >
        <img
          src="/favicon.svg?v=2"
          alt=""
          aria-hidden="true"
          className="app-sidebar-logo"
          width={24}
          height={24}
        />
        <span className="app-sidebar-text app-sidebar-brand-text">Worktree 管理器</span>
      </div>

      {onOpenCommandPalette ? (
        <button
          type="button"
          className="app-sidebar-search-btn"
          onClick={onOpenCommandPalette}
          title="快速搜索需求或切换页面（Ctrl+K）"
          aria-label="快速搜索需求或切换页面（Ctrl+K）"
        >
          <span className="app-nav-item-icon" aria-hidden="true">
            <svg
              viewBox="0 0 16 16"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="7" cy="7" r="4.5" />
              <path d="M10.5 10.5L13.5 13.5" />
            </svg>
          </span>
          <span className="app-sidebar-text app-sidebar-search-label">快搜 / 跳转…</span>
          <kbd className="app-sidebar-text app-sidebar-kbd">Ctrl K</kbd>
        </button>
      ) : null}

      <nav className="app-sidebar-nav" aria-label="主导航">
        {NAV_ITEM_LIST.map((navItem) => {
          if (navItem.children) {
            const isGroupActive = isTabInGroup(navItem, activeTab);
            const isGroupExpanded = expandedGroupKey === navItem.key;
            return (
              <div key={navItem.key} className="app-nav-group">
                <button
                  type="button"
                  className={
                    isGroupActive
                      ? 'app-nav-item app-nav-item-group app-nav-item-group-active'
                      : 'app-nav-item app-nav-item-group'
                  }
                  aria-expanded={isGroupExpanded}
                  title={navItem.label}
                  onClick={() => {
                    if (collapsed) {
                      // 收起状态下先把侧栏展开，再打开分组
                      onToggleCollapse();
                      setExpandedGroupKey(navItem.key);
                      return;
                    }
                    setExpandedGroupKey(isGroupExpanded ? null : navItem.key);
                  }}
                >
                  <span className="app-nav-item-icon">
                    <SidebarIcon iconType={navItem.iconType} />
                  </span>
                  <span className="app-sidebar-text app-nav-item-text">{navItem.label}</span>
                  <span className="app-sidebar-text app-nav-item-chevron" aria-hidden="true">
                    {isGroupExpanded ? '▾' : '▸'}
                  </span>
                </button>
                {isGroupExpanded ? (
                  <div className="app-nav-group-children">
                    {navItem.children.map((childItem) => {
                      const isChildActive = activeTab === childItem.key;
                      return (
                        <button
                          key={childItem.key}
                          type="button"
                          className={
                            isChildActive
                              ? 'app-nav-item app-nav-item-child app-nav-item-active'
                              : 'app-nav-item app-nav-item-child'
                          }
                          aria-current={isChildActive ? 'page' : undefined}
                          title={childItem.label}
                          onClick={() => onTabChange(childItem.key)}
                        >
                          <span className="app-nav-item-icon">
                            <SidebarIcon iconType={childItem.iconType} />
                          </span>
                          <span className="app-sidebar-text app-nav-item-text">{childItem.label}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          }
          const isActive = activeTab === navItem.key;
          const showGateBadge = navItem.key === 'agent-commander' && waitingGateCount > 0;
          return (
            <button
              key={navItem.key}
              type="button"
              className={isActive ? 'app-nav-item app-nav-item-active' : 'app-nav-item'}
              aria-current={isActive ? 'page' : undefined}
              title={
                showGateBadge
                  ? `${navItem.label}（${waitingGateCount} 个 Gate 待你确认）`
                  : navItem.label
              }
              onClick={() => onTabChange(navItem.key)}
            >
              <span className="app-nav-item-icon app-nav-item-icon-rel">
                <SidebarIcon iconType={navItem.iconType} />
                {showGateBadge ? <span className="app-nav-gate-dot" aria-hidden="true" /> : null}
              </span>
              <span className="app-sidebar-text app-nav-item-text">{navItem.label}</span>
              {showGateBadge ? (
                <span
                  className="app-sidebar-text app-nav-gate-badge"
                  title={`${waitingGateCount} 个 Gate 等待确认`}
                >
                  {waitingGateCount}
                </span>
              ) : null}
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
          title={serverReady ? '服务已连接' : '服务未连接'}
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
            <svg
              viewBox="0 0 16 16"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              {collapsed ? (
                <>
                  <path d="M4.5 4l3.5 4-3.5 4" />
                  <path d="M9 4l3.5 4-3.5 4" />
                </>
              ) : (
                <>
                  <path d="M11.5 4L8 8l3.5 4" />
                  <path d="M7 4L3.5 8 7 12" />
                </>
              )}
            </svg>
          </button>
        </div>
      </div>
    </aside>
  );
}

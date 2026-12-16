import React, { useEffect, useMemo, useRef, useState } from 'react';

/**
 * 全局命令与快搜面板（Ctrl+K / Cmd+K）：
 * - 模糊搜索所有活跃需求（需求名、分支名、flowkit ID），选中直达「Agent 工作台」对应需求
 * - 快捷唤起「🤖 需求管家」「+ 表单建需求」、切换各功能页（需求总表、知识库、Worktree 工具、设置）与亮暗主题
 */
export function CommandPalette({
  open,
  requirements,
  theme,
  onClose,
  onSelectRequirement,
  onOpenSteward,
  onOpenCreateForm,
  onNavigateTab,
  onToggleTheme
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    setQuery('');
    setActiveIndex(0);
    const rafId = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [open]);

  const commandList = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = [];

    const reqItems = Array.isArray(requirements) ? requirements : [];
    for (const item of reqItems) {
      const stage = item.lifecycle || item.stageTag || '待开发';
      const searchText = [
        item.requirementName,
        item.branchName,
        item.flowkit?.taskId,
        item.flowkit?.gateLabel,
        stage
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      if (q && !searchText.includes(q)) continue;
      list.push({
        key: `req:${item.id}`,
        group: item.flowkit?.gateWaiting ? '待你确认 Gate' : '需求任务',
        title: item.requirementName || item.id,
        subtitle: `${item.branchName || '未设置分支'}${item.flowkit ? ` · ${item.flowkit.phaseLabel}` : ''}`,
        badge: item.flowkit?.gateWaiting ? `🔔 ${item.flowkit.gateLabel}` : stage,
        badgeTone: item.flowkit?.gateWaiting ? 'warning' : 'neutral',
        run: () => onSelectRequirement(item.id)
      });
    }

    const staticActions = [
      {
        key: 'act:steward',
        group: '快捷操作',
        title: '🤖 打开需求管家（AI 一站式建需求）',
        subtitle: '贴入 TAPD 或需求说明，由管家汇总确认并创建 worktree',
        badge: 'AI 建需求',
        badgeTone: 'accent',
        keywords: '需求管家 ai steward 新建 建需求 tapd',
        run: () => onOpenSteward()
      },
      {
        key: 'act:create-form',
        group: '快捷操作',
        title: '+ 表单新建需求任务',
        subtitle: '使用手工表单填写需求名、分支与关联项目',
        badge: '表单',
        badgeTone: 'neutral',
        keywords: '新建 创建 需求 表单 form',
        run: () => onOpenCreateForm()
      },
      {
        key: 'nav:requirements',
        group: '页面跳转',
        title: '📋 前往需求总表（宽表 / 月份筛选 / 回收站）',
        subtitle: '按时间筛选历史需求、拖拽排序、恢复或彻底删除已删需求',
        badge: '页面',
        badgeTone: 'neutral',
        keywords: '需求总表 需求任务 表格 回收站 排序 筛选',
        run: () => onNavigateTab('requirements')
      },
      {
        key: 'nav:docs',
        group: '页面跳转',
        title: '📚 前往需求文档与知识库',
        subtitle: '查看跨需求知识库（项目画像、环境规则）及全部 flowkit 任务记录',
        badge: '页面',
        badgeTone: 'neutral',
        keywords: '需求文档 知识库 knowledge flowkit docs',
        run: () => onNavigateTab('requirement-docs')
      },
      {
        key: 'nav:create',
        group: '页面跳转',
        title: '➕ 创建 Worktree',
        subtitle: '为单个主仓库创建新分支或已有分支的 worktree',
        badge: '工具',
        badgeTone: 'neutral',
        keywords: '创建 worktree git 分支',
        run: () => onNavigateTab('create')
      },
      {
        key: 'nav:manage',
        group: '页面跳转',
        title: '🌿 Worktree 管理与创建历史',
        subtitle: '查看、清理主仓库下全部 worktree 与历史创建记录',
        badge: '工具',
        badgeTone: 'neutral',
        keywords: 'worktree 管理 列表 历史 清理',
        run: () => onNavigateTab('manage')
      },
      {
        key: 'nav:task-records',
        group: '页面跳转',
        title: '⏱ 任务记录（依赖安装与后台日志）',
        subtitle: '查看历史依赖安装与异步任务执行日志',
        badge: '工具',
        badgeTone: 'neutral',
        keywords: '任务记录 日志 log history',
        run: () => onNavigateTab('task-records')
      },
      {
        key: 'nav:codebuddy',
        group: '页面跳转',
        title: '💬 CodeBuddy（旧版）',
        subtitle: '旧版 CodeBuddy 实例管理页',
        badge: '工具',
        badgeTone: 'neutral',
        keywords: 'codebuddy 旧版',
        run: () => onNavigateTab('codebuddy')
      },
      {
        key: 'nav:settings',
        group: '页面跳转',
        title: '⚙️ 打开设置（目录、Agent CLI 与 flowkit 子角色模型）',
        subtitle: '配置工作区目录、CLI 列表与本机 flowkit 四角色模型覆盖',
        badge: '设置',
        badgeTone: 'neutral',
        keywords: '设置 settings cli 模型 model 目录',
        run: () => onNavigateTab('settings')
      },
      {
        key: 'act:theme',
        group: '快捷操作',
        title: theme === 'dark' ? '☀️ 切换到浅色主题' : '🌙 切换到暗色主题',
        subtitle: '即时切换平台外观配色',
        badge: '外观',
        badgeTone: 'neutral',
        keywords: '主题 浅色 暗色 夜间 theme dark light',
        run: () => onToggleTheme()
      }
    ];

    for (const act of staticActions) {
      if (q && !`${act.title} ${act.subtitle} ${act.keywords}`.toLowerCase().includes(q)) continue;
      list.push(act);
    }

    return list.slice(0, 30);
  }, [query, requirements, theme, onSelectRequirement, onOpenSteward, onOpenCreateForm, onNavigateTab, onToggleTheme]);

  useEffect(() => {
    setActiveIndex((prev) => {
      if (commandList.length === 0) return 0;
      return Math.min(prev, commandList.length - 1);
    });
  }, [commandList.length]);

  if (!open) return null;

  function handleKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (commandList.length > 0) {
        setActiveIndex((prev) => (prev + 1) % commandList.length);
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (commandList.length > 0) {
        setActiveIndex((prev) => (prev - 1 + commandList.length) % commandList.length);
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const target = commandList[activeIndex];
      if (target) {
        onClose();
        target.run();
      }
    }
  }

  return (
    <div className="cmd-palette-overlay" role="presentation" onClick={onClose}>
      <div
        className="cmd-palette-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="全局快速跳转与命令面板"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="cmd-palette-input-row">
          <span className="cmd-palette-search-icon" aria-hidden="true">
            🔍
          </span>
          <input
            ref={inputRef}
            type="text"
            className="cmd-palette-input"
            placeholder="搜索需求名、分支、flowkit ID，或输入页面与快捷操作…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
          />
          <kbd className="cmd-palette-kbd">Esc</kbd>
        </div>

        <div className="cmd-palette-list" role="listbox">
          {commandList.length === 0 ? (
            <div className="cmd-palette-empty">未找到匹配的需求或操作</div>
          ) : (
            commandList.map((item, idx) => {
              const showGroupHead = idx === 0 || commandList[idx - 1].group !== item.group;
              const isActive = idx === activeIndex;
              return (
                <React.Fragment key={item.key}>
                  {showGroupHead ? <div className="cmd-palette-group">{item.group}</div> : null}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    className={
                      isActive ? 'cmd-palette-item cmd-palette-item-active' : 'cmd-palette-item'
                    }
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      onClose();
                      item.run();
                    }}
                  >
                    <div className="cmd-palette-item-main">
                      <span className="cmd-palette-item-title">{item.title}</span>
                      {item.subtitle ? (
                        <span className="cmd-palette-item-sub">{item.subtitle}</span>
                      ) : null}
                    </div>
                    {item.badge ? (
                      <span
                        className={
                          item.badgeTone === 'warning'
                            ? 'agent-badge agent-badge-warning'
                            : item.badgeTone === 'accent'
                              ? 'agent-badge agent-badge-accent'
                              : 'agent-badge'
                        }
                      >
                        {item.badge}
                      </span>
                    ) : null}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="cmd-palette-footer">
          <span>↑↓ 选择</span>
          <span>Enter 确认</span>
          <span>Ctrl+K 打开/关闭</span>
        </div>
      </div>
    </div>
  );
}

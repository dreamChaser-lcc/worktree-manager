import React, { useEffect, useRef, useState } from 'react';

const LIFECYCLE_OPTION_LIST = ['待开发', '开发中', '测试中', '已发布'];

const STAGE_CLASS_MAP = {
  待开发: 'stage-tag-wait',
  开发中: 'stage-tag-dev',
  测试中: 'stage-tag-test',
  已发布: 'stage-tag-published'
};

/** 生命周期下拉：fixed 定位浮层（不受表格滚动容器裁剪），点击外部关闭 */
function LifecycleMenu({ anchorRect, currentLifecycle, onSelect, onClose }) {
  const menuReference = useRef(null);
  const [menuStyle, setMenuStyle] = useState(null);

  useEffect(() => {
    // 4 项 × 约 30px + 上下内边距 ≈ 136
    const menuHeight = 136;
    const menuWidth = 126;
    let top = anchorRect.bottom + 4;
    if (top + menuHeight > window.innerHeight - 8) {
      top = anchorRect.top - menuHeight - 4;
    }
    setMenuStyle({
      top: Math.max(8, top),
      left: Math.min(Math.max(8, anchorRect.left), window.innerWidth - menuWidth - 8)
    });
    function handleDocumentMouseDown(mouseEvent) {
      if (menuReference.current && !menuReference.current.contains(mouseEvent.target)) {
        onClose();
      }
    }
    document.addEventListener('mousedown', handleDocumentMouseDown);
    return () => document.removeEventListener('mousedown', handleDocumentMouseDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!menuStyle) {
    return null;
  }

  return (
    <div
      ref={menuReference}
      className="stage-tag-menu"
      style={{ position: 'fixed', top: menuStyle.top, left: menuStyle.left, zIndex: 60 }}
      onClick={(e) => e.stopPropagation()}
    >
      {LIFECYCLE_OPTION_LIST.map((optionItem) => (
        <button
          key={optionItem}
          type="button"
          className={[
            'stage-tag-menu-item',
            currentLifecycle === optionItem ? 'stage-tag-menu-item-active' : ''
          ]
            .filter(Boolean)
            .join(' ')}
          onClick={(clickEvent) => {
            clickEvent.stopPropagation();
            onSelect(optionItem);
          }}
        >
          {optionItem}
        </button>
      ))}
    </div>
  );
}

/**
 * 生命周期标签：直接挂在任务主行或工作台需求卡片里，点击弹出状态菜单。
 *
 * 原先这段渲染在独立的「操作行」<tr> 里，每条任务因此固定多占一整行；
 * 提到主行后状态一眼可见，行数从 3 降到 1。
 */
export function TaskLifecycleTag({
  currentLifecycle,
  onSelectLifecycle,
  disabled = false,
  className = '',
  triggerClassName = ''
}) {
  const [lifecycleAnchorRect, setLifecycleAnchorRect] = useState(null);
  const lifecycleText = currentLifecycle || '待开发';
  const stageTagClass = triggerClassName
    ? [triggerClassName, className].filter(Boolean).join(' ')
    : ['stage-tag', STAGE_CLASS_MAP[lifecycleText] || 'stage-tag-wait', className]
        .filter(Boolean)
        .join(' ');

  return (
    <>
      <button
        type="button"
        className={stageTagClass}
        disabled={disabled}
        title="点击切换需求状态"
        aria-label={`生命周期：${lifecycleText}，点击切换`}
        onClick={(clickEvent) => {
          clickEvent.stopPropagation();
          if (disabled) return;
          setLifecycleAnchorRect(clickEvent.currentTarget.getBoundingClientRect());
        }}
      >
        {lifecycleText}
      </button>
      {lifecycleAnchorRect ? (
        <LifecycleMenu
          anchorRect={lifecycleAnchorRect}
          currentLifecycle={lifecycleText}
          onSelect={(nextLifecycle) => {
            setLifecycleAnchorRect(null);
            if (nextLifecycle !== lifecycleText) {
              onSelectLifecycle(nextLifecycle);
            }
          }}
          onClose={() => setLifecycleAnchorRect(null)}
        />
      ) : null}
    </>
  );
}

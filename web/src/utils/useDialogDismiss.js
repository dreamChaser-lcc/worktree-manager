import { useEffect } from 'react';

/**
 * 弹层通用行为：Esc 关闭 + 打开期间锁住页面滚动。
 *
 * 只收敛「所有弹层都必须一致」的两件事；焦点陷阱与初始焦点各弹层差异较大，
 * 由弹层自己处理，不在这里统一。
 */
export function useDialogDismiss(onClose, isVisible = true) {
  useEffect(() => {
    if (!isVisible) {
      return undefined;
    }
    const handleKeyDown = (keyboardEvent) => {
      if (keyboardEvent.key !== 'Escape') {
        return;
      }
      keyboardEvent.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose, isVisible]);
}

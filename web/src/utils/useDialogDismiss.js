import { useEffect } from 'react';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * 弹层通用行为：Esc 关闭 + 打开期间锁住页面滚动 + Tab 焦点不逃出弹层。
 *
 * 焦点陷阱按「事件源最近的 aria-modal 容器」定位，因此弹层里再套一个确认框时，
 * Tab 只在最内层循环，不会跳回外层。
 */
export function useDialogDismiss(onClose, isVisible = true) {
  useEffect(() => {
    if (!isVisible) {
      return undefined;
    }

    const handleKeyDown = (keyboardEvent) => {
      if (keyboardEvent.key === 'Escape') {
        keyboardEvent.stopPropagation();
        onClose();
        return;
      }
      if (keyboardEvent.key !== 'Tab' || !(keyboardEvent.target instanceof Element)) {
        return;
      }
      const dialogElement = keyboardEvent.target.closest('[role="dialog"][aria-modal="true"]');
      if (!dialogElement) {
        return;
      }
      const focusableList = Array.from(dialogElement.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
        (element) => element.offsetParent !== null || element === dialogElement
      );
      if (focusableList.length === 0) {
        return;
      }
      const firstElement = focusableList[0];
      const lastElement = focusableList[focusableList.length - 1];
      if (keyboardEvent.shiftKey && document.activeElement === firstElement) {
        keyboardEvent.preventDefault();
        lastElement.focus();
      } else if (!keyboardEvent.shiftKey && document.activeElement === lastElement) {
        keyboardEvent.preventDefault();
        firstElement.focus();
      }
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

/**
 * 全局右上角悬浮通知总线（不占用页面 DOM 流）：
 * - success / info / warning 默认 3000ms 自动关闭（支持悬停暂停与手动关闭）
 * - error 默认不自动关闭（duration = 0），需手动点 × 关闭，并附带一键复制按钮
 */
const DEFAULT_SUCCESS_DURATION_MS = 3000;
const MAX_VISIBLE_TOASTS = 5;

let toastSequence = 0;
let toastList = [];
const listenerSet = new Set();

function emitChange() {
  const snapshot = [...toastList];
  for (const listener of listenerSet) {
    listener(snapshot);
  }
}

export function subscribeToasts(listener) {
  listenerSet.add(listener);
  listener([...toastList]);
  return () => {
    listenerSet.delete(listener);
  };
}

export function dismissToast(id) {
  const nextList = toastList.filter((item) => item.id !== id);
  if (nextList.length === toastList.length) return;
  toastList = nextList;
  emitChange();
}

export function clearAllToasts() {
  if (toastList.length === 0) return;
  toastList = [];
  emitChange();
}

/**
 * 推送一条全局通知。
 * @param {'success'|'error'|'warning'|'info'} type
 * @param {string} message
 * @param {{ duration?: number }} [options]
 */
export function pushToast(type, message, options = {}) {
  const text = String(message || '').trim();
  if (!text) return null;

  const normalizedType = ['success', 'error', 'warning', 'info'].includes(type) ? type : 'info';
  const duration =
    typeof options.duration === 'number'
      ? options.duration
      : normalizedType === 'error'
        ? 0
        : DEFAULT_SUCCESS_DURATION_MS;

  // 相同类型和文案的通知已存在时刷新它，避免轮询或连点刷屏
  const existingIndex = toastList.findIndex(
    (item) => item.type === normalizedType && item.message === text
  );
  if (existingIndex >= 0) {
    const existingItem = toastList[existingIndex];
    const refreshed = {
      ...existingItem,
      duration,
      updatedAt: Date.now()
    };
    toastList = [
      ...toastList.slice(0, existingIndex),
      ...toastList.slice(existingIndex + 1),
      refreshed
    ];
    emitChange();
    return refreshed.id;
  }

  toastSequence += 1;
  const nextItem = {
    id: `toast-${toastSequence}`,
    type: normalizedType,
    message: text,
    duration,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  let nextList = [...toastList, nextItem];
  // 超出最大显示数时优先淘汰最早的非报错通知
  while (nextList.length > MAX_VISIBLE_TOASTS) {
    const nonErrorIdx = nextList.findIndex((item) => item.type !== 'error');
    if (nonErrorIdx >= 0) {
      nextList.splice(nonErrorIdx, 1);
    } else {
      nextList.shift();
    }
  }
  toastList = nextList;
  emitChange();
  return nextItem.id;
}

export const toast = {
  success: (message, options) => pushToast('success', message, options),
  error: (message, options) => pushToast('error', message, { duration: 0, ...options }),
  warning: (message, options) => pushToast('warning', message, options),
  info: (message, options) => pushToast('info', message, options),
  dismiss: dismissToast,
  clear: clearAllToasts
};

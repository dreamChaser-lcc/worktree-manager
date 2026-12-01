/**
 * 时间戳（毫秒，可能是浮点）→ 相对时间文案。
 * 会话列表用它区分「刚聊过的」和「很久以前的测试会话」，避免只能靠消息数猜。
 */
export function formatRelativeTime(timestampValue) {
  const milliseconds = Number(timestampValue);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
    return '';
  }
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - milliseconds) / 1000));
  if (elapsedSeconds < 60) {
    return '刚刚';
  }
  if (elapsedSeconds < 3600) {
    return `${Math.floor(elapsedSeconds / 60)} 分钟前`;
  }
  if (elapsedSeconds < 86400) {
    return `${Math.floor(elapsedSeconds / 3600)} 小时前`;
  }
  return `${Math.floor(elapsedSeconds / 86400)} 天前`;
}

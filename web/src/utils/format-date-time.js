/**
 * 时间文案统一走 Intl，避免各处手写字符串拼接导致格式漂移。
 *
 * 后端给的是 ISO 字符串（可能带 Z 或毫秒），这里统一转成本地时区的
 * 「YYYY/MM/DD HH:mm」，秒级差异对列表扫描没有意义，故不展示秒。
 */
const DATE_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

/** ISO 时间字符串 → 本地「YYYY/MM/DD HH:mm」；无效输入返回占位符 */
export function formatDateTimeText(isoText) {
  if (!isoText) {
    return '—';
  }
  const parsedDate = new Date(isoText);
  if (Number.isNaN(parsedDate.getTime())) {
    return '—';
  }
  return DATE_TIME_FORMATTER.format(parsedDate);
}

/** ISO 时间字符串 → 完整本地时间（hover 提示用，含秒） */
export function formatFullDateTimeText(isoText) {
  if (!isoText) {
    return '';
  }
  const parsedDate = new Date(isoText);
  if (Number.isNaN(parsedDate.getTime())) {
    return '';
  }
  return parsedDate.toLocaleString('zh-CN', { hour12: false });
}

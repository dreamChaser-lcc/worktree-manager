/**
 * 主题管理：light / dark 双主题，默认跟随系统。
 *
 * - 偏好写 localStorage（键 worktreeTheme），只存用户手动选择过的值；
 * - 未选择过时跟随 prefers-color-scheme，系统切换会实时生效；
 * - 主题落到 <html data-theme="...">，由 tokens.css 的变量集接管。
 */
const THEME_STORAGE_KEY = 'worktreeTheme';

export const THEME_LIGHT = 'light';
export const THEME_DARK = 'dark';

/** 读用户手动选择过的主题，未选择或数据异常返回 null */
export function readStoredTheme() {
  try {
    const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (storedTheme === THEME_LIGHT || storedTheme === THEME_DARK) {
      return storedTheme;
    }
  } catch {
    // 存储不可用时按未选择处理
  }
  return null;
}

/** 系统当前是否倾向暗色 */
export function isSystemDarkMode() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

/** 首屏主题：用户选择优先，其次跟随系统 */
export function resolveInitialTheme() {
  const storedTheme = readStoredTheme();
  if (storedTheme) {
    return storedTheme;
  }
  return isSystemDarkMode() ? THEME_DARK : THEME_LIGHT;
}

/** 把主题写到根节点，tokens.css 据此切换变量集 */
export function applyThemeToDocument(theme) {
  document.documentElement.setAttribute('data-theme', theme);
}

/** 记住用户的手动选择 */
export function persistThemePreference(theme) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // 存储不可用时本次会话仍然生效
  }
}

/** 监听系统主题变化；用户已手动选择时回调不会触发 */
export function subscribeSystemThemeChange(onThemeChange) {
  if (!window.matchMedia) {
    return () => {};
  }
  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const handleChange = (mediaEvent) => {
    if (readStoredTheme()) {
      return;
    }
    onThemeChange(mediaEvent.matches ? THEME_DARK : THEME_LIGHT);
  };
  mediaQuery.addEventListener('change', handleChange);
  return () => mediaQuery.removeEventListener('change', handleChange);
}

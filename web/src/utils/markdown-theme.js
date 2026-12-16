const STORAGE_KEY = 'wtm_markdown_theme_v1';

export const MARKDOWN_THEME_OPTIONS = [
  { value: 'modern', label: '现代清透' },
  { value: 'warm', label: '暖纸护眼' },
  { value: 'github', label: 'GitHub 经典' }
];

const VALID_THEME_SET = new Set(MARKDOWN_THEME_OPTIONS.map((item) => item.value));
const listeners = new Set();

export function readMarkdownTheme() {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved && VALID_THEME_SET.has(saved)) return saved;
  } catch {
    // ignore
  }
  return 'modern';
}

export function setMarkdownTheme(nextTheme) {
  const normalized = VALID_THEME_SET.has(nextTheme) ? nextTheme : 'modern';
  try {
    window.localStorage.setItem(STORAGE_KEY, normalized);
  } catch {
    // ignore
  }
  for (const fn of listeners) {
    fn(normalized);
  }
  return normalized;
}

export function subscribeMarkdownTheme(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

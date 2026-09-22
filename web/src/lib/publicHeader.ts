import type { Language, ThemeMode } from '../store';

export const PUBLIC_THEME_ORDER: ThemeMode[] = ['system', 'light', 'dark'];

export function nextThemeMode(current: ThemeMode): ThemeMode {
  const index = PUBLIC_THEME_ORDER.indexOf(current);
  return PUBLIC_THEME_ORDER[(index + 1) % PUBLIC_THEME_ORDER.length];
}

export function nextLanguage(current: Language): Language {
  return current === 'zh-CN' ? 'en-US' : 'zh-CN';
}

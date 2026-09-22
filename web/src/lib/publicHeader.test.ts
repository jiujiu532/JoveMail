import { describe, expect, it } from 'vitest';

import { nextLanguage, nextThemeMode, PUBLIC_THEME_ORDER } from './publicHeader';

describe('public header helpers', () => {
  it('cycles theme system → light → dark → system', () => {
    expect(PUBLIC_THEME_ORDER).toEqual(['system', 'light', 'dark']);
    expect(nextThemeMode('system')).toBe('light');
    expect(nextThemeMode('light')).toBe('dark');
    expect(nextThemeMode('dark')).toBe('system');
  });

  it('toggles language between zh-CN and en-US', () => {
    expect(nextLanguage('zh-CN')).toBe('en-US');
    expect(nextLanguage('en-US')).toBe('zh-CN');
  });
});

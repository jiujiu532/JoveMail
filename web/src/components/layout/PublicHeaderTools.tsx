import { Languages, Monitor, Moon, Sun } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { nextLanguage, nextThemeMode } from '../../lib/publicHeader';
import { animateThemeSwitch } from '../../lib/theme';
import { useText } from '../../locales';
import type { ThemeMode } from '../../store';
import { useAppStore } from '../../store';

const THEME_ICONS: Record<ThemeMode, typeof Sun> = {
  system: Monitor,
  light: Sun,
  dark: Moon
};

type PublicHeaderToolsProps = {
  tone?: 'public' | 'console';
};

export function PublicHeaderTools({ tone = 'public' }: PublicHeaderToolsProps) {
  const { theme, setTheme, language, setLanguage } = useAppStore(
    useShallow((s) => ({
      theme: s.theme,
      setTheme: s.setTheme,
      language: s.language,
      setLanguage: s.setLanguage
    }))
  );
  const text = useText();
  const themeLabels: Record<ThemeMode, string> = {
    system: text.settings.system,
    light: text.settings.light,
    dark: text.settings.dark
  };
  const ThemeIcon = THEME_ICONS[theme];
  const themeLabel = themeLabels[theme];
  const languageLabel = language === 'zh-CN' ? text.settings.zhCN : text.settings.enUS;
  const buttonClass = tone === 'console' ? 'header-settings-btn' : 'landing-nav-link landing-nav-icon';
  const wrapClass = tone === 'console' ? 'header-tools' : 'landing-header-tools';

  return (
    <div className={wrapClass} role="group" aria-label={text.settings.aria}>
      <button
        type="button"
        className={buttonClass}
        title={themeLabel}
        aria-label={`${text.settings.theme}: ${themeLabel}`}
        onClick={(event) => animateThemeSwitch(event, nextThemeMode(theme), setTheme)}
      >
        <ThemeIcon size={16} />
      </button>
      <button
        type="button"
        className={buttonClass}
        title={languageLabel}
        aria-label={`${text.settings.language}: ${languageLabel}`}
        onClick={() => setLanguage(nextLanguage(language))}
      >
        <Languages size={16} />
      </button>
    </div>
  );
}

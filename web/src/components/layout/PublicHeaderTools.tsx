import { useEffect, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Languages, Moon, Sun } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { nextLanguage } from '../../lib/publicHeader';
import { animateThemeSwitch, resolveTheme } from '../../lib/theme';
import { useText } from '../../locales';
import type { ThemeMode } from '../../store';
import { useAppStore } from '../../store';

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
  const shouldReduceMotion = Boolean(useReducedMotion());
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() => resolveTheme(theme));

  // 跟随 system 时监听操作系统配色变化，确保太阳/月亮图标与实际主题保持同步
  useEffect(() => {
    setResolvedTheme(resolveTheme(theme));
    if (theme !== 'system' || typeof window === 'undefined' || !window.matchMedia) return undefined;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setResolvedTheme(media.matches ? 'dark' : 'light');
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [theme]);

  const targetTheme: ThemeMode = resolvedTheme === 'dark' ? 'light' : 'dark';
  const themeLabel = resolvedTheme === 'dark' ? text.settings.dark : text.settings.light;
  const nextThemeLabel = targetTheme === 'dark' ? text.settings.dark : text.settings.light;
  const languageLabel = language === 'zh-CN' ? text.settings.zhCN : text.settings.enUS;
  const buttonClass = tone === 'console' ? 'header-settings-btn' : 'landing-nav-link landing-nav-icon';
  const wrapClass = tone === 'console' ? 'header-tools' : 'landing-header-tools';
  const iconSize = tone === 'console' ? 17 : 16;

  return (
    <div className={wrapClass} role="group" aria-label={text.settings.aria}>
      <button
        type="button"
        className={`${buttonClass} header-theme-toggle`}
        title={`${text.settings.theme}: ${themeLabel} → ${nextThemeLabel}`}
        aria-label={`${text.settings.theme}: ${themeLabel}`}
        onClick={(event) => animateThemeSwitch(event, targetTheme, setTheme)}
      >
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={resolvedTheme}
            className="header-theme-icon"
            initial={shouldReduceMotion ? false : { rotate: -70, scale: 0.72, opacity: 0 }}
            animate={{ rotate: 0, scale: 1, opacity: 1 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { rotate: 70, scale: 0.72, opacity: 0 }}
            transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.18, ease: [0.4, 0, 0.2, 1] }}
          >
            {resolvedTheme === 'dark' ? <Moon size={iconSize} /> : <Sun size={iconSize} />}
          </motion.span>
        </AnimatePresence>
      </button>
      <button
        type="button"
        className={buttonClass}
        title={languageLabel}
        aria-label={`${text.settings.language}: ${languageLabel}`}
        onClick={() => setLanguage(nextLanguage(language))}
      >
        <Languages size={iconSize} />
      </button>
    </div>
  );
}

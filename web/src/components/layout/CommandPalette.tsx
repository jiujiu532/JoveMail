import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  CornerDownLeft,
  Keyboard,
  Languages,
  Monitor,
  Moon,
  PanelLeft,
  Search,
  SearchX,
  Sun,
  X,
  type LucideIcon
} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { User } from '../../api';
import { mailPlaneNavFlags, useMailPlanes } from '../../hooks/useMailPlanes';
import { isMobileNavigationViewport } from '../../lib/navigationBreakpoint';
import { nextLanguage } from '../../lib/publicHeader';
import { normalizePathname, pageToStandardPath } from '../../lib/routeCatalog';
import { getAppRouterBridge } from '../../lib/routerBridge';
import { animateThemeSwitch } from '../../lib/theme';
import { useText } from '../../locales';
import enUS from '../../locales/en-US';
import zhCN from '../../locales/zh-CN';
import { useAppStore } from '../../store';
import { canonicalNavPath, getCommandPaletteEntries } from './navArchitecture';

export type CommandPaletteProps = {
  open: boolean;
  onClose: () => void;
  user: User;
  activeRoutePath?: string;
  onOpenShortcuts: () => void;
};

type CommandEntry = {
  id: string;
  group: string;
  label: string;
  subLabel?: string;
  badge?: string;
  shortcut?: string;
  icon: LucideIcon;
  searchText: string;
  onSelect: () => void;
};

type CommandGroup = {
  title: string;
  items: CommandEntry[];
};

function matchesQuery(searchText: string, tokens: string[]) {
  if (tokens.length === 0) return true;
  return tokens.every((token) => searchText.includes(token));
}

function currentRoutePathname(): string {
  if (typeof window === 'undefined') return '/';
  const bridge = getAppRouterBridge();
  return normalizePathname(bridge ? bridge.history.location.pathname : window.location.pathname);
}

export function CommandPalette({ open, onClose, user, activeRoutePath, onOpenShortcuts }: CommandPaletteProps) {
  const {
    page,
    navigatePath,
    theme,
    setTheme,
    language,
    setLanguage,
    toggleSidebar,
    toggleMobileSidebar,
    closeMobileSidebar
  } = useAppStore(
    useShallow((s) => ({
      page: s.page,
      navigatePath: s.navigatePath,
      theme: s.theme,
      setTheme: s.setTheme,
      language: s.language,
      setLanguage: s.setLanguage,
      toggleSidebar: s.toggleSidebar,
      toggleMobileSidebar: s.toggleMobileSidebar,
      closeMobileSidebar: s.closeMobileSidebar
    }))
  );
  const text = useText();
  const shouldReduceMotion = Boolean(useReducedMotion());
  const mailPlanes = useMailPlanes();
  const planeFlags = mailPlaneNavFlags(mailPlanes.data);
  const resolvedActivePath = canonicalNavPath(activeRoutePath ?? pageToStandardPath(page));

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // 每次打开时重置搜索词与选中索引，并自动聚焦输入框
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  // 弹窗打开时监听全局 Esc 关闭
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  // 动态构建当前用户可访问的页面导航与快捷操作条目
  const allEntries = useMemo<CommandEntry[]>(() => {
    const entries: CommandEntry[] = [];
    if (!open) return entries;

    // 导航新名称、规范路径与原页面标题均可跨语言检索，权限和入口开关与侧栏共用。
    const alternate = language === 'zh-CN' ? enUS : zhCN;
    const translated = new Map(
      getCommandPaletteEntries(user, alternate, planeFlags).map((item) => [item.path, item])
    );
    for (const item of getCommandPaletteEntries(user, text, planeFlags)) {
      const other = translated.get(item.path);
      const isExactLegacyPage = pageToStandardPath(item.page) === item.path;
      const entryId = isExactLegacyPage ? `page:${item.page}` : `path:${item.path}`;
      entries.push({
        id: entryId,
        group: item.groupTitle,
        label: item.label,
        subLabel: item.hubLabel,
        badge: resolvedActivePath === item.path ? text.commandPalette.currentTag : undefined,
        icon: item.icon,
        searchText: [
          item.path,
          item.code,
          isExactLegacyPage ? item.page : undefined,
          isExactLegacyPage ? zhCN.page[item.page] : undefined,
          isExactLegacyPage ? enUS.page[item.page] : undefined,
          item.label, item.groupTitle, item.hubLabel,
          other?.label, other?.groupTitle, other?.hubLabel
        ].filter(Boolean).join(' ').toLowerCase(),
        onSelect: () => {
          const targetPath = item.path;
          const alreadyAtTarget = resolvedActivePath === targetPath && currentRoutePathname() === targetPath;
          if (!alreadyAtTarget) {
            const moved = navigatePath(targetPath, { fallbackPage: item.page });
            if (!moved || currentRoutePathname() !== targetPath) {
              return;
            }
          }
          if (isMobileNavigationViewport()) closeMobileSidebar();
          onClose();
        }
      });
    }

    const actionsGroup = text.commandPalette.actionsGroup;
    entries.push(
      {
        id: 'action:theme-light',
        group: actionsGroup,
        label: text.commandPalette.actionLightTheme,
        badge: theme === 'light' ? text.commandPalette.currentTag : undefined,
        icon: Sun,
        searchText: `${text.commandPalette.actionLightTheme} light theme 浅色 亮色 主题 ${actionsGroup}`.toLowerCase(),
        onSelect: () => {
          animateThemeSwitch(null, 'light', setTheme);
          onClose();
        }
      },
      {
        id: 'action:theme-dark',
        group: actionsGroup,
        label: text.commandPalette.actionDarkTheme,
        badge: theme === 'dark' ? text.commandPalette.currentTag : undefined,
        icon: Moon,
        searchText: `${text.commandPalette.actionDarkTheme} dark theme 深色 暗色 暗黑 主题 ${actionsGroup}`.toLowerCase(),
        onSelect: () => {
          animateThemeSwitch(null, 'dark', setTheme);
          onClose();
        }
      },
      {
        id: 'action:theme-system',
        group: actionsGroup,
        label: text.commandPalette.actionSystemTheme,
        badge: theme === 'system' ? text.commandPalette.currentTag : undefined,
        icon: Monitor,
        searchText: `${text.commandPalette.actionSystemTheme} system auto theme 跟随系统 自动 主题 ${actionsGroup}`.toLowerCase(),
        onSelect: () => {
          animateThemeSwitch(null, 'system', setTheme);
          onClose();
        }
      },
      {
        id: 'action:language',
        group: actionsGroup,
        label: text.commandPalette.actionToggleLanguage,
        subLabel: language === 'zh-CN' ? '简体中文 → English' : 'English → 简体中文',
        icon: Languages,
        searchText: `${text.commandPalette.actionToggleLanguage} language lang i18n 中文 english 切换语言 ${actionsGroup}`.toLowerCase(),
        onSelect: () => {
          setLanguage(nextLanguage(language));
          onClose();
        }
      },
      {
        id: 'action:sidebar',
        group: actionsGroup,
        label: text.commandPalette.actionToggleSidebar,
        shortcut: '[',
        icon: PanelLeft,
        searchText: `${text.commandPalette.actionToggleSidebar} sidebar nav collapse expand 侧边栏 折叠 展开 ${actionsGroup}`.toLowerCase(),
        onSelect: () => {
          if (isMobileNavigationViewport()) {
            toggleMobileSidebar();
          } else {
            toggleSidebar();
          }
          onClose();
        }
      },
      {
        id: 'action:shortcuts',
        group: actionsGroup,
        label: text.commandPalette.actionOpenShortcuts,
        shortcut: '?',
        icon: Keyboard,
        searchText: `${text.commandPalette.actionOpenShortcuts} shortcuts help keyboard 快捷键 帮助 ${actionsGroup}`.toLowerCase(),
        onSelect: () => {
          onClose();
          onOpenShortcuts();
        }
      }
    );

    return entries;
  }, [
    closeMobileSidebar,
    language,
    onClose,
    onOpenShortcuts,
    open,
    planeFlags,
    resolvedActivePath,
    setLanguage,
    navigatePath,
    setTheme,
    text,
    theme,
    toggleMobileSidebar,
    toggleSidebar,
    user
  ]);

  const filteredEntries = useMemo(() => {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    return allEntries.filter((entry) => matchesQuery(entry.searchText, tokens));
  }, [allEntries, query]);

  const groupedEntries = useMemo<CommandGroup[]>(() => {
    const map = new Map<string, CommandEntry[]>();
    for (const entry of filteredEntries) {
      const existing = map.get(entry.group);
      if (existing) {
        existing.push(entry);
      } else {
        map.set(entry.group, [entry]);
      }
    }
    return Array.from(map.entries()).map(([title, items]) => ({ title, items }));
  }, [filteredEntries]);

  // 过滤结果变化时重置高亮项到第一项
  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  // 保持当前高亮项滚入可视区域
  useEffect(() => {
    if (!open) return;
    const activeEl = itemRefs.current[activeIndex];
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, open, filteredEntries.length]);

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const total = filteredEntries.length;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (total === 0) return;
      setActiveIndex((prev) => (prev + 1) % total);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (total === 0) return;
      setActiveIndex((prev) => (prev - 1 + total) % total);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      if (total > 0) setActiveIndex(0);
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      if (total > 0) setActiveIndex(total - 1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const target = filteredEntries[activeIndex];
      if (target) target.onSelect();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };

  if (typeof document === 'undefined') return null;

  const activeEntry = filteredEntries[activeIndex];
  itemRefs.current = [];
  let runningIndex = 0;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          className="cmdk-backdrop"
          initial={shouldReduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.16, ease: [0.4, 0, 0.2, 1] }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
        >
          <motion.div
            className="cmdk-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={text.commandPalette.dialogLabel}
            initial={shouldReduceMotion ? false : { opacity: 0, y: -10, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }}
            transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className="cmdk-search">
              <Search size={16} className="cmdk-search-icon" aria-hidden="true" />
              <input
                ref={inputRef}
                type="text"
                className="cmdk-input"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder={text.commandPalette.searchPlaceholder}
                aria-label={text.commandPalette.searchPlaceholder}
                role="combobox"
                aria-expanded="true"
                aria-controls="cmdk-listbox"
                aria-activedescendant={activeEntry ? `cmdk-item-${activeEntry.id}` : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              {query ? (
                <button
                  type="button"
                  className="cmdk-clear-btn"
                  aria-label={text.common.clear}
                  onClick={() => {
                    setQuery('');
                    inputRef.current?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              ) : (
                <kbd className="cmdk-kbd">Esc</kbd>
              )}
            </div>

            <div className="cmdk-list" id="cmdk-listbox" role="listbox" aria-label={text.commandPalette.dialogLabel}>
              {groupedEntries.length === 0 ? (
                <div className="cmdk-empty" role="status" aria-live="polite">
                  <span className="cmdk-empty-badge" aria-hidden="true">
                    <SearchX size={18} strokeWidth={1.65} />
                  </span>
                  <p className="cmdk-empty-title">{text.commandPalette.empty}</p>
                </div>
              ) : (
                groupedEntries.map((group) => (
                  <div className="cmdk-group" key={group.title} role="group" aria-label={group.title}>
                    <div className="cmdk-group-title">{group.title}</div>
                    <div className="cmdk-group-items">
                      {group.items.map((entry) => {
                        const index = runningIndex;
                        runningIndex += 1;
                        const Icon = entry.icon;
                        const isActive = index === activeIndex;
                        return (
                          <button
                            key={entry.id}
                            id={`cmdk-item-${entry.id}`}
                            ref={(el) => {
                              itemRefs.current[index] = el;
                            }}
                            type="button"
                            role="option"
                            aria-selected={isActive}
                            className={`cmdk-item ${isActive ? 'cmdk-item-active' : ''}`}
                            onMouseEnter={() => setActiveIndex(index)}
                            onClick={entry.onSelect}
                          >
                            <span className="cmdk-item-icon" aria-hidden="true">
                              <Icon size={15} />
                            </span>
                            <span className="cmdk-item-copy">
                              <span className="cmdk-item-label">{entry.label}</span>
                              {entry.subLabel && <span className="cmdk-item-sub">{entry.subLabel}</span>}
                            </span>
                            <span className="cmdk-item-meta">
                              {entry.badge && <span className="cmdk-item-badge">{entry.badge}</span>}
                              {entry.shortcut && <kbd className="cmdk-kbd">{entry.shortcut}</kbd>}
                              {isActive && <CornerDownLeft size={13} className="cmdk-item-enter" aria-hidden="true" />}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="cmdk-footer" aria-hidden="true">
              <span className="cmdk-hint">
                <kbd className="cmdk-kbd">↑</kbd>
                <kbd className="cmdk-kbd">↓</kbd>
                <span>{text.commandPalette.hintNavigate}</span>
              </span>
              <span className="cmdk-hint">
                <kbd className="cmdk-kbd">↵</kbd>
                <span>{text.commandPalette.hintConfirm}</span>
              </span>
              <span className="cmdk-hint">
                <kbd className="cmdk-kbd">Esc</kbd>
                <span>{text.commandPalette.hintClose}</span>
              </span>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}

import type { MouseEvent } from 'react';
import { List } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';

export type ApiDocsTocItem = {
  id: string;
  title: string;
  children?: Array<{ id: string; title: string }>;
};

const ARTICLE_TOC_ITEMS: ApiDocsTocItem[] = [
  { id: 'quickstart', title: '快速开始' },
  { id: 'concepts', title: '核心概念' },
  {
    id: 'scenario-verification-code',
    title: '场景：接收注册验证码',
    children: [
      { id: 'scenario-verification-code-domains', title: '查域名' },
      { id: 'scenario-verification-code-generate', title: '生成邮箱' },
      { id: 'scenario-verification-code-poll', title: '轮询未读' }
    ]
  },
  { id: 'scenario-bulk-mailbox', title: '场景：批量创建测试邮箱' },
  { id: 'scenario-remote-mailbox', title: '场景：接入已有 Gmail/Outlook' },
  { id: 'scenario-share', title: '场景：把邮箱分享给同事' },
  { id: 'reference', title: '接口速查' },
  { id: 'errors', title: '错误码与排查' }
];

const TRY_IT_TOC_ITEM: ApiDocsTocItem = { id: 'try-it', title: '试调工作台' };

export function buildApiDocsTocItems(includeTryIt: boolean): ApiDocsTocItem[] {
  if (!includeTryIt) return ARTICLE_TOC_ITEMS;
  return [ARTICLE_TOC_ITEMS[0], ARTICLE_TOC_ITEMS[1], TRY_IT_TOC_ITEM, ...ARTICLE_TOC_ITEMS.slice(2)];
}

export function buildApiDocsSpyIds(includeTryIt: boolean): string[] {
  return buildApiDocsTocItems(includeTryIt).map((item) => item.id);
}

type ApiDocsTocProps = {
  items: ApiDocsTocItem[];
  activeId: string;
  mobileOpen: boolean;
  onToggleMobile: () => void;
  onNavigate?: () => void;
  hrefForId?: (id: string) => string;
  label?: string;
};

function defaultHrefForId(id: string) {
  return `#${id}`;
}

function handleTocLinkClick(
  event: MouseEvent<HTMLAnchorElement>,
  id: string,
  href: string,
  onNavigate?: () => void
) {
  // `#quickstart` 会覆盖控制台 `#/api-docs`，公共页请传 `/docs#id` 或 `/faq#id`。
  if (href.startsWith('#') && !href.startsWith('#/')) {
    event.preventDefault();
    document.getElementById(id)?.scrollIntoView();
  }
  onNavigate?.();
}

export function ApiDocsToc({
  items,
  activeId,
  mobileOpen,
  onToggleMobile,
  onNavigate,
  hrefForId = defaultHrefForId,
  label = '目录'
}: ApiDocsTocProps) {
  return (
    <aside className="api-docs-toc-slot">
      <div className="api-docs-toc-mobile-bar">
        <button type="button" className="btn-secondary api-docs-toc-mobile-trigger" onClick={onToggleMobile}>
          <List size={15} />
          {label}
        </button>
      </div>

      <nav className="api-docs-toc" aria-label={label}>
        <div className="api-docs-toc-title">{label}</div>
        <TocList items={items} activeId={activeId} onNavigate={onNavigate} hrefForId={hrefForId} />
      </nav>

      <AnimatePresence>
        {mobileOpen && (
          <motion.div
            className="api-docs-toc-overlay"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
          >
            <button
              type="button"
              className="api-docs-toc-overlay-backdrop"
              aria-label="关闭目录"
              onClick={onToggleMobile}
            />
            <motion.div
              className="api-docs-toc-overlay-panel"
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.15 }}
            >
              <div className="api-docs-toc-title">{label}</div>
              <TocList
                items={items}
                activeId={activeId}
                hrefForId={hrefForId}
                onNavigate={() => {
                  onNavigate?.();
                  onToggleMobile();
                }}
              />
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </aside>
  );
}

function TocList({
  items,
  activeId,
  onNavigate,
  hrefForId
}: {
  items: ApiDocsTocItem[];
  activeId: string;
  onNavigate?: () => void;
  hrefForId: (id: string) => string;
}) {
  return (
    <ul className="api-docs-toc-list">
      {items.map((item, position) => {
        const active = activeId === item.id || item.children?.some((child) => child.id === activeId);
        const index = position + 1;
        return (
          <li key={item.id}>
            <a
              href={hrefForId(item.id)}
              className={`api-docs-toc-link ${activeId === item.id ? 'active' : active ? 'active-parent' : ''}`}
              aria-current={activeId === item.id ? 'page' : undefined}
              onClick={(event) => handleTocLinkClick(event, item.id, hrefForId(item.id), onNavigate)}
            >
              <span className="docs-toc-index" aria-hidden="true">
                {String(index).padStart(2, '0')}
              </span>
              {item.title}
            </a>
            {item.children && item.children.length > 0 && (
              <ul className="api-docs-toc-sublist">
                {item.children.map((child) => (
                  <li key={child.id}>
                    <a
                      href={hrefForId(child.id)}
                      className={`api-docs-toc-link api-docs-toc-sublink ${activeId === child.id ? 'active' : ''}`}
                      aria-current={activeId === child.id ? 'page' : undefined}
                      onClick={(event) => handleTocLinkClick(event, child.id, hrefForId(child.id), onNavigate)}
                    >
                      {child.title}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

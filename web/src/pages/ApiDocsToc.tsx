import type { MouseEvent } from 'react';
import { List } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { useText } from '../locales';

export type ApiDocsTocItem = {
  id: string;
  title: string;
  children?: Array<{ id: string; title: string }>;
};

export type ApiDocsTocCopy = {
  tocQuickstart: string;
  tocConcepts: string;
  tocTryIt: string;
  tocScenarioVerification: string;
  tocScenarioVerificationDomains: string;
  tocScenarioVerificationGenerate: string;
  tocScenarioVerificationPoll: string;
  tocScenarioBulk: string;
  tocScenarioRemote: string;
  tocScenarioShare: string;
  tocReference: string;
  tocErrors: string;
};

function articleTocItems(copy?: ApiDocsTocCopy): ApiDocsTocItem[] {
  return [
    { id: 'quickstart', title: copy?.tocQuickstart ?? 'quickstart' },
    { id: 'concepts', title: copy?.tocConcepts ?? 'concepts' },
    {
      id: 'scenario-verification-code',
      title: copy?.tocScenarioVerification ?? 'scenario-verification-code',
      children: [
        { id: 'scenario-verification-code-domains', title: copy?.tocScenarioVerificationDomains ?? 'domains' },
        { id: 'scenario-verification-code-generate', title: copy?.tocScenarioVerificationGenerate ?? 'generate' },
        { id: 'scenario-verification-code-poll', title: copy?.tocScenarioVerificationPoll ?? 'poll' }
      ]
    },
    { id: 'scenario-bulk-mailbox', title: copy?.tocScenarioBulk ?? 'scenario-bulk-mailbox' },
    { id: 'scenario-remote-mailbox', title: copy?.tocScenarioRemote ?? 'scenario-remote-mailbox' },
    { id: 'scenario-share', title: copy?.tocScenarioShare ?? 'scenario-share' },
    { id: 'reference', title: copy?.tocReference ?? 'reference' },
    { id: 'errors', title: copy?.tocErrors ?? 'errors' }
  ];
}

export function buildApiDocsTocItems(includeTryIt: boolean, copy?: ApiDocsTocCopy): ApiDocsTocItem[] {
  const items = articleTocItems(copy);
  if (!includeTryIt) return items;
  return [items[0], items[1], { id: 'try-it', title: copy?.tocTryIt ?? 'try-it' }, ...items.slice(2)];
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
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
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
  label
}: ApiDocsTocProps) {
  const text = useText();
  const tocLabel = label ?? text.apiDocs.tocLabel;
  return (
    <aside className="api-docs-toc-slot">
      <div className="api-docs-toc-mobile-bar">
        <button type="button" className="btn-secondary api-docs-toc-mobile-trigger" onClick={onToggleMobile}>
          <List size={15} />
          {tocLabel}
        </button>
      </div>

      <nav className="api-docs-toc" aria-label={tocLabel}>
        <div className="api-docs-toc-title">{tocLabel}</div>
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
              aria-label={text.apiDocs.tocClose}
              onClick={onToggleMobile}
            />
            <motion.div
              className="api-docs-toc-overlay-panel"
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.15 }}
            >
              <div className="api-docs-toc-title">{tocLabel}</div>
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
      {items.map((item) => {
        const isCurrent = activeId === item.id;
        const isParentActive = !isCurrent && Boolean(item.children?.some((child) => child.id === activeId));
        return (
          <li key={item.id} className={isCurrent ? 'is-active' : isParentActive ? 'is-active-parent' : undefined}>
            <a
              href={hrefForId(item.id)}
              className={`api-docs-toc-link ${isCurrent ? 'active' : isParentActive ? 'active-parent' : ''}`}
              aria-current={isCurrent ? 'page' : undefined}
              onClick={(event) => handleTocLinkClick(event, item.id, hrefForId(item.id), onNavigate)}
            >
              <span className="api-docs-toc-link-label">{item.title}</span>
            </a>
            {item.children && item.children.length > 0 && (
              <ul className="api-docs-toc-sublist">
                {item.children.map((child) => {
                  const childActive = activeId === child.id;
                  return (
                    <li key={child.id} className={childActive ? 'is-active' : undefined}>
                      <a
                        href={hrefForId(child.id)}
                        className={`api-docs-toc-link api-docs-toc-sublink ${childActive ? 'active' : ''}`}
                        aria-current={childActive ? 'page' : undefined}
                        onClick={(event) => handleTocLinkClick(event, child.id, hrefForId(child.id), onNavigate)}
                      >
                        <span className="api-docs-toc-link-label">{child.title}</span>
                      </a>
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

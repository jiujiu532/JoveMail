import { List } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';

export type ApiDocsTocItem = {
  id: string;
  title: string;
  children?: Array<{ id: string; title: string }>;
};

type ApiDocsTocProps = {
  items: ApiDocsTocItem[];
  activeId: string;
  mobileOpen: boolean;
  onToggleMobile: () => void;
  onNavigate?: () => void;
};

export function ApiDocsToc({ items, activeId, mobileOpen, onToggleMobile, onNavigate }: ApiDocsTocProps) {
  return (
    <aside className="api-docs-toc-slot">
      <div className="api-docs-toc-mobile-bar">
        <button type="button" className="btn-secondary api-docs-toc-mobile-trigger" onClick={onToggleMobile}>
          <List size={15} />
          目录
        </button>
      </div>

      <nav className="api-docs-toc" aria-label="API 文档目录">
        <div className="api-docs-toc-title">目录</div>
        <TocList items={items} activeId={activeId} onNavigate={onNavigate} />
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
              <div className="api-docs-toc-title">目录</div>
              <TocList
                items={items}
                activeId={activeId}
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
  onNavigate
}: {
  items: ApiDocsTocItem[];
  activeId: string;
  onNavigate?: () => void;
}) {
  return (
    <ul className="api-docs-toc-list">
      {items.map((item, position) => {
        const active = activeId === item.id || item.children?.some((child) => child.id === activeId);
        const index = position + 1;
        return (
          <li key={item.id}>
            <a
              href={`#${item.id}`}
              className={`api-docs-toc-link ${activeId === item.id ? 'active' : active ? 'active-parent' : ''}`}
              aria-current={activeId === item.id ? 'page' : undefined}
              onClick={onNavigate}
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
                      href={`#${child.id}`}
                      className={`api-docs-toc-link api-docs-toc-sublink ${activeId === child.id ? 'active' : ''}`}
                      aria-current={activeId === child.id ? 'page' : undefined}
                      onClick={onNavigate}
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

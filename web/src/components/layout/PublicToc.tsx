import { motion, useReducedMotion } from 'framer-motion';
import '../../styles/public-toc.css';

export type PublicTocItem = {
  id: string;
  href: string;
  label: string;
  index?: number;
};

type PublicTocProps = {
  items: PublicTocItem[];
  activeId: string;
  label: string;
  layoutId: string;
};

const pillTransition = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 38
};

export function PublicToc({ items, activeId, label, layoutId }: PublicTocProps) {
  if (items.length === 0) return null;

  return (
    <aside className="public-toc-slot">
      <details className="public-toc-mobile">
        <summary>{label}</summary>
        <TocList items={items} activeId={activeId} layoutId={`${layoutId}-mobile`} />
      </details>
      <nav className="public-toc" aria-label={label}>
        <div className="public-toc-title">{label}</div>
        <TocList items={items} activeId={activeId} layoutId={`${layoutId}-desktop`} />
      </nav>
    </aside>
  );
}

function TocList({
  items,
  activeId,
  layoutId
}: {
  items: PublicTocItem[];
  activeId: string;
  layoutId: string;
}) {
  const reduceMotion = useReducedMotion() !== false;

  return (
    <ul className="public-toc-list">
      {items.map((item, position) => {
        const active = activeId === item.id;
        const index = item.index ?? position + 1;
        return (
          <li key={item.id}>
            <a
              href={item.href}
              className={active ? (reduceMotion ? 'active public-toc-static' : 'active') : undefined}
              aria-current={active ? 'location' : undefined}
            >
              {active && !reduceMotion ? (
                <motion.span
                  className="public-toc-pill"
                  layoutId={`${layoutId}-pill`}
                  transition={pillTransition}
                  aria-hidden="true"
                />
              ) : null}
              <span className="docs-toc-index" aria-hidden="true">
                {String(index).padStart(2, '0')}
              </span>
              <span className="public-toc-label">{item.label}</span>
              {active ? (
                reduceMotion ? (
                  <span className="public-toc-dot" aria-hidden="true" />
                ) : (
                  <motion.span
                    className="public-toc-dot"
                    layoutId={`${layoutId}-dot`}
                    transition={pillTransition}
                    aria-hidden="true"
                  />
                )
              ) : null}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

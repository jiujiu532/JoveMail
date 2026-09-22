import { motion, useReducedMotion } from 'framer-motion';
import '../../styles/public-toc.css';

export type PublicTocItem = {
  id: string;
  href: string;
  label: string;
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
    <>
      <details className="public-toc-mobile">
        <summary>{label}</summary>
        <TocList items={items} activeId={activeId} layoutId={`${layoutId}-mobile`} />
      </details>
      <nav className="public-toc" aria-label={label}>
        <div className="public-toc-title">{label}</div>
        <TocList items={items} activeId={activeId} layoutId={`${layoutId}-desktop`} />
      </nav>
    </>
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
  // null/undefined 也按减弱动效处理，避免首帧把 inverted 文字画在空背景上。
  const reduceMotion = useReducedMotion() !== false;

  return (
    <ul className="public-toc-list">
      {items.map((item) => {
        const active = activeId === item.id;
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

import { useEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { BackToTopButton } from '../shared/BackToTopButton';

/** DawmUI v4.3 1.6 屏滚动条阈值：不超过可视区 1.6 倍高度时隐藏视觉滚动条 */
const SCROLL_CLEAN_SCREEN_RATIO = 1.6;

type AppInsetProps = ComponentPropsWithoutRef<'main'> & {
  contentClassName?: string;
};

function classNames(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(' ');
}

export function AppInset({ children, className, contentClassName, ...props }: AppInsetProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;

    let rafId: number | null = null;
    const syncScrollClean = () => {
      rafId = null;
      const clientHeight = el.clientHeight;
      const scrollHeight = el.scrollHeight;
      const isClean = clientHeight <= 0 || scrollHeight <= clientHeight * SCROLL_CLEAN_SCREEN_RATIO;
      const hasAttr = el.getAttribute('data-scroll-clean') === 'true';
      if (isClean && !hasAttr) {
        el.setAttribute('data-scroll-clean', 'true');
      } else if (!isClean && hasAttr) {
        el.removeAttribute('data-scroll-clean');
      }
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      if (typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(syncScrollClean);
      } else {
        syncScrollClean();
      }
    };

    // 首次挂载同步计算，避免首帧闪烁滚动条
    syncScrollClean();

    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(scheduleSync)
      : null;
    if (resizeObserver) {
      resizeObserver.observe(el);
      // 同步观察直接子元素尺寸变化，避免固定高度容器内容撑开时漏检
      Array.from(el.children).forEach((child) => resizeObserver.observe(child));
    }

    const mutationObserver = typeof MutationObserver === 'function'
      ? new MutationObserver((records) => {
          if (resizeObserver) {
            for (const record of records) {
              record.addedNodes.forEach((node) => {
                if (node instanceof Element && node.parentElement === el) {
                  resizeObserver.observe(node);
                }
              });
              record.removedNodes.forEach((node) => {
                if (node instanceof Element) {
                  resizeObserver.unobserve(node);
                }
              });
            }
          }
          scheduleSync();
        })
      : null;
    mutationObserver?.observe(el, { childList: true, subtree: true });

    window.addEventListener('resize', scheduleSync, { passive: true });
    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener('resize', scheduleSync);
    };
  }, []);

  return (
    <main className={classNames('app-inset', className)} {...props}>
      <div ref={contentRef} className={classNames('app-inset-content px-4 py-4 sm:px-6', contentClassName)}>
        {children}
      </div>
      <BackToTopButton targetRef={contentRef} />
    </main>
  );
}

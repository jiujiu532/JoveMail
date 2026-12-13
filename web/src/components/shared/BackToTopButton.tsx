import { Rocket } from 'lucide-react';
import { useCallback, useEffect, useState, type RefObject } from 'react';
import { useAppStore } from '../../store';
import '../../styles/back-to-top.css';

export type BackToTopButtonProps = {
  /** 指定滚动容器；未传时监听 window 滚动 */
  targetRef?: RefObject<HTMLElement | null>;
  /** 出现阈值（px），默认 260 */
  threshold?: number;
  className?: string;
};

/** 长文档与长页面右下角火箭回顶按钮，滚动超阈值平滑浮现 */
export function BackToTopButton({
  targetRef,
  threshold = 260,
  className
}: BackToTopButtonProps) {
  const language = useAppStore((state) => state.language);
  const [visible, setVisible] = useState(false);
  const [launching, setLaunching] = useState(false);

  useEffect(() => {
    const scrollTarget = targetRef?.current ?? null;
    const readScrollTop = () =>
      scrollTarget ? scrollTarget.scrollTop : window.scrollY || document.documentElement.scrollTop || 0;

    const update = () => {
      const next = readScrollTop() >= threshold;
      setVisible(next);
      if (!next) setLaunching(false);
    };

    update();
    if (scrollTarget) {
      scrollTarget.addEventListener('scroll', update, { passive: true });
      return () => scrollTarget.removeEventListener('scroll', update);
    }
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, [targetRef, threshold]);

  const handleClick = useCallback(() => {
    const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const behavior: ScrollBehavior = prefersReduced ? 'auto' : 'smooth';
    setLaunching(true);
    const scrollTarget = targetRef?.current ?? null;
    if (scrollTarget) {
      scrollTarget.scrollTo?.({ top: 0, behavior });
    } else {
      window.scrollTo?.({ top: 0, behavior });
    }
    window.setTimeout(() => setLaunching(false), 520);
  }, [targetRef]);

  const label = language === 'zh-CN' ? '回到顶部' : 'Back to top';

  return (
    <button
      type="button"
      className={[
        'back-to-top-rocket',
        visible ? 'is-visible' : '',
        launching ? 'is-launching' : '',
        className
      ].filter(Boolean).join(' ')}
      onClick={handleClick}
      aria-label={label}
      title={label}
      aria-hidden={!visible}
      tabIndex={visible ? 0 : -1}
    >
      <Rocket size={18} strokeWidth={2} className="back-to-top-rocket-icon" aria-hidden="true" />
    </button>
  );
}

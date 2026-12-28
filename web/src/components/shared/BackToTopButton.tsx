import { Rocket } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useAppStore } from '../../store';
import '../../styles/back-to-top.css';

export type BackToTopButtonProps = {
  /** 指定滚动容器；未传时监听 window 滚动 */
  targetRef?: RefObject<HTMLElement | null>;
  /** 出现阈值（px），默认 260 */
  threshold?: number;
  className?: string;
};

const RING_RADIUS = 20;
const RING_CIRCUMFERENCE = Number((2 * Math.PI * RING_RADIUS).toFixed(2));

/** 长文档与长页面右下角火箭回顶按钮，内置实时 SVG 滚动进度环 */
export function BackToTopButton({
  targetRef,
  threshold = 260,
  className
}: BackToTopButtonProps) {
  const language = useAppStore((state) => state.language);
  const [visible, setVisible] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [progress, setProgress] = useState(0);
  const launchTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const scrollTarget = targetRef?.current ?? null;

    const readScrollMetrics = () => {
      if (scrollTarget) {
        return {
          scrollTop: scrollTarget.scrollTop,
          scrollHeight: scrollTarget.scrollHeight,
          clientHeight: scrollTarget.clientHeight
        };
      }
      const docEl = document.documentElement;
      return {
        scrollTop: window.scrollY || docEl.scrollTop || 0,
        scrollHeight: docEl.scrollHeight || 0,
        clientHeight: window.innerHeight || docEl.clientHeight || 0
      };
    };

    const update = () => {
      const { scrollTop, scrollHeight, clientHeight } = readScrollMetrics();
      const nextVisible = scrollTop >= threshold;
      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      const rawRatio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
      const nextProgress = Math.round(rawRatio * 1000) / 1000;

      setVisible(nextVisible);
      setProgress(nextProgress);
      if (!nextVisible) setLaunching(false);
    };

    update();
    const target: EventTarget = scrollTarget ?? window;
    target.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update, { passive: true });
    return () => {
      target.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [targetRef, threshold]);

  useEffect(() => {
    return () => {
      if (launchTimerRef.current !== null) {
        window.clearTimeout(launchTimerRef.current);
      }
    };
  }, []);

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
    if (launchTimerRef.current !== null) {
      window.clearTimeout(launchTimerRef.current);
    }
    launchTimerRef.current = window.setTimeout(() => {
      launchTimerRef.current = null;
      setLaunching(false);
    }, 520);
  }, [targetRef]);

  const label = language === 'zh-CN' ? '回到顶部' : 'Back to top';
  const dashOffset = Number((RING_CIRCUMFERENCE * (1 - progress)).toFixed(2));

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
      <svg
        className="back-to-top-ring"
        viewBox="0 0 44 44"
        aria-hidden="true"
      >
        <circle
          className="back-to-top-ring-track"
          cx="22"
          cy="22"
          r={RING_RADIUS}
          fill="none"
          strokeWidth="2.25"
        />
        <circle
          className="back-to-top-ring-progress"
          cx="22"
          cy="22"
          r={RING_RADIUS}
          fill="none"
          strokeWidth="2.25"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
        />
      </svg>
      <Rocket size={17} strokeWidth={2} className="back-to-top-rocket-icon" aria-hidden="true" />
    </button>
  );
}

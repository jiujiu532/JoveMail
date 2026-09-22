import { useEffect, useRef, useState } from 'react';

import { PUBLIC_HASH_EVENT, hashTargetId } from '../lib/publicNav';

const HASH_PIN_MS = 320;

/**
 * 章节滚动定位（scroll-spy）。
 *
 * 控制台的实际滚动容器不是 `window`，而是 `.app-inset-content`
 * （见 `web/src/components/layout/AppInset.tsx` + `app-frame.css` 的
 * `overflow: auto`）。控制台必须把该容器同时作为 observer root 和
 * scroll 监听目标；`window` 上的 scroll 在 App Shell 内根本不会触发。
 *
 * 公共页（FAQ / 文档）滚的是视口：省略第二参，observer root 用 `null`。
 * 控制台传入 `null` 表示滚动容器还没挂上，先不观察。
 *
 * IntersectionObserver 只负责触发重算。真正的当前章是「已经越过粘性顶栏
 * 判定线的最后一个标题」——末章过短、点目录后标题停在 sticky 线附近时，
 * 窄带相交集会是空的，不能再卡住上一项。目录点击走 `PUBLIC_HASH_EVENT`，
 * 因为 pushState 改 hash 不会触发 `hashchange`。
 */
export function useScrollSpy(ids: string[], root?: HTMLElement | null): string {
  const [activeId, setActiveId] = useState(ids[0] ?? '');
  const idsKey = ids.join('|');
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const pinRef = useRef<{ id: string; until: number } | null>(null);
  const useViewport = root === undefined;

  useEffect(() => {
    setActiveId((current) => {
      if (idsRef.current.length === 0) return current;
      const hashed = matchingHashId(idsRef.current);
      if (hashed) return hashed;
      return idsRef.current.includes(current) ? current : idsRef.current[0];
    });
  }, [idsKey]);

  useEffect(() => {
    const applyHash = () => {
      const hashed = matchingHashId(idsRef.current);
      if (!hashed) {
        pinRef.current = null;
        return;
      }
      pinRef.current = { id: hashed, until: Date.now() + HASH_PIN_MS };
      setActiveId(hashed);
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    window.addEventListener('popstate', applyHash);
    window.addEventListener(PUBLIC_HASH_EVENT, applyHash);
    return () => {
      window.removeEventListener('hashchange', applyHash);
      window.removeEventListener('popstate', applyHash);
      window.removeEventListener(PUBLIC_HASH_EVENT, applyHash);
    };
  }, [idsKey]);

  useEffect(() => {
    if ((!useViewport && !root) || idsRef.current.length === 0) return;

    const observerRoot = useViewport ? null : root;
    const hashed = matchingHashId(idsRef.current);
    if (hashed) {
      document.getElementById(hashed)?.scrollIntoView();
      pinRef.current = { id: hashed, until: Date.now() + HASH_PIN_MS };
      setActiveId(hashed);
    }

    const syncFromPositions = () => {
      const currentIds = idsRef.current;
      const pin = pinRef.current;
      if (pin && currentIds.includes(pin.id) && Date.now() < pin.until) {
        setActiveId(pin.id);
        return;
      }
      pinRef.current = null;
      const next = pickScrollSpyId(
        currentIds,
        currentIds.map((id) => document.getElementById(id)?.getBoundingClientRect().top ?? null),
        spyLine(observerRoot),
        scrollMetrics(observerRoot)
      );
      if (next) setActiveId(next);
    };

    const observer = new IntersectionObserver(syncFromPositions, {
      root: observerRoot,
      threshold: 0
    });

    for (const id of idsRef.current) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }

    const scrollTarget: HTMLElement | Window = observerRoot ?? window;
    scrollTarget.addEventListener('scroll', syncFromPositions, { passive: true });
    syncFromPositions();

    return () => {
      observer.disconnect();
      scrollTarget.removeEventListener('scroll', syncFromPositions);
    };
  }, [root, useViewport, idsKey]);

  return activeId;
}

export function pickScrollSpyId(
  ids: string[],
  tops: Array<number | null>,
  line: number,
  metrics: { atMaxScroll?: boolean; hasScrolled?: boolean } = {}
): string {
  if (metrics.atMaxScroll && metrics.hasScrolled && ids.length > 0) {
    return ids[ids.length - 1];
  }
  let passed = ids[0] ?? '';
  for (let i = 0; i < ids.length; i += 1) {
    const top = tops[i];
    if (top == null) continue;
    if (top <= line) passed = ids[i];
  }
  return passed;
}

function matchingHashId(ids: string[]): string {
  const id = hashTargetId(window.location.hash);
  return id && ids.includes(id) ? id : '';
}

function spyLine(root: HTMLElement | null): number {
  if (root) {
    return root.getBoundingClientRect().top + root.clientHeight * 0.08;
  }
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return 5 * rem;
}

function scrollMetrics(root: HTMLElement | null): { atMaxScroll: boolean; hasScrolled: boolean } {
  if (root) {
    return {
      atMaxScroll: root.scrollTop + root.clientHeight >= root.scrollHeight - 8,
      hasScrolled: root.scrollTop > 8
    };
  }
  const scrolling = document.scrollingElement || document.documentElement;
  return {
    atMaxScroll: window.scrollY + window.innerHeight >= scrolling.scrollHeight - 8,
    hasScrolled: window.scrollY > 8
  };
}

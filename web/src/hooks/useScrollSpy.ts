import { useEffect, useRef, useState } from 'react';

/**
 * 章节滚动定位（scroll-spy）。
 *
 * 控制台的实际滚动容器不是 `window`，而是 `.app-inset-content`
 * （见 `web/src/components/layout/AppInset.tsx` + `app-frame.css` 的
 * `overflow: auto`）。这里必须显式把该容器作为 `IntersectionObserver` 的
 * `root`，绝不能用 `window.addEventListener('scroll', ...)`——那个事件在
 * App Shell 内根本不会触发。
 *
 * 公共页（FAQ / 文档）滚的是视口：省略第二参，observer root 用 `null`。
 * 控制台传入 `null` 表示滚动容器还没挂上，先不观察。
 *
 * `rootMargin` 把「视口顶部往下 8%~25%」这一窄带作为判定区：一个章节标题一旦
 * 进入这条窄带，就视为「当前章节」。滚动到文档末尾、最后一个标题已经滑出窄带
 * 但后面没有别的标题可以接替时，保留上一次的高亮，而不是清空。
 */
export function useScrollSpy(ids: string[], root?: HTMLElement | null): string {
  const [activeId, setActiveId] = useState(ids[0] ?? '');
  const idsKey = ids.join('|');
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const useViewport = root === undefined;

  useEffect(() => {
    setActiveId((current) => {
      if (idsRef.current.length === 0) return current;
      return idsRef.current.includes(current) ? current : idsRef.current[0];
    });
  }, [idsKey]);

  useEffect(() => {
    if ((!useViewport && !root) || idsRef.current.length === 0) return;

    const intersecting = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).id;
          if (entry.isIntersecting) {
            intersecting.add(id);
          } else {
            intersecting.delete(id);
          }
        }
        const ordered = idsRef.current.filter((id) => intersecting.has(id));
        if (ordered.length > 0) {
          setActiveId(ordered[ordered.length - 1]);
        }
      },
      { root: useViewport ? null : root, rootMargin: '-8% 0px -75% 0px', threshold: 0 }
    );

    for (const id of idsRef.current) {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    }

    return () => observer.disconnect();
  }, [root, useViewport, idsKey]);

  return activeId;
}

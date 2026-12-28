import { toPng } from 'html-to-image';

export interface DissolveOptions {
  duration?: number;
  blockSize?: number;
  direction?: 'up' | 'out' | 'random';
  fadeSpeed?: number;
}

interface Particle {
  x: number;
  y: number;
  color: string;
  vx: number;
  vy: number;
  delay: number;
}

const DEFAULTS: Required<DissolveOptions> = {
  duration: 500,
  blockSize: 4,
  direction: 'out',
  fadeSpeed: 1,
};

function reducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

async function fadeOutReducedMotion(target: HTMLElement): Promise<void> {
  if (!target.isConnected) return;
  const prevOpacity = target.style.opacity;
  const prevTransition = target.style.transition;
  target.style.transition = 'opacity 140ms ease';
  target.style.opacity = '0';
  await new Promise<void>((resolve) => {
    window.setTimeout(resolve, 140);
  });
  // 若节点未被后续列表刷新卸载，短延时后自动交还原始样式，避免留下永久空洞
  window.setTimeout(() => {
    if (!target.isConnected) return;
    target.style.opacity = prevOpacity;
    target.style.transition = prevTransition;
  }, 600);
}

export async function dissolveElement(
  target: HTMLElement,
  options?: DissolveOptions
): Promise<void> {
  if (!target.isConnected) return;
  const opts = { ...DEFAULTS, ...options };

  if (reducedMotion()) {
    await fadeOutReducedMotion(target);
    return;
  }

  const initialRect = target.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (Math.ceil(initialRect.width * dpr) <= 0 || Math.ceil(initialRect.height * dpr) <= 0) {
    return;
  }

  const dataUrl = await toPng(target, {
    pixelRatio: dpr,
    cacheBust: true,
  });

  // 异步截图完成后重新校验节点挂载态与最新坐标，避免滚动或布局微移导致 canvas 错位
  if (!target.isConnected) return;
  const rect = target.getBoundingClientRect();
  const cw = Math.ceil(rect.width * dpr);
  const ch = Math.ceil(rect.height * dpr);
  if (cw <= 0 || ch <= 0) {
    return;
  }

  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  canvas.style.cssText =
    `position:fixed;left:${rect.left}px;top:${rect.top}px;` +
    `width:${rect.width}px;height:${rect.height}px;` +
    `pointer-events:none;z-index:9999;`;

  const rawCtx = canvas.getContext('2d');
  if (!rawCtx) {
    return;
  }
  const ctx: CanvasRenderingContext2D = rawCtx;

  const img = new Image();
  img.src = dataUrl;
  await new Promise<void>((resolve, reject) => {
    if (img.complete && img.naturalWidth > 0) resolve();
    else {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('dissolve image load failed'));
    }
  });

  if (!target.isConnected) return;
  const latestRect = target.getBoundingClientRect();
  if (latestRect.width <= 0 || latestRect.height <= 0) return;
  canvas.style.left = `${latestRect.left}px`;
  canvas.style.top = `${latestRect.top}px`;
  canvas.style.width = `${latestRect.width}px`;
  canvas.style.height = `${latestRect.height}px`;

  ctx.drawImage(img, 0, 0, cw, ch);

  const imageData = ctx.getImageData(0, 0, cw, ch);
  const pixels = imageData.data;
  const { blockSize, direction } = opts;

  const particles: Particle[] = [];

  for (let y = 0; y < ch; y += blockSize) {
    for (let x = 0; x < cw; x += blockSize) {
      const cx = Math.min(x + Math.floor(blockSize / 2), cw - 1);
      const cy = Math.min(y + Math.floor(blockSize / 2), ch - 1);
      const i = (cy * cw + cx) * 4;
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      const a = pixels[i + 3];

      if (a < 30) continue;

      let vx: number;
      let vy: number;
      if (direction === 'up') {
        vx = (Math.random() - 0.5) * 3;
        vy = -(Math.random() * 3 + 1);
      } else if (direction === 'out') {
        const angle = Math.random() * Math.PI * 2;
        const speed = Math.random() * 3 + 1;
        vx = Math.cos(angle) * speed;
        vy = Math.sin(angle) * speed - 1;
      } else {
        vx = (Math.random() - 0.5) * 4;
        vy = (Math.random() - 0.5) * 4;
      }

      const noise = Math.sin(x * 0.1) * Math.cos(y * 0.1) * 0.5 + 0.5;
      const delay = noise * 0.4;

      particles.push({ x, y, color: `rgba(${r},${g},${b},${a / 255})`, vx, vy, delay });
    }
  }

  target.style.visibility = 'hidden';
  document.body.appendChild(canvas);

  const startTime = performance.now();
  const { duration, fadeSpeed } = opts;

  return new Promise<void>((resolve) => {
    let settled = false;
    let rafId: number | null = null;
    let safetyTimer: number | null = null;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (safetyTimer !== null) {
        window.clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      try {
        canvas.remove();
      } finally {
        resolve();
      }
    };

    // 最大时长安全兜底（duration + 500ms），避免后台标签页或异常中断残留全屏 z-index: 9999 节点
    safetyTimer = window.setTimeout(cleanup, duration + 500);

    function animate(now: number) {
      if (settled) return;
      let shouldContinue = false;
      try {
        if (!canvas.isConnected || !target.isConnected) {
          return;
        }
        const elapsed = Math.max(0, now - startTime);
        const globalProgress = duration > 0 ? Math.min(elapsed / duration, 1) : 1;

        ctx.clearRect(0, 0, cw, ch);

        for (const p of particles) {
          const rawProgress = duration > 0 ? (elapsed / duration - p.delay) / (1 - p.delay) : 1;
          const progress = Math.max(0, Math.min(rawProgress * fadeSpeed, 1));
          if (progress >= 1) continue;

          const alpha = 1 - progress;
          const scale = 1 - progress * 0.5;
          const currentX = p.x + p.vx * progress * 60;
          const currentY = p.y + p.vy * progress * 60;
          const size = blockSize * scale;

          ctx.globalAlpha = alpha;
          ctx.fillStyle = p.color;
          ctx.fillRect(currentX, currentY, size, size);
        }

        ctx.globalAlpha = 1;
        shouldContinue = globalProgress < 1;
      } catch {
        shouldContinue = false;
      } finally {
        if (shouldContinue && !settled) {
          rafId = requestAnimationFrame(animate);
        } else {
          cleanup();
        }
      }
    }

    try {
      rafId = requestAnimationFrame(animate);
    } catch {
      cleanup();
    }
  });
}

export async function dissolveContainer(
  container: HTMLElement,
  options?: DissolveOptions
): Promise<void> {
  return dissolveElement(container, { ...options, direction: 'up' });
}

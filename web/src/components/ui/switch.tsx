import { forwardRef, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AnimationEvent, ButtonHTMLAttributes, MouseEvent } from 'react';
import { cn } from '../../lib/utils';

export type SwitchSize = 'sm' | 'md';
type SwitchTravel = 'to-on' | 'to-off';

/** 兜底清理时长：略大于 340ms 关键帧，确保 reduced-motion 或后台标签页也能正常清理过渡态 */
const TRAVEL_FALLBACK_MS = 400;

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  size?: SwitchSize;
}

/** 拉伸开关（Stretch Toggle）：切换行进中滑块拉长成胶囊，到位弹性挤压收圆 */
export const Switch = forwardRef<HTMLButtonElement, SwitchProps>(function Switch(
  { className, checked, defaultChecked = false, onCheckedChange, onClick, disabled, size = 'md', ...props },
  ref
) {
  const [internalChecked, setInternalChecked] = useState(defaultChecked);
  const isControlled = checked !== undefined;
  const isChecked = isControlled ? checked : internalChecked;

  const prevCheckedRef = useRef(isChecked);
  const clearTimerRef = useRef<number | null>(null);
  const [travel, setTravel] = useState<SwitchTravel | undefined>(undefined);
  const [travelSeq, setTravelSeq] = useState(0);

  // 仅在 isChecked 实际变化时（跳过首次挂载）于绘制前标记行进方向，避免 1 帧闪跳
  useLayoutEffect(() => {
    if (prevCheckedRef.current === isChecked) return;
    prevCheckedRef.current = isChecked;

    const nextTravel: SwitchTravel = isChecked ? 'to-on' : 'to-off';
    setTravel(nextTravel);
    setTravelSeq((seq) => seq + 1);

    if (clearTimerRef.current !== null) {
      window.clearTimeout(clearTimerRef.current);
    }
    clearTimerRef.current = window.setTimeout(() => {
      clearTimerRef.current = null;
      setTravel(undefined);
    }, TRAVEL_FALLBACK_MS);
  }, [isChecked]);

  // 组件卸载时清理兜底定时器
  useEffect(() => {
    return () => {
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };
  }, []);

  const handleThumbAnimationEnd = (event: AnimationEvent<HTMLSpanElement>) => {
    if (event.target !== event.currentTarget) return;
    const expectedSuffix = travel === 'to-on' ? '-on' : travel === 'to-off' ? '-off' : null;
    if (!expectedSuffix || !event.animationName.endsWith(expectedSuffix)) return;

    if (clearTimerRef.current !== null) {
      window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    setTravel(undefined);
  };

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || disabled) return;

    const nextChecked = !isChecked;
    if (!isControlled) setInternalChecked(nextChecked);
    onCheckedChange?.(nextChecked);
  };

  return (
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={isChecked}
      data-state={isChecked ? 'checked' : 'unchecked'}
      data-travel={travel}
      className={cn('ui-switch', `ui-switch-${size}`, isChecked && 'ui-switch-checked', className)}
      disabled={disabled}
      onClick={handleClick}
      {...props}
    >
      <span
        key={travelSeq}
        className="ui-switch-thumb"
        aria-hidden="true"
        onAnimationEnd={handleThumbAnimationEnd}
      />
    </button>
  );
});

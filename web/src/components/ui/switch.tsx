import { forwardRef, useState } from 'react';
import type { ButtonHTMLAttributes, MouseEvent } from 'react';
import { cn } from '../../lib/utils';

export type SwitchSize = 'sm' | 'md';

export interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  size?: SwitchSize;
  /** 慢请求（>300ms）时的轻脉动反馈，避免点击瞬间闪灰锁死（机制复刻 DawnUI 07-29）。 */
  pending?: boolean;
}

/** 精密拉伸物理开关（机制复刻 DawnUI 04-18 Stretch Toggle + 07-29 Optimistic Switch）。 */
export const Switch = forwardRef<HTMLButtonElement, SwitchProps>(function Switch(
  {
    className,
    checked,
    defaultChecked = false,
    onCheckedChange,
    onClick,
    disabled,
    pending = false,
    size = 'md',
    ...props
  },
  ref
) {
  const [internalChecked, setInternalChecked] = useState(defaultChecked);
  const isControlled = checked !== undefined;
  const isChecked = isControlled ? checked : internalChecked;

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
      aria-busy={pending || undefined}
      data-state={isChecked ? 'checked' : 'unchecked'}
      className={cn(
        'ui-switch',
        `ui-switch-${size}`,
        isChecked && 'ui-switch-checked',
        pending && 'ui-switch-pending',
        className
      )}
      disabled={disabled}
      onClick={handleClick}
      {...props}
    >
      <span className="ui-switch-track-marks" aria-hidden="true">
        <span className="ui-switch-mark-on" />
        <span className="ui-switch-mark-off" />
      </span>
      <span className="ui-switch-thumb" aria-hidden="true" />
    </button>
  );
});

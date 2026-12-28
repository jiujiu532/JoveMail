import { AlertCircle, CalendarClock, ChevronDown, Clock, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  createSecondRangePreset,
  formatExclusiveRangeToLocalDraft,
  getLocalTimeZoneInfo,
  validateLocalDateTimeRange,
  type LocalTimeRangeDraft,
  type TimeRangeIsoValue,
  type TimeRangePresetKey,
  type TimeZoneResolverOptions,
} from '../../lib/timeRange';
import { cn } from '../../lib/utils';
import { FloatingDropdown } from './FloatingDropdown';
import { useWorkbenchCopy } from './workbenchCopy';
import '../../styles/data-workspace.css';

export type DateTimeRangePickerProps = {
  /** 已生效的绝对 ISO 时间区间；null 表示「全部时间」 */
  value: TimeRangeIsoValue | null;
  /** 仅在用户点击确认或清除时触发，编辑草稿与选择快捷项绝不触发查询 */
  onChange: (value: TimeRangeIsoValue | null) => void;
  /** 可选指定 IANA 时区（默认浏览器本地时区） */
  timeZone?: string;
  /** 可选自定义偏移解析函数（用于 DST 边界确定性测试） */
  getOffsetMinutes?: (utcMs: number) => number;
  /** 可选当前时间函数（用于快捷区间确定性测试） */
  now?: () => Date;
  ariaLabel?: string;
  align?: 'start' | 'end';
  disabled?: boolean;
  className?: string;
};

const PRESET_ORDER: readonly TimeRangePresetKey[] = ['today', '7d', 'this_week', '30d', 'this_month'];

/**
 * 通用数据工作台秒级本地时间范围选择器（T05.2 / UX Q7 / 架构 Q24）：
 * - 不改动概览页按日口径的 DateRangePicker；
 * - 显式展示当前浏览器本地时区标识；
 * - 草稿态完全独立，编辑与点选快捷项仅改草稿不拦截其他操作，仅点「确认」提交；
 * - 闭区间末秒自动转为下秒排他上界 [start, end + 1s)，并严格校验非法顺序、DST 不存在与 DST 歧义时刻。
 */
export function DateTimeRangePicker({
  value,
  onChange,
  timeZone,
  getOffsetMinutes,
  now,
  ariaLabel,
  align = 'start',
  disabled = false,
  className,
}: DateTimeRangePickerProps) {
  const copy = useWorkbenchCopy();
  const resolverOptions = useMemo<TimeZoneResolverOptions>(
    () => ({ timeZone, getOffsetMinutes }),
    [getOffsetMinutes, timeZone]
  );

  const tzInfo = useMemo(
    () => getLocalTimeZoneInfo(resolverOptions, now ? now() : new Date()),
    [now, resolverOptions]
  );

  const appliedDraft = useMemo(
    () => formatExclusiveRangeToLocalDraft(value, resolverOptions),
    [resolverOptions, value]
  );

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<LocalTimeRangeDraft>(() =>
    appliedDraft ?? createSecondRangePreset('today', now ? now() : new Date(), resolverOptions)
  );
  const [activePreset, setActivePreset] = useState<TimeRangePresetKey | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const startInputRef = useRef<HTMLInputElement>(null);
  const dialogId = useId();

  const closePopover = useCallback((refocusTrigger = false) => {
    setOpen(false);
    setActivePreset(null);
    if (refocusTrigger) {
      triggerRef.current?.focus();
    }
  }, []);

  // 禁用态变化时自动收起已打开的弹层，防止禁用后滞留可操作浮层
  useEffect(() => {
    if (disabled && open) {
      closePopover(false);
    }
  }, [closePopover, disabled, open]);

  useEffect(() => {
    if (!open) return undefined;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closePopover(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePopover(true);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [closePopover, open]);

  const toggleOpen = () => {
    if (disabled) return;
    if (open) {
      closePopover(false);
      return;
    }
    const baseNow = now ? now() : new Date();
    setDraft(appliedDraft ?? createSecondRangePreset('today', baseNow, resolverOptions));
    setActivePreset(null);
    setOpen(true);
  };

  const validation = useMemo(
    () => validateLocalDateTimeRange(draft, resolverOptions),
    [draft, resolverOptions]
  );

  const handleApplyPreset = (preset: TimeRangePresetKey) => {
    const baseNow = now ? now() : new Date();
    setDraft(createSecondRangePreset(preset, baseNow, resolverOptions));
    setActivePreset(preset);
  };

  const handleConfirm = () => {
    if (!validation.valid || !validation.range) return;
    onChange(validation.range);
    closePopover(true);
  };

  const handleClear = (event?: React.MouseEvent) => {
    event?.preventDefault();
    event?.stopPropagation();
    if (disabled) return;
    onChange(null);
    // 无论点击弹层内清空还是行内 ×（卸载自身），统一将焦点稳妥交还触发按钮
    closePopover(true);
  };

  const hasValue = Boolean(appliedDraft);
  const startResolution = validation.startResolution;
  const endResolution = validation.endResolution;

  const startAmbiguousCandidates =
    startResolution.status === 'ambiguous'
      ? startResolution.candidates
      : startResolution.status === 'resolved' && startResolution.wasAmbiguous
        ? startResolution.candidates
        : null;

  const endAmbiguousCandidates =
    endResolution.status === 'ambiguous'
      ? endResolution.candidates
      : endResolution.status === 'resolved' && endResolution.wasAmbiguous
        ? endResolution.candidates
        : null;

  const errorMessage = useMemo(() => {
    if (validation.valid) return null;
    if (validation.errorKind === 'invalid_format') return copy.timeRange.invalidFormat;
    if (validation.errorKind === 'invalid_order') return copy.timeRange.invalidOrder;
    if (validation.errorKind === 'dst_nonexistent') {
      return startResolution.status === 'nonexistent'
        ? copy.timeRange.dstNonexistentStart
        : copy.timeRange.dstNonexistentEnd;
    }
    return null;
  }, [copy.timeRange, startResolution.status, validation.errorKind, validation.valid]);

  return (
    <div className={cn('dtr-picker', className)}>
      <div className="dtr-trigger-wrap">
        <button
          ref={triggerRef}
          type="button"
          className={cn(
            'dtr-trigger',
            hasValue && 'is-active',
            hasValue && !disabled && 'has-clear'
          )}
          data-time-range-trigger="true"
          aria-label={ariaLabel ?? copy.timeRange.ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? dialogId : undefined}
          disabled={disabled}
          onClick={toggleOpen}
        >
          <CalendarClock size={14} className="dtr-trigger-icon" aria-hidden="true" />
          <span className={cn('dtr-trigger-text', !hasValue && 'is-placeholder')}>
            {appliedDraft ? `${appliedDraft.start} — ${appliedDraft.end}` : copy.timeRange.allTime}
          </span>
          <span className="dtr-tz-chip" data-testid="dtr-timezone-chip">
            {tzInfo.offsetLabel}
          </span>
          <ChevronDown
            size={13}
            className="dtr-chevron"
            data-open={open ? 'true' : undefined}
            aria-hidden="true"
          />
        </button>

        {hasValue && !disabled ? (
          <button
            type="button"
            className="dtr-clear-btn"
            aria-label={copy.timeRange.clear}
            title={copy.timeRange.clear}
            onClick={handleClear}
          >
            <X size={12} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <FloatingDropdown
        open={open}
        anchorRef={triggerRef}
        menuRef={menuRef}
        align={align}
        width={376}
        id={dialogId}
        role="dialog"
        labelledBy={`${dialogId}-title`}
        className="dtr-popover"
        onPortalMounted={() => startInputRef.current?.focus()}
      >
        <div className="dtr-tz-bar">
          <span id={`${dialogId}-title`} className="dtr-tz-label">
            <Clock size={13} aria-hidden="true" />
            <span>{copy.timeRange.localTimeLabel}</span>
          </span>
          <span className="dtr-tz-meta" data-testid="dtr-timezone-detail">
            {tzInfo.timeZone === tzInfo.offsetLabel
              ? tzInfo.offsetLabel
              : `${tzInfo.timeZone} (${tzInfo.offsetLabel})`}
          </span>
        </div>

        <div className="dtr-presets" role="group" aria-label={copy.timeRange.dialogLabel}>
          {PRESET_ORDER.map((preset) => (
            <button
              key={preset}
              type="button"
              className={cn('dtr-preset-btn', activePreset === preset && 'is-active')}
              data-preset={preset}
              aria-pressed={activePreset === preset}
              onClick={() => handleApplyPreset(preset)}
            >
              {copy.timeRange.presets[preset]}
            </button>
          ))}
        </div>

        <div className="dtr-fields">
          <label className="dtr-field">
            <span className="dtr-field-label">{copy.timeRange.startLabel}</span>
            <input
              ref={startInputRef}
              type="text"
              className="dtr-input"
              data-testid="dtr-start-input"
              inputMode="numeric"
              value={draft.start}
              placeholder={copy.timeRange.placeholder}
              aria-label={copy.timeRange.startLabel}
              aria-invalid={
                startResolution.status === 'invalid' ||
                startResolution.status === 'nonexistent' ||
                validation.errorKind === 'invalid_order'
                  ? 'true'
                  : undefined
              }
              onChange={(event) => {
                setActivePreset(null);
                setDraft((prev) => ({
                  ...prev,
                  start: event.target.value,
                  startOffsetMinutes: null,
                }));
              }}
            />
          </label>

          {startResolution.status === 'nonexistent' ? (
            <div className="dtr-dst-box" role="alert" data-dst-error="start-nonexistent">
              <span>{copy.timeRange.dstNonexistentStart}</span>
              <div>
                <button
                  type="button"
                  className="dtr-fix-btn"
                  data-dst-fix="start"
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      start: startResolution.suggestedLocalText,
                      startOffsetMinutes: startResolution.suggestedOffsetMinutes,
                    }))
                  }
                >
                  {copy.timeRange.dstApplySuggestion(startResolution.suggestedLocalText)}
                </button>
              </div>
            </div>
          ) : null}

          {startAmbiguousCandidates ? (
            <div className="dtr-dst-box" role="group" aria-label={copy.timeRange.dstAmbiguousStart} data-dst-ambiguous="start">
              <span>{copy.timeRange.dstAmbiguousStart}</span>
              <div className="dtr-dst-options">
                {startAmbiguousCandidates.map((candidate, index) => {
                  const selected = draft.startOffsetMinutes === candidate.offsetMinutes;
                  const tag = index === 0 ? copy.timeRange.dstEarlier : copy.timeRange.dstLater;
                  return (
                    <button
                      key={candidate.offsetMinutes}
                      type="button"
                      className="dtr-dst-btn"
                      data-dst-offset-start={candidate.offsetMinutes}
                      aria-pressed={selected}
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          startOffsetMinutes: candidate.offsetMinutes,
                        }))
                      }
                    >
                      {`${candidate.offsetLabel} (${tag})`}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <label className="dtr-field">
            <span className="dtr-field-label">{copy.timeRange.endLabel}</span>
            <input
              type="text"
              className="dtr-input"
              data-testid="dtr-end-input"
              inputMode="numeric"
              value={draft.end}
              placeholder={copy.timeRange.placeholder}
              aria-label={copy.timeRange.endLabel}
              aria-invalid={
                endResolution.status === 'invalid' ||
                endResolution.status === 'nonexistent' ||
                validation.errorKind === 'invalid_order'
                  ? 'true'
                  : undefined
              }
              onChange={(event) => {
                setActivePreset(null);
                setDraft((prev) => ({
                  ...prev,
                  end: event.target.value,
                  endOffsetMinutes: null,
                }));
              }}
            />
          </label>

          {endResolution.status === 'nonexistent' ? (
            <div className="dtr-dst-box" role="alert" data-dst-error="end-nonexistent">
              <span>{copy.timeRange.dstNonexistentEnd}</span>
              <div>
                <button
                  type="button"
                  className="dtr-fix-btn"
                  data-dst-fix="end"
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      end: endResolution.suggestedLocalText,
                      endOffsetMinutes: endResolution.suggestedOffsetMinutes,
                    }))
                  }
                >
                  {copy.timeRange.dstApplySuggestion(endResolution.suggestedLocalText)}
                </button>
              </div>
            </div>
          ) : null}

          {endAmbiguousCandidates ? (
            <div className="dtr-dst-box" role="group" aria-label={copy.timeRange.dstAmbiguousEnd} data-dst-ambiguous="end">
              <span>{copy.timeRange.dstAmbiguousEnd}</span>
              <div className="dtr-dst-options">
                {endAmbiguousCandidates.map((candidate, index) => {
                  const selected = draft.endOffsetMinutes === candidate.offsetMinutes;
                  const tag = index === 0 ? copy.timeRange.dstEarlier : copy.timeRange.dstLater;
                  return (
                    <button
                      key={candidate.offsetMinutes}
                      type="button"
                      className="dtr-dst-btn"
                      data-dst-offset-end={candidate.offsetMinutes}
                      aria-pressed={selected}
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          endOffsetMinutes: candidate.offsetMinutes,
                        }))
                      }
                    >
                      {`${candidate.offsetLabel} (${tag})`}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        {errorMessage && validation.errorKind !== 'dst_nonexistent' ? (
          <div className="dtr-error" role="alert" data-time-range-error={validation.errorKind}>
            <AlertCircle size={14} aria-hidden="true" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        {validation.valid && validation.range ? (
          <div className="dtr-preview" data-testid="dtr-exclusive-preview">
            {copy.timeRange.exclusiveBoundHint(validation.range.createdFrom, validation.range.createdBefore)}
          </div>
        ) : null}

        <div className="dtr-footer">
          <button
            type="button"
            className="dtr-footer-btn"
            data-testid="dtr-clear-btn"
            onClick={() => handleClear()}
          >
            {copy.timeRange.clear}
          </button>
          <div className="dtr-footer-actions">
            <button
              type="button"
              className="dtr-footer-btn"
              data-testid="dtr-cancel-btn"
              onClick={() => closePopover(true)}
            >
              {copy.timeRange.cancel}
            </button>
            <button
              type="button"
              className="dtr-footer-btn is-primary"
              data-testid="dtr-confirm-btn"
              disabled={!validation.valid}
              onClick={handleConfirm}
            >
              {copy.timeRange.confirm}
            </button>
          </div>
        </div>
      </FloatingDropdown>
    </div>
  );
}

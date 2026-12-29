import { AlertTriangle, History, RefreshCw, RotateCcw, Save } from 'lucide-react';
import { Button } from '../ui';
import { cn } from '../../lib/utils';
import { useAppStore } from '../../store';

export type SettingsSaveBarProps = {
  /** 是否存在未保存更改（净变更，改回原值后自动归 false） */
  isDirty: boolean;
  /** 是否正在提交保存 */
  isSaving?: boolean;
  /** 从某个历史版本载入内存草稿时的版本号 */
  restoredFromVersion?: number | null;
  /** 存在 409 VERSION_CONFLICT 时的服务端当前版本号 */
  conflictVersion?: number | null;
  /** 普通保存失败提示（失败保留草稿） */
  saveError?: string | null;
  /** 自定义保存按钮文案 */
  saveLabel?: string;
  /** 自定义放弃更改按钮文案 */
  discardLabel?: string;
  /** 是否临时禁用保存按钮 */
  saveDisabled?: boolean;
  /** 放弃更改回调 */
  onDiscard: () => void;
  /** 触发保存回调 */
  onSave: () => void;
  /** 冲突态：放弃草稿并重新加载最新配置 */
  onReloadLatest?: () => void;
  /** 冲突态：保留本地草稿并基于最新基线重试 */
  onRebaseLatest?: () => void;
  /** 冲突态：定位到页面冲突核对区域 */
  onReviewConflict?: () => void;
  ariaLabel?: string;
  className?: string;
};

/**
 * 共享设置工作台底部浮动保存栏（T07）：
 * - 默认干净态完全不渲染（零占位、零死行）；
 * - 仅在存在未保存更改、保存中、保存报错或 409 版本冲突时浮现；
 * - 视觉语义对齐 DawmUI 底部轻浮层（.bulk-dock），支持暖纸/黑曜石双主题与减少动效。
 */
export function SettingsSaveBar({
  isDirty,
  isSaving = false,
  restoredFromVersion = null,
  conflictVersion = null,
  saveError = null,
  saveLabel,
  discardLabel,
  saveDisabled = false,
  onDiscard,
  onSave,
  onReloadLatest,
  onRebaseLatest,
  onReviewConflict,
  ariaLabel,
  className
}: SettingsSaveBarProps) {
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const hasConflict = conflictVersion != null;
  const visible = isDirty || isSaving || hasConflict || Boolean(saveError);

  if (!visible) return null;

  const resolvedAriaLabel = ariaLabel ?? (isZh ? '设置更改保存栏' : 'Settings save bar');
  const resolvedSaveLabel = saveLabel ?? (isZh ? '保存更改' : 'Save changes');
  const resolvedDiscardLabel = discardLabel ?? (isZh ? '放弃更改' : 'Discard changes');

  let tone: 'dirty' | 'restored' | 'conflict' | 'error' = 'dirty';
  let statusText = isZh ? '未保存更改' : 'Unsaved changes';

  if (hasConflict) {
    tone = 'conflict';
    statusText = isZh
      ? `配置已被更新至 v${conflictVersion}，请核对最新变更`
      : `Updated to v${conflictVersion} elsewhere. Review changes.`;
  } else if (saveError) {
    tone = 'error';
    statusText = isZh ? '保存失败，草稿已保留' : 'Save failed; draft retained';
  } else if (restoredFromVersion != null) {
    tone = 'restored';
    statusText = isZh
      ? `已载入历史版本 v${restoredFromVersion} 到草稿（未发布）`
      : `Loaded v${restoredFromVersion} into draft (unpublished)`;
  }

  return (
    <div
      className={cn('settings-save-bar', `is-${tone}`, className)}
      role="region"
      aria-label={resolvedAriaLabel}
      data-settings-save-bar="true"
      data-tone={tone}
    >
      <div className="settings-save-bar-status" role="status" aria-live="polite">
        {hasConflict ? (
          <AlertTriangle size={14} className="settings-save-bar-icon" aria-hidden="true" />
        ) : restoredFromVersion != null && !saveError ? (
          <History size={14} className="settings-save-bar-icon" aria-hidden="true" />
        ) : (
          <span className="settings-save-bar-dot" aria-hidden="true" />
        )}
        <span className="settings-save-bar-text">{statusText}</span>
      </div>

      <span className="settings-save-bar-sep" aria-hidden="true" />

      <div className="settings-save-bar-actions">
        {hasConflict ? (
          <>
            {onReviewConflict ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onReviewConflict}
              >
                {isZh ? '查看差异' : 'Review diff'}
              </Button>
            ) : null}
            {onReloadLatest ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                leadingIcon={<RefreshCw size={13} aria-hidden="true" />}
                onClick={onReloadLatest}
              >
                {isZh ? '重新加载最新' : 'Reload latest'}
              </Button>
            ) : null}
            {onRebaseLatest ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={onRebaseLatest}
              >
                {isZh ? '采用最新基线继续编辑' : 'Rebase onto latest'}
              </Button>
            ) : null}
          </>
        ) : (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              leadingIcon={<RotateCcw size={13} aria-hidden="true" />}
              disabled={isSaving}
              onClick={onDiscard}
            >
              {resolvedDiscardLabel}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              leadingIcon={<Save size={13} aria-hidden="true" />}
              loading={isSaving}
              disabled={saveDisabled || isSaving}
              onClick={onSave}
            >
              {resolvedSaveLabel}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

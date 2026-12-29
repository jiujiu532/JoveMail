import { useId, useState } from 'react';
import { ArrowRight, Clock, History, RefreshCw, RotateCcw, User as UserIcon, X } from 'lucide-react';
import { Button } from '../ui';
import { ConfirmModal } from './ConfirmModal';
import { DialogShell } from './DialogShell';
import { IconButton } from './IconButton';
import { LoadingIndicator } from './LoadingIndicator';
import { useAppStore } from '../../store';

/** T07 严格白名单：仅允许 3 类高频关键规则复用配置版本历史抽屉，绝不扩散为全局设置历史。 */
export type ConfigHistoryScope = 'donate_rewards' | 'mail_planes' | 'plan';

export type ConfigHistoryFieldDiff = {
  field: string;
  before?: unknown;
  after?: unknown;
};

export type ConfigHistorySummaryItem = {
  version: number;
  schema_version: number;
  actor_id: number;
  actor_email: string;
  restored_from_version?: number | null;
  saved_at: string;
  change_count: number;
  changes: ConfigHistoryFieldDiff[];
};

export type ConfigHistoryDetailItem<TSnapshot> = {
  version: number;
  schema_version: number;
  actor_id: number;
  actor_email: string;
  restored_from_version?: number | null;
  saved_at: string;
  previous_version?: number | null;
  snapshot: TSnapshot;
  changes: ConfigHistoryFieldDiff[];
};

export type ConfigHistoryDrawerProps<TSnapshot> = {
  open: boolean;
  scope: ConfigHistoryScope;
  title?: string;
  subtitle?: string;
  currentVersion?: number | null;
  isDirty: boolean;
  items: ConfigHistorySummaryItem[];
  isLoadingList?: boolean;
  listError?: string | null;
  onRefreshList?: () => void;
  selectedVersion: number | null;
  onSelectVersion: (version: number) => void;
  detail?: ConfigHistoryDetailItem<TSnapshot> | null;
  isLoadingDetail?: boolean;
  detailError?: string | null;
  formatFieldLabel?: (field: string) => string;
  formatFieldValue?: (field: string, value: unknown) => string;
  onLoadDraft: (snapshot: TSnapshot, fromVersion: number) => void;
  onClose: () => void;
};

function defaultFormatValue(_field: string, value: unknown): string {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' || typeof value === 'string') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatHistoryTimestamp(iso: string): string {
  if (!iso) return '—';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString();
}

/**
 * 白名单配置版本历史抽屉（T07）：
 * - 右侧贴边抽屉呈现版本列表、修改人、时间、恢复来源标记与脱敏字段差异；
 * - 「载入到草稿」仅写入当前编辑内存草稿，绝不直接发布上线；
 * - 若当前已有未保存更改，载入前先经 ConfirmModal 二次确认。
 */
export function ConfigHistoryDrawer<TSnapshot>({
  open,
  scope,
  title,
  subtitle,
  currentVersion,
  isDirty,
  items,
  isLoadingList = false,
  listError = null,
  onRefreshList,
  selectedVersion,
  onSelectVersion,
  detail,
  isLoadingDetail = false,
  detailError = null,
  formatFieldLabel = (field) => field,
  formatFieldValue = defaultFormatValue,
  onLoadDraft,
  onClose
}: ConfigHistoryDrawerProps<TSnapshot>) {
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const titleId = useId();
  const [confirmLoadOpen, setConfirmLoadOpen] = useState(false);

  const resolvedTitle = title ?? (isZh ? '版本历史' : 'Version history');
  const resolvedSubtitle =
    subtitle ??
    (isZh
      ? '选择任意历史版本核对字段差异，载入草稿后仍需手动保存才会生效。'
      : 'Inspect field diffs for any saved version. Loading into draft never publishes automatically.');

  const handleRequestLoad = () => {
    if (!detail || isLoadingDetail) return;
    if (isDirty) {
      setConfirmLoadOpen(true);
      return;
    }
    onLoadDraft(detail.snapshot, detail.version);
    onClose();
  };

  const handleConfirmLoad = () => {
    if (!detail) {
      setConfirmLoadOpen(false);
      return;
    }
    setConfirmLoadOpen(false);
    onLoadDraft(detail.snapshot, detail.version);
    onClose();
  };

  const activeVersion = selectedVersion ?? detail?.version ?? items[0]?.version ?? null;
  const activeDiffs = detail?.changes ?? [];
  const isLiveSelected = Boolean(
    detail && currentVersion != null && detail.version === currentVersion
  );

  return (
    <>
      <DialogShell
        open={open}
        titleId={titleId}
        backdropClassName="modal-backdrop config-history-backdrop"
        className="modal-panel config-history-drawer"
        style={{ maxHeight: '100dvh', overflowY: 'hidden' }}
        onClose={() => {
          setConfirmLoadOpen(false);
          onClose();
        }}
        closeOnBackdrop={!confirmLoadOpen}
        closeOnEscape={!confirmLoadOpen}
      >
        <header className="modal-header config-history-header" data-history-scope={scope}>
          <div className="config-history-title-wrap">
            <div className="config-history-title-row">
              <History size={16} aria-hidden="true" />
              <h2 id={titleId}>{resolvedTitle}</h2>
              {currentVersion != null ? (
                <span className="config-history-version-pill">
                  {isZh ? `当前 v${currentVersion}` : `Live v${currentVersion}`}
                </span>
              ) : null}
            </div>
            <p>{resolvedSubtitle}</p>
          </div>
          <div className="config-history-header-actions">
            {onRefreshList ? (
              <IconButton
                title={isZh ? '刷新历史' : 'Refresh history'}
                ariaLabel={isZh ? '刷新历史' : 'Refresh history'}
                onClick={onRefreshList}
                disabled={isLoadingList}
                className={isLoadingList ? 'is-pending' : ''}
              >
                <RefreshCw size={14} />
              </IconButton>
            ) : null}
            <IconButton
              className="modal-close-btn"
              title={isZh ? '关闭' : 'Close'}
              ariaLabel={isZh ? '关闭' : 'Close'}
              onClick={onClose}
            >
              <X size={15} />
            </IconButton>
          </div>
        </header>

        <div className="config-history-body">
          {/* 左侧/顶部：版本时间线列表 */}
          <section
            className="config-history-list-pane"
            aria-label={isZh ? '已保存版本列表' : 'Saved versions'}
          >
            {isLoadingList && items.length === 0 ? (
              <div className="config-history-empty">
                <LoadingIndicator label={isZh ? '正在读取版本历史…' : 'Loading history…'} />
              </div>
            ) : listError ? (
              <div className="config-history-error" role="alert">
                <span>{listError}</span>
                {onRefreshList ? (
                  <Button type="button" variant="secondary" size="sm" onClick={onRefreshList}>
                    {isZh ? '重试' : 'Retry'}
                  </Button>
                ) : null}
              </div>
            ) : items.length === 0 ? (
              <div className="config-history-empty">
                <p>{isZh ? '暂无已归档的历史版本，首次保存后自动生成。' : 'No saved history versions yet.'}</p>
              </div>
            ) : (
              <div className="config-history-list" role="listbox" aria-label={resolvedTitle}>
                {items.map((item) => {
                  const selected = item.version === activeVersion;
                  const isLive = currentVersion != null && item.version === currentVersion;
                  return (
                    <button
                      key={item.version}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`config-history-item ${selected ? 'is-selected' : ''}`}
                      onClick={() => onSelectVersion(item.version)}
                    >
                      <div className="config-history-item-head">
                        <span className="config-history-item-ver">v{item.version}</span>
                        {isLive ? (
                          <span className="config-history-tag is-live">
                            {isZh ? '当前线上' : 'Live'}
                          </span>
                        ) : null}
                        {item.restored_from_version != null ? (
                          <span className="config-history-tag is-restored">
                            {isZh
                              ? `恢复自 v${item.restored_from_version}`
                              : `Restored from v${item.restored_from_version}`}
                          </span>
                        ) : null}
                        <span className="config-history-item-changes">
                          {item.change_count > 0
                            ? isZh
                              ? `${item.change_count} 项变更`
                              : `${item.change_count} changes`
                            : isZh
                              ? '初始基线'
                              : 'Baseline'}
                        </span>
                      </div>
                      <div className="config-history-item-meta">
                        <span>
                          <UserIcon size={11} aria-hidden="true" />
                          {item.actor_email || 'system'}
                        </span>
                        <span>
                          <Clock size={11} aria-hidden="true" />
                          {formatHistoryTimestamp(item.saved_at)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* 右侧/底部：所选版本差异明细与载入草稿动作 */}
          <section
            className="config-history-detail-pane"
            aria-label={isZh ? '版本差异详情' : 'Version diff details'}
          >
            {isLoadingDetail ? (
              <div className="config-history-empty">
                <LoadingIndicator label={isZh ? '正在读取版本快照…' : 'Loading version snapshot…'} />
              </div>
            ) : detailError ? (
              <div className="config-history-error" role="alert">
                <span>{detailError}</span>
              </div>
            ) : !detail ? (
              <div className="config-history-empty">
                <p>{isZh ? '请在上方选择一个版本查看变更详情。' : 'Select a version to inspect its changes.'}</p>
              </div>
            ) : (
              <>
                <div className="config-history-detail-head">
                  <div>
                    <h3 className="config-history-detail-title">
                      {isZh ? `版本 v${detail.version} 变更明细` : `Version v${detail.version} diff`}
                    </h3>
                    <p className="config-history-detail-sub">
                      {detail.previous_version != null
                        ? isZh
                          ? `对比前一版本 v${detail.previous_version} · 由 ${detail.actor_email || 'system'} 保存于 ${formatHistoryTimestamp(detail.saved_at)}`
                          : `Compared with v${detail.previous_version} · Saved by ${detail.actor_email || 'system'} at ${formatHistoryTimestamp(detail.saved_at)}`
                        : isZh
                          ? `初始基线快照 · 由 ${detail.actor_email || 'system'} 记录于 ${formatHistoryTimestamp(detail.saved_at)}`
                          : `Initial baseline snapshot · Recorded by ${detail.actor_email || 'system'} at ${formatHistoryTimestamp(detail.saved_at)}`}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant={isLiveSelected ? 'secondary' : 'primary'}
                    size="sm"
                    disabled={isLiveSelected}
                    leadingIcon={<RotateCcw size={13} aria-hidden="true" />}
                    onClick={handleRequestLoad}
                  >
                    {isLiveSelected
                      ? isZh
                        ? '已是当前线上版本'
                        : 'Current live version'
                      : isZh
                        ? '载入到草稿'
                        : 'Load into draft'}
                  </Button>
                </div>

                {activeDiffs.length === 0 ? (
                  <div className="config-history-baseline-note">
                    {isZh
                      ? '该版本为初始记录基线，无相对前序版本的字段变更；仍可点击「载入到草稿」回填其配置参数。'
                      : 'This is the initial baseline snapshot with no prior diff. You can still load its values into your draft.'}
                  </div>
                ) : (
                  <div className="config-history-diff-list">
                    {activeDiffs.map((diff) => (
                      <div key={diff.field} className="config-history-diff-row">
                        <div className="config-history-diff-field">
                          {formatFieldLabel(diff.field)}
                        </div>
                        <div className="config-history-diff-values">
                          <span className="config-history-diff-before">
                            {formatFieldValue(diff.field, diff.before)}
                          </span>
                          <ArrowRight size={12} className="config-history-diff-arrow" aria-hidden="true" />
                          <span className="config-history-diff-after">
                            {formatFieldValue(diff.field, diff.after)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </DialogShell>

      <ConfirmModal
        open={confirmLoadOpen}
        title={isZh ? '覆盖当前未保存草稿？' : 'Overwrite unsaved draft?'}
        description={
          isZh
            ? `当前表单仍有未保存的修改。载入历史版本 v${detail?.version ?? ''} 将替换内存中的草稿，但不会立即保存发布，您可以核对后再决定是否保存。`
            : `You have unsaved changes. Loading v${detail?.version ?? ''} will replace your in-memory draft without publishing until you save.`
        }
        confirmText={isZh ? '确认载入草稿' : 'Load into draft'}
        cancelText={isZh ? '取消' : 'Cancel'}
        onConfirm={handleConfirmLoad}
        onCancel={() => setConfirmLoadOpen(false)}
      />
    </>
  );
}

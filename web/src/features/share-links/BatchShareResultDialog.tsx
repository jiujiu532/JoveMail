import { useMemo, useState } from 'react';
import { AlertTriangle, Check, Copy, Download, FileSpreadsheet, FileText, X } from 'lucide-react';
import type { BulkCreateShareLinkFailure } from '../../api';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { copy } from '../../lib/clipboard';
import { useCopyState } from '../../hooks/useCopyState';
import { DialogShell, IconButton } from '../../components/shared';
import {
  buildExportFilename,
  downloadTextFile,
  formatRowsAsCSV,
  formatRowsAsTXT,
  formatRowsForClipboard,
  type ShareResultRow
} from './shareUtils';

export type BatchShareResultDialogProps = {
  mode: 'created' | 'export';
  rows: ShareResultRow[];
  failed?: BulkCreateShareLinkFailure[];
  unrecoverableCount?: number;
  onClose: () => void;
};

/** 批量创建结果 / 批量导出清单弹窗：支持逐条复制、一键复制全部、导出 TXT 与 CSV。 */
export function BatchShareResultDialog({
  mode,
  rows,
  failed = [],
  unrecoverableCount = 0,
  onClose
}: BatchShareResultDialogProps) {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const [copiedAll, markCopiedAll] = useCopyState();
  const [copiedRowId, setCopiedRowId] = useState<number | null>(null);

  const recoverableRows = useMemo(
    () => rows.filter((row) => row.recoverable && Boolean(row.directUrl)),
    [rows]
  );

  const title = mode === 'created'
    ? text.shareLinks.batchCreatedTitle.replace('{count}', String(rows.length))
    : text.shareLinks.batchExportTitle.replace('{count}', String(recoverableRows.length));
  const description = mode === 'created'
    ? text.shareLinks.batchCreatedDesc
    : text.shareLinks.batchExportDesc;

  const handleCopySingle = async (row: ShareResultRow) => {
    if (!row.recoverable || !row.directUrl) return;
    const ok = await copy(row.directUrl, { toastMessage: text.shareLinks.linkCopiedToast });
    if (ok) {
      setCopiedRowId(row.id);
      window.setTimeout(() => {
        setCopiedRowId((current) => (current === row.id ? null : current));
      }, 1600);
    }
  };

  const handleCopyAll = async () => {
    if (recoverableRows.length === 0) return;
    const payload = formatRowsForClipboard(recoverableRows);
    const toastMessage =
      recoverableRows.length === 1
        ? text.shareLinks.linkCopiedToast
        : text.shareLinks.copiedAllToast.replace('{count}', String(recoverableRows.length));
    const ok = await copy(payload, { toastMessage });
    if (ok) markCopiedAll();
  };

  const handleExportTXT = () => {
    if (recoverableRows.length === 0) return;
    const content = formatRowsAsTXT(recoverableRows, text.shareLinks.keyNone);
    downloadTextFile(buildExportFilename('txt'), content, 'text/plain;charset=utf-8');
  };

  const handleExportCSV = () => {
    if (recoverableRows.length === 0) return;
    const content = formatRowsAsCSV(recoverableRows, text, isZh);
    downloadTextFile(buildExportFilename('csv'), content, 'text/csv;charset=utf-8');
  };

  return (
    <DialogShell
      className="modal-panel automation-dialog share-batch-result-dialog"
      titleId="share-batch-result-title"
      descriptionId="share-batch-result-desc"
      onClose={onClose}
    >
      <div className="modal-header">
        <div>
          <h2 id="share-batch-result-title">{title}</h2>
          <p id="share-batch-result-desc">{description}</p>
        </div>
        <IconButton title={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>

      <div className="automation-modal-body share-batch-result-body">
        {failed.length > 0 ? (
          <div className="share-batch-notice is-warn" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <div className="share-batch-notice-content">
              <strong>
                {text.shareLinks.batchFailedNotice.replace('{count}', String(failed.length))}
              </strong>
              <ul className="share-batch-failed-list">
                {failed.slice(0, 6).map((item) => (
                  <li key={`${item.id}-${item.reason}`}>
                    <code>#{item.id}</code>
                    <span>{item.reason}</span>
                  </li>
                ))}
                {failed.length > 6 ? (
                  <li>{isZh ? `另有 ${failed.length - 6} 项失败` : `+${failed.length - 6} more failed`}</li>
                ) : null}
              </ul>
            </div>
          </div>
        ) : null}

        {unrecoverableCount > 0 ? (
          <div className="share-batch-notice is-info" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>
              {text.shareLinks.batchUnrecoverableNotice.replace('{count}', String(unrecoverableCount))}
            </span>
          </div>
        ) : null}

        {rows.length === 0 ? (
          <div className="share-picker-empty">{text.shareLinks.empty}</div>
        ) : (
          <div className="share-batch-result-list" role="list" aria-label={title}>
            {rows.map((row) => {
              const isCopied = copiedRowId === row.id;
              return (
                <div
                  key={row.id}
                  role="listitem"
                  className={`share-batch-result-row${!row.recoverable ? ' is-unrecoverable' : ''}`}
                >
                  <div className="share-batch-row-main">
                    <div className="share-batch-row-head">
                      <span className="share-batch-row-target" title={row.target}>
                        {row.target}
                      </span>
                      {row.accessKey ? (
                        <span className="share-batch-key-pill" title={`${text.shareLinks.shareKeySet}: ${row.accessKey}`}>
                          {row.accessKey}
                        </span>
                      ) : row.recoverable ? (
                        <span className="badge">{text.shareLinks.keyNone}</span>
                      ) : (
                        <span className="badge">{text.shareLinks.noCopyBadge}</span>
                      )}
                    </div>
                    {row.note ? (
                      <span className="share-batch-row-note" title={row.note}>{row.note}</span>
                    ) : null}
                    <code className="share-batch-row-url" title={row.directUrl || undefined}>
                      {row.recoverable ? row.directUrl : text.shareLinks.copyDisabledLegacy}
                    </code>
                  </div>

                  <IconButton
                    title={row.recoverable ? text.shareLinks.copyLink : text.shareLinks.copyDisabledLegacy}
                    ariaLabel={`${text.shareLinks.copyLink} ${row.target}`}
                    disabled={!row.recoverable}
                    onClick={() => void handleCopySingle(row)}
                  >
                    {isCopied ? <Check size={14} /> : <Copy size={14} />}
                  </IconButton>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="modal-footer share-batch-result-footer">
        <div className="share-batch-export-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={recoverableRows.length === 0}
            onClick={handleExportTXT}
          >
            <FileText size={15} aria-hidden="true" />
            {text.shareLinks.exportTxt}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={recoverableRows.length === 0}
            onClick={handleExportCSV}
          >
            <FileSpreadsheet size={15} aria-hidden="true" />
            {text.shareLinks.exportCsv}
          </button>
        </div>

        <div className="share-batch-primary-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={recoverableRows.length === 0}
            onClick={() => void handleCopyAll()}
          >
            {copiedAll ? <Check size={15} aria-hidden="true" /> : <Download size={15} aria-hidden="true" />}
            {copiedAll ? text.common.copied : text.shareLinks.copyAllLinks}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}

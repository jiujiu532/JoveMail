import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileUp, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { DialogShell, IconButton, SelectDropdown } from '../../components/shared';
import { Button } from '../../components/ui';
import { useText } from '../../locales';
import { fileContentToImportText, isSupportedImportFile } from './importFile';
import { parseImportLines, REMOTE_BATCH_MAX } from './parseImport';
import { localizeFamily } from './familyConfig';
import { batchImportRemoteConnections, listRemoteGroups, listRemoteTags, remoteMailboxKeys } from './remoteMailboxApi';
import type { CreateConnectionInput, FamilyConfig } from './types';

type Props = {
  open: boolean;
  config: FamilyConfig;
  onClose: () => void;
};

export function BatchImportDialog({ open, config, onClose }: Props) {
  const queryClient = useQueryClient();
  const text = useText();
  const copy = text.remoteMailbox;
  const family = localizeFamily(config, text);
  const importCopy = text.remoteImport;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [importText, setImportText] = useState('');
  const [note, setNote] = useState('');
  const [groupId, setGroupId] = useState<number | ''>('');
  const [tagId, setTagId] = useState<number | ''>('');
  const [fileName, setFileName] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [results, setResults] = useState<Array<{ address: string; status: string; error?: string }>>([]);
  const [limitError, setLimitError] = useState('');

  const groups = useQuery({
    queryKey: remoteMailboxKeys.groups(config.family),
    queryFn: () => listRemoteGroups(config.family),
    enabled: open
  });
  const tags = useQuery({
    queryKey: remoteMailboxKeys.tags(),
    queryFn: () => listRemoteTags(),
    enabled: open
  });

  useEffect(() => {
    if (!open) return;
    setImportText('');
    setNote('');
    setGroupId('');
    setTagId('');
    setFileName('');
    setDragOver(false);
    setResults([]);
    setLimitError('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [open]);

  const parsed = useMemo(
    () => parseImportLines(importText, config.family, config.defaultProvider),
    [config.defaultProvider, config.family, importText]
  );
  const validInputs = parsed.filter((item) => item.input).map((item) => item.input!) as CreateConnectionInput[];
  const badLines = parsed.filter((item) => item.errorKey);
  const overLimit = validInputs.length > REMOTE_BATCH_MAX;

  const loadFile = async (file: File) => {
    if (!isSupportedImportFile(file)) {
      toast.error(copy.onlyTxtJson);
      return;
    }
    try {
      const raw = await file.text();
      const next = fileContentToImportText(raw, file.name);
      if (!next.trim()) {
        toast.error(copy.fileEmpty);
        return;
      }
      setImportText(next);
      setFileName(file.name);
      setResults([]);
      setLimitError('');
      const lineCount = next.split(/\r?\n/).filter((line) => line.trim()).length;
      toast.success(copy.fileLoaded.replace('{name}', file.name).replace('{count}', String(lineCount)));
    } catch {
      toast.error(copy.readFileFailed);
    }
  };

  const importMutation = useMutation({
    mutationFn: async () => {
      if (validInputs.length === 0) throw new Error(copy.noValidRows);
      if (validInputs.length > REMOTE_BATCH_MAX) {
        throw new Error(copy.batchMax.replace('{max}', String(REMOTE_BATCH_MAX)).replace('{count}', String(validInputs.length)));
      }
      const payload = validInputs.map((item) => ({
        ...item,
        note: note.trim() || undefined,
        group_id: groupId === '' ? undefined : Number(groupId),
        tag_ids: tagId === '' ? undefined : [Number(tagId)]
      }));
      return batchImportRemoteConnections(config.family, payload);
    },
    onSuccess: async (data) => {
      setLimitError('');
      const rows = Array.isArray(data.results) ? data.results : [];
      setResults(rows.map((row) => ({ address: row.address, status: row.status, error: row.error })));
      const created = rows.filter((row) => row.status === 'created').length;
      toast.success(copy.importDone.replace('{created}', String(created)).replace('{total}', String(rows.length)));
      await queryClient.invalidateQueries({ queryKey: ['remote-connections', config.family] });
    },
    onError: (err: Error) => {
      const message = err.message || copy.importFailed;
      setLimitError(message);
      toast.error(message);
    }
  });

  if (!open) return null;

  const hint = config.family === 'gmail' ? copy.gmailHint : copy.outlookHint;

  return (
    <DialogShell
      open={open}
      onClose={onClose}
      className="modal-panel remote-dialog-panel remote-import-dialog"
      titleId="remote-import-title"
      ariaLabel={copy.importAria}
    >
      <div className="modal-header remote-dialog-header">
        <div>
          <h2 id="remote-import-title">{copy.importTitle}</h2>
          <p>{family.pageTitle}</p>
        </div>
        <IconButton className="modal-close-btn" title={text.common.close} ariaLabel={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>

      <div className="modal-body remote-dialog-body">
        <div className="remote-import-grid">
          <label className="api-key-field">
            <span>{copy.pickGroup}</span>
            <SelectDropdown
              className="form-select-dropdown"
              value={groupId === '' ? '' : String(groupId)}
              ariaLabel={copy.pickGroup}
              onChange={(value) => setGroupId(value ? Number(value) : '')}
              options={[
                { value: '', label: copy.noGroup },
                ...(groups.data || []).map((group) => ({ value: String(group.id), label: group.name }))
              ]}
            />
          </label>
          <label className="api-key-field">
            <span>{copy.mailboxType}</span>
            <input className="input" value={family.pageTitle} readOnly />
          </label>
          <label className="api-key-field">
            <span>{copy.note}</span>
            <input className="input" value={note} onChange={(event) => setNote(event.target.value)} placeholder={copy.notePlaceholder} />
          </label>
          <label className="api-key-field">
            <span>{copy.tags}</span>
            <SelectDropdown
              className="form-select-dropdown"
              value={tagId === '' ? '' : String(tagId)}
              ariaLabel={copy.pickTag}
              onChange={(value) => setTagId(value ? Number(value) : '')}
              options={[
                { value: '', label: copy.noTag },
                ...(tags.data || []).map((tag) => ({ value: String(tag.id), label: tag.name }))
              ]}
            />
          </label>

          <div className="api-key-field remote-import-account-field">
            <div className="remote-import-account-head">
              <span>{copy.accountInfo}</span>
              <div className="remote-import-file-actions">
                {fileName ? <span className="remote-import-file-name" title={fileName}>{fileName}</span> : null}
                <span
                  className={`remote-import-count-pill ${overLimit ? 'is-over' : validInputs.length > 0 ? 'is-active' : ''}`}
                  aria-live="polite"
                >
                  {validInputs.length} / {REMOTE_BATCH_MAX}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  leadingIcon={<FileUp size={14} />}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {copy.pickFile}
                </Button>
                <input
                  ref={fileInputRef}
                  type="file"
                  className="sr-only"
                  accept=".txt,.json,.csv,text/plain,application/json,text/csv"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) void loadFile(file);
                    event.target.value = '';
                  }}
                />
              </div>
            </div>

            <div
              className={`remote-import-dropzone ${dragOver ? 'is-dragover' : ''}`}
              onDragEnter={(event) => {
                event.preventDefault();
                setDragOver(true);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={(event) => {
                event.preventDefault();
                if (event.currentTarget.contains(event.relatedTarget as Node)) return;
                setDragOver(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDragOver(false);
                const file = event.dataTransfer.files?.[0];
                if (file) void loadFile(file);
              }}
            >
              <textarea
                className="input mono-input remote-alias-textarea"
                rows={10}
                spellCheck={false}
                value={importText}
                onChange={(event) => {
                  setImportText(event.target.value);
                  setLimitError('');
                  if (fileName) setFileName('');
                }}
                placeholder={`${hint}\n\n${copy.textareaExtra}`}
              />
              {dragOver ? (
                <div className="remote-import-drop-mask" aria-hidden>
                  {copy.dropToLoad}
                </div>
              ) : null}
            </div>
            <span className="automation-hint">
              {copy.hintFooter.replace('{hint}', hint).replace('{max}', String(REMOTE_BATCH_MAX))}
            </span>
            {badLines.length > 0 ? (
              <>
                <div className="field-error" role="alert">
                  {importCopy.invalidCount.replace('{count}', String(badLines.length))}
                </div>
                <div className="remote-import-results">
                  {badLines.map((row) => (
                    <div key={row.line} className="is-bad">
                      <strong>{importCopy.lineLabel.replace('{line}', String(row.line))}</strong> ·{' '}
                      {importCopy.errors[row.errorKey!] || row.errorKey}
                    </div>
                  ))}
                </div>
              </>
            ) : null}
            {overLimit ? (
              <div className="automation-error-line" role="alert">
                {copy.overLimit.replace('{count}', String(validInputs.length)).replace('{max}', String(REMOTE_BATCH_MAX))}
              </div>
            ) : null}
            {limitError && !overLimit ? (
              <div className="automation-error-line" role="alert">
                {limitError}
              </div>
            ) : null}
          </div>
        </div>

        {results.length > 0 ? (
          <div className="remote-import-results">
            {results.map((row, index) => (
              <div key={`${row.address}-${index}`} className={row.status === 'created' ? 'is-ok' : 'is-bad'}>
                <strong>{row.address || copy.rowFallback.replace('{n}', String(index + 1))}</strong> · {row.status}
                {row.error ? ` · ${row.error}` : ''}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div className="modal-footer remote-dialog-actions">
        <Button variant="secondary" onClick={onClose}>
          {text.common.cancel}
        </Button>
        <Button
          variant="primary"
          disabled={importMutation.isPending || validInputs.length === 0 || overLimit || badLines.length > 0}
          onClick={() => importMutation.mutate()}
        >
          {validInputs.length > 0 ? copy.importCount.replace('{count}', String(validInputs.length)) : copy.importButton}
        </Button>
      </div>
    </DialogShell>
  );
}

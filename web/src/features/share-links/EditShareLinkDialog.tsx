import { FormEvent, useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { AlertTriangle, Check, Loader2, RefreshCw, X } from 'lucide-react';
import { toast } from 'sonner';
import type { PatchShareLinkInput, ShareAccessKeyMode, ShareLinkDTO } from '../../api';
import { patchJSON, postJSON } from '../../api';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { DateTimePicker, DialogShell, IconButton } from '../../components/shared';
import {
  customAccessKeyErrorText,
  formatDateTimeLocal,
  formatRemoteProviderBadge,
  isShareLinkActive,
  SHARE_CUSTOM_KEY_MAX_LENGTH,
  SHARE_NOTE_MAX_LENGTH,
  shareErrorMessage,
  shareTargetText,
  toRFC3339,
  validateCustomAccessKey,
  isoToLocalDateTime
} from './shareUtils';

export type EditShareLinkDialogProps = {
  link: ShareLinkDTO;
  onClose: () => void;
  onUpdated: (updated: ShareLinkDTO, rotatedToken?: boolean) => void;
};

type EditKeyAction = 'keep' | ShareAccessKeyMode;

/** 统一编辑分享链接弹窗：收拢备注、过期时间、提取码策略与低频“更换访问网址”安全操作。 */
export function EditShareLinkDialog({ link, onClose, onUpdated }: EditShareLinkDialogProps) {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';

  const initialNote = (link.note || '').trim();
  const initialExpiresAt = useMemo(() => isoToLocalDateTime(link.expires_at), [link.expires_at]);

  const [note, setNote] = useState(initialNote);
  const [expiresAt, setExpiresAt] = useState(initialExpiresAt);
  const [activePresetHours, setActivePresetHours] = useState<number | null>(null);
  const [keyAction, setKeyAction] = useState<EditKeyAction>('keep');
  const [customAccessKey, setCustomAccessKey] = useState('');
  const [customKeyTouched, setCustomKeyTouched] = useState(false);
  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false);

  const [mountNow] = useState(() => Date.now());
  const isActive = isShareLinkActive(link, mountNow);

  const customKeyError = keyAction === 'custom' ? validateCustomAccessKey(customAccessKey) : null;
  const customKeyErrorMsg =
    keyAction === 'custom' && (customKeyTouched || customAccessKey.length > 0)
      ? customAccessKeyErrorText(customAccessKey, text)
      : null;

  const updateLink = useMutation({
    mutationFn: () => {
      const payload: PatchShareLinkInput = {};
      const trimmedNote = note.trim();
      if (expiresAt !== initialExpiresAt) {
        payload.expires_at = expiresAt ? toRFC3339(expiresAt) : '';
      }
      if (trimmedNote !== initialNote) {
        payload.note = trimmedNote;
      }
      if (keyAction !== 'keep') {
        payload.access_key_mode = keyAction;
        if (keyAction === 'custom') {
          payload.access_key = customAccessKey.trim();
        }
      }
      // 若用户未修改任何字段直接点保存，仍提交当前备注确保接口幂等返回
      if (Object.keys(payload).length === 0) {
        payload.note = trimmedNote;
      }
      return patchJSON<ShareLinkDTO>(`/api/share-links/${link.id}`, payload);
    },
    onSuccess: (data) => {
      toast.success(text.shareLinks.updatedToast);
      onUpdated(data, false);
    },
    onError: (error) => toast.error(shareErrorMessage(error, text))
  });

  const rotateToken = useMutation({
    mutationFn: () => postJSON<ShareLinkDTO>(`/api/share-links/${link.id}/rotate-token`, {}),
    onSuccess: (data) => {
      setRotateConfirmOpen(false);
      toast.success(text.shareLinks.tokenRotated);
      onUpdated(data, true);
    },
    onError: (error) => toast.error(shareErrorMessage(error, text))
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (keyAction === 'custom' && customKeyError !== null) {
      setCustomKeyTouched(true);
      return;
    }
    if (updateLink.isPending || rotateToken.isPending) return;
    updateLink.mutate();
  };

  const expiryPresets = useMemo(
    () => [
      { hours: 24, label: text.shareLinks.presetPlus24h },
      { hours: 24 * 7, label: text.shareLinks.presetPlus7d },
      { hours: 24 * 30, label: text.shareLinks.presetPlus30d }
    ],
    [text.shareLinks.presetPlus24h, text.shareLinks.presetPlus30d, text.shareLinks.presetPlus7d]
  );

  const keyOptions = useMemo<Array<{ value: EditKeyAction; label: string }>>(() => {
    const items: Array<{ value: EditKeyAction; label: string }> = [
      { value: 'keep', label: text.shareLinks.keyModeKeep },
      { value: 'auto', label: text.shareLinks.keyModeAutoEdit },
      { value: 'custom', label: text.shareLinks.keyModeCustom }
    ];
    if (link.key_set) {
      items.push({ value: 'none', label: text.shareLinks.keyModeNoneEdit });
    }
    return items;
  }, [
    link.key_set,
    text.shareLinks.keyModeAutoEdit,
    text.shareLinks.keyModeCustom,
    text.shareLinks.keyModeKeep,
    text.shareLinks.keyModeNoneEdit
  ]);

  const statusPill = link.revoked_at ? (
    <span className="status-pill status-bad">{text.shareLinks.statusDisabled}</span>
  ) : !isActive ? (
    <span className="status-pill status-warn">{text.shareLinks.expired}</span>
  ) : (
    <span className="status-pill status-ok">{text.shareLinks.statusActive}</span>
  );

  const typeBadge = link.resource_type === 'remote_connection'
    ? formatRemoteProviderBadge(link.remote_connection?.provider_kind, isZh)
    : text.shareLinks.typeMailbox;

  const canSave = (keyAction !== 'custom' || customKeyError === null) && !updateLink.isPending && !rotateToken.isPending;

  return (
    <DialogShell
      as="form"
      className="modal-panel automation-dialog share-edit-dialog"
      titleId="share-link-edit-title"
      descriptionId="share-link-edit-desc"
      onClose={onClose}
      onSubmit={submit}
    >
      <div className="modal-header">
        <div>
          <h2 id="share-link-edit-title">{text.shareLinks.editTitle}</h2>
          <p id="share-link-edit-desc">{text.shareLinks.editDesc}</p>
        </div>
        <IconButton title={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>

      <div className="automation-form share-dialog-body">
        {/* 顶部目标与当前状态 */}
        <div className="share-edit-summary">
          <div className="share-edit-summary-main">
            <strong title={shareTargetText(link, text, isZh)}>{shareTargetText(link, text, isZh)}</strong>
            <span className="badge">{typeBadge}</span>
          </div>
          {statusPill}
        </div>

        {/* 备注 */}
        <div className="share-field-group">
          <div className="share-field-label-row">
            <label htmlFor="share-edit-note" className="share-field-label">
              {text.shareLinks.noteLabel}
            </label>
            {note.length > 0 ? (
              <span className="share-char-count">
                {note.length}/{SHARE_NOTE_MAX_LENGTH}
              </span>
            ) : null}
          </div>
          <input
            id="share-edit-note"
            type="text"
            className="input"
            value={note}
            maxLength={SHARE_NOTE_MAX_LENGTH}
            placeholder={text.shareLinks.notePlaceholder}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>

        {/* 过期时间 */}
        <div className="share-expiry-field">
          <span className="share-field-label">{text.shareLinks.expiresAt}</span>
          <div className="share-expiry-presets" role="group" aria-label={text.shareLinks.expiresAt}>
            {expiryPresets.map((preset) => (
              <button
                key={preset.hours}
                type="button"
                className={`share-expiry-chip${activePresetHours === preset.hours ? ' is-active' : ''}`}
                onClick={() => {
                  setActivePresetHours(preset.hours);
                  setExpiresAt(formatDateTimeLocal(new Date(Date.now() + preset.hours * 3600 * 1000)));
                }}
              >
                {preset.label}
              </button>
            ))}
            <button
              type="button"
              className={`share-expiry-chip${!expiresAt ? ' is-active' : ''}`}
              onClick={() => {
                setActivePresetHours(null);
                setExpiresAt('');
              }}
            >
              {text.shareLinks.noExpiry}
            </button>
          </div>
          <DateTimePicker
            value={expiresAt}
            onChange={(next) => {
              setActivePresetHours(null);
              setExpiresAt(next);
            }}
            ariaLabel={text.shareLinks.expiresAt}
          />
        </div>

        {/* 提取码设置 */}
        <div className="share-field-group">
          <div className="share-field-label-row">
            <span className="share-field-label">{text.shareLinks.accessKeySetting}</span>
            <span className="share-key-current-meta">
              {link.key_set ? text.shareLinks.accessKeyCurrentEnabled : text.shareLinks.accessKeyCurrentNone}
            </span>
          </div>

          <div className="share-key-mode-grid" role="radiogroup" aria-label={text.shareLinks.accessKeySetting}>
            {keyOptions.map((option) => {
              const checked = keyAction === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  className={`share-key-mode-option${checked ? ' is-active' : ''}`}
                  onClick={() => {
                    setKeyAction(option.value);
                    if (option.value !== 'custom') setCustomKeyTouched(false);
                  }}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          {keyAction === 'custom' ? (
            <div className="share-custom-key-box">
              <input
                type="text"
                className={`input mono-input${customKeyErrorMsg ? ' is-invalid' : ''}`}
                value={customAccessKey}
                maxLength={SHARE_CUSTOM_KEY_MAX_LENGTH}
                autoComplete="off"
                placeholder={text.shareLinks.customKeyPlaceholder}
                aria-label={text.shareLinks.keyModeCustom}
                onChange={(event) => {
                  setCustomAccessKey(event.target.value);
                  if (!customKeyTouched) setCustomKeyTouched(true);
                }}
                onBlur={() => setCustomKeyTouched(true)}
              />
              <div className="share-field-foot">
                <span className={`share-field-hint${customKeyErrorMsg ? ' is-error' : ''}`}>
                  {customKeyErrorMsg || text.shareLinks.customKeyPlaceholder}
                </span>
                <span className="share-char-count">
                  {customAccessKey.length}/{SHARE_CUSTOM_KEY_MAX_LENGTH}
                </span>
              </div>
            </div>
          ) : null}
        </div>

        {/* 低频安全操作：更换访问网址（内联二次确认） */}
        <div className="share-rotate-section">
          {!rotateConfirmOpen ? (
            <div className="share-rotate-row">
              <span className="share-rotate-label">{text.shareLinks.rotateUrlSectionTitle}</span>
              <button
                type="button"
                className="btn-danger-soft btn-sm"
                disabled={rotateToken.isPending || updateLink.isPending}
                onClick={() => setRotateConfirmOpen(true)}
              >
                <RefreshCw size={14} aria-hidden="true" />
                {text.shareLinks.rotateUrlButton}
              </button>
            </div>
          ) : (
            <div className="share-rotate-confirm" role="alert">
              <span className="share-rotate-confirm-text">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{text.shareLinks.rotateUrlInlineWarn}</span>
              </span>
              <div className="share-rotate-confirm-actions">
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  disabled={rotateToken.isPending}
                  onClick={() => setRotateConfirmOpen(false)}
                >
                  {text.common.cancel}
                </button>
                <button
                  type="button"
                  className="btn-danger btn-sm"
                  disabled={rotateToken.isPending}
                  onClick={() => rotateToken.mutate()}
                >
                  {rotateToken.isPending ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                  {text.shareLinks.rotateUrlConfirm}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="modal-footer">
        <button type="button" className="btn-secondary" onClick={onClose}>
          {text.common.cancel}
        </button>
        <button type="submit" className="btn-primary" disabled={!canSave}>
          {updateLink.isPending ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
          {text.shareLinks.saveChanges}
        </button>
      </div>
    </DialogShell>
  );
}

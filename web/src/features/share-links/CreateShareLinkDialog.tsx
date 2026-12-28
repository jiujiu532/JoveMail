import { FormEvent, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Loader2, Search, Share2, X } from 'lucide-react';
import { toast } from 'sonner';
import type {
  BulkCreateShareLinksInput,
  BulkCreateShareLinksResponse,
  CreateShareLinkInput,
  MailboxInfo,
  PaginatedResponse,
  ShareAccessKeyMode,
  ShareLinkDTO
} from '../../api';
import { api, postJSON } from '../../api';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { isSelfBoundConnection } from '../../lib/remoteFamilies';
import { useMailPlanes } from '../../hooks/useMailPlanes';
import {
  DateTimePicker,
  DialogShell,
  IconButton,
  SegmentedTabs
} from '../../components/shared';
import { listRemoteConnections, remoteMailboxKeys } from '../remote-mailbox/remoteMailboxApi';
import type { RemoteConnection, RemoteFamily } from '../remote-mailbox/types';
import {
  customAccessKeyErrorText,
  DEFAULT_REMOTE_SHARE_FAMILIES,
  formatDateTimeLocal,
  formatRemoteProviderBadge,
  SHARE_CUSTOM_KEY_MAX_LENGTH,
  SHARE_MAX_BATCH_SIZE,
  SHARE_NOTE_MAX_LENGTH,
  shareErrorMessage,
  toRFC3339,
  validateCustomAccessKey
} from './shareUtils';

const MAILBOX_PICKER_PAGE_SIZE = 20;

export type CreateShareLinkDialogProps = {
  onClose: () => void;
  onCreatedSingle: (link: ShareLinkDTO) => void;
  onCreatedBatch: (result: BulkCreateShareLinksResponse) => void;
  initialResourceType?: 'mailbox' | 'remote_connection';
  initialSelectedRemotes?: RemoteConnection[];
  lockResourceType?: boolean;
};

type SelectedRemoteSummary = {
  id: number;
  address: string;
  provider_kind?: string;
  display_name?: string;
};

/** 统一创建分享链接弹窗：支持域名邮箱与自绑外部邮箱的单选/批量多选、三档提取码与备注。 */
export function CreateShareLinkDialog({
  onClose,
  onCreatedSingle,
  onCreatedBatch,
  initialResourceType,
  initialSelectedRemotes,
  lockResourceType = false
}: CreateShareLinkDialogProps) {
  const text = useText();
  const isZh = useAppStore((s) => s.language) === 'zh-CN';
  const defaultResourceType: 'mailbox' | 'remote_connection' =
    initialResourceType ?? (initialSelectedRemotes && initialSelectedRemotes.length > 0 ? 'remote_connection' : 'mailbox');

  const [resourceType, setResourceType] = useState<'mailbox' | 'remote_connection'>(defaultResourceType);
  const [selectedMailboxes, setSelectedMailboxes] = useState<Map<number, string>>(() => new Map());
  const [mailboxSearch, setMailboxSearch] = useState('');
  const mailboxQuery = useDeferredValue(mailboxSearch.trim());
  const [mailboxPage, setMailboxPage] = useState(1);

  const [selectedRemotes, setSelectedRemotes] = useState<Map<number, SelectedRemoteSummary>>(() => {
    const initial = new Map<number, SelectedRemoteSummary>();
    for (const conn of initialSelectedRemotes ?? []) {
      if (conn.id > 0 && initial.size < SHARE_MAX_BATCH_SIZE) {
        initial.set(conn.id, {
          id: conn.id,
          address: conn.address,
          provider_kind: conn.provider_kind,
          display_name: conn.display_name
        });
      }
    }
    return initial;
  });
  const [remoteSearch, setRemoteSearch] = useState('');
  const remoteQuery = useDeferredValue(remoteSearch.trim().toLowerCase());

  const [accessKeyMode, setAccessKeyMode] = useState<ShareAccessKeyMode>('auto');
  const [customAccessKey, setCustomAccessKey] = useState('');
  const [customKeyTouched, setCustomKeyTouched] = useState(false);
  const [expiresAt, setExpiresAt] = useState('');
  const [activePresetHours, setActivePresetHours] = useState<number | null>(null);
  const [note, setNote] = useState('');

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const mailPlanes = useMailPlanes();
  const enabledFamilies = useMemo<RemoteFamily[]>(() => {
    const serverFamilies = mailPlanes.data?.families;
    if (!Array.isArray(serverFamilies) || serverFamilies.length === 0) {
      return DEFAULT_REMOTE_SHARE_FAMILIES;
    }
    const byName = new Map(serverFamilies.map((row) => [row.family, row]));
    return DEFAULT_REMOTE_SHARE_FAMILIES.filter((family) => {
      const cfg = byName.get(family);
      return cfg ? cfg.bind_enabled !== false : true;
    });
  }, [mailPlanes.data?.families]);

  const outlookEnabled = enabledFamilies.includes('outlook');
  const gmailEnabled = enabledFamilies.includes('gmail');

  const mailboxes = useQuery({
    queryKey: ['mailboxes', 'share-links-create', mailboxQuery, mailboxPage],
    queryFn: () => {
      const params = new URLSearchParams({
        scope: 'own',
        page: String(mailboxPage),
        per_page: String(MAILBOX_PICKER_PAGE_SIZE)
      });
      if (mailboxQuery) params.set('q', mailboxQuery);
      return api<PaginatedResponse<MailboxInfo>>(`/api/mailboxes?${params.toString()}`);
    },
    enabled: resourceType === 'mailbox',
    placeholderData: keepPreviousData,
    retry: false
  });

  const outlookConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('outlook'),
    queryFn: () => listRemoteConnections('outlook'),
    enabled: resourceType === 'remote_connection' && outlookEnabled,
    retry: false
  });

  const gmailConnections = useQuery({
    queryKey: remoteMailboxKeys.connections('gmail'),
    queryFn: () => listRemoteConnections('gmail'),
    enabled: resourceType === 'remote_connection' && gmailEnabled,
    retry: false
  });

  // 仅展示当前账号已启用的自绑外部邮箱（排除号池租赁连接），并合并预选传入项避免加载闪烁
  const selfBoundRemotes = useMemo(() => {
    const byId = new Map<number, RemoteConnection>();
    if (outlookEnabled && Array.isArray(outlookConnections.data)) {
      for (const row of outlookConnections.data) {
        if (isSelfBoundConnection(row.access_mode)) byId.set(row.id, row);
      }
    }
    if (gmailEnabled && Array.isArray(gmailConnections.data)) {
      for (const row of gmailConnections.data) {
        if (isSelfBoundConnection(row.access_mode)) byId.set(row.id, row);
      }
    }
    for (const row of initialSelectedRemotes ?? []) {
      if (row.id > 0 && !byId.has(row.id) && isSelfBoundConnection(row.access_mode)) {
        byId.set(row.id, row);
      }
    }
    return Array.from(byId.values());
  }, [gmailConnections.data, gmailEnabled, initialSelectedRemotes, outlookConnections.data, outlookEnabled]);

  const filteredRemotes = useMemo(() => {
    if (!remoteQuery) return selfBoundRemotes;
    return selfBoundRemotes.filter((conn) => {
      const provider = formatRemoteProviderBadge(conn.provider_kind, isZh).toLowerCase();
      return (
        conn.address.toLowerCase().includes(remoteQuery) ||
        (conn.display_name || '').toLowerCase().includes(remoteQuery) ||
        provider.includes(remoteQuery) ||
        String(conn.id).includes(remoteQuery)
      );
    });
  }, [isZh, remoteQuery, selfBoundRemotes]);

  const remoteQueries = useMemo(() => {
    const active = [];
    if (outlookEnabled) active.push(outlookConnections);
    if (gmailEnabled) active.push(gmailConnections);
    return active;
  }, [gmailConnections, gmailEnabled, outlookConnections, outlookEnabled]);

  const remoteLoading = remoteQueries.length > 0 && remoteQueries.some((q) => q.isPending) && selfBoundRemotes.length === 0;
  const remoteAllError = remoteQueries.length > 0 && remoteQueries.every((q) => q.isError) && selfBoundRemotes.length === 0;

  useEffect(() => {
    setMailboxPage(1);
  }, [mailboxQuery]);

  useEffect(() => {
    // 仅在真实页数据返回后校对页码，避免 keepPreviousData 占位帧将新翻页拉回旧页
    if (!mailboxes.isPlaceholderData && mailboxes.data && mailboxes.data.page !== mailboxPage) {
      setMailboxPage(mailboxes.data.page);
    }
  }, [mailboxes.data, mailboxes.isPlaceholderData, mailboxPage]);

  const mailboxItems = useMemo(() => mailboxes.data?.items ?? [], [mailboxes.data?.items]);
  const mailboxTotal = mailboxes.data?.total ?? mailboxItems.length;
  const mailboxTotalPages = Math.max(1, mailboxes.data?.total_pages ?? 1);

  const selectedCount = resourceType === 'mailbox' ? selectedMailboxes.size : selectedRemotes.size;
  const isBatch = selectedCount >= 2;
  const atLimit = selectedCount >= SHARE_MAX_BATCH_SIZE;

  // 当前页（域名邮箱）全选 / 半选态
  const mailboxPageSelectedCount = useMemo(
    () => mailboxItems.filter((item) => selectedMailboxes.has(item.id)).length,
    [mailboxItems, selectedMailboxes]
  );
  const allMailboxPageSelected = mailboxItems.length > 0 && mailboxPageSelectedCount === mailboxItems.length;
  const someMailboxPageSelected = mailboxPageSelectedCount > 0 && !allMailboxPageSelected;

  // 过滤结果（外部邮箱）全选 / 半选态
  const remoteFilteredSelectedCount = useMemo(
    () => filteredRemotes.filter((conn) => selectedRemotes.has(conn.id)).length,
    [filteredRemotes, selectedRemotes]
  );
  const allFilteredRemotesSelected = filteredRemotes.length > 0 && remoteFilteredSelectedCount === filteredRemotes.length;
  const someFilteredRemotesSelected = remoteFilteredSelectedCount > 0 && !allFilteredRemotesSelected;

  const toggleMailbox = (mailbox: MailboxInfo) => {
    setSelectedMailboxes((prev) => {
      const next = new Map(prev);
      if (next.has(mailbox.id)) {
        next.delete(mailbox.id);
        return next;
      }
      if (next.size >= SHARE_MAX_BATCH_SIZE) {
        toast.warning(text.shareLinks.pickerMaxLimitHint);
        return prev;
      }
      next.set(mailbox.id, mailbox.email);
      return next;
    });
  };

  const toggleSelectMailboxPage = () => {
    if (mailboxItems.length === 0) return;
    let hitCap = false;
    setSelectedMailboxes((prev) => {
      const next = new Map(prev);
      if (allMailboxPageSelected) {
        for (const item of mailboxItems) next.delete(item.id);
        return next;
      }
      for (const item of mailboxItems) {
        if (next.has(item.id)) continue;
        if (next.size >= SHARE_MAX_BATCH_SIZE) {
          hitCap = true;
          break;
        }
        next.set(item.id, item.email);
      }
      return next;
    });
    if (hitCap) toast.warning(text.shareLinks.pickerMaxLimitHint);
  };

  const toggleRemote = (conn: RemoteConnection) => {
    setSelectedRemotes((prev) => {
      const next = new Map(prev);
      if (next.has(conn.id)) {
        next.delete(conn.id);
        return next;
      }
      if (next.size >= SHARE_MAX_BATCH_SIZE) {
        toast.warning(text.shareLinks.pickerMaxLimitHint);
        return prev;
      }
      next.set(conn.id, {
        id: conn.id,
        address: conn.address,
        provider_kind: conn.provider_kind,
        display_name: conn.display_name
      });
      return next;
    });
  };

  const toggleSelectFilteredRemotes = () => {
    if (filteredRemotes.length === 0) return;
    let hitCap = false;
    setSelectedRemotes((prev) => {
      const next = new Map(prev);
      if (allFilteredRemotesSelected) {
        for (const conn of filteredRemotes) next.delete(conn.id);
        return next;
      }
      for (const conn of filteredRemotes) {
        if (next.has(conn.id)) continue;
        if (next.size >= SHARE_MAX_BATCH_SIZE) {
          hitCap = true;
          break;
        }
        next.set(conn.id, {
          id: conn.id,
          address: conn.address,
          provider_kind: conn.provider_kind,
          display_name: conn.display_name
        });
      }
      return next;
    });
    if (hitCap) toast.warning(text.shareLinks.pickerMaxLimitHint);
  };

  const clearSelection = () => {
    if (resourceType === 'mailbox') {
      setSelectedMailboxes(new Map());
    } else {
      setSelectedRemotes(new Map());
    }
  };

  const customKeyError = accessKeyMode === 'custom' ? validateCustomAccessKey(customAccessKey) : null;
  const customKeyErrorMsg =
    accessKeyMode === 'custom' && (customKeyTouched || customAccessKey.length > 0)
      ? customAccessKeyErrorText(customAccessKey, text)
      : null;

  const create = useMutation({
    mutationFn: async () => {
      const trimmedNote = note.trim();
      const rfcExpires = toRFC3339(expiresAt);
      const customKey = accessKeyMode === 'custom' ? customAccessKey.trim() : undefined;

      if (resourceType === 'mailbox') {
        const ids = Array.from(selectedMailboxes.keys());
        if (ids.length === 0) throw new Error(text.shareLinks.mailboxIdRequired);
        if (ids.length === 1) {
          const payload: CreateShareLinkInput = {
            resource_type: 'mailbox',
            mailbox_id: ids[0],
            access_key_mode: accessKeyMode,
            ...(customKey ? { access_key: customKey } : {}),
            ...(rfcExpires ? { expires_at: rfcExpires } : {}),
            ...(trimmedNote ? { note: trimmedNote } : {})
          };
          const data = await postJSON<ShareLinkDTO>('/api/share-links', payload);
          return { kind: 'single' as const, data };
        }
        const payload: BulkCreateShareLinksInput = {
          resource_type: 'mailbox',
          mailbox_ids: ids,
          access_key_mode: accessKeyMode,
          ...(customKey ? { access_key: customKey } : {}),
          ...(rfcExpires ? { expires_at: rfcExpires } : {}),
          ...(trimmedNote ? { note: trimmedNote } : {})
        };
        const data = await postJSON<BulkCreateShareLinksResponse>('/api/share-links/bulk-create', payload);
        return { kind: 'batch' as const, data };
      }

      const ids = Array.from(selectedRemotes.keys());
      if (ids.length === 0) throw new Error(text.shareLinks.remoteConnectionIdRequired);
      if (ids.length === 1) {
        const payload: CreateShareLinkInput = {
          resource_type: 'remote_connection',
          remote_connection_id: ids[0],
          access_key_mode: accessKeyMode,
          ...(customKey ? { access_key: customKey } : {}),
          ...(rfcExpires ? { expires_at: rfcExpires } : {}),
          ...(trimmedNote ? { note: trimmedNote } : {})
        };
        const data = await postJSON<ShareLinkDTO>('/api/share-links', payload);
        return { kind: 'single' as const, data };
      }
      const payload: BulkCreateShareLinksInput = {
        resource_type: 'remote_connection',
        remote_connection_ids: ids,
        access_key_mode: accessKeyMode,
        ...(customKey ? { access_key: customKey } : {}),
        ...(rfcExpires ? { expires_at: rfcExpires } : {}),
        ...(trimmedNote ? { note: trimmedNote } : {})
      };
      const data = await postJSON<BulkCreateShareLinksResponse>('/api/share-links/bulk-create', payload);
      return { kind: 'batch' as const, data };
    },
    onSuccess: (result) => {
      if (result.kind === 'single') {
        toast.success(text.shareLinks.createdToast);
        onCreatedSingle(result.data);
        return;
      }
      const { created_count: createdCount, failed_count: failedCount } = result.data;
      if (failedCount > 0) {
        toast.warning(
          text.shareLinks.batchCreatedPartialToast
            .replace('{created}', String(createdCount))
            .replace('{failed}', String(failedCount))
        );
      } else {
        toast.success(text.shareLinks.batchCreatedToast.replace('{count}', String(createdCount)));
      }
      onCreatedBatch(result.data);
    },
    onError: (error) => toast.error(shareErrorMessage(error, text))
  });

  const canCreate =
    selectedCount >= 1 &&
    selectedCount <= SHARE_MAX_BATCH_SIZE &&
    (accessKeyMode !== 'custom' || customKeyError === null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (accessKeyMode === 'custom' && customKeyError !== null) {
      setCustomKeyTouched(true);
      return;
    }
    if (!canCreate || create.isPending) return;
    create.mutate();
  };

  const resourceTypeTabs = useMemo(
    () => [
      { value: 'mailbox' as const, label: text.shareLinks.typeMailbox },
      { value: 'remote_connection' as const, label: text.shareLinks.typeRemote }
    ],
    [text.shareLinks.typeMailbox, text.shareLinks.typeRemote]
  );

  const keyModeTabs = useMemo(
    () => [
      { value: 'auto' as const, label: text.shareLinks.keyModeAuto },
      { value: 'custom' as const, label: text.shareLinks.keyModeCustom },
      { value: 'none' as const, label: text.shareLinks.keyModeNone }
    ],
    [text.shareLinks.keyModeAuto, text.shareLinks.keyModeCustom, text.shareLinks.keyModeNone]
  );

  const expiryPresets = useMemo(
    () => [
      { hours: 24, label: text.shareLinks.preset24h },
      { hours: 24 * 7, label: text.shareLinks.preset7d },
      { hours: 24 * 30, label: text.shareLinks.preset30d }
    ],
    [text.shareLinks.preset24h, text.shareLinks.preset30d, text.shareLinks.preset7d]
  );

  const selectedPreviewItems = useMemo(() => {
    if (resourceType === 'mailbox') {
      return Array.from(selectedMailboxes.entries()).map(([id, email]) => ({ id, label: email }));
    }
    return Array.from(selectedRemotes.values()).map((item) => ({ id: item.id, label: item.address }));
  }, [resourceType, selectedMailboxes, selectedRemotes]);

  const removeSelectedItem = (id: number) => {
    if (resourceType === 'mailbox') {
      setSelectedMailboxes((prev) => {
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
    } else {
      setSelectedRemotes((prev) => {
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const batchKeyHint = isBatch
    ? accessKeyMode === 'auto'
      ? text.shareLinks.batchKeyAutoHint
      : accessKeyMode === 'custom'
        ? text.shareLinks.batchKeyCustomHint
        : text.shareLinks.batchKeyNoneHint
    : accessKeyMode === 'none'
      ? text.shareLinks.keyModeNoneHint
      : '';

  return (
    <DialogShell
      as="form"
      className="modal-panel automation-dialog share-link-create-dialog"
      titleId="share-link-create-title"
      descriptionId="share-link-create-desc"
      onClose={onClose}
      onSubmit={submit}
      initialFocusRef={searchInputRef}
    >
      <div className="modal-header">
        <div>
          <h2 id="share-link-create-title">{text.shareLinks.createTitle}</h2>
          <p id="share-link-create-desc">{text.shareLinks.createDesc}</p>
        </div>
        <IconButton title={text.common.close} onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>

      <div className="automation-form share-dialog-body">
        {lockResourceType ? (
          <div className="share-locked-type-bar">
            <span className="share-field-label">{text.shareLinks.resourceTypeLabel}</span>
            <span className="badge strong">
              {resourceType === 'remote_connection' ? text.shareLinks.typeRemote : text.shareLinks.typeMailbox}
            </span>
          </div>
        ) : (
          <div className="share-field-group">
            <span className="share-field-label">{text.shareLinks.resourceTypeLabel}</span>
            <SegmentedTabs
              variant="solid"
              size="sm"
              fullWidth
              value={resourceType}
              items={resourceTypeTabs}
              onValueChange={setResourceType}
              ariaLabel={text.shareLinks.resourceTypeLabel}
            />
          </div>
        )}

        {/* 多选邮箱选择器（域名邮箱 & 自绑外部邮箱统一形态，不使用 .inbox-scroll-list 防 0px 塌陷） */}
        <div className="share-picker">
          <label className="table-toolbar-search share-picker-search">
            <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="search"
              value={resourceType === 'mailbox' ? mailboxSearch : remoteSearch}
              onChange={(event) => {
                if (resourceType === 'mailbox') {
                  setMailboxSearch(event.target.value);
                } else {
                  setRemoteSearch(event.target.value);
                }
              }}
              placeholder={
                resourceType === 'mailbox'
                  ? text.shareLinks.pickerSearchMailboxPlaceholder
                  : text.shareLinks.remotePickerSearchPlaceholder
              }
              aria-label={
                resourceType === 'mailbox'
                  ? text.shareLinks.pickerSearchMailboxPlaceholder
                  : text.shareLinks.remotePickerSearchPlaceholder
              }
            />
            {(resourceType === 'mailbox' ? mailboxSearch : remoteSearch) ? (
              <button
                type="button"
                className="table-toolbar-search-clear"
                onClick={() => (resourceType === 'mailbox' ? setMailboxSearch('') : setRemoteSearch(''))}
                aria-label={text.common.clear}
                title={text.common.clear}
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : null}
          </label>

          <div className="share-picker-bar">
            <label className="share-picker-select-all">
              <input
                type="checkbox"
                checked={resourceType === 'mailbox' ? allMailboxPageSelected : allFilteredRemotesSelected}
                ref={(input) => {
                  if (input) {
                    input.indeterminate =
                      resourceType === 'mailbox' ? someMailboxPageSelected : someFilteredRemotesSelected;
                  }
                }}
                disabled={
                  resourceType === 'mailbox'
                    ? mailboxItems.length === 0
                    : filteredRemotes.length === 0
                }
                onChange={resourceType === 'mailbox' ? toggleSelectMailboxPage : toggleSelectFilteredRemotes}
              />
              <span>
                {resourceType === 'mailbox'
                  ? text.shareLinks.pickerSelectPage
                  : text.shareLinks.pickerSelectFiltered}
              </span>
            </label>

            <div className="share-picker-bar-right">
              <span className={`share-picker-count-pill${selectedCount > 0 ? ' is-active' : ''}${atLimit ? ' is-limit' : ''}`}>
                {text.shareLinks.pickerSelectedCount.replace('{count}', String(selectedCount))}
                {` / ${SHARE_MAX_BATCH_SIZE}`}
              </span>
              {selectedCount > 0 ? (
                <button type="button" className="share-picker-clear-btn" onClick={clearSelection}>
                  {text.shareLinks.pickerClearSelection}
                </button>
              ) : null}
            </div>
          </div>

          {resourceType === 'mailbox' ? (
            <>
              <div className="share-picker-list" role="group" aria-label={text.shareLinks.typeMailbox}>
                {mailboxes.isLoading ? (
                  <div className="share-picker-empty">{text.common.loading}</div>
                ) : mailboxes.isError ? (
                  <div className="share-picker-empty">
                    <span>{mailboxes.error instanceof Error ? mailboxes.error.message : text.common.retry}</span>
                    <button type="button" className="btn-secondary btn-sm" onClick={() => void mailboxes.refetch()}>
                      {text.common.retry}
                    </button>
                  </div>
                ) : mailboxItems.length === 0 ? (
                  <div className="share-picker-empty">
                    {mailboxQuery ? text.shareLinks.mailboxPickerSearchEmpty : text.shareLinks.mailboxPickerEmpty}
                  </div>
                ) : (
                  mailboxItems.map((mailbox) => {
                    const checked = selectedMailboxes.has(mailbox.id);
                    const rowDisabled = !checked && atLimit;
                    return (
                      <label
                        key={mailbox.id}
                        className={`share-picker-item${checked ? ' is-selected' : ''}${rowDisabled ? ' is-disabled' : ''}`}
                      >
                        <span className="share-picker-item-main">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={rowDisabled}
                            onChange={() => toggleMailbox(mailbox)}
                          />
                          <span className="share-picker-address">{mailbox.email}</span>
                        </span>
                        {typeof mailbox.message_count === 'number' ? (
                          <span className="share-picker-meta">
                            {isZh ? `${mailbox.message_count} 封` : `${mailbox.message_count} msg`}
                          </span>
                        ) : null}
                      </label>
                    );
                  })
                )}
              </div>

              {mailboxTotalPages > 1 ? (
                <div className="share-picker-pager">
                  <span className="share-picker-pager-info">
                    {isZh ? `共 ${mailboxTotal} 个` : `${mailboxTotal} total`}
                  </span>
                  <div className="share-picker-pager-controls">
                    <button
                      type="button"
                      className="share-picker-page-btn"
                      disabled={mailboxPage <= 1 || mailboxes.isFetching}
                      onClick={() => setMailboxPage((p) => Math.max(1, p - 1))}
                      aria-label={isZh ? '上一页' : 'Previous page'}
                    >
                      <ChevronLeft size={14} aria-hidden="true" />
                    </button>
                    <span className="share-picker-page-num">
                      {mailboxPage} / {mailboxTotalPages}
                    </span>
                    <button
                      type="button"
                      className="share-picker-page-btn"
                      disabled={mailboxPage >= mailboxTotalPages || mailboxes.isFetching}
                      onClick={() => setMailboxPage((p) => Math.min(mailboxTotalPages, p + 1))}
                      aria-label={isZh ? '下一页' : 'Next page'}
                    >
                      <ChevronRight size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <div className="share-picker-list" role="group" aria-label={text.shareLinks.typeRemote}>
              {remoteLoading ? (
                <div className="share-picker-empty">{text.common.loading}</div>
              ) : remoteAllError ? (
                <div className="share-picker-empty">
                  <span>{text.shareLinks.remotePickerLoadFailed}</span>
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    onClick={() => {
                      if (outlookEnabled) void outlookConnections.refetch();
                      if (gmailEnabled) void gmailConnections.refetch();
                    }}
                  >
                    {text.common.retry}
                  </button>
                </div>
              ) : filteredRemotes.length === 0 ? (
                <div className="share-picker-empty">
                  {selfBoundRemotes.length === 0
                    ? text.shareLinks.remotePickerEmpty
                    : text.shareLinks.remotePickerSearchEmpty}
                </div>
              ) : (
                filteredRemotes.map((conn) => {
                  const checked = selectedRemotes.has(conn.id);
                  const rowDisabled = !checked && atLimit;
                  const badge = formatRemoteProviderBadge(conn.provider_kind, isZh);
                  return (
                    <label
                      key={conn.id}
                      className={`share-picker-item${checked ? ' is-selected' : ''}${rowDisabled ? ' is-disabled' : ''}`}
                    >
                      <span className="share-picker-item-main">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={rowDisabled}
                          onChange={() => toggleRemote(conn)}
                        />
                        <span className="badge strong">{badge}</span>
                        <span className="share-picker-address">{conn.address}</span>
                      </span>
                      {conn.display_name ? (
                        <span className="share-picker-meta">{conn.display_name}</span>
                      ) : null}
                    </label>
                  );
                })
              )}
            </div>
          )}

          {selectedPreviewItems.length > 0 ? (
            <div className="share-picker-selected-strip" aria-live="polite">
              <div className="share-picker-selected-chips">
                {selectedPreviewItems.slice(0, 3).map((item) => (
                  <span key={item.id} className="share-picker-chip">
                    <span className="share-picker-chip-text" title={item.label}>{item.label}</span>
                    <button
                      type="button"
                      className="share-picker-chip-remove"
                      onClick={() => removeSelectedItem(item.id)}
                      aria-label={`${text.common.delete} ${item.label}`}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                ))}
                {selectedPreviewItems.length > 3 ? (
                  <span className="share-picker-chip is-overflow">
                    +{selectedPreviewItems.length - 3}
                  </span>
                ) : null}
              </div>
              {atLimit ? (
                <span className="share-picker-limit-note">{text.shareLinks.pickerMaxLimitHint}</span>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* 提取码 3 选 1（默认随机 8 位短码） */}
        <div className="share-field-group">
          <span className="share-field-label">{text.shareLinks.accessKeySetting}</span>
          <SegmentedTabs
            variant="solid"
            size="sm"
            fullWidth
            value={accessKeyMode}
            items={keyModeTabs}
            onValueChange={(next) => {
              setAccessKeyMode(next);
              if (next !== 'custom') setCustomKeyTouched(false);
            }}
            ariaLabel={text.shareLinks.accessKeySetting}
          />

          {accessKeyMode === 'custom' ? (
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

          {batchKeyHint ? (
            <p className="share-field-hint">{batchKeyHint}</p>
          ) : null}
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

        {/* 备注（可选） */}
        <div className="share-field-group">
          <div className="share-field-label-row">
            <label htmlFor="share-create-note" className="share-field-label">
              {text.shareLinks.noteLabel}
            </label>
            {note.length > 0 ? (
              <span className="share-char-count">
                {note.length}/{SHARE_NOTE_MAX_LENGTH}
              </span>
            ) : null}
          </div>
          <input
            id="share-create-note"
            type="text"
            className="input"
            value={note}
            maxLength={SHARE_NOTE_MAX_LENGTH}
            placeholder={text.shareLinks.notePlaceholder}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
      </div>

      <div className="modal-footer">
        <button type="button" className="btn-secondary" onClick={onClose}>
          {text.common.cancel}
        </button>
        <button type="submit" className="btn-primary" disabled={create.isPending || !canCreate}>
          {create.isPending ? <Loader2 size={16} className="animate-spin" /> : <Share2 size={16} />}
          {isBatch
            ? text.shareLinks.batchCreateButton.replace('{count}', String(selectedCount))
            : text.common.create}
        </button>
      </div>
    </DialogShell>
  );
}

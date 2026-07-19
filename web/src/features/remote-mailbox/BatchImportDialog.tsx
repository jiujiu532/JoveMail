import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileUp } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { DialogShell, SelectDropdown } from '../../components/shared';
import { Button } from '../../components/ui';
import { defaultScopesFor, isProviderAllowed, secretKindFor } from './familyConfig';
import { fileContentToImportText, isSupportedImportFile } from './importFile';
import { batchImportRemoteConnections, listRemoteGroups, listRemoteTags, remoteMailboxKeys } from './remoteMailboxApi';
import type { CreateConnectionInput, FamilyConfig, ProviderKind } from './types';

type Props = {
  open: boolean;
  config: FamilyConfig;
  onClose: () => void;
};

type ParsedLine = {
  raw: string;
  input?: CreateConnectionInput;
  error?: string;
};

function parseImportLines(text: string, family: FamilyConfig['family'], defaultProvider: ProviderKind): ParsedLine[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((raw) => {
      const parts = raw.split('----').map((part) => part.trim());
      if (parts.length < 2) {
        return { raw, error: '格式错误：至少需要 邮箱----凭据' };
      }
      const address = parts[0].toLowerCase();
      if (!address.includes('@')) {
        return { raw, error: '邮箱地址无效' };
      }
      if (family === 'gmail') {
        const secret = parts[1];
        if (!secret) return { raw, error: '缺少 App Password' };
        return {
          raw,
          input: {
            provider_kind: defaultProvider,
            address,
            secret,
            secret_kind: secretKindFor(defaultProvider)
          }
        };
      }
      // Outlook: email----password----client_id----refresh_token OR email----client_id----refresh_token OR email----refresh_token----client_id
      let clientId = '';
      let refreshToken = '';
      if (parts.length >= 4) {
        clientId = parts[2];
        refreshToken = parts[3];
      } else if (parts.length === 3) {
        // Heuristic: longer token-like segment is refresh_token
        if (parts[1].length >= parts[2].length) {
          refreshToken = parts[1];
          clientId = parts[2];
        } else {
          clientId = parts[1];
          refreshToken = parts[2];
        }
      } else {
        return { raw, error: 'Outlook 需要 client_id 与 refresh_token' };
      }
      if (!clientId || !refreshToken) {
        return { raw, error: 'Outlook 需要 client_id 与 refresh_token' };
      }
      const provider: ProviderKind = 'microsoft_graph';
      if (!isProviderAllowed(family, provider)) {
        return { raw, error: 'Provider 不属于当前模块' };
      }
      return {
        raw,
        input: {
          provider_kind: provider,
          address,
          secret: refreshToken,
          secret_kind: 'oauth_refresh',
          client_id: clientId,
          scopes: defaultScopesFor(provider)
        }
      };
    });
}

export function BatchImportDialog({ open, config, onClose }: Props) {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [groupId, setGroupId] = useState<number | ''>('');
  const [tagId, setTagId] = useState<number | ''>('');
  const [fileName, setFileName] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [results, setResults] = useState<Array<{ address: string; status: string; error?: string }>>([]);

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
    setText('');
    setNote('');
    setGroupId('');
    setTagId('');
    setFileName('');
    setDragOver(false);
    setResults([]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [open]);

  const parsed = useMemo(
    () => parseImportLines(text, config.family, config.defaultProvider),
    [config.defaultProvider, config.family, text]
  );
  const validInputs = parsed.filter((item) => item.input).map((item) => item.input!) as CreateConnectionInput[];

  const loadFile = async (file: File) => {
    if (!isSupportedImportFile(file)) {
      toast.error('仅支持 .txt / .json 文件');
      return;
    }
    try {
      const raw = await file.text();
      const next = fileContentToImportText(raw, file.name);
      if (!next.trim()) {
        toast.error('文件为空或无法识别账号内容');
        return;
      }
      setText(next);
      setFileName(file.name);
      setResults([]);
      const lineCount = next.split(/\r?\n/).filter((line) => line.trim()).length;
      toast.success(`已载入 ${file.name}（${lineCount} 行）`);
    } catch {
      toast.error('读取文件失败');
    }
  };

  const importMutation = useMutation({
    mutationFn: async () => {
      if (validInputs.length === 0) throw new Error('没有可导入的有效行');
      const payload = validInputs.slice(0, 50).map((item) => ({
        ...item,
        note: note.trim() || undefined,
        group_id: groupId === '' ? undefined : Number(groupId),
        tag_ids: tagId === '' ? undefined : [Number(tagId)]
      }));
      return batchImportRemoteConnections(config.family, payload);
    },
    onSuccess: async (data) => {
      const rows = Array.isArray(data.results) ? data.results : [];
      setResults(rows.map((row) => ({ address: row.address, status: row.status, error: row.error })));
      const created = rows.filter((row) => row.status === 'created').length;
      toast.success(`导入完成：成功 ${created} / ${rows.length}`);
      await queryClient.invalidateQueries({ queryKey: ['remote-connections', config.family] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  if (!open) return null;

  const hint =
    config.family === 'gmail'
      ? '账号提取规则：每行 邮箱----AppPassword'
      : '账号提取规则：每行 邮箱----密码----client_id----refresh_token 或 邮箱----client_id----refresh_token（密码可选，仅保存 client_id/refresh_token）';

  return (
    <DialogShell
      open={open}
      onClose={onClose}
      className="modal-panel remote-dialog-panel remote-import-dialog"
      titleId="remote-import-title"
      ariaLabel="导入邮箱账号"
    >
      <div className="remote-dialog-header">
        <h2 id="remote-import-title">导入邮箱账号</h2>
        <Button variant="ghost" size="sm" onClick={onClose}>
          关闭
        </Button>
      </div>

      <div className="remote-import-grid">
        <label className="api-key-field">
          <span>选择分组</span>
          <SelectDropdown
            className="form-select-dropdown"
            value={groupId === '' ? '' : String(groupId)}
            ariaLabel="选择分组"
            onChange={(value) => setGroupId(value ? Number(value) : '')}
            options={[
              { value: '', label: '不分组' },
              ...(groups.data || []).map((group) => ({ value: String(group.id), label: group.name }))
            ]}
          />
        </label>
        <label className="api-key-field">
          <span>邮箱类型</span>
          <input className="input" value={config.pageTitle} readOnly />
        </label>
        <label className="api-key-field">
          <span>备注</span>
          <input className="input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="可选，写入本次新增账号" />
        </label>
        <label className="api-key-field">
          <span>标签</span>
          <SelectDropdown
            className="form-select-dropdown"
            value={tagId === '' ? '' : String(tagId)}
            ariaLabel="选择标签"
            onChange={(value) => setTagId(value ? Number(value) : '')}
            options={[
              { value: '', label: '未选择标签' },
              ...(tags.data || []).map((tag) => ({ value: String(tag.id), label: tag.name }))
            ]}
          />
        </label>

        <div className="api-key-field remote-import-account-field">
          <div className="remote-import-account-head">
            <span>账号信息</span>
            <div className="remote-import-file-actions">
              {fileName ? <span className="remote-import-file-name" title={fileName}>{fileName}</span> : null}
              <Button
                variant="secondary"
                size="sm"
                leadingIcon={<FileUp size={14} />}
                onClick={() => fileInputRef.current?.click()}
              >
                选择文件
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
              rows={12}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                if (fileName) setFileName('');
              }}
              placeholder={`${hint}\n\n也可直接粘贴，或拖入 / 选择 .txt / .json 文件`}
            />
            {dragOver ? (
              <div className="remote-import-drop-mask" aria-hidden>
                松开以载入文件
              </div>
            ) : null}
          </div>
          <span className="automation-hint">
            {hint}。支持粘贴、拖入或选择 .txt / .json 文件（内容按账号格式解析）。最多 50 行；失败行单独返回，不会回显凭据。
          </span>
        </div>
      </div>

      {results.length > 0 ? (
        <div className="remote-import-results">
          {results.map((row, index) => (
            <div key={`${row.address}-${index}`} className={row.status === 'created' ? 'is-ok' : 'is-bad'}>
              <strong>{row.address || `(行 ${index + 1})`}</strong> · {row.status}
              {row.error ? ` · ${row.error}` : ''}
            </div>
          ))}
        </div>
      ) : null}

      <div className="remote-dialog-actions">
        <Button variant="secondary" onClick={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          disabled={importMutation.isPending || validInputs.length === 0}
          onClick={() => importMutation.mutate()}
        >
          导入 {validInputs.length > 0 ? `(${Math.min(validInputs.length, 50)})` : ''}
        </Button>
      </div>
    </DialogShell>
  );
}

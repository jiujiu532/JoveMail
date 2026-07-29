import { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { toast } from 'sonner';
import { DialogShell, Field } from '../../components/shared';
import { Button } from '../../components/ui';
import { exportSelectedRemoteConnections, verifyRemoteExportPassword } from './remoteMailboxApi';
import type { FamilyConfig } from './types';

type Props = {
  open: boolean;
  config: FamilyConfig;
  connectionIds: number[];
  onClose: () => void;
};

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function ExportCredentialsDialog({ open, config, connectionIds, onClose }: Props) {
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) {
      setPassword('');
      setPending(false);
    }
  }, [open]);

  if (!open) return null;

  const submit = async () => {
    if (!password.trim() || connectionIds.length === 0 || pending) return;
    setPending(true);
    try {
      const verified = await verifyRemoteExportPassword(password);
      const text = await exportSelectedRemoteConnections(config.family, connectionIds, verified.verify_token);
      const exported = text.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
      if (exported === 0) {
        toast.error('没有可导出的连接（可能已删除或无权访问）');
        return;
      }
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
      downloadTextFile(`remote_connections_${config.family}_${stamp}.txt`, text);
      toast.success(
        exported === connectionIds.length
          ? `已导出 ${exported} 个连接凭据`
          : `已导出 ${exported}/${connectionIds.length} 个连接凭据`
      );
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '导出失败');
    } finally {
      setPending(false);
    }
  };

  return (
    <DialogShell
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      className="modal-panel remote-dialog-panel"
      titleId="remote-export-title"
      ariaLabel="导出远程连接凭据"
    >
      <div className="remote-dialog-header">
        <div>
          <h2 id="remote-export-title">导出凭据</h2>
          <p>
            将导出已选 {connectionIds.length} 个{config.pageTitle}连接为 TXT（email----password----client_id----refresh_token）。
            需再次输入登录密码。
          </p>
        </div>
        <Button variant="ghost" size="sm" leadingIcon={<X size={14} />} onClick={onClose} disabled={pending} aria-label="关闭">
          关闭
        </Button>
      </div>

      <div className="remote-dialog-body" style={{ display: 'grid', gap: 12 }}>
        <Field
          label="登录密码"
          type="password"
          value={password}
          onChange={setPassword}
          required
          hint="仅用于二次验证，不会写入导出文件。"
        />
        <div className="table-actions" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" size="sm" onClick={onClose} disabled={pending}>
            取消
          </Button>
          <Button
            variant="primary"
            size="sm"
            leadingIcon={<Download size={14} />}
            disabled={pending || !password.trim() || connectionIds.length === 0}
            onClick={() => {
              void submit();
            }}
          >
            {pending ? '导出中…' : '验证并下载'}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}

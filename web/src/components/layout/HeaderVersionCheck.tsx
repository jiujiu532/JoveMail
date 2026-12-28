import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, ExternalLink, RefreshCw, Sparkles } from 'lucide-react';
import type { User } from '../../api';
import { api } from '../../api';
import { isSiteRoot } from '../../features/admin/permissions';
import { getVersionInfo } from '../../lib/openapiClient';
import { useText } from '../../locales';

type UpdateInfo = {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseURL: string;
};

export function HeaderVersionCheck({ user }: { user?: User }) {
  const text = useText();
  const [versionInfo, setVersionInfo] = useState<Awaited<ReturnType<typeof getVersionInfo>> | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateCheckFailed, setUpdateCheckFailed] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  // /api/version/check 仅对站长 Root 开放，普通管理员不可展示与请求。
  const canCheckVersion = Boolean(user && isSiteRoot(user));
  const currentVersion = versionInfo?.version || updateInfo?.currentVersion;
  const currentVersionLabel = currentVersion ? `v${currentVersion}` : '...';
  const latestVersionLabel = updateInfo?.latestVersion ? `v${updateInfo.latestVersion}` : '';
  const updateStatus = updateCheckFailed ? 'error' : updateInfo?.updateAvailable ? 'available' : updateInfo ? 'current' : 'idle';

  useEffect(() => {
    if (!canCheckVersion || versionInfo) return;
    getVersionInfo()
      .then(setVersionInfo)
      .catch(() => {});
  }, [canCheckVersion, versionInfo]);

  const checkUpdate = useCallback(async () => {
    if (!canCheckVersion) return;
    setCheckingUpdate(true);
    setUpdateCheckFailed(false);
    try {
      const result = await api<UpdateInfo>('/api/version/check', { method: 'GET' });
      setUpdateInfo(result);
    } catch {
      setUpdateCheckFailed(true);
    } finally {
      setCheckingUpdate(false);
    }
  }, [canCheckVersion]);

  if (!canCheckVersion) return null;

  return (
    <div className="header-account-version" role="group" aria-label={text.settings.version}>
      <div className="settings-version-row">
        <span className="settings-version-value">{currentVersionLabel}</span>
        <button
          className="settings-version-refresh"
          type="button"
          title={text.settings.checkUpdate}
          aria-label={text.settings.checkUpdate}
          disabled={checkingUpdate}
          onClick={checkUpdate}
        >
          <RefreshCw className={checkingUpdate ? 'settings-version-refresh-spin' : undefined} size={12} />
        </button>
      </div>
      {updateStatus !== 'idle' && (
        <div className={`settings-version-card settings-version-card-${updateStatus}`}>
          <span className="settings-version-card-icon" aria-hidden>
            {updateStatus === 'available' ? <Sparkles size={14} /> : updateStatus === 'error' ? <AlertCircle size={14} /> : <CheckCircle2 size={14} />}
          </span>
          <span className="settings-version-card-copy">
            <strong>
              {updateStatus === 'available'
                ? text.settings.updateReadyTitle.replace('{version}', latestVersionLabel)
                : updateStatus === 'error'
                  ? text.settings.updateCheckFailed
                  : text.settings.updateCurrentTitle}
            </strong>
          </span>
          {updateStatus === 'available' && (
            <a
              className="settings-version-card-action"
              href={updateInfo?.releaseURL || 'https://github.com/jovemail/JoveMail/releases'}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>{text.settings.viewRelease}</span>
              <ExternalLink size={13} />
            </a>
          )}
        </div>
      )}
    </div>
  );
}

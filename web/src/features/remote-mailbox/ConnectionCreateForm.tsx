import { Link2 } from 'lucide-react';
import { InfoTip, SelectDropdown } from '../../components/shared';
import { defaultScopesFor } from './familyConfig';
import type { FamilyConfig, ProviderKind } from './types';

type Props = {
  config: FamilyConfig;
  providerKind: ProviderKind;
  showAdvanced: boolean;
  address: string;
  secret: string;
  displayName: string;
  clientId: string;
  scopes: string;
  resource: string;
  proxyUrl: string;
  onProviderKindChange: (value: ProviderKind) => void;
  onShowAdvancedChange: (value: boolean) => void;
  onAddressChange: (value: string) => void;
  onSecretChange: (value: string) => void;
  onDisplayNameChange: (value: string) => void;
  onClientIdChange: (value: string) => void;
  onScopesChange: (value: string) => void;
  onResourceChange: (value: string) => void;
  onProxyUrlChange: (value: string) => void;
};

export function ConnectionCreateForm({
  config,
  providerKind,
  showAdvanced,
  address,
  secret,
  displayName,
  clientId,
  scopes,
  resource,
  proxyUrl,
  onProviderKindChange,
  onShowAdvancedChange,
  onAddressChange,
  onSecretChange,
  onDisplayNameChange,
  onClientIdChange,
  onScopesChange,
  onResourceChange,
  onProxyUrlChange
}: Props) {
  const visibleProviders = config.providers.filter((item) => showAdvanced || !item.advanced);
  const providerMeta = config.providers.find((item) => item.value === providerKind);

  return (
    <section className="automation-compose panel-inset">
      <div className="automation-compose-title">
        <Link2 size={16} />
        <span>新建 {config.family === 'gmail' ? 'Gmail' : 'Outlook'} 连接</span>
        <InfoTip text="添加后点「同步」才会拉取邮件。导入邮件在连接阅读器中查看，不会进入本地域名 Inbox 授权路径。" />
      </div>

      <div className="automation-form-grid">
        <label className="api-key-field">
          <span className="field-label-with-tip">
            Provider
            <InfoTip text={providerMeta?.hint || '仅显示当前模块允许的 Provider。'} />
          </span>
          <SelectDropdown
            className="form-select-dropdown"
            value={providerKind}
            ariaLabel="Provider"
            onChange={(next) => {
              const matched = config.providers.find((item) => item.value === next);
              if (!matched) return;
              onProviderKindChange(matched.value);
              onScopesChange(defaultScopesFor(matched.value));
            }}
            options={visibleProviders.map((item) => ({ value: item.value, label: item.label }))}
          />
        </label>

        {config.family === 'gmail' ? (
          <label className="api-key-field remote-advanced-toggle">
            <span className="field-label-with-tip">
              高级选项
              <InfoTip text="通用 IMAP 仅作为 Gmail 页高级兼容项，不单独占侧边栏。" />
            </span>
            <label className="remote-checkbox-row">
              <input
                type="checkbox"
                checked={showAdvanced}
                onChange={(event) => {
                  const checked = event.target.checked;
                  onShowAdvancedChange(checked);
                  if (!checked && providerKind === 'generic_imap') {
                    onProviderKindChange('gmail_imap');
                    onScopesChange('');
                  }
                }}
              />
              <span>显示通用 IMAP</span>
            </label>
          </label>
        ) : null}

        <label className="api-key-field">
          <span>显示名称（可选）</span>
          <input
            className="input"
            value={displayName}
            onChange={(event) => onDisplayNameChange(event.target.value)}
            placeholder={config.family === 'gmail' ? '工作 Gmail' : '工作 Outlook'}
          />
        </label>

        <label className="api-key-field">
          <span>邮箱地址</span>
          <input
            className="input"
            value={address}
            onChange={(event) => onAddressChange(event.target.value)}
            placeholder={config.addressPlaceholder}
          />
        </label>

        {config.supportsCredentialsUpdate ? (
          <label className="api-key-field">
            <span className="field-label-with-tip">
              Client ID
              <InfoTip text="与 refresh token 绑定的应用 client_id。" />
            </span>
            <input
              className="input mono-input"
              value={clientId}
              onChange={(event) => onClientIdChange(event.target.value)}
              placeholder="Azure / Microsoft app client_id"
              autoComplete="off"
            />
          </label>
        ) : null}

        <label className="api-key-field">
          <span className="field-label-with-tip">
            {config.secretLabel(providerKind)}
            <InfoTip text={providerMeta?.hint || '凭据加密保存，列表不会完整回显。'} />
          </span>
          <input
            className="input"
            type="password"
            value={secret}
            onChange={(event) => onSecretChange(event.target.value)}
            placeholder={providerMeta?.hint}
            autoComplete="off"
          />
        </label>

        {config.supportsCredentialsUpdate ? (
          <>
            <label className="api-key-field">
              <span>Scopes</span>
              <input className="input mono-input" value={scopes} onChange={(event) => onScopesChange(event.target.value)} />
            </label>
            <label className="api-key-field">
              <span>Resource（可选）</span>
              <input
                className="input mono-input"
                value={resource}
                onChange={(event) => onResourceChange(event.target.value)}
              />
            </label>
          </>
        ) : null}

        <label className="api-key-field">
          <span className="field-label-with-tip">
            出站代理（可选）
            <InfoTip text="Token 刷新与 Graph/IMAP 取信走同一代理。支持 http/https/socks5；可用 {mail} 代入邮箱地址。含密码时仅写入，列表只显示脱敏 host。" />
          </span>
          <input
            className="input mono-input"
            value={proxyUrl}
            onChange={(event) => onProxyUrlChange(event.target.value)}
            placeholder="socks5://user:pass@host:1080 或 http://{mail}:pass@host:8080"
            autoComplete="off"
          />
        </label>
      </div>
      <p className="automation-hint">{providerMeta?.hint}</p>
    </section>
  );
}

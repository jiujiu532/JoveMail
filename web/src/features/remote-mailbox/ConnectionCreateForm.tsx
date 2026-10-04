import { Link2 } from 'lucide-react';
import { InfoTip, SelectDropdown } from '../../components/shared';
import { useText } from '../../locales';
import { defaultScopesFor, localizeFamily } from './familyConfig';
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
  const text = useText();
  const family = localizeFamily(config, text);
  const copy = text.remoteMailbox;
  const visibleProviders = family.providers.filter((item) => showAdvanced || !item.advanced);
  const providerMeta = family.providers.find((item) => item.value === providerKind);

  return (
    <section className="automation-compose panel-inset">
      <div className="automation-compose-title">
        <Link2 size={16} />
        <span>{copy.createFormTitle.replace('{family}', config.family === 'gmail' ? 'Gmail' : 'Outlook')}</span>
        <InfoTip text={copy.createFormTip} />
      </div>

      <div className="automation-form-grid">
        <label className="api-key-field">
          <span className="field-label-with-tip">
            Provider
            <InfoTip text={providerMeta?.hint || copy.providerHintFallback} />
          </span>
          <SelectDropdown
            className="form-select-dropdown"
            value={providerKind}
            ariaLabel="Provider"
            onChange={(next) => {
              const matched = family.providers.find((item) => item.value === next);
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
              {copy.advancedOptions}
              <InfoTip text={copy.advancedImapTip} />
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
              <span>{copy.showGenericImap}</span>
            </label>
          </label>
        ) : null}

        <label className="api-key-field">
          <span>{copy.displayNameOptional}</span>
          <input
            className="input"
            value={displayName}
            onChange={(event) => onDisplayNameChange(event.target.value)}
            placeholder={config.family === 'gmail' ? copy.displayNameGmail : copy.displayNameOutlook}
          />
        </label>

        <label className="api-key-field">
          <span>{copy.address}</span>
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
              <InfoTip text={copy.clientIdTip} />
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
            {family.secretLabel(providerKind)}
            <InfoTip text={providerMeta?.hint || copy.secretHintFallback} />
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
              <span>{copy.resourceOptional}</span>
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
            {copy.proxyOptional}
            <InfoTip text={copy.proxyTip} />
          </span>
          <input
            className="input mono-input"
            value={proxyUrl}
            onChange={(event) => onProxyUrlChange(event.target.value)}
            placeholder={copy.proxyPlaceholder}
            autoComplete="off"
          />
        </label>
      </div>
      <p className="automation-hint">{providerMeta?.hint}</p>
    </section>
  );
}

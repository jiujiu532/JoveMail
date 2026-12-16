import { useEffect } from 'react';
import { useText } from '../../locales';
import { useAppStore } from '../../store';

export type ApiKeySelectorProps = {
  value: string;
  onChange: (value: string) => void;
  onStatusChange?: (status: ApiKeySelectorStatus) => void;
  placeholder?: string;
};

type ApiKeyMode = 'manual' | 'saved';

export type ApiKeySelectorStatus = {
  mode: ApiKeyMode;
  selectedKeyId: string;
  revealLoading: boolean;
  revealFailed: boolean;
  hasSavedSelection: boolean;
};

const MANUAL_STATUS: ApiKeySelectorStatus = {
  mode: 'manual',
  selectedKeyId: '',
  revealLoading: false,
  revealFailed: false,
  hasSavedSelection: false
};

export function ApiKeySelector({ value, onChange, onStatusChange, placeholder }: ApiKeySelectorProps) {
  const text = useText();
  const isEn = useAppStore((s) => s.language) === 'en-US';
  const setPage = useAppStore((s) => s.setPage);

  // 服务端仅保存 API 密钥哈希，不再发起必然 409 的 /reveal 请求；统一由用户粘贴已保存密钥或前往新建。
  useEffect(() => {
    onStatusChange?.(MANUAL_STATUS);
  }, [onStatusChange]);

  return (
    <div className="api-key-selector">
      <div className="api-key-selector-control">
        <input
          type="password"
          className="input"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder || text.apiDocs.apiKeyPlaceholder}
          aria-label={text.apiDocs.apiKey}
          autoComplete="off"
        />
      </div>

      <p className="api-key-selector-note">
        {isEn
          ? 'API keys are stored as hashes and cannot be revealed again. Paste your saved key, or '
          : 'API 密钥以哈希形式存储，无法从服务端找回。请粘贴创建时保存的密钥，或'}
        <button
          type="button"
          className="underline underline-offset-2 text-[var(--focus)] hover:opacity-80 cursor-pointer"
          onClick={() => setPage('api-keys')}
        >
          {isEn ? 'create a new key' : '前往创建新密钥'}
        </button>
        {isEn ? '.' : '。'}
      </p>
    </div>
  );
}

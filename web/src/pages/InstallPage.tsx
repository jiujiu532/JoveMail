import { useId, useRef, useState, useEffect, useCallback, type FormEvent } from 'react';
import type { ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Check, Clock3, Database, ExternalLink, Globe2, Lock, RefreshCw, Server, Shield } from 'lucide-react';
import { toast } from 'sonner';
import type { InstallDNSCheckResult, InstallResult, InstallStatus } from '../api';
import { postJSON } from '../api';
import { PublicHeaderTools } from '../components/layout/PublicHeaderTools';
import { useText } from '../locales';
import {
  COMMON_BUSINESS_TIMEZONES,
  describeSiteMidnightConversion,
  detectBrowserTimezone,
  isValidCanonicalIANATimezone,
} from '../lib/businessTimezone';
import { notifySuccess } from '../lib/feedback';
import { useAppStore } from '../store';
import { AppLogo, CodeBlock, InfoTip, LoadingIndicator, SegmentedTabs, SelectDropdown, StatusPill } from '../components/shared';
import { StepIndicator } from './InstallStepIndicator';
import { DNSCheckDetails } from './InstallDNSVerify';
import { installDNSMessage } from './installDNSMessage';
import '../styles/auth.css';

type InstallForm = {
  admin_email: string;
  admin_password: string;
  database_driver: string;
  database_url: string;
  database_host: string;
  database_port: string;
  database_name: string;
  database_user: string;
  database_password: string;
  database_sslmode: string;
  public_base_url: string;
  mail_hostname: string;
  expected_mx: string;
  setup_domain: string;
  server_ip: string;
  check_wildcard: boolean;
  http_addr: string;
  smtp_addr: string;
  frontend_dist: string;
  business_timezone: string;
  dev_mode: boolean;
};

type DNSState = {
  key: string;
  result: InstallDNSCheckResult;
};

type InstallFieldErrors = Partial<Record<'admin_email' | 'admin_password' | 'public_base_url' | 'smtp_addr' | 'business_timezone', string>>;

const INSTALL_FORM_KEY = 'jovemail:install-form';
const CUSTOM_TIMEZONE_OPTION = '__custom__';

type TimezoneSource = 'none' | 'browser' | 'host' | 'user';

function detectInitialTimezoneSource(status?: InstallStatus): TimezoneSource {
  try {
    const raw = sessionStorage.getItem(INSTALL_FORM_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed?.business_timezone === 'string' && isValidCanonicalIANATimezone(parsed.business_timezone)) {
        return 'user';
      }
    }
  } catch {
    // ignore storage errors
  }
  const hostTZ = status?.suggested_timezone?.trim() || '';
  if (hostTZ && isValidCanonicalIANATimezone(hostTZ)) return 'host';
  if (detectBrowserTimezone()) return 'browser';
  return 'none';
}

export function InstallPage({
  status,
  onDone,
  onCompleted,
}: {
  status?: InstallStatus;
  onDone: () => void;
  onCompleted?: (result: InstallResult) => void;
}) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const isZh = language === 'zh-CN';
  const installButtonRef = useRef<HTMLButtonElement>(null);
  const dnsCheckButtonRef = useRef<HTMLButtonElement>(null);
  const runtimeConfigLocked = Boolean(status?.deployment?.config_locked);
  const [mailHostEdited, setMailHostEdited] = useState(false);
  const [timezoneSource, setTimezoneSource] = useState<TimezoneSource>(() => detectInitialTimezoneSource(status));
  const [form, setForm] = useState<InstallForm>(() => loadInstallForm(status));
  const [customTimezoneMode, setCustomTimezoneMode] = useState<boolean>(() => {
    const initial = form.business_timezone.trim();
    return Boolean(initial) && !COMMON_BUSINESS_TIMEZONES.some((opt) => opt.value === initial);
  });
  const [dnsState, setDNSState] = useState<DNSState | null>(null);
  const [installResult, setInstallResult] = useState<InstallResult | null>(null);
  const [fieldErrors, setFieldErrors] = useState<InstallFieldErrors>({});

  // 若服务端稍后异步返回可靠的宿主建议时区，且用户尚未手动改动，则优先采用宿主建议（覆盖浏览器猜测并同步自定义模式）。
  useEffect(() => {
    const suggested = status?.suggested_timezone?.trim() || '';
    if (timezoneSource === 'user' || !suggested || !isValidCanonicalIANATimezone(suggested)) return;
    setForm((current) => (current.business_timezone === suggested ? current : { ...current, business_timezone: suggested }));
    setTimezoneSource('host');
    setCustomTimezoneMode(!COMMON_BUSINESS_TIMEZONES.some((opt) => opt.value === suggested));
  }, [status?.suggested_timezone, timezoneSource]);

  // Persist form to sessionStorage on every change
  useEffect(() => {
    try { sessionStorage.setItem(INSTALL_FORM_KEY, JSON.stringify(sanitizeInstallFormForStorage(form))); } catch { /* quota exceeded */ }
  }, [form]);

  const databaseURL = databaseURLFor(form);
  const dnsKey = makeDNSKey(form);
  const dnsCheckedForCurrent = dnsState?.key === dnsKey;
  const dnsVerified = Boolean(dnsCheckedForCurrent && dnsState?.result.verified);
  const dnsFailed = Boolean(dnsCheckedForCurrent && !dnsState?.result.verified);

  const set = (changes: Partial<InstallForm>, dnsAffectsInstall = false) => {
    setForm((current) => ({ ...current, ...changes }));
    if (
      'admin_email' in changes ||
      'admin_password' in changes ||
      'public_base_url' in changes ||
      'smtp_addr' in changes ||
      'business_timezone' in changes
    ) {
      setFieldErrors((current) => {
        const next = { ...current };
        if ('admin_email' in changes) delete next.admin_email;
        if ('admin_password' in changes) delete next.admin_password;
        if ('public_base_url' in changes) delete next.public_base_url;
        if ('smtp_addr' in changes) delete next.smtp_addr;
        if ('business_timezone' in changes) delete next.business_timezone;
        return next;
      });
    }
    if (dnsAffectsInstall) setDNSState(null);
  };

  const setPublicURL = (value: string) => {
    setForm((current) => {
      const next: InstallForm = { ...current, public_base_url: value };
      const host = hostnameFromURL(value);
      if (host && !mailHostEdited) {
        next.mail_hostname = host;
        next.expected_mx = host;
        next.setup_domain = current.setup_domain || rootDomainGuess(host);
      }
      return next;
    });
    setFieldErrors((current) => {
      if (!current.public_base_url) return current;
      const next = { ...current };
      delete next.public_base_url;
      return next;
    });
    setDNSState(null);
  };

  const setMailHostname = (value: string) => {
    const host = cleanHost(value);
    setMailHostEdited(true);
    set({
      mail_hostname: host,
      expected_mx: host,
      setup_domain: form.setup_domain || rootDomainGuess(host)
    }, true);
  };

  const dnsCheck = useMutation({
    mutationFn: () => postJSON<InstallDNSCheckResult>('/api/install/dns-check', {
      domain: form.setup_domain,
      mail_hostname: form.mail_hostname,
      expected_mx: form.expected_mx,
      server_ip: form.server_ip,
      check_wildcard: form.check_wildcard,
      dev_mode: form.dev_mode
    }),
    onSuccess: (result) => {
      setDNSState({ key: makeDNSKey(form), result });
      if (result.verified) {
        notifySuccess(text.install.dnsPassed, { origin: dnsCheckButtonRef.current });
        // Scroll to the install button
        setTimeout(() => {
          installButtonRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 120);
      } else {
        toast.error(installDNSMessage(result, text));
      }
    },
    onError: (error) => {
      toast.error(error.message);
      if (/business_timezone|timezone|iana/i.test(error.message)) {
        setFieldErrors((current) => ({ ...current, business_timezone: error.message }));
      }
    }
  });

  const install = useMutation({
    mutationFn: () =>
      postJSON<InstallResult>('/api/install', {
        ...form,
        business_timezone: form.business_timezone.trim(),
        database_url: databaseURL
      }),
    onSuccess: (data) => {
      try { sessionStorage.removeItem(INSTALL_FORM_KEY); } catch { /* ignore */ }
      setInstallResult(data);
      const message = data.restart_required ? text.toast.installDoneRestart : text.toast.installDone;
      notifySuccess(message, { origin: installButtonRef.current });
      // 保留完成页（特别是 restart_required 或 !env_written 时）直到用户点击「确认并进入」按钮触发 onDone
      onCompleted?.(data);
    },
    onError: (error) => {
      toast.error(error.message);
      if (/business_timezone|timezone|iana/i.test(error.message)) {
        setFieldErrors((current) => ({ ...current, business_timezone: error.message }));
      }
    }
  });

  // Client-side validation
  const validate = useCallback((): { message: string | null; fieldErrors: InstallFieldErrors; focusId?: string } => {
    const nextFieldErrors: InstallFieldErrors = {};
    if (!form.admin_email.trim()) {
      nextFieldErrors.admin_email = text.install.validationEmailRequired;
      return { message: text.install.validationEmailRequired, fieldErrors: nextFieldErrors, focusId: 'admin-email' };
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.admin_email.trim())) {
      nextFieldErrors.admin_email = text.install.validationEmailFormat;
      return { message: text.install.validationEmailFormat, fieldErrors: nextFieldErrors, focusId: 'admin-email' };
    }
    if (form.admin_password.length < 8) {
      nextFieldErrors.admin_password = text.install.validationPasswordLength;
      return { message: text.install.validationPasswordLength, fieldErrors: nextFieldErrors, focusId: 'admin-password' };
    }
    if (form.database_driver === 'sqlite' && !form.database_url.trim()) return { message: text.install.validationDatabaseRequired, fieldErrors: nextFieldErrors };
    if (form.database_driver === 'postgres' && (!form.database_host.trim() || !form.database_name.trim() || !form.database_user.trim())) return { message: text.install.validationDatabaseRequired, fieldErrors: nextFieldErrors };
    if (!/^https?:\/\/.+/.test(form.public_base_url.trim())) {
      nextFieldErrors.public_base_url = text.install.validationPublicURLFormat;
      return { message: text.install.validationPublicURLFormat, fieldErrors: nextFieldErrors, focusId: 'public-url' };
    }
    if (!runtimeConfigLocked && form.smtp_addr.trim() && !isValidListenAddr(form.smtp_addr)) {
      const smtpError = isZh
        ? 'SMTP 监听地址格式不正确，请使用 :2525 或 0.0.0.0:25 格式（端口 1-65535）'
        : 'Invalid SMTP listen address; use :2525 or 0.0.0.0:25 (port 1-65535)';
      nextFieldErrors.smtp_addr = smtpError;
      return { message: smtpError, fieldErrors: nextFieldErrors, focusId: 'smtp-addr' };
    }
    if (!isValidCanonicalIANATimezone(form.business_timezone)) {
      const tzError = isZh
        ? '请选择或输入合法的规范 IANA 站点业务时区（如 Asia/Shanghai 或 UTC），不可使用 Local、缩写或纯偏移'
        : 'Select or enter a valid canonical IANA site business timezone (e.g. Asia/Shanghai or UTC)';
      nextFieldErrors.business_timezone = tzError;
      return {
        message: tzError,
        fieldErrors: nextFieldErrors,
        focusId: customTimezoneMode ? 'business-timezone-custom' : 'business-timezone',
      };
    }
    return { message: null, fieldErrors: nextFieldErrors };
  }, [customTimezoneMode, form, isZh, runtimeConfigLocked, text]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    // In Docker mode, skip DNS requirement
    if (!runtimeConfigLocked && !dnsVerified) {
      toast.error(text.install.finishBtnDNS);
      return;
    }
    const validation = validate();
    setFieldErrors(validation.fieldErrors);
    if (validation.message) {
      toast.error(validation.message);
      const focusId = validation.focusId;
      if (focusId) {
        window.requestAnimationFrame(() => document.getElementById(focusId)?.focus());
      }
      return;
    }
    install.mutate();
  };

  // Derive step from state
  const currentStep = runtimeConfigLocked ? 2 : (dnsVerified ? 2 : (form.admin_email && form.admin_password ? 1 : 0));

  // ---- Install Complete View ----
  if (installResult) {
    return (
      <InstallShell status={status} runtimeConfigLocked={runtimeConfigLocked} isZh={isZh} text={text}>
        <section className="panel install-complete-panel">
          <div className="panel-header">
            <div>
              <h2>{text.install.completeTitle}</h2>
              <p>{installResult.restart_required ? text.install.completeDescRestart : text.install.completeDesc}</p>
            </div>
            <StatusPill ok>{installResult.env_written ? text.install.envWrittenPill : text.install.envManualPill}</StatusPill>
          </div>

          <div className="install-env-guidance">
            <div>
              <strong>{installResult.env_written ? text.install.envWrittenInfo : text.install.envManualInfo}</strong>
              <span>
                {text.install.envTargetPathLabel}：<code>{installResult.env_path || status?.config?.env_path || '.env'}</code>
                {installResult.business_timezone
                  ? (isZh ? `；已锁定站点业务时区：${installResult.business_timezone}` : `; locked site business timezone: ${installResult.business_timezone}`)
                  : ''}
                {installResult.env_error ? `。${text.install.envWriteFailed}：${installResult.env_error}` : ''}
              </span>
            </div>
          </div>

          {installResult.deployment_kind === 'docker' && (
            <p className="install-note">
              {text.install.dockerCompleteNote.replace('{path}', installResult.env_path || '.env')}
            </p>
          )}

          <div className="install-actions">
            <button className="btn-primary" onClick={onDone}>
              <Check size={16} />
              {text.install.confirmEnter}
            </button>
            {installResult.restart_required && <span className="install-warning-text">{text.install.restartHint}</span>}
          </div>
        </section>
      </InstallShell>
    );
  }

  const installModePill = runtimeConfigLocked
    ? (isZh ? 'Docker 托管' : text.install.pillDocker)
    : (isZh ? '首次安装' : text.install.pillInstall);
  const devModeDNSHint = isZh
    ? '开发模式配合 .test 域名（需服务端以 DEV_MODE 启动）时，点击右侧「检测 DNS」将跳过公网查询直接放行，无需填写服务器 IP。'
    : 'With a .test domain in dev mode (when server DEV_MODE is enabled), clicking "Check DNS" skips public lookups without requiring a server IP.';

  // ---- Main Install Form ----
  return (
    <InstallShell status={status} runtimeConfigLocked={runtimeConfigLocked} isZh={isZh} text={text}>
      <StepIndicator current={currentStep} text={text} />

      <form className="mx-auto grid max-w-6xl gap-4 lg:grid-cols-[minmax(0,1fr)_24.5rem]" onSubmit={handleSubmit} noValidate>
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>{text.install.title}</h2>
              <p>{text.install.subtitle}</p>
            </div>
            <span className="install-meta-pill">{installModePill}</span>
          </div>
          {runtimeConfigLocked && (
            <div className="install-lock-notice" role="status">
              <Lock size={18} />
              <span>
                <strong>{text.install.dockerManagedTitle}</strong>
                <small>{text.install.dockerManagedDesc}</small>
              </span>
            </div>
          )}

          <div className="install-section-title">
            <Server size={16} />
            {text.install.sectionAdmin}
          </div>
          <div className="grid gap-2.5 md:grid-cols-2">
            <InstallField id="admin-email" required label={text.install.adminEmail} value={form.admin_email} error={fieldErrors.admin_email} onChange={(value) => set({ admin_email: value })} />
            <InstallField id="admin-password" required label={text.install.adminPassword} value={form.admin_password} type="password" error={fieldErrors.admin_password} onChange={(value) => set({ admin_password: value })} />
          </div>

          <div className="install-section-title">
            <Database size={16} />
            {text.install.sectionDatabase}
          </div>
          <div className="grid gap-2.5 md:grid-cols-2 items-start">
            <label className="install-field">
              <span className="install-field-label">
                {text.install.databaseType}
                <InfoTip text={text.install.dbTypeHint} label={text.install.databaseType} />
              </span>
              <SelectDropdown
                className="form-select-dropdown"
                value={form.database_driver}
                ariaLabel={text.install.databaseType}
                disabled={runtimeConfigLocked}
                onChange={(value) => set({ database_driver: value })}
                options={[
                  { value: 'sqlite', label: 'SQLite' },
                  { value: 'postgres', label: 'PostgreSQL' }
                ]}
              />
              {runtimeConfigLocked && <span className="install-field-hint">{text.install.dockerManagedFieldHint}</span>}
            </label>
            {form.database_driver === 'sqlite' ? (
              <InstallField
                id="sqlite-file"
                required
                label={text.install.sqliteFile}
                value={form.database_url}
                onChange={(value) => set({ database_url: value })}
                disabled={runtimeConfigLocked}
                tip={runtimeConfigLocked ? undefined : text.install.sqliteFileHint}
                hint={runtimeConfigLocked ? text.install.dockerManagedFieldHint : (isZh ? '本地文件路径，默认 storage/jovemail.db' : 'Local path, default storage/jovemail.db')}
              />
            ) : (
              <>
                <span className="install-db-type-hint">{text.install.dbTypeHint}</span>
                <InstallField id="db-host" required label={text.install.dbHost} value={form.database_host} onChange={(value) => set({ database_host: value })} disabled={runtimeConfigLocked} />
                <InstallField id="db-port" label={text.install.dbPort} value={form.database_port} onChange={(value) => set({ database_port: value })} disabled={runtimeConfigLocked} />
                <InstallField id="db-name" required label={text.install.dbName} value={form.database_name} onChange={(value) => set({ database_name: value })} disabled={runtimeConfigLocked} />
                <InstallField id="db-user" required label={text.install.dbUser} value={form.database_user} onChange={(value) => set({ database_user: value })} disabled={runtimeConfigLocked} />
                <InstallField id="db-password" label={text.install.dbPassword} value={form.database_password} type="password" onChange={(value) => set({ database_password: value })} disabled={runtimeConfigLocked} />
                <InstallField id="db-ssl" label={text.install.dbSSLMode} value={form.database_sslmode} onChange={(value) => set({ database_sslmode: value })} disabled={runtimeConfigLocked} tip={text.install.dbSSLHint} />
              </>
            )}
          </div>
          {form.database_driver === 'postgres' && (
            <div className="install-generated-line">
              <span>{text.install.dbGeneratedURL}</span>
              <code>{runtimeConfigLocked ? status?.config?.database_url || databaseURL : databaseURL}</code>
            </div>
          )}

          <div className="install-section-title">
            <Globe2 size={16} />
            {text.install.sectionAccess}
          </div>
          <div className="grid gap-2.5 md:grid-cols-2">
            <InstallField
              id="public-url"
              required
              label={text.install.publicURL}
              value={form.public_base_url}
              error={fieldErrors.public_base_url}
              onChange={setPublicURL}
              disabled={runtimeConfigLocked}
              tip={text.install.publicURLHint}
              hint={isZh ? '带协议的 Web 与 API 访问地址' : 'Public Web & API base URL with scheme'}
            />
            <InstallField
              id="mail-hostname"
              label={text.install.mailHostnameLabel}
              value={form.mail_hostname}
              onChange={setMailHostname}
              disabled={runtimeConfigLocked}
              tip={text.install.mailHostnameHint2}
              hint={isZh ? '不含 https://，MX 默认指向此主机' : 'Hostname without scheme; default MX target'}
            />
            <InstallField
              id="http-addr"
              label={text.install.httpAddr}
              value={form.http_addr}
              onChange={(value) => set({ http_addr: value })}
              disabled={runtimeConfigLocked}
              tip={text.install.httpAddrHint2}
              hint={isZh ? '默认 :3000，反代部署通常保持默认' : 'Default :3000; usually unchanged behind proxy'}
            />
            <InstallField
              id="smtp-addr"
              label={text.install.smtpAddr}
              value={form.smtp_addr}
              error={fieldErrors.smtp_addr}
              onChange={(value) => set({ smtp_addr: value })}
              disabled={runtimeConfigLocked}
              tip={text.install.smtpBTPanelHint}
              hint={isZh ? '默认 :2525，正式收信可将公网 TCP 25 转发至此' : 'Default :2525; forward public TCP 25 here for mail'}
            />
          </div>

          <div className="install-section-title">
            <Clock3 size={16} />
            {isZh ? '站点业务时区' : 'Site business timezone'}
          </div>
          <div className="grid gap-2.5 md:grid-cols-2 items-start">
            <label className="install-field" htmlFor="business-timezone">
              <span className="install-field-label">
                <span>
                  {isZh ? '业务日历时区（IANA）' : 'Business calendar timezone (IANA)'}
                  <span className="install-required" aria-hidden="true">*</span>
                </span>
                <InfoTip
                  wide
                  label={isZh ? '站点业务时区说明' : 'Site business timezone note'}
                  text={isZh
                    ? '安装确认后将固定为站点业务时区，不可在线修改；日/月配额重置与自然日统计按此站点时区计算，控制台列表时间仍按浏览器本地显示。'
                    : 'Locked permanently once confirmed during setup. Daily/monthly quota resets and daily stats follow this timezone while lists render in the viewer browser timezone.'}
                />
              </span>
              <select
                id="business-timezone"
                className={!customTimezoneMode && fieldErrors.business_timezone ? 'input install-input-invalid' : 'input'}
                value={customTimezoneMode ? CUSTOM_TIMEZONE_OPTION : form.business_timezone}
                aria-invalid={!customTimezoneMode && fieldErrors.business_timezone ? true : undefined}
                onChange={(event) => {
                  setTimezoneSource('user');
                  const next = event.target.value;
                  if (next === CUSTOM_TIMEZONE_OPTION) {
                    setCustomTimezoneMode(true);
                    if (COMMON_BUSINESS_TIMEZONES.some((opt) => opt.value === form.business_timezone)) {
                      set({ business_timezone: '' });
                    }
                  } else {
                    setCustomTimezoneMode(false);
                    set({ business_timezone: next });
                  }
                }}
              >
                <option value="">{isZh ? '请选择规范 IANA 时区…' : 'Select canonical IANA timezone…'}</option>
                {COMMON_BUSINESS_TIMEZONES.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {isZh ? opt.labelZh : opt.labelEn}
                  </option>
                ))}
                <option value={CUSTOM_TIMEZONE_OPTION}>{isZh ? '自定义其他 IANA 时区…' : 'Custom IANA timezone…'}</option>
              </select>
              {!customTimezoneMode && fieldErrors.business_timezone ? (
                <span className="field-error" role="alert">{fieldErrors.business_timezone}</span>
              ) : (
                <span className="install-field-hint">
                  {isZh
                    ? '安装确认后将固定为站点业务时区，不可在线修改；列表时间仍按浏览器本地显示。'
                    : 'Locked after setup (cannot be modified online); lists still display in browser local time.'}
                </span>
              )}
            </label>
            {customTimezoneMode && (
              <InstallField
                id="business-timezone-custom"
                required
                label={isZh ? '自定义 IANA 时区标识' : 'Custom IANA timezone'}
                value={form.business_timezone}
                error={fieldErrors.business_timezone}
                onChange={(value) => {
                  setTimezoneSource('user');
                  set({ business_timezone: value });
                }}
                hint={isZh ? '例如 Asia/Shanghai、America/Havana 或 UTC（禁止 Local、CST、US/Eastern 或 +08:00）' : 'e.g. Asia/Shanghai, America/Havana, or UTC (rejects Local, CST, US/Eastern, +08:00)'}
              />
            )}
            <div className={customTimezoneMode ? 'install-field md:col-span-2' : 'install-field'}>
              <span className="install-field-label">
                {isZh ? '时区来源与换算预览' : 'Detection & preview'}
              </span>
              <div className="rounded-md border border-[var(--border)] bg-[var(--soft)] px-3 py-2 text-xs text-[var(--muted)] leading-relaxed">
                {(() => {
                  const browserTZ = detectBrowserTimezone();
                  const trimmedTZ = form.business_timezone.trim();
                  const conversion = isValidCanonicalIANATimezone(trimmedTZ) && browserTZ
                    ? describeSiteMidnightConversion(trimmedTZ, browserTZ)
                    : null;
                  return (
                    <>
                      <div>
                        {status?.suggested_timezone
                          ? (isZh ? `宿主建议时区：${status.suggested_timezone}` : `Host suggested: ${status.suggested_timezone}`)
                          : (isZh ? '宿主未提供可靠 IANA 时区（系统不会猜测默认值）' : 'Host timezone unavailable (no silent fallback)')}
                      </div>
                      {browserTZ && (
                        <div>
                          {isZh ? `当前浏览器时区：${browserTZ}` : `Browser timezone: ${browserTZ}`}
                        </div>
                      )}
                      {conversion && browserTZ && (
                        <div className="mt-1 font-medium text-[var(--foreground)]" data-testid="install-timezone-preview">
                          {isZh
                            ? `${trimmedTZ} 00:00 重置将在 ${browserTZ} 显示为 ${conversion.displayZh}${conversion.hasDST ? '（含夏令时，随季节变化）' : ''}`
                            : `${trimmedTZ} 00:00 reset displays as ${conversion.displayEn} in ${browserTZ}${conversion.hasDST ? ' (DST varies by season)' : ''}`}
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>
          </div>

          <SegmentedTabs
            variant="solid"
            size="sm"
            fullWidth
            className="mt-3"
            value={form.dev_mode ? 'dev' : 'prod'}
            ariaLabel={isZh ? '运行模式' : 'Runtime mode'}
            disabled={runtimeConfigLocked}
            items={[
              { value: 'prod', label: isZh ? '生产环境' : 'Production' },
              { value: 'dev', label: isZh ? '开发模式' : 'Development' }
            ]}
            onValueChange={(next) => set({ dev_mode: next === 'dev' }, true)}
          />
          {form.dev_mode && (
            <p className="install-dev-warning">
              <Shield size={14} />
              <span>{text.install.devModeWarning}</span>
            </p>
          )}

          <button
            ref={installButtonRef}
            type="submit"
            className="btn-primary mt-3.5"
            disabled={install.isPending || (!runtimeConfigLocked && !dnsVerified)}
          >
            {install.isPending ? <LoadingIndicator /> : <Check size={16} />}
            {runtimeConfigLocked ? text.install.finish : (dnsVerified ? text.install.finish : text.install.finishBtnDNS)}
          </button>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>{text.install.dnsTitle}</h2>
              <p>{text.install.dnsSubtitle}</p>
            </div>
            {dnsCheck.isPending ? (
              <StatusPill loading>{isZh ? '检测中' : 'Checking'}</StatusPill>
            ) : dnsVerified ? (
              <StatusPill ok>{text.install.pillPassed}</StatusPill>
            ) : dnsFailed ? (
              <StatusPill ok={false}>{isZh ? '未通过' : 'Failed'}</StatusPill>
            ) : (
              <span className="status-pill install-status-pending">
                <Clock3 size={13} aria-hidden="true" />
                {text.install.pillPending}
              </span>
            )}
          </div>
          <div className="grid gap-2.5 text-sm">
            <InstallField
              id="setup-domain"
              label={text.install.setupDomainLabel}
              value={form.setup_domain}
              onChange={(value) => set({ setup_domain: cleanHost(value) }, true)}
              tip={text.install.setupDomainHint}
              hint={isZh ? '例如收 user@xx.com 则填 xx.com' : 'e.g. xx.com for user@xx.com'}
            />
            <InstallField
              id="server-ip"
              label={text.install.serverIPLabel}
              value={form.server_ip}
              onChange={(value) => set({ server_ip: value.trim() }, true)}
              tip={text.install.serverIPHint}
              hint={form.dev_mode
                ? (isZh ? '开发模式使用 .test 域名时可留空' : 'Optional for .test domains in dev mode')
                : (isZh ? '用于核验主机名 A/AAAA 记录指向本机' : 'Verifies hostname A/AAAA points here')}
            />
            <SegmentedTabs
              variant="solid"
              size="sm"
              fullWidth
              value={form.check_wildcard ? 'check' : 'skip'}
              ariaLabel={isZh ? '泛解析检查' : 'Wildcard DNS check'}
              items={[
                { value: 'skip', label: isZh ? '跳过泛解析' : 'Skip Wildcard' },
                { value: 'check', label: isZh ? '检测泛解析' : 'Check Wildcard' }
              ]}
              onValueChange={(next) => set({ check_wildcard: next === 'check' }, true)}
            />

            <CodeBlock>{`${form.mail_hostname || 'mail.xx.com'}. A ${form.server_ip || text.install.dnsA}`}</CodeBlock>
            <CodeBlock>{`${form.setup_domain || 'xx.com'}. MX 10 ${form.expected_mx || form.mail_hostname || 'mail.xx.com'}.`}</CodeBlock>
            {form.check_wildcard && <CodeBlock>{`*.${form.setup_domain || 'xx.com'}. MX 10 ${form.expected_mx || form.mail_hostname || 'mail.xx.com'}.`}</CodeBlock>}

            {form.dev_mode && (
              <div className="install-dev-dns-tip" role="note">
                <Shield size={14} aria-hidden="true" />
                <span>{devModeDNSHint}</span>
              </div>
            )}

            <button ref={dnsCheckButtonRef} className="btn-secondary" type="button" onClick={() => dnsCheck.mutate()} disabled={dnsCheck.isPending}>
              {dnsCheck.isPending ? <LoadingIndicator /> : <RefreshCw size={16} />}
              {text.install.dnsDetectBtn}
            </button>

            {dnsCheckedForCurrent && dnsState && <DNSCheckDetails result={dnsState.result} text={text} />}
            <p className="install-dns-footnote">
              <span>{isZh ? '访问地址与收信主机名有何区别？' : 'Public URL vs. receiving hostname'}</span>
              <InfoTip wide text={text.install.dnsURLHint} label={isZh ? '访问地址与收信主机名说明' : 'Public URL vs. receiving hostname'} />
            </p>

            {/* Mobile install button inside DNS panel, hidden on desktop */}
            <button
              type="submit"
              className="btn-primary install-mobile-install mt-2"
              disabled={install.isPending || (!runtimeConfigLocked && !dnsVerified)}
            >
              {install.isPending ? <LoadingIndicator /> : <Check size={16} />}
              {runtimeConfigLocked ? text.install.finish : (dnsVerified ? text.install.finish : text.install.finishBtnDNS)}
            </button>
          </div>
        </section>
      </form>
    </InstallShell>
  );
}

function InstallField({
  label,
  value,
  onChange,
  type = 'text',
  hint,
  tip,
  error,
  disabled = false,
  id,
  required = false
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  hint?: string;
  tip?: string;
  error?: string;
  disabled?: boolean;
  id?: string;
  required?: boolean;
}) {
  const generatedId = useId();
  const inputId = id || generatedId;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ');

  return (
    <label className="install-field" htmlFor={inputId}>
      <span className="install-field-label">
        <span>
          {label}
          {required && <span className="install-required" aria-hidden="true">*</span>}
        </span>
        {tip && <InfoTip wide text={tip} label={label} />}
      </span>
      <input
        className={error ? 'input install-input-invalid' : 'input'}
        value={value}
        type={type}
        disabled={disabled}
        id={inputId}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint && !error && <span id={hintId} className="install-field-hint">{hint}</span>}
      {error && <span id={errorId} className="field-error" role="alert">{error}</span>}
    </label>
  );
}

function InstallShell({
  status,
  runtimeConfigLocked,
  isZh,
  text,
  children
}: {
  status?: InstallStatus;
  runtimeConfigLocked: boolean;
  isZh: boolean;
  text: ReturnType<typeof useText>;
  children: ReactNode;
}) {
  const deploymentLabel = status?.deployment?.kind
    ? formatDeploymentKind(status.deployment.kind, isZh)
    : '';

  return (
    <div className="install-shell min-h-screen bg-[var(--background)] px-4 text-[var(--foreground)]">
      <div className="install-brand mx-auto max-w-6xl">
        <AppLogo />
        <div className="install-brand-copy">
          <strong>JoveMail</strong>
          <span>{runtimeConfigLocked ? text.install.installTitleDocker : text.install.installTitleDefault}</span>
        </div>
        {deploymentLabel && <span className="install-meta-pill">{deploymentLabel}</span>}
        <div className="install-brand-actions">
          <PublicHeaderTools tone="console" />
          <a
            className="install-github-link"
            href="https://github.com/jovemail/JoveMail"
            target="_blank"
            rel="noopener noreferrer"
            title="GitHub"
          >
            <ExternalLink size={15} />
            <span>GitHub</span>
          </a>
        </div>
      </div>
      {children}
    </div>
  );
}

function formatDeploymentKind(kind: string, isZh: boolean) {
  switch (kind.trim().toLowerCase()) {
    case 'native':
      return isZh ? '本地二进制' : 'Native binary';
    case 'docker':
      return isZh ? 'Docker 容器' : 'Docker';
    case 'systemd':
      return isZh ? 'Systemd 服务' : 'Systemd';
    default:
      return kind;
  }
}

function isValidListenAddr(value: string) {
  const trimmed = value.trim();
  const match = /^([^:\s]*|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(trimmed);
  if (!match) return false;
  const port = Number(match[2]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

type PersistedInstallForm = Omit<InstallForm, 'admin_password' | 'database_password'>;

function clearInstallSecrets(form: InstallForm): InstallForm {
  return { ...form, admin_password: '', database_password: '' };
}

function loadInstallForm(status?: InstallStatus): InstallForm {
  const defaults = clearInstallSecrets(buildInitialForm(status));
  if (typeof window === 'undefined') return defaults;
  try {
    const saved = sessionStorage.getItem(INSTALL_FORM_KEY);
    if (!saved) return defaults;
    return mergeSavedInstallForm(defaults, JSON.parse(saved));
  } catch {
    return defaults;
  }
}

function sanitizeInstallFormForStorage(form: InstallForm): PersistedInstallForm {
  const { admin_password: _adminPassword, database_password: _databasePassword, ...safeForm } = form;
  return {
    ...safeForm,
    database_url: sanitizeDatabaseURLForStorage(safeForm.database_url),
  };
}

function mergeSavedInstallForm(defaults: InstallForm, saved: unknown): InstallForm {
  const next = clearInstallSecrets(defaults);
  if (!saved || typeof saved !== 'object') return next;
  const value = saved as Record<string, unknown>;

  if (typeof value.admin_email === 'string') next.admin_email = value.admin_email;
  if (typeof value.database_driver === 'string') next.database_driver = value.database_driver;
  if (typeof value.database_url === 'string') next.database_url = sanitizeDatabaseURLForStorage(value.database_url);
  if (typeof value.database_host === 'string') next.database_host = value.database_host;
  if (typeof value.database_port === 'string') next.database_port = value.database_port;
  if (typeof value.database_name === 'string') next.database_name = value.database_name;
  if (typeof value.database_user === 'string') next.database_user = value.database_user;
  if (typeof value.database_sslmode === 'string') next.database_sslmode = value.database_sslmode;
  if (typeof value.public_base_url === 'string') next.public_base_url = value.public_base_url;
  if (typeof value.mail_hostname === 'string') next.mail_hostname = value.mail_hostname;
  if (typeof value.expected_mx === 'string') next.expected_mx = value.expected_mx;
  if (typeof value.setup_domain === 'string') next.setup_domain = value.setup_domain;
  if (typeof value.server_ip === 'string') next.server_ip = value.server_ip;
  if (typeof value.check_wildcard === 'boolean') next.check_wildcard = value.check_wildcard;
  if (typeof value.http_addr === 'string') next.http_addr = value.http_addr;
  if (typeof value.smtp_addr === 'string') next.smtp_addr = value.smtp_addr;
  if (typeof value.frontend_dist === 'string') next.frontend_dist = value.frontend_dist;
  if (typeof value.business_timezone === 'string' && isValidCanonicalIANATimezone(value.business_timezone)) {
    next.business_timezone = value.business_timezone.trim();
  }
  if (typeof value.dev_mode === 'boolean') next.dev_mode = value.dev_mode;

  return clearInstallSecrets(next);
}

function sanitizeDatabaseURLForStorage(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const sensitiveProtocol = parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:' || parsed.protocol === 'mysql:' || parsed.protocol === 'mariadb:';
    const hasSecretParam = ['password', 'pass', 'pwd'].some((key) => parsed.searchParams.has(key));
    if (sensitiveProtocol || parsed.username || parsed.password || hasSecretParam) return '';
  } catch {
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) && trimmed.includes('@')) return '';
  }
  if (/[?&](password|pass|pwd)=/i.test(trimmed)) return '';
  return value;
}

function buildInitialForm(status?: InstallStatus): InstallForm {
  const publicURL = status?.config?.public_base_url || (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000');
  const host = cleanHost(status?.config?.mail_hostname || hostnameFromURL(publicURL) || 'mail.example.com');
  const databaseDriver = status?.config?.database_driver || 'sqlite';
  const postgres = parsePostgresURL(status?.config?.database_url || '');
  const hostSuggestedTZ = status?.suggested_timezone?.trim() || '';
  const initialBusinessTZ = isValidCanonicalIANATimezone(hostSuggestedTZ)
    ? hostSuggestedTZ
    : detectBrowserTimezone();
  return {
    admin_email: 'admin@example.com',
    admin_password: '',
    database_driver: databaseDriver,
    database_url: databaseDriver === 'postgres' ? '' : status?.config?.database_url || 'storage/jovemail.db',
    database_host: postgres.host || '127.0.0.1',
    database_port: postgres.port || '5432',
    database_name: postgres.name || 'jovemail',
    database_user: postgres.user || 'jovemail',
    database_password: postgres.password || '',
    database_sslmode: postgres.sslmode || 'disable',
    public_base_url: publicURL,
    mail_hostname: host,
    expected_mx: cleanHost(status?.config?.expected_mx || host),
    setup_domain: rootDomainGuess(host),
    server_ip: '',
    check_wildcard: true,
    http_addr: status?.config?.http_addr || ':3000',
    smtp_addr: status?.config?.smtp_addr || ':2525',
    frontend_dist: 'web/dist',
    business_timezone: initialBusinessTZ,
    dev_mode: false
  };
}

function parsePostgresURL(value: string): Partial<{ host: string; port: string; name: string; user: string; password: string; sslmode: string }> {
  if (!value || value.includes('***')) return {};
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return {};
    return {
      host: parsed.hostname,
      port: parsed.port,
      name: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      sslmode: parsed.searchParams.get('sslmode') || 'disable'
    };
  } catch {
    return {};
  }
}

function databaseURLFor(form: InstallForm) {
  if (form.database_driver !== 'postgres') return form.database_url;
  const host = form.database_port ? `${form.database_host}:${form.database_port}` : form.database_host;
  const auth = `${encodeURIComponent(form.database_user)}:${encodeURIComponent(form.database_password)}@`;
  const dbName = encodeURIComponent(form.database_name || 'jovemail');
  const sslmode = encodeURIComponent(form.database_sslmode || 'disable');
  return `postgres://${auth}${host}/${dbName}?sslmode=${sslmode}`;
}

function hostnameFromURL(value: string) {
  const input = value.trim();
  if (!input) return '';
  try {
    return cleanHost(new URL(input.includes('://') ? input : `https://${input}`).hostname);
  } catch {
    return '';
  }
}

function cleanHost(value: string) {
  return value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
}

function rootDomainGuess(host: string) {
  const parts = cleanHost(host).split('.').filter(Boolean);
  if (parts.length < 2) return '';
  return parts.slice(-2).join('.');
}

function makeDNSKey(form: InstallForm) {
  return [form.setup_domain, form.mail_hostname, form.expected_mx, form.server_ip, String(form.check_wildcard), String(form.dev_mode)].join('|');
}

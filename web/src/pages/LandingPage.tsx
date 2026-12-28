import { useState, useRef, useEffect } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowRight, ArrowUpRight, Check, CircleAlert, CircleUserRound, Code2, Copy as CopyIcon, Eye, EyeOff, FileCode2, Fingerprint, Github, Home, Inbox, KeyRound, Lock, Mail, MailCheck, MailPlus, Network, Radio, RefreshCcw, ShieldCheck, Terminal, User as UserIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { InstallStatus, User } from '../api';
import { api, postJSON } from '../api';
import type { EmailDelivery, PublicLoginSettings, RegisterCaptcha, RegisterResponse } from '../types';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { useCopyState } from '../hooks/useCopyState';
import { PublicSiteHeader } from '../components/layout/PublicSiteHeader';
import { AppLogo } from '../components/shared/AppLogo';
import { InfoTip, LoadingIndicator } from '../components/shared';
import { LandingMailStage } from './landing/LandingMailStage';
import { copy } from '../lib/clipboard';
import { formatDeliveryError, isEmailDeliveryDone, isEmailDeliveryFailed, isEmailDeliveryInProgress, isEmailDeliverySucceeded } from '../lib/emailDelivery';
import { notifySuccess } from '../lib/feedback';
import { queryKeys } from '../lib/queryKeys';
import { PUBLIC_NAV_ITEMS, navigatePublic } from '../lib/publicNav';
import { sanitizeLoginRedirect } from '../lib/legacyRouteAdapter';
import { navigateViaRouter } from '../lib/routerBridge';
import { loginWithPasskey } from '../lib/passkeys';
import { resolveTheme } from '../lib/theme';
import { normalizeNicknameInput, validateNicknameInput } from '../lib/userDisplay';
import '../styles/auth.css';
import '../styles/layout.css';
import '../styles/landing.css';

declare global {
  interface Window {
    turnstile?: {
      render: (container: string | HTMLElement, options: { sitekey: string; callback?: (token: string) => void; 'error-callback'?: () => void; 'expired-callback'?: () => void; theme?: string; appearance?: string }) => string;
      reset: (widgetId: string) => void;
      remove: (widgetId: string) => void;
    };
  }
}

const TURNSTILE_SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const LANDING_API_SNIPPET = `curl -sS "$JOVEMAIL_ORIGIN/api/emails?limit=20" \\
  -H "X-API-Key: $JOVEMAIL_API_KEY"`;

type AuthFieldErrors = Partial<Record<'nickname' | 'email' | 'password' | 'confirmPassword' | 'captchaAnswer' | 'verificationCode', string>>;

type LandingPageProps = {
  status?: InstallStatus;
  onDone: () => void;
  authMode?: 'home' | 'auth';
  initialMode?: 'login' | 'register';
  statsLoading?: boolean;
  signedIn?: boolean;
};

export function LandingPage({ status, onDone, authMode = 'home', initialMode = 'login', signedIn = false }: LandingPageProps) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const theme = useAppStore((state) => state.theme);
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() =>
    typeof window === 'undefined' ? 'light' : resolveTheme(theme)
  );
  const isEn = language === 'en-US';
  const isAuthPage = authMode === 'auth';
  const mxTarget = (status?.config?.expected_mx || status?.config?.mail_hostname || 'mail.example.com').replace(/\.$/, '');
  const authPanelRef = useRef<HTMLElement>(null);
  const authSubmitRef = useRef<HTMLButtonElement>(null);
  const verificationRequestRef = useRef<HTMLButtonElement>(null);
  const passkeySubmitRef = useRef<HTMLButtonElement>(null);
  const completedVerificationDeliveryRef = useRef('');
  const unsealTimerRef = useRef<number | null>(null);
  const [isUnsealing, setIsUnsealing] = useState(false);
  const [mode, setMode] = useState<'login' | 'register'>(initialMode);
  const [showForgotHelp, setShowForgotHelp] = useState(false);
  const [workbenchTab, setWorkbenchTab] = useState<'api' | 'mx'>('api');
  const [mxCopied, markMxCopied] = useCopyState();
  const [apiSnippetCopied, markApiSnippetCopied] = useCopyState();
  const [nickname, setNickname] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [verification, setVerification] = useState<RegisterResponse | null>(null);
  const [verificationCode, setVerificationCode] = useState('');
  const [captchaAnswer, setCaptchaAnswer] = useState('');
  const [authFieldErrors, setAuthFieldErrors] = useState<AuthFieldErrors>({});
  const loginSettings = useQuery({
    queryKey: queryKeys.loginSettings,
    queryFn: () => api<PublicLoginSettings>('/api/auth/login-settings'),
    retry: false,
    staleTime: 60_000
  });
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileLoadError, setTurnstileLoadError] = useState(false);
  const turnstileWidgetId = useRef<string | null>(null);
  const turnstileContainerRef = useRef<HTMLDivElement>(null);

  const turnstileEnabled = Boolean(loginSettings.data?.turnstile_enabled && loginSettings.data?.turnstile_site_key);
  const turnstileSiteKey = loginSettings.data?.turnstile_site_key || '';
  const passkeyEnabled = !!loginSettings.data?.passkey_enabled;
  const authSettingsResolved = loginSettings.isSuccess || loginSettings.isError;
  const oauthProviderRows = loginSettings.data?.oauth_providers ?? [];
  const registrationOpen = loginSettings.data?.registration_open === true;
  const emailRegistrationAvailable = loginSettings.isSuccess && registrationOpen && loginSettings.data.email_registration_enabled === true;
  // 管理员开了邮箱注册但发信测试未通过：文案要指向「发信测试」而非「未配置」，避免误导排查方向
  const emailDeliveryPending = loginSettings.isSuccess && registrationOpen && !emailRegistrationAvailable && loginSettings.data.email_delivery_ready === false && oauthProviderRows.length === 0;
  const oauthRegistrationAvailable = loginSettings.isSuccess && registrationOpen && oauthProviderRows.length > 0;
  const registrationAvailable = emailRegistrationAvailable || oauthRegistrationAvailable;
  const oauthRegistrationOpen = loginSettings.isSuccess && registrationOpen;
  const oauthError = isAuthPage ? oauthErrorFromLocation() : null;
  const isRegister = mode === 'register';
  const registrationSettingsPending = isRegister && !authSettingsResolved;
  const oauthOnlyRegistration = isRegister && authSettingsResolved && !emailRegistrationAvailable && oauthRegistrationAvailable;
  const captchaRequired = isRegister && emailRegistrationAvailable && loginSettings.isSuccess && !turnstileEnabled;
  const turnstileVisible = isAuthPage && turnstileEnabled && (!isRegister || emailRegistrationAvailable);
  const registerCaptcha = useQuery({
    queryKey: ['register-captcha'],
    queryFn: () => postJSON<RegisterCaptcha>('/api/auth/register/captcha', {}),
    enabled: captchaRequired,
    retry: false
  });

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncTheme = () => setResolvedTheme(resolveTheme(theme));
    syncTheme();
    if (theme !== 'system' || !window.matchMedia) return;

    const media = window.matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', syncTheme);
    return () => media.removeEventListener('change', syncTheme);
  }, [theme]);

  useEffect(() => () => {
    if (unsealTimerRef.current !== null) {
      window.clearTimeout(unsealTimerRef.current);
      unsealTimerRef.current = null;
    }
  }, []);

  /**
   * 登录 / 注册 / Passkey 成功后原地播放 3D 信封开封动画，并在后台并发预热 Console 代码块与会话，
   * 开启减弱动效偏好时直接切入控制台，保证零额外等待。
   */
  const completeAuthWithUnseal = (toastMessage: string, origin: HTMLElement | null) => {
    notifySuccess(toastMessage, { origin });
    const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!isAuthPage || reduceMotion) {
      onDone();
      return;
    }

    setIsUnsealing(true);
    // 仅预热 Console 懒加载块，避免提前改写 ['me'] 缓存导致开封动画中途被卸载
    void import('../components/layout/Console');

    if (unsealTimerRef.current !== null) {
      window.clearTimeout(unsealTimerRef.current);
    }
    unsealTimerRef.current = window.setTimeout(() => {
      unsealTimerRef.current = null;
      onDone();
    }, 580);
  };

  const refreshCaptcha = () => {
    setCaptchaAnswer('');
    void registerCaptcha.refetch();
  };

  const resetTurnstile = () => {
    setTurnstileToken('');
    if (turnstileWidgetId.current && window.turnstile) {
      try {
        window.turnstile.reset(turnstileWidgetId.current);
      } catch {
        turnstileWidgetId.current = null;
      }
    }
  };

  const selectAuthMode = (nextMode: 'login' | 'register') => {
    setMode(nextMode);
    setShowForgotHelp(false);
    setVerification(null);
    setVerificationCode('');
    setAuthFieldErrors({});
    resetTurnstile();
    if (isAuthPage && typeof window !== 'undefined') {
      const targetPath = nextMode === 'register' ? '/register' : '/login';
      const currentParams = new URLSearchParams(window.location.search);
      const safeRedirect = sanitizeLoginRedirect(currentParams.get('redirect'));
      const nextHref = safeRedirect
        ? `${targetPath}?redirect=${encodeURIComponent(safeRedirect)}`
        : targetPath;
      const currentHref = `${window.location.pathname}${window.location.search}`;
      if (currentHref !== nextHref) {
        navigateViaRouter(nextHref, { replace: true });
      }
    }
  };

  const clearOAuthError = () => {
    navigatePublic('/login');
  };

  useEffect(() => {
    if (authSettingsResolved && !registrationAvailable && mode === 'register') {
      setVerification(null);
      setVerificationCode('');
      setCaptchaAnswer('');
      setAuthFieldErrors({});
    }
  }, [authSettingsResolved, mode, registrationAvailable]);

  useEffect(() => {
    if (!turnstileVisible) {
      setTurnstileToken('');
      setTurnstileLoadError(false);
      return;
    }

    let cancelled = false;
    let loadTimeout: number | undefined;
    let script = document.querySelector<HTMLScriptElement>('script[data-turnstile-api="true"], script[src*="challenges.cloudflare.com/turnstile/v0/api.js"]');

    const renderWidget = () => {
      if (cancelled || !window.turnstile || !turnstileContainerRef.current || turnstileWidgetId.current) return;
      try {
        turnstileWidgetId.current = window.turnstile.render(turnstileContainerRef.current, {
          sitekey: turnstileSiteKey,
          callback: (token: string) => {
            if (cancelled) return;
            setTurnstileToken(token);
            setTurnstileLoadError(false);
          },
          'error-callback': () => {
            if (cancelled) return;
            setTurnstileToken('');
            setTurnstileLoadError(true);
          },
          'expired-callback': () => {
            if (cancelled) return;
            setTurnstileToken('');
          },
          appearance: 'always',
          theme: resolvedTheme
        });
        setTurnstileLoadError(false);
      } catch {
        if (!cancelled) {
          setTurnstileToken('');
          setTurnstileLoadError(true);
        }
      }
    };

    const handleLoad = () => {
      if (loadTimeout) window.clearTimeout(loadTimeout);
      renderWidget();
    };
    const handleError = () => {
      if (loadTimeout) window.clearTimeout(loadTimeout);
      if (!cancelled) {
        setTurnstileToken('');
        setTurnstileLoadError(true);
      }
    };

    setTurnstileToken('');
    setTurnstileLoadError(false);

    if (window.turnstile) {
      renderWidget();
    } else {
      if (!script) {
        script = document.createElement('script');
        script.src = TURNSTILE_SCRIPT_SRC;
        script.async = true;
        script.defer = true;
        script.dataset.turnstileApi = 'true';
        document.head.appendChild(script);
      }
      script.addEventListener('load', handleLoad);
      script.addEventListener('error', handleError);
      loadTimeout = window.setTimeout(() => {
        if (!cancelled && !window.turnstile) {
          setTurnstileLoadError(true);
        }
      }, 8000);
    }

    return () => {
      cancelled = true;
      if (loadTimeout) window.clearTimeout(loadTimeout);
      script?.removeEventListener('load', handleLoad);
      script?.removeEventListener('error', handleError);
      if (turnstileWidgetId.current && window.turnstile) {
        try {
          window.turnstile.remove(turnstileWidgetId.current);
        } catch {
          // The widget may already be gone after a strict-mode remount.
        }
        turnstileWidgetId.current = null;
      }
    };
  }, [mode, resolvedTheme, turnstileSiteKey, turnstileVisible]);

  const login = useMutation({
    mutationFn: () => {
      const normalizedEmail = email.trim();
      if (!normalizedEmail) throw new Error(text.login.emailRequired);
      return postJSON<User>('/api/auth/login', { email: normalizedEmail, password, turnstile_token: turnstileToken });
    },
    onSuccess: () => {
      completeAuthWithUnseal(text.toast.loginDone, authSubmitRef.current);
    },
    onError: (error) => {
      resetTurnstile();
      toast.error(error.message);
    }
  });
  const register = useMutation({
    mutationFn: () => {
      const normalizedEmail = email.trim();
      if (!normalizedEmail) throw new Error(text.login.emailRequired);
      if (password.length < 8) {
        throw new Error(text.login.passwordTooShort);
      }
      if (password !== confirmPassword) {
        throw new Error(text.login.passwordMismatch);
      }
      if (!emailRegistrationAvailable) throw new Error(text.login.registrationUnavailable);
      const normalizedNickname = normalizeNicknameInput(nickname);
      const nicknameError = validateNicknameInput(normalizedNickname, {
        required: text.login.nicknameRequired,
        tooLong: text.login.nicknameTooLong,
        invalid: text.login.nicknameInvalid
      });
      if (nicknameError) throw new Error(nicknameError);
      const body: Record<string, string> = { email: normalizedEmail, nickname: normalizedNickname, password };
      if (turnstileEnabled) {
        body.turnstile_token = turnstileToken;
      } else {
        const captchaId = registerCaptcha.data?.captcha_id;
        const captchaAnswerValue = captchaAnswer.trim();
        if (!captchaId) throw new Error(text.login.captchaLoadError);
        if (!captchaAnswerValue) throw new Error(text.login.captchaAnswerRequired);
        body.captcha_id = captchaId;
        body.captcha_answer = captchaAnswerValue;
      }
      return postJSON<RegisterResponse>('/api/auth/register', body);
    },
    onSuccess: (response) => {
      setVerification(response);
      setVerificationCode('');
      setCaptchaAnswer('');
      completedVerificationDeliveryRef.current = isEmailDeliveryDone(response.email_delivery_status)
        ? String(response.delivery_id ?? '')
        : '';
      resetTurnstile();
      if (!turnstileEnabled) refreshCaptcha();
      const hasDeliveryResult = response.delivery_id !== undefined || response.email_delivery_status !== undefined;
      if (isEmailDeliveryInProgress(response.email_delivery_status)) {
        notifySuccess(text.login.verificationQueued, { origin: verificationRequestRef.current });
      } else if (isEmailDeliveryFailed(response.email_delivery_status)) {
        toast.error(response.email_delivery_error || text.login.verificationDeliveryFailed);
      } else if (!hasDeliveryResult || isEmailDeliverySucceeded(response.email_delivery_status)) {
        notifySuccess(text.login.verificationSent, { origin: verificationRequestRef.current });
      }
    },
    onError: (error) => {
      resetTurnstile();
      if (!turnstileEnabled) refreshCaptcha();
      toast.error(error.message);
    }
  });
  const verifyRegister = useMutation({
    mutationFn: () => {
      if (!verification?.verification_id) throw new Error(text.login.verificationMissing);
      const code = verificationCode.trim();
      if (!code) throw new Error(text.login.verificationCodeRequired);
      return postJSON<User>('/api/auth/register/verify', { verification_id: verification.verification_id, code });
    },
    onSuccess: () => {
      completeAuthWithUnseal(text.login.registerDone, authSubmitRef.current);
    },
    onError: (error) => {
      toast.error(error.message);
    }
  });
  const passkeyLogin = useMutation({
    mutationFn: () => {
      if (!email.trim()) throw new Error(text.login.emailRequired);
      return loginWithPasskey(email.trim());
    },
    onSuccess: () => {
      completeAuthWithUnseal(text.toast.loginDone, passkeySubmitRef.current);
    },
    onError: (error) => toast.error(error.message),
  });
  const verificationDeliveryId = verification?.delivery_id ?? null;
  const verificationDelivery = useQuery({
    queryKey: queryKeys.loginSettingsEmailDelivery(verificationDeliveryId),
    queryFn: () => api<EmailDelivery>(`/api/email-deliveries/${encodeURIComponent(String(verificationDeliveryId))}`),
    enabled: verificationDeliveryId !== null,
    retry: false,
    refetchInterval: (query) => isEmailDeliveryInProgress(query.state.data?.status) ? 2000 : false
  });
  const verificationDeliveryStatus = verificationDelivery.isError ? undefined : (verificationDelivery.data?.status || verification?.email_delivery_status);
  const verificationDeliveryError = verificationDelivery.data?.error || verification?.email_delivery_error;
  const verificationDeliveryInProgress = isEmailDeliveryInProgress(verificationDeliveryStatus);
  const verificationDeliveryFailed = isEmailDeliveryFailed(verificationDeliveryStatus);
  const verificationDeliveryStatusLoadError = Boolean(verificationDeliveryId && verificationDelivery.isError);
  useEffect(() => {
    const delivery = verificationDelivery.data;
    if (!delivery || !isEmailDeliveryDone(delivery.status)) return;
    const deliveryKey = String(delivery.id);
    if (completedVerificationDeliveryRef.current === deliveryKey) return;
    completedVerificationDeliveryRef.current = deliveryKey;

    if (isEmailDeliverySucceeded(delivery.status)) {
      notifySuccess(text.login.verificationSent, { origin: verificationRequestRef.current });
    } else {
      toast.error(delivery.error || text.login.verificationDeliveryFailed);
    }
  }, [text.login.verificationDeliveryFailed, text.login.verificationSent, verificationDelivery.data]);
  const pending = isUnsealing || login.isPending || register.isPending || verifyRegister.isPending || passkeyLogin.isPending;
  const registerCaptchaBlocked = captchaRequired && (registerCaptcha.isLoading || !registerCaptcha.data?.captcha_id);
  const verificationRequestBlocked = register.isPending || verificationDeliveryInProgress || (turnstileEnabled && !turnstileToken) || registerCaptchaBlocked;
  const authSubmitBlocked = pending ||
    (!isRegister && !!turnstileEnabled && !turnstileToken) ||
    (isRegister && emailRegistrationAvailable && (
      !verification?.verification_id ||
      !verificationCode.trim()
    ));
  const oauthErrorProviderName = oauthError?.provider ? oauthProviderDisplayName(oauthError.provider) : text.oauth.title;
  const registrationUnavailableResolved = isRegister && authSettingsResolved && !registrationAvailable;
  const visibleOAuthProviderRows = isRegister
    ? (oauthRegistrationAvailable ? oauthProviderRows : [])
    : oauthProviderRows;
  const passwordDescription = [
    isRegister ? 'auth-password-hint' : '',
    authFieldErrors.password ? 'auth-password-error' : ''
  ].filter(Boolean).join(' ') || undefined;
  const verificationHint = verificationDeliveryInProgress
    ? text.login.verificationDeliverySendingHint
    : verificationDeliveryFailed
      ? formatDeliveryError(text.login.verificationDeliveryFailedWithError, verificationDeliveryError || text.login.verificationDeliveryFailed)
      : verificationDeliveryStatusLoadError
        ? text.login.verificationDeliveryStatusLoadError
        : verification?.verification_id
          ? text.login.verificationDesc.replace('{email}', email.trim())
          : '';
  const focusAuthField = (field: keyof AuthFieldErrors) => {
    const idByField: Record<keyof AuthFieldErrors, string> = {
      nickname: 'auth-nickname',
      email: 'auth-email',
      password: 'auth-password',
      confirmPassword: 'auth-confirm-password',
      captchaAnswer: 'auth-captcha-answer',
      verificationCode: 'auth-verification-code'
    };
    window.requestAnimationFrame(() => document.getElementById(idByField[field])?.focus());
  };
  const clearAuthFieldError = (field: keyof AuthFieldErrors) => {
    setAuthFieldErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  };
  const validateAuthFields = () => {
    const nextErrors: AuthFieldErrors = {};
    if (isRegister) {
      if (!verification?.verification_id) {
        nextErrors.verificationCode = text.login.verificationRequestRequired || text.login.verificationMissing;
      } else if (!verificationCode.trim()) {
        nextErrors.verificationCode = text.login.verificationCodeRequired;
      }
    } else {
      if (!email.trim()) nextErrors.email = text.login.emailRequired;
    }
    setAuthFieldErrors(nextErrors);
    const firstInvalid = (['nickname', 'email', 'password', 'confirmPassword', 'captchaAnswer', 'verificationCode'] as (keyof AuthFieldErrors)[])
      .find((field) => nextErrors[field]);
    if (firstInvalid) focusAuthField(firstInvalid);
    return Object.keys(nextErrors).length === 0;
  };
  const validateRegistrationRequestFields = () => {
    const nextErrors: AuthFieldErrors = {};
    const nicknameError = validateNicknameInput(nickname, {
      required: text.login.nicknameRequired,
      tooLong: text.login.nicknameTooLong,
      invalid: text.login.nicknameInvalid
    });
    if (nicknameError) nextErrors.nickname = nicknameError;
    if (!email.trim()) nextErrors.email = text.login.emailRequired;
    if (password.length < 8) nextErrors.password = text.login.passwordTooShort;
    if (password !== confirmPassword) nextErrors.confirmPassword = text.login.passwordMismatch;
    if (captchaRequired && !captchaAnswer.trim()) nextErrors.captchaAnswer = text.login.captchaAnswerRequired;
    setAuthFieldErrors(nextErrors);
    const firstInvalid = (['nickname', 'email', 'password', 'confirmPassword', 'captchaAnswer'] as (keyof AuthFieldErrors)[])
      .find((field) => nextErrors[field]);
    if (firstInvalid) focusAuthField(firstInvalid);
    return Object.keys(nextErrors).length === 0;
  };
  const requestRegistrationVerification = () => {
    if (!validateRegistrationRequestFields()) return;
    register.mutate();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!validateAuthFields()) return;
    if (isRegister) {
      verifyRegister.mutate();
      return;
    }
    login.mutate();
  };

  return (
    <div className={`landing-page${isAuthPage ? ' login-page' : ''}`}>
      <a href={isAuthPage ? '#auth-panel' : '#home-main'} className="skip-to-content">
        {text.login.skipToContent}
      </a>
      <PublicSiteHeader active={isAuthPage ? null : 'home'} signedIn={signedIn} isAuthPage={isAuthPage} />

      <main id={isAuthPage ? undefined : 'home-main'} className={isAuthPage ? 'login-main' : 'landing-main landing-main-public'}>
        {!isAuthPage && (
        <section className="landing-hero">
          <div className="landing-hero-theater">
            <LandingMailStage />

            <div className="landing-hero-copy">
              <h1>{text.login.homeTitle}</h1>
              <p className="landing-hero-lead">{text.login.homeSlogan}</p>

              <div className="landing-actions">
                {signedIn ? (
                  <a className="landing-btn-primary" href="/app/dashboard">
                    <span>{text.publicNav.openConsole}</span>
                    <ArrowRight size={15} aria-hidden="true" />
                  </a>
                ) : registrationAvailable ? (
                  <a className="landing-btn-primary" href="/register">
                    <MailPlus size={15} aria-hidden="true" />
                    <span>{text.login.primaryAction}</span>
                  </a>
                ) : (
                  <a className="landing-btn-primary" href="/login">
                    <span>{text.publicNav.signIn}</span>
                    <ArrowRight size={15} aria-hidden="true" />
                  </a>
                )}
                <a className="landing-btn-secondary" href="https://github.com/jovemail/JoveMail" target="_blank" rel="noopener noreferrer">
                  <Github size={15} aria-hidden="true" />
                  <span>{text.login.secondaryAction}</span>
                </a>
                <a className="landing-btn-link" href="/docs">
                  <span>{text.publicNav.docs}</span>
                  <ArrowUpRight size={14} aria-hidden="true" />
                </a>
              </div>
            </div>
          </div>
        </section>
        )}

        {!isAuthPage && (
        <section className="landing-how" id="how" aria-label={text.login.flowAria}>
          <div className="landing-section-head">
            <span className="landing-section-eyebrow">{text.login.howEyebrow}</span>
            <h2>{text.login.howTitle}</h2>
            <p>{text.login.howDesc}</p>
          </div>

          <div className="landing-how-split">
            <div className="landing-how-aside">
              <ul className="landing-how-list">
                <li>
                  <button
                    type="button"
                    className={`landing-step-row${workbenchTab === 'mx' ? ' is-active' : ''}`}
                    onClick={() => setWorkbenchTab('mx')}
                  >
                    <span className="landing-step-icon" aria-hidden="true">
                      <Network size={16} />
                    </span>
                    <div className="landing-how-step-copy">
                      <b>{text.login.flowDns}</b>
                      <span>{text.login.flowDnsDesc.replace('{mx}', mxTarget)}</span>
                    </div>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className={`landing-step-row${workbenchTab === 'mx' ? ' is-active' : ''}`}
                    onClick={() => setWorkbenchTab('mx')}
                  >
                    <span className="landing-step-icon" aria-hidden="true">
                      <Inbox size={16} />
                    </span>
                    <div className="landing-how-step-copy">
                      <b>{text.login.flowMailbox}</b>
                      <span>{text.login.flowMailboxDesc}</span>
                    </div>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className={`landing-step-row${workbenchTab === 'api' ? ' is-active' : ''}`}
                    onClick={() => setWorkbenchTab('api')}
                  >
                    <span className="landing-step-icon" aria-hidden="true">
                      <Code2 size={16} />
                    </span>
                    <div className="landing-how-step-copy">
                      <b>{text.login.flowApi}</b>
                      <span>{text.login.flowApiDesc}</span>
                    </div>
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className={`landing-step-row${workbenchTab === 'api' ? ' is-active' : ''}`}
                    onClick={() => setWorkbenchTab('api')}
                  >
                    <span className="landing-step-icon" aria-hidden="true">
                      <Radio size={16} />
                    </span>
                    <div className="landing-how-step-copy">
                      <b>{text.login.flowWebhook}</b>
                      <span>{text.login.flowWebhookDesc}</span>
                    </div>
                  </button>
                </li>
              </ul>

              <div className="landing-how-actions">
                {signedIn ? (
                  <a className="landing-btn-primary" href="/app/api-keys">
                    <KeyRound size={15} aria-hidden="true" />
                    <span>{text.publicNav.openConsole}</span>
                  </a>
                ) : registrationAvailable ? (
                  <a className="landing-btn-primary" href="/register">
                    <KeyRound size={15} aria-hidden="true" />
                    <span>{text.login.primaryAction}</span>
                  </a>
                ) : (
                  <a className="landing-btn-primary" href="/login">
                    <KeyRound size={15} aria-hidden="true" />
                    <span>{text.publicNav.signIn}</span>
                  </a>
                )}
                <a className="landing-btn-link" href="/docs">
                  <FileCode2 size={15} aria-hidden="true" />
                  <span>{text.publicNav.docs}</span>
                </a>
              </div>
            </div>

            <aside className="landing-terminal" aria-label={workbenchTab === 'api' ? text.login.apiSnippetAria : text.login.mxConfigTitle}>
              <div className="landing-terminal-bar">
                <div className="landing-terminal-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </div>
                <div className="landing-terminal-tabs" role="tablist" aria-label={text.login.howTitle}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workbenchTab === 'api'}
                    className={`landing-terminal-tab${workbenchTab === 'api' ? ' is-active' : ''}`}
                    onClick={() => setWorkbenchTab('api')}
                  >
                    <Terminal size={12} aria-hidden="true" />
                    <span>{text.login.terminalTab}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workbenchTab === 'mx'}
                    className={`landing-terminal-tab${workbenchTab === 'mx' ? ' is-active' : ''}`}
                    onClick={() => setWorkbenchTab('mx')}
                  >
                    <Network size={12} aria-hidden="true" />
                    <span>MX</span>
                  </button>
                </div>
                <button
                  type="button"
                  className={`landing-terminal-copy${(workbenchTab === 'mx' ? mxCopied : apiSnippetCopied) ? ' is-copied' : ''}`}
                  aria-label={(workbenchTab === 'mx' ? mxCopied : apiSnippetCopied) ? text.common.copied : text.common.copy}
                  title={(workbenchTab === 'mx' ? mxCopied : apiSnippetCopied) ? text.common.copied : text.common.copy}
                  onClick={() => {
                    const payload = workbenchTab === 'mx' ? mxTarget : LANDING_API_SNIPPET;
                    void copy(payload, { toastMessage: text.common.copied }).then((ok) => {
                      if (!ok) return;
                      if (workbenchTab === 'mx') {
                        markMxCopied();
                      } else {
                        markApiSnippetCopied();
                      }
                    });
                  }}
                >
                  {(workbenchTab === 'mx' ? mxCopied : apiSnippetCopied) ? <Check size={14} /> : <CopyIcon size={14} />}
                </button>
              </div>

              {workbenchTab === 'api' ? (
                <div className="landing-terminal-body">
                  <pre className="landing-terminal-code">
                    <code>
                      <span className="term-prompt">$</span>{' '}
                      <span className="term-cmd">curl</span>{' '}
                      <span className="term-url">&quot;$JOVEMAIL_ORIGIN/api/emails?limit=20&quot;</span>{' '}
                      <span className="term-punct">\</span>
                      {'\n  '}
                      <span className="term-flag">-H</span>{' '}
                      <span className="term-str">&quot;X-API-Key: $JOVEMAIL_API_KEY&quot;</span>
                    </code>
                  </pre>
                  <div className="landing-terminal-divider" aria-hidden="true" />
                  <pre className="landing-terminal-code landing-terminal-response">
                    <code>
                      <span className="term-punct">{'{'}</span>
                      {'\n  '}
                      <span className="term-key">&quot;success&quot;</span>
                      <span className="term-punct">: </span>
                      <span className="term-bool">true</span>
                      <span className="term-punct">,</span>
                      {'\n  '}
                      <span className="term-key">&quot;data&quot;</span>
                      <span className="term-punct">: {'{'}</span>
                      {'\n    '}
                      <span className="term-key">&quot;mailbox&quot;</span>
                      <span className="term-punct">: </span>
                      <span className="term-val">&quot;verify@{mxTarget}&quot;</span>
                      <span className="term-punct">,</span>
                      {'\n    '}
                      <span className="term-key">&quot;code&quot;</span>
                      <span className="term-punct">: </span>
                      <span className="term-str">&quot;482916&quot;</span>
                      {'\n  '}
                      <span className="term-punct">{'}'}</span>
                      {'\n'}
                      <span className="term-punct">{'}'}</span>
                    </code>
                  </pre>
                </div>
              ) : (
                <div className="landing-terminal-body">
                  <div className="landing-terminal-mx">
                    <span className="landing-terminal-mx-label">{text.login.mxConfigValue}</span>
                    <code>{mxTarget}</code>
                  </div>
                  <div className="landing-terminal-divider" aria-hidden="true" />
                  <dl className="landing-terminal-specs">
                    <div>
                      <dt>{text.login.mxConfigType}</dt>
                      <dd>MX</dd>
                    </div>
                    <div>
                      <dt className="landing-dns-label-with-tip">
                        {text.login.mxConfigHost}
                        <InfoTip text={text.login.mxConfigHostInfo} />
                      </dt>
                      <dd>{text.login.mxConfigHostValue}</dd>
                    </div>
                    <div>
                      <dt>{text.login.mxConfigPriority}</dt>
                      <dd>10</dd>
                    </div>
                  </dl>
                  <p className="landing-terminal-note">{text.login.domainCardDesc}</p>
                </div>
              )}
            </aside>
          </div>
        </section>
        )}

        {isAuthPage && (
        <div className={`auth-stage${isUnsealing ? ' is-unsealing' : ''}`}>
          <div className="auth-card-wrap">
            <section id="auth-panel" ref={authPanelRef} className={`auth-panel${isUnsealing ? ' is-unsealing' : ''}`} aria-labelledby="auth-heading-title">
              <div className="auth-envelope-head" aria-hidden="true">
                <div className="auth-envelope-pocket" />
                <div className="auth-envelope-flap">
                  <svg className="auth-envelope-flap-face auth-envelope-flap-front" viewBox="0 0 424 88" preserveAspectRatio="none">
                    <path className="auth-flap-fill" d="M0 0H424V22L212 82L0 22V0Z" />
                    <path className="auth-flap-crease" d="M0 22L212 82L424 22" fill="none" />
                  </svg>
                  <svg className="auth-envelope-flap-face auth-envelope-flap-back" viewBox="0 0 424 88" preserveAspectRatio="none">
                    <path className="auth-flap-lining" d="M0 0H424V22L212 82L0 22V0Z" />
                    <path className="auth-flap-crease" d="M0 22L212 82L424 22" fill="none" />
                  </svg>
                </div>
                <div className="auth-brand-badge">
                  <AppLogo />
                </div>
              </div>
              <div className="auth-envelope-sheet">
                <div className="auth-heading">
                  <h1 id="auth-heading-title">{isRegister ? text.login.registerTitle : text.login.title}</h1>
                  <p>{registrationUnavailableResolved ? (emailDeliveryPending ? text.login.registrationDeliveryPendingDesc : text.login.registrationUnavailableAdmin) : isRegister && oauthOnlyRegistration ? text.login.oauthOnlyRegisterDesc : isRegister ? text.login.registerDesc : text.login.desc}</p>
                </div>
                {oauthError?.code === 'registration_closed' && (
                  <div className="oauth-error-alert" role="alert">
                    <span className="oauth-error-alert-icon">
                      <CircleAlert size={18} aria-hidden="true" />
                    </span>
                    <div className="oauth-error-alert-content">
                      <h3>{text.login.oauthRegistrationClosedTitle}</h3>
                      <p>{text.login.oauthRegistrationClosedDesc.replace('{provider}', oauthErrorProviderName)}</p>
                      <button className="btn-secondary" type="button" onClick={clearOAuthError}>
                        <Home size={15} aria-hidden="true" />
                        {text.login.oauthRegistrationClosedAction}
                      </button>
                    </div>
                  </div>
                )}
                {registrationUnavailableResolved && (
                  <div className="oauth-error-alert" role="alert">
                    <span className="oauth-error-alert-icon">
                      <CircleAlert size={18} aria-hidden="true" />
                    </span>
                    <div className="oauth-error-alert-content">
                      <h3>{emailDeliveryPending ? text.login.registrationDeliveryPendingTitle : text.login.registrationUnavailableTitle}</h3>
                      <p>{emailDeliveryPending ? text.login.registrationDeliveryPendingDesc : text.login.registrationUnavailableAdmin}</p>
                      <button className="btn-secondary" type="button" onClick={() => selectAuthMode('login')}>
                        <Home size={15} aria-hidden="true" />
                        {text.login.oauthRegistrationClosedAction}
                      </button>
                    </div>
                  </div>
                )}
                {registrationSettingsPending ? (
                  <AuthPanelSkeleton label={text.common.loading} />
                ) : (!isRegister || emailRegistrationAvailable) && (
                <form className="auth-form" onSubmit={submit}>
                  {isRegister && (
                    <div className="auth-field">
                      <label htmlFor="auth-nickname">{text.login.nickname}</label>
                      <div className="auth-input-wrap">
                        <UserIcon className="auth-input-icon" size={16} aria-hidden="true" />
                        <input
                          id="auth-nickname"
                          className="input auth-input"
                          name="nickname"
                          value={nickname}
                          onChange={(event) => {
                            setNickname(event.target.value);
                            clearAuthFieldError('nickname');
                            setVerification(null);
                            setVerificationCode('');
                          }}
                          autoComplete="nickname"
                          maxLength={80}
                          aria-invalid={Boolean(authFieldErrors.nickname)}
                          aria-describedby={authFieldErrors.nickname ? 'auth-nickname-error' : undefined}
                        />
                      </div>
                      {authFieldErrors.nickname && <span id="auth-nickname-error" className="field-error" role="alert">{authFieldErrors.nickname}</span>}
                    </div>
                  )}
                  <div className="auth-field">
                    <label htmlFor="auth-email">{text.login.email}</label>
                    <div className="auth-input-wrap">
                      <Mail className="auth-input-icon" size={16} aria-hidden="true" />
                      <input
                        id="auth-email"
                        className="input auth-input"
                        name="email"
                        value={email}
                        onChange={(event) => {
                          setEmail(event.target.value);
                          clearAuthFieldError('email');
                          if (isRegister) {
                            setVerification(null);
                            setVerificationCode('');
                          }
                        }}
                        type="email"
                        autoComplete="email"
                        aria-invalid={Boolean(authFieldErrors.email)}
                        aria-describedby={authFieldErrors.email ? 'auth-email-error' : undefined}
                      />
                    </div>
                    {authFieldErrors.email && <span id="auth-email-error" className="field-error" role="alert">{authFieldErrors.email}</span>}
                  </div>
                  <div className="auth-field">
                    <label htmlFor="auth-password">{text.login.password}</label>
                    <div className="auth-input-wrap auth-input-wrap-password">
                      <Lock className="auth-input-icon" size={16} aria-hidden="true" />
                      <input
                        id="auth-password"
                        className="input auth-input"
                        name="password"
                        value={password}
                        onChange={(event) => {
                          setPassword(event.target.value);
                          clearAuthFieldError('password');
                          if (isRegister) {
                            setVerification(null);
                            setVerificationCode('');
                          }
                        }}
                        type={showPassword ? 'text' : 'password'}
                        autoComplete={isRegister ? 'new-password' : 'current-password'}
                        aria-invalid={Boolean(authFieldErrors.password)}
                        aria-describedby={passwordDescription}
                      />
                      <button
                        type="button"
                        className="auth-password-toggle"
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        onClick={() => setShowPassword((prev) => !prev)}
                      >
                        {showPassword ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                      </button>
                    </div>
                    {isRegister && <p id="auth-password-hint" className="auth-password-hint">{text.login.passwordHint}</p>}
                    {authFieldErrors.password && <span id="auth-password-error" className="field-error" role="alert">{authFieldErrors.password}</span>}
                  </div>
                  {isRegister && (
                    <>
                      <div className="auth-confirm-wrapper">
                        <div className="auth-field">
                          <label htmlFor="auth-confirm-password">{text.login.confirmPassword}</label>
                          <div className="auth-input-wrap auth-input-wrap-password">
                            <Lock className="auth-input-icon" size={16} aria-hidden="true" />
                            <input
                              id="auth-confirm-password"
                              className="input auth-input"
                              name="confirm-password"
                              value={confirmPassword}
                              onChange={(event) => {
                                setConfirmPassword(event.target.value);
                                clearAuthFieldError('confirmPassword');
                                setVerification(null);
                                setVerificationCode('');
                              }}
                              type={showConfirmPassword ? 'text' : 'password'}
                              autoComplete="new-password"
                              aria-invalid={Boolean(authFieldErrors.confirmPassword)}
                              aria-describedby={authFieldErrors.confirmPassword ? 'auth-confirm-password-error' : undefined}
                            />
                            <button
                              type="button"
                              className="auth-password-toggle"
                              aria-label={showConfirmPassword ? 'Hide password' : 'Show password'}
                              onClick={() => setShowConfirmPassword((prev) => !prev)}
                            >
                              {showConfirmPassword ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                            </button>
                          </div>
                          {authFieldErrors.confirmPassword && <span id="auth-confirm-password-error" className="field-error" role="alert">{authFieldErrors.confirmPassword}</span>}
                        </div>
                      </div>
                      {turnstileEnabled && (
                        <>
                          <div ref={turnstileContainerRef} className="auth-turnstile-widget" />
                          {turnstileLoadError && (
                            <p className="auth-turnstile-error" role="status">
                              {text.login.turnstileLoadError}
                            </p>
                          )}
                        </>
                      )}
                      {captchaRequired && (
                        <div className="auth-field auth-captcha-box">
                          <label htmlFor="auth-captcha-answer">{text.login.captchaAnswer}</label>
                          <div className="auth-captcha-challenge">
                            <span>{registerCaptcha.isLoading ? text.login.captchaLoading : registerCaptcha.data?.challenge || text.login.captchaLoadError}</span>
                            <button className="icon-button" type="button" onClick={refreshCaptcha} disabled={pending || registerCaptcha.isFetching} aria-label={text.login.captchaRefresh}>
                              <RefreshCcw size={15} />
                            </button>
                          </div>
                          <div className="auth-input-wrap">
                            <ShieldCheck className="auth-input-icon" size={16} aria-hidden="true" />
                            <input
                              id="auth-captcha-answer"
                              className="input auth-input"
                              name="captcha-answer"
                              value={captchaAnswer}
                              onChange={(event) => {
                                setCaptchaAnswer(event.target.value);
                                clearAuthFieldError('captchaAnswer');
                              }}
                              autoComplete="off"
                              aria-invalid={Boolean(authFieldErrors.captchaAnswer)}
                              aria-describedby={authFieldErrors.captchaAnswer ? 'auth-captcha-answer-error' : undefined}
                            />
                          </div>
                          {authFieldErrors.captchaAnswer && <span id="auth-captcha-answer-error" className="field-error" role="alert">{authFieldErrors.captchaAnswer}</span>}
                        </div>
                      )}
                      <div className="auth-field">
                        <label htmlFor="auth-verification-code">{text.login.verificationCode}</label>
                        <div className="auth-verification-row">
                          <div className="auth-input-wrap">
                            <KeyRound className="auth-input-icon" size={16} aria-hidden="true" />
                            <input
                              id="auth-verification-code"
                              className="input auth-input"
                              name="verification-code"
                              value={verificationCode}
                              onChange={(event) => {
                                setVerificationCode(event.target.value);
                                clearAuthFieldError('verificationCode');
                              }}
                              inputMode="numeric"
                              autoComplete="one-time-code"
                              aria-invalid={Boolean(authFieldErrors.verificationCode)}
                              aria-describedby={authFieldErrors.verificationCode ? 'auth-verification-code-error' : verificationHint ? 'auth-verification-code-hint' : undefined}
                            />
                          </div>
                          <button
                            ref={verificationRequestRef}
                            className="btn-secondary auth-verification-request"
                            type="button"
                            disabled={verificationRequestBlocked}
                            onClick={requestRegistrationVerification}
                          >
                            {register.isPending || verificationDeliveryInProgress ? (
                              <LoadingIndicator className="auth-submit-loading" label={verificationDeliveryInProgress ? text.login.verificationDeliverySending : text.login.verificationRequestPending} />
                            ) : verification?.verification_id ? (
                              text.login.resendVerificationCode
                            ) : (
                              text.login.requestVerificationCode
                            )}
                          </button>
                        </div>
                        {authFieldErrors.verificationCode && <span id="auth-verification-code-error" className="field-error" role="alert">{authFieldErrors.verificationCode}</span>}
                        {verificationHint && (
                          <p id="auth-verification-code-hint" className="auth-verification-hint">
                            {verificationHint}
                          </p>
                        )}
                      </div>
                    </>
                  )}
                  {!isRegister && turnstileEnabled && (
                    <>
                      <div ref={turnstileContainerRef} className="auth-turnstile-widget" />
                      {turnstileLoadError && (
                        <p className="auth-turnstile-error" role="status">
                          {text.login.turnstileLoadError}
                        </p>
                      )}
                    </>
                  )}
                  <button ref={authSubmitRef} className="auth-submit-primary auth-submit" type="submit" disabled={authSubmitBlocked}>
                    {verifyRegister.isPending || login.isPending ? (
                      <LoadingIndicator className="auth-submit-loading" label={isRegister ? text.login.verificationPending : text.login.loginPending} />
                    ) : (
                      <>
                        <span>{isRegister ? text.login.verificationSubmit : text.login.submit}</span>
                        {isRegister ? <MailCheck size={16} aria-hidden="true" /> : <ArrowRight size={16} aria-hidden="true" />}
                      </>
                    )}
                  </button>
                  {!isRegister && passkeyEnabled && (
                    <button
                      className="btn-secondary auth-submit auth-passkey-btn"
                      type="button"
                      ref={passkeySubmitRef}
                      disabled={pending}
                      onClick={() => passkeyLogin.mutate()}
                    >
                      {passkeyLogin.isPending ? <LoadingIndicator className="auth-submit-loading" label={text.login.passkeyPending} /> : <><Fingerprint size={16} aria-hidden="true" />{text.login.passkeySubmit}</>}
                    </button>
                  )}
                </form>
                )}
                {visibleOAuthProviderRows.length > 0 && (
                  <div className={`oauth-login-box${oauthOnlyRegistration ? ' oauth-login-box-primary' : ''}`}>
                    {!oauthOnlyRegistration && <div className="oauth-login-divider"><span>{text.oauth.title}</span></div>}
                    <div className="oauth-login-actions">
                      {visibleOAuthProviderRows.map((provider) => {
                        const Icon = provider.provider === 'github' ? Github : CircleUserRound;
                        const actionTemplate = isRegister
                          ? text.oauth.register_with
                          : oauthRegistrationOpen
                            ? text.oauth.continue_with
                            : text.oauth.login_with;
                        const actionLabel = actionTemplate.replace('{provider}', provider.name);
                        return (
                          <button
                            className="oauth-login-button"
                            type="button"
                            key={provider.provider}
                            aria-label={actionLabel}
                            onClick={() => {
                              const currentParams = new URLSearchParams(window.location.search);
                              const target = sanitizeLoginRedirect(currentParams.get('redirect')) ?? '/app/dashboard';
                              const authUrl = new URL(provider.auth_url, window.location.origin);
                              authUrl.searchParams.set('redirect', target);
                              window.location.href =
                                authUrl.origin === window.location.origin
                                  ? `${authUrl.pathname}${authUrl.search}${authUrl.hash}`
                                  : authUrl.toString();
                            }}
                          >
                            <Icon size={17} />
                            {actionLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                {loginSettings.isError && (
                  <p className="oauth-error-fallback">{text.oauth.load_error}</p>
                )}
                {!registrationUnavailableResolved && (
                  <div className="auth-footer-links">
                    {isRegister ? (
                      <>
                        <button
                          type="button"
                          className="auth-footer-link"
                          onClick={() => selectAuthMode('login')}
                        >
                          {isEn ? 'Back to sign in' : '已有账号？去登录'}
                        </button>
                        <a className="auth-footer-link is-muted" href="/faq#account">
                          {isEn ? 'Need help?' : '账号帮助'}
                        </a>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="auth-footer-link"
                          onClick={() => selectAuthMode('register')}
                        >
                          {text.login.registerTab}
                        </button>
                        <button
                          type="button"
                          className="auth-footer-link is-muted"
                          aria-expanded={showForgotHelp}
                          onClick={() => setShowForgotHelp((prev) => !prev)}
                        >
                          {isEn ? 'Forgot password?' : '找回密码'}
                        </button>
                      </>
                    )}
                  </div>
                )}
                {!isRegister && showForgotHelp && (
                  <div className="auth-forgot-hint" role="note">
                    <p>
                      {isEn
                        ? 'Self-service password reset is managed by the site administrator. Contact your admin to reset your password, or check '
                        : '当前由站点管理员统一处理密码重置。请联系管理员在后台协助重置密码，或查看 '}
                      <a href="/faq#account">
                        {isEn ? 'Account FAQ' : '账号常见问题'}
                        <ArrowUpRight size={13} aria-hidden="true" />
                      </a>
                      {isEn ? '.' : '。'}
                    </p>
                  </div>
                )}
              </div>
            </section>
            <p className="auth-page-terms">
              {text.login.termsPrefix || 'By continuing, you agree to our '}
              <a href="/terms">{text.login.termsService || 'Terms of Service'}</a>
              {' '}
              {text.login.termsAnd || 'and'}
              {' '}
              <a href="/privacy">{text.login.privacyPolicy || 'Privacy Policy'}</a>
              .
            </p>
          </div>
        </div>
        )}
      </main>

      {!isAuthPage && (
      <footer className="landing-footer">
        <div className="landing-footer-inner">
          <div className="landing-footer-brandcol">
            <a className="landing-footer-brand" href="/" aria-label={text.publicNav.home}>
              <span className="app-header-brand-mark">
                <AppLogo />
              </span>
              <span>JoveMail</span>
            </a>
          </div>
          <nav className="landing-footer-links" aria-label={text.publicNav.home}>
            {PUBLIC_NAV_ITEMS.map((item) => (
              <a key={item.id} href={item.href}>
                {text.publicNav[item.id]}
              </a>
            ))}
            <a href="/terms">{text.publicNav.terms}</a>
            <a href="/privacy">{text.publicNav.privacy}</a>
          </nav>
          <div className="landing-footer-actions">
            <a className="landing-footer-repo" href="https://github.com/jovemail/JoveMail" target="_blank" rel="noopener noreferrer" aria-label="GitHub">
              <Github size={16} />
            </a>
          </div>
        </div>
        <div className="landing-footer-bottom">
          <p className="landing-footer-tagline">{text.login.footerCopy}</p>
          <span>&copy; {new Date().getFullYear()} JoveMail</span>
        </div>
      </footer>
      )}
    </div>
  );
}

type OAuthErrorState = {
  code: string;
  provider: string;
};

function oauthErrorFromLocation(): OAuthErrorState | null {
  if (typeof window === 'undefined') return null;

  const fromSearch = oauthErrorFromParams(new URLSearchParams(window.location.search));
  if (fromSearch) return fromSearch;

  const queryStart = window.location.hash.indexOf('?');
  if (queryStart < 0) return null;
  return oauthErrorFromParams(new URLSearchParams(window.location.hash.slice(queryStart + 1)));
}

function oauthErrorFromParams(params: URLSearchParams): OAuthErrorState | null {
  const code = params.get('oauth_error');
  if (!code) return null;
  return {
    code,
    provider: params.get('oauth_provider') || ''
  };
}

function oauthProviderDisplayName(provider: string) {
  if (provider === 'github') return 'GitHub';
  if (provider === 'linuxdo') return 'Linux.do';
  return provider;
}

function AuthPanelSkeleton({ label }: { label: string }) {
  return (
    <div className="auth-loading-state" role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">{label}</span>
      <div className="auth-form-skeleton" aria-hidden="true">
        <span className="auth-skeleton-line auth-skeleton-line-wide" />
        <span className="auth-skeleton-input" />
        <span className="auth-skeleton-input" />
        <span className="auth-skeleton-line" />
        <span className="auth-skeleton-button" />
        <span className="auth-skeleton-divider" />
        <span className="auth-skeleton-button auth-skeleton-button-muted" />
      </div>
    </div>
  );
}

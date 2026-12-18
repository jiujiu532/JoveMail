import { useEffect, useLayoutEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, CircleHelp, Globe2, Inbox, Mail, MailPlus, SlidersHorizontal } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { MailPlanes, User, UserOnboardingStatus } from '../../api';
import { api, patchJSON } from '../../api';
import { useMailPlanes } from '../../hooks/useMailPlanes';
import { queryKeys } from '../../lib/queryKeys';
import { useText } from '../../locales';
import type { Page } from '../../store';
import { isAdminConsolePage } from '../../features/admin/pageIds';
import { useAppStore } from '../../store';
import { TourSpotlight } from './TourSpotlight';

type OnboardingStep = {
  id: 'welcome' | 'domain' | 'mailbox' | 'receive' | 'admin-planes' | 'admin-pools';
  page?: Page;
  target?: string;
  spotlightTarget?: string;
  title: string;
  body: string;
  action: string;
  icon: LucideIcon;
};

const ACTIVE_TARGET_ATTR = 'data-onboarding-active';
import { canOpenAdminPage } from '../../features/admin/permissions';

const ADMIN_GUIDE_STORAGE_PREFIX = 'jovemail.admin-mail-guide.';

type GuideMode = 'required' | 'replay' | 'admin' | null;

function adminGuideStorageKey(userId: number) {
  return `${ADMIN_GUIDE_STORAGE_PREFIX}${userId}`;
}

function readAdminGuideDone(userId: number) {
  try {
    return window.localStorage.getItem(adminGuideStorageKey(userId)) === 'done';
  } catch {
    return false;
  }
}

function writeAdminGuideDone(userId: number) {
  try {
    window.localStorage.setItem(adminGuideStorageKey(userId), 'done');
  } catch {
    /* ignore quota / private mode */
  }
}

export function OnboardingGuide({
  user,
  replayKey = 0,
  onVisibilityChange
}: {
  user: User;
  replayKey?: number;
  onVisibilityChange?: (visible: boolean) => void;
}) {
  const text = useText();
  const queryClient = useQueryClient();
  const page = useAppStore((state) => state.page);
  const setPage = useAppStore((state) => state.setPage);
  const [mode, setMode] = useState<GuideMode>(null);
  const [position, setPosition] = useState(0);
  const [adminGuideDone, setAdminGuideDone] = useState(() => readAdminGuideDone(user.id));
  const planes = useMailPlanes();
  const onboarding = useQuery({
    queryKey: [...queryKeys.userOnboarding, user.id],
    queryFn: () => api<UserOnboardingStatus>('/api/user/onboarding'),
    enabled: true,
    retry: false,
    staleTime: 30_000
  });

  const userComplete = Boolean(
    onboarding.data && (onboarding.data.completed || onboarding.data.skipped || !onboarding.data.required)
  );
  const inAdminArea = isAdminConsolePage(page) && canOpenAdminPage(user, 'admin-mail-planes') && canOpenAdminPage(user, 'admin-remote-pools');
  const isReplayMode = mode === 'replay';
  const isAdminMode = mode === 'admin';
  const visible = mode !== null && !(isAdminMode && !inAdminArea);
  const requireDomain = Boolean(onboarding.data?.require_public_domain_for_quota);
  const canFinish = mode === 'required' && onboarding.data?.can_complete === true;
  const domainEnabled = planes.isSuccess ? planes.data?.domain_enabled : undefined;
  const blocked = !isAdminMode && !canFinish && domainEnabled !== true;
  const steps = isAdminMode ? buildAdminSteps(text) : buildUserSteps(text, requireDomain);
  // 服务端的 advanced 表示前置条件已满足，不是切页指令。重播仍按用户的点击逐步前进。
  const needsDomain = requireDomain && (onboarding.data?.next_step === 'domain' || !onboarding.data?.has_ready_public_domain);
  const requiredStep = canFinish ? 'receive' : needsDomain ? 'domain' : 'mailbox';
  const requiredIndex = steps.findIndex((step) => step.id === requiredStep);
  const stepIndex = mode === 'required' && (position > 0 || canFinish)
    ? requiredIndex
    : Math.min(position, steps.length - 1);
  const activeStep = steps[stepIndex];
  const target = visible && !blocked && activeStep?.page === page ? activeStep.target : undefined;

  useEffect(() => {
    setAdminGuideDone(readAdminGuideDone(user.id));
  }, [user.id]);

  useEffect(() => {
    if (onboarding.data?.required) {
      setMode('required');
      setPosition(0);
      return;
    }
    setMode((current) => (current === 'replay' || current === 'admin' ? current : null));
  }, [onboarding.data?.required, user.id]);

  useEffect(() => {
    if (!replayKey || !onboarding.data?.enabled) return;
    setMode('replay');
    setPosition(0);
  }, [onboarding.data?.enabled, replayKey]);

  useEffect(() => {
    if (mode === 'admin' && !inAdminArea) {
      setMode(null);
      return;
    }
    if (user.role !== 'admin' || adminGuideDone || !userComplete || inAdminArea === false) return;
    if (mode === 'required' || mode === 'replay' || mode === 'admin') return;
    setMode('admin');
    setPosition(0);
  }, [adminGuideDone, inAdminArea, mode, user.role, userComplete]);

  useLayoutEffect(() => {
    if (!target) return;
    document.documentElement.setAttribute(ACTIVE_TARGET_ATTR, target);
    const inset = document.querySelector<HTMLElement>('.app-inset-content');
    const stop = inset && watchGuideTarget(inset, target);
    return () => {
      stop?.();
      document.documentElement.removeAttribute(ACTIVE_TARGET_ATTR);
    };
  }, [target, user.id]);

  const { mutate, isPending, reset } = useMutation({
    mutationFn: (payload: { completed: true } | { skipped: true }) => patchJSON<UserOnboardingStatus>('/api/user/onboarding', payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [...queryKeys.userOnboarding, user.id] });
      queryClient.invalidateQueries({ queryKey: queryKeys.me });
    }
  });
  // 页面、用户或引导切换时解除本次 mutate 的回调，迟到的保存不能带走用户。
  useLayoutEffect(() => reset, [mode, page, replayKey, reset, user.id]);

  const actuallyOpen = Boolean(
    visible &&
    activeStep &&
    !(mode === 'required' && !onboarding.data?.required) &&
    !(mode === 'replay' && !onboarding.data?.enabled)
  );

  useEffect(() => {
    onVisibilityChange?.(actuallyOpen);
  }, [actuallyOpen, onVisibilityChange]);

  const spotlightSelectors: string[] = [];
  if (actuallyOpen && activeStep) {
    if (blocked) {
      spotlightSelectors.push('[data-nav-page="inbox"]');
    } else if (activeStep.id === 'welcome') {
      spotlightSelectors.push(requireDomain ? '[data-nav-page="domain-management"]' : '[data-nav-page="inbox"]');
    } else {
      const anchor = activeStep.target || activeStep.spotlightTarget;
      if (anchor && (!activeStep.page || activeStep.page === page)) {
        spotlightSelectors.push(`[data-onboarding-target="${anchor}"]`);
      }
      if (activeStep.page) {
        spotlightSelectors.push(`#console-hub-tab-${activeStep.page}`);
        spotlightSelectors.push(`[data-nav-page="${activeStep.page}"]`);
        if (activeStep.page === 'admin-remote-pools') {
          spotlightSelectors.push('[data-nav-page="admin-mail-planes"]');
        }
      }
    }
  }

  if (!actuallyOpen || !activeStep) return null;

  const Icon = blocked ? Mail : activeStep.icon;
  const isLast = activeStep.id === 'receive' || activeStep.id === 'admin-pools';
  const showAdvanced = !blocked && activeStep.id === 'receive' && planes.isSuccess && planes.data?.advanced_enabled === true;
  const busy = isPending || (blocked ? planes.isFetching : onboarding.isRefetching);
  const closeGuide = () => {
    if (isAdminMode) {
      writeAdminGuideDone(user.id);
      setAdminGuideDone(true);
    }
    setMode(null);
  };
  const visitAdvanced = () => {
    // 保存期间开关可能已刷新，不能依赖点击时的快照。
    const current = queryClient.getQueryState<MailPlanes>(queryKeys.mailPlanes);
    if (current?.status === 'success' && current.data?.advanced_enabled === true) setPage('advanced-mailboxes');
  };
  const finish = (explore = false) => {
    if (isReplayMode || isAdminMode) {
      closeGuide();
      if (explore) visitAdvanced();
    } else if (canFinish) {
      mutate({ completed: true }, {
        onSuccess: (status) => {
          closeGuide();
          if (explore && status.completed) visitAdvanced();
        },
        onError: (error) => toast.error(error.message)
      });
    }
  };
  const skip = () => {
    if (isReplayMode || isAdminMode) closeGuide();
    else mutate({ skipped: true }, { onSuccess: closeGuide, onError: (error) => toast.error(error.message) });
  };
  const goToStep = (index: number) => {
    const destination = steps[index]?.page;
    if (destination && destination !== page) {
      setPage(destination);
      if (useAppStore.getState().page !== destination) return;
    }
    setPosition(index);
  };

  let title = activeStep.title;
  let body = activeStep.body;
  let primaryLabel = activeStep.action;
  let next = () => goToStep(stepIndex + 1);
  if (blocked) {
    title = text.page.inbox;
    body = domainEnabled === false ? text.onboarding.domainClosed
      : planes.isPending ? text.onboarding.checkingDomain : text.onboarding.domainCheckFailed;
    primaryLabel = domainEnabled === false || planes.isPending ? '' : text.common.retry;
    next = () => { void planes.refetch(); };
  } else if (isLast) {
    next = () => finish();
  } else if (mode === 'required') {
    if (activeStep.id === 'welcome') {
      next = () => goToStep(requiredIndex);
    } else if (activeStep.page !== page) {
      primaryLabel = activeStep.id === 'domain' ? text.onboarding.domainTitle : text.onboarding.nextMailbox;
      next = () => goToStep(stepIndex);
    } else {
      primaryLabel = text.onboarding.checkProgress;
      next = () => { void onboarding.refetch(); };
    }
  }

  return (
    <TourSpotlight
      open={actuallyOpen}
      selectors={spotlightSelectors}
      stepKey={`${mode ?? 'none'}:${activeStep.id}:${page}:${blocked ? 'blocked' : 'ok'}`}
      autoScrollTarget={false}
      onEscape={isReplayMode || isAdminMode ? skip : undefined}
      wrapperClassName="onboarding-guide"
      panelClassName="onboarding-guide-panel max-xl:max-h-[45dvh] max-xl:overflow-y-auto"
      ariaLive="polite"
      ariaLabelledBy="onboarding-guide-title"
      ariaDescribedBy="onboarding-guide-desc"
    >
      <div className="onboarding-guide-head">
        <div className="onboarding-guide-icon">
          <Icon size={18} aria-hidden="true" />
        </div>
        <div>
          {!blocked && <span>{text.onboarding.step.replace('{current}', String(stepIndex + 1)).replace('{total}', String(steps.length))}</span>}
          <h2 id="onboarding-guide-title">{title}</h2>
        </div>
      </div>
      <p id="onboarding-guide-desc">{body}</p>
      {!blocked && (
        <div className="onboarding-guide-dots" aria-hidden="true">
          {steps.map((step, index) => (
            <span key={step.id} className={index === stepIndex ? 'active' : ''} />
          ))}
        </div>
      )}
      <div className="onboarding-guide-actions">
        <button className="btn-ghost" type="button" onClick={skip} disabled={isPending}>
          {isReplayMode || isAdminMode ? text.onboarding.close : text.onboarding.skip}
        </button>
        {showAdvanced && (
          <button className="btn-ghost" type="button" onClick={() => finish(true)} disabled={busy}>
            {text.onboarding.nextAdvanced}
          </button>
        )}
        {primaryLabel && (
          <button className="btn-primary" type="button" onClick={next} disabled={busy}>
            {busy ? text.common.loading : primaryLabel}
            {isLast ? <CheckCircle2 size={15} /> : <ArrowRight size={15} />}
          </button>
        )}
      </div>
    </TourSpotlight>
  );
}

// 懒加载和申请条件都可能晚于引导就绪。只在本页定位一次，不抢用户正在操作的焦点。
function watchGuideTarget(inset: HTMLElement, target: string) {
  const observer = new MutationObserver(reveal);
  const stop = () => {
    observer.disconnect();
    inset.removeEventListener('pointerdown', stop);
    inset.removeEventListener('keydown', stop);
    inset.removeEventListener('wheel', stop);
  };
  function reveal() {
    const element = inset.querySelector<HTMLElement>(`[data-onboarding-target="${target}"]`);
    if (!element || element.matches(':disabled')) return;
    stop();
    if (inset.contains(document.activeElement)) return;
    const rect = element.getBoundingClientRect();
    const bounds = inset.getBoundingClientRect();
    const panel = document.querySelector('.onboarding-guide-panel')?.getBoundingClientRect();
    const covered = panel && rect.right > panel.left && rect.left < panel.right && rect.bottom > panel.top && rect.top < panel.bottom;
    if (covered || rect.top < bounds.top || rect.bottom > bounds.bottom) {
      element.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });
    }
  }
  observer.observe(inset, { childList: true, subtree: true, attributeFilter: ['disabled'] });
  inset.addEventListener('pointerdown', stop);
  inset.addEventListener('keydown', stop);
  inset.addEventListener('wheel', stop, { passive: true });
  reveal();
  return stop;
}

function buildUserSteps(text: ReturnType<typeof useText>, requirePublicDomainForQuota: boolean): OnboardingStep[] {
  return [
    {
      id: 'welcome',
      title: requirePublicDomainForQuota ? text.onboarding.welcomeDomainTitle : text.onboarding.welcomeTitle,
      body: requirePublicDomainForQuota ? text.onboarding.welcomeDomainBody : text.onboarding.welcomeBody,
      action: text.onboarding.start,
      icon: CircleHelp
    },
    ...(requirePublicDomainForQuota ? [{
      id: 'domain' as const,
      page: 'domain-management' as const,
      target: 'add-domain',
      title: text.onboarding.domainTitle,
      body: text.onboarding.domainBody,
      action: text.onboarding.nextMailbox,
      icon: Globe2
    }] : []),
    {
      id: 'mailbox',
      page: 'inbox',
      target: 'create-mailbox',
      title: text.onboarding.mailboxTitle,
      body: text.onboarding.mailboxBody,
      action: text.onboarding.nextReceive,
      icon: MailPlus
    },
    {
      id: 'receive',
      page: 'inbox',
      spotlightTarget: 'inbox-messages',
      title: text.onboarding.receiveTitle,
      body: text.onboarding.receiveBody,
      action: text.onboarding.finish,
      icon: Mail
    }
  ];
}

function buildAdminSteps(text: ReturnType<typeof useText>): OnboardingStep[] {
  return [
    {
      id: 'admin-planes',
      page: 'admin-mail-planes',
      spotlightTarget: 'admin-mail-planes',
      title: text.onboarding.adminPlanesTitle,
      body: text.onboarding.adminPlanesBody,
      action: text.onboarding.nextAdminPools,
      icon: SlidersHorizontal
    },
    {
      id: 'admin-pools',
      page: 'admin-remote-pools',
      spotlightTarget: 'admin-remote-pools',
      title: text.onboarding.adminPoolsTitle,
      body: text.onboarding.adminPoolsBody,
      action: text.onboarding.finish,
      icon: Inbox
    }
  ];
}

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, CircleHelp, Globe2, Inbox, Mail, MailPlus, SlidersHorizontal } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import type { User, UserOnboardingStatus } from '../../api';
import { api, patchJSON } from '../../api';
import { useText } from '../../locales';
import type { Page } from '../../store';
import { useAppStore } from '../../store';

type OnboardingStep = {
  id: 'welcome' | 'domain' | 'mailbox' | 'advanced' | 'admin-planes' | 'admin-pools';
  page?: Page;
  target?: string;
  title: string;
  body: string;
  action: string;
  icon: LucideIcon;
};

const ACTIVE_TARGET_ATTR = 'data-onboarding-active';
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

export function OnboardingGuide({ user, replayKey = 0 }: { user: User; replayKey?: number }) {
  const text = useText();
  const queryClient = useQueryClient();
  const page = useAppStore((state) => state.page);
  const setPage = useAppStore((state) => state.setPage);
  const [mode, setMode] = useState<GuideMode>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [adminGuideDone, setAdminGuideDone] = useState(() => readAdminGuideDone(user.id));

  const onboarding = useQuery({
    queryKey: ['user-onboarding', user.id],
    queryFn: () => api<UserOnboardingStatus>('/api/user/onboarding'),
    enabled: true,
    retry: false,
    staleTime: 30_000
  });

  const userComplete = Boolean(
    onboarding.data && (onboarding.data.completed || onboarding.data.skipped || !onboarding.data.required)
  );
  const inAdminArea =
    page.startsWith('admin-') || page === 'users' || page === 'announcements' || page === 'dns-providers';
  const adminSteps = useMemo(() => buildAdminSteps(text), [text]);
  const userSteps = useMemo(
    () => buildUserSteps(text, Boolean(onboarding.data?.require_public_domain_for_quota)),
    [onboarding.data?.require_public_domain_for_quota, text]
  );
  const steps = mode === 'admin' ? adminSteps : userSteps;
  const nextStepIndex = useMemo(() => {
    const nextStep = onboarding.data?.next_step;
    const index = userSteps.findIndex((step) => step.id === nextStep);
    return index >= 0 ? index : Math.min(1, userSteps.length - 1);
  }, [onboarding.data?.next_step, userSteps]);
  const activeStep = steps[Math.min(stepIndex, steps.length - 1)];
  const isWelcomeStep = activeStep?.id === 'welcome';
  const isLastUserStep = activeStep?.id === 'advanced';
  const isLastAdminStep = activeStep?.id === 'admin-pools';
  const canFinish = isLastUserStep && Boolean(onboarding.data?.can_complete);
  const visible = mode !== null && !(mode === 'admin' && !inAdminArea);
  const isReplayMode = mode === 'replay';
  const isAdminMode = mode === 'admin';

  useEffect(() => {
    setAdminGuideDone(readAdminGuideDone(user.id));
  }, [user.id]);

  useEffect(() => {
    if (onboarding.data?.required) {
      setMode('required');
      setStepIndex(0);
      return;
    }
    setMode((current) => (current === 'replay' || current === 'admin' ? current : null));
  }, [onboarding.data?.required, user.id]);

  useEffect(() => {
    if (!visible || mode !== 'required' || isWelcomeStep) return;
    setStepIndex(nextStepIndex);
  }, [isWelcomeStep, mode, nextStepIndex, visible]);

  useEffect(() => {
    if (!replayKey || !onboarding.data?.enabled) return;
    setMode('replay');
    setStepIndex(0);
  }, [onboarding.data?.enabled, replayKey]);

  useEffect(() => {
    if (mode === 'admin' && !inAdminArea) {
      setMode(null);
      return;
    }
    if (user.role !== 'admin' || adminGuideDone || !userComplete || inAdminArea === false) return;
    if (mode === 'required' || mode === 'replay' || mode === 'admin') return;
    setMode('admin');
    setStepIndex(0);
  }, [adminGuideDone, inAdminArea, mode, user.role, userComplete]);

  useEffect(() => {
    if (!visible || !activeStep?.page) return;
    if (mode === 'admin') {
      if (!inAdminArea) return;
      // 管理区只在当前步对应页时跟页；用户点了别的管理页就别拽回去。
      return;
    }
    setPage(activeStep.page);
  }, [activeStep?.page, inAdminArea, mode, setPage, visible]);

  useEffect(() => {
    document.documentElement.removeAttribute(ACTIVE_TARGET_ATTR);
    if (!visible || !activeStep?.target) return;

    document.documentElement.setAttribute(ACTIVE_TARGET_ATTR, activeStep.target);
    const timer = window.setTimeout(() => {
      const target = document.querySelector(`[data-onboarding-target="${activeStep.target}"]`);
      if (target instanceof HTMLElement) {
        target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
      }
    }, 260);

    return () => {
      window.clearTimeout(timer);
      document.documentElement.removeAttribute(ACTIVE_TARGET_ATTR);
    };
  }, [activeStep?.target, visible]);

  const updateOnboarding = useMutation({
    mutationFn: (payload: { completed?: boolean; skipped?: boolean }) => patchJSON<UserOnboardingStatus>('/api/user/onboarding', payload),
    onSuccess: () => {
      setMode(null);
      document.documentElement.removeAttribute(ACTIVE_TARGET_ATTR);
      queryClient.invalidateQueries({ queryKey: ['user-onboarding', user.id] });
      queryClient.invalidateQueries({ queryKey: ['me'] });
    },
    onError: (error) => toast.error(error.message)
  });

  if (!visible || !activeStep) return null;
  if (mode === 'required' && !onboarding.data?.required) return null;
  if (mode === 'replay' && !onboarding.data?.enabled) return null;

  const Icon = activeStep.icon;
  const complete = () => updateOnboarding.mutate({ completed: true });
  const closeGuide = () => {
    setMode(null);
    document.documentElement.removeAttribute(ACTIVE_TARGET_ATTR);
  };
  const finishAdminGuide = () => {
    writeAdminGuideDone(user.id);
    setAdminGuideDone(true);
    closeGuide();
  };
  const skip = () => {
    if (isReplayMode || isAdminMode) {
      if (isAdminMode) finishAdminGuide();
      else closeGuide();
      return;
    }
    updateOnboarding.mutate({ skipped: true });
  };
  const next = () => {
    if (isReplayMode || isAdminMode) {
      if ((isAdminMode && isLastAdminStep) || (!isAdminMode && isLastUserStep)) {
        if (isAdminMode) finishAdminGuide();
        else closeGuide();
        return;
      }
      const upcoming = steps[Math.min(stepIndex + 1, steps.length - 1)];
      if (upcoming?.page) setPage(upcoming.page);
      setStepIndex((index) => Math.min(index + 1, steps.length - 1));
      return;
    }
    if (isWelcomeStep) {
      setStepIndex(nextStepIndex);
      return;
    }
    if (canFinish) {
      complete();
      return;
    }
    void onboarding.refetch();
  };
  const primaryLabel = updateOnboarding.isPending || onboarding.isRefetching
    ? text.common.loading
    : isReplayMode || isAdminMode
      ? (isAdminMode ? isLastAdminStep : isLastUserStep)
        ? text.onboarding.finish
        : activeStep.action
      : isWelcomeStep
        ? activeStep.action
        : canFinish
          ? text.onboarding.finish
          : text.onboarding.checkProgress;
  const showCompletionIcon = isReplayMode
    ? isLastUserStep
    : isAdminMode
      ? isLastAdminStep
      : canFinish;

  return (
    <div className="onboarding-guide" aria-live="polite">
      <div className="onboarding-guide-scrim" aria-hidden="true" />
      <section
        className="onboarding-guide-panel"
        role="dialog"
        aria-labelledby="onboarding-guide-title"
        aria-describedby="onboarding-guide-desc"
      >
        <div className="onboarding-guide-head">
          <div className="onboarding-guide-icon">
            <Icon size={18} aria-hidden="true" />
          </div>
          <div>
            <span>{text.onboarding.step.replace('{current}', String(stepIndex + 1)).replace('{total}', String(steps.length))}</span>
            <h2 id="onboarding-guide-title">{activeStep.title}</h2>
          </div>
        </div>
        <p id="onboarding-guide-desc">{activeStep.body}</p>
        <div className="onboarding-guide-dots" aria-hidden="true">
          {steps.map((step, index) => (
            <span key={step.id} className={index === stepIndex ? 'active' : ''} />
          ))}
        </div>
        <div className="onboarding-guide-actions">
          <button className="btn-ghost" type="button" onClick={skip} disabled={updateOnboarding.isPending}>
            {isReplayMode || isAdminMode ? text.onboarding.close : text.onboarding.skip}
          </button>
          <button className="btn-primary" type="button" onClick={next} disabled={updateOnboarding.isPending || onboarding.isRefetching}>
            {primaryLabel}
            {showCompletionIcon ? <CheckCircle2 size={15} /> : <ArrowRight size={15} />}
          </button>
        </div>
      </section>
    </div>
  );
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
      action: text.onboarding.nextAdvanced,
      icon: MailPlus
    },
    {
      id: 'advanced',
      page: 'advanced-mailboxes',
      title: text.onboarding.advancedTitle,
      body: text.onboarding.advancedBody,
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
      title: text.onboarding.adminPlanesTitle,
      body: text.onboarding.adminPlanesBody,
      action: text.onboarding.nextAdminPools,
      icon: SlidersHorizontal
    },
    {
      id: 'admin-pools',
      page: 'admin-remote-pools',
      title: text.onboarding.adminPoolsTitle,
      body: text.onboarding.adminPoolsBody,
      action: text.onboarding.finish,
      icon: Inbox
    }
  ];
}

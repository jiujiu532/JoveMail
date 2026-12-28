import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, CircleHelp, X } from 'lucide-react';
import { isAdminConsolePage } from '../../features/admin/pageIds';
import { mailPlaneNavFlags, useMailPlanes } from '../../hooks/useMailPlanes';
import { AUTOMATION_GUIDE_KEY, automationGuideSteps } from '../../lib/automationHelp';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import type { Page } from '../../store';
import { TourSpotlight } from './TourSpotlight';

const STEP_TARGETS: Record<string, string> = {
  'extractor-rules': 'extractor-create',
  'external-accounts': 'external-connect',
  'advanced-mailboxes': 'advanced-workspace',
  'api-keys': 'create-api-key'
};

type Props = {
  enabled: boolean;
  replayKey?: number;
};

function readDone(): boolean {
  try {
    return localStorage.getItem(AUTOMATION_GUIDE_KEY) === 'done';
  } catch {
    return true;
  }
}

function markDone() {
  try {
    localStorage.setItem(AUTOMATION_GUIDE_KEY, 'done');
  } catch {
    /* ignore */
  }
}

// 非手动重放的首次引导只在工作台总览或引导目标页触发，避免在管理后台或业务表单页半路遮挡操作。
function canAutoOpenOnPage(page: Page, steps: readonly { page: Page }[]): boolean {
  if (isAdminConsolePage(page)) return false;
  if (page === 'dashboard') return true;
  return steps.some((item) => item.page === page);
}

export function AutomationGuide({ enabled, replayKey = 0 }: Props) {
  const text = useText();
  const setPage = useAppStore((s) => s.setPage);
  const page = useAppStore((s) => s.page);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);
  const followPages = useRef(false);
  const pinnedPage = useRef<Page | null>(null);
  const lastHandledReplayKey = useRef(0);

  const mailPlanes = useMailPlanes();
  const { domainEnabled, advancedEnabled } = mailPlaneNavFlags(mailPlanes.data);

  const steps = useMemo(
    () =>
      automationGuideSteps
        .filter((item) => {
          // 过滤已关闭邮件平面对应的引导步骤，避免引导跳转到不可用页面。
          if (item.page === 'inbox' && !domainEnabled) return false;
          if (item.page === 'advanced-mailboxes' && !advancedEnabled) return false;
          return true;
        })
        .map((item) => {
          switch (item.id) {
            case 'extractor-rules':
              return { ...item, title: text.automationGuide.extractorTitle, body: text.automationGuide.extractorBody };
            case 'external-accounts':
              return { ...item, title: text.automationGuide.externalTitle, body: text.automationGuide.externalBody };
            case 'advanced-mailboxes':
              return { ...item, title: text.automationGuide.advancedTitle, body: text.automationGuide.advancedBody };
            case 'api-keys':
              return { ...item, title: text.automationGuide.apiKeysTitle, body: text.automationGuide.apiKeysBody };
          }
        }),
    [advancedEnabled, domainEnabled, text]
  );
  const safeStep = steps.length > 0 ? Math.min(step, steps.length - 1) : 0;
  const current = steps.length > 0 ? steps[safeStep] : undefined;

  const close = (persist: boolean) => {
    if (persist) markDone();
    followPages.current = false;
    pinnedPage.current = null;
    setOpen(false);
  };

  const moveToStep = (index: number, hijack: boolean) => {
    if (steps.length === 0) return;
    const next = Math.min(Math.max(index, 0), steps.length - 1);
    const target = steps[next];
    if (hijack && target?.page) {
      setPage(target.page);
      // 用户保留草稿时立即结束本次重播，后续换页不再抢回引导目标。
      if (useAppStore.getState().page !== target.page) {
        close(false);
        return;
      }
    }
    followPages.current = hijack;
    setStep(next);
  };

  useEffect(() => {
    if (!enabled) return;
    if (replayKey > 0 && replayKey !== lastHandledReplayKey.current) {
      lastHandledReplayKey.current = replayKey;
      pinnedPage.current = null;
      setOpen(true);
      moveToStep(0, true);
      return;
    }
    if (replayKey === 0 && !readDone() && canAutoOpenOnPage(page, steps)) {
      pinnedPage.current = null;
      setOpen(true);
      moveToStep(0, false);
    }
    // 只在开关/重放变化时打开；步骤跳转走 moveToStep。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, replayKey]);

  // 重放或点下一步才跟页。首次 overlay 停在落地页；侧栏离开仍关掉。
  useEffect(() => {
    if (!open || !current) return;
    if (!followPages.current) {
      if (pinnedPage.current == null) {
        pinnedPage.current = page;
        return;
      }
      if (page !== pinnedPage.current) {
        close(true);
      }
      return;
    }
    if (page !== current.page && page === useAppStore.getState().page) {
      close(true);
    }
  }, [current, open, page]);

  const isVisible = Boolean(enabled && open && current);
  const spotlightSelectors = useMemo(() => {
    if (!isVisible || !current) return [];
    const targetAttr = STEP_TARGETS[current.id];
    const list: string[] = [];
    if (targetAttr && page === current.page) {
      list.push(`[data-onboarding-target="${targetAttr}"]`);
    }
    list.push(`[data-nav-page="${current.page}"]`);
    return list;
  }, [current, isVisible, page]);

  if (!isVisible || !current) return null;

  const isLast = safeStep >= steps.length - 1;

  return (
    <TourSpotlight
      open={isVisible}
      selectors={spotlightSelectors}
      stepKey={`automation:${current.id}:${page}`}
      onEscape={() => close(true)}
      wrapperClassName="automation-guide-overlay"
      panelClassName="automation-guide-card"
      ariaModal
      ariaLabel={text.automationGuide.title}
    >
      <div className="automation-guide-top">
        <div className="automation-guide-badge">
          <CircleHelp size={15} />
          {text.automationGuide.badge
            .replace('{current}', String(safeStep + 1))
            .replace('{total}', String(steps.length))}
        </div>
        <button type="button" className="btn-ghost automation-guide-close" onClick={() => close(true)} aria-label={text.common.close}>
          <X size={16} />
        </button>
      </div>
      <h3 className="automation-guide-title">{current.title}</h3>
      <p className="automation-guide-body">{current.body}</p>
      <div className="automation-guide-dots" aria-hidden>
        {steps.map((s, i) => (
          <span key={s.id} className={`automation-guide-dot ${i === safeStep ? 'is-active' : i < safeStep ? 'is-done' : ''}`} />
        ))}
      </div>
      <div className="automation-guide-actions">
        <button type="button" className="btn-ghost" onClick={() => close(true)}>
          {text.automationGuide.skip}
        </button>
        <div className="automation-guide-actions-right">
          {safeStep > 0 ? (
            <button type="button" className="btn-secondary" onClick={() => moveToStep(safeStep - 1, true)}>
              {text.automationGuide.prev}
            </button>
          ) : null}
          <button
            type="button"
            className="btn-primary"
            onClick={() => {
              if (isLast) {
                close(true);
                return;
              }
              if (!followPages.current) {
                moveToStep(step, true);
                return;
              }
              moveToStep(step + 1, true);
            }}
          >
            {isLast ? (
              <>
                <CheckCircle2 size={16} />
                {text.automationGuide.done}
              </>
            ) : (
              <>
                {text.automationGuide.next}
                <ArrowRight size={16} />
              </>
            )}
          </button>
        </div>
      </div>
    </TourSpotlight>
  );
}

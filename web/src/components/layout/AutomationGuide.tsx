import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, CircleHelp, X } from 'lucide-react';
import { AUTOMATION_GUIDE_KEY, automationGuideSteps } from '../../lib/automationHelp';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import type { Page } from '../../store';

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

export function AutomationGuide({ enabled, replayKey = 0 }: Props) {
  const text = useText();
  const setPage = useAppStore((s) => s.setPage);
  const page = useAppStore((s) => s.page);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);
  const pendingSync = useRef(false);
  const followPages = useRef(false);
  const pinnedPage = useRef<Page | null>(null);

  const steps = useMemo(
    () =>
      automationGuideSteps.map((item) => {
        switch (item.id) {
          case 'extractor-rules':
            return { ...item, title: text.automationGuide.extractorTitle, body: text.automationGuide.extractorBody };
          case 'external-accounts':
            return { ...item, title: text.automationGuide.externalTitle, body: text.automationGuide.externalBody };
          case 'advanced-mailboxes':
            return { ...item, title: text.automationGuide.advancedTitle, body: text.automationGuide.advancedBody };
          case 'api-keys':
            return { ...item, title: text.automationGuide.apiKeysTitle, body: text.automationGuide.apiKeysBody };
          default:
            return item;
        }
      }),
    [text]
  );
  const current = steps[Math.min(step, steps.length - 1)];

  const close = (persist: boolean) => {
    if (persist) markDone();
    pendingSync.current = false;
    followPages.current = false;
    pinnedPage.current = null;
    setOpen(false);
  };

  const moveToStep = (index: number, hijack: boolean) => {
    const next = Math.min(Math.max(index, 0), steps.length - 1);
    const target = steps[next];
    followPages.current = hijack;
    pendingSync.current = hijack;
    setStep(next);
    if (hijack && target?.page) setPage(target.page as Page);
  };

  useEffect(() => {
    if (!enabled) return;
    if (replayKey > 0) {
      pinnedPage.current = null;
      setOpen(true);
      moveToStep(0, true);
      return;
    }
    if (!readDone()) {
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
    if (pendingSync.current) {
      if (page === current.page) {
        pendingSync.current = false;
        return;
      }
      if (current.page) setPage(current.page as Page);
      return;
    }
    if (page !== current.page) {
      close(true);
    }
  }, [current, open, page, setPage]);

  if (!enabled || !open || !current) return null;

  const isLast = step >= steps.length - 1;

  return (
    <div className="automation-guide-overlay" role="dialog" aria-modal="true" aria-label={text.automationGuide.title}>
      <div className="automation-guide-card">
        <div className="automation-guide-top">
          <div className="automation-guide-badge">
            <CircleHelp size={15} />
            {text.automationGuide.badge
              .replace('{current}', String(step + 1))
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
            <span key={s.id} className={`automation-guide-dot ${i === step ? 'is-active' : i < step ? 'is-done' : ''}`} />
          ))}
        </div>
        <div className="automation-guide-actions">
          <button type="button" className="btn-ghost" onClick={() => close(true)}>
            {text.automationGuide.skip}
          </button>
          <div className="automation-guide-actions-right">
            {step > 0 ? (
              <button type="button" className="btn-secondary" onClick={() => moveToStep(step - 1, true)}>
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
      </div>
    </div>
  );
}

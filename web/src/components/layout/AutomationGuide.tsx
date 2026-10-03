import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, CheckCircle2, CircleHelp, X } from 'lucide-react';
import { AUTOMATION_GUIDE_KEY, automationGuideSteps } from '../../lib/automationHelp';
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
  const setPage = useAppStore((s) => s.setPage);
  const page = useAppStore((s) => s.page);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState(0);
  const pendingSync = useRef(false);

  const steps = useMemo(() => automationGuideSteps, []);
  const current = steps[Math.min(step, steps.length - 1)];

  const close = (persist: boolean) => {
    if (persist) markDone();
    pendingSync.current = false;
    setOpen(false);
  };

  const moveToStep = (index: number) => {
    const next = Math.min(Math.max(index, 0), steps.length - 1);
    const target = steps[next];
    pendingSync.current = true;
    setStep(next);
    if (target?.page) setPage(target.page as Page);
  };

  useEffect(() => {
    if (!enabled) return;
    if (replayKey > 0) {
      setOpen(true);
      moveToStep(0);
      return;
    }
    if (!readDone()) {
      setOpen(true);
      moveToStep(0);
    }
    // 只在开关/重放变化时打开；步骤跳转走 moveToStep。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, replayKey]);

  // 打开或切步时先跟页；跟页完成后再把「侧栏离开」当成退出，避免首帧 page 未切就把引导关掉。
  useEffect(() => {
    if (!open || !current) return;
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
    <div className="automation-guide-overlay" role="dialog" aria-modal="true" aria-label="自动化功能引导">
      <div className="automation-guide-card">
        <div className="automation-guide-top">
          <div className="automation-guide-badge">
            <CircleHelp size={15} />
            功能引导 {step + 1}/{steps.length}
          </div>
          <button type="button" className="btn-ghost automation-guide-close" onClick={() => close(true)} aria-label="关闭">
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
            跳过引导
          </button>
          <div className="automation-guide-actions-right">
            {step > 0 ? (
              <button type="button" className="btn-secondary" onClick={() => moveToStep(step - 1)}>
                上一步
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
                moveToStep(step + 1);
              }}
            >
              {isLast ? (
                <>
                  <CheckCircle2 size={16} />
                  知道了
                </>
              ) : (
                <>
                  下一步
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

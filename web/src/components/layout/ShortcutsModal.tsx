import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Compass, Keyboard, Sparkles, X } from 'lucide-react';
import { useText } from '../../locales';

export type ShortcutsModalProps = {
  open: boolean;
  onClose: () => void;
  showTutorialReplay?: boolean;
  onReplayTutorial?: () => void;
  onReplayAutomationGuide?: () => void;
};

type ShortcutRow = {
  keys: string[];
  label: string;
};

export function ShortcutsModal({
  open,
  onClose,
  showTutorialReplay = false,
  onReplayTutorial,
  onReplayAutomationGuide
}: ShortcutsModalProps) {
  const text = useText();
  const shouldReduceMotion = Boolean(useReducedMotion());
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const frame = window.requestAnimationFrame(() => {
      closeButtonRef.current?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose, open]);

  if (typeof document === 'undefined') return null;

  const shortcutRows: ShortcutRow[] = [
    { keys: ['⌘K', 'Ctrl+K'], label: text.shortcuts.commandPalette },
    { keys: ['⌘B', '['], label: text.shortcuts.toggleSidebar },
    { keys: ['?'], label: text.shortcuts.openHelp },
    { keys: ['Esc'], label: text.shortcuts.closeOverlay }
  ];

  const hasGuides = Boolean((showTutorialReplay && onReplayTutorial) || onReplayAutomationGuide);

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          className="shortcuts-backdrop"
          initial={shouldReduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.16, ease: [0.4, 0, 0.2, 1] }}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
        >
          <motion.div
            className="shortcuts-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="shortcuts-modal-title"
            initial={shouldReduceMotion ? false : { opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.98 }}
            transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className="shortcuts-head">
              <div className="shortcuts-title-wrap">
                <span className="shortcuts-title-icon" aria-hidden="true">
                  <Keyboard size={15} />
                </span>
                <h2 id="shortcuts-modal-title">{text.shortcuts.title}</h2>
              </div>
              <button
                ref={closeButtonRef}
                type="button"
                className="shortcuts-close-btn"
                aria-label={text.common.close}
                onClick={onClose}
              >
                <X size={15} />
              </button>
            </div>

            <div className="shortcuts-section">
              <div className="shortcuts-section-title">{text.shortcuts.sectionShortcuts}</div>
              <div className="shortcuts-list">
                {shortcutRows.map((row) => (
                  <div className="shortcuts-row" key={row.label}>
                    <span className="shortcuts-row-label">{row.label}</span>
                    <span className="shortcuts-keys">
                      {row.keys.map((key, idx) => (
                        <span className="shortcuts-key-group" key={key}>
                          {idx > 0 && <span className="shortcuts-key-sep">/</span>}
                          <kbd className="cmdk-kbd">{key}</kbd>
                        </span>
                      ))}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {hasGuides && (
              <div className="shortcuts-section shortcuts-guides-section">
                <div className="shortcuts-section-title">{text.shortcuts.sectionGuides}</div>
                <div className="shortcuts-guides">
                  {showTutorialReplay && onReplayTutorial && (
                    <button
                      type="button"
                      className="shortcuts-guide-btn"
                      onClick={() => {
                        onClose();
                        onReplayTutorial();
                      }}
                    >
                      <Compass size={15} aria-hidden="true" />
                      <span>{text.shortcuts.replayTutorial}</span>
                    </button>
                  )}
                  {onReplayAutomationGuide && (
                    <button
                      type="button"
                      className="shortcuts-guide-btn"
                      onClick={() => {
                        onClose();
                        onReplayAutomationGuide();
                      }}
                    >
                      <Sparkles size={15} aria-hidden="true" />
                      <span>{text.shortcuts.replayAutomation}</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body
  );
}

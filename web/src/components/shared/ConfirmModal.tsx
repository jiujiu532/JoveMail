import { useEffect, useRef, useState } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { AlertTriangle, Loader2, X } from 'lucide-react'
import { useText } from '../../locales'

type ConfirmModalProps = {
  open: boolean
  title: string
  description: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
  requireType?: string
  confirmLoading?: boolean
  confirmDisabled?: boolean
  /** 可选附加内容（如人工核销凭证展示），渲染在描述与操作按钮之间。 */
  children?: ReactNode
  onConfirm: (event: MouseEvent<HTMLButtonElement>) => void | Promise<unknown>
  onCancel: () => void
}

export function ConfirmModal({
  open,
  title,
  description,
  confirmText,
  cancelText,
  danger = false,
  requireType,
  confirmLoading = false,
  confirmDisabled = false,
  children,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const text = useText()
  const resolvedConfirmText = confirmText ?? text.common.confirm
  const resolvedCancelText = cancelText ?? text.common.cancel
  const [confirmPrefix, confirmSuffix = ''] = text.common.typeToConfirm.split('{value}')
  const [inputValue, setInputValue] = useState('')
  const [promisePending, setPromisePending] = useState(false)
  const panelRef = useRef<HTMLDivElement>(null)
  const confirmButtonRef = useRef<HTMLButtonElement>(null)
  const cancelButtonRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)
  const shouldReduceMotion = useReducedMotion()

  const isConfirmPending = confirmLoading || promisePending
  const canConfirm = (requireType ? inputValue === requireType : true) && !confirmDisabled && !isConfirmPending

  useEffect(() => {
    if (open) {
      // 打开时记录当前焦点元素，关闭后恢复焦点以满足无障碍键盘导航
      if (!wasOpenRef.current) {
        previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        wasOpenRef.current = true
      }
      setInputValue('')
      const timer = window.setTimeout(() => {
        if (requireType) {
          inputRef.current?.focus()
        } else if (cancelButtonRef.current) {
          cancelButtonRef.current.focus()
        } else {
          confirmButtonRef.current?.focus()
        }
      }, 50)
      return () => window.clearTimeout(timer)
    }

    if (wasOpenRef.current) {
      wasOpenRef.current = false
      const target = previousFocusRef.current
      previousFocusRef.current = null
      if (target && target.isConnected) {
        target.focus()
      }
    }
  }, [open, requireType])

  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false
        const target = previousFocusRef.current
        previousFocusRef.current = null
        if (target && target.isConnected) {
          target.focus()
        }
      }
    }
  }, [])

  useEffect(() => {
    if (!open) setPromisePending(false)
  }, [open])

  useEffect(() => {
    if (!open) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (!isConfirmPending) onCancel()
        return
      }

      if (event.key !== 'Tab') return

      // 仅收集未禁用且可见的可聚焦元素，避免确认按钮禁用时导致 Tab 逃逸或 Shift+Tab 卡死。
      const focusableElements = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
        ) ?? []
      ).filter((el) => !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true')
      if (focusableElements.length === 0) return

      const first = focusableElements[0]
      const last = focusableElements[focusableElements.length - 1]
      const activeElement = document.activeElement

      if (activeElement instanceof Node && !panelRef.current?.contains(activeElement)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
        return
      }

      if (event.shiftKey && activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isConfirmPending, open, onCancel])

  const handleConfirm = async (event: MouseEvent<HTMLButtonElement>) => {
    if (!canConfirm) return
    const result = onConfirm(event)
    if (!isPromiseLike(result)) return

    setPromisePending(true)
    try {
      await result
    } catch {
      // Callers own error feedback, usually through mutation onError handlers.
    } finally {
      setPromisePending(false)
    }
  }

  const modalContent = (
    <AnimatePresence initial={!shouldReduceMotion}>
      {open && (
        <motion.div
          className="fixed inset-0 z-[90] flex items-center justify-center p-4"
          initial={shouldReduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.15 }}
        >
          {/* Backdrop：使用语义遮罩变量 + 轻度毛玻璃，避免暗色下 color-mix(var(--foreground)) 泛白 */}
          <div
            className="absolute inset-0 backdrop-blur-[8px]"
            style={{ background: 'var(--scrim)' }}
            onClick={() => {
              if (!isConfirmPending) onCancel()
            }}
            aria-hidden="true"
          />

          {/* Modal Panel：复用全站 DawmUI v4.3 .modal-panel 视觉底盘，三段对齐 + 独立底栏 */}
          <motion.div
            ref={panelRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="confirm-modal-title"
            aria-describedby="confirm-modal-desc"
            className={`modal-panel confirm-dialog-panel${danger ? ' is-danger' : ''}`}
            initial={shouldReduceMotion ? false : { opacity: 0, scale: 0.96, y: 6 }}
            animate={shouldReduceMotion ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
            exit={shouldReduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 6 }}
            transition={shouldReduceMotion ? { duration: 0 } : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className={`confirm-dialog-body${danger ? ' has-badge' : ''}`}>
              {danger && (
                <div className="confirm-dialog-badge" aria-hidden="true">
                  <AlertTriangle size={18} strokeWidth={1.85} />
                </div>
              )}

              <div className="confirm-dialog-main">
                <div className="confirm-dialog-head">
                  <h2 id="confirm-modal-title" className="confirm-dialog-title">
                    {title}
                  </h2>
                  <button
                    ref={closeButtonRef}
                    type="button"
                    onClick={onCancel}
                    disabled={isConfirmPending}
                    className="icon-btn modal-close-btn confirm-dialog-close"
                    aria-label={text.common.close}
                  >
                    <X size={16} />
                  </button>
                </div>

                <p id="confirm-modal-desc" className="confirm-dialog-desc">
                  {description}
                </p>

                {requireType && (
                  <div className="confirm-dialog-type-box">
                    <label htmlFor="confirm-modal-type-input" className="confirm-dialog-type-label">
                      <span>{confirmPrefix}</span>
                      <code className="confirm-dialog-type-token">{requireType}</code>
                      {confirmSuffix ? <span>{confirmSuffix}</span> : null}
                    </label>
                    <input
                      id="confirm-modal-type-input"
                      ref={inputRef}
                      type="text"
                      value={inputValue}
                      onChange={(e) => setInputValue(e.target.value)}
                      disabled={isConfirmPending}
                      className="input confirm-dialog-input"
                      placeholder={requireType}
                      autoComplete="off"
                    />
                  </div>
                )}

                {children ? (
                  <div className="confirm-dialog-extra">{children}</div>
                ) : null}
              </div>
            </div>

            <div className="modal-footer confirm-dialog-footer">
              <button
                ref={cancelButtonRef}
                type="button"
                onClick={onCancel}
                disabled={isConfirmPending}
                className="btn-secondary confirm-dialog-btn"
              >
                {resolvedCancelText}
              </button>
              <button
                ref={confirmButtonRef}
                type="button"
                onClick={handleConfirm}
                disabled={!canConfirm}
                aria-busy={isConfirmPending ? 'true' : undefined}
                className={`${danger ? 'btn-danger' : 'btn-primary'} inline-flex confirm-dialog-btn`}
              >
                {isConfirmPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                {resolvedConfirmText}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )

  if (typeof document === 'undefined') {
    return modalContent
  }

  return createPortal(modalContent, document.body)
}

function isPromiseLike(value: void | Promise<unknown>): value is Promise<unknown> {
  return Boolean(value && typeof value === 'object' && 'then' in value && typeof value.then === 'function')
}

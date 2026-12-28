import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FileCheck2, X } from 'lucide-react';
import { toast } from 'sonner';
import { postJSON, type ManualClaimInput } from '../../api';
import { DialogShell, IconButton, InfoTip } from '../../components/shared';
import { Button, Input } from '../../components/ui';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { byteLength, rejected, type Order } from './contracts';
import { refreshOrders } from './queries';

export const MANUAL_CLAIM_MUTATION_KEY = ['billing-manual-claim'] as const;

export type ManualClaimDialogProps = {
  open: boolean;
  initialOrderNo?: string;
  onClose: () => void;
  onSubmitted: () => void;
};

/** 人工核销申请弹窗：支持从订单行或人工下单回执带入单号，或从工具栏空白发起 */
export function ManualClaimDialog({
  open,
  initialOrderNo,
  onClose,
  onSubmitted
}: ManualClaimDialogProps) {
  const text = useText();
  const en = useAppStore(s => s.language) === 'en-US';
  const client = useQueryClient();
  const titleId = useId();
  const descriptionId = useId();
  const orderNoInputRef = useRef<HTMLInputElement>(null);
  const noteInputRef = useRef<HTMLInputElement>(null);

  const trimmedInitialOrderNo = initialOrderNo?.trim() ?? '';
  const [claimOrderNo, setClaimOrderNo] = useState(trimmedInitialOrderNo);
  const [claimNote, setClaimNote] = useState('');

  const claim = useMutation({
    mutationKey: MANUAL_CLAIM_MUTATION_KEY,
    retry: false,
    gcTime: 0,
    mutationFn: async (input: ManualClaimInput) => {
      const result = await postJSON<Order>('/api/billing/manual-claim', input);
      if (result?.order_no !== input.order_no || result.status !== 'manual_review') {
        throw new Error('Unconfirmed claim');
      }
    },
    onSuccess: () => {
      toast.success(text.billing.claimSuccess);
      setClaimOrderNo('');
      setClaimNote('');
      onClose();
      onSubmitted();
    },
    onSettled: () => refreshOrders(client)
  });

  const { reset: resetClaim } = claim;

  // 每次打开弹窗或切换预填订单号时重置表单与旧错态，避免串单提交旧备注
  useEffect(() => {
    if (!open) return;
    setClaimOrderNo(trimmedInitialOrderNo);
    setClaimNote('');
    resetClaim();
  }, [open, trimmedInitialOrderNo, resetClaim]);

  const unknown = claim.isError && !rejected(claim.error);
  const orderNo = claimOrderNo.trim();
  const note = claimNote.trim();
  const noteBytes = byteLength(note);
  const tooLong = noteBytes > 500;
  const submitDisabled = !orderNo || !note || claim.isPending || tooLong || unknown;

  const handleClose = () => {
    if (claim.isPending) return;
    onClose();
  };

  const claimHelpText = en
    ? 'After a manual transfer, click an unpaid manual order to fill its number or enter it manually, then submit your payment reference. Approval activates the plan or credits the top-up.'
    : '人工转账后，可点击待支付人工订单快速填入单号，或手动填写单号与付款凭证备注；审核通过后自动开通套餐或充值到账。';

  return (
    <DialogShell
      open={open}
      as="form"
      className="modal-panel automation-dialog billing-claim-dialog billing-claim-form"
      titleId={titleId}
      descriptionId={descriptionId}
      closeOnBackdrop={!claim.isPending}
      closeOnEscape={!claim.isPending}
      initialFocusRef={trimmedInitialOrderNo ? noteInputRef : orderNoInputRef}
      onClose={handleClose}
      onSubmit={(event) => {
        event.preventDefault();
        if (client.isMutating({ mutationKey: MANUAL_CLAIM_MUTATION_KEY })) return;
        if (!submitDisabled) claim.mutate({ order_no: orderNo, note });
      }}
    >
      <div className="modal-header billing-claim-modal-header">
        <div className="billing-claim-header-main">
          <span className="billing-claim-icon" aria-hidden="true">
            <FileCheck2 size={16} />
          </span>
          <div className="billing-claim-head-copy">
            <div className="billing-claim-title-row">
              <h2 id={titleId}>{text.billing.claimTitle}</h2>
              <InfoTip wide text={claimHelpText} />
            </div>
            <p id={descriptionId} className="billing-claim-desc">
              {en
                ? 'Submit your order number and transfer reference after manual payment.'
                : '人工转账后填写订单号与付款凭证备注，审核通过后自动到账。'}
            </p>
          </div>
        </div>
        <IconButton
          className="modal-close-btn"
          title={text.common.close}
          ariaLabel={text.common.close}
          disabled={claim.isPending}
          onClick={handleClose}
        >
          <X size={16} />
        </IconButton>
      </div>

      <div className="modal-body billing-claim-body">
        <label className="billing-field">
          <span className="billing-field-label">{text.billing.claimOrderNo}</span>
          <Input
            ref={orderNoInputRef}
            className="mono-input"
            value={claimOrderNo}
            readOnly={claim.isPending}
            placeholder={text.billing.claimOrderNoPlaceholder}
            required
            onChange={(event) => {
              if (claimOrderNo.trim() !== event.target.value.trim()) setClaimNote('');
              setClaimOrderNo(event.target.value);
              claim.reset();
            }}
          />
        </label>

        <label className="billing-field">
          <span className="billing-field-label">{text.billing.claimNote}</span>
          <Input
            ref={noteInputRef}
            value={claimNote}
            readOnly={claim.isPending || unknown}
            aria-invalid={tooLong}
            placeholder={text.billing.claimNotePlaceholder}
            required
            onChange={(event) => setClaimNote(event.target.value)}
          />
          <span className={`billing-claim-field-meta${tooLong ? ' is-error' : ''}`}>
            <span>{en ? 'Transfer time, payer tail, or receipt ID' : '转账时间、付款人尾号或凭证单号'}</span>
            <span>{noteBytes} / 500 {en ? 'UTF-8 bytes' : 'UTF-8 字节'}</span>
          </span>
        </label>

        {tooLong && (
          <span className="field-error billing-claim-alert" role="alert">
            {en ? 'Use up to 500 UTF-8 bytes.' : '备注最多 500 个 UTF-8 字节。'}
          </span>
        )}
        {claim.isError && (
          <p className="field-error billing-claim-alert" role="alert">
            {unknown
              ? (en ? 'Submission unconfirmed. Check your orders before submitting again.' : '提交结果待核对，请先刷新订单确认状态。')
              : (en ? 'Check the order number and proof. Only unpaid, unexpired manual orders are eligible.' : '请核对订单号与凭证，仅未过期的待支付人工订单可申请核销。')}
          </p>
        )}
      </div>

      <div className="modal-footer">
        <Button type="button" variant="secondary" disabled={claim.isPending} onClick={handleClose}>
          {text.common.cancel}
        </Button>
        <Button variant="primary" type="submit" loading={claim.isPending} disabled={submitDisabled}>
          {text.billing.claimSubmit}
        </Button>
      </div>
    </DialogShell>
  );
}

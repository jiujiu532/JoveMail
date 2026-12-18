import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { toast } from 'sonner';
import { api, patchJSON } from '../../../api';
import { DialogShell, IconButton, SegmentedTabs } from '../../../components/shared';
import { Button, Input, Switch } from '../../../components/ui';
import { useDirtyNavigationGuard } from '../../../hooks/useDirtyNavigationGuard';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { parseCents, rejected, wholeNumber, yuan, type BillingSettings } from '../../billing/contracts';
import { refreshBilling } from '../../billing/queries';

const settingsKey = ['admin-billing-settings'] as const;
const prices = [
  ['domain_unit_cents', '公共域名建箱单价（元）', 'Public mailbox price (CNY)'],
  ['outlook_unit_cents', 'Outlook 单次租金（元）', 'Outlook rental price (CNY)'],
  ['topup_cents', '单次充值金额（元）', 'Top-up amount (CNY)'],
  ['api_pack_cents', '每包兑换价格（元）', 'API pack price (CNY)'],
  ['api_pack_calls', '每包 API 次数', 'API calls per pack']
] as const;

function initialFields(saved: BillingSettings) {
  return {
    domain_unit_cents: yuan(saved.domain_unit_cents),
    outlook_unit_cents: yuan(saved.outlook_unit_cents),
    topup_cents: yuan(saved.topup_cents),
    api_pack_cents: yuan(saved.api_pack_cents),
    api_pack_calls: String(saved.api_pack_calls),
    epay_pid: saved.epay_pid,
    epay_gateway_url: saved.epay_gateway_url,
    epay_channel: saved.epay_channel,
    manual_claim_note: saved.manual_claim_note
  };
}

type Fields = ReturnType<typeof initialFields>;

function gatewayValid(input: string) {
  if (!input.trim()) return true;
  try {
    const url = new URL(input);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function BillingSettingsPanel({ close }: { close: () => void }) {
  const en = useAppStore(s => s.language) === 'en-US';
  const text = useText();
  const client = useQueryClient();
  const secret = useRef<HTMLInputElement>(null);
  const [replaceKey, setReplaceKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [draft, setDraft] = useState<Partial<Fields>>({});
  const settings = useQuery({
    queryKey: settingsKey,
    queryFn: ({ signal }) => api<BillingSettings>('/api/admin/billing-settings', { signal }),
    retry: false,
    refetchOnMount: 'always'
  });
  const saved = settings.data;
  const fields = saved ? { ...initialFields(saved), ...draft } : undefined;
  const body: Record<string, string | number> = {};
  let invalidPrice = false;
  if (fields && saved) {
    for (const [name] of prices) {
      const value = name === 'api_pack_calls' ? wholeNumber(fields[name]) : parseCents(fields[name]);
      if (value == null) invalidPrice = true;
      else if (value !== saved[name]) body[name] = value;
    }
    for (const name of ['epay_pid', 'epay_gateway_url', 'epay_channel', 'manual_claim_note'] as const) {
      const value = fields[name].trim();
      if (value !== saved[name]) body[name] = value;
    }
  }
  const invalidPack = fields && (parseCents(fields.api_pack_cents) === 0) !== (wholeNumber(fields.api_pack_calls) === 0);
  const dirty = Object.keys(draft).length > 0 || replaceKey || clearKey;
  const discard = en ? 'Discard unsaved billing changes?' : '放弃未保存的计费设置？';
  useDirtyNavigationGuard(dirty, discard);
  const mutationKey = ['billing-settings-write'];
  const save = useMutation({
    mutationKey,
    retry: false,
    // 密钥只在发起请求时读取，禁止进入组件状态、查询参数或变更缓存。
    mutationFn: async () => {
      const update = { ...body };
      if (clearKey) update.epay_key = '';
      else if (replaceKey) {
        const value = secret.current?.value.trim();
        if (!value || value === '***') throw new Error('Invalid key');
        update.epay_key = value;
      }
      const result = await patchJSON<BillingSettings>('/api/admin/billing-settings', update);
      if (typeof result?.epay_key_set !== 'boolean' || (replaceKey && !result.epay_key_set) ||
        (clearKey && result.epay_key_set) || Object.entries(body).some(([k, v]) => result[k as keyof BillingSettings] !== v)) {
        throw new Error('Unconfirmed settings');
      }
      return result;
    },
    onSuccess: result => {
      client.setQueryData(settingsKey, result);
      void refreshBilling(client, queryKeys.billing.balanceRoot, queryKeys.apiKeys.all);
      toast.success(en ? 'Billing settings saved' : '计费配置已保存');
      close();
    },
    onError: error => {
      if (!rejected(error)) void settings.refetch();
    }
  });
  const canSave = fields && !save.isPending && !settings.isFetching && !settings.isError && !invalidPrice && !invalidPack &&
    gatewayValid(fields.epay_gateway_url) && (replaceKey || clearKey || Object.keys(body).length > 0);
  const cancel = () => {
    if (!save.isPending && (!dirty || window.confirm(discard))) close();
  };
  const setField = (name: keyof Fields, value: string) => setDraft(current => ({ ...current, [name]: value }));
  const epay = saved?.epay_gateway_url && saved.epay_pid && saved.epay_key_set;
  const clearLabel = en ? 'Remove the saved EPay key on save' : '保存时移除现有易支付密钥';

  return (
    <DialogShell open as="form" style={{ width: 'min(100%, 42rem)' }} titleId="billing-settings-title"
      onClose={cancel} onSubmit={event => {
        event.preventDefault();
        if (client.isMutating({ mutationKey })) return;
        if (canSave) save.mutate();
      }}>
      <div className="modal-header">
        <div>
          <h2 id="billing-settings-title">{en ? 'Payment settings' : '支付配置'}</h2>
          {settings.isSuccess && <p>{en ? 'Saved checkout method · ' : '已保存的站点支付方式 · '}{epay ? (en ? 'EPay' : '易支付') : (en ? 'Manual review' : '人工核销')}</p>}
        </div>
        <IconButton title={text.common.close} disabled={save.isPending} onClick={cancel}><X size={16} /></IconButton>
      </div>
      <div className="modal-body grid gap-4 text-sm">
        {settings.isPending && <p role="status">{text.common.loading}</p>}
        {settings.isError && <div role="alert">{en ? 'Cannot read payment settings.' : '无法读取支付配置。'}
          <Button size="sm" variant="secondary" type="button" disabled={settings.isFetching} onClick={() => void settings.refetch()}>{text.common.retry}</Button>
        </div>}
        {fields && saved && <fieldset disabled={save.isPending} className="grid min-w-0 gap-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {prices.map(([name, zh, english]) => (
              <label key={name} className="grid min-w-0 gap-1">
                <span>{en ? english : zh}</span>
                <Input inputMode={name === 'api_pack_calls' ? 'numeric' : 'decimal'} value={fields[name]} required
                  aria-invalid={(name === 'api_pack_calls' ? wholeNumber(fields[name]) : parseCents(fields[name])) == null}
                  onChange={event => setField(name, event.target.value)} />
              </label>
            ))}
          </div>
          <p className="text-xs leading-5 text-[var(--muted)]">{en ? 'A zero price makes public domain mailboxes free and pauses Outlook rentals. Set the top-up amount to zero to disable top-ups, or both pack fields to zero to disable exchanges.' : '公共域名建箱单价为零时免费，Outlook 租金为零时停售。充值金额为零时关闭充值，兑换价格与次数同时为零时关闭兑换。'}</p>
          {invalidPrice && <p role="alert" className="field-error">{en ? 'Use non-negative amounts with up to two decimals and whole call counts.' : '金额须为非负数且最多两位小数，次数须为非负整数。'}</p>}
          {!invalidPrice && invalidPack && <p role="alert" className="field-error">{en ? 'Pack price and calls must both be positive or both zero.' : '兑换包价格和次数须同时为正数或同时为零。'}</p>}
          <h3 className="border-t border-[var(--border)] pt-3 font-semibold">{en ? 'EPay' : '易支付'}</h3>
          <label className="grid gap-1">
            <span>{en ? 'Gateway URL' : '网关地址'}</span>
            <Input value={fields.epay_gateway_url} onChange={e => setField('epay_gateway_url', e.target.value)} aria-invalid={!gatewayValid(fields.epay_gateway_url)} />
          </label>
          {!gatewayValid(fields.epay_gateway_url) && <p className="field-error" role="alert">{en ? 'Use an HTTP or HTTPS URL without credentials.' : '请填写不含凭据的 HTTP 或 HTTPS 地址。'}</p>}
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1">{en ? 'Merchant PID' : '商户 PID'}
              <Input value={fields.epay_pid} onChange={e => setField('epay_pid', e.target.value)} />
            </label>
            <div className="grid gap-1">
              <span>{en ? 'Channel' : '支付渠道'}</span>
              <SegmentedTabs size="sm" ariaLabel={en ? 'Channel' : '支付渠道'} value={fields.epay_channel}
                items={[{ value: 'alipay', label: en ? 'Alipay' : '支付宝' }, { value: 'wepay', label: en ? 'WeChat Pay' : '微信支付' }]}
                onValueChange={value => setField('epay_channel', value)} />
            </div>
          </div>
          <label className="grid gap-1">
            <span>{en ? 'EPay key' : '易支付密钥'} · {saved.epay_key_set ? (en ? 'Set' : '已配置') : (en ? 'Not set' : '未配置')}</span>
            <Input ref={secret} type="password" autoComplete="new-password" disabled={clearKey}
              placeholder={en ? 'Leave blank to keep the saved key' : '留空保留原密钥'}
              onChange={e => setReplaceKey(Boolean(e.target.value.trim()))} />
          </label>
          {saved.epay_key_set && <div className="flex items-center justify-between gap-2">
            <span>{clearLabel}</span><Switch aria-label={clearLabel} checked={clearKey} disabled={replaceKey} onCheckedChange={setClearKey} />
          </div>}
          <p className="text-xs text-[var(--muted)]">{en ? 'EPay requires a gateway, PID and key. Otherwise checkout uses manual review.' : '网关、商户 PID 和密钥齐全时启用易支付，缺少任一项时走人工核销。'}</p>
          <label className="grid gap-1 border-t border-[var(--border)] pt-3">{en ? 'Manual transfer instructions' : '人工转账说明'}
            <textarea className="input-textarea" rows={3} value={fields.manual_claim_note} onChange={e => setField('manual_claim_note', e.target.value)} />
          </label>
        </fieldset>}
        {save.isError && <p role="alert" className="field-error">{rejected(save.error)
          ? (en ? 'Changes declined. Check payment settings and prices.' : '保存被拒绝，请核对通道配置和价格。')
          : (en ? 'Save unconfirmed. Check the saved method and key status before trying again.' : '保存结果待核对，请检查已保存的通道和密钥状态后再操作。')}</p>}
      </div>
      <div className="modal-footer">
        {dirty && <span className="mr-auto text-xs text-[var(--muted)]">{en ? 'Unsaved changes' : '有未保存的更改'}</span>}
        <Button type="button" variant="secondary" disabled={save.isPending} onClick={cancel}>{text.common.cancel}</Button>
        <Button type="submit" disabled={!canSave} loading={save.isPending}>{en ? 'Save settings' : '保存配置'}</Button>
      </div>
    </DialogShell>
  );
}

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONSOLE_CONTRACT_HEADER,
  CONSOLE_CONTRACT_VERSION,
  type AdminManualGrantPreviewDTO,
  type AdminRevokePreviewDTO,
  type AdminUserEntitlementsDTO,
  type User
} from '../../../api';
import { useAppStore } from '../../../store';
import { UserEntitlementsDialog } from './UserEntitlementsDialog';

const rootActor: User = {
  id: 1,
  email: 'root@example.test',
  nickname: 'Root',
  enabled: true,
  email_verified: true,
  role: 'admin',
  is_root: true,
  daily_limit: 0,
  total_limit: 0,
  used_today: 0,
  total_used: 0,
  public_mailbox_created: 0,
  public_mailbox_today: 0,
  private_mailbox_created: 0,
  created_at: '2026-01-01T00:00:00Z'
};

const delegatedAdmin: User = {
  ...rootActor,
  id: 3,
  email: 'ops@example.test',
  is_root: false,
  admin_permissions: ['users', 'plans']
};

const targetMember: User = {
  ...rootActor,
  id: 42,
  email: 'member@example.test',
  nickname: 'Member',
  role: 'user',
  is_root: false,
  daily_limit: 50
};

function makeEntitlements(overrides: Partial<AdminUserEntitlementsDTO> = {}): AdminUserEntitlementsDTO {
  return {
    user_id: 42,
    email: 'member@example.test',
    daily_limit: 50,
    entitlement_rev: 4,
    projection: {
      as_of: '2026-12-20T00:00:00Z',
      plan_id: 3,
      plan_code: 'pro',
      plan_name: 'Pro',
      benefit_id: 12,
      benefit_version_no: 2,
      effective_tier: 2,
      grant_id: 301,
      source_kind: 'root_assignment',
      segment_end: '2027-01-20T00:00:00Z',
      timed_queue_end: '2027-03-01T00:00:00Z',
      has_permanent_base: true,
      next_change_at: '2027-01-20T00:00:00Z'
    },
    grants: [
      {
        id: 101,
        plan_id: 2,
        plan_code: 'plus',
        plan_name: 'Plus',
        benefit_id: 8,
        benefit_version_no: 1,
        effective_tier: 1,
        source_kind: 'order',
        source_id: 'JM-ORD-101',
        term_kind: 'finite',
        duration_days: 30,
        duration_policy: 'calendar_days',
        effect: 'scheduled',
        state: 'running',
        start_at: '2026-12-01T00:00:00Z',
        end_at: '2026-12-31T00:00:00Z',
        granted_at: '2026-12-01T00:00:00Z',
        can_revoke: false
      },
      {
        id: 201,
        plan_id: 3,
        plan_code: 'pro',
        plan_name: 'Pro',
        benefit_id: 11,
        benefit_version_no: 1,
        effective_tier: 2,
        source_kind: 'cdk_redemption',
        source_id: 'CDK-201',
        term_kind: 'finite',
        duration_days: 15,
        duration_policy: 'calendar_days',
        effect: 'scheduled',
        state: 'queued',
        start_at: '2027-01-20T00:00:00Z',
        end_at: '2027-02-04T00:00:00Z',
        granted_at: '2026-12-10T00:00:00Z',
        can_revoke: false
      },
      {
        id: 251,
        plan_id: 2,
        plan_code: 'plus',
        plan_name: 'Plus',
        benefit_id: 9,
        benefit_version_no: 2,
        effective_tier: 1,
        source_kind: 'donation_draw',
        source_id: 'DRAW-251',
        term_kind: 'finite',
        duration_days: 7,
        duration_policy: 'calendar_days',
        effect: 'scheduled',
        state: 'queued',
        start_at: '2027-02-04T00:00:00Z',
        end_at: '2027-02-11T00:00:00Z',
        granted_at: '2026-12-11T00:00:00Z',
        can_revoke: false
      },
      {
        id: 301,
        plan_id: 3,
        plan_code: 'pro',
        plan_name: 'Pro',
        benefit_id: 12,
        benefit_version_no: 2,
        effective_tier: 2,
        source_kind: 'root_assignment',
        source_id: 'ASSIGN-301',
        term_kind: 'finite',
        duration_days: 30,
        duration_policy: 'calendar_days',
        effect: 'scheduled',
        state: 'running',
        start_at: '2026-12-20T00:00:00Z',
        end_at: '2027-01-20T00:00:00Z',
        granted_at: '2026-12-20T00:00:00Z',
        can_revoke: true
      },
      {
        id: 302,
        plan_id: 2,
        plan_code: 'plus',
        plan_name: 'Plus',
        benefit_id: 8,
        benefit_version_no: 1,
        effective_tier: 1,
        source_kind: 'root_assignment',
        source_id: 'ASSIGN-302',
        term_kind: 'finite',
        duration_days: 7,
        duration_policy: 'calendar_days',
        effect: 'scheduled',
        state: 'elapsed',
        start_at: '2026-10-01T00:00:00Z',
        end_at: '2026-10-08T00:00:00Z',
        granted_at: '2026-10-01T00:00:00Z',
        can_revoke: false
      }
    ],
    candidate_plans: [
      {
        plan_id: 2,
        code: 'plus',
        name: 'Plus',
        is_active: true,
        benefit_id: 9,
        version_no: 2,
        effective_tier: 1,
        quota_json: '{"mailboxes_total":100,"domains":3,"api_call_daily":1000,"share_links":10}',
        domain_free_monthly: 5,
        rental_discount_bps: 500
      },
      {
        plan_id: 3,
        code: 'pro',
        name: 'Pro',
        is_active: true,
        benefit_id: 12,
        version_no: 2,
        effective_tier: 2,
        quota_json: '{"mailboxes_total":500,"domains":20,"api_call_daily":5000,"api_call_monthly":0,"share_links":50}',
        domain_free_monthly: 20,
        rental_discount_bps: 1500
      }
    ],
    ...overrides
  };
}

const ok = (data: unknown) => Response.json({ success: true, data });

function setInputValue(node: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function findButton(label: string, parent: ParentNode = document): HTMLButtonElement {
  const btn = Array.from(parent.querySelectorAll('button')).find(
    (node) => node.textContent?.trim() === label
  );
  if (!btn) throw new Error(`Missing button "${label}"`);
  return btn;
}

describe('UserEntitlementsDialog', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: QueryClient;
  const onClose = vi.fn();
  const onMutated = vi.fn();
  const fetcher = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', fetcher.mockReset());
    useAppStore.setState({ language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    });
    onClose.mockReset();
    onMutated.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
  });

  async function renderDialog(actor: User = rootActor, target: User = targetMember) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <UserEntitlementsDialog
            actor={actor}
            target={target}
            onClose={onClose}
            onMutated={onMutated}
          />
        </QueryClientProvider>
      );
    });
    await flush();
  }

  it('renders nothing and triggers zero /entitlements requests for non-root admins or self/root targets', async () => {
    await renderDialog(delegatedAdmin, targetMember);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await renderDialog(rootActor, rootActor);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('displays projection and source-separated grants with revoke button ONLY on revocable root manual grants', async () => {
    fetcher.mockImplementation(async (url) => {
      if (url === '/api/admin/users/42/entitlements') return ok(makeEntitlements());
      throw new Error(`Unexpected ${url}`);
    });
    await renderDialog();

    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Pro · V2');
    expect(dialog.textContent).toContain('有永久底座');
    expect(dialog.textContent).toContain('50');

    // 独立来源区分展示
    const orderRow = dialog.querySelector('[data-grant-id="101"]')!;
    const cdkRow = dialog.querySelector('[data-grant-id="201"]')!;
    const drawRow = dialog.querySelector('[data-grant-id="251"]')!;
    const activeManualRow = dialog.querySelector('[data-grant-id="301"]')!;
    const elapsedManualRow = dialog.querySelector('[data-grant-id="302"]')!;

    expect(orderRow.textContent).toContain('订单购买');
    expect(cdkRow.textContent).toContain('兑换码');
    expect(drawRow.textContent).toContain('捐域中奖');
    expect(activeManualRow.textContent).toContain('Root 人工');

    // 仅 can_revoke === true 的人工授予行有「撤销」按钮
    expect(orderRow.querySelector('button')).toBeNull();
    expect(cdkRow.querySelector('button')).toBeNull();
    expect(drawRow.querySelector('button')).toBeNull();
    expect(elapsedManualRow.querySelector('button')).toBeNull();
    expect(activeManualRow.querySelector('button')?.textContent?.trim()).toBe('撤销');
  });

  it('previews manual grant with daily_limit clearing warning, makes zero writes on cancel, and submits request_id + expected_benefit_id on confirm', async () => {
    const entitlements = makeEntitlements();
    const previewResp: AdminManualGrantPreviewDTO = {
      plan_id: 3,
      benefit_id: 12,
      version_no: 2,
      term_kind: 'finite',
      duration_days: 45,
      duration_seconds: 45 * 86400,
      duration_policy: 'calendar_days',
      effect: 'scheduled',
      planned_start: '2027-03-01T00:00:00Z',
      planned_end: '2027-04-15T00:00:00Z',
      will_clear_daily_limit: true,
      current_daily_limit: 50
    };
    const updatedEntitlements = makeEntitlements({
      daily_limit: 0,
      entitlement_rev: 5
    });

    const writes: Array<{ url: string; body: Record<string, unknown>; contractHeader: string | null }> = [];
    fetcher.mockImplementation(async (url, init) => {
      if (url === '/api/admin/users/42/entitlements') return ok(entitlements);
      if (url === '/api/admin/users/42/manual-grants/preview') {
        writes.push({
          url,
          body: JSON.parse(String(init?.body || '{}')),
          contractHeader: new Headers(init?.headers).get(CONSOLE_CONTRACT_HEADER)
        });
        return ok(previewResp);
      }
      if (url === '/api/admin/users/42/manual-grants') {
        writes.push({
          url,
          body: JSON.parse(String(init?.body || '{}')),
          contractHeader: new Headers(init?.headers).get(CONSOLE_CONTRACT_HEADER)
        });
        return ok({
          assignment_id: 901,
          grant_id: 401,
          plan_id: 3,
          benefit_id: 12,
          effect: 'scheduled',
          start_at: previewResp.planned_start,
          end_at: previewResp.planned_end,
          cleared_daily_limit: true,
          idempotent: false,
          entitlements: updatedEntitlements
        });
      }
      throw new Error(`Unexpected ${url}`);
    });

    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    await renderDialog();

    // 选择 Pro 候选套餐并核对候选权益版本展示
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="目标套餐"]')!.click());
    const proOption = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (node) => node.textContent?.includes('Pro · V2')
    )!;
    act(() => proOption.click());

    const candidateCard = document.querySelector('[data-candidate-benefit-id="12"]')!;
    expect(candidateCard.textContent).toContain('V2 (#12)');
    expect(candidateCard.textContent).toContain('Tier 2');
    expect(candidateCard.textContent).toContain('20');
    expect(candidateCard.textContent).toContain('15%');
    const quotaSummary = candidateCard.querySelector('[data-candidate-quota-summary]')!;
    expect(quotaSummary.textContent).toContain('500');
    expect(quotaSummary.textContent).toContain('5,000');
    expect(quotaSummary.textContent).toContain('50');
    expect(quotaSummary.textContent).toContain('不限');

    setInputValue(document.querySelector<HTMLInputElement>('[aria-label="授予天数"]')!, '45');
    setInputValue(document.querySelector<HTMLInputElement>('[aria-label="授予备注"]')!, '补偿 45 天');

    // 点击「预览授予」
    await act(async () => findButton('预览授予').click());
    await flush();

    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({
      url: '/api/admin/users/42/manual-grants/preview',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        plan_id: 3,
        expected_benefit_id: 12,
        term_kind: 'finite',
        duration_days: 45
      }
    });
    expect(document.body.textContent).toContain('按队列排期生效');
    expect(document.body.textContent).toContain('自然日历天');
    expect(document.body.textContent).not.toContain('scheduled');
    expect(document.body.textContent).not.toContain('calendar_days');
    expect(document.body.textContent).toContain('将清零该账号当前正数旧每日上限（50）');

    // 点「取消授予」：绝不发 /manual-grants 写请求
    act(() => findButton('取消授予').click());
    await flush();
    expect(writes.filter((w) => w.url === '/api/admin/users/42/manual-grants')).toHaveLength(0);

    // 再次预览并点「确认授予」
    await act(async () => findButton('预览授予').click());
    await flush();
    await act(async () => findButton('确认授予').click());
    await flush();

    const grantSubmit = writes.find((w) => w.url === '/api/admin/users/42/manual-grants');
    expect(grantSubmit).toEqual({
      url: '/api/admin/users/42/manual-grants',
      contractHeader: CONSOLE_CONTRACT_VERSION,
      body: {
        request_id: expect.stringMatching(/^[a-f0-9]{32}$/),
        plan_id: 3,
        expected_benefit_id: 12,
        term_kind: 'finite',
        duration_days: 45,
        reason: '补偿 45 天'
      }
    });
    expect(onMutated).toHaveBeenCalledOnce();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['users'] });
    expect(document.body.textContent).toContain('Rev 5');
  });

  it('previews revocation impact, sends zero /revoke calls on cancel, and requires reason before confirming /revoke', async () => {
    const revokePreview: AdminRevokePreviewDTO = {
      grant_id: 301,
      plan_id: 3,
      benefit_id: 12,
      term_kind: 'finite',
      action: 'truncated',
      previous_start: '2026-12-20T00:00:00Z',
      previous_end: '2027-01-20T00:00:00Z',
      retained_until: '2026-12-25T00:00:00Z',
      removed_duration_seconds: 26 * 86400,
      affected: [
        {
          grant_id: 201,
          action: 'shifted',
          old_start: '2027-01-20T00:00:00Z',
          old_end: '2027-02-04T00:00:00Z',
          new_start: '2026-12-25T00:00:00Z',
          new_end: '2027-01-09T00:00:00Z'
        }
      ],
      fallback_to_permanent_base: true,
      fallback_benefit_id: 9
    };
    const updatedAfterRevoke = makeEntitlements({
      entitlement_rev: 6,
      grants: makeEntitlements().grants.map((g) =>
        g.id === 301 ? { ...g, state: 'truncated', can_revoke: false, revoke_reason: '误发放' } : g
      )
    });

    const writes: Array<{ url: string; body: Record<string, unknown> }> = [];
    fetcher.mockImplementation(async (url, init) => {
      if (url === '/api/admin/users/42/entitlements') return ok(makeEntitlements());
      if (url === '/api/admin/users/42/manual-grants/301/revoke-preview') {
        writes.push({ url, body: JSON.parse(String(init?.body || '{}')) });
        return ok(revokePreview);
      }
      if (url === '/api/admin/users/42/manual-grants/301/revoke') {
        writes.push({ url, body: JSON.parse(String(init?.body || '{}')) });
        return ok({
          revocation_id: 77,
          grant_id: 301,
          idempotent: false,
          affected: revokePreview.affected,
          entitlements: updatedAfterRevoke
        });
      }
      throw new Error(`Unexpected ${url}`);
    });

    await renderDialog();

    // 第一次点击撤销并核对预览，然后点取消 -> 零 /revoke 请求
    const activeManualRow = document.querySelector('[data-grant-id="301"]')!;
    await act(async () => activeManualRow.querySelector<HTMLButtonElement>('button')!.click());
    await flush();

    expect(writes).toEqual([
      { url: '/api/admin/users/42/manual-grants/301/revoke-preview', body: {} }
    ]);
    expect(document.body.textContent).toContain('截断当前段');
    expect(document.body.textContent).toContain('#201');
    expect(document.body.textContent).toContain('后续段前移');
    expect(document.body.textContent).not.toContain('truncated');
    expect(document.body.textContent).not.toContain('shifted');
    expect(document.body.textContent).toContain('回落至永久底座（权益 #9）');
    expect(findButton('确认撤销').disabled).toBe(true);

    act(() => findButton('取消撤销').click());
    await flush();
    expect(writes.filter((w) => w.url.endsWith('/revoke'))).toHaveLength(0);

    // 第二次打开撤销预览，填写原因并确认提交
    await act(async () => activeManualRow.querySelector<HTMLButtonElement>('button')!.click());
    await flush();
    setInputValue(document.querySelector<HTMLInputElement>('[aria-label="撤销原因"]')!, '  误发放人工权益  ');
    expect(findButton('确认撤销').disabled).toBe(false);

    await act(async () => findButton('确认撤销').click());
    await flush();

    const revokeCall = writes.find((w) => w.url === '/api/admin/users/42/manual-grants/301/revoke');
    expect(revokeCall).toEqual({
      url: '/api/admin/users/42/manual-grants/301/revoke',
      body: {
        request_id: expect.stringMatching(/^[a-f0-9]{32}$/),
        reason: '误发放人工权益'
      }
    });
    expect(onMutated).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-grant-id="301"] button')).toBeNull();
  });

  it('reloads candidate benefit versions on 409 VERSION_CONFLICT and submits the refreshed expected_benefit_id after re-preview', async () => {
    let serverBenefitId = 12;
    let serverVersionNo = 2;
    const submitBodies: Record<string, unknown>[] = [];

    fetcher.mockImplementation(async (url, init) => {
      if (url === '/api/admin/users/42/entitlements') {
        const base = makeEntitlements();
        return ok({
          ...base,
          candidate_plans: base.candidate_plans.map((p) =>
            p.plan_id === 3 ? { ...p, benefit_id: serverBenefitId, version_no: serverVersionNo } : p
          )
        });
      }
      if (url === '/api/admin/users/42/manual-grants/preview') {
        const body = JSON.parse(String(init?.body || '{}'));
        return ok({
          plan_id: body.plan_id,
          benefit_id: body.expected_benefit_id,
          version_no: body.expected_benefit_id === 12 ? 2 : 3,
          term_kind: body.term_kind,
          duration_policy: 'permanent',
          effect: 'permanent_base',
          will_clear_daily_limit: false,
          current_daily_limit: 50
        });
      }
      if (url === '/api/admin/users/42/manual-grants') {
        const body = JSON.parse(String(init?.body || '{}'));
        submitBodies.push(body);
        if (body.expected_benefit_id === 12) {
          serverBenefitId = 13;
          serverVersionNo = 3;
          return Response.json(
            { success: false, error: 'benefit version conflict', code: 'VERSION_CONFLICT' },
            { status: 409 }
          );
        }
        return ok({
          assignment_id: 902,
          grant_id: 402,
          plan_id: 3,
          benefit_id: 13,
          effect: 'permanent_base',
          cleared_daily_limit: false,
          idempotent: false,
          entitlements: makeEntitlements({ entitlement_rev: 7 })
        });
      }
      throw new Error(`Unexpected ${url}`);
    });

    await renderDialog();

    // 选择 Pro + 永久底座
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="目标套餐"]')!.click());
    act(() =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        .find((node) => node.textContent?.includes('Pro · V2'))!
        .click()
    );
    act(() => findButton('永久底座').click());

    await act(async () => findButton('预览授予').click());
    await flush();
    await act(async () => findButton('确认授予').click());
    await flush();

    // 409 VERSION_CONFLICT 清除过期预览，自动重新拉取 entitlements 并展示最新版本 V3 (#13)
    expect(submitBodies).toHaveLength(1);
    expect(submitBodies[0]).toMatchObject({ expected_benefit_id: 12, term_kind: 'permanent' });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('版本冲突');
    expect(document.querySelector('[data-candidate-benefit-id="13"]')?.textContent).toContain('V3 (#13)');

    // 重新预览并确认提交，使用新 expected_benefit_id=13 且生成新 request_id
    await act(async () => findButton('预览授予').click());
    await flush();
    await act(async () => findButton('确认授予').click());
    await flush();

    expect(submitBodies).toHaveLength(2);
    expect(submitBodies[1]).toMatchObject({
      plan_id: 3,
      expected_benefit_id: 13,
      term_kind: 'permanent'
    });
    expect(submitBodies[1].request_id).not.toBe(submitBodies[0].request_id);
    expect(onMutated).toHaveBeenCalledOnce();
  });

  it('supports finite grant with fixed end time (expires_at) without sending duration_days', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    fetcher.mockImplementation(async (url, init) => {
      if (url === '/api/admin/users/42/entitlements') return ok(makeEntitlements());
      if (url === '/api/admin/users/42/manual-grants/preview') {
        const body = JSON.parse(String(init?.body || '{}'));
        calls.push({ url, body });
        return ok({
          plan_id: body.plan_id,
          benefit_id: body.expected_benefit_id,
          version_no: 2,
          term_kind: 'finite',
          duration_policy: 'absolute_seconds',
          effect: 'scheduled',
          planned_start: '2026-12-20T00:00:00Z',
          planned_end: body.expires_at,
          will_clear_daily_limit: false,
          current_daily_limit: 0
        });
      }
      if (url === '/api/admin/users/42/manual-grants') {
        const body = JSON.parse(String(init?.body || '{}'));
        calls.push({ url, body });
        return ok({
          assignment_id: 903,
          grant_id: 403,
          plan_id: 2,
          benefit_id: 9,
          effect: 'scheduled',
          start_at: '2026-12-20T00:00:00Z',
          end_at: body.expires_at,
          cleared_daily_limit: false,
          idempotent: false,
          entitlements: makeEntitlements({ entitlement_rev: 8 })
        });
      }
      throw new Error(`Unexpected ${url}`);
    });

    await renderDialog();

    act(() => document.querySelector<HTMLButtonElement>('[aria-label="目标套餐"]')!.click());
    act(() =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        .find((node) => node.textContent?.includes('Plus · V2'))!
        .click()
    );
    act(() => findButton('指定截止时间').click());
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="截止时间"]')!.click());
    act(() => findButton('+7 天').click());

    await act(async () => findButton('预览授予').click());
    await flush();
    expect(document.body.textContent).toContain('指定截止时间（按秒）');
    expect(document.body.textContent).not.toContain('absolute_seconds');

    await act(async () => findButton('确认授予').click());
    await flush();

    expect(calls).toHaveLength(2);
    expect(calls[0].body).toMatchObject({
      plan_id: 2,
      expected_benefit_id: 9,
      term_kind: 'finite',
      expires_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    });
    expect(calls[0].body).not.toHaveProperty('duration_days');
    expect(calls[1].body).toMatchObject({
      request_id: expect.stringMatching(/^[a-f0-9]{32}$/),
      plan_id: 2,
      expected_benefit_id: 9,
      term_kind: 'finite',
      expires_at: calls[0].body.expires_at
    });
    expect(calls[1].body).not.toHaveProperty('duration_days');
  });

  it('reuses grant request_id on 502 retry with identical inputs and rotates request_id when reason changes', async () => {
    const grantBodies: Record<string, unknown>[] = [];
    let attempt = 0;

    fetcher.mockImplementation(async (url, init) => {
      if (url === '/api/admin/users/42/entitlements') return ok(makeEntitlements());
      if (url === '/api/admin/users/42/manual-grants/preview') {
        return ok({
          plan_id: 3,
          benefit_id: 12,
          version_no: 2,
          term_kind: 'finite',
          duration_days: 30,
          duration_policy: 'calendar_days',
          effect: 'scheduled',
          planned_start: '2027-03-01T00:00:00Z',
          planned_end: '2027-03-31T00:00:00Z',
          will_clear_daily_limit: false,
          current_daily_limit: 0
        });
      }
      if (url === '/api/admin/users/42/manual-grants') {
        attempt += 1;
        grantBodies.push(JSON.parse(String(init?.body || '{}')));
        if (attempt <= 2) {
          return Response.json({ success: false, error: 'bad gateway' }, { status: 502 });
        }
        return ok({
          assignment_id: 904,
          grant_id: 404,
          plan_id: 3,
          benefit_id: 12,
          effect: 'scheduled',
          cleared_daily_limit: false,
          idempotent: false,
          entitlements: makeEntitlements({ entitlement_rev: 9 })
        });
      }
      throw new Error(`Unexpected ${url}`);
    });

    await renderDialog();

    act(() => document.querySelector<HTMLButtonElement>('[aria-label="目标套餐"]')!.click());
    act(() =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        .find((node) => node.textContent?.includes('Pro · V2'))!
        .click()
    );
    setInputValue(document.querySelector<HTMLInputElement>('[aria-label="授予备注"]')!, '初次原因');

    await act(async () => findButton('预览授予').click());
    await flush();

    // 1. 首次确认遇到 502
    await act(async () => findButton('确认授予').click());
    await flush();
    // 2. 不修改任何参数直接重试 -> 复用相同 request_id
    await act(async () => findButton('确认授予').click());
    await flush();
    // 3. 修改授予备注后再次提交 -> 轮换新 request_id
    setInputValue(document.querySelector<HTMLInputElement>('[aria-label="授予备注"]')!, '修改后的原因');
    await act(async () => findButton('确认授予').click());
    await flush();

    expect(grantBodies).toHaveLength(3);
    expect(grantBodies[0].request_id).toMatch(/^[a-f0-9]{32}$/);
    expect(grantBodies[1].request_id).toBe(grantBodies[0].request_id);
    expect(grantBodies[1].reason).toBe('初次原因');
    expect(grantBodies[2].request_id).toMatch(/^[a-f0-9]{32}$/);
    expect(grantBodies[2].request_id).not.toBe(grantBodies[0].request_id);
    expect(grantBodies[2].reason).toBe('修改后的原因');
  });

  it('reuses revoke request_id on 502 retry when reason is unchanged and rotates request_id when reason changes', async () => {
    const revokeBodies: Record<string, unknown>[] = [];
    let attempt = 0;

    fetcher.mockImplementation(async (url, init) => {
      if (url === '/api/admin/users/42/entitlements') return ok(makeEntitlements());
      if (url === '/api/admin/users/42/manual-grants/301/revoke-preview') {
        return ok({
          grant_id: 301,
          plan_id: 3,
          benefit_id: 12,
          term_kind: 'finite',
          action: 'cancelled',
          previous_start: '2027-01-20T00:00:00Z',
          previous_end: '2027-02-20T00:00:00Z',
          removed_duration_seconds: 31 * 86400,
          affected: [],
          fallback_to_permanent_base: false
        });
      }
      if (url === '/api/admin/users/42/manual-grants/301/revoke') {
        attempt += 1;
        revokeBodies.push(JSON.parse(String(init?.body || '{}')));
        if (attempt <= 2) {
          return Response.json({ success: false, error: 'gateway timeout' }, { status: 502 });
        }
        return ok({
          revocation_id: 88,
          grant_id: 301,
          idempotent: false,
          affected: [],
          entitlements: makeEntitlements({ entitlement_rev: 10 })
        });
      }
      throw new Error(`Unexpected ${url}`);
    });

    await renderDialog();

    const activeManualRow = document.querySelector('[data-grant-id="301"]')!;
    await act(async () => activeManualRow.querySelector<HTMLButtonElement>('button')!.click());
    await flush();

    expect(document.body.textContent).toContain('整段取消');
    expect(document.body.textContent).not.toContain('cancelled');

    setInputValue(document.querySelector<HTMLInputElement>('[aria-label="撤销原因"]')!, '工单 #1 误发');

    // 1. 首次撤销 502 失败
    await act(async () => findButton('确认撤销').click());
    await flush();
    // 2. 不修改原因重试 -> 沿用同一 request_id
    await act(async () => findButton('确认撤销').click());
    await flush();
    // 3. 修改原因后再次确认 -> 轮换全新 request_id
    setInputValue(document.querySelector<HTMLInputElement>('[aria-label="撤销原因"]')!, '工单 #2 核实后撤销');
    await act(async () => findButton('确认撤销').click());
    await flush();

    expect(revokeBodies).toHaveLength(3);
    expect(revokeBodies[0].request_id).toMatch(/^[a-f0-9]{32}$/);
    expect(revokeBodies[1].request_id).toBe(revokeBodies[0].request_id);
    expect(revokeBodies[1].reason).toBe('工单 #1 误发');
    expect(revokeBodies[2].request_id).toMatch(/^[a-f0-9]{32}$/);
    expect(revokeBodies[2].request_id).not.toBe(revokeBodies[0].request_id);
    expect(revokeBodies[2].reason).toBe('工单 #2 核实后撤销');
  });

  it('refreshes entitlements and clears stale revoke preview on any 409 (not just VERSION_CONFLICT)', async () => {
    let entitlementsCalls = 0;
    fetcher.mockImplementation(async (url) => {
      if (url === '/api/admin/users/42/entitlements') {
        entitlementsCalls += 1;
        if (entitlementsCalls === 1) return ok(makeEntitlements());
        return ok(
          makeEntitlements({
            entitlement_rev: 11,
            grants: makeEntitlements().grants.map((g) =>
              g.id === 301 ? { ...g, state: 'cancelled', can_revoke: false } : g
            )
          })
        );
      }
      if (url === '/api/admin/users/42/manual-grants/301/revoke-preview') {
        return ok({
          grant_id: 301,
          plan_id: 3,
          benefit_id: 12,
          term_kind: 'permanent',
          action: 'base_removed',
          previous_start: '2026-12-20T00:00:00Z',
          removed_duration_seconds: 0,
          affected: [{ grant_id: 301, action: 'base_removed', old_start: '2026-12-20T00:00:00Z' }],
          fallback_to_permanent_base: false
        });
      }
      if (url === '/api/admin/users/42/manual-grants/301/revoke') {
        // 后端真实 ErrAlreadyRevoked 409 响应：无 VERSION_CONFLICT code
        return Response.json(
          { success: false, error: 'entitlement grant has already been revoked' },
          { status: 409 }
        );
      }
      throw new Error(`Unexpected ${url}`);
    });

    await renderDialog();

    const activeManualRow = document.querySelector('[data-grant-id="301"]')!;
    await act(async () => activeManualRow.querySelector<HTMLButtonElement>('button')!.click());
    await flush();

    expect(document.body.textContent).toContain('移除永久底座');
    expect(document.body.textContent).not.toContain('base_removed');

    setInputValue(document.querySelector<HTMLInputElement>('[aria-label="撤销原因"]')!, '重复操作测试');
    await act(async () => findButton('确认撤销').click());
    await flush();

    expect(entitlementsCalls).toBe(2);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('entitlement grant has already been revoked');
    // 过期撤销预览已清除，确认撤销按钮不再可点
    expect(
      Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === '确认撤销')
    ).toBeUndefined();
    expect(document.querySelector('[data-grant-id="301"] button')).toBeNull();
  });

  it('renders real noop_covered_by_permanent and malformed candidate quota_json safely in both zh and en', async () => {
    useAppStore.setState({ language: 'en-US' });
    const customEntitlements = makeEntitlements({
      candidate_plans: [
        {
          plan_id: 2,
          code: 'plus',
          name: 'Plus',
          is_active: true,
          benefit_id: 9,
          version_no: 2,
          effective_tier: 1,
          quota_json: '{bad json',
          domain_free_monthly: 5,
          rental_discount_bps: 500
        }
      ]
    });
    fetcher.mockImplementation(async (url) => {
      if (url === '/api/admin/users/42/entitlements') return ok(customEntitlements);
      if (url === '/api/admin/users/42/manual-grants/preview') {
        return ok({
          plan_id: 2,
          benefit_id: 9,
          version_no: 2,
          term_kind: 'finite',
          duration_days: 30,
          duration_policy: 'calendar_days',
          effect: 'noop_covered_by_permanent',
          will_clear_daily_limit: false,
          current_daily_limit: 0
        });
      }
      throw new Error(`Unexpected ${url}`);
    });

    await renderDialog();

    act(() => document.querySelector<HTMLButtonElement>('[aria-label="Target plan"]')!.click());
    act(() =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
        .find((node) => node.textContent?.includes('Plus · V2'))!
        .click()
    );

    const quotaSummary = document.querySelector('[data-candidate-quota-summary]')!;
    expect(quotaSummary.textContent).toContain('Unable to parse quota_json details');

    await act(async () => findButton('Preview grant').click());
    await flush();

    expect(document.body.textContent).toContain('Covered by permanent base (no-op)');
    expect(document.body.textContent).toContain('Calendar days');
    expect(document.body.textContent).not.toContain('noop_covered_by_permanent');
    expect(document.body.textContent).not.toContain('calendar_days');
  });
});

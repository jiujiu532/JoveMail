import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { VERSION_CONFLICT_CODE } from '../lib/openapiClient';
import { useSettingsDraft, type UseSettingsDraftReturn } from './useSettingsDraft';

type SampleSettings = {
  version: number;
  title: string;
  limit: number;
  payload_json?: string;
};

describe('useSettingsDraft', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('clears isDirty and releases navigation guard when edited value is reverted back to baseline', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onSave = vi.fn<() => Promise<SampleSettings>>();
    let latestHook!: UseSettingsDraftReturn<SampleSettings>;

    function Harness({ baseline }: { baseline: SampleSettings }) {
      const state = useSettingsDraft<SampleSettings>({
        baseline,
        onSave,
        unsavedMessage: 'unsaved-warning'
      });
      latestHook = state;
      return (
        <div>
          <span data-testid="dirty">{String(state.isDirty)}</span>
          <input data-settings-field="title" value={state.draft?.title ?? ''} readOnly />
        </div>
      );
    }

    await act(async () => {
      root.render(<Harness baseline={{ version: 1, title: 'alpha', limit: 10 }} />);
    });
    expect(latestHook.isDirty).toBe(false);

    // 1. 修改字段 -> isDirty 变为 true，离开页面被拦住
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, title: 'beta' }));
    });
    expect(latestHook.isDirty).toBe(true);

    const blockedEvt = new CustomEvent('jovemail:before-page-change', {
      detail: '/admin/overview',
      cancelable: true
    });
    act(() => {
      window.dispatchEvent(blockedEvt);
    });
    expect(confirmSpy).toHaveBeenCalledWith('unsaved-warning');
    expect(blockedEvt.defaultPrevented).toBe(true);

    // 2. 改回原值 -> isDirty 自动归 false，离开守卫自动解除
    confirmSpy.mockClear();
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, title: 'alpha' }));
    });
    expect(latestHook.isDirty).toBe(false);

    const allowedEvt = new CustomEvent('jovemail:before-page-change', {
      detail: '/admin/overview',
      cancelable: true
    });
    act(() => {
      window.dispatchEvent(allowedEvt);
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(allowedEvt.defaultPrevented).toBe(false);
  });

  it('validates whole page, focuses first invalid field, retains draft on error, and handles 409 conflict & history restore', async () => {
    const onSave = vi.fn();
    let latestHook!: UseSettingsDraftReturn<SampleSettings>;

    function Harness({ baseline }: { baseline: SampleSettings }) {
      const state = useSettingsDraft<SampleSettings>({
        baseline,
        validate: (draft) => {
          const errs: Record<string, string> = {};
          if (!draft.title.trim()) errs.title = '标题必填';
          if (draft.limit < 1) errs.limit = '上限须大于 0';
          return errs;
        },
        onSave,
        guardEnabled: false
      });
      latestHook = state;
      return (
        <form>
          <input data-settings-field="title" value={state.draft?.title ?? ''} readOnly />
          <input data-settings-field="limit" value={String(state.draft?.limit ?? 0)} readOnly />
        </form>
      );
    }

    await act(async () => {
      root.render(<Harness baseline={{ version: 3, title: 'live-v3', limit: 30 }} />);
    });

    // 1. 整页校验失败：聚焦第一个出错字段（limit），不触发 onSave
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, limit: 0 }));
    });
    const limitInput = container.querySelector<HTMLInputElement>('[data-settings-field="limit"]')!;
    const outcomeInvalid = await act(async () => latestHook.save());
    expect(outcomeInvalid.ok).toBe(false);
    expect(latestHook.fieldErrors.limit).toBe('上限须大于 0');
    expect(document.activeElement).toBe(limitInput);
    expect(onSave).not.toHaveBeenCalled();

    // 2. 服务端报错失败 -> 保留草稿并暴露 saveError
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, limit: 40 }));
    });
    onSave.mockRejectedValueOnce(new Error('network down'));
    const outcomeErr = await act(async () => latestHook.save());
    expect(outcomeErr.ok).toBe(false);
    expect(latestHook.saveError).toBe('network down');
    expect(latestHook.draft?.limit).toBe(40);

    // 3. 409 VERSION_CONFLICT -> 暴露 currentVersion/latest/diffs 且保留本地草稿
    onSave.mockRejectedValueOnce(
      new ApiError('settings conflict', 409, {
        httpStatus: 409,
        code: VERSION_CONFLICT_CODE,
        data: {
          current_version: 4,
          latest: { version: 4, title: 'other-admin-v4', limit: 30 }
        }
      })
    );
    const outcomeConflict = await act(async () => latestHook.save());
    expect(outcomeConflict.ok).toBe(false);
    expect(latestHook.conflict?.currentVersion).toBe(4);
    expect(latestHook.draft?.limit).toBe(40);
    expect(latestHook.conflict?.diffs.map((d) => d.field)).toContain('limit');

    // 基于最新基线 v4 重算：baseline 升至 v4，本地 limit=40 保留，随后保存以 expectedVersion=4 提交
    await act(async () => {
      latestHook.rebaseOntoLatest();
    });
    expect(latestHook.baseline?.version).toBe(4);
    expect(latestHook.draft?.limit).toBe(40);
    expect(latestHook.conflict).toBeNull();

    onSave.mockResolvedValueOnce({ version: 5, title: 'live-v3', limit: 40 });
    await act(async () => {
      await latestHook.save();
    });
    expect(onSave).toHaveBeenLastCalledWith({
      draft: { version: 4, title: 'live-v3', limit: 40 },
      expectedVersion: 4,
      restoredFromVersion: null
    });
    expect(latestHook.baseline?.version).toBe(5);
    expect(latestHook.isDirty).toBe(false);

    // 4. 载入历史快照 v1 到草稿：不修改 baseline.version，不自动保存；手动保存时携带 expectedVersion=5 & restoredFromVersion=1
    await act(async () => {
      latestHook.loadHistoricalDraft({ title: 'hist-v1', limit: 15 }, 1);
    });
    expect(latestHook.baseline?.version).toBe(5);
    expect(latestHook.restoredFromVersion).toBe(1);
    expect(latestHook.draft?.title).toBe('hist-v1');
    expect(latestHook.isDirty).toBe(true);
    expect(onSave).toHaveBeenCalledTimes(3);

    onSave.mockResolvedValueOnce({ version: 6, title: 'hist-v1', limit: 15 });
    await act(async () => {
      await latestHook.save();
    });
    expect(onSave).toHaveBeenLastCalledWith({
      draft: { version: 5, title: 'hist-v1', limit: 15 },
      expectedVersion: 5,
      restoredFromVersion: 1
    });
    expect(latestHook.baseline?.version).toBe(6);
    expect(latestHook.restoredFromVersion).toBeNull();
    expect(latestHook.isDirty).toBe(false);
  });

  it('protects dirty draft from external refreshes, aligns to latest on clean/reset, deduplicates inflight save, and handles adoptLatest & equivalent history', async () => {
    const onSave = vi.fn();
    const onBaselineSynced = vi.fn();
    let latestHook!: UseSettingsDraftReturn<SampleSettings>;

    function Harness({ baseline }: { baseline: SampleSettings }) {
      const state = useSettingsDraft<SampleSettings>({
        baseline,
        normalize: (val) => ({
          title: val.title,
          limit: val.limit,
          payload: val.payload_json ? JSON.parse(val.payload_json) : null
        }),
        onSave,
        onBaselineSynced,
        guardEnabled: false
      });
      latestHook = state;
      return <div />;
    }

    const baseV1: SampleSettings = {
      version: 1,
      title: 'v1',
      limit: 10,
      payload_json: '{"b":2,"a":1}'
    };
    const baseV2: SampleSettings = {
      version: 2,
      title: 'v2-remote',
      limit: 20,
      payload_json: '{"a":1,"b":2}'
    };

    await act(async () => {
      root.render(<Harness baseline={baseV1} />);
    });

    // 1. 嵌套 JSON 改动再改回等价不同键序的 JSON -> isDirty 自动归 false
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, payload_json: '{"a":9,"b":2}' }));
    });
    expect(latestHook.isDirty).toBe(true);
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, payload_json: '{ "a": 1, "b": 2 }' }));
    });
    expect(latestHook.isDirty).toBe(false);

    // 2. 脏态期间收到新外部基线 baseV2 -> 不覆盖草稿；手动改回 v1 原值回到干净态后自动对齐至 baseV2
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, title: 'local-edit' }));
    });
    await act(async () => {
      root.render(<Harness baseline={baseV2} />);
    });
    expect(latestHook.draft?.title).toBe('local-edit');
    expect(latestHook.baseline?.version).toBe(1);

    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, title: 'v1' }));
    });
    expect(latestHook.isDirty).toBe(false);
    expect(latestHook.baseline?.version).toBe(2);
    expect(latestHook.draft?.title).toBe('v2-remote');

    // 3. 脏态期间再收 baseV3，点击 resetDraft() 直接对齐最新 baseV3
    const baseV3: SampleSettings = { version: 3, title: 'v3-remote', limit: 30, payload_json: '{"a":1,"b":2}' };
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, title: 'unsaved-again' }));
    });
    await act(async () => {
      root.render(<Harness baseline={baseV3} />);
    });
    await act(async () => {
      latestHook.resetDraft();
    });
    expect(latestHook.baseline?.version).toBe(3);
    expect(latestHook.draft?.title).toBe('v3-remote');
    expect(latestHook.isDirty).toBe(false);

    // 4. 载入与当前基线等价的历史快照 -> 不置脏、不标记 restoredFromVersion
    await act(async () => {
      latestHook.loadHistoricalDraft({ title: 'v3-remote', limit: 30, payload_json: '{"b":2,"a":1}' }, 1);
    });
    expect(latestHook.isDirty).toBe(false);
    expect(latestHook.restoredFromVersion).toBeNull();

    // 5. 保存进行中防重复提交（inflight）
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, limit: 45 }));
    });
    let resolveSave!: (saved: SampleSettings) => void;
    onSave.mockImplementationOnce(
      () =>
        new Promise<SampleSettings>((resolve) => {
          resolveSave = resolve;
        })
    );
    let firstPromise!: ReturnType<typeof latestHook.save>;
    let secondOutcome!: Awaited<ReturnType<typeof latestHook.save>>;
    await act(async () => {
      firstPromise = latestHook.save();
      secondOutcome = await latestHook.save();
    });
    expect(secondOutcome).toEqual({ ok: false, reason: 'inflight' });
    expect(onSave).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave({ version: 4, title: 'v3-remote', limit: 45, payload_json: '{"a":1,"b":2}' });
      await firstPromise;
    });
    expect(latestHook.baseline?.version).toBe(4);
    expect(latestHook.isDirty).toBe(false);

    // 6. 409 冲突后点击 adoptLatestAndReload -> 覆盖草稿并同步基线，清空冲突和脏态
    await act(async () => {
      latestHook.setDraft((cur) => ({ ...cur, limit: 99 }));
    });
    const latestV5: SampleSettings = { version: 5, title: 'v5-other', limit: 50, payload_json: '{"a":1,"b":2}' };
    onSave.mockRejectedValueOnce(
      new ApiError('conflict', 409, {
        httpStatus: 409,
        code: VERSION_CONFLICT_CODE,
        data: { current_version: 5, latest: latestV5 }
      })
    );
    await act(async () => {
      await latestHook.save();
    });
    expect(latestHook.conflict?.currentVersion).toBe(5);
    await act(async () => {
      latestHook.adoptLatestAndReload();
    });
    expect(latestHook.conflict).toBeNull();
    expect(latestHook.isDirty).toBe(false);
    expect(latestHook.baseline?.version).toBe(5);
    expect(latestHook.draft?.limit).toBe(50);
    expect(onBaselineSynced).toHaveBeenCalledWith(latestV5);
  });
});

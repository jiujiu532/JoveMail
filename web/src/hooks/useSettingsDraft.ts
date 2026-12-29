import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isVersionConflictError } from '../lib/openapiClient';
import { useDirtyNavigationGuard } from './useDirtyNavigationGuard';

export type VersionedSettings = {
  version: number;
};

export type SettingsConflictDiff = {
  field: string;
  latestValue: unknown;
  draftValue: unknown;
};

export type SettingsConflictState<T extends VersionedSettings> = {
  currentVersion: number;
  latest: T;
  diffs: SettingsConflictDiff[];
  message: string;
};

export type SettingsSaveContext<T extends VersionedSettings> = {
  draft: T;
  expectedVersion: number;
  restoredFromVersion: number | null;
};

export type SettingsSaveOutcome<T extends VersionedSettings> =
  | { ok: true; saved: T }
  | { ok: false; reason: 'empty' | 'inflight' | 'validation' | 'conflict' | 'error'; error?: unknown; fieldErrors?: Record<string, string> };

export type UseSettingsDraftOptions<T extends VersionedSettings> = {
  /** 服务端已保存基线（随查询加载或刷新传入）。 */
  baseline: T | null | undefined;
  /** 规范化比较载荷（用于忽略 version / updated_at 等元字段并稳定排序），决定 isDirty。 */
  normalize?: (value: T) => unknown;
  /** 整页校验：返回按页面顺序排列的 { [fieldKey]: 错误文案 }；空对象表示通过。 */
  validate?: (draft: T) => Record<string, string>;
  /** 校验失败时定位并聚焦首个错误字段；未传入时默认查找 [data-settings-field="..."] 或 #...。 */
  focusField?: (fieldKey: string) => void;
  /** 实际持久化回调：调用方应携带 expectedVersion 与 restoredFromVersion 提交后端。 */
  onSave: (context: SettingsSaveContext<T>) => Promise<T>;
  /** 保存成功后回调（常用于回写 React Query 缓存与弹成功提示）。 */
  onSaved?: (saved: T) => void;
  /** 冲突后采纳最新基线或基于最新基线重算时通知外部同步缓存。 */
  onBaselineSynced?: (latest: T) => void;
  /** 保存失败（含 409 VERSION_CONFLICT 与其他错误）时回调。 */
  onError?: (error: unknown) => void;
  /** 计算 409 冲突时服务端 latest 与本地 draft 的字段差异（用于展示差异核对面板）。 */
  computeConflictDiffs?: (latest: T, draft: T) => SettingsConflictDiff[];
  /** 将最新基线上的元信息合并进本地草稿以继续基于最新版本重试，默认仅替换 version。 */
  rebaseDraft?: (latest: T, draft: T) => T;
  /** 是否接入离开页面拦截，默认 true。 */
  guardEnabled?: boolean;
  /** 外部受控输入脏态（例如受保护 JSON 字段的未提交空输入），参与 isDirty 与离开保护判定。 */
  hasExternalDirty?: boolean;
  /** 离开未保存页面时的确认提示文案。 */
  unsavedMessage?: string;
};

export type UseSettingsDraftReturn<T extends VersionedSettings> = {
  baseline: T | null;
  draft: T | null;
  isDirty: boolean;
  isSaving: boolean;
  restoredFromVersion: number | null;
  fieldErrors: Record<string, string>;
  firstErrorField: string | null;
  saveError: string | null;
  conflict: SettingsConflictState<T> | null;
  setDraft: (updater: T | ((current: T) => T)) => void;
  resetDraft: () => void;
  loadHistoricalDraft: (
    snapshot: Partial<T> | ((currentBaseline: T) => T),
    fromVersion: number
  ) => void;
  clearFieldError: (fieldKey: string) => void;
  save: () => Promise<SettingsSaveOutcome<T>>;
  adoptLatestAndReload: () => void;
  rebaseOntoLatest: () => void;
  dismissConflict: () => void;
};

function canonicalSerialize(value: unknown): string {
  return JSON.stringify(sortCanonicalValue(value));
}

function sortCanonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortCanonicalValue);
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const next = record[key];
      if (next !== undefined) {
        sorted[key] = sortCanonicalValue(next);
      }
    }
    return sorted;
  }
  return value;
}

function defaultNormalize<T extends VersionedSettings>(value: T): unknown {
  const copy = { ...(value as Record<string, unknown>) };
  delete copy.version;
  delete copy.revision;
  delete copy.updated_at;
  delete copy.created_at;
  return copy;
}

function defaultFocusField(fieldKey: string) {
  if (typeof document === 'undefined') return;
  const escaped = fieldKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const target =
    document.querySelector<HTMLElement>(`[data-settings-field="${escaped}"]`) ??
    document.getElementById(fieldKey);
  if (!target) return;
  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  if (typeof target.focus === 'function') {
    target.focus();
  }
}

function defaultComputeConflictDiffs<T extends VersionedSettings>(
  latest: T,
  draft: T,
  normalize: (value: T) => unknown
): SettingsConflictDiff[] {
  const latestNorm = normalize(latest);
  const draftNorm = normalize(draft);
  if (
    !latestNorm ||
    !draftNorm ||
    typeof latestNorm !== 'object' ||
    typeof draftNorm !== 'object' ||
    Array.isArray(latestNorm) ||
    Array.isArray(draftNorm)
  ) {
    return canonicalSerialize(latestNorm) === canonicalSerialize(draftNorm)
      ? []
      : [{ field: 'settings', latestValue: latestNorm, draftValue: draftNorm }];
  }
  const latestMap = latestNorm as Record<string, unknown>;
  const draftMap = draftNorm as Record<string, unknown>;
  const keys = Array.from(new Set([...Object.keys(latestMap), ...Object.keys(draftMap)])).sort();
  const diffs: SettingsConflictDiff[] = [];
  for (const key of keys) {
    if (canonicalSerialize(latestMap[key]) !== canonicalSerialize(draftMap[key])) {
      diffs.push({
        field: key,
        latestValue: latestMap[key],
        draftValue: draftMap[key]
      });
    }
  }
  return diffs;
}

/**
 * 共享设置草稿工作台 Hook（T07）：
 * - 基于规范化值深度比较计算 isDirty，字段改回基线原值后自动归零并收起浮动栏与离开保护；
 * - 统一接入 useDirtyNavigationGuard；
 * - 支持历史快照载入内存草稿（不修改 baseline.version，不自动保存发布）；
 * - 保存前执行整页校验并自动定位聚焦首个错误字段，防重复提交，失败保留草稿；
 * - 对 409 VERSION_CONFLICT 完整保留草稿并暴露 latest 与字段差异供核对重试。
 */
export function useSettingsDraft<T extends VersionedSettings>({
  baseline: externalBaseline,
  normalize = defaultNormalize,
  validate,
  focusField = defaultFocusField,
  onSave,
  onSaved,
  onBaselineSynced,
  onError,
  computeConflictDiffs,
  rebaseDraft,
  guardEnabled = true,
  hasExternalDirty = false,
  unsavedMessage = '当前页面存在未保存更改，确定离开吗？'
}: UseSettingsDraftOptions<T>): UseSettingsDraftReturn<T> {
  const [baseline, setBaseline] = useState<T | null>(() => externalBaseline ?? null);
  const [draft, setDraftState] = useState<T | null>(() => externalBaseline ?? null);
  const [isSaving, setIsSaving] = useState(false);
  const [restoredFromVersion, setRestoredFromVersion] = useState<number | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<SettingsConflictState<T> | null>(null);

  const inFlightRef = useRef(false);
  const lastExternalPropRef = useRef<T | null | undefined>(externalBaseline);
  const pendingExternalBaselineRef = useRef<T | null>(null);
  const baselineRef = useRef<T | null>(baseline);
  const draftRef = useRef<T | null>(draft);
  const conflictRef = useRef<SettingsConflictState<T> | null>(conflict);
  const restoredFromVersionRef = useRef<number | null>(restoredFromVersion);

  baselineRef.current = baseline;
  draftRef.current = draft;
  conflictRef.current = conflict;
  restoredFromVersionRef.current = restoredFromVersion;

  const baselineSignature = useMemo(
    () => (baseline ? canonicalSerialize(normalize(baseline)) : ''),
    [baseline, normalize]
  );
  const draftSignature = useMemo(
    () => (draft ? canonicalSerialize(normalize(draft)) : ''),
    [draft, normalize]
  );
  const isDirty = Boolean(
    (baseline && draft && baselineSignature !== draftSignature) || hasExternalDirty
  );
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  // 仅当 externalBaseline 实际发生变更时记录或同步：
  // - 干净无冲突态下立即对齐；
  // - 脏态或冲突态下暂存到 pendingExternalBaselineRef，绝不覆盖本地草稿；
  // - 后续回到干净无冲突态（改回原值或 resetDraft）时自动对齐至暂存的最新外部基线，且绝不把刚保存成功的新基线回拨成旧 prop。
  useEffect(() => {
    const externalChanged = externalBaseline !== lastExternalPropRef.current;
    if (externalChanged) {
      lastExternalPropRef.current = externalBaseline;
      if (externalBaseline) {
        if (!baselineRef.current) {
          pendingExternalBaselineRef.current = null;
          baselineRef.current = externalBaseline;
          draftRef.current = externalBaseline;
          setBaseline(externalBaseline);
          setDraftState(externalBaseline);
          return;
        }
        const nextSig = canonicalSerialize(normalize(externalBaseline));
        const curSig = canonicalSerialize(normalize(baselineRef.current));
        const differs = nextSig !== curSig || externalBaseline.version !== baselineRef.current.version;
        if (differs) {
          if (!isDirty && !conflict) {
            pendingExternalBaselineRef.current = null;
            baselineRef.current = externalBaseline;
            draftRef.current = externalBaseline;
            setBaseline(externalBaseline);
            setDraftState(externalBaseline);
            return;
          }
          pendingExternalBaselineRef.current = externalBaseline;
        } else {
          pendingExternalBaselineRef.current = null;
        }
      }
    }

    if (!isDirty && !conflict && pendingExternalBaselineRef.current) {
      const pending = pendingExternalBaselineRef.current;
      pendingExternalBaselineRef.current = null;
      baselineRef.current = pending;
      draftRef.current = pending;
      setBaseline(pending);
      setDraftState(pending);
    }
  }, [conflict, externalBaseline, isDirty, normalize]);

  // 修改后改回原值时自动清理保存失败文案与历史恢复标记，确保浮动栏完全收起。
  useEffect(() => {
    if (!isDirty) {
      if (restoredFromVersion !== null) {
        restoredFromVersionRef.current = null;
        setRestoredFromVersion(null);
      }
      if (Object.keys(fieldErrors).length > 0) setFieldErrors({});
      if (saveError !== null) setSaveError(null);
    }
  }, [fieldErrors, isDirty, restoredFromVersion, saveError]);

  useDirtyNavigationGuard(guardEnabled && isDirty && !isSaving, unsavedMessage);

  const setDraft = useCallback((updater: T | ((current: T) => T)) => {
    setDraftState((prev) => {
      const base = prev ?? baselineRef.current;
      if (!base) return prev;
      const next = typeof updater === 'function' ? (updater as (current: T) => T)(base) : updater;
      draftRef.current = next;
      return next;
    });
    setSaveError(null);
  }, []);

  const clearFieldError = useCallback((fieldKey: string) => {
    setFieldErrors((prev) => {
      if (!(fieldKey in prev)) return prev;
      const next = { ...prev };
      delete next[fieldKey];
      return next;
    });
  }, []);

  const resetDraft = useCallback(() => {
    // 放弃本地修改时同步对齐到脏态期间暂存的最新外部基线（若存在）。
    const latestBase = pendingExternalBaselineRef.current ?? baselineRef.current;
    pendingExternalBaselineRef.current = null;
    baselineRef.current = latestBase;
    draftRef.current = latestBase;
    restoredFromVersionRef.current = null;
    conflictRef.current = null;
    setBaseline(latestBase);
    setDraftState(latestBase);
    setRestoredFromVersion(null);
    setFieldErrors({});
    setSaveError(null);
    setConflict(null);
  }, []);

  const loadHistoricalDraft = useCallback(
    (snapshot: Partial<T> | ((currentBaseline: T) => T), fromVersion: number) => {
      const currentBase = baselineRef.current;
      if (!currentBase) return;
      const nextDraft =
        typeof snapshot === 'function'
          ? (snapshot as (currentBaseline: T) => T)(currentBase)
          : ({ ...currentBase, ...snapshot, version: currentBase.version } as T);
      // 仅更新内存草稿，绝不修改 baseline.version，也不自动触发保存发布；若快照与当前基线等价则不标记恢复态。
      const sameAsBaseline =
        canonicalSerialize(normalize(nextDraft)) === canonicalSerialize(normalize(currentBase));
      const nextRestored = sameAsBaseline ? null : fromVersion;
      draftRef.current = nextDraft;
      restoredFromVersionRef.current = nextRestored;
      conflictRef.current = null;
      setDraftState(nextDraft);
      setRestoredFromVersion(nextRestored);
      setFieldErrors({});
      setSaveError(null);
      setConflict(null);
    },
    [normalize]
  );

  const save = useCallback(async (): Promise<SettingsSaveOutcome<T>> => {
    if (inFlightRef.current) {
      return { ok: false, reason: 'inflight' };
    }
    const currentBase = baselineRef.current;
    const currentDraft = draftRef.current;
    if (!currentBase || !currentDraft) {
      return { ok: false, reason: 'empty' };
    }

    if (validate) {
      const errors = validate(currentDraft);
      const keys = Object.keys(errors);
      if (keys.length > 0) {
        setFieldErrors(errors);
        focusField(keys[0]);
        return { ok: false, reason: 'validation', fieldErrors: errors };
      }
      setFieldErrors({});
    }

    inFlightRef.current = true;
    setIsSaving(true);
    setSaveError(null);

    try {
      const saved = await onSave({
        draft: currentDraft,
        expectedVersion: currentBase.version,
        restoredFromVersion: restoredFromVersionRef.current
      });
      pendingExternalBaselineRef.current = null;
      baselineRef.current = saved;
      draftRef.current = saved;
      restoredFromVersionRef.current = null;
      conflictRef.current = null;
      setBaseline(saved);
      setDraftState(saved);
      setRestoredFromVersion(null);
      setFieldErrors({});
      setSaveError(null);
      setConflict(null);
      onSaved?.(saved);
      return { ok: true, saved };
    } catch (error) {
      if (isVersionConflictError<T>(error)) {
        const latest = error.data.latest;
        const diffs = computeConflictDiffs
          ? computeConflictDiffs(latest, currentDraft)
          : defaultComputeConflictDiffs(latest, currentDraft, normalize);
        const nextConflict: SettingsConflictState<T> = {
          currentVersion: error.data.current_version,
          latest,
          diffs,
          message: error.message
        };
        conflictRef.current = nextConflict;
        setConflict(nextConflict);
        onError?.(error);
        return { ok: false, reason: 'conflict', error };
      }
      const message = error instanceof Error ? error.message : String(error);
      setSaveError(message);
      onError?.(error);
      return { ok: false, reason: 'error', error };
    } finally {
      inFlightRef.current = false;
      setIsSaving(false);
    }
  }, [computeConflictDiffs, focusField, normalize, onError, onSave, onSaved, validate]);

  const adoptLatestAndReload = useCallback(() => {
    const activeConflict = conflictRef.current;
    if (!activeConflict) return;
    const latest = activeConflict.latest;
    pendingExternalBaselineRef.current = null;
    baselineRef.current = latest;
    draftRef.current = latest;
    restoredFromVersionRef.current = null;
    conflictRef.current = null;
    setBaseline(latest);
    setDraftState(latest);
    setConflict(null);
    setRestoredFromVersion(null);
    setFieldErrors({});
    setSaveError(null);
    onBaselineSynced?.(latest);
  }, [onBaselineSynced]);

  const rebaseOntoLatest = useCallback(() => {
    const activeConflict = conflictRef.current;
    const currentDraft = draftRef.current;
    if (!activeConflict || !currentDraft) return;
    const latest = activeConflict.latest;
    const rebased = rebaseDraft
      ? rebaseDraft(latest, currentDraft)
      : ({ ...currentDraft, version: latest.version } as T);
    pendingExternalBaselineRef.current = null;
    baselineRef.current = latest;
    draftRef.current = rebased;
    conflictRef.current = null;
    setBaseline(latest);
    setDraftState(rebased);
    setConflict(null);
    setSaveError(null);
    onBaselineSynced?.(latest);
  }, [onBaselineSynced, rebaseDraft]);

  const dismissConflict = useCallback(() => {
    conflictRef.current = null;
    setConflict(null);
  }, []);

  const firstErrorField = useMemo(() => {
    const keys = Object.keys(fieldErrors);
    return keys.length > 0 ? keys[0] : null;
  }, [fieldErrors]);

  return {
    baseline,
    draft,
    isDirty,
    isSaving,
    restoredFromVersion,
    fieldErrors,
    firstErrorField,
    saveError,
    conflict,
    setDraft,
    resetDraft,
    loadHistoricalDraft,
    clearFieldError,
    save,
    adoptLatestAndReload,
    rebaseOntoLatest,
    dismissConflict
  };
}

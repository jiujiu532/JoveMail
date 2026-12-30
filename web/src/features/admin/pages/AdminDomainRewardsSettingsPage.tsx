import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ConfigHistoryDrawer, SettingsSaveBar } from '../../../components/shared';
import { Button } from '../../../components/ui';
import { useSettingsDraft } from '../../../hooks';
import { getAuthzGeneration, guardedSetAdminQueryData } from '../../../lib/authzGeneration';
import { isVersionConflictError } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import {
  fetchDonateRewardSettings,
  getDonateRewardSettingsHistoryVersion,
  listDonateRewardSettingsHistory,
  saveDonateRewardSettings,
} from '../../donate/api';
import { DonationSettingsForm } from '../../donate/DonationSettingsForm';
import {
  computeDonateConflictDiffs,
  formatDonateFieldLabel,
  normalizeDonateRewardSettings,
  validateDonateRewardSettings,
} from '../../donate/settingsHelpers';
import type { DonateRewardSafeSnapshot, DonateRewardSettings } from '../../donate/types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

/**
 * A11 捐域奖励配置独立页：
 * 完整保留 T07 版本保护、409 并发冲突差异核对与白名单配置历史抽屉（scope="donate_rewards"）。
 */
export function AdminDomainRewardsSettingsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedHistoryVersion, setSelectedHistoryVersion] = useState<number | null>(null);
  const [rawNumericDrafts, setRawNumericDrafts] = useState<Record<string, string>>({});
  const conflictPanelRef = useRef<HTMLDivElement | null>(null);
  const saveAuthzGenRef = useRef<number>(getAuthzGeneration(queryClient));

  const settings = useQuery({
    queryKey: queryKeys.admin.donateSettings,
    queryFn: ({ signal }) => fetchDonateRewardSettings({ signal }),
    staleTime: 30_000,
  });

  const normalizedBaseline = useMemo<DonateRewardSettings | null>(() => {
    if (!settings.data) return null;
    return {
      ...settings.data,
      version:
        typeof settings.data.version === 'number' && settings.data.version > 0
          ? settings.data.version
          : 1,
    };
  }, [settings.data]);

  const handleRawNumericChange = useCallback((fieldKey: string, raw: string | null) => {
    setRawNumericDrafts((prev) => {
      if (raw === null) {
        if (!(fieldKey in prev)) return prev;
        const next = { ...prev };
        delete next[fieldKey];
        return next;
      }
      return { ...prev, [fieldKey]: raw };
    });
  }, []);

  const handleClearRawNumericDrafts = useCallback((prefix?: string) => {
    setRawNumericDrafts((prev) => {
      if (!prefix) {
        return Object.keys(prev).length === 0 ? prev : {};
      }
      let changed = false;
      const next: Record<string, string> = {};
      for (const [key, val] of Object.entries(prev)) {
        if (key.startsWith(prefix)) {
          changed = true;
        } else {
          next[key] = val;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const validateDraft = useCallback(
    (draft: DonateRewardSettings) => validateDonateRewardSettings(draft, isZh, rawNumericDrafts),
    [isZh, rawNumericDrafts]
  );

  const computeConflictDiffs = useCallback(
    (latest: DonateRewardSettings, draft: DonateRewardSettings) =>
      computeDonateConflictDiffs(latest, draft, isZh),
    [isZh]
  );

  const focusRewardsField = useCallback((fieldKey: string) => {
    if (typeof document === 'undefined') return;
    const escaped = fieldKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const target =
      document.querySelector<HTMLElement>(`[data-settings-field="${escaped}"]`) ??
      document.getElementById(fieldKey) ??
      document.querySelector<HTMLElement>('[data-settings-field="machine_json"]');
    if (!target) return;
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    if (typeof target.focus === 'function') {
      target.focus();
    }
  }, []);

  const settingsDraft = useSettingsDraft<DonateRewardSettings>({
    baseline: normalizedBaseline,
    normalize: normalizeDonateRewardSettings,
    validate: validateDraft,
    focusField: focusRewardsField,
    computeConflictDiffs,
    hasExternalDirty: Object.keys(rawNumericDrafts).length > 0,
    unsavedMessage: text.oauth.unsaved_desc,
    onSave: async ({ draft, expectedVersion, restoredFromVersion }) => {
      saveAuthzGenRef.current = getAuthzGeneration(queryClient);
      return saveDonateRewardSettings({
        expected_version: expectedVersion,
        min_stay_days: draft.min_stay_days,
        commitment_days: draft.commitment_days,
        repair_days: draft.repair_days,
        violation_days: draft.violation_days,
        exit_limit: draft.exit_limit,
        machine_json: draft.machine_json,
        ...(restoredFromVersion != null ? { restored_from_version: restoredFromVersion } : {}),
      });
    },
    onSaved: (saved) => {
      setRawNumericDrafts({});
      toast.success(text.adminDomainRewards.saved);
      guardedSetAdminQueryData(
        queryClient,
        saveAuthzGenRef.current,
        queryKeys.admin.donateSettings,
        saved
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateSettingsHistory });
      void queryClient.invalidateQueries({ queryKey: queryKeys.donate.me });
    },
    onBaselineSynced: (latest) => {
      setRawNumericDrafts({});
      guardedSetAdminQueryData(
        queryClient,
        saveAuthzGenRef.current,
        queryKeys.admin.donateSettings,
        latest
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateSettingsHistory });
    },
    onError: (error) => {
      if (isVersionConflictError(error)) {
        toast.error(
          isZh
            ? '配置已被其他会话更新，草稿已保留，请核对最新变更。'
            : 'Settings were updated elsewhere. Your draft is preserved; review the differences.'
        );
        return;
      }
      toast.error(error instanceof Error ? error.message : String(error));
    },
  });

  const historyList = useQuery({
    queryKey: queryKeys.admin.donateSettingsHistory,
    queryFn: ({ signal }) => listDonateRewardSettingsHistory({ signal }),
    enabled: historyOpen,
    staleTime: 10_000,
  });

  const historyItems = useMemo(() => historyList.data?.items ?? [], [historyList.data]);

  useEffect(() => {
    if (!historyOpen || historyItems.length === 0) return;
    if (
      selectedHistoryVersion == null ||
      !historyItems.some((item) => item.version === selectedHistoryVersion)
    ) {
      setSelectedHistoryVersion(historyItems[0].version);
    }
  }, [historyItems, historyOpen, selectedHistoryVersion]);

  const historyDetail = useQuery({
    queryKey: queryKeys.admin.donateSettingsHistoryVersion(selectedHistoryVersion),
    queryFn: ({ signal }) =>
      getDonateRewardSettingsHistoryVersion(selectedHistoryVersion as number, { signal }),
    enabled: historyOpen && selectedHistoryVersion != null,
    staleTime: 30_000,
  });

  const hasRawNumericDrafts = Object.keys(rawNumericDrafts).length > 0;
  const effectiveDirty = settingsDraft.isDirty || hasRawNumericDrafts;

  const handleResetDraft = () => {
    setRawNumericDrafts({});
    settingsDraft.resetDraft();
  };

  const handleLoadHistoricalDraft = (snapshot: DonateRewardSafeSnapshot, fromVersion: number) => {
    setRawNumericDrafts({});
    const currentBase = settingsDraft.baseline;
    const matchesCurrent =
      currentBase != null &&
      JSON.stringify(normalizeDonateRewardSettings({ ...currentBase, ...snapshot })) ===
        JSON.stringify(normalizeDonateRewardSettings(currentBase));
    settingsDraft.loadHistoricalDraft(snapshot, fromVersion);
    if (matchesCurrent) {
      const msg = isZh
        ? '所选版本与当前线上配置一致，无需保存。'
        : 'Selected version matches the current live settings; no save needed.';
      if (typeof toast.info === 'function') {
        toast.info(msg);
      } else {
        toast.success(msg);
      }
      return;
    }
    toast.success(
      isZh
        ? `已将版本 v${fromVersion} 载入草稿，确认后点击保存即可生成新版本。`
        : `Loaded v${fromVersion} into draft. Click save when ready to publish as a new version.`
    );
  };

  const scrollToConflictPanel = () => {
    conflictPanelRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  };

  return (
    <AdminPageFrame title={text.adminDomainRewards.settings}>
      <div className="grid gap-4 rewards-page">
        {settingsDraft.draft && settingsDraft.baseline ? (
          <>
            <DonationSettingsForm
              value={settingsDraft.draft}
              currentVersion={settingsDraft.baseline.version}
              change={settingsDraft.setDraft}
              pending={settingsDraft.isSaving}
              canSubmit={effectiveDirty && !settingsDraft.conflict}
              save={() => void settingsDraft.save()}
              fieldErrors={settingsDraft.fieldErrors}
              rawNumericDrafts={rawNumericDrafts}
              onRawNumericChange={handleRawNumericChange}
              onClearRawNumericDrafts={handleClearRawNumericDrafts}
              onClearFieldError={settingsDraft.clearFieldError}
              conflict={settingsDraft.conflict}
              conflictPanelRef={conflictPanelRef}
              onReloadLatest={() => {
                setRawNumericDrafts({});
                settingsDraft.adoptLatestAndReload();
              }}
              onRebaseLatest={settingsDraft.rebaseOntoLatest}
              onOpenHistory={() => setHistoryOpen(true)}
            />

            <SettingsSaveBar
              isDirty={effectiveDirty}
              isSaving={settingsDraft.isSaving}
              restoredFromVersion={settingsDraft.restoredFromVersion}
              conflictVersion={settingsDraft.conflict?.currentVersion ?? null}
              saveError={settingsDraft.saveError}
              saveLabel={isZh ? '保存奖励配置' : 'Save reward settings'}
              discardLabel={isZh ? '放弃更改' : 'Discard changes'}
              onDiscard={handleResetDraft}
              onSave={() => void settingsDraft.save()}
              onReloadLatest={() => {
                setRawNumericDrafts({});
                settingsDraft.adoptLatestAndReload();
              }}
              onRebaseLatest={settingsDraft.rebaseOntoLatest}
              onReviewConflict={scrollToConflictPanel}
            />

            <ConfigHistoryDrawer<DonateRewardSafeSnapshot>
              open={historyOpen}
              scope="donate_rewards"
              title={isZh ? '奖励配置版本历史' : 'Reward settings history'}
              currentVersion={settingsDraft.baseline.version}
              isDirty={effectiveDirty}
              items={historyItems}
              isLoadingList={historyList.isLoading || historyList.isFetching}
              listError={
                historyList.isError
                  ? historyList.error instanceof Error
                    ? historyList.error.message
                    : String(historyList.error)
                  : null
              }
              onRefreshList={() => void historyList.refetch()}
              selectedVersion={selectedHistoryVersion}
              onSelectVersion={setSelectedHistoryVersion}
              detail={historyDetail.data ?? null}
              isLoadingDetail={historyDetail.isLoading || historyDetail.isFetching}
              detailError={
                historyDetail.isError
                  ? historyDetail.error instanceof Error
                    ? historyDetail.error.message
                    : String(historyDetail.error)
                  : null
              }
              formatFieldLabel={(field) => formatDonateFieldLabel(field, isZh)}
              onLoadDraft={handleLoadHistoricalDraft}
              onClose={() => setHistoryOpen(false)}
            />
          </>
        ) : (
          <div className="panel rewards-config-fallback">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={settings.isFetching}
              onClick={() => void settings.refetch()}
              disabled={settings.isFetching}
            >
              {settings.isError ? text.common.refresh : text.common.loading}
            </Button>
          </div>
        )}
      </div>
    </AdminPageFrame>
  );
}

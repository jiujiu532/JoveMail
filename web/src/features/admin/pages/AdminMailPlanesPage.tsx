import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  Globe,
  History,
  Inbox,
  Link2,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  ApiError,
  api,
  patchJSON,
  type MailPlaneFamily,
  type MailPlanes,
} from '../../../api';
import {
  ConfigHistoryDrawer,
  InfoTip,
  SettingsSaveBar,
  type ConfigHistoryDetailItem,
  type ConfigHistorySummaryItem,
} from '../../../components/shared';
import { Button, Input, Switch } from '../../../components/ui';
import { useSettingsDraft, type SettingsConflictDiff } from '../../../hooks';
import { useAdminMailPlanes, useAdvancedCatalog } from '../../../hooks/useMailPlanes';
import { useSessionUser } from '../../../hooks/useSessionUser';
import { isVersionConflictError, VERSION_CONFLICT_CODE } from '../../../lib/openapiClient';
import { queryKeys } from '../../../lib/queryKeys';
import {
  isHostedRemoteFamily,
  PURCHASABLE_FAMILY,
  remoteFamilyLabel,
} from '../../../lib/remoteFamilies';
import { useText } from '../../../locales';
import { matchesRentalQuote, validLeaseHours } from '../../../pages/AdvancedMailboxesPage.quote';
import { useAppStore } from '../../../store';
import { money } from '../../billing/contracts';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { isSiteRoot } from '../permissions';
import { queryErrorMessage } from '../utils/adminFormatting';
import '../../../styles/automation.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

const MAX_BUY_COUNT = 2147483647;
const MAX_HOURS = 2562047;

type MailPlanesSafeSnapshot = {
  domain_enabled: boolean;
  advanced_enabled: boolean;
  advanced_buy_min: number;
  advanced_buy_max: number;
  domain_buy_min: number;
  domain_buy_max: number;
  domain_ttl_min_hours: number;
  domain_ttl_max_hours: number;
  families: MailPlaneFamily[];
};

type MailPlanesFamilyDraft = {
  family: string;
  sell_enabled: boolean;
  bind_enabled: boolean;
  reclaim_hours: string;
};

type MailPlanesDraft = {
  version: number;
  domain_enabled: boolean;
  advanced_enabled: boolean;
  domain_buy_min: string;
  domain_buy_max: string;
  domain_ttl_min_hours: string;
  domain_ttl_max_hours: string;
  advanced_buy_min: string;
  advanced_buy_max: string;
  families: MailPlanesFamilyDraft[];
  domain_unit_cents?: number;
};

type PoolLabels = ReturnType<typeof useText>['adminPlaceholders'];

function parseWholeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isCompleteMailPlanes(data: MailPlanes | undefined): data is MailPlanes {
  if (!data) return false;
  if (typeof data.domain_enabled !== 'boolean' || typeof data.advanced_enabled !== 'boolean') {
    return false;
  }
  const requiredPositive = [data.domain_buy_min, data.domain_buy_max];
  if (requiredPositive.some((v) => v === undefined || !Number.isSafeInteger(v) || v < 1)) {
    return false;
  }
  const requiredNonNegative = [data.domain_ttl_min_hours, data.domain_ttl_max_hours];
  if (requiredNonNegative.some((v) => v === undefined || !Number.isSafeInteger(v) || v < 0)) {
    return false;
  }
  if (
    data.advanced_buy_min !== undefined &&
    (!Number.isSafeInteger(data.advanced_buy_min) || data.advanced_buy_min < 1)
  ) {
    return false;
  }
  if (
    data.advanced_buy_max !== undefined &&
    (!Number.isSafeInteger(data.advanced_buy_max) || data.advanced_buy_max < 1)
  ) {
    return false;
  }
  if (data.families !== undefined) {
    if (!Array.isArray(data.families)) return false;
    const seen = new Set<string>();
    for (const row of data.families) {
      if (
        !row ||
        typeof row.family !== 'string' ||
        !row.family ||
        seen.has(row.family) ||
        typeof row.sell_enabled !== 'boolean' ||
        !Number.isSafeInteger(row.reclaim_hours) ||
        row.reclaim_hours < 0
      ) {
        return false;
      }
      seen.add(row.family);
    }
  }
  return true;
}

function toMailPlanesDraft(data: MailPlanes): MailPlanesDraft {
  const families = Array.isArray(data.families) ? data.families : [];
  return {
    version: typeof data.version === 'number' && data.version > 0 ? data.version : 1,
    domain_enabled: data.domain_enabled,
    advanced_enabled: data.advanced_enabled,
    domain_buy_min: String(data.domain_buy_min ?? 1),
    domain_buy_max: String(data.domain_buy_max ?? 20),
    domain_ttl_min_hours: String(data.domain_ttl_min_hours ?? 0),
    domain_ttl_max_hours: String(data.domain_ttl_max_hours ?? 72),
    advanced_buy_min: String(data.advanced_buy_min ?? 1),
    advanced_buy_max: String(data.advanced_buy_max ?? 20),
    families: families.map((row) => ({
      family: row.family,
      // 仅 Outlook 支持站内号池开售，其余厂商恒为 false，避免提交非 Outlook sell_enabled=true。
      sell_enabled: row.family === PURCHASABLE_FAMILY ? Boolean(row.sell_enabled) : false,
      bind_enabled: row.bind_enabled !== false,
      reclaim_hours: String(row.reclaim_hours),
    })),
    domain_unit_cents: data.domain_unit_cents,
  };
}

function toMailPlanesDraftFromSnapshot(
  snapshot: MailPlanesSafeSnapshot,
  currentBaseline: MailPlanesDraft
): MailPlanesDraft {
  const families = Array.isArray(snapshot.families) ? snapshot.families : [];
  return {
    version: currentBaseline.version,
    domain_enabled: Boolean(snapshot.domain_enabled),
    advanced_enabled: Boolean(snapshot.advanced_enabled),
    domain_buy_min: String(snapshot.domain_buy_min ?? 1),
    domain_buy_max: String(snapshot.domain_buy_max ?? 20),
    domain_ttl_min_hours: String(snapshot.domain_ttl_min_hours ?? 0),
    domain_ttl_max_hours: String(snapshot.domain_ttl_max_hours ?? 72),
    advanced_buy_min: String(snapshot.advanced_buy_min ?? 1),
    advanced_buy_max: String(snapshot.advanced_buy_max ?? 20),
    families: families.map((row) => ({
      family: row.family,
      sell_enabled: row.family === PURCHASABLE_FAMILY ? Boolean(row.sell_enabled) : false,
      bind_enabled: row.bind_enabled !== false,
      reclaim_hours: String(row.reclaim_hours ?? 0),
    })),
    domain_unit_cents: currentBaseline.domain_unit_cents,
  };
}

function normalizeMailPlanesDraft(draft: MailPlanesDraft) {
  const normInt = (raw: string) => {
    const parsed = parseWholeInt(raw);
    return parsed !== null ? parsed : `invalid:${raw.trim()}`;
  };
  const familiesMap: Record<
    string,
    { sell_enabled: boolean; bind_enabled: boolean; reclaim_hours: number | string }
  > = {};
  for (const row of draft.families) {
    familiesMap[row.family] = {
      sell_enabled: row.family === PURCHASABLE_FAMILY ? Boolean(row.sell_enabled) : false,
      bind_enabled: Boolean(row.bind_enabled),
      reclaim_hours: normInt(row.reclaim_hours),
    };
  }
  return {
    domain_enabled: Boolean(draft.domain_enabled),
    advanced_enabled: Boolean(draft.advanced_enabled),
    domain_buy_min: normInt(draft.domain_buy_min),
    domain_buy_max: normInt(draft.domain_buy_max),
    domain_ttl_min_hours: normInt(draft.domain_ttl_min_hours),
    domain_ttl_max_hours: normInt(draft.domain_ttl_max_hours),
    advanced_buy_min: normInt(draft.advanced_buy_min),
    advanced_buy_max: normInt(draft.advanced_buy_max),
    families: familiesMap,
  };
}

function validateMailPlanesDraft(draft: MailPlanesDraft, isZh: boolean): Record<string, string> {
  const errors: Record<string, string> = {};

  // Group 1: 域名邮箱供给
  const domainBuyMin = parseWholeInt(draft.domain_buy_min);
  const domainBuyMax = parseWholeInt(draft.domain_buy_max);
  if (domainBuyMin === null || domainBuyMin < 1 || domainBuyMin > MAX_BUY_COUNT) {
    errors.domain_buy_min = isZh
      ? '单次最少购买数须为 1 以上的整数。'
      : 'Minimum domain purchase must be an integer ≥ 1.';
  }
  if (domainBuyMax === null || domainBuyMax < 1 || domainBuyMax > MAX_BUY_COUNT) {
    errors.domain_buy_max = isZh
      ? '单次最多购买数须为 1 以上的整数。'
      : 'Maximum domain purchase must be an integer ≥ 1.';
  }
  if (domainBuyMin !== null && domainBuyMax !== null && domainBuyMin > domainBuyMax) {
    errors.domain_buy_max = isZh
      ? '单次最多购买数不得小于最少购买数。'
      : 'Maximum domain purchase must be ≥ minimum.';
  }

  const domainTtlMin = parseWholeInt(draft.domain_ttl_min_hours);
  const domainTtlMax = parseWholeInt(draft.domain_ttl_max_hours);
  if (domainTtlMin === null || domainTtlMin < 0 || domainTtlMin > MAX_HOURS) {
    errors.domain_ttl_min_hours = isZh
      ? '最短有效期须为 0 至 2,562,047 之间的整数小时。'
      : 'Minimum domain TTL must be an integer from 0 to 2,562,047 hours.';
  }
  if (domainTtlMax === null || domainTtlMax < 0 || domainTtlMax > MAX_HOURS) {
    errors.domain_ttl_max_hours = isZh
      ? '最长有效期须为 0 至 2,562,047 之间的整数小时。'
      : 'Maximum domain TTL must be an integer from 0 to 2,562,047 hours.';
  }
  if (domainTtlMin !== null && domainTtlMax !== null && domainTtlMin > domainTtlMax) {
    errors.domain_ttl_max_hours = isZh
      ? '最长有效期不得小于最短有效期。'
      : 'Maximum domain TTL must be ≥ minimum.';
  }

  // Group 2: 站内高级邮箱供给（仅 Outlook 可售卖）
  const advBuyMin = parseWholeInt(draft.advanced_buy_min);
  const advBuyMax = parseWholeInt(draft.advanced_buy_max);
  if (advBuyMin === null || advBuyMin < 1 || advBuyMin > MAX_BUY_COUNT) {
    errors.advanced_buy_min = isZh
      ? '单次最少租用数须为正整数。'
      : 'Minimum lease quantity must be a positive integer.';
  }
  if (advBuyMax === null || advBuyMax < 1 || advBuyMax > MAX_BUY_COUNT) {
    errors.advanced_buy_max = isZh
      ? '单次最多租用数须为正整数。'
      : 'Maximum lease quantity must be a positive integer.';
  }
  if (advBuyMin !== null && advBuyMax !== null && advBuyMin > advBuyMax) {
    errors.advanced_buy_max = isZh
      ? '最大数量不得小于最小数量。'
      : 'Maximum quantity must be ≥ minimum.';
  }

  const outlook = draft.families.find((row) => row.family === PURCHASABLE_FAMILY);
  if (outlook) {
    const hours = parseWholeInt(outlook.reclaim_hours);
    if (outlook.sell_enabled) {
      if (hours === null || !validLeaseHours(hours)) {
        errors['families.outlook.reclaim_hours'] = isZh
          ? 'Outlook 固定租期须为 1 至 2,562,047 之间的整数小时。'
          : 'Set an Outlook lease of 1 to 2,562,047 whole hours.';
      }
    } else if (hours === null || hours < 0 || hours > MAX_HOURS) {
      errors['families.outlook.reclaim_hours'] = isZh
        ? '固定租期须为 0 至 2,562,047 之间的整数小时。'
        : 'Lease duration must be an integer from 0 to 2,562,047 hours.';
    }
  }

  return errors;
}

function formatMailPlaneFieldLabel(field: string, isZh: boolean): string {
  const staticLabels: Record<string, [string, string]> = {
    domain_enabled: ['域名邮箱开关', 'Domain mailbox switch'],
    advanced_enabled: ['高级邮箱开关', 'Advanced mailbox switch'],
    domain_buy_min: ['域名单次最少购买', 'Domain min purchase'],
    domain_buy_max: ['域名单次最多购买', 'Domain max purchase'],
    domain_ttl_min_hours: ['域名最短有效期（小时）', 'Domain min TTL (h)'],
    domain_ttl_max_hours: ['域名最长有效期（小时）', 'Domain max TTL (h)'],
    advanced_buy_min: ['高级邮箱单次最少租用', 'Advanced min lease'],
    advanced_buy_max: ['高级邮箱单次最多租用', 'Advanced max lease'],
  };
  if (field in staticLabels) {
    return isZh ? staticLabels[field][0] : staticLabels[field][1];
  }
  const famMatch = /^families\.([^.]+)\.(sell_enabled|bind_enabled|reclaim_hours)$/.exec(field);
  if (famMatch) {
    const [, family, attr] = famMatch;
    const famName = family.toUpperCase() === 'OUTLOOK' ? 'Outlook' : family.toUpperCase() === 'GMAIL' ? 'Gmail' : family;
    if (attr === 'sell_enabled') {
      return isZh ? `${famName} 号池开售` : `${famName} pool sale`;
    }
    if (attr === 'bind_enabled') {
      return isZh ? `${famName} 外部自绑` : `${famName} self-bind`;
    }
    if (attr === 'reclaim_hours') {
      return isZh ? `${famName} 固定租期（小时）` : `${famName} lease duration (h)`;
    }
  }
  return field;
}

function formatDiffValue(value: unknown, isZh: boolean): string {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'boolean') return value ? (isZh ? '开启' : 'Enabled') : (isZh ? '关闭' : 'Disabled');
  return String(value);
}

function computeMailPlanesConflictDiffs(
  latest: MailPlanesDraft,
  draft: MailPlanesDraft
): SettingsConflictDiff[] {
  const diffs: SettingsConflictDiff[] = [];
  const topKeys = [
    'domain_enabled',
    'advanced_enabled',
    'domain_buy_min',
    'domain_buy_max',
    'domain_ttl_min_hours',
    'domain_ttl_max_hours',
    'advanced_buy_min',
    'advanced_buy_max',
  ] as const;
  for (const key of topKeys) {
    if (String(latest[key]) !== String(draft[key])) {
      diffs.push({ field: key, latestValue: latest[key], draftValue: draft[key] });
    }
  }
  const latestFamMap = new Map(latest.families.map((f) => [f.family, f]));
  const draftFamMap = new Map(draft.families.map((f) => [f.family, f]));
  const allFamilies = Array.from(new Set([...latestFamMap.keys(), ...draftFamMap.keys()])).sort();
  for (const fam of allFamilies) {
    const lf = latestFamMap.get(fam);
    const df = draftFamMap.get(fam);
    if (fam === PURCHASABLE_FAMILY) {
      if (Boolean(lf?.sell_enabled) !== Boolean(df?.sell_enabled)) {
        diffs.push({
          field: `families.${fam}.sell_enabled`,
          latestValue: Boolean(lf?.sell_enabled),
          draftValue: Boolean(df?.sell_enabled),
        });
      }
      if (String(lf?.reclaim_hours ?? '') !== String(df?.reclaim_hours ?? '')) {
        diffs.push({
          field: `families.${fam}.reclaim_hours`,
          latestValue: lf?.reclaim_hours ?? '—',
          draftValue: df?.reclaim_hours ?? '—',
        });
      }
    }
    if (isHostedRemoteFamily(fam) && Boolean(lf?.bind_enabled) !== Boolean(df?.bind_enabled)) {
      diffs.push({
        field: `families.${fam}.bind_enabled`,
        latestValue: Boolean(lf?.bind_enabled),
        draftValue: Boolean(df?.bind_enabled),
      });
    }
  }
  return diffs;
}

function supplyStatus(
  enabled: boolean | undefined,
  savedOutlook: MailPlaneFamily | undefined,
  catalog: ReturnType<typeof useAdvancedCatalog>,
  labels: PoolLabels,
  zh: boolean
) {
  if (enabled === undefined) return labels.settingsUnverified;
  if (!enabled) return labels.checkAccess;
  if (!savedOutlook) return labels.settingsUnverified;
  if (catalog.isFetching) return labels.checkingSupply;
  if (!catalog.isSuccess || catalog.isStale || !Array.isArray(catalog.data?.items)) {
    return labels.supplyUnverified;
  }
  if (catalog.data.items.some((item) => !item?.family)) return labels.supplyUnverified;
  const listed = catalog.data.items.filter((item) => item.family === PURCHASABLE_FAMILY);
  if (!savedOutlook.sell_enabled) return listed.length === 0 ? labels.checkSale : labels.supplyUnverified;
  if (listed.length !== 1) return labels.supplyUnverified;
  const item = listed[0];
  if (!validLeaseHours(savedOutlook.reclaim_hours)) {
    return zh ? '请设置有效的固定租期并保存。' : 'Set and save a valid fixed lease duration.';
  }
  if (!item.sell_enabled && item.unit_cents === 0 && item.amount_cents === 0) {
    return zh
      ? '租金未设置，暂停售卖。请站长在计费规则中设置正数租金。'
      : 'Sales paused. The site owner must set a positive rental price in Billing Rules.';
  }
  if (!matchesRentalQuote(item, savedOutlook)) return labels.supplyUnverified;
  const stock =
    item.available === 0
      ? labels.checkStock
      : labels.siteStock.replace('{count}', String(item.available));
  return zh
    ? `${stock} · 原价 ${money(item.unit_cents)} / 只 · 固定租期 ${item.lease_hours} 小时`
    : `${stock} · List price ${money(item.unit_cents)} each · Fixed ${item.lease_hours} h lease`;
}

export function AdminMailPlanesPage({ embedded = false }: { embedded?: boolean }) {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const navigatePath = useAppStore((state) => state.navigatePath);
  const user = useSessionUser();
  const queryClient = useQueryClient();
  const planes = useAdminMailPlanes();
  const catalog = useAdvancedCatalog();
  const labels = text.adminPlaceholders;

  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedHistoryVersion, setSelectedHistoryVersion] = useState<number | null>(null);
  const conflictPanelRef = useRef<HTMLDivElement | null>(null);

  const completeData = isCompleteMailPlanes(planes.data) ? planes.data : null;
  const verified = planes.isSuccess && !planes.isStale && !planes.isFetching && completeData !== null;

  const baseline = useMemo<MailPlanesDraft | null>(
    () => (completeData ? toMailPlanesDraft(completeData) : null),
    [completeData]
  );

  const savedOutlook = useMemo<MailPlaneFamily | undefined>(
    () => completeData?.families?.find((row) => row.family === PURCHASABLE_FAMILY),
    [completeData]
  );

  const validateDraft = useCallback(
    (draft: MailPlanesDraft) => validateMailPlanesDraft(draft, isZh),
    [isZh]
  );

  const settingsDraft = useSettingsDraft<MailPlanesDraft>({
    baseline,
    normalize: normalizeMailPlanesDraft,
    validate: validateDraft,
    computeConflictDiffs: computeMailPlanesConflictDiffs,
    unsavedMessage: isZh
      ? '邮件渠道配置有未保存更改，确定离开吗？'
      : 'Discard unsaved mail channel changes?',
    onSave: async ({ draft, expectedVersion, restoredFromVersion }) => {
      const currentBase = settingsDraft.baseline;
      const payload: Record<string, unknown> = {
        expected_version: expectedVersion,
      };
      if (restoredFromVersion != null) {
        payload.restored_from_version = restoredFromVersion;
      }

      const dBuyMin = parseWholeInt(draft.domain_buy_min)!;
      const dBuyMax = parseWholeInt(draft.domain_buy_max)!;
      const dTtlMin = parseWholeInt(draft.domain_ttl_min_hours)!;
      const dTtlMax = parseWholeInt(draft.domain_ttl_max_hours)!;
      const aBuyMin = parseWholeInt(draft.advanced_buy_min)!;
      const aBuyMax = parseWholeInt(draft.advanced_buy_max)!;

      if (!currentBase || draft.domain_enabled !== currentBase.domain_enabled) {
        payload.domain_enabled = draft.domain_enabled;
      }
      if (!currentBase || draft.advanced_enabled !== currentBase.advanced_enabled) {
        payload.advanced_enabled = draft.advanced_enabled;
      }
      if (!currentBase || String(dBuyMin) !== currentBase.domain_buy_min) {
        payload.domain_buy_min = dBuyMin;
      }
      if (!currentBase || String(dBuyMax) !== currentBase.domain_buy_max) {
        payload.domain_buy_max = dBuyMax;
      }
      if (!currentBase || String(dTtlMin) !== currentBase.domain_ttl_min_hours) {
        payload.domain_ttl_min_hours = dTtlMin;
      }
      if (!currentBase || String(dTtlMax) !== currentBase.domain_ttl_max_hours) {
        payload.domain_ttl_max_hours = dTtlMax;
      }
      if (!currentBase || String(aBuyMin) !== currentBase.advanced_buy_min) {
        payload.advanced_buy_min = aBuyMin;
      }
      if (!currentBase || String(aBuyMax) !== currentBase.advanced_buy_max) {
        payload.advanced_buy_max = aBuyMax;
      }

      // 逐厂商比较并仅提交变化的 family；改自绑时严格保留原 sell_enabled 与 reclaim_hours，且非 Outlook 恒为 sell_enabled=false。
      const baseFamilyMap = new Map((currentBase?.families ?? []).map((f) => [f.family, f]));
      const changedFamilies: Array<{
        family: string;
        sell_enabled: boolean;
        bind_enabled: boolean;
        reclaim_hours: number;
      }> = [];
      for (const row of draft.families) {
        const baseRow = baseFamilyMap.get(row.family);
        const isOutlook = row.family === PURCHASABLE_FAMILY;
        const sellEnabled = isOutlook ? Boolean(row.sell_enabled) : false;
        const bindEnabled = Boolean(row.bind_enabled);
        const reclaimHours = isOutlook
          ? (parseWholeInt(row.reclaim_hours) ?? 0)
          : (parseWholeInt(baseRow?.reclaim_hours ?? row.reclaim_hours) ?? 0);

        const baseSell = isOutlook ? Boolean(baseRow?.sell_enabled) : false;
        const baseBind = baseRow ? Boolean(baseRow.bind_enabled) : true;
        const baseHours = parseWholeInt(baseRow?.reclaim_hours ?? '0') ?? 0;

        if (
          !baseRow ||
          sellEnabled !== baseSell ||
          bindEnabled !== baseBind ||
          reclaimHours !== baseHours
        ) {
          changedFamilies.push({
            family: row.family,
            sell_enabled: sellEnabled,
            bind_enabled: bindEnabled,
            reclaim_hours: reclaimHours,
          });
        }
      }
      if (changedFamilies.length > 0) {
        payload.families = changedFamilies;
      }

      try {
        const saved = await patchJSON<MailPlanes>('/api/admin/mail-planes', payload);
        return toMailPlanesDraft(saved);
      } catch (error) {
        if (isVersionConflictError<MailPlanes>(error)) {
          throw new ApiError(error.message, 409, {
            httpStatus: 409,
            kind: 'http',
            code: VERSION_CONFLICT_CODE,
            error: error.error,
            data: {
              current_version: error.data.current_version,
              latest: toMailPlanesDraft(error.data.latest),
            },
          });
        }
        throw error;
      }
    },
    onSaved: (savedDraft) => {
      const savedServer: MailPlanes = {
        version: savedDraft.version,
        domain_unit_cents: savedDraft.domain_unit_cents,
        domain_enabled: savedDraft.domain_enabled,
        advanced_enabled: savedDraft.advanced_enabled,
        domain_buy_min: parseWholeInt(savedDraft.domain_buy_min) ?? 1,
        domain_buy_max: parseWholeInt(savedDraft.domain_buy_max) ?? 20,
        domain_ttl_min_hours: parseWholeInt(savedDraft.domain_ttl_min_hours) ?? 0,
        domain_ttl_max_hours: parseWholeInt(savedDraft.domain_ttl_max_hours) ?? 72,
        advanced_buy_min: parseWholeInt(savedDraft.advanced_buy_min) ?? 1,
        advanced_buy_max: parseWholeInt(savedDraft.advanced_buy_max) ?? 20,
        families: savedDraft.families.map((row) => ({
          family: row.family,
          sell_enabled: row.family === PURCHASABLE_FAMILY ? row.sell_enabled : false,
          bind_enabled: row.bind_enabled,
          reclaim_hours: parseWholeInt(row.reclaim_hours) ?? 0,
        })),
      };
      queryClient.setQueryData(queryKeys.admin.mailPlanes, savedServer);
      queryClient.setQueryData(queryKeys.mailPlanes, savedServer);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.mailPlanes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.mailPlanesHistory });
      void queryClient.invalidateQueries({ queryKey: queryKeys.mailPlanes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog });
      toast.success(labels.planesSaved);
    },
    onBaselineSynced: (latestDraft) => {
      const latestServer: MailPlanes = {
        version: latestDraft.version,
        domain_unit_cents: latestDraft.domain_unit_cents,
        domain_enabled: latestDraft.domain_enabled,
        advanced_enabled: latestDraft.advanced_enabled,
        domain_buy_min: parseWholeInt(latestDraft.domain_buy_min) ?? 1,
        domain_buy_max: parseWholeInt(latestDraft.domain_buy_max) ?? 20,
        domain_ttl_min_hours: parseWholeInt(latestDraft.domain_ttl_min_hours) ?? 0,
        domain_ttl_max_hours: parseWholeInt(latestDraft.domain_ttl_max_hours) ?? 72,
        advanced_buy_min: parseWholeInt(latestDraft.advanced_buy_min) ?? 1,
        advanced_buy_max: parseWholeInt(latestDraft.advanced_buy_max) ?? 20,
        families: latestDraft.families.map((row) => ({
          family: row.family,
          sell_enabled: row.family === PURCHASABLE_FAMILY ? row.sell_enabled : false,
          bind_enabled: row.bind_enabled,
          reclaim_hours: parseWholeInt(row.reclaim_hours) ?? 0,
        })),
      };
      queryClient.setQueryData(queryKeys.admin.mailPlanes, latestServer);
      queryClient.setQueryData(queryKeys.mailPlanes, latestServer);
      void queryClient.invalidateQueries({ queryKey: queryKeys.admin.mailPlanesHistory });
      void queryClient.invalidateQueries({ queryKey: queryKeys.advancedCatalog });
    },
    onError: (error) => {
      if (isVersionConflictError(error)) {
        toast.error(
          isZh
            ? '渠道配置已被其他会话更新，草稿已保留，请核对最新变更。'
            : 'Mail channel settings were updated elsewhere. Your draft is preserved; review the differences.'
        );
        return;
      }
      toast.error(
        queryErrorMessage(
          error,
          isZh
            ? '设置保存结果未确认，草稿已保留，请刷新状态后核对。'
            : 'Save unconfirmed. Your draft is retained. Refresh to verify.'
        )
      );
    },
  });

  const historyList = useQuery({
    queryKey: queryKeys.admin.mailPlanesHistory,
    queryFn: ({ signal }) =>
      api<{ items: ConfigHistorySummaryItem[] }>('/api/admin/mail-planes/history', { signal }),
    enabled: historyOpen,
    staleTime: 10_000,
  });

  const historyItems = useMemo(() => historyList.data?.items ?? [], [historyList.data]);

  useEffect(() => {
    if (!historyOpen) return;
    if (historyItems.length === 0) return;
    if (
      selectedHistoryVersion == null ||
      !historyItems.some((item) => item.version === selectedHistoryVersion)
    ) {
      setSelectedHistoryVersion(historyItems[0].version);
    }
  }, [historyItems, historyOpen, selectedHistoryVersion]);

  const historyDetail = useQuery({
    queryKey: queryKeys.admin.mailPlanesHistoryVersion(selectedHistoryVersion),
    queryFn: ({ signal }) =>
      api<ConfigHistoryDetailItem<MailPlanesSafeSnapshot>>(
        `/api/admin/mail-planes/history/${selectedHistoryVersion}`,
        { signal }
      ),
    enabled: historyOpen && selectedHistoryVersion != null,
    staleTime: 30_000,
  });

  const draft = settingsDraft.draft;
  const currentBaseline = settingsDraft.baseline;

  const updateTopField = <K extends keyof MailPlanesDraft>(key: K, value: MailPlanesDraft[K]) => {
    settingsDraft.clearFieldError(String(key));
    if (key === 'domain_buy_min' || key === 'domain_buy_max') {
      settingsDraft.clearFieldError('domain_buy_min');
      settingsDraft.clearFieldError('domain_buy_max');
    }
    if (key === 'domain_ttl_min_hours' || key === 'domain_ttl_max_hours') {
      settingsDraft.clearFieldError('domain_ttl_min_hours');
      settingsDraft.clearFieldError('domain_ttl_max_hours');
    }
    if (key === 'advanced_buy_min' || key === 'advanced_buy_max') {
      settingsDraft.clearFieldError('advanced_buy_min');
      settingsDraft.clearFieldError('advanced_buy_max');
    }
    settingsDraft.setDraft((current) => ({ ...current, [key]: value }));
  };

  const updateFamilyField = <K extends keyof MailPlanesFamilyDraft>(
    family: string,
    key: K,
    value: MailPlanesFamilyDraft[K]
  ) => {
    if (family === PURCHASABLE_FAMILY && (key === 'reclaim_hours' || key === 'sell_enabled')) {
      settingsDraft.clearFieldError('families.outlook.reclaim_hours');
    }
    settingsDraft.setDraft((current) => ({
      ...current,
      families: current.families.map((row) =>
        row.family === family ? { ...row, [key]: value } : row
      ),
    }));
  };

  const handleLoadHistoricalDraft = (snapshot: MailPlanesSafeSnapshot, fromVersion: number) => {
    const currentBase = settingsDraft.baseline;
    const nextDraft = currentBase ? toMailPlanesDraftFromSnapshot(snapshot, currentBase) : null;
    const matchesCurrent =
      currentBase != null &&
      nextDraft != null &&
      JSON.stringify(normalizeMailPlanesDraft(nextDraft)) ===
        JSON.stringify(normalizeMailPlanesDraft(currentBase));
    settingsDraft.loadHistoricalDraft(
      (base) => toMailPlanesDraftFromSnapshot(snapshot, base),
      fromVersion
    );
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

  const canSave =
    verified &&
    settingsDraft.isDirty &&
    !settingsDraft.isSaving &&
    !settingsDraft.conflict;

  const outlookDraft = draft?.families.find((row) => row.family === PURCHASABLE_FAMILY) ?? null;
  const hostedFamilies = (draft?.families ?? []).filter((row) => isHostedRemoteFamily(row.family));

  const actionControls = (
    <div className="flex flex-wrap items-center gap-2">
      {currentBaseline ? (
        <span className="mail-inline-chip tabular-nums" title={isZh ? '当前生效版本' : 'Current live version'}>
          v{currentBaseline.version}
        </span>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        leadingIcon={<History size={14} aria-hidden="true" />}
        data-mail-planes-history-btn="true"
        disabled={!currentBaseline}
        onClick={() => setHistoryOpen(true)}
      >
        {isZh ? '版本历史' : 'Version history'}
      </Button>
      {settingsDraft.isDirty ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={settingsDraft.isSaving}
          onClick={() => settingsDraft.resetDraft()}
        >
          {labels.discardDraft}
        </Button>
      ) : null}
      <Button
        type="button"
        variant={settingsDraft.isDirty ? 'primary' : 'secondary'}
        size={embedded ? 'sm' : 'md'}
        loading={settingsDraft.isSaving}
        disabled={!canSave}
        onClick={() => void settingsDraft.save()}
      >
        {labels.savePlanes}
      </Button>
    </div>
  );

  const body = (
    <div className="grid gap-4" id="supply-section-planes" data-onboarding-target="admin-mail-planes">
      {embedded ? (
        <div className="panel supply-section-card">
          <div className="supply-section-head">
            <div className="supply-section-title">
              <span className="supply-section-icon" aria-hidden="true">
                <SlidersHorizontal size={15} />
              </span>
              <h2>{text.page['admin-mail-planes']}</h2>
              <InfoTip wide text={labels.planeHint} />
            </div>
            <div className="supply-section-actions">{actionControls}</div>
          </div>
        </div>
      ) : null}

      {!verified ? (
        <div className="ops-supply-banner" role="alert">
          <span className="text-xs font-medium text-[var(--warn)]">
            {labels.settingsUnverified}
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={planes.isFetching}
            onClick={() => {
              void planes.refetch();
              void catalog.refetch();
            }}
          >
            {text.common.retry}
          </Button>
        </div>
      ) : null}

      {settingsDraft.conflict ? (
        <section
          ref={conflictPanelRef}
          className="panel grid gap-3 border-[var(--warn)] p-4"
          role="alert"
          data-settings-conflict-panel="true"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--warn)]" aria-hidden="true" />
              <div className="grid gap-1">
                <strong className="text-sm text-[var(--foreground)]">
                  {isZh
                    ? `配置冲突：线上已更新至 v${settingsDraft.conflict.currentVersion}`
                    : `Version conflict: live settings are now v${settingsDraft.conflict.currentVersion}`}
                </strong>
                <p className="m-0 text-xs text-[var(--muted)]">
                  {isZh
                    ? '以下字段与线上最新版本存在差异。您可以重载最新配置放弃草稿，或保留草稿并基于最新基线继续编辑。'
                    : 'These fields differ from the latest saved version. Reload latest to discard your draft, or rebase to keep editing on top of the latest version.'}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                leadingIcon={<RefreshCw size={13} aria-hidden="true" />}
                onClick={() => settingsDraft.adoptLatestAndReload()}
              >
                {isZh ? '重载最新配置' : 'Reload latest'}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => settingsDraft.rebaseOntoLatest()}
              >
                {isZh ? '基于最新基线继续编辑' : 'Rebase onto latest'}
              </Button>
            </div>
          </div>
          {settingsDraft.conflict.diffs.length > 0 ? (
            <div className="grid gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--panel-2)] p-3 text-xs">
              {settingsDraft.conflict.diffs.map((diff) => (
                <div
                  key={diff.field}
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-1.5 last:border-b-0 last:pb-0"
                >
                  <span className="font-medium text-[var(--foreground)]">
                    {formatMailPlaneFieldLabel(diff.field, isZh)}
                  </span>
                  <span className="font-mono text-[var(--muted)]">
                    {isZh ? '线上' : 'Latest'}: <b>{formatDiffValue(diff.latestValue, isZh)}</b>
                    {' · '}
                    {isZh ? '草稿' : 'Draft'}: <b>{formatDiffValue(diff.draftValue, isZh)}</b>
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {draft && currentBaseline ? (
        <>
          {/* Group 1: 域名邮箱供给 */}
          <section className="panel supply-section-card" id="mail-plane-group-domain">
            <div className="supply-section-head">
              <div className="supply-section-title">
                <span className="supply-section-icon" aria-hidden="true">
                  <Globe size={15} />
                </span>
                <h3>{isZh ? '域名邮箱供给' : 'Domain Mailbox Supply'}</h3>
              </div>
            </div>
            <div className="supply-section-body">
              <div
                className={`ops-plane-card ops-toggle-card ${draft.domain_enabled ? 'is-enabled' : ''} ${draft.domain_enabled !== currentBaseline.domain_enabled ? 'is-dirty' : ''}`}
              >
                <div className="ops-toggle-card-head">
                  <div className="ops-toggle-card-copy">
                    <div className="ops-toggle-card-title-row">
                      <strong>{labels.domainPlane}</strong>
                      {draft.domain_enabled !== currentBaseline.domain_enabled ? (
                        <span className="ops-draft-badge" role="status">
                          <span className="ops-draft-dot" aria-hidden="true" />
                          {labels.draftUnsaved}
                        </span>
                      ) : null}
                    </div>
                    <p className="ops-toggle-card-desc">{labels.domainPlaneDesc}</p>
                  </div>
                  <Switch
                    size="sm"
                    aria-label={labels.domainPlane}
                    checked={draft.domain_enabled}
                    disabled={settingsDraft.isSaving}
                    onCheckedChange={(checked) => updateTopField('domain_enabled', checked)}
                  />
                </div>
              </div>

              <div className="ops-limits-grid border-t border-[var(--border)] pt-3.5">
                {(
                  [
                    ['domain_buy_min', labels.domainBuyMin, 1],
                    ['domain_buy_max', labels.domainBuyMax, 1],
                    ['domain_ttl_min_hours', labels.domainTtlMin, 0],
                    ['domain_ttl_max_hours', labels.domainTtlMax, 0],
                  ] as const
                ).map(([key, label, min]) => {
                  const isChanged = draft[key] !== currentBaseline[key];
                  const fieldError = settingsDraft.fieldErrors[key];
                  return (
                    <label
                      key={key}
                      className={`ops-inline-metric-tile ${isChanged ? 'is-dirty' : ''}`}
                    >
                      <span className="ops-inline-metric-label">{label}</span>
                      <Input
                        data-settings-field={key}
                        aria-label={label}
                        className="ops-compact-number"
                        controlSize="sm"
                        type="number"
                        min={min}
                        step={1}
                        invalid={Boolean(fieldError)}
                        disabled={settingsDraft.isSaving}
                        value={draft[key]}
                        onChange={(event) => updateTopField(key, event.target.value)}
                      />
                      {fieldError ? (
                        <span role="alert" className="field-error">
                          {fieldError}
                        </span>
                      ) : null}
                    </label>
                  );
                })}
              </div>
            </div>
          </section>

          {/* Group 2: 站内高级邮箱供给（仅 Outlook 可供应） */}
          <section className="panel supply-section-card" id="mail-plane-group-advanced">
            <div className="supply-section-head">
              <div className="supply-section-title">
                <span className="supply-section-icon" aria-hidden="true">
                  <Inbox size={15} />
                </span>
                <h3>{isZh ? '站内高级邮箱供给' : 'Site Advanced Mailbox Supply'}</h3>
                <InfoTip wide text={labels.poolsDesc} />
              </div>
            </div>
            <div className="supply-section-body">
              <div
                className={`ops-plane-card ops-toggle-card ${draft.advanced_enabled ? 'is-enabled' : ''} ${draft.advanced_enabled !== currentBaseline.advanced_enabled ? 'is-dirty' : ''}`}
              >
                <div className="ops-toggle-card-head">
                  <div className="ops-toggle-card-copy">
                    <div className="ops-toggle-card-title-row">
                      <strong>{labels.advancedPlane}</strong>
                      {draft.advanced_enabled !== currentBaseline.advanced_enabled ? (
                        <span className="ops-draft-badge" role="status">
                          <span className="ops-draft-dot" aria-hidden="true" />
                          {labels.draftUnsaved}
                        </span>
                      ) : null}
                    </div>
                    <p className="ops-toggle-card-desc">
                      {verified
                        ? currentBaseline.advanced_enabled
                          ? labels.advancedOpen
                          : labels.advancedClosed
                        : null}{' '}
                      {labels.advancedPoolHint}
                    </p>
                  </div>
                  <Switch
                    size="sm"
                    aria-label={labels.advancedPlane}
                    checked={draft.advanced_enabled}
                    disabled={settingsDraft.isSaving}
                    onCheckedChange={(checked) => updateTopField('advanced_enabled', checked)}
                  />
                </div>
              </div>

              <div className="ops-supply-banner">
                <div className="ops-switch-copy" role="status">
                  {verified ? (
                    <strong>
                      {currentBaseline.advanced_enabled
                        ? labels.advancedOpen
                        : labels.advancedClosed}
                    </strong>
                  ) : null}
                  <span>
                    {planes.isFetching
                      ? labels.checkingSupply
                      : supplyStatus(
                          verified ? currentBaseline.advanced_enabled : undefined,
                          savedOutlook,
                          catalog,
                          labels,
                          isZh
                        )}
                  </span>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={planes.isFetching || catalog.isFetching}
                  disabled={settingsDraft.isSaving}
                  onClick={() => {
                    void planes.refetch();
                    void catalog.refetch();
                  }}
                >
                  {labels.refreshSupply}
                </Button>
              </div>

              <p className="m-0 text-xs text-[var(--muted)]" data-sell-selfbind-hint="true">
                {isZh
                  ? '提示：关闭售卖不等于禁止自绑；当前仅 Outlook 支持站内号池供给。'
                  : 'Note: Disabling sales does not disable self-binding. Only Outlook supports site pool supply.'}
              </p>

              {outlookDraft ? (
                <div
                  className={`ops-family-row supply-family-item is-core ${outlookDraft.sell_enabled ? 'is-enabled' : ''}`}
                  data-supply-family="outlook"
                >
                  <div className="supply-family-identity">
                    <div className="supply-family-copy">
                      <div className="supply-family-title-row">
                        <strong>{remoteFamilyLabel(PURCHASABLE_FAMILY, text)}</strong>
                        {(() => {
                          const baseOutlook = currentBaseline.families.find(
                            (f) => f.family === PURCHASABLE_FAMILY
                          );
                          const changed =
                            baseOutlook &&
                            (outlookDraft.sell_enabled !== baseOutlook.sell_enabled ||
                              outlookDraft.reclaim_hours !== baseOutlook.reclaim_hours);
                          return changed ? (
                            <span className="ops-draft-badge" role="status">
                              <span className="ops-draft-dot" aria-hidden="true" />
                              {labels.draftUnsaved}
                            </span>
                          ) : null;
                        })()}
                      </div>
                      <span className="supply-family-desc">{labels.saleAndBinding}</span>
                    </div>
                  </div>
                  <div className="supply-family-controls">
                    <label className="supply-family-switch">
                      <span className="supply-family-metric-label">
                        {isZh ? '号池开售' : 'Site pool'}
                      </span>
                      <Switch
                        size="sm"
                        aria-label={`Outlook ${labels.sellEnabled}`}
                        checked={outlookDraft.sell_enabled}
                        disabled={settingsDraft.isSaving}
                        onCheckedChange={(checked) =>
                          updateFamilyField(PURCHASABLE_FAMILY, 'sell_enabled', checked)
                        }
                      />
                    </label>
                    <label className="supply-family-metric">
                      <span className="supply-family-metric-label">
                        {isZh ? '固定租期' : 'Lease'}
                      </span>
                      <Input
                        data-settings-field="families.outlook.reclaim_hours"
                        aria-label={`Outlook ${labels.reclaimHours}`}
                        className="supply-family-number"
                        controlSize="sm"
                        type="number"
                        min={outlookDraft.sell_enabled ? 1 : 0}
                        step={1}
                        invalid={Boolean(settingsDraft.fieldErrors['families.outlook.reclaim_hours'])}
                        disabled={settingsDraft.isSaving}
                        value={outlookDraft.reclaim_hours}
                        onChange={(event) =>
                          updateFamilyField(PURCHASABLE_FAMILY, 'reclaim_hours', event.target.value)
                        }
                      />
                      <span className="supply-family-metric-unit">{isZh ? '小时' : 'h'}</span>
                    </label>
                  </div>
                </div>
              ) : null}

              {settingsDraft.fieldErrors['families.outlook.reclaim_hours'] ? (
                <p role="alert" className="field-error m-0">
                  {settingsDraft.fieldErrors['families.outlook.reclaim_hours']}
                </p>
              ) : null}

              <div className="supply-lease-bar">
                <div className="supply-lease-controls">
                  <strong>{isZh ? '每次租用数量' : 'Per lease request'}</strong>
                  {(
                    [
                      ['advanced_buy_min', isZh ? '最少' : 'Minimum'],
                      ['advanced_buy_max', isZh ? '最多' : 'Maximum'],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="inline-flex items-center gap-2">
                      <span>{label}</span>
                      <Input
                        data-settings-field={key}
                        aria-label={
                          key === 'advanced_buy_min'
                            ? isZh
                              ? '高级邮箱单次最少租用'
                              : 'Minimum lease quantity'
                            : isZh
                              ? '高级邮箱单次最多租用'
                              : 'Maximum lease quantity'
                        }
                        className="supply-family-number"
                        type="number"
                        controlSize="sm"
                        min={1}
                        step={1}
                        disabled={settingsDraft.isSaving}
                        invalid={Boolean(settingsDraft.fieldErrors[key])}
                        value={draft[key]}
                        onChange={(event) => updateTopField(key, event.target.value)}
                      />
                    </label>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    leadingIcon={<SlidersHorizontal size={13} aria-hidden="true" />}
                    disabled={settingsDraft.isSaving}
                    onClick={() => {
                      settingsDraft.clearFieldError('advanced_buy_min');
                      settingsDraft.clearFieldError('advanced_buy_max');
                      settingsDraft.setDraft((current) => ({
                        ...current,
                        advanced_buy_min: '1',
                        advanced_buy_max: '1',
                      }));
                    }}
                  >
                    {isZh ? '填入单只租用' : 'Fill single-mailbox limits'}
                  </Button>
                </div>
                {settingsDraft.fieldErrors.advanced_buy_min ||
                settingsDraft.fieldErrors.advanced_buy_max ? (
                  <p role="alert" className="field-error m-0">
                    {settingsDraft.fieldErrors.advanced_buy_min ??
                      settingsDraft.fieldErrors.advanced_buy_max}
                  </p>
                ) : null}
                <div className="supply-lease-meta">
                  <span>
                    {isZh
                      ? '按类型随机分配，到期自动收回，不续租。单次租金由站长在计费规则中设置。'
                      : 'Random assignment by type. Leases end without renewal. The site owner sets prices in Billing Rules.'}
                  </span>
                  {user && isSiteRoot(user) ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="text-[var(--accent)]"
                      data-pricing-link="/admin/billing/rules"
                      trailingIcon={<ArrowUpRight size={13} aria-hidden="true" />}
                      disabled={settingsDraft.isSaving}
                      onClick={() => navigatePath('/admin/billing/rules')}
                    >
                      {isZh ? '前往计费规则' : 'Go to billing rules'}
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          </section>

          {/* Group 3: 外部邮箱自绑通道（绝不向非 Outlook 暴露售卖/租期控件） */}
          <section className="panel supply-section-card" id="mail-plane-group-self-bind">
            <div className="supply-section-head">
              <div className="supply-section-title">
                <span className="supply-section-icon" aria-hidden="true">
                  <Link2 size={15} />
                </span>
                <h3>{isZh ? '外部邮箱自绑通道' : 'External Self-Binding Channels'}</h3>
              </div>
            </div>
            <div className="supply-section-body">
              <p className="m-0 text-xs text-[var(--muted)]">
                {isZh
                  ? '控制用户能否在外部账号页自助绑定外部邮箱；调整自绑开关不会改变 Outlook 站内号池的售卖状态或固定租期。'
                  : 'Control whether users can self-bind external accounts. Changing self-binding never alters Outlook pool sales or fixed lease duration.'}
              </p>
              <div className="supply-family-list">
                {hostedFamilies.map((row) => {
                  const name = remoteFamilyLabel(row.family, text);
                  const baseRow = currentBaseline.families.find((f) => f.family === row.family);
                  const isChanged = baseRow ? row.bind_enabled !== baseRow.bind_enabled : false;
                  return (
                    <div
                      key={row.family}
                      className={`ops-family-row supply-family-item is-core ${row.bind_enabled ? 'is-enabled' : ''} ${isChanged ? 'is-dirty' : ''}`}
                      data-self-bind-family={row.family}
                    >
                      <div className="supply-family-identity">
                        <div className="supply-family-copy">
                          <div className="supply-family-title-row">
                            <strong>{name}</strong>
                            {isChanged ? (
                              <span className="ops-draft-badge" role="status">
                                <span className="ops-draft-dot" aria-hidden="true" />
                                {labels.draftUnsaved}
                              </span>
                            ) : null}
                          </div>
                          <span className="supply-family-desc">
                            {row.family === PURCHASABLE_FAMILY
                              ? labels.saleAndBinding
                              : labels.bindingOnly}
                          </span>
                        </div>
                      </div>
                      <div className="supply-family-controls">
                        <label className="supply-family-switch">
                          <span className="supply-family-metric-label">
                            {isZh ? '外部自绑' : 'Self-bind'}
                          </span>
                          <Switch
                            size="sm"
                            aria-label={`${name} ${isZh ? '外部自绑' : 'Self-bind'}`}
                            checked={row.bind_enabled}
                            disabled={settingsDraft.isSaving}
                            onCheckedChange={(checked) =>
                              updateFamilyField(row.family, 'bind_enabled', checked)
                            }
                          />
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          <SettingsSaveBar
            isDirty={settingsDraft.isDirty}
            isSaving={settingsDraft.isSaving}
            restoredFromVersion={settingsDraft.restoredFromVersion}
            conflictVersion={settingsDraft.conflict?.currentVersion ?? null}
            saveError={settingsDraft.saveError}
            saveLabel={labels.savePlanes}
            discardLabel={labels.discardDraft}
            saveDisabled={!verified}
            onDiscard={() => settingsDraft.resetDraft()}
            onSave={() => void settingsDraft.save()}
            onReloadLatest={() => settingsDraft.adoptLatestAndReload()}
            onRebaseLatest={() => settingsDraft.rebaseOntoLatest()}
            onReviewConflict={scrollToConflictPanel}
          />

          <ConfigHistoryDrawer<MailPlanesSafeSnapshot>
            open={historyOpen}
            scope="mail_planes"
            title={isZh ? '邮件渠道版本历史' : 'Mail channel version history'}
            currentVersion={currentBaseline.version}
            isDirty={settingsDraft.isDirty}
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
            formatFieldLabel={(field) => formatMailPlaneFieldLabel(field, isZh)}
            formatFieldValue={(_field, value) => formatDiffValue(value, isZh)}
            onLoadDraft={handleLoadHistoricalDraft}
            onClose={() => setHistoryOpen(false)}
          />
        </>
      ) : null}
    </div>
  );

  if (embedded) return body;

  return (
    <AdminPageFrame
      title={text.page['admin-mail-planes']}
      description={labels.planeHint}
      isLoading={planes.isLoading}
      error={!planes.isLoading && !completeData ? new Error(labels.settingsUnverified) : null}
      onRetry={() => planes.refetch()}
      actions={actionControls}
    >
      {body}
    </AdminPageFrame>
  );
}

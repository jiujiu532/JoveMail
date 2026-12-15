import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Award,
  Code2,
  Plus,
  ReceiptText,
  RefreshCw,
  Save,
  Search,
  SearchX,
  SlidersHorizontal,
  Trash2,
  Unlock,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  ConfirmModal,
  DataTable,
  IconButton,
  InfoTip,
  PaginationControls,
  SegmentedTabs,
  SelectDropdown
} from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import {
  fetchDonateRewardSettings,
  listAdminDonateLedgers,
  saveDonateRewardSettings,
  unblockDonateUser
} from '../../donate/api';
import type { DonateStage } from '../../donate/types';
import '../../../styles/automation.css';
import '../../../styles/console-hub.css';
import '../../../styles/admin.css';
import '../../../styles/admin-rewards.css';

const PAGE_SIZE = 20;
const STAGES: DonateStage[] = ['junior', 'middle', 'senior'];
type RewardsTab = 'config' | 'ledgers';
type StatusFilter = 'all' | 'active' | 'exited_mx' | 'exited_admin' | 'exited_user';
type EditorMode = 'visual' | 'json';
type TierTheme = 'bronze' | 'silver' | 'gold';

type PrizeItem = {
  id: string;
  kind: string;
  weight: number;
  label?: string;
};

type StageConfig = {
  style?: { theme?: string; label?: string };
  promote_after_days?: number;
  draw_every_days?: number;
  prizes?: PrizeItem[];
  [key: string]: unknown;
};

type MachineConfig = Record<string, StageConfig>;

function tryParseMachine(raw: string): MachineConfig | null {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as MachineConfig;
  } catch {
    return null;
  }
}

function defaultStageTheme(stage: DonateStage): TierTheme {
  if (stage === 'senior') return 'gold';
  if (stage === 'middle') return 'silver';
  return 'bronze';
}

function resolveStageTheme(stage: DonateStage, rawTheme?: string): TierTheme {
  if (rawTheme === 'bronze' || rawTheme === 'silver' || rawTheme === 'gold') {
    return rawTheme;
  }
  return defaultStageTheme(stage);
}

function calcTotalWeight(prizes: PrizeItem[]): number {
  return prizes.reduce((sum, item) => sum + Math.max(0, Number(item.weight) || 0), 0);
}

export function AdminDomainRewardsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = useState<RewardsTab>('config');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [minStay, setMinStay] = useState('7');
  const [exitLimit, setExitLimit] = useState('3');
  const [machineJSON, setMachineJSON] = useState('');
  const [editorMode, setEditorMode] = useState<EditorMode>('visual');
  const [activeStage, setActiveStage] = useState<DonateStage>('junior');
  const [settingsHydrated, setSettingsHydrated] = useState(false);
  const [unblockId, setUnblockId] = useState('');
  const [pendingUnblockId, setPendingUnblockId] = useState<number | null>(null);

  const settings = useQuery({
    queryKey: queryKeys.admin.donateSettings,
    queryFn: fetchDonateRewardSettings,
    staleTime: 30_000
  });

  const ledgers = useQuery({
    queryKey: queryKeys.admin.donateLedgers(status, q, page, PAGE_SIZE),
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), per_page: String(PAGE_SIZE) });
      if (status !== 'all') params.set('status', status);
      if (q.trim()) params.set('q', q.trim());
      return listAdminDonateLedgers(params);
    }
  });

  useEffect(() => {
    if (!settings.data || settingsHydrated) return;
    setMinStay(String(settings.data.min_stay_days));
    setExitLimit(String(settings.data.exit_limit));
    setMachineJSON(settings.data.machine_json);
    setSettingsHydrated(true);
  }, [settings.data, settingsHydrated]);

  const parsedMachine = useMemo(() => tryParseMachine(machineJSON), [machineJSON]);

  const updateMachine = (updater: (current: MachineConfig) => MachineConfig) => {
    const base = parsedMachine ?? {};
    const next = updater(structuredClone(base));
    setMachineJSON(JSON.stringify(next, null, 2));
  };

  const updateStage = (stage: DonateStage, updater: (cfg: StageConfig) => StageConfig) => {
    updateMachine((current) => ({
      ...current,
      [stage]: updater(current[stage] ?? {})
    }));
  };

  const save = useMutation({
    mutationFn: () => saveDonateRewardSettings({
      min_stay_days: Number(minStay),
      exit_limit: Number(exitLimit),
      machine_json: machineJSON
    }),
    onSuccess: () => {
      toast.success(text.adminDomainRewards.saved);
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateSettings });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error))
  });

  const unblock = useMutation({
    mutationFn: (id: number) => unblockDonateUser(id),
    onSuccess: () => {
      toast.success(text.adminDomainRewards.unblocked);
      setPendingUnblockId(null);
      setUnblockId('');
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateLedgersRoot });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error))
  });

  const stageLabel = (value: string) => {
    if (value === 'middle') return text.donate.stageMiddle;
    if (value === 'senior') return text.donate.stageSenior;
    if (value === 'junior') return text.donate.stageJunior;
    return value || '-';
  };

  const tierLabel = (theme: TierTheme) => {
    if (theme === 'gold') return text.donate.tierGold;
    if (theme === 'silver') return text.donate.tierSilver;
    return text.donate.tierBronze;
  };

  const statusBadge = (value: string) => {
    if (value === 'active') return <span className="status-pill status-ok">{text.adminDomainRewards.statusActive}</span>;
    if (value === 'exited_mx') return <span className="status-pill status-bad">{text.adminDomainRewards.statusMx}</span>;
    if (value === 'exited_admin') return <span className="status-pill status-warn">{text.adminDomainRewards.statusAdmin}</span>;
    if (value === 'exited_user') return <span className="status-pill">{text.adminDomainRewards.statusUser}</span>;
    return <span className="status-pill">{value}</span>;
  };

  const themeOptions = [
    { value: 'bronze', label: text.donate.tierBronze },
    { value: 'silver', label: text.donate.tierSilver },
    { value: 'gold', label: text.donate.tierGold }
  ];

  const columns: DataTableColumn[] = [
    { key: 'user', header: text.adminDomainRewards.colUser, width: '6.5rem' },
    { key: 'domain', header: text.adminDomainRewards.colDomain, minWidth: '12rem' },
    { key: 'stage', header: text.adminDomainRewards.colStage, width: '6.5rem' },
    { key: 'days', header: text.adminDomainRewards.colDays, align: 'right', width: '5.5rem' },
    { key: 'draws', header: text.adminDomainRewards.colDraws, align: 'right', width: '5.5rem' },
    { key: 'status', header: text.adminDomainRewards.colStatus, width: '8rem' },
    { key: 'actions', role: 'actions', header: text.adminDomainRewards.colAction, align: 'right', width: '7rem' }
  ];

  const rows: DataTableRow[] = (ledgers.data?.items || []).map((row) => ({
    key: row.id,
    cells: [
      <span key="user" className="font-mono text-xs">#{row.user_id}</span>,
      <span key="domain" className="font-medium">{row.domain}</span>,
      <span key="stage" className="mail-inline-chip">{stageLabel(row.stage)}</span>,
      <span key="days" className="tabular-nums">{row.growth_days}</span>,
      <span key="draws" className="tabular-nums">{row.draws_available}</span>,
      <span key="status">{statusBadge(row.status)}</span>,
      row.status === 'exited_mx' ? (
        <button
          key="unblock"
          type="button"
          className="btn-ghost"
          onClick={() => setPendingUnblockId(row.user_id)}
        >
          <Unlock size={13} aria-hidden="true" />
          {text.adminDomainRewards.unblock}
        </button>
      ) : (
        <span key="none" className="text-xs text-[var(--muted)]">—</span>
      )
    ]
  }));

  const onSave = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };

  const triggerManualUnblock = () => {
    const id = Number(unblockId);
    if (id > 0) setPendingUnblockId(id);
  };

  // 当前激活阶段配置与实时权重汇总
  const activeStageCfg: StageConfig = parsedMachine?.[activeStage] ?? {};
  const activeStageTheme = resolveStageTheme(activeStage, activeStageCfg.style?.theme);
  const activePrizes = Array.isArray(activeStageCfg.prizes) ? activeStageCfg.prizes : [];
  const activeTotalWeight = calcTotalWeight(activePrizes);

  const totalConfiguredPrizes = parsedMachine
    ? STAGES.reduce((acc, stage) => {
        const list = parsedMachine[stage]?.prizes;
        return acc + (Array.isArray(list) ? list.length : 0);
      }, 0)
    : 0;

  const totalLedgers = ledgers.data?.total ?? ledgers.data?.items.length ?? 0;
  const hasActiveLedgerFilter = status !== 'all' || Boolean(q.trim());
  const resetLedgerFilter = () => {
    setStatus('all');
    setQ('');
    setPage(1);
  };

  return (
    <div className="admin-page grid gap-4 rewards-page">
      {/* 与管理后台 Hub 对齐的双 Tab 顶栏 */}
      <header className="rewards-hub-bar">
        <div className="rewards-hub-title">
          <h1>
            <span className="console-hub-title-icon" aria-hidden="true">
              <Award size={17} />
            </span>
            <span>{text.page['admin-domain-rewards']}</span>
          </h1>
        </div>
        <div className="rewards-hub-tabs">
          <SegmentedTabs
            size="lg"
            value={activeTab}
            ariaLabel={text.page['admin-domain-rewards']}
            items={[
              {
                value: 'config',
                label: text.adminDomainRewards.settings,
                icon: <SlidersHorizontal size={15} aria-hidden="true" />
              },
              {
                value: 'ledgers',
                label: text.adminDomainRewards.ledgers,
                icon: <ReceiptText size={15} aria-hidden="true" />
              }
            ]}
            onValueChange={(value) => setActiveTab(value as RewardsTab)}
          />
        </div>
      </header>

      {activeTab === 'config' ? (
        <div className="rewards-config-stack">
          <div
            className="console-list-toolbar rewards-config-toolbar"
            role="toolbar"
            aria-label={text.adminDomainRewards.settings}
          >
            <div className="console-list-toolbar-row">
              <div className="console-list-toolbar-left">
                <SegmentedTabs
                  size="sm"
                  value={editorMode}
                  ariaLabel={text.adminDomainRewards.machineJson}
                  items={[
                    {
                      value: 'visual',
                      label: text.adminDomainRewards.visualEditor,
                      icon: <SlidersHorizontal size={13} aria-hidden="true" />
                    },
                    {
                      value: 'json',
                      label: text.adminDomainRewards.jsonEditor,
                      icon: <Code2 size={13} aria-hidden="true" />
                    }
                  ]}
                  onValueChange={(value) => {
                    if (value === 'visual' && !parsedMachine) {
                      toast.error(text.adminDomainRewards.jsonInvalid);
                      return;
                    }
                    setEditorMode(value as EditorMode);
                  }}
                />
                <span className="admin-toolbar-stat-chip">
                  {editorMode === 'visual' && parsedMachine
                    ? (isZh ? `${STAGES.length} 个阶段 · ${totalConfiguredPrizes} 项奖品` : `${STAGES.length} stages · ${totalConfiguredPrizes} prizes`)
                    : text.adminDomainRewards.jsonEditor}
                </span>
              </div>
              <div className="console-list-toolbar-right">
                <InfoTip wide text={text.adminDomainRewards.desc} />
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  leadingIcon={<Save size={14} aria-hidden="true" />}
                  loading={save.isPending}
                  onClick={() => save.mutate()}
                >
                  {text.adminDomainRewards.save}
                </Button>
              </div>
            </div>
          </div>

          {/* 规则与奖池配置区 */}
          <section className="panel rewards-config-panel">
            <form id="rewards-settings-form" className="rewards-config-form" onSubmit={onSave}>
          {/* 第一层：全局准入与风控规则条 */}
          <div className="rewards-rules-grid">
            <label className="rewards-rule-card">
              <span className="rewards-rule-copy">
                <span className="rewards-rule-label">{text.adminDomainRewards.minStay}</span>
                <span className="rewards-rule-desc">
                  {text.donate.minStay.replace('{days}', minStay || '0')}
                </span>
              </span>
              <span className="rewards-unit-field">
                <Input
                  controlSize="sm"
                  className="rewards-number-input"
                  type="number"
                  min={1}
                  value={minStay}
                  onChange={(event) => setMinStay(event.target.value)}
                />
                <span className="rewards-unit-badge" aria-hidden="true">d</span>
              </span>
            </label>

            <label className="rewards-rule-card">
              <span className="rewards-rule-copy">
                <span className="rewards-rule-label">{text.adminDomainRewards.exitLimit}</span>
                <span className="rewards-rule-desc">{text.donate.blockedHint}</span>
              </span>
              <span className="rewards-unit-field">
                <Input
                  controlSize="sm"
                  className="rewards-number-input"
                  type="number"
                  min={1}
                  value={exitLimit}
                  onChange={(event) => setExitLimit(event.target.value)}
                />
                <span className="rewards-unit-badge" aria-hidden="true">{isZh ? '次' : '×'}</span>
              </span>
            </label>
          </div>

          {/* 第二层：三阶段分段工作台 / 高级 JSON */}
          {editorMode === 'visual' && parsedMachine ? (
            <div className="rewards-stage-workbench">
              <div
                className="rewards-stage-tabs"
                role="tablist"
                aria-label={text.adminDomainRewards.colStage}
              >
                {STAGES.map((stage) => {
                  const cfg = parsedMachine[stage] ?? {};
                  const prizes = Array.isArray(cfg.prizes) ? cfg.prizes : [];
                  const totalWeight = calcTotalWeight(prizes);
                  const theme = resolveStageTheme(stage, cfg.style?.theme);
                  const promoteDays = cfg.promote_after_days ?? 0;
                  const drawDays = cfg.draw_every_days ?? 7;
                  const customLabel = cfg.style?.label?.trim();
                  const baseName = stageLabel(stage);
                  const isActive = activeStage === stage;

                  return (
                    <button
                      key={stage}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      data-active={isActive ? 'true' : undefined}
                      className={`rewards-stage-tab rewards-tier-${theme}`}
                      onClick={() => setActiveStage(stage)}
                    >
                      <span className="rewards-stage-tab-top">
                        <span className="rewards-stage-tab-heading">
                          <span className="rewards-tier-dot" aria-hidden="true" />
                          <span className="rewards-stage-tab-name">{baseName}</span>
                          {customLabel && customLabel !== baseName ? (
                            <span className="rewards-stage-tab-alias">· {customLabel}</span>
                          ) : null}
                        </span>
                        <span className="rewards-weight-chip">Σ {totalWeight}</span>
                      </span>
                      <span className="rewards-stage-tab-summary">
                        {isZh
                          ? `晋级 ${promoteDays}d · 周期 ${drawDays}d · ${prizes.length} 项奖品`
                          : `Promote ${promoteDays}d · Cycle ${drawDays}d · ${prizes.length} prizes`}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div
                className={`rewards-stage-panel rewards-tier-${activeStageTheme}`}
                role="tabpanel"
                aria-label={stageLabel(activeStage)}
              >
                {/* 阶段基础属性（4 列整齐网格） */}
                <div className="rewards-stage-meta-section">
                  <div className="rewards-stage-meta-head">
                    <span className="rewards-stage-active-badge">
                      <span className="rewards-tier-dot" aria-hidden="true" />
                      <span>{stageLabel(activeStage)}</span>
                    </span>
                    <span className="rewards-stage-tier-pill">{tierLabel(activeStageTheme)}</span>
                  </div>

                  <div className="rewards-stage-meta-grid">
                    <label className="ops-field rewards-meta-field">
                      <span className="ops-field-label">{text.adminDomainRewards.stageTheme}</span>
                      <SelectDropdown
                        size="sm"
                        ariaLabel={text.adminDomainRewards.stageTheme}
                        value={activeStageTheme}
                        options={themeOptions}
                        onChange={(value) => updateStage(activeStage, (prev) => ({
                          ...prev,
                          style: { ...prev.style, theme: value }
                        }))}
                      />
                    </label>

                    <label className="ops-field rewards-meta-field">
                      <span className="ops-field-label">{text.adminDomainRewards.stageLabel}</span>
                      <Input
                        controlSize="sm"
                        value={activeStageCfg.style?.label ?? ''}
                        onChange={(event) => updateStage(activeStage, (prev) => ({
                          ...prev,
                          style: { ...prev.style, label: event.target.value }
                        }))}
                      />
                    </label>

                    <label className="ops-field rewards-meta-field">
                      <span className="ops-field-label">{text.adminDomainRewards.promoteAfterDays}</span>
                      <Input
                        controlSize="sm"
                        className="rewards-mono-input"
                        type="number"
                        min={0}
                        value={String(activeStageCfg.promote_after_days ?? 0)}
                        onChange={(event) => updateStage(activeStage, (prev) => ({
                          ...prev,
                          promote_after_days: Math.max(0, Number(event.target.value) || 0)
                        }))}
                      />
                    </label>

                    <label className="ops-field rewards-meta-field">
                      <span className="ops-field-label">{text.adminDomainRewards.drawEveryDays}</span>
                      <Input
                        controlSize="sm"
                        className="rewards-mono-input"
                        type="number"
                        min={1}
                        value={String(activeStageCfg.draw_every_days ?? 7)}
                        onChange={(event) => updateStage(activeStage, (prev) => ({
                          ...prev,
                          draw_every_days: Math.max(1, Number(event.target.value) || 1)
                        }))}
                      />
                    </label>
                  </div>
                </div>

                {/* 奖品概率表（明确列头 + 实时概率换算） */}
                <div className="rewards-prize-section">
                  <div className="rewards-prize-head">
                    <div className="rewards-prize-head-left">
                      <h3 className="rewards-prize-title">{text.adminDomainRewards.prizes}</h3>
                      <span
                        className="rewards-total-weight-pill"
                        data-warn={activePrizes.length > 0 && activeTotalWeight === 0 ? 'true' : undefined}
                      >
                        Σ {activeTotalWeight}
                      </span>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      leadingIcon={<Plus size={13} aria-hidden="true" />}
                      onClick={() => updateStage(activeStage, (prev) => ({
                        ...prev,
                        prizes: [
                          ...(Array.isArray(prev.prizes) ? prev.prizes : []),
                          { id: `prize_${Date.now().toString(36)}`, kind: 'empty', label: '', weight: 1 }
                        ]
                      }))}
                    >
                      {text.adminDomainRewards.addPrize}
                    </Button>
                  </div>

                  {activePrizes.length > 0 ? (
                    <div className="rewards-prize-table">
                      <div className="rewards-prize-grid rewards-prize-header" role="row">
                        <span role="columnheader">{text.adminDomainRewards.prizeId}</span>
                        <span role="columnheader">{text.adminDomainRewards.prizeKind}</span>
                        <span role="columnheader">{text.adminDomainRewards.prizeLabel}</span>
                        <span role="columnheader" className="rewards-col-right">{text.adminDomainRewards.prizeWeight}</span>
                        <span role="columnheader" className="rewards-col-right">{isZh ? '概率' : 'Chance'}</span>
                        <span role="columnheader" className="rewards-col-right">{text.adminDomainRewards.colAction}</span>
                      </div>

                      {activePrizes.map((prize, index) => {
                        const weight = Math.max(0, Number(prize.weight) || 0);
                        const probability = activeTotalWeight > 0 ? (weight / activeTotalWeight) * 100 : 0;

                        return (
                          <div key={`${activeStage}-${index}`} className="rewards-prize-grid rewards-prize-row" role="row">
                            <Input
                              controlSize="sm"
                              className="rewards-mono-input"
                              aria-label={text.adminDomainRewards.prizeId}
                              placeholder={text.adminDomainRewards.prizeId}
                              value={prize.id || ''}
                              onChange={(event) => updateStage(activeStage, (prev) => {
                                const list = [...(prev.prizes ?? [])];
                                list[index] = { ...list[index], id: event.target.value };
                                return { ...prev, prizes: list };
                              })}
                            />
                            <Input
                              controlSize="sm"
                              className="rewards-mono-input"
                              aria-label={text.adminDomainRewards.prizeKind}
                              placeholder={text.adminDomainRewards.prizeKind}
                              value={prize.kind || ''}
                              onChange={(event) => updateStage(activeStage, (prev) => {
                                const list = [...(prev.prizes ?? [])];
                                list[index] = { ...list[index], kind: event.target.value };
                                return { ...prev, prizes: list };
                              })}
                            />
                            <Input
                              controlSize="sm"
                              aria-label={text.adminDomainRewards.prizeLabel}
                              placeholder={text.adminDomainRewards.prizeLabel}
                              value={prize.label ?? ''}
                              onChange={(event) => updateStage(activeStage, (prev) => {
                                const list = [...(prev.prizes ?? [])];
                                list[index] = { ...list[index], label: event.target.value };
                                return { ...prev, prizes: list };
                              })}
                            />
                            <Input
                              controlSize="sm"
                              className="rewards-mono-input rewards-prize-weight-input"
                              type="number"
                              min={0}
                              aria-label={text.adminDomainRewards.prizeWeight}
                              placeholder={text.adminDomainRewards.prizeWeight}
                              value={String(prize.weight ?? 0)}
                              onChange={(event) => updateStage(activeStage, (prev) => {
                                const list = [...(prev.prizes ?? [])];
                                list[index] = { ...list[index], weight: Math.max(0, Number(event.target.value) || 0) };
                                return { ...prev, prizes: list };
                              })}
                            />
                            <div className="rewards-prob-cell" aria-label={isZh ? '概率' : 'Chance'}>
                              <span
                                className="rewards-prob-value"
                                data-zero={probability === 0 ? 'true' : undefined}
                              >
                                {probability.toFixed(1)}%
                              </span>
                              <span className="rewards-prob-track" aria-hidden="true">
                                <span
                                  className="rewards-prob-fill"
                                  style={{ width: `${Math.min(100, probability)}%` }}
                                />
                              </span>
                            </div>
                            <button
                              type="button"
                              className="rewards-delete-btn"
                              aria-label={text.common.delete}
                              title={text.common.delete}
                              onClick={() => updateStage(activeStage, (prev) => ({
                                ...prev,
                                prizes: (prev.prizes ?? []).filter((_, i) => i !== index)
                              }))}
                            >
                              <Trash2 size={14} aria-hidden="true" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="rewards-prize-empty">
                      {isZh ? '当前阶段暂无奖品，点击右上角「新增奖品」添加。' : 'No prizes in this stage yet. Click Add prize to create one.'}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="rewards-json-panel">
              <div className="rewards-json-head">
                <label htmlFor="rewards-machine-json" className="ops-field-label">
                  {text.adminDomainRewards.machineJson}
                </label>
                {machineJSON.trim() ? (
                  <span className="rewards-json-status" data-invalid={!parsedMachine ? 'true' : undefined}>
                    {parsedMachine ? 'JSON OK' : 'JSON ERR'}
                  </span>
                ) : null}
              </div>
              <textarea
                id="rewards-machine-json"
                className="input-textarea rewards-json-textarea"
                rows={12}
                value={machineJSON}
                onChange={(event) => setMachineJSON(event.target.value)}
                aria-invalid={!parsedMachine && Boolean(machineJSON.trim())}
                spellCheck={false}
              />
              {!parsedMachine && machineJSON.trim() ? (
                <p className="rewards-json-error" role="alert">{text.adminDomainRewards.jsonInvalid}</p>
              ) : null}
            </div>
          )}
            </form>
          </section>
        </div>
      ) : (
        <div className="admin-ledger-stack">
          <div className="console-list-toolbar" role="toolbar" aria-label={text.adminDomainRewards.ledgers}>
            <div className="console-list-toolbar-row rewards-ledger-toolbar-row">
              <div className="console-list-toolbar-left">
                <label className="table-toolbar-search console-list-toolbar-search">
                  <Search size={15} className="table-toolbar-search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    value={q}
                    onChange={(event) => {
                      setQ(event.target.value);
                      setPage(1);
                    }}
                    placeholder={text.adminSiteDomains.search}
                    aria-label={text.adminSiteDomains.search}
                  />
                  {q ? (
                    <button
                      type="button"
                      className="table-toolbar-search-clear"
                      onClick={() => {
                        setQ('');
                        setPage(1);
                      }}
                      aria-label={text.common.clear}
                      title={text.common.clear}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  ) : null}
                </label>
                <SegmentedTabs
                  value={status}
                  items={[
                    { value: 'all', label: text.adminDomainRewards.statusAll },
                    { value: 'active', label: text.adminDomainRewards.statusActive },
                    { value: 'exited_mx', label: text.adminDomainRewards.statusMx },
                    { value: 'exited_admin', label: text.adminDomainRewards.statusAdmin },
                    { value: 'exited_user', label: text.adminDomainRewards.statusUser }
                  ]}
                  onValueChange={(value) => {
                    setStatus(value as StatusFilter);
                    setPage(1);
                  }}
                  ariaLabel={text.adminDomainRewards.colStatus}
                  size="sm"
                />
              </div>
              <div className="console-list-toolbar-right">
                <div className="console-list-toolbar-utils">
                  <span className="admin-toolbar-stat-chip">
                    {isZh ? `共 ${totalLedgers} 条账本` : `${totalLedgers} ledgers`}
                  </span>
                  <InfoTip wide text={text.adminDomainRewards.unblockHint} />
                  <IconButton
                    title={text.common.refresh}
                    onClick={() => ledgers.refetch()}
                    disabled={ledgers.isFetching}
                    className={ledgers.isFetching ? 'is-pending' : ''}
                  >
                    <RefreshCw size={15} />
                  </IconButton>
                </div>
              </div>
            </div>

            <div className="toolbar-selection-row rewards-unblock-row">
              <div className="toolbar-selection-left rewards-unblock-controls">
                <label htmlFor="rewards-unblock-uid" className="rewards-unblock-label">
                  {text.adminDomainRewards.unblockSection}
                </label>
                <Input
                  id="rewards-unblock-uid"
                  controlSize="sm"
                  className="rewards-unblock-input"
                  placeholder={text.adminDomainRewards.userId}
                  value={unblockId}
                  onChange={(event) => setUnblockId(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      triggerManualUnblock();
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  leadingIcon={<Unlock size={13} aria-hidden="true" />}
                  disabled={!(Number(unblockId) > 0)}
                  onClick={triggerManualUnblock}
                >
                  {text.adminDomainRewards.unblock}
                </Button>
              </div>
              <div className="toolbar-selection-right">
                <span className="rewards-unblock-hint">{text.adminDomainRewards.unblockHint}</span>
              </div>
            </div>
          </div>

          <div className="console-list-table-box">
            <DataTable
              ariaLabel={text.adminDomainRewards.ledgers}
              density="compact"
              emptyLabel={text.adminDomainRewards.empty}
              emptyTone={hasActiveLedgerFilter ? 'neutral' : 'accent'}
              emptyIcon={hasActiveLedgerFilter ? <SearchX size={18} strokeWidth={1.65} /> : <Award size={18} strokeWidth={1.65} />}
              emptyDescription={
                hasActiveLedgerFilter
                  ? (isZh ? '当前搜索或状态筛选下没有匹配的奖励账本。' : 'No reward ledgers match the current search or status filter.')
                  : text.adminDomainRewards.desc
              }
              emptyAction={
                hasActiveLedgerFilter ? (
                  <button className="btn-ghost" type="button" onClick={resetLedgerFilter}>
                    {text.common.reset}
                  </button>
                ) : undefined
              }
              loading={ledgers.isLoading}
              loadingLabel={text.common.loading}
              error={ledgers.isError}
              errorLabel={text.adminDomainRewards.empty}
              retryLabel={text.common.retry}
              onRetry={() => ledgers.refetch()}
              retryPending={ledgers.isFetching}
              columns={columns}
              rows={rows}
            />
          </div>

          <div className="console-list-pager-bar">
            <PaginationControls
              page={ledgers.data?.page || page}
              totalPages={ledgers.data?.total_pages || 1}
              totalItems={ledgers.data?.total}
              onPageChange={setPage}
            />
          </div>
        </div>
      )}

      <ConfirmModal
        open={pendingUnblockId != null}
        title={text.adminDomainRewards.unblockTitle}
        description={
          pendingUnblockId != null
            ? text.adminDomainRewards.unblockUserConfirm.replace('{id}', String(pendingUnblockId))
            : text.adminDomainRewards.unblockDesc
        }
        confirmText={text.adminDomainRewards.unblock}
        cancelText={text.common.cancel}
        confirmLoading={unblock.isPending}
        onConfirm={() => {
          if (pendingUnblockId != null && pendingUnblockId > 0) unblock.mutate(pendingUnblockId);
        }}
        onCancel={() => setPendingUnblockId(null)}
      />
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RefreshCw, Search, Trash2, Unlock } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, DataTable, DataTableToolbar, PaginationControls, SegmentedTabs, SelectDropdown } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { Button, Input } from '../../../components/ui';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import {
  fetchDonateRewardSettings,
  listAdminDonateLedgers,
  saveDonateRewardSettings,
  unblockDonateUser
} from '../../donate/api';
import type { DonateStage } from '../../donate/types';
import { AdminPageFrame } from '../components/AdminPageFrame';

const PAGE_SIZE = 20;
const STAGES: DonateStage[] = ['junior', 'middle', 'senior'];
type StatusFilter = 'all' | 'active' | 'exited_mx' | 'exited_admin' | 'exited_user';
type EditorMode = 'visual' | 'json';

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

export function AdminDomainRewardsPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<StatusFilter>('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [minStay, setMinStay] = useState('7');
  const [exitLimit, setExitLimit] = useState('3');
  const [machineJSON, setMachineJSON] = useState('');
  const [editorMode, setEditorMode] = useState<EditorMode>('visual');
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

  return (
    <AdminPageFrame
      title={text.page['admin-domain-rewards']}
      description={text.adminDomainRewards.desc}
      actions={(
        <button className="btn-secondary" onClick={() => ledgers.refetch()} disabled={ledgers.isFetching} aria-label={text.common.refresh}>
          <RefreshCw size={16} className={ledgers.isFetching ? 'animate-spin' : ''} aria-hidden="true" />
          {text.common.refresh}
        </button>
      )}
    >
      <section className="panel grid gap-4 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
          <h2 className="text-sm font-semibold">{text.adminDomainRewards.settings}</h2>
          <SegmentedTabs
            size="sm"
            value={editorMode}
            ariaLabel={text.adminDomainRewards.machineJson}
            items={[
              { value: 'visual', label: text.adminDomainRewards.visualEditor },
              { value: 'json', label: text.adminDomainRewards.jsonEditor }
            ]}
            onValueChange={(value) => {
              if (value === 'visual' && !parsedMachine) {
                toast.error(text.adminDomainRewards.jsonInvalid);
                return;
              }
              setEditorMode(value as EditorMode);
            }}
          />
        </div>

        <form className="grid gap-4" onSubmit={onSave}>
          <div className="ops-form-grid ops-form-grid-2">
            <label className="ops-field">
              <span className="ops-field-label">{text.adminDomainRewards.minStay}</span>
              <Input
                controlSize="sm"
                className="ops-compact-number"
                type="number"
                min={1}
                value={minStay}
                onChange={(event) => setMinStay(event.target.value)}
              />
            </label>
            <label className="ops-field">
              <span className="ops-field-label">{text.adminDomainRewards.exitLimit}</span>
              <Input
                controlSize="sm"
                className="ops-compact-number"
                type="number"
                min={1}
                value={exitLimit}
                onChange={(event) => setExitLimit(event.target.value)}
              />
            </label>
          </div>

          {editorMode === 'visual' && parsedMachine ? (
            <div className="ops-stage-grid">
              {STAGES.map((stage) => {
                const cfg = parsedMachine[stage] ?? {};
                const prizes = Array.isArray(cfg.prizes) ? cfg.prizes : [];
                return (
                  <div key={stage} className="ops-stage-card">
                    <div className="ops-stage-card-head">
                      <strong className="text-sm font-semibold">{stageLabel(stage)}</strong>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        leadingIcon={<Plus size={13} />}
                        onClick={() => updateStage(stage, (prev) => ({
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
                    <div className="ops-stage-meta-grid">
                      <label className="ops-field">
                        <span className="ops-field-label">{text.adminDomainRewards.stageTheme}</span>
                        <SelectDropdown
                          size="sm"
                          ariaLabel={text.adminDomainRewards.stageTheme}
                          value={cfg.style?.theme || (stage === 'senior' ? 'gold' : stage === 'middle' ? 'silver' : 'bronze')}
                          options={themeOptions}
                          onChange={(value) => updateStage(stage, (prev) => ({
                            ...prev,
                            style: { ...prev.style, theme: value }
                          }))}
                        />
                      </label>
                      <label className="ops-field">
                        <span className="ops-field-label">{text.adminDomainRewards.stageLabel}</span>
                        <Input
                          controlSize="sm"
                          value={cfg.style?.label ?? ''}
                          onChange={(event) => updateStage(stage, (prev) => ({
                            ...prev,
                            style: { ...prev.style, label: event.target.value }
                          }))}
                        />
                      </label>
                      <label className="ops-field">
                        <span className="ops-field-label">{text.adminDomainRewards.promoteAfterDays}</span>
                        <Input
                          controlSize="sm"
                          type="number"
                          min={0}
                          value={String(cfg.promote_after_days ?? 0)}
                          onChange={(event) => updateStage(stage, (prev) => ({
                            ...prev,
                            promote_after_days: Math.max(0, Number(event.target.value) || 0)
                          }))}
                        />
                      </label>
                      <label className="ops-field">
                        <span className="ops-field-label">{text.adminDomainRewards.drawEveryDays}</span>
                        <Input
                          controlSize="sm"
                          type="number"
                          min={1}
                          value={String(cfg.draw_every_days ?? 7)}
                          onChange={(event) => updateStage(stage, (prev) => ({
                            ...prev,
                            draw_every_days: Math.max(1, Number(event.target.value) || 1)
                          }))}
                        />
                      </label>
                    </div>
                    {prizes.length > 0 ? (
                      <div className="ops-prize-table">
                        <span className="ops-field-label">{text.adminDomainRewards.prizes}</span>
                        {prizes.map((prize, index) => (
                          <div key={`${stage}-${index}`} className="ops-prize-row">
                            <Input
                              controlSize="sm"
                              aria-label={text.adminDomainRewards.prizeId}
                              placeholder={text.adminDomainRewards.prizeId}
                              value={prize.id || ''}
                              onChange={(event) => updateStage(stage, (prev) => {
                                const list = [...(prev.prizes ?? [])];
                                list[index] = { ...list[index], id: event.target.value };
                                return { ...prev, prizes: list };
                              })}
                            />
                            <Input
                              controlSize="sm"
                              aria-label={text.adminDomainRewards.prizeKind}
                              placeholder={text.adminDomainRewards.prizeKind}
                              value={prize.kind || ''}
                              onChange={(event) => updateStage(stage, (prev) => {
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
                              onChange={(event) => updateStage(stage, (prev) => {
                                const list = [...(prev.prizes ?? [])];
                                list[index] = { ...list[index], label: event.target.value };
                                return { ...prev, prizes: list };
                              })}
                            />
                            <Input
                              controlSize="sm"
                              type="number"
                              min={0}
                              aria-label={text.adminDomainRewards.prizeWeight}
                              placeholder={text.adminDomainRewards.prizeWeight}
                              value={String(prize.weight ?? 0)}
                              onChange={(event) => updateStage(stage, (prev) => {
                                const list = [...(prev.prizes ?? [])];
                                list[index] = { ...list[index], weight: Math.max(0, Number(event.target.value) || 0) };
                                return { ...prev, prizes: list };
                              })}
                            />
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              aria-label={text.common.delete}
                              onClick={() => updateStage(stage, (prev) => ({
                                ...prev,
                                prizes: (prev.prizes ?? []).filter((_, i) => i !== index)
                              }))}
                            >
                              <Trash2 size={14} aria-hidden="true" />
                            </Button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : (
            <label className="ops-field">
              <span className="ops-field-label">{text.adminDomainRewards.machineJson}</span>
              <textarea
                className="input-textarea ops-json"
                rows={10}
                value={machineJSON}
                onChange={(event) => setMachineJSON(event.target.value)}
                spellCheck={false}
              />
              {!parsedMachine && machineJSON.trim() ? (
                <span className="text-xs text-[var(--bad)]">{text.adminDomainRewards.jsonInvalid}</span>
              ) : null}
            </label>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] pt-3">
            <Button type="submit" variant="primary" size="sm" loading={save.isPending}>
              {text.adminDomainRewards.save}
            </Button>
            <div className="flex flex-wrap items-end gap-2">
              <label className="ops-field">
                <span className="ops-field-label">{text.adminDomainRewards.unblockSection} · {text.adminDomainRewards.userId}</span>
                <Input
                  controlSize="sm"
                  className="ops-compact-number"
                  placeholder="ID"
                  value={unblockId}
                  onChange={(event) => setUnblockId(event.target.value)}
                />
              </label>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                leadingIcon={<Unlock size={13} />}
                disabled={!(Number(unblockId) > 0)}
                onClick={() => {
                  const id = Number(unblockId);
                  if (id > 0) setPendingUnblockId(id);
                }}
              >
                {text.adminDomainRewards.unblock}
              </Button>
            </div>
          </div>
          <p className="text-xs text-[var(--muted)]">{text.adminDomainRewards.unblockHint}</p>
        </form>
      </section>

      <section className="panel admin-table-panel">
        <DataTableToolbar
          actions={(
            <div className="flex flex-wrap items-center gap-2">
              <div className="external-toolbar-search">
                <Search size={14} aria-hidden="true" />
                <Input
                  controlSize="sm"
                  value={q}
                  onChange={(event) => {
                    setQ(event.target.value);
                    setPage(1);
                  }}
                  placeholder={text.adminSiteDomains.search}
                />
              </div>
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
          )}
        >
          <div className="admin-table-toolbar-copy">
            <h2>{text.adminDomainRewards.ledgers}</h2>
          </div>
        </DataTableToolbar>
        <DataTable
          ariaLabel={text.adminDomainRewards.ledgers}
          density="compact"
          emptyLabel={text.adminDomainRewards.empty}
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
        <PaginationControls
          page={ledgers.data?.page || page}
          totalPages={ledgers.data?.total_pages || 1}
          onPageChange={setPage}
        />
      </section>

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
    </AdminPageFrame>
  );
}

import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmModal, DataTable, PaginationControls, SegmentedTabs } from '../../../components/shared';
import type { DataTableColumn, DataTableRow } from '../../../components/shared';
import { queryKeys } from '../../../lib/queryKeys';
import { useText } from '../../../locales';
import {
  fetchDonateRewardSettings,
  listAdminDonateLedgers,
  saveDonateRewardSettings,
  unblockDonateUser
} from '../../donate/api';
import { AdminPageFrame } from '../components/AdminPageFrame';

const PAGE_SIZE = 20;
type StatusFilter = 'all' | 'active' | 'exited_mx' | 'exited_admin' | 'exited_user';

export function AdminDomainRewardsPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<StatusFilter>('all');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [minStay, setMinStay] = useState('7');
  const [exitLimit, setExitLimit] = useState('3');
  const [machineJSON, setMachineJSON] = useState('');
  const [settingsHydrated, setSettingsHydrated] = useState(false);
  const [unblockId, setUnblockId] = useState('');
  const [confirmUnblock, setConfirmUnblock] = useState(false);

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
      setConfirmUnblock(false);
      setUnblockId('');
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.donateLedgersRoot });
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : String(error))
  });

  const columns: DataTableColumn[] = [
    { key: 'user', header: text.adminDomainRewards.colUser, width: '7rem' },
    { key: 'domain', header: text.adminDomainRewards.colDomain, minWidth: '12rem' },
    { key: 'stage', header: text.adminDomainRewards.colStage, width: '7rem' },
    { key: 'days', header: text.adminDomainRewards.colDays, align: 'right', width: '6rem' },
    { key: 'draws', header: text.adminDomainRewards.colDraws, align: 'right', width: '6rem' },
    { key: 'status', header: text.adminDomainRewards.colStatus, width: '8rem' }
  ];

  const rows: DataTableRow[] = (ledgers.data?.items || []).map((row) => ({
    key: row.id,
    cells: [
      `#${row.user_id}`,
      row.domain,
      row.stage,
      row.growth_days,
      row.draws_available,
      row.status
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
      <section className="panel grid gap-3 p-4">
        <h2 className="text-sm font-medium">{text.adminDomainRewards.settings}</h2>
        <form className="ops-form-grid ops-form-grid-2" onSubmit={onSave}>
          <label className="ops-field">
            <span className="ops-field-label">{text.adminDomainRewards.minStay}</span>
            <input
              className="input ops-compact-number"
              type="number"
              min={1}
              value={minStay}
              onChange={(event) => setMinStay(event.target.value)}
            />
          </label>
          <label className="ops-field">
            <span className="ops-field-label">{text.adminDomainRewards.exitLimit}</span>
            <input
              className="input ops-compact-number"
              type="number"
              min={1}
              value={exitLimit}
              onChange={(event) => setExitLimit(event.target.value)}
            />
          </label>
          <label className="ops-field ops-form-span">
            <span className="ops-field-label">{text.adminDomainRewards.machineJson}</span>
            <textarea
              className="input-textarea ops-json"
              rows={8}
              value={machineJSON}
              onChange={(event) => setMachineJSON(event.target.value)}
              spellCheck={false}
            />
          </label>
          <button className="btn-primary justify-self-start" type="submit" disabled={save.isPending}>
            {text.adminDomainRewards.save}
          </button>
        </form>
        <div className="ops-form-actions">
          <label className="ops-field">
            <span className="ops-field-label">{text.adminDomainRewards.userId}</span>
            <input className="input ops-compact-number" value={unblockId} onChange={(event) => setUnblockId(event.target.value)} />
          </label>
          <button className="btn-secondary" type="button" onClick={() => setConfirmUnblock(true)} disabled={!unblockId.trim()}>
            {text.adminDomainRewards.unblock}
          </button>
        </div>
      </section>

      <section className="panel admin-table-panel">
        <div className="panel-header admin-panel-header">
          <div>
            <h2>{text.adminDomainRewards.ledgers}</h2>
            <input
              className="input"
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
        open={confirmUnblock}
        title={text.adminDomainRewards.unblockTitle}
        description={text.adminDomainRewards.unblockDesc}
        confirmText={text.adminDomainRewards.unblock}
        cancelText={text.common.cancel}
        confirmLoading={unblock.isPending}
        onConfirm={() => {
          const id = Number(unblockId);
          if (id > 0) unblock.mutate(id);
        }}
        onCancel={() => setConfirmUnblock(false)}
      />
    </AdminPageFrame>
  );
}

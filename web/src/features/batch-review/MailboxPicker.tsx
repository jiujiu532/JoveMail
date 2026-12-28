import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { EmptyState, LoadingState, PaginationControls } from '../../components/shared';
import { Button, Input } from '../../components/ui';
import { listMailboxes } from './api';
import { useReviewText } from './useReviewText';

type Props = {
  userId: number;
  selected: string[];
  onChange: (emails: string[]) => void;
};

export function MailboxPicker({ userId, selected, onChange }: Props) {
  const { t, common, loadFailed } = useReviewText();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ['batch-tasks', userId, 'mailboxes', query, page],
    queryFn: ({ signal }) => listMailboxes(page, query, signal),
    gcTime: 0,
  });
  const checked = useMemo(() => new Set(selected), [selected]);
  const rows = list.data?.items ?? [];
  const allSelected = rows.length > 0 && rows.every(({ email }) => checked.has(email));
  function toggle(emails: string[], select: boolean) {
    const next = new Set(selected);
    for (const email of emails) {
      if (select) next.add(email);
      else next.delete(email);
    }
    onChange([...next]);
  }
  return (
    <div className="panel-inset grid min-w-0 gap-3 p-3.5">
      <form
        className="flex min-w-0 items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          setQuery(input.trim());
          setPage(1);
        }}
      >
        <Input
          controlSize="sm"
          value={input}
          aria-label={t('搜索邮箱', 'Search mailboxes')}
          placeholder={t('搜索已有邮箱', 'Search existing mailboxes')}
          onChange={(e) => setInput(e.target.value)}
        />
        <Button size="sm" type="submit" variant="secondary" leadingIcon={<Search size={14} />}>
          {t('搜索', 'Search')}
        </Button>
      </form>
      {list.isPending ? (
        <LoadingState label={common.loading} />
      ) : list.isError ? (
        <EmptyState
          variant="quiet"
          tone="error"
          label={loadFailed}
          action={
            <Button size="sm" variant="secondary" onClick={() => list.refetch()}>
              {common.retry}
            </Button>
          }
        />
      ) : (
        <>
          {rows.length ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2">
                <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-[var(--foreground)]">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    ref={(node) => {
                      if (node)
                        node.indeterminate =
                          !allSelected && rows.some(({ email }) => checked.has(email));
                    }}
                    onChange={(e) =>
                      toggle(
                        rows.map(({ email }) => email),
                        e.target.checked
                      )
                    }
                  />
                  {t('全选当前页', 'Select this page')}
                </label>
                <span className="font-mono text-xs tabular-nums text-[var(--muted)]">
                  {rows.filter(({ email }) => checked.has(email)).length} / {rows.length}
                </span>
              </div>
              <div className="grid gap-1.5 md:grid-cols-2">
                {rows.map(({ id, email }) => {
                  const isChecked = checked.has(email);
                  return (
                    <label
                      key={id}
                      className={`batch-mailbox-option${isChecked ? ' is-checked' : ''}`}
                    >
                      <input
                        type="checkbox"
                        aria-label={`${t('选择', 'Select')} ${email}`}
                        checked={isChecked}
                        onChange={(e) => toggle([email], e.target.checked)}
                      />
                      <span className="min-w-0 truncate font-mono text-xs">{email}</span>
                    </label>
                  );
                })}
              </div>
            </>
          ) : (
            <EmptyState variant="quiet" label={t('没有符合条件的邮箱', 'No matching mailboxes')} />
          )}
          <PaginationControls
            page={page}
            totalItems={list.data.total}
            totalPages={list.data.total_pages}
            onPageChange={setPage}
          />
        </>
      )}
    </div>
  );
}

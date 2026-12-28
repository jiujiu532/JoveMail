import { useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowLeft, ListChecks, Mail, X } from 'lucide-react';
import { IconButton, InfoTip, SegmentedTabs } from '../../components/shared';
import { Badge, Button, Input, Panel } from '../../components/ui';
import { useDirtyNavigationGuard } from '../../hooks/useDirtyNavigationGuard';
import { createDraft, isRejection } from './api';
import { MailboxPicker } from './MailboxPicker';
import { mergeTargets } from './targets';
import type { Mode, Task } from './types';
import { useReviewText } from './useReviewText';

type Props = {
  userId: number;
  initialEmails: string[];
  onCreated: (task: Task) => void;
  onBack: () => void;
};

export function DraftForm({ userId, initialEmails, onCreated, onBack }: Props) {
  const { t, back, discard, writeError, modeLabel } = useReviewText();
  const [selected, setSelected] = useState(initialEmails);
  const [selecting, setSelecting] = useState(false);
  const [sheet, setSheet] = useState('');
  const [name, setName] = useState('');
  const [duration, setDuration] = useState('');
  const [mode, setMode] = useState<Mode>('precise');
  const [conditions, setConditions] = useState({ sender: '', subject: '', contains: '' });
  const { targets, issues } = useMemo(() => mergeTargets(selected, sheet), [selected, sheet]);
  const dirty = !!(
    name ||
    duration ||
    selected.length ||
    sheet ||
    Object.values(conditions).some(Boolean)
  );
  useDirtyNavigationGuard(dirty, discard);
  const save = useMutation({ mutationFn: createDraft, retry: false, gcTime: 0, onError: () => {} });
  const unknown = save.isError && !isRejection(save.error);
  const minutes = Number(duration);
  const maxMinutes = 60 * 24 * 365;
  const validMinutes = Number.isSafeInteger(minutes) && minutes > 0 && minutes <= maxMinutes;
  const valid = !!name.trim() && validMinutes && targets.length > 0 && !issues.length;
  const labels = {
    sender: t('完整发件地址', 'Exact sender address'),
    subject: t('主题', 'Subject'),
    contains: t('纯文本正文', 'Plain text body'),
  };
  const problems = {
    outside: t(
      '地址不在已选范围，请先选中该邮箱或移除此行',
      'Address outside the selection. Select it or remove the line.'
    ),
    invalid: t('邮箱地址格式有误', 'Invalid address'),
    columns: t('只接受地址和预期值两列', 'Only address and expected value are allowed'),
    duplicate: t('地址重复，请核对预期值', 'Duplicate address. Check the expected value.'),
  };
  function preview() {
    if (!valid || save.isPending || unknown) return;
    save.mutate(
      {
        name: name.trim(),
        mode,
        duration_minutes: minutes,
        targets,
        sender: conditions.sender.trim() || undefined,
        subject: conditions.subject.trim() || undefined,
        contains: conditions.contains.trim() || undefined,
      },
      { onSuccess: onCreated }
    );
  }

  return (
    <>
      <div className="batch-detail-bar">
        <Button
          variant="ghost"
          size="sm"
          leadingIcon={<ArrowLeft size={15} />}
          disabled={save.isPending}
          onClick={() => {
            if (!dirty || window.confirm(discard)) onBack();
          }}
        >
          {back}
        </Button>
        <span className="text-xs text-[var(--muted)]">
          {t(
            '保存后仅创建草稿，确认清单再启动',
            'Save a draft first. Start after reviewing the list.'
          )}
        </span>
      </div>
      <fieldset disabled={save.isPending} className="grid min-w-0 gap-4">
        <Panel className="grid min-w-0 gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
            <div className="title-with-help">
              <h2 className="font-semibold">{t('核对条件', 'Review criteria')}</h2>
              <InfoTip
                label={t('核对模式说明', 'Mode details')}
                text={t(
                  '精准核对：核对本轮指定通知，预期值全留空时需人工确认，补充轮可回查至首次开轮。\n快速收信：仅等待该地址本轮启动后符合条件的新信，不做跨轮回查。',
                  'Precise: verify a specific notification; all-blank expected values require manual confirmation and follow-ups can look back to the first start.\nQuick: wait only for new matching mail received after each address starts.'
                )}
              />
            </div>
            <SegmentedTabs<Mode>
              size="sm"
              variant="solid"
              ariaLabel={t('核对模式', 'Mode')}
              value={mode}
              onValueChange={setMode}
              items={[
                { value: 'precise', label: modeLabel('precise') },
                { value: 'quick', label: modeLabel('quick') },
              ]}
            />
          </div>
          <p className="batch-notice-inset m-0">
            {mode === 'precise'
              ? t(
                  '核对本轮指定通知；预期值全留空也能启动，届时需要人工确认。',
                  'Verify a specific notification. Blank expected values start with manual confirmation.'
                )
              : t(
                  '只等待该地址本轮启动后符合条件的新信，不校验是否属于特定业务。',
                  'Wait only for matching mail received after each address starts.'
                )}
          </p>
          <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_12.5rem]">
            <label className="grid min-w-0 gap-1.5">
              <span className="text-xs font-medium text-[var(--muted)]">
                {t('任务名称', 'Task name')}
              </span>
              <Input
                aria-label={t('任务名称', 'Task name')}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="grid min-w-0 gap-1.5">
              <span className="text-xs font-medium text-[var(--muted)]">
                {t('时长（分钟）', 'Duration (minutes)')}
              </span>
              <Input
                type="number"
                min={1}
                max={maxMinutes}
                placeholder={`1 – ${maxMinutes}`}
                step={1}
                aria-label={t('时长（分钟）', 'Duration (minutes)')}
                value={duration}
                onChange={(e) => setDuration(e.target.value)}
                invalid={!!duration && !validMinutes}
              />
            </label>
          </div>
          <div className="grid min-w-0 gap-3 sm:grid-cols-3">
            {(['sender', 'subject', 'contains'] as const).map((key) => (
              <label key={key} className="grid min-w-0 gap-1.5">
                <span className="text-xs font-medium text-[var(--muted)]">{labels[key]}</span>
                <Input
                  aria-label={labels[key]}
                  value={conditions[key]}
                  placeholder={
                    key === 'sender'
                      ? t('可选，精确匹配', 'Optional, exact match')
                      : t('可选，包含匹配', 'Optional, contains')
                  }
                  onChange={(e) => setConditions({ ...conditions, [key]: e.target.value })}
                />
              </label>
            ))}
          </div>
        </Panel>
        <Panel className="grid min-w-0 gap-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold">{t('域名邮箱清单', 'Domain mailboxes')}</h2>
              <Badge size="sm" variant="secondary" className="font-mono tabular-nums">
                {targets.length}
              </Badge>
            </div>
            <Button
              variant="secondary"
              size="sm"
              leadingIcon={<Mail size={14} />}
              aria-expanded={selecting}
              onClick={() => setSelecting(!selecting)}
            >
              {selecting ? t('收起选箱', 'Hide mailboxes') : t('选择已有邮箱', 'Choose mailboxes')}
            </Button>
          </div>
          {selecting && (
            <MailboxPicker userId={userId} selected={selected} onChange={setSelected} />
          )}
          {selected.length > 0 && (
            <div className="batch-notice-inset flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[var(--foreground)]">
                {t('已选', 'Selected')}{' '}
                <span className="font-mono tabular-nums">{selected.length}</span>
              </span>
              <Button size="sm" variant="ghost" onClick={() => setSelected([])}>
                {t('取消全部选择', 'Clear selection')}
              </Button>
            </div>
          )}
          <label className="grid min-w-0 gap-1.5">
            <span className="text-xs font-medium text-[var(--foreground)]">
              {t('粘贴清单', 'Paste list')}
            </span>
            <span className="text-xs text-[var(--muted)]">
              {selected.length
                ? t(
                    '仅按地址为已选邮箱补充预期值。没有填写的邮箱仍保留在清单中。',
                    'Pasting fills expected values by address. All selected mailboxes stay on the list.'
                  )
                : t(
                    '每行一个已有地址，可用制表符、逗号或空格分隔预期值。不会创建或购买邮箱。',
                    'One existing address per line. Separate an optional value by tab, comma or space. No mailboxes will be created or purchased.'
                  )}
            </span>
            <textarea
              className="ui-input ui-input-md mono-input min-h-24 resize-y"
              aria-label={t('粘贴清单', 'Paste list')}
              spellCheck={false}
              value={sheet}
              onChange={(e) => setSheet(e.target.value)}
              placeholder={'a@example.com\tP-01\nb@example.com\tP-02'}
            />
          </label>
          {mode === 'precise' &&
            targets.some((row) => row.expected) &&
            targets.some((row) => !row.expected) && (
              <p className="batch-notice-inset m-0">
                {t(
                  '已填写部分预期值。未填预期值的地址不能启动，可在预览后补齐。',
                  'Some expected values are missing. Add them in the preview before starting those addresses.'
                )}
              </p>
            )}
          {!!issues.length && (
            <ul
              role="alert"
              className="batch-alert-banner m-0 grid max-h-36 list-none gap-1 overflow-y-auto"
            >
              {issues.map(({ line, type }) => (
                <li key={line}>
                  {t(`第 ${line} 行`, `Line ${line}`)} · {problems[type]}
                </li>
              ))}
            </ul>
          )}
          {!!targets.length && (
            <ul className="batch-draft-preview-list divide-y divide-[var(--border)]">
              {targets.map(({ email, expected }) => (
                <li
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  key={email}
                >
                  <span className="min-w-0 flex-1 basis-40 truncate font-mono text-xs font-medium text-[var(--foreground)]">
                    {email}
                  </span>
                  <span className="flex items-center gap-2">
                    {expected ? (
                      <Badge size="sm" variant="outline" className="font-mono">
                        {expected}
                      </Badge>
                    ) : (
                      <span className="text-xs text-[var(--muted)]">
                        {t('未填预期值', 'No expected value')}
                      </span>
                    )}
                    {selected.length > 0 && (
                      <IconButton
                        title={`${t('取消选择', 'Deselect')} ${email}`}
                        onClick={() => setSelected(selected.filter((item) => item !== email))}
                      >
                        <X size={14} />
                      </IconButton>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center justify-end gap-3 border-t border-[var(--border)] pt-3">
            {save.error && (
              <span role="alert" className="batch-alert-banner min-w-0 flex-1">
                {writeError(save.error)}
              </span>
            )}
            <Button
              leadingIcon={<ListChecks size={16} />}
              disabled={!valid || unknown}
              loading={save.isPending}
              onClick={preview}
            >
              {t('保存并预览', 'Save and preview')}
            </Button>
          </div>
        </Panel>
      </fieldset>
    </>
  );
}

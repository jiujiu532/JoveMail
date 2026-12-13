import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, ScanSearch, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON } from '../api';
import { EmptyState, InfoTip, StatusPill, TitleWithHelp } from '../components/shared';
import { Button, PageHeader, Panel } from '../components/ui';
import type { HelpBlock } from '../lib/automationHelp';
import { useText } from '../locales';
import '../styles/automation.css';

type ExtractorRule = {
  id: number;
  name: string;
  label?: string;
  enabled: boolean;
  pattern: string;
  flags?: string;
  result_mode: string;
  sender_contains?: string;
  subject_contains?: string;
};

export function extractorErrorMessage(message: string, text: ReturnType<typeof useText>) {
  if (message === 'name and pattern are required') {
    return `${text.extractorRules.nameRequired} / ${text.extractorRules.patternRequired}`;
  }
  return message;
}

export function ExtractorRulesPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const [name, setName] = useState(text.extractorRules.defaultName);
  const [pattern, setPattern] = useState('\\d{6}');
  const [senderContains, setSenderContains] = useState('');
  const [subjectContains, setSubjectContains] = useState('');

  const help = useMemo<HelpBlock>(
    () => ({
      title: text.extractorRules.title,
      summary: text.extractorRules.helpSummary,
      steps: [
        text.extractorRules.helpStep1,
        text.extractorRules.helpStep2,
        text.extractorRules.helpStep3,
        text.extractorRules.helpStep4
      ],
      tips: [text.extractorRules.helpTip1, text.extractorRules.helpTip2]
    }),
    [text]
  );

  const rules = useQuery({
    queryKey: ['extractor-rules'],
    queryFn: () => api<ExtractorRule[]>('/api/extractor-rules')
  });

  const createRule = useMutation({
    mutationFn: () =>
      postJSON('/api/extractor-rules', {
        name: name.trim(),
        label: name.trim(),
        pattern: pattern.trim(),
        enabled: true,
        result_mode: 'first_match',
        target_fields: ['subject', 'text', 'html'],
        sender_contains: senderContains.trim() || undefined,
        subject_contains: subjectContains.trim() || undefined
      }),
    onSuccess: async () => {
      toast.success(text.extractorRules.created);
      setSenderContains('');
      setSubjectContains('');
      await queryClient.invalidateQueries({ queryKey: ['extractor-rules'] });
    },
    onError: (err: Error) => toast.error(extractorErrorMessage(err.message, text))
  });

  const deleteRule = useMutation({
    mutationFn: (id: number) => api(`/api/extractor-rules/${id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      toast.success(text.extractorRules.deleted);
      await queryClient.invalidateQueries({ queryKey: ['extractor-rules'] });
    },
    onError: (err: Error) => toast.error(extractorErrorMessage(err.message, text))
  });

  const list = Array.isArray(rules.data) ? rules.data : [];
  const canCreate = Boolean(name.trim() && pattern.trim());

  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader
          title={<TitleWithHelp title={text.extractorRules.title} help={help} />}
          description={text.extractorRules.desc}
          actions={
            <Button
              variant="primary"
              leadingIcon={<Plus size={16} />}
              disabled={createRule.isPending || !canCreate}
              onClick={() => createRule.mutate()}
            >
              {text.extractorRules.add}
            </Button>
          }
        />

        <section className="automation-compose panel-inset" data-onboarding-target="extractor-create">
          <div className="automation-compose-title">
            <ScanSearch size={16} />
            <span>{text.extractorRules.compose}</span>
            <InfoTip text={text.extractorRules.composeHint} />
          </div>
          <div className="automation-form-grid">
            <label className="api-key-field">
              <span className="field-label-with-tip">
                {text.extractorRules.name}
                <InfoTip text={text.extractorRules.nameTip} />
              </span>
              <input
                className="input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={text.extractorRules.namePlaceholder}
              />
            </label>
            <label className="api-key-field">
              <span className="field-label-with-tip">
                {text.extractorRules.pattern}
                <InfoTip text={text.extractorRules.patternTip} />
              </span>
              <input
                className="input mono-input"
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                placeholder={text.extractorRules.patternPlaceholder}
              />
            </label>
            <label className="api-key-field">
              <span className="field-label-with-tip">
                {text.extractorRules.sender}
                <InfoTip text={text.extractorRules.senderTip} />
              </span>
              <input
                className="input"
                value={senderContains}
                onChange={(e) => setSenderContains(e.target.value)}
                placeholder={text.extractorRules.senderPlaceholder}
              />
            </label>
            <label className="api-key-field">
              <span className="field-label-with-tip">
                {text.extractorRules.subject}
                <InfoTip text={text.extractorRules.subjectTip} />
              </span>
              <input
                className="input"
                value={subjectContains}
                onChange={(e) => setSubjectContains(e.target.value)}
                placeholder={text.extractorRules.subjectPlaceholder}
              />
            </label>
          </div>
          <p className="automation-hint">{text.extractorRules.formHint}</p>
        </section>

        {rules.isError ? (
          <EmptyState label={rules.error.message} />
        ) : rules.isLoading ? (
          <EmptyState label={text.common.loading} />
        ) : list.length === 0 ? (
          <EmptyState label={text.extractorRules.empty} />
        ) : (
          <div className="data-table-wrap automation-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>{text.extractorRules.colName}</th>
                  <th>{text.extractorRules.colPattern}</th>
                  <th>{text.extractorRules.colScope}</th>
                  <th>{text.extractorRules.colStatus}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.map((rule) => (
                  <tr key={rule.id}>
                    <td>
                      <span className="automation-primary-cell">{rule.name}</span>
                    </td>
                    <td>
                      <code className="automation-code">{rule.pattern}</code>
                    </td>
                    <td>
                      <span className="automation-muted-cell">
                        {[
                          rule.sender_contains &&
                            text.extractorRules.senderPrefix.replace('{value}', rule.sender_contains),
                          rule.subject_contains &&
                            text.extractorRules.subjectPrefix.replace('{value}', rule.subject_contains)
                        ]
                          .filter(Boolean)
                          .join(' · ') || text.extractorRules.defaultFields}
                      </span>
                    </td>
                    <td>
                      <StatusPill ok={rule.enabled}>
                        {rule.enabled ? text.extractorRules.enabled : text.extractorRules.disabled}
                      </StatusPill>
                    </td>
                    <td className="table-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        leadingIcon={<Trash2 size={14} />}
                        disabled={deleteRule.isPending}
                        onClick={() => deleteRule.mutate(rule.id)}
                      >
                        {text.common.delete}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

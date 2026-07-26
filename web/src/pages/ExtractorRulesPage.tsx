import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, ScanSearch, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON } from '../api';
import { EmptyState, InfoTip, StatusPill, TitleWithHelp } from '../components/shared';
import { Button, PageHeader, Panel } from '../components/ui';
import { extractorHelp } from '../lib/automationHelp';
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

export function ExtractorRulesPage() {
  const text = useText();
  const queryClient = useQueryClient();
  const [name, setName] = useState('验证码');
  const [pattern, setPattern] = useState('\\d{6}');
  const [senderContains, setSenderContains] = useState('');
  const [subjectContains, setSubjectContains] = useState('');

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
      toast.success('规则已创建');
      setSenderContains('');
      setSubjectContains('');
      await queryClient.invalidateQueries({ queryKey: ['extractor-rules'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const deleteRule = useMutation({
    mutationFn: (id: number) => api(`/api/extractor-rules/${id}`, { method: 'DELETE' }),
    onSuccess: async () => {
      toast.success('已删除');
      await queryClient.invalidateQueries({ queryKey: ['extractor-rules'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const list = Array.isArray(rules.data) ? rules.data : [];

  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader
          title={<TitleWithHelp title="提取规则" help={extractorHelp} />}
          description="从本地 SMTP 邮件中自动提取验证码、链接等字段。收信后按规则匹配并写入提取结果。"
          actions={
            <Button
              variant="primary"
              leadingIcon={<Plus size={16} />}
              disabled={createRule.isPending || !name.trim() || !pattern.trim()}
              onClick={() => createRule.mutate()}
            >
              新增规则
            </Button>
          }
        />

        <section className="automation-compose panel-inset">
          <div className="automation-compose-title">
            <ScanSearch size={16} />
            <span>快速添加</span>
            <InfoTip text="创建后的规则会对之后入库的本地邮件自动生效。" />
          </div>
          <div className="automation-form-grid">
            <label className="api-key-field">
              <span className="field-label-with-tip">
                规则名称
                <InfoTip text="方便你识别规则用途，例如「GitHub 验证码」。" />
              </span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：验证码" />
            </label>
            <label className="api-key-field">
              <span className="field-label-with-tip">
                正则 Pattern
                <InfoTip text="JavaScript 风格正则。\\d{6} 表示连续 6 位数字。" />
              </span>
              <input className="input mono-input" value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="\\d{6}" />
            </label>
            <label className="api-key-field">
              <span className="field-label-with-tip">
                发件人包含（可选）
                <InfoTip text="仅当发件人地址包含该字符串时才匹配，可降低误抓。" />
              </span>
              <input className="input" value={senderContains} onChange={(e) => setSenderContains(e.target.value)} placeholder="github.com" />
            </label>
            <label className="api-key-field">
              <span className="field-label-with-tip">
                主题包含（可选）
                <InfoTip text="仅当邮件主题包含该关键词时才匹配。" />
              </span>
              <input className="input" value={subjectContains} onChange={(e) => setSubjectContains(e.target.value)} placeholder="验证码" />
            </label>
          </div>
          <p className="automation-hint">默认匹配主题 / 纯文本 / HTML。可用 `\\d{6}` 快速测试 6 位验证码。</p>
        </section>

        {rules.isError ? (
          <EmptyState label={rules.error.message} />
        ) : rules.isLoading ? (
          <EmptyState label={text.common.loading} />
        ) : list.length === 0 ? (
          <EmptyState label="暂无规则。添加一条 6 位验证码规则试一下。" />
        ) : (
          <div className="data-table-wrap automation-table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>名称</th>
                  <th>Pattern</th>
                  <th>范围</th>
                  <th>状态</th>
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
                        {[rule.sender_contains && `发件人:${rule.sender_contains}`, rule.subject_contains && `主题:${rule.subject_contains}`]
                          .filter(Boolean)
                          .join(' · ') || '全文默认字段'}
                      </span>
                    </td>
                    <td>
                      <StatusPill ok={rule.enabled}>{rule.enabled ? '启用' : '停用'}</StatusPill>
                    </td>
                    <td className="table-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        leadingIcon={<Trash2 size={14} />}
                        disabled={deleteRule.isPending}
                        onClick={() => deleteRule.mutate(rule.id)}
                      >
                        删除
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

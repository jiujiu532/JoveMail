import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';
import { api, postJSON } from '../api';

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
  const queryClient = useQueryClient();
  const [name, setName] = useState('验证码');
  const [pattern, setPattern] = useState('\\d{6}');
  const rules = useQuery({
    queryKey: ['extractor-rules'],
    queryFn: () => api<ExtractorRule[]>('/api/extractor-rules')
  });

  const createRule = useMutation({
    mutationFn: () =>
      postJSON('/api/extractor-rules', {
        name,
        label: name,
        pattern,
        enabled: true,
        result_mode: 'first_match',
        target_fields: ['subject', 'text', 'html']
      }),
    onSuccess: async () => {
      toast.success('已保存');
      await queryClient.invalidateQueries({ queryKey: ['extractor-rules'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const list = Array.isArray(rules.data) ? rules.data : [];

  return (
    <div className="page-card" style={{ padding: 20 }}>
      <h2 style={{ marginTop: 0 }}>提取规则</h2>
      <p style={{ color: 'var(--muted)', marginBottom: 16 }}>
        从本地 SMTP 邮件中自动提取验证码、链接等字段（ShiroMail 能力）。
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="规则名称" />
        <input value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="正则 pattern" style={{ minWidth: 220 }} />
        <button type="button" onClick={() => createRule.mutate()} disabled={createRule.isPending}>
          新增规则
        </button>
      </div>
      {rules.isLoading && <div>加载中…</div>}
      <div className="data-table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>名称</th>
              <th>Pattern</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {list.map((rule) => (
              <tr key={rule.id}>
                <td>{rule.name}</td>
                <td>
                  <code>{rule.pattern}</code>
                </td>
                <td>{rule.enabled ? '启用' : '停用'}</td>
              </tr>
            ))}
            {!rules.isLoading && list.length === 0 && (
              <tr>
                <td colSpan={3}>暂无规则，可添加一条 6 位验证码规则试一下。</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

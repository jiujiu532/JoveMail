import type { TargetInput } from './types';

type Issue = { line: number; type: 'invalid' | 'columns' | 'duplicate' | 'outside' };

// 选箱后由原选择决定范围和顺序，粘贴仅按地址补值。空选择才按粘贴顺序建表。
export function mergeTargets(selected: string[], sheet: string) {
  const issues: Issue[] = [];
  const rows = new Map<string, TargetInput>(
    selected.map((email) => [email.toLowerCase(), { email }])
  );
  const seen = new Set<string>();
  sheet.split(/\r\n?|\n/).forEach((raw, index) => {
    const line = index + 1;
    const text = raw.trim();
    if (!text) return;
    const fields = text.includes('\t')
      ? text.split('\t')
      : text.includes(',')
        ? text.split(',')
        : text.split(/\s+(.+)/, 2);
    const [email, expected] = fields.map((field) => field.trim());
    const key = email.toLowerCase();
    if (fields.length > 2) issues.push({ line, type: 'columns' });
    else if (!/^[^@\s,]+@[^@\s,]+$/.test(email)) issues.push({ line, type: 'invalid' });
    else if (seen.has(key)) issues.push({ line, type: 'duplicate' });
    else if (selected.length && !rows.has(key)) issues.push({ line, type: 'outside' });
    else {
      seen.add(key);
      const row = rows.get(key) ?? { email };
      if (expected) row.expected = expected;
      rows.set(key, row);
    }
  });
  return { targets: Array.from(rows.values()), issues };
}

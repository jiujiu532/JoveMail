// 套餐配额值的展示口径：后端 QuotaJSON 语义 0 = 不限（负值视为脏数据，同样按不限处理）。
// 返回 null 表示「不限」（调用方渲染 ∞），否则返回本地化数字字符串。
export function formatQuotaValue(
  value: number | undefined,
  language: string
): string | null {
  if (value === undefined || value <= 0) return null;
  return new Intl.NumberFormat(language === 'en-US' ? 'en-US' : 'zh-CN').format(value);
}

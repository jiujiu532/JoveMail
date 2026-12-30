/** 始终排除的纯 UI 辅助列，绝不允许随业务列进入导出请求。 */
const NON_EXPORTABLE_UI_COLUMNS = new Set(['select', 'expand', 'actions']);

/**
 * 依据当前表格列顺序与隐藏状态解析待提交的规范后端导出列：
 * - 严格按 `columnOrder` 遍历，保持用户当前可见列顺序；
 * - 排除 `hiddenColumnKeys` 中所有隐藏列；
 * - 自动过滤 `select` / `expand` / `actions` 等 UI 控制列；
 * - 仅保留在 `keyMap` 中已显式登记的业务列并按首次出现顺序去重；
 * - 若可见可导出列为空，明确返回 `[]`（调用方必须禁用导出按钮，绝不静默回退为全部列）。
 */
export function resolveExportColumns(
  columnOrder: readonly string[],
  hiddenColumnKeys: readonly string[] | ReadonlySet<string>,
  keyMap: Readonly<Record<string, string | null | undefined>>
): string[] {
  const hiddenSet =
    hiddenColumnKeys instanceof Set ? hiddenColumnKeys : new Set(hiddenColumnKeys);
  const seenUiKeys = new Set<string>();
  const seenBackendColumns = new Set<string>();
  const resolved: string[] = [];

  for (const rawKey of columnOrder) {
    const uiKey = rawKey.trim();
    if (!uiKey || seenUiKeys.has(uiKey)) continue;
    seenUiKeys.add(uiKey);

    if (NON_EXPORTABLE_UI_COLUMNS.has(uiKey)) continue;
    if (hiddenSet.has(uiKey)) continue;
    if (!Object.prototype.hasOwnProperty.call(keyMap, uiKey)) continue;

    const backendColumn = keyMap[uiKey]?.trim();
    if (!backendColumn || seenBackendColumns.has(backendColumn)) continue;
    seenBackendColumns.add(backendColumn);
    resolved.push(backendColumn);
  }

  return resolved;
}

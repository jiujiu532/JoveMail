import type { RemoteConnectionGroup, RemoteConnectionTag, RemoteFamily } from './types';

// 分组和标签都是整组替换。响应异常时不能把缺失项当成空列表写回。
export function checkedLabels<T extends Pick<RemoteConnectionTag, 'id' | 'name'>>(rows: T[]): T[] {
  if (!Array.isArray(rows) || rows.some((row) => !Number.isSafeInteger(row?.id) || row.id < 1 ||
    typeof row.name !== 'string' || !row.name.trim()) || new Set(rows.map((row) => row.id)).size !== rows.length) {
    throw new Error('Invalid label list');
  }
  return rows;
}

export function checkedGroups(rows: RemoteConnectionGroup[], family: RemoteFamily) {
  return checkedLabels(rows).filter((group) => group.family === family);
}

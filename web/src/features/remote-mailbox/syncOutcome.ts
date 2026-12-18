import { ApiError } from '../../api';

// 部分失败仍保留已提交的副本。只有明确的回执才能作为刷新依据。
export function partialImportCount(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.httpStatus !== 400) return null;
  const data = error.data;
  if (!data || typeof data !== 'object' || !('complete' in data) || data.complete !== false ||
      !('stopped_reason' in data) || data.stopped_reason !== 'incomplete' || !('imported' in data)) return null;
  const count = data.imported;
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : null;
}

/** 连接健康状态不能代替本次写入结果。 */
export function storageStopCount(result: unknown): number | null {
  if (
    !result ||
    typeof result !== 'object' ||
    !('stopped_reason' in result) ||
    result.stopped_reason !== 'storage_exhausted'
  )
    return null;
  return 'imported' in result && typeof result.imported === 'number' ? result.imported : 0;
}

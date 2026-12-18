import { useText } from '../../locales';
import { useAppStore } from '../../store';
import { isRejection } from './api';
import type { Mode, Target, Task } from './types';

export function useReviewText() {
  const { common, page } = useText();
  const language = useAppStore((s) => s.language);
  const t = (zh: string, en: string) => (language === 'zh-CN' ? zh : en);
  const status: Record<Task['status'] | Target['status'], string> = {
    draft: t('草稿', 'Draft'),
    running: t('核对中', 'Running'),
    checking: t('截止后补核中', 'Checking earlier arrivals'),
    partial: t('部分已启动', 'Partially started'),
    completed: t('已结束', 'Completed'),
    stopped: t('已终止', 'Stopped'),
    pending: t('未启动', 'Not started'),
    waiting: t('等待来信', 'Waiting'),
    review: t('待人工核对', 'Needs review'),
    confirmed: t('已确认', 'Confirmed'),
    missed: t('未见匹配', 'No match found'),
    incomplete: t('核对不完整', 'Incomplete'),
  };
  const problems: Record<string, string> = {
    mailbox_unavailable: t(
      '邮箱不可用，补建或恢复后请刷新',
      'Mailbox unavailable. Refresh after creating or restoring it.'
    ),
    missing_expected: t('缺少预期值', 'Missing expected value'),
    processing: t('来信处理中', 'Processing mail'),
    ambiguous: t('需人工判定', 'Needs manual review'),
    evidence_unavailable: t('证据不可用', 'Evidence unavailable'),
    check_timeout: t('补核超时', 'Check timed out'),
  };
  const modeLabel = (mode: Mode) =>
    mode === 'precise' ? t('精准核对', 'Precise') : t('快速收信', 'Quick');
  const date = (value: string) => new Date(value).toLocaleString(language);
  const back = t('返回任务列表', 'Back to tasks');
  const discard = t('离开将放弃未保存的修改，确定离开吗？', 'Leave and discard unsaved changes?');
  const loadFailed = t('读取失败，请重试。', 'Could not load data. Try again.');
  const writeError = (error: unknown, versioned = false) =>
    isRejection(error)
      ? versioned && error.httpStatus === 409
        ? t('核对状态已变化，请刷新后重新核对。', 'The review has changed. Refresh and check again.')
        : error.message
      : t(
          '操作结果未确认，请先刷新核实，避免重复提交。',
          'Outcome unknown. Refresh and check before submitting again.'
        );
  return {
    t,
    common,
    title: page['batch-review'],
    status,
    problems,
    modeLabel,
    date,
    back,
    discard,
    loadFailed,
    writeError,
  };
}

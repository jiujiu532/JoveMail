import { useAppStore } from '../../store';

export type WorkbenchCopy = {
  searchPlaceholder: string;
  searchAriaLabel: string;
  searchSubmit: string;
  searchClear: string;
  resetAll: string;
  resetAllAriaLabel: string;
  matchingBadge: (count: number) => string;
  refreshing: string;
  statsUnavailable: string;
  statDash: string;
  refresh: string;
  densityLabel: string;
  densityDefault: string;
  densityCompact: string;
  moveColumnUp: (label: string) => string;
  moveColumnDown: (label: string) => string;
  columnWidthNarrow: string;
  columnWidthAuto: string;
  columnWidthWide: string;
  columnWidthGroupLabel: (label: string) => string;
  resetDefaultView: string;
  selectCurrentPage: string;
  deselectCurrentPage: string;
  selectRow: (label: string) => string;
  selectedOnPage: (count: number) => string;
  matchingSummary: (count: number) => string;
  timeRange: {
    ariaLabel: string;
    dialogLabel: string;
    allTime: string;
    localTimeLabel: string;
    startLabel: string;
    endLabel: string;
    placeholder: string;
    presets: {
      today: string;
      '7d': string;
      this_week: string;
      '30d': string;
      this_month: string;
    };
    clear: string;
    cancel: string;
    confirm: string;
    invalidFormat: string;
    invalidOrder: string;
    dstNonexistentStart: string;
    dstNonexistentEnd: string;
    dstApplySuggestion: (suggested: string) => string;
    dstAmbiguousStart: string;
    dstAmbiguousEnd: string;
    dstEarlier: string;
    dstLater: string;
    exclusiveBoundHint: (from: string, before: string) => string;
  };
};

const ZH_COPY: WorkbenchCopy = {
  searchPlaceholder: '输入关键词后按回车或点击搜索...',
  searchAriaLabel: '搜索列表记录',
  searchSubmit: '搜索',
  searchClear: '清空输入',
  resetAll: '重置',
  resetAllAriaLabel: '清除全部筛选与搜索条件',
  matchingBadge: (count) => `匹配 ${count} 条`,
  refreshing: '刷新中',
  statsUnavailable: '统计不可用',
  statDash: '—',
  refresh: '刷新',
  densityLabel: '行密度',
  densityDefault: '标准',
  densityCompact: '紧凑',
  moveColumnUp: (label) => `上移列：${label}`,
  moveColumnDown: (label) => `下移列：${label}`,
  columnWidthNarrow: '窄',
  columnWidthAuto: '标',
  columnWidthWide: '宽',
  columnWidthGroupLabel: (label) => `列宽预设：${label}`,
  resetDefaultView: '恢复默认视图',
  selectCurrentPage: '全选本页',
  deselectCurrentPage: '取消全选本页',
  selectRow: (label) => `勾选 ${label}`,
  selectedOnPage: (count) => `本页已选 ${count} 条`,
  matchingSummary: (count) => `当前筛选匹配 ${count} 条`,
  timeRange: {
    ariaLabel: '按创建时间筛选',
    dialogLabel: '秒级创建时间范围',
    allTime: '全部时间',
    localTimeLabel: '浏览器本地时间',
    startLabel: '开始时间（含）',
    endLabel: '结束时间（含末秒）',
    placeholder: 'YYYY-MM-DD HH:mm:ss',
    presets: {
      today: '今天',
      '7d': '近 7 天',
      this_week: '本周',
      '30d': '近 30 天',
      this_month: '本月',
    },
    clear: '全部时间',
    cancel: '取消',
    confirm: '确认',
    invalidFormat: '请输入合法的本地日期时间（格式：YYYY-MM-DD HH:mm:ss）。',
    invalidOrder: '开始时间不能晚于结束时间，请重新调整区间。',
    dstNonexistentStart: '开始时刻因夏令时跳变不存在，请修正为有效本地时间。',
    dstNonexistentEnd: '结束时刻因夏令时跳变不存在，请修正为有效本地时间。',
    dstApplySuggestion: (suggested) => `调整为 ${suggested}`,
    dstAmbiguousStart: '开始时刻处于夏令时回拨重叠区间，请选择具体时区偏移：',
    dstAmbiguousEnd: '结束时刻处于夏令时回拨重叠区间，请选择具体时区偏移：',
    dstEarlier: '早',
    dstLater: '晚',
    exclusiveBoundHint: (from, before) => `含末秒，实际查询 [${from}, ${before})`,
  },
};

const EN_COPY: WorkbenchCopy = {
  searchPlaceholder: 'Type keyword and press Enter or Search...',
  searchAriaLabel: 'Search table records',
  searchSubmit: 'Search',
  searchClear: 'Clear input',
  resetAll: 'Reset',
  resetAllAriaLabel: 'Reset all filters and search query',
  matchingBadge: (count) => `${count} matching`,
  refreshing: 'Refreshing',
  statsUnavailable: 'Stats unavailable',
  statDash: '—',
  refresh: 'Refresh',
  densityLabel: 'Density',
  densityDefault: 'Default',
  densityCompact: 'Compact',
  moveColumnUp: (label) => `Move column up: ${label}`,
  moveColumnDown: (label) => `Move column down: ${label}`,
  columnWidthNarrow: 'S',
  columnWidthAuto: 'M',
  columnWidthWide: 'L',
  columnWidthGroupLabel: (label) => `Column width preset: ${label}`,
  resetDefaultView: 'Reset default view',
  selectCurrentPage: 'Select current page',
  deselectCurrentPage: 'Deselect current page',
  selectRow: (label) => `Select ${label}`,
  selectedOnPage: (count) => `${count} selected on page`,
  matchingSummary: (count) => `${count} matching filter`,
  timeRange: {
    ariaLabel: 'Filter by creation time',
    dialogLabel: 'Second-precision creation time range',
    allTime: 'All time',
    localTimeLabel: 'Browser local time',
    startLabel: 'Start (inclusive)',
    endLabel: 'End (inclusive last second)',
    placeholder: 'YYYY-MM-DD HH:mm:ss',
    presets: {
      today: 'Today',
      '7d': 'Last 7d',
      this_week: 'This week',
      '30d': 'Last 30d',
      this_month: 'This month',
    },
    clear: 'All time',
    cancel: 'Cancel',
    confirm: 'Confirm',
    invalidFormat: 'Enter a valid local date & time (YYYY-MM-DD HH:mm:ss).',
    invalidOrder: 'Start time cannot be later than end time.',
    dstNonexistentStart: 'Start local time does not exist due to a DST jump. Please adjust.',
    dstNonexistentEnd: 'End local time does not exist due to a DST jump. Please adjust.',
    dstApplySuggestion: (suggested) => `Use ${suggested}`,
    dstAmbiguousStart: 'Start time is ambiguous due to DST fallback. Choose the UTC offset:',
    dstAmbiguousEnd: 'End time is ambiguous due to DST fallback. Choose the UTC offset:',
    dstEarlier: 'earlier',
    dstLater: 'later',
    exclusiveBoundHint: (from, before) => `Inclusive last second -> query [${from}, ${before})`,
  },
};

export function getWorkbenchCopy(isZh: boolean): WorkbenchCopy {
  return isZh ? ZH_COPY : EN_COPY;
}

export function useWorkbenchCopy(): WorkbenchCopy {
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  return isZh ? ZH_COPY : EN_COPY;
}

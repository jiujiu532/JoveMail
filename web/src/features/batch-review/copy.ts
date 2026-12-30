import { useAppStore } from '../../store';

export function getBatchReviewCopy(zh: boolean) {
  return {
    listToolbarAria: zh ? '批量核对任务筛选与排序工具栏' : 'Batch review tasks toolbar',
    listSearchPlaceholder: zh ? '搜索任务名称或任务 ID…' : 'Search task name or task ID…',
    listSearchAria: zh ? '搜索核对任务' : 'Search review tasks',
    listStatusFilterAria: zh ? '按状态筛选任务' : 'Filter tasks by status',
    listModeFilterAria: zh ? '按模式筛选任务' : 'Filter tasks by mode',
    listSortAria: zh ? '任务排序方式' : 'Sort tasks',
    sortDirectionAsc: zh ? '当前升序，点击切换降序' : 'Ascending, click to switch descending',
    sortDirectionDesc: zh ? '当前降序，点击切换升序' : 'Descending, click to switch ascending',
    listStatusOptions: [
      { value: 'all', label: zh ? '全部状态' : 'All statuses' },
      { value: 'draft', label: zh ? '草稿' : 'Draft' },
      { value: 'partial', label: zh ? '部分已启动' : 'Partially started' },
      { value: 'running', label: zh ? '核对中' : 'Running' },
      { value: 'checking', label: zh ? '截止后补核中' : 'Checking' },
      { value: 'completed', label: zh ? '已结束' : 'Completed' },
      { value: 'stopped', label: zh ? '已终止' : 'Stopped' },
    ] as const,
    listModeOptions: [
      { value: 'all', label: zh ? '全部模式' : 'All modes' },
      { value: 'precise', label: zh ? '精准核对' : 'Precise' },
      { value: 'quick', label: zh ? '快速收信' : 'Quick' },
    ] as const,
    listSortOptions: [
      { value: 'created_at', label: zh ? '创建时间' : 'Created at' },
      { value: 'updated_at', label: zh ? '更新时间' : 'Updated at' },
      { value: 'status', label: zh ? '状态' : 'Status' },
      { value: 'id', label: zh ? '任务 ID' : 'Task ID' },
    ] as const,
    listTableAria: zh ? '批量核对任务列表' : 'Batch review tasks table',
    colTask: zh ? '任务' : 'Task',
    colMode: zh ? '模式' : 'Mode',
    colStatus: zh ? '状态' : 'Status',
    colProgress: zh ? '核对进度' : 'Progress',
    colCreated: zh ? '创建时间' : 'Created At',
    colActions: zh ? '操作' : 'Actions',
    openAction: zh ? '查看详情' : 'View',
    statAllTasks: zh ? '全部任务' : 'All tasks',
    statInProgress: zh ? '进行中' : 'In progress',
    statCompleted: zh ? '已完成' : 'Completed',
    statDraft: zh ? '草稿' : 'Draft',
    statStopped: zh ? '已终止' : 'Stopped',
    itemsToolbarAria: zh ? '逐址结果筛选与排序工具栏' : 'Address results toolbar',
    itemsSearchPlaceholder: zh ? '搜索目标地址或目标 ID…' : 'Search target email or target ID…',
    itemsSearchAria: zh ? '查找目标地址' : 'Find an address',
    itemsStatusFilterAria: zh ? '按结果状态筛选' : 'Filter by result status',
    itemsCorrectedFilterAria: zh ? '按更正标记筛选' : 'Filter by correction state',
    itemsRoundFilterAria: zh ? '按轮次筛选' : 'Filter by round',
    itemsSortAria: zh ? '结果排序方式' : 'Sort results',
    itemsStatusOptions: [
      { value: 'all', label: zh ? '全部状态' : 'All statuses' },
      { value: 'pending', label: zh ? '未启动' : 'Not started' },
      { value: 'waiting', label: zh ? '等待来信' : 'Waiting' },
      { value: 'review', label: zh ? '待人工核对' : 'Needs review' },
      { value: 'confirmed', label: zh ? '已确认' : 'Confirmed' },
      { value: 'missed', label: zh ? '未见匹配' : 'No match found' },
      { value: 'incomplete', label: zh ? '核对不完整' : 'Incomplete' },
      { value: 'stopped', label: zh ? '已终止' : 'Stopped' },
    ] as const,
    itemsCorrectedOptions: [
      { value: 'all', label: zh ? '全部更正状态' : 'All corrections' },
      { value: 'true', label: zh ? '仅已更正' : 'Corrected only' },
      { value: 'false', label: zh ? '未更正' : 'Uncorrected' },
    ] as const,
    itemsSortOptions: [
      { value: 'id', label: zh ? '添加顺序' : 'Order' },
      { value: 'email', label: zh ? '目标地址' : 'Email' },
      { value: 'status', label: zh ? '状态' : 'Status' },
    ] as const,
    allRounds: zh ? '全部轮次' : 'All rounds',
    roundOption: (id: number) => (zh ? `轮次 #${id}` : `Round #${id}`),
    itemsStatsAria: zh ? '逐址结果跨页统计' : 'Address results summary',
    statTotalTargets: zh ? '总地址' : 'Total',
    statConfirmed: zh ? '已确认' : 'Confirmed',
    statReview: zh ? '待人工核对' : 'Needs review',
    statPending: zh ? '未启动' : 'Not started',
    statWaiting: zh ? '等待来信' : 'Waiting',
    statCorrected: zh ? '已更正' : 'Corrected',
    itemsLoadError: zh ? '逐址结果加载失败，请重试。' : 'Failed to load address results. Please retry.',
    itemsEmptyFiltered: zh ? '没有符合筛选条件的地址' : 'No addresses match these filters',
    itemsEmptyFilteredDesc: zh
      ? '尝试调整搜索关键词、状态、更正或轮次筛选。'
      : 'Try adjusting the search keyword, status, correction, or round filters.',
    itemsEmptyAll: zh ? '当前任务暂无目标地址' : 'No target addresses in this task',
  };
}

export function useBatchReviewCopy() {
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  return { zh, copy: getBatchReviewCopy(zh) };
}

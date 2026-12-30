import { useAppStore } from '../../store';

export function getDonateCopy(zh: boolean) {
  return {
    pageTitle: zh ? '我的捐域' : 'My Donations',
    pageHint: zh
      ? '查看本人捐域成长进度、使用永久抽数，以及管理每一笔在池与历史捐赠记录。'
      : 'Track your donation growth, use permanent draws, and manage active or past donation records.',
    rulesTip: zh
      ? '仅可捐赠直接注册在顶级域下的两段式域名；请先核对原邮件服务并配置 @ 与 * 两条 MX 记录。每满 24 小时合格供给累计 1 天（多域重叠只计一次）。抽奖次数永久有效，退出后仍可使用。'
      : 'Donate a two-label registrable domain after verifying @ and * MX records. One growth day is earned per 24h of eligible supply (overlapping domains count once). Draws never expire, even after withdrawal.',
    rulesAriaLabel: zh ? '捐域成长规则说明' : 'Donation growth rules',
    goToDomains: zh ? '前往我的域名' : 'Go to My Domains',
    viewDonationRecord: zh ? '查看捐赠记录' : 'View donation',
    growthHeading: zh ? '账号成长与抽奖' : 'Account Growth & Draws',
    kpiLevel: zh ? '当前等级与系数' : 'Level & Multiplier',
    kpiMaxTier: zh ? '已达最高系数档位' : 'Max multiplier tier',
    kpiDaysToNext: (name: string, days: number) =>
      zh ? `距 ${name} 还差 ${days} 天` : `${days}d to ${name}`,
    kpiGrowthDays: zh ? '累计合格天数' : 'Eligible Days',
    kpiDayUnit: zh ? ' 天' : ' d',
    kpiAccruing: zh ? '累计中' : 'Accruing',
    kpiIdle: zh ? '未累计' : 'Idle',
    kpiBonusDays: (days: number) =>
      zh ? `含抽奖加成 +${days} 天` : `Includes +${days}d bonus`,
    kpiDailyRule: zh ? '每满 24h 合格供给计 1 天' : '1 day per 24h eligible supply',
    kpiViolations: zh ? '有效违规' : 'Active Violations',
    kpiBlocked: zh ? '暂停新增' : 'Paused',
    kpiHasViolations: zh ? '有记录' : 'Active',
    kpiClear: zh ? '正常' : 'Clear',
    kpiBlockedSub: zh ? '达到阈值，暂停新增捐赠' : 'Limit reached; new donations paused',
    kpiAllowedSub: (limit: number) =>
      zh ? `上限 ${limit} 次内可正常捐赠` : `Up to ${limit} active allowed`,
    kpiDraws: zh ? '可用永久抽数' : 'Permanent Draws',
    kpiDrawUnit: zh ? '次' : 'left',
    kpiDrawsSub: zh ? '永久有效，退出后仍可使用' : 'Never expire, even after exit',
    mxBadge: zh ? '双 MX 要求' : 'MX Records',
    copyTarget: zh ? '复制目标' : 'Copy target',
    copied: zh ? '已复制' : 'Copied',
    violationsTitle: zh ? '当前生效的违规记录' : 'Active violation records',
    violationMx: zh ? 'MX 逾期退池' : 'MX grace period expired',
    violationEarly: zh ? '提前撤回' : 'Early withdrawal',
    expiresAt: zh ? '到期' : 'Expires',
    prizeNotConfigured: zh
      ? '站长尚未配置有效奖励和奖池。'
      : 'Rewards and prizes have not been configured.',
    latestDraw: zh ? '最近抽奖' : 'Latest draw',
    drawCheckError: zh
      ? '抽奖结果待核对，请刷新查看剩余次数和最近结果。'
      : 'Refresh to check your remaining draws and latest result.',
    meLoadError: zh
      ? '账号成长与抽奖信息加载失败，请重试。'
      : 'Failed to load donation growth & draws. Please retry.',
    toolbarAriaLabel: zh ? '我的捐域筛选与排序工具栏' : 'My donations filter and sort toolbar',
    searchPlaceholder: zh ? '搜索域名或记录 ID…' : 'Search domain or ledger ID…',
    searchAriaLabel: zh ? '搜索本人捐赠记录' : 'Search your donation records',
    statusFilterAria: zh ? '按在池状态筛选' : 'Filter by pool status',
    eventFilterAria: zh ? '按结算进度筛选' : 'Filter by reward progress',
    sortAria: zh ? '排序字段' : 'Sort field',
    sortDirectionAsc: zh ? '当前升序，点击切换降序' : 'Ascending, click to switch descending',
    sortDirectionDesc: zh ? '当前降序，点击切换升序' : 'Descending, click to switch ascending',
    statusOptions: [
      { value: 'all', label: zh ? '全部状态' : 'All statuses' },
      { value: 'active', label: zh ? '在池中' : 'Active in pool' },
      { value: 'exited_user', label: zh ? '用户撤回' : 'Withdrawn' },
      { value: 'exited_mx', label: zh ? 'MX 异常退池' : 'MX exited' },
      { value: 'exited_admin', label: zh ? '管理移除' : 'Admin removed' },
    ] as const,
    eventOptions: [
      { value: 'all', label: zh ? '全部阶段' : 'All stages' },
      { value: 'cooling', label: zh ? '冷静期累计' : 'Cooling' },
      { value: 'qualified', label: zh ? '已达标待发' : 'Qualified' },
      { value: 'granted', label: zh ? '奖励已发' : 'Granted' },
      { value: 'paused', label: zh ? 'MX 暂停修复' : 'Paused' },
      { value: 'exited', label: zh ? '已退池' : 'Exited' },
    ] as const,
    sortOptions: [
      { value: 'created_at', label: zh ? '捐赠时间' : 'Donated at' },
      { value: 'eligible_from', label: zh ? '预计满期' : 'Eligible from' },
      { value: 'reward_cents', label: zh ? '奖励余额' : 'Reward balance' },
      { value: 'status', label: zh ? '状态' : 'Status' },
      { value: 'id', label: zh ? '记录 ID' : 'Ledger ID' },
    ] as const,
    statsAria: zh ? '捐赠记录汇总' : 'Donation records summary',
    statTotal: zh ? '总记录' : 'Total',
    statActive: zh ? '在池' : 'Active',
    statCooling: zh ? '累计中' : 'Cooling',
    statQualified: zh ? '待发放' : 'Qualified',
    statGranted: zh ? '已发放' : 'Granted',
    statPaused: zh ? '暂停修复' : 'Paused',
    statExited: zh ? '已退池' : 'Exited',
    focusLedgerNotice: (id: string) =>
      zh ? `当前已定位到捐赠记录 #${id}` : `Focused on donation record #${id}`,
    focusDomainNotice: (id: string) =>
      zh ? `当前仅查看域名 #${id} 的捐赠记录` : `Filtered to donation records for domain #${id}`,
    clearFocus: zh ? '清除定位，查看全部' : 'Clear focus and view all',
    tableAria: zh ? '我的捐赠记录列表' : 'My donation records table',
    colDomain: zh ? '域名与记录' : 'Domain & Record',
    colStatus: zh ? '状态与进度' : 'Status & Progress',
    colReward: zh ? '本次奖励' : 'Reward',
    colEligible: zh ? '满期 / 承诺期' : 'Qualification / Commit',
    colCreated: zh ? '捐赠时间' : 'Donated At',
    colActions: zh ? '操作' : 'Actions',
    growthOnly: zh ? '仅计成长' : 'Growth only',
    growthOnlyDetail: zh ? '再次捐赠，仅计成长' : 'Repeat donation, growth only',
    statusActive: zh ? '在池中' : 'Active',
    statusExitedUser: zh ? '已撤回' : 'Withdrawn',
    statusExitedMx: zh ? 'MX 退池' : 'MX exited',
    statusExitedAdmin: zh ? '管理移除' : 'Admin removed',
    eventPaused: zh ? '暂停修复' : 'Paused',
    eventSuspended: zh ? '暂停新建' : 'New paused',
    eventGranted: zh ? '奖励已发' : 'Granted',
    eventPendingGrant: zh ? '待发放' : 'Pending grant',
    eventQualified: zh ? '已满期' : 'Qualified',
    eventCooling: zh ? '累计中' : 'Cooling',
    loadError: zh ? '捐赠记录加载失败，请重试。' : 'Failed to load donation records. Please retry.',
    emptyTitle: zh ? '还没有捐赠记录' : 'No donation records yet',
    emptyDescription: zh
      ? '前往「我的域名」选择已完成双 MX 验证的自有域名捐入站点池，即可累计成长天数与获取永久抽数。'
      : 'Go to My Domains to donate a verified two-label domain and start earning growth days and permanent draws.',
    emptyFilteredTitle: zh ? '没有符合筛选条件的捐赠记录' : 'No donation records match your filters',
    emptyFilteredDescription: zh
      ? '尝试调整时间范围、关键词或状态筛选，或一键重置条件。'
      : 'Try adjusting the time range, search keyword, or status filters, or reset all filters.',
    emptyFocusTitle: zh ? '未找到对应的本人捐赠记录' : 'Focused donation record not found',
    emptyFocusDescription: zh
      ? '该记录可能不存在或不属于当前账号。可清除定位返回全部记录。'
      : 'This record may not exist or belong to your account. Clear focus to view all records.',
    leaveConflict: zh
      ? '捐赠记录已变更，请核对最新记录后再撤回。'
      : 'Donation record changed. Review the latest entry before withdrawing.',
    commitUntil: (dt: string) => (zh ? `承诺截止 ${dt}` : `Commit until ${dt}`),
    eligibleFrom: (dt: string) => (zh ? `预计满期 ${dt}` : `Eligible ${dt}`),
    qualifiedAt: (dt: string) => (zh ? `达标于 ${dt}` : `Qualified ${dt}`),
    exitedAt: (dt: string) => (zh ? `退池于 ${dt}` : `Exited ${dt}`),
    repairUntil: (dt: string) => (zh ? `修复截止 ${dt}` : `Repair by ${dt}`),
  };
}

export function useDonateCopy() {
  const zh = useAppStore((s) => s.language) === 'zh-CN';
  return { zh, copy: getDonateCopy(zh) };
}

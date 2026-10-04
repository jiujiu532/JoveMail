export type HelpBlock = {
  title: string;
  summary: string;
  steps: string[];
  tips: string[];
};

export function formatHelpBlock(
  block: HelpBlock,
  labels: { howTo?: string; notes?: string } = {}
): string {
  const howTo = labels.howTo || '怎么用';
  const notes = labels.notes || '注意';
  const steps = block.steps.map((step, index) => `${index + 1}. ${step}`).join('\n');
  const tips = block.tips.map((tip) => `• ${tip}`).join('\n');
  return `${block.summary}\n\n${howTo}：\n${steps}\n\n${notes}：\n${tips}`;
}

export const extractorHelp: HelpBlock = {
  title: '提取规则',
  summary: '从本地 SMTP 收到的邮件里，用正则自动抓验证码、链接等关键字段，省去人工翻邮件。',
  steps: [
    '填写规则名称和正则，例如 \\d{6} 匹配 6 位数字验证码。',
    '可选：限制发件人或主题关键词，减少误匹配。',
    '点击「新增规则」。之后每封新邮件入库时会自动跑规则。',
    '在邮件详情或 API 中查看提取结果。'
  ],
  tips: [
    '只作用于本系统 SMTP 入站邮件，不直接改外部连接邮箱内容。',
    '正则过宽会误抓；建议先加主题/发件人范围。'
  ]
};

export const automationGuideSteps = [
  {
    id: 'extractor-rules' as const,
    page: 'extractor-rules' as const,
    title: '提取规则：自动抓验证码',
    body: '给本地收信加正则规则。例如 \\d{6} 可从主题或正文抓 6 位验证码。'
  },
  {
    id: 'external-accounts' as const,
    page: 'external-accounts' as const,
    title: '外部邮箱：绑定自己的号',
    body: '在外部邮箱导入或绑定自己的 Gmail / Outlook。读信请到「高级邮箱 · 我的高级」，这里不承担收件箱。'
  },
  {
    id: 'advanced-mailboxes' as const,
    page: 'advanced-mailboxes' as const,
    title: '高级邮箱：读外部真号',
    body: '本站高级要等管理员开售。现在只能看自己绑过的号。'
  },
  {
    id: 'api-keys' as const,
    page: 'api-keys' as const,
    title: 'API 密钥：给脚本用的口令',
    body: '在自动化组创建密钥。明文只出现一次，之后列表只留前缀。'
  }
];

export const AUTOMATION_GUIDE_KEY = 'jovemail.automationGuide.v1';

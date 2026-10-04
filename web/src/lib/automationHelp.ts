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

export const gmailHelp: HelpBlock = {
  title: 'Gmail 邮箱管理',
  summary: '连接 Gmail IMAP（高级可选通用 IMAP）。导入邮件按连接隔离阅读，不进入本地域名收件箱授权。',
  steps: [
    '批量导入账号格式（每行一条）：邮箱----AppPassword',
    '示例：you@gmail.com----xxxx xxxx xxxx xxxx',
    '手动添加：默认 Gmail IMAP；高级选项可勾选「通用 IMAP」。',
    '添加或导入后点「同步」，在连接行打开「邮件」阅读。'
  ],
  tips: [
    '字段分隔必须是四个短横线 ----。',
    'Gmail 使用 Google 应用专用密码（App Password）。',
    '凭据加密保存，页面不会再次完整回显。'
  ]
};

export const outlookHelp: HelpBlock = {
  title: 'Outlook 邮箱管理',
  summary: '连接 Microsoft Graph 或 Microsoft IMAP。手动填写 client_id 与 refresh_token。',
  steps: [
    '批量导入：邮箱----client_id----refresh_token（或带密码四段）。',
    '手动添加后点同步；需重新授权时用「凭证」更新。'
  ],
  tips: [
    '字段分隔必须是四个短横线 ----。',
    '不支持交互式 OAuth 回调。'
  ]
};

export const remoteHelp: HelpBlock = gmailHelp;

export const dnsHelp: HelpBlock = {
  title: 'DNS 管理',
  summary:
    '完整对接 Cloudflare / Spaceship：校验凭据、列 Zone、读现网记录、diff 预览 create/update/delete，再 Apply。域名登记仍在「我的域名」。',
  steps: [
    '添加账号：CF 可用 API Token 或 Global API Key+Email；Spaceship 用 API Key+Secret。',
    '选中账号后「校验凭据」「刷新 Zone」，选择或手填域名 / Zone ID。',
    '查看现网记录；编辑期望记录，或点「JoveMail MX 模板」。',
    '「预览 Diff」生成 create/update/delete；确认后在 Change-sets 列表 Apply。勾选「替换全部 MX」才会删除多余 MX。'
  ],
  tips: [
    '不负责 Spaceship→Cloudflare 迁站。',
    'Apply 按 diff 执行，含删除操作时请仔细看预览。',
    'Token 需 DNS 读/写权限；与「我的域名」配合才完整收信。'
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

import { useState } from 'react';
import { ArrowUpRight, Check, Copy, Mail, ShieldCheck, Terminal } from 'lucide-react';
import { useCopyState } from '../../hooks/useCopyState';
import { copy } from '../../lib/clipboard';
import { useText } from '../../locales';
import { useAppStore } from '../../store';

type DemoMessage = {
  id: string;
  mailboxPrefix: string;
  mailboxLabelZh: string;
  mailboxLabelEn: string;
  fromName: string;
  fromAddress: string;
  subjectZh: string;
  subjectEn: string;
  bodyZh: string;
  bodyEn: string;
  code: string | null;
  timeZh: string;
  timeEn: string;
  tagZh: string;
  tagEn: string;
};

const DEMO_MESSAGES: DemoMessage[] = [
  {
    id: 'verify',
    mailboxPrefix: 'verify',
    mailboxLabelZh: '注册验证',
    mailboxLabelEn: 'Auth verify',
    fromName: 'GitHub',
    fromAddress: 'noreply@github.com',
    subjectZh: '你的登录验证码是 482910',
    subjectEn: 'Your verification code is 482910',
    bodyZh: '请使用下方 6 位动态验证码完成工作区设备确认，10 分钟内有效。如非本人操作可忽略此邮件。',
    bodyEn: 'Enter the 6-digit code below to confirm your workspace login. The code expires in 10 minutes.',
    code: '482910',
    timeZh: '刚刚',
    timeEn: 'Just now',
    tagZh: '自动提取',
    tagEn: 'Auto-extracted'
  },
  {
    id: 'ci-bot',
    mailboxPrefix: 'ci-bot',
    mailboxLabelZh: 'CI 自动化',
    mailboxLabelEn: 'CI runner',
    fromName: 'Deploy Bot',
    fromAddress: 'alerts@pipeline.dev',
    subjectZh: '[E2E #418] 邮件收信契约校验通过',
    subjectEn: '[E2E #418] Mail intake contract passed',
    bodyZh: '已通过 X-API-Key 在 180ms 内拉取最新未读邮件并校验正文与附件摘要，流水线已继续执行。',
    bodyEn: 'Fetched latest unread message via X-API-Key in 180ms and verified body & attachments.',
    code: '739204',
    timeZh: '2 分钟前',
    timeEn: '2m ago',
    tagZh: 'Webhook 推送',
    tagEn: 'Webhook'
  },
  {
    id: 'team',
    mailboxPrefix: 'billing',
    mailboxLabelZh: '团队共享',
    mailboxLabelEn: 'Shared team',
    fromName: 'Cloud Billing',
    fromAddress: 'receipts@cloud-infra.io',
    subjectZh: '4 月云主机结算单已生成（只读共享）',
    subjectEn: 'April infrastructure invoice ready',
    bodyZh: '本收件箱已通过只读分享链接同步给财务协作者，可随时撤销访问且不暴露主控台权限。',
    bodyEn: 'Shared via a revocable read-only link with finance collaborators without exposing console access.',
    code: null,
    timeZh: '14 分钟前',
    timeEn: '14m ago',
    tagZh: '只读分享',
    tagEn: 'Read-only'
  }
];

type LandingMailStageProps = {
  mxTarget: string;
};

/**
 * 官网首屏暖纸叠层交互式收信与 API 实景卡：
 * 以通透暖白棉纸质感与细腻叠层阴影呈现「MX 接入 → 自动提取验证码 → 同源 JSON 响应」，
 * 亮色模式完全摒弃沉重黑底块，自然融入暖牛皮纸色系。
 */
export function LandingMailStage({ mxTarget }: LandingMailStageProps) {
  const text = useText();
  const language = useAppStore((s) => s.language);
  const isZh = language === 'zh-CN';
  const [activeId, setActiveId] = useState<string>(DEMO_MESSAGES[0].id);
  const [codeCopied, markCodeCopied] = useCopyState();

  const active = DEMO_MESSAGES.find((item) => item.id === activeId) ?? DEMO_MESSAGES[0];
  const domainSuffix = mxTarget.replace(/^mail\./i, '') || 'example.com';
  const fullRecipient = `${active.mailboxPrefix}@${domainSuffix}`;
  const activeSubject = isZh ? active.subjectZh : active.subjectEn;
  const activeBody = isZh ? active.bodyZh : active.bodyEn;
  const activeTime = isZh ? active.timeZh : active.timeEn;
  const activeTag = isZh ? active.tagZh : active.tagEn;

  return (
    <div className="landing-paper-stage" aria-label={text.login.previewTitle}>
      <div className="landing-paper-backplate" aria-hidden="true" />
      <div className="landing-paper-sheet">
        {/* 顶栏：MX 域名状态 + 轻盈场景切换 */}
        <div className="landing-paper-head">
          <span className="landing-paper-domain">
            <ShieldCheck size={14} aria-hidden="true" />
            <code>{mxTarget}</code>
          </span>
          <div className="landing-paper-tabs" role="tablist" aria-label={text.login.flowMailbox}>
            {DEMO_MESSAGES.map((item) => {
              const selected = item.id === active.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`landing-paper-tab${selected ? ' is-active' : ''}`}
                  onClick={() => setActiveId(item.id)}
                >
                  {isZh ? item.mailboxLabelZh : item.mailboxLabelEn}
                </button>
              );
            })}
          </div>
        </div>

        {/* 主读信纸面 */}
        <div className="landing-paper-mail" role="tabpanel">
          <div className="landing-paper-mail-top">
            <span className="landing-paper-sender">
              <Mail size={13} aria-hidden="true" />
              <b>{active.fromName}</b>
              <span className="landing-paper-sender-addr">{active.fromAddress}</span>
            </span>
            <span className="landing-paper-tag">{activeTag}</span>
          </div>

          <h3 className="landing-paper-subject">{activeSubject}</h3>

          <div className="landing-paper-recipient">
            <span>{isZh ? '收件邮箱' : 'To'}</span>
            <code>{fullRecipient}</code>
            <span className="landing-paper-time">{activeTime}</span>
          </div>

          {active.code && (
            <div className="landing-paper-otp">
              <div className="landing-paper-otp-meta">
                <span>{isZh ? '自动提取验证码' : 'Verification code'}</span>
                <strong>{active.code.slice(0, 3)} {active.code.slice(3)}</strong>
              </div>
              <button
                type="button"
                className={`landing-paper-otp-copy${codeCopied ? ' is-copied' : ''}`}
                onClick={() => {
                  if (!active.code) return;
                  void copy(active.code, { toastMessage: text.common.copied }).then((ok) => {
                    if (ok) markCodeCopied();
                  });
                }}
              >
                {codeCopied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                <span>{codeCopied ? text.common.copied : text.common.copy}</span>
              </button>
            </div>
          )}

          <p className="landing-paper-body">{activeBody}</p>
        </div>

        {/* 暖羊皮纸同源 API 响应区（亮色模式暖纸深咖语法高亮，彻底去黑块） */}
        <div className="landing-paper-api">
          <div className="landing-paper-api-head">
            <span className="landing-paper-api-route">
              <Terminal size={13} aria-hidden="true" />
              <code>GET /api/emails</code>
            </span>
            <span className="landing-paper-api-status">200 OK</span>
            <a className="landing-paper-api-link" href="/docs">
              <span>{text.publicNav.docs}</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </a>
          </div>
          <pre className="landing-paper-json">
            <code>
              <span className="tok-punct">{'{'}</span>{' '}
              <span className="tok-key">&quot;ok&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-bool">true</span>
              <span className="tok-punct">, </span>
              <span className="tok-key">&quot;data&quot;</span>
              <span className="tok-punct">: {'{'} </span>
              <span className="tok-key">&quot;total&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-num">1</span>
              <span className="tok-punct">, </span>
              <span className="tok-key">&quot;items&quot;</span>
              <span className="tok-punct">: [{'{'}</span>
              {'\n  '}
              <span className="tok-key">&quot;recipient&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-str">&quot;{fullRecipient}&quot;</span>
              <span className="tok-punct">,</span>
              {'\n  '}
              <span className="tok-key">&quot;subject&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-str">&quot;{activeSubject}&quot;</span>
              <span className="tok-punct">,</span>
              {'\n  '}
              <span className="tok-key">&quot;seen&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-bool">false</span>
              {'\n'}
              <span className="tok-punct">{'}]}] }'}</span>
            </code>
          </pre>
        </div>
      </div>
    </div>
  );
}

import { useState } from 'react';
import { ArrowUpRight, Check, Copy, Inbox, Mail, ShieldCheck, Terminal } from 'lucide-react';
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
    mailboxLabelZh: '注册验证箱',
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
 * 官网首屏交互式收信与 API 实景舞台：
 * 直观呈现「自有域名 MX 接入 → 实时收信提取验证码 → 同源 X-API-Key 响应」的完整产品机制。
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
    <div className="landing-stage" aria-label={text.login.previewTitle}>
      <div className="landing-stage-chrome">
        <div className="landing-stage-chrome-left">
          <span className="landing-stage-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className="landing-stage-domain">
            <ShieldCheck size={13} aria-hidden="true" />
            <code>{mxTarget}</code>
          </span>
        </div>
        <div className="landing-stage-chrome-right">
          <span className="landing-stage-live-badge">
            <i aria-hidden="true" />
            {isZh ? '交互示例 · MX 收信即 API' : 'Interactive demo · MX to API'}
          </span>
        </div>
      </div>

      <div className="landing-stage-body">
        {/* 左栏：可点击切换的收信邮箱列表 */}
        <div className="landing-stage-rail" role="tablist" aria-label={text.login.flowMailbox}>
          <div className="landing-stage-pane-title">
            <Inbox size={13} aria-hidden="true" />
            <span>{isZh ? '域名邮箱' : 'Mailboxes'}</span>
            <b>3</b>
          </div>
          <div className="landing-stage-list">
            {DEMO_MESSAGES.map((item) => {
              const selected = item.id === active.id;
              const address = `${item.mailboxPrefix}@${domainSuffix}`;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`landing-stage-mailbox${selected ? ' is-active' : ''}`}
                  onClick={() => setActiveId(item.id)}
                >
                  <div className="landing-stage-mailbox-top">
                    <span className="landing-stage-mailbox-name">{isZh ? item.mailboxLabelZh : item.mailboxLabelEn}</span>
                    <span className="landing-stage-mailbox-time">{isZh ? item.timeZh : item.timeEn}</span>
                  </div>
                  <code className="landing-stage-mailbox-addr">{address}</code>
                </button>
              );
            })}
          </div>
        </div>

        {/* 中栏：实时邮件阅读与验证码自动提取 */}
        <div className="landing-stage-reader" role="tabpanel">
          <div className="landing-stage-pane-title">
            <Mail size={13} aria-hidden="true" />
            <span>{active.fromName}</span>
            <span className="landing-stage-tag">{activeTag}</span>
          </div>

          <div className="landing-stage-msg-head">
            <h3>{activeSubject}</h3>
            <div className="landing-stage-msg-meta">
              <span>{active.fromAddress}</span>
              <span aria-hidden="true">→</span>
              <code>{fullRecipient}</code>
              <span className="landing-stage-msg-time">{activeTime}</span>
            </div>
          </div>

          {active.code && (
            <div className="landing-stage-otp">
              <div className="landing-stage-otp-left">
                <span>{isZh ? '提取验证码' : 'Verification code'}</span>
                <strong>{active.code.slice(0, 3)} {active.code.slice(3)}</strong>
              </div>
              <button
                type="button"
                className={`landing-stage-otp-copy${codeCopied ? ' is-copied' : ''}`}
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

          <p className="landing-stage-msg-body">{activeBody}</p>
        </div>

        {/* 右栏：同源 API JSON 实时映射 */}
        <div className="landing-stage-api">
          <div className="landing-stage-pane-title">
            <Terminal size={13} aria-hidden="true" />
            <code>GET /api/emails</code>
            <span className="landing-stage-status">200 OK</span>
          </div>
          <pre className="landing-stage-json">
            <code>
              <span className="tok-punct">{'{'}</span>
              {'\n  '}
              <span className="tok-key">&quot;ok&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-bool">true</span>
              <span className="tok-punct">,</span>
              {'\n  '}
              <span className="tok-key">&quot;data&quot;</span>
              <span className="tok-punct">: {'{'}</span>
              {'\n    '}
              <span className="tok-key">&quot;items&quot;</span>
              <span className="tok-punct">: [{'{'}</span>
              {'\n      '}
              <span className="tok-key">&quot;recipient&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-str">&quot;{fullRecipient}&quot;</span>
              <span className="tok-punct">,</span>
              {'\n      '}
              <span className="tok-key">&quot;from_address&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-str">&quot;{active.fromAddress}&quot;</span>
              <span className="tok-punct">,</span>
              {'\n      '}
              <span className="tok-key">&quot;subject&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-str">&quot;{activeSubject}&quot;</span>
              <span className="tok-punct">,</span>
              {'\n      '}
              <span className="tok-key">&quot;seen&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-bool">false</span>
              {'\n    '}
              <span className="tok-punct">{'}'}],</span>
              {'\n    '}
              <span className="tok-key">&quot;total&quot;</span>
              <span className="tok-punct">: </span>
              <span className="tok-num">1</span>
              {'\n  '}
              <span className="tok-punct">{'}'}</span>
              {'\n'}
              <span className="tok-punct">{'}'}</span>
            </code>
          </pre>
          <div className="landing-stage-api-foot">
            <code>X-API-Key: key-jovemail-***</code>
            <a href="/docs">
              <span>{text.publicNav.docs}</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

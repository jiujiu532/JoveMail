import { ArrowDown, ArrowRight, Ban, CheckCircle2, Clock3, Mail, RefreshCw, Server } from 'lucide-react';

export function MailPlanesDiagram() {
  return (
    <div className="api-docs-plane-diagram" role="img" aria-label="两个邮件平面关系图">
      <div className="api-docs-plane-card">
        <div className="api-docs-plane-card-head">
          <Server size={16} />
          <strong>首方邮件 / 本地域邮件</strong>
        </div>
        <ul>
          <li>本地域名 MX → SMTP → spool</li>
          <li>Message.remote_connection_id = NULL</li>
          <li>认证：API Key 或 Web 会话</li>
          <li>读取：`/api/emails*`、`/api/emails/next`</li>
        </ul>
      </div>
      <div className="api-docs-plane-divider" aria-hidden="true">
        <Ban size={16} />
        <span>不可混用</span>
      </div>
      <div className="api-docs-plane-card">
        <div className="api-docs-plane-card-head">
          <Mail size={16} />
          <strong>远程邮件 / 外部邮箱</strong>
        </div>
        <ul>
          <li>Gmail / Outlook 由 remotesync 拉取</li>
          <li>Message.remote_connection_id 非空</li>
          <li>管理连接：仅 Web 会话</li>
          <li>自动化取信：`/api/remote-mail*`</li>
        </ul>
      </div>
    </div>
  );
}

export function VerificationPollingDiagram() {
  const steps = [
    { title: '生成邮箱', desc: 'POST /api/generate-email，拿到临时地址' },
    { title: '轮询未读', desc: '每 3 秒 GET /api/emails/next?email=...' },
    { title: 'has_email=false', desc: '继续等待，最长约 120 秒', loop: true },
    { title: 'has_email=true', desc: '邮件已自动标记已读，停止并提取验证码', done: true }
  ];

  return (
    <div className="api-docs-timeline" role="img" aria-label="验证码轮询时序图">
      {steps.map((step, index) => (
        <div key={step.title} className={`api-docs-timeline-step ${step.done ? 'done' : ''} ${step.loop ? 'loop' : ''}`}>
          <div className="api-docs-timeline-marker">
            {step.done ? <CheckCircle2 size={14} /> : step.loop ? <RefreshCw size={14} /> : <span>{index + 1}</span>}
          </div>
          <div className="api-docs-timeline-body">
            <strong>{step.title}</strong>
            <p>{step.desc}</p>
          </div>
        </div>
      ))}
      <div className="api-docs-timeline-note">
        <Clock3 size={14} />
        建议间隔 3 秒；拿到邮件后立刻停止，不要继续空转。
      </div>
    </div>
  );
}

export function PrivateDomainFlowDiagram() {
  const steps = ['添加私有域名', '配置 MX 记录', '验证 / 健康检查', '状态变为已验证', '可用于 generate-email'];

  return (
    <div className="api-docs-flow-row" role="img" aria-label="私有域名生效流程图">
      {steps.map((step, index) => (
        <div key={step} className="api-docs-flow-step-wrap">
          <div className="api-docs-flow-step">
            <span className="api-docs-flow-index">{index + 1}</span>
            <span>{step}</span>
          </div>
          {index < steps.length - 1 && (
            <>
              <ArrowRight className="api-docs-flow-arrow api-docs-flow-arrow-h" size={16} aria-hidden="true" />
              <ArrowDown className="api-docs-flow-arrow api-docs-flow-arrow-v" size={16} aria-hidden="true" />
            </>
          )}
        </div>
      ))}
    </div>
  );
}

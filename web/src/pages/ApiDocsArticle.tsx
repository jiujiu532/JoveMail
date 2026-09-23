import type { ReactNode } from 'react';
import {
  findDocEndpoint,
  type DocEndpoint
} from '../lib/apiDocs';
import type { Language } from '../store';
import { DocsChapter } from '../components/layout/DocsChapterHead';
import {
  MailPlanesDiagram,
  PrivateDomainFlowDiagram,
  VerificationPollingDiagram
} from './ApiDocsDiagrams';
import { ScenarioSection, type ScenarioStep } from './ApiDocsScenario';

export type ApiDocsArticleProps = {
  language: Language;
  apiBase: string;
  tryEndpoints: DocEndpoint[];
  onTryEndpoint?: (endpoint: DocEndpoint) => void;
  tryItSlot?: ReactNode;
  referenceSlot: ReactNode;
  markdownPreviewSlot?: ReactNode;
};

function ep(endpoints: DocEndpoint[], method: string, path: string): DocEndpoint | undefined {
  return findDocEndpoint(endpoints, method, path);
}

export function ApiDocsArticle({
  language,
  apiBase,
  tryEndpoints,
  onTryEndpoint,
  tryItSlot,
  referenceSlot,
  markdownPreviewSlot
}: ApiDocsArticleProps) {
  const scenarioStart = tryItSlot ? 4 : 3;
  const errorsIndex = tryItSlot ? 9 : 8;
  const available = ep(tryEndpoints, 'GET', '/api/domains/available');
  const generate = ep(tryEndpoints, 'POST', '/api/generate-email');
  const nextEmail = ep(tryEndpoints, 'GET', '/api/emails/next');
  const listEmails = ep(tryEndpoints, 'GET', '/api/emails');
  const getEmail = ep(tryEndpoints, 'GET', '/api/email/:id');
  const listMailboxes = ep(tryEndpoints, 'GET', '/api/mailboxes');
  const deleteMailbox = ep(tryEndpoints, 'DELETE', '/api/mailboxes/:id');
  const clearEmails = ep(tryEndpoints, 'DELETE', '/api/emails/clear');
  const listRemoteMail = ep(tryEndpoints, 'GET', '/api/remote-mail');
  const nextRemoteMail = ep(tryEndpoints, 'GET', '/api/remote-mail/next');
  const getRemoteMail = ep(tryEndpoints, 'GET', '/api/remote-mail/messages/:message_id');
  const listRemoteAccounts = ep(tryEndpoints, 'GET', '/api/remote-mail/accounts');
  const getShared = ep(tryEndpoints, 'GET', '/api/shared/:token');
  const listSharedMsgs = ep(tryEndpoints, 'GET', '/api/shared/:token/messages');
  const getSharedMsg = ep(tryEndpoints, 'GET', '/api/shared/:token/messages/:message_id');

  const verificationSteps: ScenarioStep[] = [
    {
      id: 'scenario-verification-code-domains',
      title: '查可用域名',
      description: '调用 GET /api/domains/available，从 public_domains / private_domains 中选一个可投递域名。',
      endpoint: available
    },
    {
      id: 'scenario-verification-code-generate',
      title: '生成临时邮箱',
      description: '调用 POST /api/generate-email 拿到地址；新建通常返回 201，复用已有地址可能 200 且 reuse=true。',
      endpoint: generate
    },
    {
      id: 'scenario-verification-code-poll',
      title: '轮询下一封未读',
      description: '每 3 秒调用 GET /api/emails/next?email=...，最长约 120 秒。has_email=true 时邮件已自动标记已读。',
      endpoint: nextEmail,
      note: '验证码轮询优先用 next，不要用列表接口假装“等下一封”。'
    },
    {
      id: 'scenario-verification-code-read',
      title: '（可选）按 ID 复查全文',
      description: '需要重读 subject / text_content / 已清洗 html_content 时，再调 GET /api/email/:id。',
      endpoint: getEmail
    }
  ];

  const bulkSteps: ScenarioStep[] = [
    {
      id: 'scenario-bulk-mailbox-domains',
      title: '确认目标域名',
      description: '批量前先确认域名在 available 列表中，私有域需已完成 MX 验证。',
      endpoint: available
    },
    {
      id: 'scenario-bulk-mailbox-generate',
      title: '循环生成邮箱',
      description: '单次 generate-email 只创建一个地址；批量时在脚本里循环并改 prefix / domain。',
      endpoint: generate
    },
    {
      id: 'scenario-bulk-mailbox-list',
      title: '分页列出邮箱',
      description: 'GET /api/mailboxes 用 page / per_page / q 核对已创建记录。',
      endpoint: listMailboxes
    },
    {
      id: 'scenario-bulk-mailbox-clear',
      title: '按需清空邮件',
      description: '只删邮件、保留邮箱：DELETE /api/emails/clear?email=...',
      endpoint: clearEmails
    },
    {
      id: 'scenario-bulk-mailbox-delete',
      title: '按需删除邮箱',
      description: '删除邮箱记录及已存邮件：DELETE /api/mailboxes/:id。',
      endpoint: deleteMailbox
    }
  ];

  const remoteSteps: ScenarioStep[] = [
    {
      id: 'scenario-remote-mailbox-create',
      title: '会话侧创建 / 批量导入连接',
      description: '在 Web 控制台完成 Gmail/Outlook 连接创建与同步。单批导入上限 50，超限 400，不会静默截断。',
      sessionOnly: true,
      note: '连接管理是 Web 会话端点，不能指望 X-API-Key。'
    },
    {
      id: 'scenario-remote-mailbox-accounts',
      title: '自动化：列账号池',
      description: 'GET /api/remote-mail/accounts 列出当前拥有者的远程连接（无 secret）。',
      endpoint: listRemoteAccounts
    },
    {
      id: 'scenario-remote-mailbox-list',
      title: '自动化：实时取信',
      description: 'GET /api/remote-mail?email=... 按主地址或本地查询别名实时 Graph/IMAP 取信。',
      endpoint: listRemoteMail,
      note: '不要用本地域 /api/emails* 去读远程邮件。'
    },
    {
      id: 'scenario-remote-mailbox-next',
      title: '自动化：下一封远程未读',
      description: 'GET /api/remote-mail/next 优先返回未读，适合验证码类轮询。',
      endpoint: nextRemoteMail
    },
    {
      id: 'scenario-remote-mailbox-detail',
      title: '自动化：已导入详情',
      description: 'GET /api/remote-mail/messages/:message_id 读取 owner 下 remote_connection_id 非空的导入邮件。',
      endpoint: getRemoteMail
    }
  ];

  const shareSteps: ScenarioStep[] = [
    {
      id: 'scenario-share-generate',
      title: '生成邮箱并开启分享',
      description: 'API Key 调用 POST /api/generate-email 时设 share=true，同响应返回分享 URL（完整 token/key 通常只出现一次）。',
      endpoint: generate,
      bodyTemplateOverride: `{
  "prefix": "verify",
  "domain": "example.com",
  "address_type": "root",
  "share": true
}`
    },
    {
      id: 'scenario-share-manage',
      title: '（可选）会话侧管理型创建',
      description: '登录控制台创建/轮换/撤销分享链接。管理端点是 Web 会话，不能用 X-API-Key。',
      sessionOnly: true
    },
    {
      id: 'scenario-share-open',
      title: '公开读取分享元数据',
      description: 'GET /api/shared/:token；带正确 query key 后解锁。不要向公开分享端点塞 API Key。',
      endpoint: getShared
    },
    {
      id: 'scenario-share-list',
      title: '公开列出邮件',
      description: 'GET /api/shared/:token/messages?key=... 只读浏览。',
      endpoint: listSharedMsgs
    },
    {
      id: 'scenario-share-message',
      title: '公开读取单封邮件',
      description: 'GET /api/shared/:token/messages/:message_id?key=...。key 错误 401；过期/撤销 410。',
      endpoint: getSharedMsg
    }
  ];

  return (
    <>
      <DocsChapter
        id="quickstart"
        index={1}
        title="快速开始"
        className="api-docs-chapter"
        lead={
          <>
            目标：用 API Key 在约 5 分钟内生成一个邮箱，并读到发往该地址的第一封未读邮件。
            把文档中的 Base URL 换成你自己的 JoveMail 实例地址；请求头统一使用
            {' '}
            <code>X-API-Key: YOUR_KEY</code>
            。
          </>
        }
      >
        <h3>你需要准备什么</h3>
        <ul className="api-docs-bullet-list">
          <li>一份可用的 API Key（控制台创建；明文只在创建时返回一次）。</li>
          <li>Base URL 指向你自己的实例，不要硬编码他人域名。</li>
          <li>自动化只调用标注为 API Key 可调的端点；远程连接管理、分享链接管理等是 Web 会话端点。</li>
        </ul>

        <h3>三步最短路径</h3>
        <ol className="api-docs-step-list">
          <li>
            调用
            {' '}
            <code>GET /api/domains/available</code>
            {' '}
            查看可选公共域名与当前 Key 可访问的私有域名。
            {available && onTryEndpoint && (
              <div className="api-docs-scenario-step-actions">
                <button type="button" className="btn-secondary api-docs-scenario-try-btn" onClick={() => onTryEndpoint(available)}>
                  在试调台打开
                </button>
              </div>
            )}
          </li>
          <li>
            调用
            {' '}
            <code>POST /api/generate-email</code>
            {' '}
            生成邮箱（不传 body 时使用随机公共域名）。
            {generate && onTryEndpoint && (
              <div className="api-docs-scenario-step-actions">
                <button type="button" className="btn-secondary api-docs-scenario-try-btn" onClick={() => onTryEndpoint(generate)}>
                  在试调台打开
                </button>
              </div>
            )}
          </li>
          <li>
            目标站点发信后，循环调用
            {' '}
            <code>GET /api/emails/next</code>
            ，
            <code>has_email=true</code>
            {' '}
            后停止。
            {nextEmail && onTryEndpoint && (
              <div className="api-docs-scenario-step-actions">
                <button type="button" className="btn-secondary api-docs-scenario-try-btn" onClick={() => onTryEndpoint(nextEmail)}>
                  在试调台打开
                </button>
              </div>
            )}
          </li>
        </ol>

        <p>
          建议每 3 秒轮询一次，最长约 120 秒。
          <code>has_email=false</code>
          {' '}
          表示暂无未读；
          <code>has_email=true</code>
          {' '}
          时该邮件已被自动标记已读。
        </p>
      </DocsChapter>

      <DocsChapter
        id="concepts"
        index={2}
        title="核心概念"
        className="api-docs-chapter"
        lead="JoveMail 在同一工作区管理两类邮箱，读取路径互不相通。混用首方与远程平面是最常见的集成错误。"
      >

        <h3>两个邮件平面（不可混用）</h3>
        <MailPlanesDiagram />
        <div className="api-docs-choice-grid">
          <div className="api-docs-choice-card">
            <strong>首方邮件 / 本地域邮件</strong>
            <p>
              本地域名 MX 入站 → spool → 本地 Message（
              <code>remote_connection_id</code>
              {' '}
              为空）。读取：
              <code>/api/emails*</code>
              、
              <code>/api/emails/next</code>
              。
            </p>
          </div>
          <div className="api-docs-choice-card">
            <strong>远程邮件 / 外部邮箱</strong>
            <p>
              已接入的 Gmail / Outlook。连接管理仅 Web 会话；自动化取信只走
              {' '}
              <code>/api/remote-mail*</code>
              。
            </p>
          </div>
        </div>

        <h3>认证方式</h3>
        <ul className="api-docs-bullet-list">
          <li>
            <strong>API Key</strong>
            ：脚本 / Agent 自动化，请求头
            {' '}
            <code>X-API-Key: YOUR_KEY</code>
            。
          </li>
          <li>
            <strong>Web 会话</strong>
            ：登录后的
            {' '}
            <code>jovemail_session</code>
            {' '}
            cookie。域名、远程连接管理、Webhook、分享链接管理等。
          </li>
          <li>
            <strong>公开</strong>
            ：公开元数据与公开分享消费端；分享靠不可猜测 token/key，不要额外塞 API Key。
          </li>
        </ul>
        <p>
          硬边界：远程连接的创建 / 同步 / 管理是 Web 会话端点；API Key 自动化取远程信只走
          {' '}
          <code>/api/remote-mail*</code>
          。用 API Key 去调会话端点只会拿到 401。
        </p>

        <h3>易混端点：列表 vs 下一封未读</h3>
        <div className="api-docs-choice-grid">
          <div className="api-docs-choice-card">
            <strong>
              {listEmails ? `${listEmails.method} ${listEmails.path}` : 'GET /api/emails'}
            </strong>
            <p>浏览历史邮件、不改变已读状态。分页列表，不自动标记已读。</p>
          </div>
          <div className="api-docs-choice-card">
            <strong>
              {nextEmail ? `${nextEmail.method} ${nextEmail.path}` : 'GET /api/emails/next'}
            </strong>
            <p>等验证码 / 取下一封未读。返回最新未读并自动标记已读；没有则 has_email=false。</p>
          </div>
          <div className="api-docs-choice-card">
            <strong>
              {listRemoteMail ? `${listRemoteMail.method} ${listRemoteMail.path}` : 'GET /api/remote-mail'}
              {' '}
              /
              {' '}
              {nextRemoteMail ? nextRemoteMail.path : '/api/remote-mail/next'}
            </strong>
            <p>远程地址实时取信。解析主地址或本地查询别名，不是本地域 /api/emails*。</p>
          </div>
        </div>

        <h3>私有域名生效流程</h3>
        <PrivateDomainFlowDiagram />
        <p>
          生成邮箱前先调
          {' '}
          <code>GET /api/domains/available</code>
          。
          <code>root_ready</code>
          {' '}
          表示可生成
          {' '}
          <code>user@example.com</code>
          ；具备子域能力时才加通配 MX。
        </p>

        <h3>配额与响应信封</h3>
        <p>
          API Key 成功/失败响应可能带
          {' '}
          <code>usage</code>
          （字符串数字），例如
          {' '}
          <code>used_today</code>
          /
          <code>remaining_today</code>
          。触发限流时 HTTP 429。成功响应形如
          {' '}
          <code>{'{ "success": true, "data": {}, "error": null }'}</code>
          ；不要对
          <code>error</code>
          {' '}
          文案做精确字符串匹配。
        </p>
      </DocsChapter>

      {tryItSlot}

      <ScenarioSection
        id="scenario-verification-code"
        index={scenarioStart}
        title="场景：接收注册验证码"
        applicable="目标网站注册/登录会向邮箱发验证码或激活链接，你需要在自动化脚本里生成临时地址、等待邮件并提取验证码。"
        prerequisites={[
          '可用的 API Key（X-API-Key: YOUR_KEY）。',
          'Base URL 指向你自己的 JoveMail 实例。',
          '目标站不强制拒绝全部临时域名；若被拒，换公共域或改用已验证的私有域。'
        ]}
        steps={verificationSteps}
        diagram={<VerificationPollingDiagram />}
        pitfalls={[
          { symptom: '401', action: 'API Key 缺失、错误或已禁用。到控制台重新生成，检查请求头名是否为 X-API-Key。' },
          { symptom: '一直 has_email=false', action: '核对生成地址；换公共域或私有域；确认目标站已真正发信。' },
          { symptom: '429', action: '降频；检查 usage.remaining_today。' },
          { symptom: '提取不到验证码', action: '同时检查 subject / preview / text_content 与清洗后的 html_content。' }
        ]}
        language={language}
        apiBase={apiBase}
        onTryEndpoint={onTryEndpoint}
      />

      <ScenarioSection
        id="scenario-bulk-mailbox"
        index={scenarioStart + 1}
        title="场景：批量创建测试邮箱"
        applicable="联调、压测或批量为多账号准备独立收件地址，并在结束后按需清理邮箱或清空邮件。"
        prerequisites={[
          'API Key 与足够的日配额。',
          '需要固定域时，先用 available 确认目标域在 public_domains 或 private_domains 中。'
        ]}
        steps={bulkSteps}
        pitfalls={[
          { symptom: '400 域名不可用', action: '查 available；未列出则去控制台处理私有域 MX。' },
          { symptom: '429', action: '批量过快触达配额：加间隔，检查 usage。' },
          { symptom: '删除 404', action: '邮箱 ID 不属于当前 Key 拥有者：先 list 再删，不要猜 ID。' }
        ]}
        language={language}
        apiBase={apiBase}
        onTryEndpoint={onTryEndpoint}
      />

      <ScenarioSection
        id="scenario-remote-mailbox"
        index={scenarioStart + 2}
        title="场景：接入已有 Gmail/Outlook"
        applicable="你已有 Gmail 或 Outlook 邮箱，希望在 JoveMail 里管理连接，并让自动化脚本按地址取信。"
        prerequisites={[
          '连接管理（创建 / 批量导入 / 同步）必须在 Web 会话下完成，不能指望 X-API-Key。',
          '凭据只写不读：请求体用 YOUR_KEY / REFRESH_TOKEN 等占位；响应只有 has_secret 一类元数据。',
          '自动化侧只需 API Key 即可调用 /api/remote-mail*。'
        ]}
        steps={remoteSteps}
        pitfalls={[
          { symptom: '管理接口 401', action: '用 API Key 调了会话端点：登录 Web 控制台，或带有效 jovemail_session。' },
          { symptom: '400 批量超限', action: '单批 > 50：拆批，禁止客户端静默截断。' },
          { symptom: 'reauthorization_required', action: '授权失效：在控制台重新授权或更新凭据，不要死循环刷 token。' },
          { symptom: '误用本地域端点读远程信', action: '平面混用：改走 /api/remote-mail*。' }
        ]}
        language={language}
        apiBase={apiBase}
        onTryEndpoint={onTryEndpoint}
      />

      <ScenarioSection
        id="scenario-share"
        index={scenarioStart + 3}
        title="场景：把邮箱分享给同事"
        applicable="需要把某个收件箱只读分享给同事或外部协作者，对方无需登录你的控制台。"
        prerequisites={[
          '分享消费端是公开接口：持有 token + key 即可，不要向公开分享端点发送 API Key。',
          'API Key 路径：generate-email 时 share=true；管理型创建/撤销走 Web 会话。',
          '完整 token/key 通常只在创建时完整返回一次。'
        ]}
        steps={shareSteps}
        pitfalls={[
          { symptom: '401 on shared', action: 'key 错误或缺失：核对 query key；不要用 API Key 替代分享 key。' },
          { symptom: '410', action: '链接过期或已撤销：在控制台重新创建/轮换分享。' },
          { symptom: '404', action: 'token 无效：确认复制完整 token。' }
        ]}
        language={language}
        apiBase={apiBase}
        onTryEndpoint={onTryEndpoint}
      />

      {referenceSlot}

      <DocsChapter
        id="errors"
        index={errorsIndex}
        title="错误码与排查"
        className="api-docs-chapter"
        lead={
          <>
            控制流程请优先看 HTTP 状态码与响应体里的
            {' '}
            <code>success</code>
            标志；
            <code>error</code>
            {' '}
            字段是给人看的说明，可能本地化，不要做精确字符串匹配。
          </>
        }
      >
        <div className="api-docs-pitfall-list">
          <div className="api-docs-pitfall">
            <strong>400 请求无效</strong>
            <p>参数缺失/非法、批量超上限、业务校验失败。对照接口速查与场景章参数；远程批量单批不要超过 50。</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>401 未授权</strong>
            <p>缺少或错误的 API Key；分享 key 错误；会话 cookie 无效。检查 X-API-Key / query key；会话端点先登录控制台。</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>403 禁止访问</strong>
            <p>已认证但无权操作该资源。确认资源属于当前拥有者，不要跨账号猜测 ID。</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>404 未找到</strong>
            <p>邮箱/邮件/连接不存在，或不在当前拥有者可见范围。先 list 再操作；跨平面 ID 不可复用。</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>410 已失效</strong>
            <p>分享链接过期或已撤销。在控制台重新生成分享链接；旧 token/key 不可恢复。</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>429 请求过多</strong>
            <p>触发限流或日配额耗尽。降低频率；检查 usage.remaining_today；联系管理员提额。</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>500 服务端错误</strong>
            <p>未预期错误。带上请求 ID（若有）重试；日志中不应出现明文 secret。</p>
          </div>
        </div>

        <h3>远程连接状态（管理面）</h3>
        <p className="api-docs-chapter-lead">
          Web 会话管理远程连接时，连接或刷新日志可能出现以下状态字符串（不是 HTTP 状态码）：
        </p>
        <ul className="api-docs-bullet-list">
          <li>
            <code>reauthorization_required</code>
            ：授权失效 → 重新授权或更新凭据，不要死循环自动刷 token。
          </li>
          <li>
            <code>degraded</code>
            ：瞬时网络/上游问题 → 退避重试。
          </li>
          <li>
            <code>error</code>
            ：其他已分类失败 → 查看脱敏后的短错误文案，禁止把原始 provider body 当作用户可见文案。
          </li>
        </ul>

        {markdownPreviewSlot}
      </DocsChapter>
    </>
  );
}

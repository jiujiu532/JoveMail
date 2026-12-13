import type { ReactNode } from 'react';
import { ArrowRight } from 'lucide-react';
import {
  findDocEndpoint,
  type DocEndpoint
} from '../lib/apiDocs';
import { useText } from '../locales';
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

function interpolate(template: string, parts: Record<string, ReactNode>): ReactNode {
  const tokens = template.split(/(\{[a-zA-Z]+\})/g);
  return tokens.map((token, index) => {
    const match = token.match(/^\{([a-zA-Z]+)\}$/);
    if (match && match[1] in parts) {
      return <span key={index}>{parts[match[1]]}</span>;
    }
    return token;
  });
}

function code(value: string) {
  return <code>{value}</code>;
}

type ErrorRowItem = {
  code: string;
  tone: 'warn' | 'bad';
  title: string;
  body: string;
};

function splitErrorHeading(raw: string, fallbackCode: string): { code: string; label: string } {
  const match = raw.match(/^(\d{3})\s+(.+)$/);
  if (match) {
    return { code: match[1], label: match[2] };
  }
  return { code: fallbackCode, label: raw };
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
  const docs = useText().apiDocs;
  const article = docs.article;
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

  const quickstartSteps: Array<{
    step: number;
    method: string;
    path: string;
    endpoint?: DocEndpoint;
    description: ReactNode;
  }> = [
    {
      step: 1,
      method: available?.method || 'GET',
      path: available?.path || '/api/domains/available',
      endpoint: available,
      description: interpolate(article.path1, { code: code('GET /api/domains/available') })
    },
    {
      step: 2,
      method: generate?.method || 'POST',
      path: generate?.path || '/api/generate-email',
      endpoint: generate,
      description: interpolate(article.path2, { code: code('POST /api/generate-email') })
    },
    {
      step: 3,
      method: nextEmail?.method || 'GET',
      path: nextEmail?.path || '/api/emails/next',
      endpoint: nextEmail,
      description: interpolate(article.path3, {
        code: code('GET /api/emails/next'),
        flag: code('has_email=true')
      })
    }
  ];

  const verificationSteps: ScenarioStep[] = [
    {
      id: 'scenario-verification-code-domains',
      title: article.vStepDomains,
      description: article.vStepDomainsDesc,
      endpoint: available
    },
    {
      id: 'scenario-verification-code-generate',
      title: article.vStepGenerate,
      description: article.vStepGenerateDesc,
      endpoint: generate
    },
    {
      id: 'scenario-verification-code-poll',
      title: article.vStepPoll,
      description: article.vStepPollDesc,
      endpoint: nextEmail,
      note: article.vStepPollNote
    },
    {
      id: 'scenario-verification-code-read',
      title: article.vStepRead,
      description: article.vStepReadDesc,
      endpoint: getEmail
    }
  ];

  const bulkSteps: ScenarioStep[] = [
    {
      id: 'scenario-bulk-mailbox-domains',
      title: article.bStepDomains,
      description: article.bStepDomainsDesc,
      endpoint: available
    },
    {
      id: 'scenario-bulk-mailbox-generate',
      title: article.bStepGenerate,
      description: article.bStepGenerateDesc,
      endpoint: generate
    },
    {
      id: 'scenario-bulk-mailbox-list',
      title: article.bStepList,
      description: article.bStepListDesc,
      endpoint: listMailboxes
    },
    {
      id: 'scenario-bulk-mailbox-clear',
      title: article.bStepClear,
      description: article.bStepClearDesc,
      endpoint: clearEmails
    },
    {
      id: 'scenario-bulk-mailbox-delete',
      title: article.bStepDelete,
      description: article.bStepDeleteDesc,
      endpoint: deleteMailbox
    }
  ];

  const remoteSteps: ScenarioStep[] = [
    {
      id: 'scenario-remote-mailbox-create',
      title: article.rStepCreate,
      description: article.rStepCreateDesc,
      sessionOnly: true,
      note: article.rStepCreateNote
    },
    {
      id: 'scenario-remote-mailbox-accounts',
      title: article.rStepAccounts,
      description: article.rStepAccountsDesc,
      endpoint: listRemoteAccounts
    },
    {
      id: 'scenario-remote-mailbox-list',
      title: article.rStepList,
      description: article.rStepListDesc,
      endpoint: listRemoteMail,
      note: article.rStepListNote
    },
    {
      id: 'scenario-remote-mailbox-next',
      title: article.rStepNext,
      description: article.rStepNextDesc,
      endpoint: nextRemoteMail
    },
    {
      id: 'scenario-remote-mailbox-detail',
      title: article.rStepDetail,
      description: article.rStepDetailDesc,
      endpoint: getRemoteMail
    }
  ];

  const shareSteps: ScenarioStep[] = [
    {
      id: 'scenario-share-generate',
      title: article.sStepGenerate,
      description: article.sStepGenerateDesc,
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
      title: article.sStepManage,
      description: article.sStepManageDesc,
      sessionOnly: true
    },
    {
      id: 'scenario-share-open',
      title: article.sStepOpen,
      description: article.sStepOpenDesc,
      endpoint: getShared
    },
    {
      id: 'scenario-share-list',
      title: article.sStepList,
      description: article.sStepListDesc,
      endpoint: listSharedMsgs
    },
    {
      id: 'scenario-share-message',
      title: article.sStepMessage,
      description: article.sStepMessageDesc,
      endpoint: getSharedMsg
    }
  ];

  const errorRows: ErrorRowItem[] = [
    { ...splitErrorHeading(article.http400, '400'), tone: 'warn', title: splitErrorHeading(article.http400, '400').label, body: article.http400Body },
    { ...splitErrorHeading(article.http401, '401'), tone: 'bad', title: splitErrorHeading(article.http401, '401').label, body: article.http401Body },
    { ...splitErrorHeading(article.http403, '403'), tone: 'bad', title: splitErrorHeading(article.http403, '403').label, body: article.http403Body },
    { ...splitErrorHeading(article.http404, '404'), tone: 'warn', title: splitErrorHeading(article.http404, '404').label, body: article.http404Body },
    { ...splitErrorHeading(article.http410, '410'), tone: 'warn', title: splitErrorHeading(article.http410, '410').label, body: article.http410Body },
    { ...splitErrorHeading(article.http429, '429'), tone: 'warn', title: splitErrorHeading(article.http429, '429').label, body: article.http429Body },
    { ...splitErrorHeading(article.http500, '500'), tone: 'bad', title: splitErrorHeading(article.http500, '500').label, body: article.http500Body }
  ];

  return (
    <>
      <DocsChapter
        id="quickstart"
        index={1}
        title={article.quickstartTitle}
        className="api-docs-chapter"
        lead={interpolate(article.quickstartLead, { header: code('X-API-Key: YOUR_KEY') })}
      >
        <h3>{article.needTitle}</h3>
        <ul className="api-docs-bullet-list">
          <li>{article.need1}</li>
          <li>{article.need2}</li>
          <li>{article.need3}</li>
        </ul>

        <h3>{article.pathTitle}</h3>
        <ol className="api-docs-quickstart-steps">
          {quickstartSteps.map(({ step, method, path, endpoint, description }) => (
            <li key={step} className="api-docs-quickstart-step">
              <span className="api-docs-quickstart-num" aria-hidden="true">
                {step}
              </span>
              <div className="api-docs-quickstart-body">
                <div className="api-docs-quickstart-endpoint">
                  <span className={`method-badge method-${method.toLowerCase()}`}>{method}</span>
                  <span className="api-docs-endpoint-path">{path}</span>
                </div>
                <p className="api-docs-quickstart-desc">{description}</p>
              </div>
              {endpoint && onTryEndpoint ? (
                <div className="api-docs-quickstart-action">
                  <button
                    type="button"
                    className="api-docs-step-try-btn"
                    onClick={() => onTryEndpoint(endpoint)}
                  >
                    <span>{docs.tryItOpen}</span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ol>

        <p className="api-docs-callout-note">
          {interpolate(article.pollNote, {
            falseFlag: code('has_email=false'),
            trueFlag: code('has_email=true')
          })}
        </p>
      </DocsChapter>

      <DocsChapter
        id="concepts"
        index={2}
        title={article.conceptsTitle}
        className="api-docs-chapter"
        lead={article.conceptsLead}
      >
        <h3>{article.planesTitle}</h3>
        <MailPlanesDiagram />
        <div className="api-docs-choice-grid">
          <div className="api-docs-choice-card">
            <strong>{article.firstPartyTitle}</strong>
            <p>
              {interpolate(article.firstPartyBody, {
                id: code('remote_connection_id'),
                emails: code('/api/emails*'),
                next: code('/api/emails/next')
              })}
            </p>
          </div>
          <div className="api-docs-choice-card">
            <strong>{article.remoteTitle}</strong>
            <p>{interpolate(article.remoteBody, { path: code('/api/remote-mail*') })}</p>
          </div>
        </div>

        <h3>{article.authTitle}</h3>
        <ul className="api-docs-bullet-list">
          <li>{interpolate(article.authApiKey, { header: code('X-API-Key: YOUR_KEY') })}</li>
          <li>{interpolate(article.authSession, { cookie: code('jovemail_session') })}</li>
          <li>{article.authPublic}</li>
        </ul>
        <p className="api-docs-callout-note">
          {interpolate(article.authBoundary, { path: code('/api/remote-mail*') })}
        </p>

        <h3>{article.mixTitle}</h3>
        <div className="api-docs-choice-grid api-docs-choice-grid-3">
          <div className="api-docs-choice-card">
            <div className="api-docs-choice-endpoint">
              <span className={`method-badge method-${(listEmails?.method || 'GET').toLowerCase()}`}>
                {listEmails?.method || 'GET'}
              </span>
              <span className="api-docs-endpoint-path">{listEmails?.path || '/api/emails'}</span>
            </div>
            <p>{article.mixList}</p>
          </div>
          <div className="api-docs-choice-card">
            <div className="api-docs-choice-endpoint">
              <span className={`method-badge method-${(nextEmail?.method || 'GET').toLowerCase()}`}>
                {nextEmail?.method || 'GET'}
              </span>
              <span className="api-docs-endpoint-path">{nextEmail?.path || '/api/emails/next'}</span>
            </div>
            <p>{article.mixNext}</p>
          </div>
          <div className="api-docs-choice-card">
            <div className="api-docs-choice-endpoint">
              <span className={`method-badge method-${(listRemoteMail?.method || 'GET').toLowerCase()}`}>
                {listRemoteMail?.method || 'GET'}
              </span>
              <span className="api-docs-endpoint-path">
                {listRemoteMail?.path || '/api/remote-mail'}
                {' / '}
                {nextRemoteMail?.path || '/api/remote-mail/next'}
              </span>
            </div>
            <p>{article.mixRemote}</p>
          </div>
        </div>

        <h3>{article.domainTitle}</h3>
        <PrivateDomainFlowDiagram />
        <p>
          {interpolate(article.domainBody, {
            code: code('GET /api/domains/available'),
            ready: code('root_ready'),
            example: code('user@example.com')
          })}
        </p>

        <h3>{article.quotaTitle}</h3>
        <p>
          {interpolate(article.quotaBody, {
            usage: code('usage'),
            used: code('used_today'),
            remaining: code('remaining_today'),
            envelope: code('{ "success": true, "data": {}, "error": null }'),
            error: code('error')
          })}
        </p>
      </DocsChapter>

      {tryItSlot}

      <ScenarioSection
        id="scenario-verification-code"
        index={scenarioStart}
        title={article.vTitle}
        applicable={article.vApplicable}
        prerequisites={[article.vPre1, article.vPre2, article.vPre3]}
        steps={verificationSteps}
        diagram={<VerificationPollingDiagram />}
        pitfalls={[
          { symptom: '401', action: article.vPit401 },
          { symptom: article.vPitFalseTitle, action: article.vPitFalse },
          { symptom: '429', action: article.vPit429 },
          { symptom: article.vPitExtractTitle, action: article.vPitExtract }
        ]}
        language={language}
        apiBase={apiBase}
        onTryEndpoint={onTryEndpoint}
      />

      <ScenarioSection
        id="scenario-bulk-mailbox"
        index={scenarioStart + 1}
        title={article.bTitle}
        applicable={article.bApplicable}
        prerequisites={[article.bPre1, article.bPre2]}
        steps={bulkSteps}
        pitfalls={[
          { symptom: article.bPit400Title, action: article.bPit400 },
          { symptom: '429', action: article.bPit429 },
          { symptom: article.bPit404Title, action: article.bPit404 }
        ]}
        language={language}
        apiBase={apiBase}
        onTryEndpoint={onTryEndpoint}
      />

      <ScenarioSection
        id="scenario-remote-mailbox"
        index={scenarioStart + 2}
        title={article.rTitle}
        applicable={article.rApplicable}
        prerequisites={[article.rPre1, article.rPre2, article.rPre3]}
        steps={remoteSteps}
        pitfalls={[
          { symptom: article.rPit401Title, action: article.rPit401 },
          { symptom: article.rPit400Title, action: article.rPit400 },
          { symptom: 'reauthorization_required', action: article.rPitReauth },
          { symptom: article.rPitMixTitle, action: article.rPitMix }
        ]}
        language={language}
        apiBase={apiBase}
        onTryEndpoint={onTryEndpoint}
      />

      <ScenarioSection
        id="scenario-share"
        index={scenarioStart + 3}
        title={article.sTitle}
        applicable={article.sApplicable}
        prerequisites={[article.sPre1, article.sPre2, article.sPre3]}
        steps={shareSteps}
        pitfalls={[
          { symptom: article.sPit401Title, action: article.sPit401 },
          { symptom: '410', action: article.sPit410 },
          { symptom: '404', action: article.sPit404 }
        ]}
        language={language}
        apiBase={apiBase}
        onTryEndpoint={onTryEndpoint}
      />

      {referenceSlot}

      <DocsChapter
        id="errors"
        index={errorsIndex}
        title={article.errorsTitle}
        className="api-docs-chapter"
        lead={interpolate(article.errorsLead, {
          success: code('success'),
          error: code('error')
        })}
      >
        <div className="api-docs-error-grid">
          {errorRows.map((item) => (
            <div key={item.code} className="api-docs-error-row">
              <div className="api-docs-error-row-head">
                <span className={`api-docs-http-badge api-docs-http-badge-${item.tone}`}>{item.code}</span>
                <strong>{item.title}</strong>
              </div>
              <p>{item.body}</p>
            </div>
          ))}
        </div>

        <h3>{article.remoteStatusTitle}</h3>
        <p className="api-docs-chapter-lead">{article.remoteStatusLead}</p>
        <ul className="api-docs-bullet-list">
          <li>
            {code('reauthorization_required')}
            {' — '}
            {article.remoteReauth}
          </li>
          <li>
            {code('degraded')}
            {' — '}
            {article.remoteDegraded}
          </li>
          <li>
            {code('error')}
            {' — '}
            {article.remoteError}
          </li>
        </ul>

        {markdownPreviewSlot}
      </DocsChapter>
    </>
  );
}

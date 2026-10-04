import type { ReactNode } from 'react';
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

  const tryButton = (endpoint?: DocEndpoint) =>
    endpoint && onTryEndpoint ? (
      <div className="api-docs-scenario-step-actions">
        <button type="button" className="btn-secondary api-docs-scenario-try-btn" onClick={() => onTryEndpoint(endpoint)}>
          {docs.tryItOpen}
        </button>
      </div>
    ) : null;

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
        <ol className="api-docs-step-list">
          <li>
            {interpolate(article.path1, { code: code('GET /api/domains/available') })}
            {tryButton(available)}
          </li>
          <li>
            {interpolate(article.path2, { code: code('POST /api/generate-email') })}
            {tryButton(generate)}
          </li>
          <li>
            {interpolate(article.path3, {
              code: code('GET /api/emails/next'),
              flag: code('has_email=true')
            })}
            {tryButton(nextEmail)}
          </li>
        </ol>

        <p>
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
        <p>{interpolate(article.authBoundary, { path: code('/api/remote-mail*') })}</p>

        <h3>{article.mixTitle}</h3>
        <div className="api-docs-choice-grid">
          <div className="api-docs-choice-card">
            <strong>{listEmails ? `${listEmails.method} ${listEmails.path}` : 'GET /api/emails'}</strong>
            <p>{article.mixList}</p>
          </div>
          <div className="api-docs-choice-card">
            <strong>{nextEmail ? `${nextEmail.method} ${nextEmail.path}` : 'GET /api/emails/next'}</strong>
            <p>{article.mixNext}</p>
          </div>
          <div className="api-docs-choice-card">
            <strong>
              {listRemoteMail ? `${listRemoteMail.method} ${listRemoteMail.path}` : 'GET /api/remote-mail'}
              {' / '}
              {nextRemoteMail ? nextRemoteMail.path : '/api/remote-mail/next'}
            </strong>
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
        <div className="api-docs-pitfall-list">
          <div className="api-docs-pitfall">
            <strong>{article.http400}</strong>
            <p>{article.http400Body}</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>{article.http401}</strong>
            <p>{article.http401Body}</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>{article.http403}</strong>
            <p>{article.http403Body}</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>{article.http404}</strong>
            <p>{article.http404Body}</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>{article.http410}</strong>
            <p>{article.http410Body}</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>{article.http429}</strong>
            <p>{article.http429Body}</p>
          </div>
          <div className="api-docs-pitfall">
            <strong>{article.http500}</strong>
            <p>{article.http500Body}</p>
          </div>
        </div>

        <h3>{article.remoteStatusTitle}</h3>
        <p className="api-docs-chapter-lead">{article.remoteStatusLead}</p>
        <ul className="api-docs-bullet-list">
          <li>
            {code('reauthorization_required')}
            {article.remoteReauth}
          </li>
          <li>
            {code('degraded')}
            {article.remoteDegraded}
          </li>
          <li>
            {code('error')}
            {article.remoteError}
          </li>
        </ul>

        {markdownPreviewSlot}
      </DocsChapter>
    </>
  );
}

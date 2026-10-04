import { useMemo, useState, type ReactNode } from 'react';
import { ArrowRight } from 'lucide-react';
import { DocsChapter } from '../components/layout/DocsChapterHead';
import { generateCode, codeGenLabel, type CodeGenLang, type CodeGenRequest } from '../lib/codegen';
import type { DocEndpoint } from '../lib/apiDocs';
import { endpointTitle, explorerDefaults } from '../lib/apiDocs';
import { useText } from '../locales';
import type { Language } from '../store';

export type ScenarioStep = {
  id: string;
  title: string;
  description: string;
  endpoint?: DocEndpoint;
  note?: string;
  sessionOnly?: boolean;
  /** 覆盖 endpoint 默认 body 模板（例如分享场景 share=true） */
  bodyTemplateOverride?: string;
};

export type ScenarioSectionProps = {
  id: string;
  index: number;
  title: string;
  applicable: string;
  prerequisites: string[];
  steps: ScenarioStep[];
  pitfalls: Array<{ symptom: string; action: string }>;
  diagram?: ReactNode;
  extra?: ReactNode;
  language: Language;
  apiBase: string;
  onTryEndpoint?: (endpoint: DocEndpoint) => void;
};

const CODE_LANGS: CodeGenLang[] = ['curl', 'fetch', 'python'];

export function ScenarioSection({
  id,
  index,
  title,
  applicable,
  prerequisites,
  steps,
  pitfalls,
  diagram,
  extra,
  language,
  apiBase,
  onTryEndpoint
}: ScenarioSectionProps) {
  const docs = useText().apiDocs;
  const exampleSteps = steps.filter((step) => step.endpoint && !step.sessionOnly);
  const paramSteps = steps.filter((step) => step.endpoint);

  return (
    <DocsChapter id={id} index={index} title={title} className="api-docs-chapter" lead={applicable}>
      <div className="api-docs-scenario-block">
        <h3>{docs.scenarioPrereq}</h3>
        <ul className="api-docs-bullet-list">
          {prerequisites.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>

      <div className="api-docs-scenario-block">
        <h3>{docs.scenarioFlow}</h3>
        {diagram}
        <ol className="api-docs-step-list">
          {steps.map((step, index) => (
            <li key={step.id} id={step.id} className="api-docs-scenario-step">
              <div className="api-docs-scenario-step-head">
                <span className="api-docs-step-index">{index + 1}</span>
                <div>
                  <strong>{step.title}</strong>
                  <p>{step.description}</p>
                  {step.note && <p className="api-docs-step-note">{step.note}</p>}
                </div>
              </div>
              {step.endpoint && !step.sessionOnly && onTryEndpoint && (
                <div className="api-docs-scenario-step-actions">
                  <ScenarioTryButton
                    endpoint={step.endpoint}
                    language={language}
                    onTry={() => onTryEndpoint(step.endpoint!)}
                  />
                </div>
              )}
              {step.sessionOnly && (
                <p className="api-docs-session-only-note">
                  {docs.sessionOnlyNote}
                </p>
              )}
            </li>
          ))}
        </ol>
      </div>

      <div className="api-docs-scenario-block">
        <h3>{docs.scenarioExample}</h3>
        {exampleSteps.length === 0 ? (
          <p className="api-docs-chapter-lead">
            {docs.scenarioExampleEmpty}
          </p>
        ) : (
          exampleSteps.map((step) => (
            <div key={`example-${step.id}`} className="api-docs-scenario-example">
              <div className="api-docs-scenario-example-head">
                <strong>{step.title}</strong>
                <code>
                  {step.endpoint!.method} {step.endpoint!.path}
                </code>
              </div>
              <ScenarioCodeBlocks
                endpoint={step.endpoint!}
                apiBase={apiBase}
                bodyTemplateOverride={step.bodyTemplateOverride}
              />
            </div>
          ))
        )}
      </div>

      <div className="api-docs-scenario-block">
        <h3>{docs.scenarioParams}</h3>
        {paramSteps.length === 0 ? (
          <p className="api-docs-chapter-lead">{docs.scenarioParamsEmpty}</p>
        ) : (
          <div className="api-docs-param-list">
            {paramSteps.map((step) => {
              const endpoint = step.endpoint!;
              const defaults = explorerDefaults(endpoint);
              const body = step.bodyTemplateOverride ?? defaults.body;
              return (
                <div key={`params-${step.id}`} className="api-docs-param-card">
                  <div className="api-docs-param-card-head">
                    <span className={`method-badge method-${endpoint.method.toLowerCase()}`}>{endpoint.method}</span>
                    <code>{endpoint.path}</code>
                    <span className="api-docs-param-auth">{authLabel(endpoint.auth, docs)}</span>
                  </div>
                  <p>{step.description}</p>
                  {defaults.query && (
                    <div className="api-docs-param-kv">
                      <span>Query</span>
                      <code>{defaults.query}</code>
                    </div>
                  )}
                  {body && (
                    <div className="api-docs-param-kv">
                      <span>Body</span>
                      <pre>
                        <code>{body}</code>
                      </pre>
                    </div>
                  )}
                  {!defaults.query && !body && (
                    <div className="api-docs-param-kv">
                      <span>Path</span>
                      <code>{defaults.path}</code>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {extra}

      <div className="api-docs-scenario-block">
        <h3>{docs.scenarioPitfalls}</h3>
        <div className="api-docs-pitfall-list">
          {pitfalls.map((item) => (
            <div key={item.symptom} className="api-docs-pitfall">
              <strong>{item.symptom}</strong>
              <p>{item.action}</p>
            </div>
          ))}
        </div>
      </div>
    </DocsChapter>
  );
}

function authLabel(auth: DocEndpoint['auth'], docs: ReturnType<typeof useText>['apiDocs']) {
  if (auth === 'apiKey') return 'API Key';
  if (auth === 'session') return docs.sessionOnlyWeb;
  return docs.authPublic;
}

export function ScenarioTryButton({
  endpoint,
  language,
  onTry
}: {
  endpoint: DocEndpoint;
  language: Language;
  onTry: () => void;
}) {
  const docs = useText().apiDocs;
  return (
    <button type="button" className="btn-secondary api-docs-scenario-try-btn" onClick={onTry}>
      {docs.tryItOpen}
      <ArrowRight size={14} />
      <span className="api-docs-scenario-try-meta">
        {endpoint.method} {endpointTitle(endpoint, language)}
      </span>
    </button>
  );
}

function ScenarioCodeBlocks({
  endpoint,
  apiBase,
  bodyTemplateOverride
}: {
  endpoint: DocEndpoint;
  apiBase: string;
  bodyTemplateOverride?: string;
}) {
  const docs = useText().apiDocs;
  const [lang, setLang] = useState<CodeGenLang>('curl');
  const request = useMemo(
    () => buildScenarioCodeRequest(endpoint, apiBase, bodyTemplateOverride),
    [endpoint, apiBase, bodyTemplateOverride]
  );
  const code = generateCode(request, lang);

  return (
    <div className="api-docs-scenario-code">
      <div className="api-docs-codegen-tabs" role="tablist" aria-label={docs.exampleLanguage}>
        {CODE_LANGS.map((item) => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={lang === item}
            className={lang === item ? 'active' : ''}
            onClick={() => setLang(item)}
          >
            {codeGenLabel(item)}
          </button>
        ))}
      </div>
      <pre aria-label={`${codeGenLabel(lang)} example`}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function buildScenarioCodeRequest(
  endpoint: DocEndpoint,
  apiBase: string,
  bodyTemplateOverride?: string
): CodeGenRequest {
  const defaults = explorerDefaults(endpoint);
  const body = (bodyTemplateOverride ?? defaults.body).trim();
  const base = (apiBase || 'https://YOUR_INSTANCE').replace(/\/$/, '');
  const path = defaults.path.startsWith('/') ? defaults.path : `/${defaults.path}`;
  const query = defaults.query.trim().replace(/^\?/, '');
  const url = `${base}${path}${query ? `?${query}` : ''}`;
  const headers: Record<string, string> = {
    Accept: 'application/json'
  };
  if (endpoint.auth === 'apiKey') {
    headers['X-API-Key'] = 'YOUR_KEY';
  }
  if (body && endpoint.method !== 'GET') {
    headers['Content-Type'] = 'application/json';
  }
  return {
    method: endpoint.method,
    url,
    headers,
    body: body || undefined
  };
}

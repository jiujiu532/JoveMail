import { useMemo, useState, type ReactNode } from 'react';
import { ArrowRight } from 'lucide-react';
import { DocsChapterHead } from '../components/layout/DocsChapterHead';
import { generateCode, codeGenLabel, type CodeGenLang, type CodeGenRequest } from '../lib/codegen';
import type { DocEndpoint } from '../lib/apiDocs';
import { endpointTitle, explorerDefaults } from '../lib/apiDocs';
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
  onTryEndpoint: (endpoint: DocEndpoint) => void;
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
  const exampleSteps = steps.filter((step) => step.endpoint && !step.sessionOnly);
  const paramSteps = steps.filter((step) => step.endpoint);

  return (
    <section id={id} className="api-docs-chapter docs-chapter">
      <DocsChapterHead index={index} title={title} />
      <p className="docs-chapter-lead">{applicable}</p>

      <div className="api-docs-scenario-block">
        <h3>前置条件</h3>
        <ul className="api-docs-bullet-list">
          {prerequisites.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>

      <div className="api-docs-scenario-block">
        <h3>流程</h3>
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
              {step.endpoint && !step.sessionOnly && (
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
                  此步骤仅 Web 会话可用，不能用 X-API-Key 从脚本调用。
                </p>
              )}
            </li>
          ))}
        </ol>
      </div>

      <div className="api-docs-scenario-block">
        <h3>完整示例</h3>
        {exampleSteps.length === 0 ? (
          <p className="api-docs-chapter-lead">
            本场景的管理步骤需在 Web 控制台完成；自动化可调步骤见下方流程按钮与接口速查。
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
                language={language}
                bodyTemplateOverride={step.bodyTemplateOverride}
              />
            </div>
          ))
        )}
      </div>

      <div className="api-docs-scenario-block">
        <h3>关键参数</h3>
        {paramSteps.length === 0 ? (
          <p className="api-docs-chapter-lead">本场景无可直接填入试调台的参数模板；会话侧步骤请在控制台操作。</p>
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
                    <span className="api-docs-param-auth">{authLabelZh(endpoint.auth)}</span>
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
        <h3>常见失败与处理</h3>
        <div className="api-docs-pitfall-list">
          {pitfalls.map((item) => (
            <div key={item.symptom} className="api-docs-pitfall">
              <strong>{item.symptom}</strong>
              <p>{item.action}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function authLabelZh(auth: DocEndpoint['auth']) {
  if (auth === 'apiKey') return 'API Key';
  if (auth === 'session') return '仅网页会话';
  return '公开';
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
  return (
    <button type="button" className="btn-secondary api-docs-scenario-try-btn" onClick={onTry}>
      {language === 'zh-CN' ? '在试调台打开' : 'Open in try-it'}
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
  language,
  bodyTemplateOverride
}: {
  endpoint: DocEndpoint;
  apiBase: string;
  language: Language;
  bodyTemplateOverride?: string;
}) {
  const [lang, setLang] = useState<CodeGenLang>('curl');
  const request = useMemo(
    () => buildScenarioCodeRequest(endpoint, apiBase, bodyTemplateOverride),
    [endpoint, apiBase, bodyTemplateOverride]
  );
  const code = generateCode(request, lang);

  return (
    <div className="api-docs-scenario-code">
      <div className="api-docs-codegen-tabs" role="tablist" aria-label={language === 'zh-CN' ? '示例语言' : 'Example language'}>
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

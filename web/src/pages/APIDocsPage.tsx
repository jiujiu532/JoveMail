import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'framer-motion';
import { toast } from 'sonner';
import {
  AlertTriangle, Check, Code, Copy, Globe, History,
  Play, Send, Terminal, ChevronDown
} from 'lucide-react';
import type { InstallStatus } from '../api';
import { api } from '../api';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { copy } from '../lib/clipboard';
import {
  API_DOC_ENDPOINTS_FALLBACK,
  API_DOCS_MD_PATH,
  API_SKILL_MD_PATH,
  allDocEndpointsFromOpenAPI,
  apiDocMarkdown,
  apiSkillPrompt,
  docEndpointsFromOpenAPI,
  endpointDesc,
  endpointTitle,
  explorerDefaults,
  fetchOpenAPIDocument,
  type DocEndpoint
} from '../lib/apiDocs';
import { redactHistoryText, useRequestHistory } from '../hooks/useRequestHistory';
import { useScrollSpy } from '../hooks/useScrollSpy';
import { generateCode, codeGenLabel, type CodeGenLang } from '../lib/codegen';
import { ParamBuilder } from '../components/api-explorer/ParamBuilder';
import { ResponsePanel, type ExplorerResult } from '../components/api-explorer/ResponsePanel';
import { ApiKeySelector, type ApiKeySelectorStatus } from '../components/api-explorer/ApiKeySelector';
import { ConfirmModal } from '../components/shared';
import { DocsChapter } from '../components/layout/DocsChapterHead';
import { ApiDocsArticle } from './ApiDocsArticle';
import { ApiDocsHero } from './ApiDocsHero';
import { ApiDocsHistory } from './ApiDocsHistory';
import { ApiDocsMarkdownPreview } from './ApiDocsMarkdownPreview';
import { ApiDocsReference } from './ApiDocsReference';
import { ApiDocsToc, buildApiDocsSpyIds, buildApiDocsTocItems } from './ApiDocsToc';
import '../styles/api-docs.css';
import '../styles/docs-read.css';

function endpointKey(endpoint: DocEndpoint) {
  return `${endpoint.method} ${endpoint.path}`;
}

function prettyBody(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function normalizePath(path: string) {
  const value = path.trim() || '/api/domains/available';
  return value.startsWith('/') ? value : `/${value}`;
}

function buildRequestURL(apiBase: string, requestPath: string, queryString: string, fallbackBase: string): URL | null {
  try {
    const url = new URL(normalizePath(requestPath), (apiBase || fallbackBase).replace(/\/$/, ''));
    const query = queryString.trim().replace(/^\?/, '');
    if (query) {
      new URLSearchParams(query).forEach((value, key) => url.searchParams.set(key, value));
    }
    return url;
  } catch {
    return null;
  }
}

function requestPreview(endpoint: DocEndpoint, url: URL, apiKey: string, body: string) {
  const lines = [`${endpoint.method} ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`];
  if (endpoint.auth === 'apiKey') {
    lines.push(`X-API-Key: ${apiKey.trim() ? '<configured>' : '<required>'}`);
  }
  if (body.trim() && endpoint.method !== 'GET') {
    lines.push('Content-Type: application/json', '', body.trim());
  }
  return lines.join('\n');
}

function isSameOriginURL(url: URL) {
  return typeof window === 'undefined' || url.origin === window.location.origin;
}

const CODE_GEN_LANGUAGES: CodeGenLang[] = ['curl', 'fetch', 'python'];
const DEFAULT_API_KEY_STATUS: ApiKeySelectorStatus = {
  mode: 'manual',
  selectedKeyId: '',
  revealLoading: false,
  revealFailed: false,
  hasSavedSelection: false
};

const SPY_IDS = buildApiDocsSpyIds(true);

export function APIDocsPage() {
  const text = useText();
  const tocItems = buildApiDocsTocItems(true, text.apiDocs);
  const language = useAppStore((state) => state.language);
  const browserBaseURL = window.location.origin;
  const installStatus = useQuery({ queryKey: ['install-status'], queryFn: () => api<InstallStatus>('/api/install/status'), retry: false });
  const config = installStatus.data?.config;
  const configuredBaseURL = (config?.public_base_url || browserBaseURL).replace(/\/$/, '');
  const markdownURL = new URL(API_DOCS_MD_PATH, configuredBaseURL).href;
  const skillURL = new URL(API_SKILL_MD_PATH, configuredBaseURL).href;
  const openapi = useQuery({
    queryKey: ['api-openapi-json'],
    queryFn: fetchOpenAPIDocument,
    retry: false
  });
  // 试调：故意不含 session
  const endpoints = useMemo(() => docEndpointsFromOpenAPI(openapi.data), [openapi.data]);
  // 接口速查：含 session
  const allEndpoints = useMemo(() => allDocEndpointsFromOpenAPI(openapi.data), [openapi.data]);
  const docs = useQuery({
    queryKey: ['api-docs-md', configuredBaseURL],
    queryFn: async () => {
      const response = await fetch(API_DOCS_MD_PATH, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(response.statusText);
      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      const body = await response.text();
      const trimmed = body.trimStart().toLowerCase();
      if (contentType.includes('text/html') || trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html')) {
        throw new Error('api docs endpoint returned html');
      }
      return body;
    },
    retry: false
  });
  const markdown = docs.data || apiDocMarkdown(configuredBaseURL, config, endpoints, language);

  const defaultEndpoint = endpoints[0] || API_DOC_ENDPOINTS_FALLBACK[0];
  const defaultRequest = explorerDefaults(defaultEndpoint);
  const [selectedKey, setSelectedKey] = useState(endpointKey(defaultEndpoint));
  const [apiBase, setApiBase] = useState(browserBaseURL);
  const [apiKey, setApiKey] = useState('');
  const [apiKeyStatus, setApiKeyStatus] = useState<ApiKeySelectorStatus>(DEFAULT_API_KEY_STATUS);
  const [requestPath, setRequestPath] = useState(defaultRequest.path);
  const [queryString, setQueryString] = useState(defaultRequest.query);
  const [requestBody, setRequestBody] = useState(defaultRequest.body);
  const [dangerConfirmed, setDangerConfirmed] = useState(false);
  const [isCalling, setIsCalling] = useState(false);
  const [result, setResult] = useState<ExplorerResult | null>(null);
  const [callError, setCallError] = useState('');
  const [duration, setDuration] = useState(0);
  const [responseHeaders, setResponseHeaders] = useState<Record<string, string>>({});
  const [showHistory, setShowHistory] = useState(false);
  const [showCodeGen, setShowCodeGen] = useState(false);
  const [codeGenLang, setCodeGenLang] = useState<CodeGenLang>('curl');
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);
  // 跨域发送 API Key 的声明式确认弹窗目标 origin，替代阻塞式 window.confirm。
  const [pendingCrossOriginOrigin, setPendingCrossOriginOrigin] = useState<string | null>(null);
  const [endpointMenuOpen, setEndpointMenuOpen] = useState(false);
  const [tocMobileOpen, setTocMobileOpen] = useState(false);
  const endpointSelectRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLDivElement>(null);
  const { history, addEntry, removeEntry, restoreEntry, clearHistory, storageError } = useRequestHistory();

  const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setScrollRoot(document.querySelector('.app-inset-content') as HTMLElement | null);
  }, []);
  const activeId = useScrollSpy(SPY_IDS, scrollRoot);

  useEffect(() => {
    setApiBase((current) => (current === browserBaseURL ? configuredBaseURL : current));
  }, [browserBaseURL, configuredBaseURL]);

  useEffect(() => {
    if (storageError) {
      toast.warning(text.apiDocs.historyStorageUnavailable, {
        id: 'history-storage-error',
      });
    }
  }, [storageError, text]);

  useEffect(() => {
    if (!endpointMenuOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (endpointSelectRef.current?.contains(event.target as Node)) return;
      setEndpointMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setEndpointMenuOpen(false);
    };
    window.addEventListener('pointerdown', closeOnOutsidePointer);
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePointer);
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [endpointMenuOpen]);

  const selectedEndpoint = useMemo(
    () => endpoints.find((endpoint) => endpointKey(endpoint) === selectedKey) || defaultEndpoint,
    [defaultEndpoint, endpoints, selectedKey]
  );

  const previewURL = useMemo(
    () => buildRequestURL(apiBase, requestPath, queryString, browserBaseURL) ?? new URL(defaultRequest.path, browserBaseURL),
    [apiBase, browserBaseURL, defaultRequest.path, queryString, requestPath]
  );

  const preview = requestPreview(selectedEndpoint, previewURL, apiKey, requestBody);

  const codeGenRequest = useMemo(() => {
    const headers: Record<string, string> = {
      Accept: 'application/json, text/markdown;q=0.9, text/plain;q=0.8'
    };
    if (selectedEndpoint.auth === 'apiKey') {
      headers['X-API-Key'] = apiKey.trim() || 'YOUR_API_KEY';
    }
    if (requestBody.trim() && selectedEndpoint.method !== 'GET') {
      headers['Content-Type'] = 'application/json';
    }
    return {
      method: selectedEndpoint.method,
      url: previewURL.href,
      headers,
      body: requestBody.trim() || undefined
    };
  }, [selectedEndpoint, apiKey, previewURL, requestBody]);

  const generatedSnippet = useMemo(
    () => generateCode(codeGenRequest, codeGenLang),
    [codeGenLang, codeGenRequest]
  );

  const clearResult = useCallback(() => {
    setResult(null);
    setCallError('');
    setDuration(0);
    setResponseHeaders({});
  }, []);

  const handleApiKeyStatusChange = useCallback((status: ApiKeySelectorStatus) => {
    setApiKeyStatus((current) => (
      current.mode === status.mode &&
      current.selectedKeyId === status.selectedKeyId &&
      current.revealLoading === status.revealLoading &&
      current.revealFailed === status.revealFailed &&
      current.hasSavedSelection === status.hasSavedSelection
        ? current
        : status
    ));
  }, []);

  function applyEndpoint(endpoint: DocEndpoint) {
    const next = explorerDefaults(endpoint);
    setSelectedKey(endpointKey(endpoint));
    setRequestPath(next.path);
    setQueryString(next.query);
    setRequestBody(next.body);
    setDangerConfirmed(false);
    setPendingCrossOriginOrigin(null);
    clearResult();
  }

  function openInTryIt(endpoint: DocEndpoint) {
    applyEndpoint(endpoint);
    document.getElementById('try-it')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function chooseEndpoint(endpoint: DocEndpoint) {
    applyEndpoint(endpoint);
    setEndpointMenuOpen(false);
  }

  function restoreHistoryEntry(id: string) {
    const entry = restoreEntry(id);
    if (!entry) return;
    const endpoint = endpoints.find((item) => endpointKey(item) === entry.endpointKey);
    if (endpoint) {
      setSelectedKey(entry.endpointKey);
    }
    setApiBase(entry.apiBase);
    setRequestPath(entry.requestPath);
    setQueryString(entry.queryString);
    setRequestBody(entry.requestBody);
    setDangerConfirmed(false);
    setPendingCrossOriginOrigin(null);
    clearResult();
    setShowHistory(false);
  }

  function getAPIKeyError() {
    if (selectedEndpoint.auth !== 'apiKey') return '';
    if (apiKeyStatus.revealLoading) return text.apiDocs.apiKeyRevealing;
    if (apiKeyStatus.revealFailed) return text.apiDocs.apiKeyRevealFailed;
    if (apiKeyStatus.mode === 'saved' && apiKeyStatus.hasSavedSelection && !apiKey.trim()) return text.apiDocs.apiKeyRevealing;
    if (!apiKey.trim()) return text.apiDocs.keyRequired;
    return '';
  }

  function handleSendClick() {
    const apiKeyError = getAPIKeyError();
    if (apiKeyError) {
      setCallError(apiKeyError);
      return;
    }
    if (selectedEndpoint.dangerous && !dangerConfirmed) {
      setConfirmModalOpen(true);
      return;
    }
    callEndpoint();
  }

  async function callEndpoint(crossOriginConfirmed = false) {
    clearResult();

    const url = buildRequestURL(apiBase, requestPath, queryString, browserBaseURL);
    if (!url) {
      setCallError(text.apiDocs.invalidURL);
      return;
    }
    const sendsAPIKey = selectedEndpoint.auth === 'apiKey';
    const apiKeyError = getAPIKeyError();
    if (apiKeyError) {
      setCallError(apiKeyError);
      return;
    }
    if (sendsAPIKey && !isSameOriginURL(url) && !crossOriginConfirmed) {
      // 跨域请求携带 API Key 时挂起执行并弹出声明式安全确认框。
      setPendingCrossOriginOrigin(url.origin);
      return;
    }

    const headers = new Headers({ Accept: 'application/json, text/markdown;q=0.9, text/plain;q=0.8' });
    let body: string | undefined;
    if (sendsAPIKey) {
      headers.set('X-API-Key', apiKey.trim());
    }
    if (requestBody.trim() && selectedEndpoint.method !== 'GET') {
      try {
        JSON.parse(requestBody);
      } catch {
        setCallError(text.apiDocs.invalidJSON);
        return;
      }
      headers.set('Content-Type', 'application/json');
      body = requestBody;
    }

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    setIsCalling(true);
    const startTime = performance.now();

    try {
      const response = await fetch(url.href, {
        method: selectedEndpoint.method,
        headers,
        body,
        credentials: 'omit',
        signal: controller.signal
      });
      const raw = await response.text();
      const elapsed = Math.round(performance.now() - startTime);

      const respHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        respHeaders[key] = value;
      });

      setDuration(elapsed);
      setResponseHeaders(respHeaders);
      setResult({
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        body: prettyBody(raw),
        url: url.href,
        method: selectedEndpoint.method
      });

      addEntry({
        endpointKey: selectedKey,
        apiBase,
        requestPath,
        queryString,
        requestBody,
        status: response.status,
        statusText: response.statusText,
        // 先对完整响应做敏感字段脱敏再截断，避免长响应切片导致敏感值明文落盘。
        responsePreview: redactHistoryText(raw).slice(0, 500),
        duration: elapsed
      });
    } catch (error) {
      setCallError(error instanceof Error && error.name === 'AbortError' ? text.apiDocs.timeout : String(error));
    } finally {
      window.clearTimeout(timeout);
      setIsCalling(false);
    }
  }

  const prompt = apiSkillPrompt(skillURL, markdownURL, language);
  const sendDisabled = isCalling || (selectedEndpoint.auth === 'apiKey' && apiKeyStatus.revealLoading);
  const sendLabel = apiKeyStatus.revealLoading ? text.apiDocs.apiKeyRevealing : isCalling ? text.apiDocs.sending : text.apiDocs.send;

  const tryItSlot = (
    <DocsChapter
      id="try-it"
      index={3}
      title={text.apiDocs.workspaceTitle}
      className="api-docs-chapter api-docs-tryit-chapter"
      lead={text.apiDocs.workspaceDesc}
    >
      <div className="api-docs-workspace" data-onboarding-target="api-docs-explorer">
        {/* 统一类 Postman / Scalar URL 请求栏 */}
        <div className="api-docs-request-bar">
          <div className="api-docs-endpoint-select" ref={endpointSelectRef}>
            <button
              type="button"
              className="api-docs-endpoint-trigger"
              aria-haspopup="listbox"
              aria-expanded={endpointMenuOpen}
              onClick={() => setEndpointMenuOpen((value) => !value)}
            >
              <span className={`method-badge method-${selectedEndpoint.method.toLowerCase()}`}>
                {selectedEndpoint.method}
              </span>
              <span className="api-docs-endpoint-trigger-title">
                {endpointTitle(selectedEndpoint, language)}
              </span>
              <ChevronDown size={15} className={endpointMenuOpen ? 'open' : ''} aria-hidden="true" />
            </button>
            <AnimatePresence>
              {endpointMenuOpen && (
                <motion.div
                  className="api-docs-endpoint-menu"
                  role="listbox"
                  aria-label={text.apiDocs.endpointsTitle}
                  initial={{ opacity: 0, y: -4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.14 }}
                >
                  <div className="api-docs-endpoint-menu-meta">
                    <span>{text.apiDocs.endpointsTitle}</span>
                    <small>{text.apiDocs.endpointCount.replace('{count}', String(endpoints.length))}</small>
                  </div>
                  {endpoints.map((endpoint) => {
                    const active = selectedKey === endpointKey(endpoint);
                    return (
                      <button
                        key={`${endpoint.method}-${endpoint.path}`}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={`api-docs-endpoint-option ${active ? 'active' : ''}`}
                        onClick={() => chooseEndpoint(endpoint)}
                      >
                        <span className={`method-badge method-${endpoint.method.toLowerCase()}`}>
                          {endpoint.method}
                        </span>
                        <span className="api-docs-endpoint-option-copy">
                          <span className="api-docs-endpoint-option-path">{endpoint.path}</span>
                          <span className="api-docs-endpoint-option-title">
                            {endpointTitle(endpoint, language)}
                          </span>
                        </span>
                        {active && <Check size={14} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <label className="api-docs-request-path-input" htmlFor="explorer-path">
            <span className="sr-only">{text.apiDocs.path}</span>
            <input
              id="explorer-path"
              className="api-docs-bar-input"
              value={requestPath}
              onChange={(event) => setRequestPath(event.target.value)}
              placeholder="/api/..."
              spellCheck={false}
            />
          </label>

          <div className="api-docs-request-bar-actions">
            <button
              type="button"
              className="btn-primary api-docs-send-btn"
              disabled={sendDisabled}
              onClick={handleSendClick}
            >
              <Play size={14} aria-hidden="true" />
              <span>{sendLabel}</span>
            </button>
            <button
              type="button"
              className={`btn-icon api-docs-history-toggle ${showHistory ? 'active' : ''}`}
              title={text.apiDocs.requestHistory}
              aria-label={text.apiDocs.requestHistory}
              aria-expanded={showHistory}
              onClick={() => setShowHistory((value) => !value)}
            >
              <History size={15} aria-hidden="true" />
              {history.length > 0 && <span className="api-docs-history-badge">{history.length}</span>}
            </button>
          </div>
        </div>

        <div className="api-docs-endpoint-summary">
          <div className="api-docs-endpoint-summary-main">
            <strong>{endpointTitle(selectedEndpoint, language)}</strong>
            <p>{endpointDesc(selectedEndpoint, language)}</p>
          </div>
          <span
            className={`api-docs-auth-pill ${
              selectedEndpoint.auth === 'apiKey'
                ? 'api-docs-auth-pill-apikey'
                : 'api-docs-auth-pill-public'
            }`}
          >
            {selectedEndpoint.auth === 'apiKey' ? text.apiDocs.authApiKeyCallable : text.apiDocs.authPublic}
          </span>
        </div>

        <div className="api-docs-workspace-grid">
          <div className="api-docs-config-panel">
            <div className="api-docs-config-section">
              <label className="api-docs-field" htmlFor="explorer-api-base">
                <span>{text.apiDocs.apiBase}</span>
                <input
                  id="explorer-api-base"
                  className="input"
                  value={apiBase}
                  onChange={(event) => setApiBase(event.target.value)}
                />
              </label>

              <div className="api-docs-field">
                <span>{text.apiDocs.apiKey}</span>
                <ApiKeySelector
                  value={apiKey}
                  onChange={setApiKey}
                  onStatusChange={handleApiKeyStatusChange}
                  placeholder={text.apiDocs.apiKeyPlaceholder}
                />
              </div>
            </div>

            <div className="api-docs-config-section">
              <div className="api-docs-field api-docs-field-wide">
                <span>{text.apiDocs.queryString}</span>
                <ParamBuilder mode="query" value={queryString} onChange={setQueryString} disabled={isCalling} />
              </div>

              <div className="api-docs-field api-docs-field-wide">
                <span>{text.apiDocs.jsonBody}</span>
                <ParamBuilder
                  mode="json"
                  value={requestBody}
                  onChange={setRequestBody}
                  disabled={isCalling || selectedEndpoint.method === 'GET'}
                />
              </div>
            </div>

            {selectedEndpoint.dangerous && (
              <label className="api-docs-danger" htmlFor="explorer-danger-confirm">
                <input
                  id="explorer-danger-confirm"
                  type="checkbox"
                  checked={dangerConfirmed}
                  onChange={(event) => setDangerConfirmed(event.target.checked)}
                />
                <AlertTriangle size={15} aria-hidden="true" />
                <span>{text.apiDocs.confirmDanger}</span>
              </label>
            )}

            <div className="api-docs-final-url">
              <Globe size={14} aria-hidden="true" />
              <code>{previewURL.href}</code>
              <button
                type="button"
                className="btn-icon"
                onClick={(event) => copy(previewURL.href, { event })}
                title={text.common.copy}
                aria-label={text.common.copy}
              >
                <Copy size={13} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="api-docs-preview-panel">
            <div className="api-docs-call-layout">
              <div className="api-docs-call-panel">
                <div className="api-docs-call-head">
                  <span className="api-docs-call-title">
                    <Terminal size={14} aria-hidden="true" />
                    {text.apiDocs.requestPreview}
                  </span>
                  <div className="api-docs-call-actions">
                    <button
                      type="button"
                      className={`api-docs-panel-action-btn ${showCodeGen ? 'active' : ''}`}
                      onClick={() => setShowCodeGen((value) => !value)}
                      title={text.apiDocs.generateCode}
                      aria-label={text.apiDocs.generateCode}
                      aria-expanded={showCodeGen}
                    >
                      <Code size={14} aria-hidden="true" />
                      <span>{text.apiDocs.generateCode}</span>
                    </button>
                    <button
                      type="button"
                      className="api-docs-panel-action-btn"
                      onClick={(event) => copy(showCodeGen ? generatedSnippet : preview, { event })}
                    >
                      <Copy size={14} aria-hidden="true" />
                      <span>{text.common.copy}</span>
                    </button>
                  </div>
                </div>
                {showCodeGen ? (
                  <div className="api-docs-codegen">
                    <div className="api-docs-codegen-tabs">
                      {CODE_GEN_LANGUAGES.map((lang) => (
                        <button
                          key={lang}
                          type="button"
                          className={codeGenLang === lang ? 'active' : ''}
                          onClick={() => setCodeGenLang(lang)}
                        >
                          {codeGenLabel(lang)}
                        </button>
                      ))}
                    </div>
                    <pre aria-label="Generated code"><code>{generatedSnippet}</code></pre>
                  </div>
                ) : (
                  <pre aria-label="Request preview"><code>{preview}</code></pre>
                )}
              </div>

              <div className="api-docs-call-panel api-docs-response-panel">
                <div className="api-docs-call-head">
                  <span className="api-docs-call-title">
                    <Send size={14} aria-hidden="true" />
                    {text.apiDocs.response}
                  </span>
                  <button
                    type="button"
                    className="api-docs-panel-action-btn api-docs-panel-action-primary"
                    disabled={sendDisabled}
                    onClick={handleSendClick}
                  >
                    <Play size={13} aria-hidden="true" />
                    <span>{sendLabel}</span>
                  </button>
                </div>
                <ResponsePanel
                  result={result}
                  callError={callError}
                  duration={duration}
                  responseHeaders={responseHeaders}
                  onCopyBody={() => result && copy(result.body)}
                  emptyText={text.apiDocs.noResponse}
                />
              </div>
            </div>

            <div className="api-docs-reference-notes">
              <section className="api-docs-note">
                <h2>{text.apiDocs.authTitle}</h2>
                <p>{text.apiDocs.authDesc}</p>
              </section>
              <section className="api-docs-note">
                <h2>{text.apiDocs.responseTitle}</h2>
                <p>{text.apiDocs.responseDesc}</p>
              </section>
            </div>

            <ApiDocsHistory
              showHistory={showHistory}
              history={history}
              setShowHistory={setShowHistory}
              clearHistory={clearHistory}
              removeEntry={removeEntry}
              restoreHistoryEntry={restoreHistoryEntry}
            />
          </div>
        </div>
      </div>
    </DocsChapter>
  );

  return (
    <div className="api-docs-page">
      <ApiDocsHero markdownURL={markdownURL} skillURL={skillURL} prompt={prompt} markdown={markdown} />

      <div className="api-docs-doc-layout">
        <ApiDocsToc
          items={tocItems}
          activeId={activeId}
          mobileOpen={tocMobileOpen}
          onToggleMobile={() => setTocMobileOpen((value) => !value)}
        />
        <div className="api-docs-article" ref={articleRef}>
          <ApiDocsArticle
            language={language}
            apiBase={apiBase}
            tryEndpoints={endpoints}
            onTryEndpoint={openInTryIt}
            tryItSlot={tryItSlot}
            referenceSlot={
              <ApiDocsReference
                endpoints={allEndpoints}
                language={language}
                onTryEndpoint={openInTryIt}
              />
            }
            markdownPreviewSlot={
              <ApiDocsMarkdownPreview markdown={markdown} isError={docs.isError} markdownURL={markdownURL} />
            }
          />
        </div>
      </div>

      <ConfirmModal
        open={confirmModalOpen}
        title={text.apiDocs.confirmDangerTitle}
        description={text.apiDocs.confirmDangerDesc || `You are about to send a ${selectedEndpoint.method} request to ${selectedEndpoint.path}. This operation may delete data.`}
        danger
        requireType={selectedEndpoint.path}
        confirmText={text.common.delete}
        cancelText={text.common.cancel}
        onConfirm={() => {
          setConfirmModalOpen(false);
          callEndpoint();
        }}
        onCancel={() => setConfirmModalOpen(false)}
      />

      {/* 跨域发送 API Key 声明式确认弹窗 */}
      <ConfirmModal
        open={pendingCrossOriginOrigin !== null}
        title={language === 'en-US' ? 'Send API Key to External Origin' : '向外部地址发送 API Key'}
        description={text.apiDocs.externalKeyConfirm.replace('{origin}', pendingCrossOriginOrigin ?? '')}
        danger
        confirmText={language === 'en-US' ? 'Continue Sending' : '继续发送'}
        cancelText={text.common.cancel}
        onConfirm={() => {
          setPendingCrossOriginOrigin(null);
          void callEndpoint(true);
        }}
        onCancel={() => {
          setPendingCrossOriginOrigin(null);
          setCallError(text.apiDocs.externalKeyCanceled);
        }}
      />
    </div>
  );
}

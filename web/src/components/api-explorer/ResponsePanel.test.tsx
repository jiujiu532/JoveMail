import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { ResponsePanel } from './ResponsePanel';

describe('ResponsePanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders a single localized copy button and localized headers/json summary', async () => {
    const result = {
      ok: true,
      status: 200,
      statusText: 'OK',
      body: JSON.stringify({ items: ['a', 'b'] }),
      url: 'https://mail.example.test/api/test',
      method: 'GET'
    };

    await act(async () => {
      root.render(
        <ResponsePanel
          result={result}
          callError=""
          duration={25}
          responseHeaders={{ 'content-type': 'application/json' }}
          onCopyBody={vi.fn()}
          emptyText="暂无响应"
        />
      );
    });

    // JSON 响应下仅保留顶栏一个复制按钮，避免与 JsonViewer 重复
    const copyButtons = Array.from(container.querySelectorAll('button')).filter(
      (btn) => btn.textContent?.includes('复制') || btn.textContent?.includes('Copy')
    );
    expect(copyButtons).toHaveLength(1);
    expect(copyButtons[0].textContent).toContain('复制');
    expect(copyButtons[0].getAttribute('title')).toBe('复制响应体');
    expect(container.textContent).toContain('响应头');

    // 折叠 JSON 数组节点验证中文本地化项数提示
    const collapseBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('[')
    );
    expect(collapseBtn).toBeTruthy();
    act(() => collapseBtn?.click());
    expect(container.textContent).toContain('2 项]');

    // 切换英文后文案同步切换
    await act(async () => {
      useAppStore.setState({ language: 'en-US' });
    });
    expect(container.textContent).toContain('Response Headers');
    expect(container.textContent).toContain('Copy');
    expect(container.textContent).toContain('2 items]');
  });
});

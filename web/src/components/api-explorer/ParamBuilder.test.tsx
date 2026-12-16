import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { ParamBuilder } from './ParamBuilder';

describe('ParamBuilder', () => {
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

  it('localizes form controls in zh-CN and en-US', async () => {
    await act(async () => {
      root.render(
        <ParamBuilder mode="query" value="limit=10" onChange={vi.fn()} />
      );
    });

    expect(container.textContent).toContain('表单');
    const addBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('添加参数')
    )!;
    expect(addBtn).toBeTruthy();
    await act(async () => {
      addBtn.click();
    });
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.title).toBe('包含在请求中');
    const inputs = container.querySelectorAll<HTMLInputElement>('input[type="text"]');
    expect(inputs[0].placeholder).toBe('参数名');
    expect(inputs[1].placeholder).toBe('参数值');

    await act(async () => {
      useAppStore.setState({ language: 'en-US' });
    });
    expect(container.textContent).toContain('Form');
    expect(container.textContent).toContain('Add parameter');
    expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.title).toBe('Include in output');
    const enInputs = container.querySelectorAll<HTMLInputElement>('input[type="text"]');
    expect(enInputs[0].placeholder).toBe('key');
    expect(enInputs[1].placeholder).toBe('value');
  });
});

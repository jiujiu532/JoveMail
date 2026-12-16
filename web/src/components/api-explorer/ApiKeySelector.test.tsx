import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store';
import { ApiKeySelector } from './ApiKeySelector';

describe('ApiKeySelector', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAppStore.setState({ ...useAppStore.getInitialState(), language: 'zh-CN', page: 'api-docs' });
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

  it('never calls /reveal, supports pasting saved keys, and links to create a new key', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const onChange = vi.fn();
    const onStatusChange = vi.fn();

    await act(async () => {
      root.render(
        <ApiKeySelector value="" onChange={onChange} onStatusChange={onStatusChange} />
      );
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(onStatusChange).toHaveBeenCalledWith({
      mode: 'manual',
      selectedKeyId: '',
      revealLoading: false,
      revealFailed: false,
      hasSavedSelection: false
    });

    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(input).not.toBeNull();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'key-jovemail-pasted');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith('key-jovemail-pasted');

    const createLink = container.querySelector<HTMLButtonElement>('button')!;
    expect(createLink.textContent).toContain('前往创建新密钥');
    act(() => createLink.click());
    expect(useAppStore.getState().page).toBe('api-keys');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

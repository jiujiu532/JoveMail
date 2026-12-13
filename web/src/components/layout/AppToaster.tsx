import { useEffect, useState } from 'react';
import { Toaster } from 'sonner';
import { useAppStore } from '../../store';
import '../../styles/toast.css';

type ResolvedTheme = 'light' | 'dark';

function readSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'light';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function AppToaster() {
  const theme = useAppStore((state) => state.theme);
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(readSystemTheme);

  useEffect(() => {
    if (theme !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const syncTheme = (matches: boolean) => setSystemTheme(matches ? 'dark' : 'light');
    syncTheme(mediaQuery.matches);

    const handleChange = (event: MediaQueryListEvent) => syncTheme(event.matches);
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleChange);
      return () => mediaQuery.removeEventListener('change', handleChange);
    }
    mediaQuery.addListener(handleChange);
    return () => mediaQuery.removeListener(handleChange);
  }, [theme]);

  const resolvedTheme: ResolvedTheme = theme === 'system' ? systemTheme : theme;

  return (
    <Toaster
      theme={resolvedTheme}
      position="top-center"
      offset={10}
      mobileOffset={10}
      gap={8}
      visibleToasts={4}
      closeButton
      toastOptions={{
        unstyled: false,
        classNames: {
          toast: 'app-toast',
          title: 'app-toast-title',
          description: 'app-toast-desc',
          closeButton: 'app-toast-close',
          icon: 'app-toast-icon',
          actionButton: 'app-toast-action',
          cancelButton: 'app-toast-cancel'
        }
      }}
    />
  );
}

import type { ReactNode } from 'react';
import {
  AppRouteRuntimeContext,
  type AppRouteRuntime,
  type ReviewSelectionDraft,
} from './routeRuntimeContext';

export type { AppRouteRuntime, ReviewSelectionDraft };

export function AppRouteRuntimeProvider({
  value,
  children,
}: {
  value: AppRouteRuntime;
  children: ReactNode;
}) {
  return (
    <AppRouteRuntimeContext.Provider value={value}>
      {children}
    </AppRouteRuntimeContext.Provider>
  );
}

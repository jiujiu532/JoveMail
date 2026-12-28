import { createContext, useContext } from 'react';
import type { InstallStatus, User } from '../api';

export interface ReviewSelectionDraft {
  userId: number;
  emails: string[];
}

export interface AppRouteRuntime {
  user: User | null;
  signedIn: boolean;
  bootLoading: boolean;
  needsInstall: boolean;
  installedConfirmed: boolean;
  installCheckFailed: boolean;
  installStatus?: InstallStatus;
  installStatusLoading: boolean;
  refreshAuth: () => Promise<void>;
  refreshInstall: () => Promise<void>;
  reviewSelection?: ReviewSelectionDraft;
  setReviewSelection: (next: ReviewSelectionDraft | undefined) => void;
}

export const AppRouteRuntimeContext = createContext<AppRouteRuntime | null>(null);

export function useAppRouteRuntime(): AppRouteRuntime {
  const value = useContext(AppRouteRuntimeContext);
  if (!value) {
    throw new Error('useAppRouteRuntime must be used inside AppRouteRuntimeProvider');
  }
  return value;
}

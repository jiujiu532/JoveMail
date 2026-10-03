import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { UseMutationOptions, QueryKey } from '@tanstack/react-query';
import { isQuotaExhaustedError } from '../api';
import { notifySuccess } from '../lib/feedback';
import { toast } from 'sonner';

export interface MutationFeedbackOptions<TData = unknown, TError = Error, TVariables = void, TContext = unknown>
  extends Omit<UseMutationOptions<TData, TError, TVariables, TContext>, 'onSuccess' | 'onError'> {
  successMessage?: string;
  errorMessage?: string;
  mapError?: (error: TError) => string;
  invalidateQueries?: QueryKey[];
  onSuccess?: (data: TData, variables: TVariables, context: TContext) => void;
  onError?: (error: TError, variables: TVariables, context: TContext | undefined) => void;
  onSuccessFeedback?: (data: TData, variables: TVariables, context: TContext | undefined) => void;
}

/**
 * Enhanced useMutation hook with automatic success/error feedback and query invalidation.
 *
 * @example
 * const deleteMutation = useMutationFeedback({
 *   mutationFn: (id: number) => api(`/api/keys/${id}`, { method: 'DELETE' }),
 *   successMessage: 'API Key deleted successfully',
 *   invalidateQueries: [['api-keys']],
 * });
 */
export function useMutationFeedback<TData = unknown, TError = Error, TVariables = void, TContext = unknown>(
  options: MutationFeedbackOptions<TData, TError, TVariables, TContext>
) {
  const queryClient = useQueryClient();
  const {
    successMessage,
    errorMessage,
    mapError,
    invalidateQueries,
    onSuccessFeedback,
    onSuccess: userOnSuccess,
    onError: userOnError,
    ...restOptions
  } = options;

  return useMutation<TData, TError, TVariables, TContext>({
    ...restOptions,
    onSuccess: (data, variables, context) => {
      // Show success toast
      if (successMessage) {
        notifySuccess(successMessage);
      }

      // Invalidate queries
      if (invalidateQueries) {
        invalidateQueries.forEach((queryKey) => {
          queryClient.invalidateQueries({ queryKey });
        });
      }

      // Custom success feedback
      onSuccessFeedback?.(data, variables, context);

      // Call original onSuccess if provided
      userOnSuccess?.(data, variables, context);
    },
    onError: (error, variables, context) => {
      // 配额超限已由 api.ts 的全局 429 富提示接管，避免重复 toast。
      if (isQuotaExhaustedError(error)) {
        userOnError?.(error, variables, context);
        return;
      }

      // Show error toast
      const message = errorMessage || mapError?.(error) || (error instanceof Error ? error.message : 'Operation failed');
      toast.error(message);

      // Call original onError if provided
      userOnError?.(error, variables, context);
    },
  });
}

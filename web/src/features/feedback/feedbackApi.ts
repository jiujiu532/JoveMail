import { api, postJSON, type PaginatedResponse } from '../../api';
import type {
  AdminFeedbackSummary,
  AdminFeedbackTicket,
  FeedbackMessage,
  FeedbackReplyInput,
  FeedbackTicket,
  FeedbackTicketInput,
} from './types';

export type AdminFeedbackTicketsPage = PaginatedResponse<AdminFeedbackTicket> & {
  summary?: AdminFeedbackSummary;
};

export function listFeedbackTickets(
  params?: { page?: number; per_page?: number; status?: string },
  options?: { signal?: AbortSignal }
) {
  const search = new URLSearchParams();
  if (params?.page) search.set('page', String(params.page));
  if (params?.per_page) search.set('per_page', String(params.per_page));
  if (params?.status && params.status !== 'all') search.set('status', params.status);
  const query = search.toString();
  return api<PaginatedResponse<FeedbackTicket>>(
    `/api/feedback/tickets${query ? `?${query}` : ''}`,
    { signal: options?.signal }
  );
}

export function createFeedbackTicket(body: FeedbackTicketInput) {
  return postJSON<FeedbackTicket>('/api/feedback/tickets', body);
}

export function getFeedbackTicket(id: number, options?: { signal?: AbortSignal }) {
  return api<FeedbackTicket>(`/api/feedback/tickets/${id}`, { signal: options?.signal });
}

export function replyFeedbackTicket(id: number, body: FeedbackReplyInput) {
  return postJSON<FeedbackMessage>(`/api/feedback/tickets/${id}/replies`, body);
}

export function listAdminFeedbackTickets(
  params: {
    page: number;
    per_page: number;
    search?: string;
    q?: string;
    status?: string;
    waiting?: string;
    created_from?: string;
    created_before?: string;
    sort?: string;
    direction?: 'asc' | 'desc';
  },
  options?: { signal?: AbortSignal }
) {
  const search = new URLSearchParams({
    page: String(params.page),
    per_page: String(params.per_page),
  });
  const keyword = (params.q ?? params.search ?? '').trim();
  if (keyword) search.set('q', keyword);
  if (params.status && params.status !== 'all') search.set('status', params.status);
  if (params.waiting && params.waiting !== 'all') search.set('waiting', params.waiting);
  if (params.created_from) search.set('created_from', params.created_from);
  if (params.created_before) search.set('created_before', params.created_before);
  if (params.sort) search.set('sort', params.sort);
  if (params.direction) search.set('direction', params.direction);
  return api<AdminFeedbackTicketsPage>(`/api/admin/feedback/tickets?${search.toString()}`, {
    signal: options?.signal,
  });
}

export function getAdminFeedbackTicket(id: number, options?: { signal?: AbortSignal }) {
  return api<AdminFeedbackTicket>(`/api/admin/feedback/tickets/${id}`, {
    signal: options?.signal,
  });
}

export function replyAdminFeedbackTicket(id: number, body: FeedbackReplyInput) {
  return postJSON<FeedbackMessage>(`/api/admin/feedback/tickets/${id}/replies`, body);
}

export function closeAdminFeedbackTicket(id: number) {
  return postJSON<AdminFeedbackTicket>(`/api/admin/feedback/tickets/${id}/close`, {});
}

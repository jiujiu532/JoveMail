import { api, postJSON, type PaginatedResponse } from '../../api';
import type { AdminFeedbackTicket, FeedbackMessage, FeedbackReplyInput, FeedbackTicket, FeedbackTicketInput } from './types';

export function listFeedbackTickets(params?: { page?: number; per_page?: number; status?: string }) {
  const search = new URLSearchParams();
  if (params?.page) search.set('page', String(params.page));
  if (params?.per_page) search.set('per_page', String(params.per_page));
  if (params?.status && params.status !== 'all') search.set('status', params.status);
  const query = search.toString();
  return api<PaginatedResponse<FeedbackTicket>>(`/api/feedback/tickets${query ? `?${query}` : ''}`);
}

export function createFeedbackTicket(body: FeedbackTicketInput) {
  return postJSON<FeedbackTicket>('/api/feedback/tickets', body);
}

export function getFeedbackTicket(id: number) {
  return api<FeedbackTicket>(`/api/feedback/tickets/${id}`);
}

export function replyFeedbackTicket(id: number, body: FeedbackReplyInput) {
  return postJSON<FeedbackMessage>(`/api/feedback/tickets/${id}/replies`, body);
}

export function listAdminFeedbackTickets(params: {
  page: number;
  per_page: number;
  search?: string;
  status?: string;
  waiting?: string;
}) {
  const search = new URLSearchParams({
    page: String(params.page),
    per_page: String(params.per_page)
  });
  if (params.search?.trim()) search.set('q', params.search.trim());
  if (params.status && params.status !== 'all') search.set('status', params.status);
  if (params.waiting && params.waiting !== 'all') search.set('waiting', params.waiting);
  return api<PaginatedResponse<AdminFeedbackTicket>>(`/api/admin/feedback/tickets?${search.toString()}`);
}

export function getAdminFeedbackTicket(id: number) {
  return api<AdminFeedbackTicket>(`/api/admin/feedback/tickets/${id}`);
}

export function replyAdminFeedbackTicket(id: number, body: FeedbackReplyInput) {
  return postJSON<FeedbackMessage>(`/api/admin/feedback/tickets/${id}/replies`, body);
}

export function closeAdminFeedbackTicket(id: number) {
  return postJSON<AdminFeedbackTicket>(`/api/admin/feedback/tickets/${id}/close`, {});
}

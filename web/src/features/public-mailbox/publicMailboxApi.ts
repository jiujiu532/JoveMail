import { api, patchJSON, postJSON, type MessageDetail, type MessageSummary } from '../../api';
import { asItemList, type AdminPublicSourcePatch, type PublicCredentialStatus, type PublicMailbox, type PublicPurchaseRequest, type PublicPurchaseResult, type PublicSourceId, type PublicSourcesResponse } from './types';

export function listPublicSources() {
  return api<PublicSourcesResponse>('/api/public-sources');
}

export function putPublicSourceCredential(sourceId: PublicSourceId, secret: string) {
  return api<PublicCredentialStatus>(`/api/public-sources/${encodeURIComponent(sourceId)}/credential`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret })
  });
}

export function purchasePublicCatalog(body: PublicPurchaseRequest) {
  return postJSON<PublicPurchaseResult>('/api/public-catalog/purchase', body);
}

export async function listPublicMailboxes() {
  const data = await api<PublicMailbox[] | { items: PublicMailbox[] }>('/api/public-mailboxes');
  return asItemList(data);
}

export function deletePublicMailbox(id: number) {
  return api<{ ok?: boolean }>(`/api/public-mailboxes/${id}`, { method: 'DELETE' });
}

export async function listPublicMail(mailboxId: number) {
  const data = await api<MessageSummary[] | { items: MessageSummary[] }>(
    `/api/public-mail?mailbox_id=${encodeURIComponent(String(mailboxId))}`
  );
  return asItemList(data);
}

export function getPublicMailMessage(messageId: string) {
  return api<MessageDetail>(`/api/public-mail/messages/${encodeURIComponent(messageId)}`);
}

export function patchAdminPublicSource(sourceId: PublicSourceId, body: AdminPublicSourcePatch) {
  return patchJSON(`/api/admin/public-sources/${encodeURIComponent(sourceId)}`, body);
}

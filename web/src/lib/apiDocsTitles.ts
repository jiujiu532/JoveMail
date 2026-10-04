/** English overlay for OpenAPI frontend titles (Go copy stays Chinese). */

export type EndpointCopy = { title: string; description: string };

function overlayKey(method: string, path: string) {
  const normalized = (path.startsWith('/') ? path : `/${path}`).replace(/\{([^}]+)\}/g, ':$1');
  return `${method.toUpperCase()} ${normalized}`;
}

const ENGLISH_ENDPOINT_COPY: Record<string, EndpointCopy> = {
  'GET /api/health': {
    title: 'Health',
    description: 'Check whether the API is reachable.'
  },
  'GET /api/version': {
    title: 'Version',
    description: 'Read service version, commit, and build time.'
  },
  'GET /api/docs.md': {
    title: 'Markdown docs',
    description: 'Read the AI-oriented Markdown API reference.'
  },
  'GET /api/skill.md': {
    title: 'Skill guide',
    description: 'Read the AI assistant Skill guide.'
  },
  'GET /api/openapi.json': {
    title: 'OpenAPI JSON',
    description: 'Read the machine-readable OpenAPI document as JSON.'
  },
  'GET /api/openapi.yaml': {
    title: 'OpenAPI YAML',
    description: 'Read the machine-readable OpenAPI document as YAML.'
  },
  'GET /api/domains/available': {
    title: 'Available domains',
    description: 'List public domains and private domains the current API Key can use.'
  },
  'POST /api/generate-email': {
    title: 'Generate mailbox',
    description: 'Create a root or wildcard-subdomain mailbox, optionally with a one-time share URL.'
  },
  'GET /api/mailboxes': {
    title: 'Mailbox list',
    description: 'List mailboxes created by the API Key owner.'
  },
  'DELETE /api/mailboxes/:id': {
    title: 'Delete mailbox',
    description: 'Delete a mailbox record and its stored mail.'
  },
  'GET /api/emails': {
    title: 'Email list',
    description: 'List mailbox mail without marking it read.'
  },
  'GET /api/emails/next': {
    title: 'Next unread email',
    description: 'Poll the newest unread message and auto-mark it read.'
  },
  'GET /api/email/:id': {
    title: 'Read email',
    description: 'Read one message body, headers, read state, and attachment metadata.'
  },
  'GET /api/remote-mail': {
    title: 'Live remote fetch',
    description: 'Live Graph/IMAP fetch for a remote address or local alias. Not first-party /api/emails.'
  },
  'GET /api/remote-mail/next': {
    title: 'Next unread remote email',
    description: 'Return an imported unread remote message, or live-fetch the first inbox unread.'
  },
  'GET /api/remote-mail/messages/:message_id': {
    title: 'Imported remote email',
    description: 'Read an imported remote message owned by the current caller.'
  },
  'GET /api/remote-mail/accounts': {
    title: 'Remote account pool',
    description: 'List the current owner’s remote connections without credentials.'
  },
  'PATCH /api/email/:id/read': {
    title: 'Mark as read',
    description: 'Mark one message as read.'
  },
  'DELETE /api/email/:id': {
    title: 'Delete email',
    description: 'Delete one message the current API Key can access.'
  },
  'DELETE /api/emails/clear': {
    title: 'Clear inbox',
    description: 'Delete all stored mail in a mailbox.'
  },
  'GET /api/stats': {
    title: 'Stats',
    description: 'Read stats visible to the API Key owner.'
  },
  'GET /api/public-sources': {
    title: 'Public mailbox sources',
    description: 'Web session. Source catalog, credential mode, and purchase/TTL ranges. No secrets.'
  },
  'PUT /api/public-sources/:id/credential': {
    title: 'Save public-source secret',
    description: 'Web session. Store or clear the current user’s secret for a public source.'
  },
  'POST /api/public-catalog/purchase': {
    title: 'Buy public mailboxes',
    description: 'Open 1–limit empty public boxes for a source. Response has no secrets.'
  },
  'GET /api/public-mailboxes': {
    title: 'Public mailbox list',
    description: 'List public mailboxes opened for the current owner. No secrets.'
  },
  'DELETE /api/public-mailboxes/:id': {
    title: 'Delete public mailbox',
    description: 'Delete an owned public mailbox and its stored mail.'
  },
  'GET /api/public-mail': {
    title: 'Public mailbox mail',
    description: 'Fetch then list stored mail for a public mailbox.'
  },
  'GET /api/public-mail/next': {
    title: 'Next unread public email',
    description: 'Fetch then return the newest unread public message and mark it read.'
  },
  'GET /api/public-mail/messages/:id': {
    title: 'Public mailbox email',
    description: 'Read one owned public-mailbox message by ID.'
  },
  'GET /api/shared/:token': {
    title: 'Open shared mailbox',
    description: 'Open a share token; mailbox shares use a share key.'
  },
  'GET /api/shared/:token/messages': {
    title: 'Shared mailbox mail list',
    description: 'List mail in a mailbox share that includes a share key.'
  },
  'GET /api/shared/:token/messages/:message_id': {
    title: 'Read shared mailbox email',
    description: 'Read one message from a mailbox share that includes a share key.'
  },
  'GET /api/remote-connections': {
    title: 'Remote connection list',
    description: 'Web session. List Gmail/Outlook connections by family.'
  },
  'POST /api/remote-connections': {
    title: 'Create remote connection',
    description: 'Web session. Credentials are write-only.'
  },
  'DELETE /api/remote-connections/:id': {
    title: 'Delete remote connection',
    description: 'Web session. Delete a connection and its imported mail.'
  },
  'POST /api/remote-connections/:id/sync': {
    title: 'Sync remote connection',
    description: 'Web session. Import a recent mail snapshot for the connection.'
  },
  'POST /api/remote-connections/:id/pull-all': {
    title: 'Pull all',
    description: 'Web session. Self-bound only. Re-import local copies, ignoring tombstones.'
  },
  'GET /api/remote-connections/:id/messages': {
    title: 'Remote message list',
    description: 'Imported mail in this connection’s scope.'
  },
  'GET /api/remote-connections/:id/live-messages': {
    title: 'Live remote messages',
    description: 'Live folder + search for this connection.'
  },
  'POST /api/remote-connections/:id/messages/bulk-read': {
    title: 'Bulk mark read',
    description: 'Bulk-mark imported messages as read.'
  },
  'GET /api/remote-connections/:id/messages/:message_id': {
    title: 'Remote message detail',
    description: 'Connection-scoped message detail.'
  },
  'POST /api/remote-connections/:id/messages/:message_id/read': {
    title: 'Mark remote message read',
    description: 'Web session. Mark an imported remote message as read.'
  },
  'DELETE /api/remote-connections/:id/messages/:message_id': {
    title: 'Delete remote message',
    description: 'Web session. Graph provider-side delete, then local snapshot cleanup.'
  },
  'GET /api/remote-connections/:id/messages/:message_id/raw': {
    title: 'Remote EML',
    description: 'Connection-scoped raw message when stored on import.'
  },
  'GET /api/remote-connections/:id/messages/:message_id/attachments/:attachment_id': {
    title: 'Remote attachment',
    description: 'Connection-scoped attachment when stored on disk.'
  },
  'GET /api/remote-connections/:id/aliases': {
    title: 'Local alias list',
    description: 'JoveMail local query aliases. Not provider-side aliases.'
  },
  'PUT /api/remote-connections/:id/aliases': {
    title: 'Replace local aliases',
    description: 'Replace JoveMail local query aliases. Not provider-side aliases.'
  },
  'POST /api/remote-connections/:id/credentials': {
    title: 'Update Outlook credentials',
    description: 'Outlook only. Credentials are never echoed.'
  },
  'PATCH /api/remote-connections/:id': {
    title: 'Update connection metadata',
    description: 'Note, group, and tags. Does not rewrite credentials.'
  },
  'POST /api/remote-connections/batch': {
    title: 'Batch import remote connections',
    description: 'Up to 50 rows, partial success. Secrets are never echoed.'
  },
  'POST /api/remote-connections/bulk-sync': {
    title: 'Bulk sync',
    description: 'Explicit IDs plus family.'
  },
  'POST /api/remote-connections/bulk-delete': {
    title: 'Bulk delete',
    description: 'Explicit IDs plus family.'
  },
  'POST /api/remote-connections/export/verify': {
    title: 'Export re-check',
    description: 'Exchange the login password for a one-time export token.'
  },
  'POST /api/remote-connections/export-selected': {
    title: 'Export selected connections',
    description: 'Download TXT after the export re-check.'
  },
  'GET /api/remote-connection-groups': {
    title: 'Remote group list',
    description: 'Owner + family scoped groups.'
  },
  'POST /api/remote-connection-groups': {
    title: 'Create remote group',
    description: 'Web session.'
  },
  'PATCH /api/remote-connection-groups/:id': {
    title: 'Update remote group',
    description: 'Web session.'
  },
  'DELETE /api/remote-connection-groups/:id': {
    title: 'Delete remote group',
    description: 'Clears the group link. Does not delete connections.'
  },
  'GET /api/remote-connection-tags': {
    title: 'Remote tag list',
    description: 'Web session.'
  },
  'POST /api/remote-connection-tags': {
    title: 'Create remote tag',
    description: 'Web session.'
  },
  'DELETE /api/remote-connection-tags/:id': {
    title: 'Delete remote tag',
    description: 'Web session.'
  },
  'POST /api/cdk/redeem': {
    title: 'Redeem CDK',
    description: 'Web session. Redeem a code. The full code is not returned.'
  },
  'POST /api/domain-catalog/purchase': {
    title: 'Bulk-buy domain mailboxes',
    description: 'Create first-party mailboxes in a batch. Legacy generate-email still creates one at a time.'
  },
  'GET /api/email/:id/attachments/:attachment_id': {
    title: 'Download attachment',
    description: 'Download a stored mail attachment as binary.'
  }
};

const CJK = /[一-鿿]/;

export function looksCJK(value: string) {
  return CJK.test(value);
}

export function englishEndpointCopy(method: string, path: string): EndpointCopy | undefined {
  return ENGLISH_ENDPOINT_COPY[overlayKey(method, path)];
}

export function localizeEndpointTitles(
  method: string,
  path: string,
  zhTitle: string,
  zhDesc: string
): { zhTitle: string; zhDesc: string; enTitle: string; enDesc: string } {
  const overlay = englishEndpointCopy(method, path);
  const fallback = `${method.toUpperCase()} ${path}`;
  return {
    zhTitle,
    zhDesc,
    enTitle: overlay?.title || (looksCJK(zhTitle) ? fallback : zhTitle),
    enDesc: overlay?.description || (looksCJK(zhDesc) ? overlay?.title || fallback : zhDesc)
  };
}

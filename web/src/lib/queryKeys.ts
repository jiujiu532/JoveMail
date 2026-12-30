export const queryKeys = {
  me: ['me'] as const,
  installStatus: ['install-status'] as const,
  publicStats: ['public-stats'] as const,
  stats: ['stats'] as const,
  userOnboarding: ['user-onboarding'] as const,
  plans: ['plans'] as const,
  quotaUsage: ['quota-usage'] as const,
  mailPlanes: ['mail-planes'] as const,
  advancedCatalog: ['advanced-catalog'] as const,
  billing: {
    ordersRoot: ['billing-orders'] as const,
    orders: (page: number, perPage: number) => ['billing-orders', page, perPage] as const,
    balanceRoot: ['billing-balance'] as const,
    balance: (page: number, perPage: number) => ['billing-balance', page, perPage] as const,
    timelineRoot: ['billing-timeline'] as const,
    timeline: (page: number, perPage: number, category: string, status: string, q: string) =>
      ['billing-timeline', page, perPage, category, status, q] as const
  },
  cdk: {
    redemptionsRoot: ['cdk-redemptions'] as const,
    redemptions: (page: number, perPage: number) => ['cdk-redemptions', page, perPage] as const
  },
  oauthProviders: ['oauth-providers'] as const,
  loginSettings: ['login-settings'] as const,
  loginSettingsEmailDelivery: (deliveryId: number | string | null) => ['login-settings', 'email-delivery', deliveryId] as const,
  domains: {
    all: ['domains-all'] as const,
    available: ['domains-available'] as const,
    availableFor: (apiKey = '') => ['domains-available', apiKey] as const
  },
  donate: {
    me: ['donate-rewards-me'] as const
  },
  apiKeys: {
    all: ['api-keys'] as const,
    mailboxStats: ['api-keys', 'mailbox-stats'] as const
  },
  tasks: {
    allRoot: ['app-tasks'] as const,
    listRoot: (userId: number | null | undefined) => ['app-tasks', userId ?? 'anon'] as const,
    list: (userId: number | null | undefined, params: object) => ['app-tasks', userId ?? 'anon', params] as const,
    detailRoot: (userId: number | null | undefined) => ['app-task-detail', userId ?? 'anon'] as const,
    detail: (userId: number | null | undefined, taskRef: string | null) =>
      ['app-task-detail', userId ?? 'anon', taskRef] as const
  },
  exports: {
    allRoot: ['app-exports'] as const,
    listRoot: (userId: number | null | undefined) => ['app-exports', userId ?? 'anon'] as const,
    list: (
      userId: number | null | undefined,
      params: { resource?: string; page: number; perPage: number }
    ) =>
      ['app-exports', userId ?? 'anon', params.resource ?? 'all', params.page, params.perPage] as const
  },
  admin: {
    workersRoot: ['admin-workers'] as const,
    workerStatus: (userId?: number | null, authzScope?: string) =>
      ['admin-workers', 'status', userId ?? 'anon', authzScope ?? 'anon'] as const,
    tasksRoot: ['admin-tasks'] as const,
    tasksListRoot: (userId: number | null | undefined, authzScope: string) =>
      ['admin-tasks', 'list', userId ?? 'anon', authzScope] as const,
    tasks: (userId: number | null | undefined, authzScope: string, params: object) =>
      ['admin-tasks', 'list', userId ?? 'anon', authzScope, params] as const,
    taskDetailRoot: (userId: number | null | undefined, authzScope: string) =>
      ['admin-tasks', 'detail', userId ?? 'anon', authzScope] as const,
    taskDetail: (userId: number | null | undefined, authzScope: string, taskRef: string | null) =>
      ['admin-tasks', 'detail', userId ?? 'anon', authzScope, taskRef] as const,
    exportsRoot: ['admin-exports'] as const,
    exportsListRoot: (userId: number | null | undefined, authzScope: string) =>
      ['admin-exports', userId ?? 'anon', authzScope] as const,
    exports: (
      userId: number | null | undefined,
      authzScope: string,
      params: { resource?: string; page: number; perPage: number }
    ) =>
      [
        'admin-exports',
        userId ?? 'anon',
        authzScope,
        params.resource ?? 'all',
        params.page,
        params.perPage
      ] as const,
    announcements: ['admin-announcements'] as const,
    announcementsRoot: ['admin-announcements'] as const,
    oauthProviders: ['admin-oauth-providers'] as const,
    registrationSettings: ['admin-registration-settings'] as const,
    registrationEmailDelivery: (deliveryId: number | string | null) => ['admin-registration-settings', 'email-delivery', deliveryId] as const,
    loginSecurity: ['admin-login-security'] as const,
    loginSettings: ['admin-login-settings'] as const,
    loginSettingsEmailDelivery: (deliveryId: number | string | null) => ['admin-login-settings', 'email-delivery', deliveryId] as const,
    quotaSettings: ['admin-quota-settings'] as const,
    stats: ['admin-stats'] as const,
    timeseriesRoot: ['admin-stats-timeseries'] as const,
    timeseries: (range: string) => ['admin-stats-timeseries', range] as const,
    domainHealthRoot: ['admin-domain-health'] as const,
    domainHealth: (page: number, perPage: number, search: string, filters: object) => ['admin-domain-health', page, perPage, search, filters] as const,
    quotaAlertsRoot: ['admin-quota-alerts'] as const,
    quotaAlerts: (page: number, perPage: number) => ['admin-quota-alerts', page, perPage] as const,
    userEntitlementsRoot: ['admin-user-entitlements'] as const,
    userEntitlements: (userId: number) => ['admin-user-entitlements', userId] as const,
    plansRoot: ['admin-plans'] as const,
    planHistoryRoot: (planId: number) => ['admin-plans', 'history', planId] as const,
    planHistoryVersion: (planId: number, version: number | null) =>
      ['admin-plans', 'history', planId, version] as const,
    cdksRoot: ['admin-cdks'] as const,
    cdkPlanOptions: ['admin-cdks', 'plan-options'] as const,
    cdks: (type: string, status: string, page: number, perPage: number) => ['admin-cdks', type, status, page, perPage] as const,
    ordersRoot: ['admin-orders'] as const,
    orders: (status: string, page: number, perPage: number) => ['admin-orders', status, page, perPage] as const,
    orderDetail: (id: number | null) => ['admin-orders', 'detail', id] as const,
    transactionsRoot: ['admin-transactions'] as const,
    transactions: (params: object) => ['admin-transactions', params] as const,
    transactionDetail: (id: number | null) => ['admin-transactions', 'detail', id] as const,
    billingRules: ['admin-billing-rules'] as const,
    paymentSettings: ['admin-payment-settings'] as const,
    siteDomainsRoot: ['admin-site-domains'] as const,
    siteDomains: (origin: string, q: string, page: number, perPage: number) => ['admin-site-domains', origin, q, page, perPage] as const,
    donateSettings: ['admin-donate-rewards-settings'] as const,
    donateSettingsHistory: ['admin-donate-rewards-settings-history'] as const,
    donateSettingsHistoryVersion: (version: number | null) =>
      ['admin-donate-rewards-settings-history', version] as const,
    mailPlanes: ['admin-mail-planes'] as const,
    mailPlanesHistory: ['admin-mail-planes-history'] as const,
    mailPlanesHistoryVersion: (version: number | null) =>
      ['admin-mail-planes-history', version] as const,
    donateLedgersRoot: ['admin-donate-rewards-ledgers'] as const,
    donateLedgers: (status: string, q: string, page: number, perPage: number) => ['admin-donate-rewards-ledgers', status, q, page, perPage] as const,
    domainCheckSettings: ['admin-domain-check-settings'] as const,
    domainCheckRunsRoot: ['admin-domain-check-runs'] as const,
    domainCheckRuns: (page: number, perPage: number) => ['admin-domain-check-runs', page, perPage] as const,
    dnsProviders: ['dns-providers'] as const,
    dnsProviderDetail: (accountId: number | string | null) => ['dns-provider-detail', accountId] as const,
    dnsProviderZones: (accountId: number | string | null) => ['dns-provider-zones', accountId] as const,
    dnsProviderRecords: (accountId: number | string | null, zoneId: string, zoneName: string) =>
      ['dns-provider-records', accountId, zoneId, zoneName] as const,
    dnsChangeSetsRoot: ['dns-change-sets'] as const,
    auditLogsRoot: ['admin-audit-logs'] as const,
    auditLogs: (filters: object, search: string, page: number, perPage: number) => ['admin-audit-logs', filters, search, page, perPage] as const,
    shareLinksRoot: ['admin-share-links'] as const,
    shareLinks: (page: number, perPage: number, search: string, filters: object) => ['admin-share-links', page, perPage, search, filters] as const,
    shareLinkAccessLogsRoot: (linkId: number) => ['admin-share-link-access-logs', linkId] as const,
    shareLinkAccessLogs: (linkId: number, page: number) => ['admin-share-link-access-logs', linkId, page] as const,
    webhooksRoot: ['admin-webhooks'] as const,
    webhooks: (query: string) => ['admin-webhooks', query] as const,
    webhookDeliveriesRoot: (endpointId: number) => ['admin-webhook-deliveries', endpointId] as const,
    webhookDeliveries: (endpointId: number, page: number) => ['admin-webhook-deliveries', endpointId, page] as const,
    feedbackTicketsRoot: ['admin-feedback-tickets'] as const,
    feedbackTickets: (page: number, perPage: number, search: string, filters: object) => ['admin-feedback-tickets', page, perPage, search, filters] as const,
    feedbackTicket: (id: number) => ['admin-feedback-ticket', id] as const
  },
  feedback: {
    tickets: ['feedback-tickets'] as const,
    ticket: (id: number) => ['feedback-ticket', id] as const
  },
  webhooks: {
    all: ['webhooks'] as const,
    list: (page: number, perPage: number) => ['webhooks', page, perPage] as const,
    deliveriesRoot: (endpointId: number) => ['webhook-deliveries', endpointId] as const,
    deliveries: (endpointId: number, page: number) => ['webhook-deliveries', endpointId, page] as const,
    adminAll: ['admin-webhooks'] as const,
    adminList: (query: string) => ['admin-webhooks', query] as const,
    adminDeliveriesRoot: (endpointId: number) => ['admin-webhook-deliveries', endpointId] as const,
    adminDeliveries: (endpointId: number, page: number) => ['admin-webhook-deliveries', endpointId, page] as const
  }
};

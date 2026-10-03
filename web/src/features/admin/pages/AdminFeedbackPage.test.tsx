import { describe, expect, it } from 'vitest';
import zhCN from '../../../locales/zh-CN';
import { adminFeedbackCloseErrorMessage, canCloseAdminFeedbackTicket } from './AdminFeedbackPage';

describe('canCloseAdminFeedbackTicket', () => {
  it('blocks empty close while waiting on admin', () => {
    expect(
      canCloseAdminFeedbackTicket({
        status: 'open',
        last_author_role: 'user',
        waiting: 'admin',
        has_admin_reply: false
      })
    ).toBe(false);
  });

  it('allows close after an admin reply even if the user spoke last', () => {
    expect(
      canCloseAdminFeedbackTicket({
        status: 'open',
        last_author_role: 'user',
        waiting: 'admin',
        has_admin_reply: true
      })
    ).toBe(true);
  });

  it('allows close when waiting on the user', () => {
    expect(
      canCloseAdminFeedbackTicket({
        status: 'open',
        last_author_role: 'admin',
        waiting: 'user'
      })
    ).toBe(true);
  });

  it('never allows close on a closed ticket', () => {
    expect(
      canCloseAdminFeedbackTicket({
        status: 'closed',
        last_author_role: 'admin',
        waiting: ''
      })
    ).toBe(false);
  });
});

describe('adminFeedbackCloseErrorMessage', () => {
  it('maps reply before closing to Chinese copy', () => {
    expect(adminFeedbackCloseErrorMessage(new Error('reply before closing'), zhCN)).toBe(zhCN.admin.feedback.closeNeedsReply);
  });
});

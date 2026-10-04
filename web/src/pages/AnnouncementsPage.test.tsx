import { describe, expect, it } from 'vitest';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import { announcementErrorMessage } from './AnnouncementsPage';

describe('announcementErrorMessage', () => {
  it('maps English API contract errors to Chinese copy', () => {
    expect(announcementErrorMessage('title is required', zhCN)).toBe(zhCN.announcements.titleRequired);
    expect(announcementErrorMessage('Title is required', zhCN)).toBe(zhCN.announcements.titleRequired);
    expect(announcementErrorMessage('content is required', zhCN)).toBe(zhCN.announcements.contentRequired);
  });

  it('maps the same English contract to English copy', () => {
    expect(announcementErrorMessage('title is required', enUS)).toBe(enUS.announcements.titleRequired);
    expect(announcementErrorMessage('content is required', enUS)).toBe(enUS.announcements.contentRequired);
  });

  it('falls back to createError when the message is empty', () => {
    expect(announcementErrorMessage('', zhCN)).toBe(zhCN.announcements.createError);
  });

  it('keeps unknown messages intact', () => {
    expect(announcementErrorMessage('rate limited', zhCN)).toBe('rate limited');
  });
});

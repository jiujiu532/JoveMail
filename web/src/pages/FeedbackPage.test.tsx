import { describe, expect, it } from 'vitest';
import zhCN from '../locales/zh-CN';
import { feedbackErrorMessage } from './FeedbackPage';

describe('feedbackErrorMessage', () => {
  it('maps English API contract errors to Chinese copy', () => {
    expect(feedbackErrorMessage(new Error('subject is required'), zhCN)).toBe(zhCN.feedback.subjectRequired);
    expect(feedbackErrorMessage(new Error('body is required'), zhCN)).toBe(zhCN.feedback.bodyRequired);
    expect(feedbackErrorMessage(new Error('subject too long'), zhCN)).toBe(zhCN.feedback.subjectTooLong);
    expect(feedbackErrorMessage(new Error('body too long'), zhCN)).toBe(zhCN.feedback.bodyTooLong);
  });

  it('falls back to submitFailed when the error has no message', () => {
    expect(feedbackErrorMessage(new Error(''), zhCN)).toBe(zhCN.feedback.submitFailed);
    expect(feedbackErrorMessage({}, zhCN)).toBe(zhCN.feedback.submitFailed);
  });

  it('keeps unknown messages intact', () => {
    expect(feedbackErrorMessage(new Error('rate limited'), zhCN)).toBe('rate limited');
  });
});

import { describe, expect, it } from 'vitest';
import {
  PREVIEW_IMPORTED_DETAILS,
  PREVIEW_IMPORTED_MESSAGES,
  PREVIEW_LIVE_MESSAGES,
  PREVIEW_MESSAGE_PREFIX,
  filterPreviewImported,
  filterPreviewLive,
  isPreviewMessageId,
  previewImportedDetail
} from './previewMessages';

describe('previewMessages', () => {
  it('keeps every sample id on the preview- prefix so live APIs never see them', () => {
    for (const row of PREVIEW_IMPORTED_MESSAGES) {
      expect(row.id.startsWith(PREVIEW_MESSAGE_PREFIX)).toBe(true);
      expect(previewImportedDetail(row.id)?.id).toBe(row.id);
    }
    for (const row of PREVIEW_LIVE_MESSAGES) {
      expect(row.provider_message_id.startsWith(PREVIEW_MESSAGE_PREFIX)).toBe(true);
    }
    expect(Object.keys(PREVIEW_IMPORTED_DETAILS)).toHaveLength(PREVIEW_IMPORTED_MESSAGES.length);
  });

  it('does not treat real message ids as preview', () => {
    expect(isPreviewMessageId('msg-1')).toBe(false);
    expect(isPreviewMessageId('')).toBe(false);
    expect(isPreviewMessageId(null)).toBe(false);
    expect(isPreviewMessageId('preview-imported-1')).toBe(true);
  });

  it('filters sample rows by subject, sender, or preview without hitting the network', () => {
    expect(filterPreviewImported('482193')).toHaveLength(1);
    expect(filterPreviewImported('stripe')).toHaveLength(1);
    expect(filterPreviewImported('no-such-row')).toHaveLength(0);
    expect(filterPreviewLive('917204')[0]?.provider_message_id).toBe('preview-live-1');
    expect(filterPreviewLive('')).toEqual(PREVIEW_LIVE_MESSAGES);
  });
});

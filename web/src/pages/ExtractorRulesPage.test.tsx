import { describe, expect, it } from 'vitest';
import zhCN from '../locales/zh-CN';
import enUS from '../locales/en-US';
import { extractorErrorMessage } from './ExtractorRulesPage';

describe('extractorErrorMessage', () => {
  it('maps the English API contract to Chinese copy', () => {
    expect(extractorErrorMessage('name and pattern are required', zhCN)).toBe(
      `${zhCN.extractorRules.nameRequired} / ${zhCN.extractorRules.patternRequired}`
    );
  });

  it('maps the same contract to English copy', () => {
    expect(extractorErrorMessage('name and pattern are required', enUS)).toBe(
      `${enUS.extractorRules.nameRequired} / ${enUS.extractorRules.patternRequired}`
    );
  });

  it('keeps unknown messages intact', () => {
    expect(extractorErrorMessage('rate limited', zhCN)).toBe('rate limited');
  });
});

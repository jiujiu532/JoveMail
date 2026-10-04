import { describe, expect, it } from 'vitest';

import { buildApiDocsSpyIds, buildApiDocsTocItems } from './ApiDocsToc';

describe('buildApiDocsTocItems', () => {
  it('inserts try-it as chapter 3 for the console', () => {
    const items = buildApiDocsTocItems(true);
    expect(items.map((item) => item.id)).toEqual([
      'quickstart',
      'concepts',
      'try-it',
      'scenario-verification-code',
      'scenario-bulk-mailbox',
      'scenario-remote-mailbox',
      'scenario-share',
      'reference',
      'errors'
    ]);
    expect(buildApiDocsSpyIds(true)).toEqual(items.map((item) => item.id));
  });

  it('omits try-it for the public article', () => {
    const items = buildApiDocsTocItems(false);
    expect(items.map((item) => item.id)).toEqual([
      'quickstart',
      'concepts',
      'scenario-verification-code',
      'scenario-bulk-mailbox',
      'scenario-remote-mailbox',
      'scenario-share',
      'reference',
      'errors'
    ]);
    expect(items.some((item) => item.id === 'try-it')).toBe(false);
    expect(buildApiDocsSpyIds(false)).toEqual(items.map((item) => item.id));
  });

  it('fills titles from locale copy without freezing Chinese', () => {
    const items = buildApiDocsTocItems(true, {
      tocQuickstart: 'Quick start',
      tocConcepts: 'Core concepts',
      tocTryIt: 'Try-it workspace',
      tocScenarioVerification: 'Scenario: receive a signup code',
      tocScenarioVerificationDomains: 'List domains',
      tocScenarioVerificationGenerate: 'Generate a mailbox',
      tocScenarioVerificationPoll: 'Poll unread',
      tocScenarioBulk: 'Scenario: bulk-create test mailboxes',
      tocScenarioRemote: 'Scenario: connect existing Gmail/Outlook',
      tocScenarioShare: 'Scenario: share a mailbox with a colleague',
      tocReference: 'Endpoint reference',
      tocErrors: 'Status codes and troubleshooting'
    });
    expect(items[0].title).toBe('Quick start');
    expect(items[2].title).toBe('Try-it workspace');
    expect(items.some((item) => /快速开始|核心概念|接口速查/.test(item.title))).toBe(false);
  });
});

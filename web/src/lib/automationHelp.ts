import type { Page } from '../store';

export type HelpBlock = {
  title: string;
  summary: string;
  steps: string[];
  tips: string[];
};

export function formatHelpBlock(
  block: HelpBlock,
  labels: { howTo?: string; notes?: string } = {}
): string {
  const howTo = labels.howTo || '怎么用';
  const notes = labels.notes || '注意';
  const steps = block.steps.map((step, index) => `${index + 1}. ${step}`).join('\n');
  const tips = block.tips.map((tip) => `• ${tip}`).join('\n');
  return `${block.summary}\n\n${howTo}：\n${steps}\n\n${notes}：\n${tips}`;
}

export type AutomationGuideStepId =
  | 'extractor-rules'
  | 'external-accounts'
  | 'advanced-mailboxes'
  | 'api-keys';

export type AutomationGuideStep = {
  id: AutomationGuideStepId;
  page: Page;
};

// 引导步骤的结构定义，具体多语言文案由 AutomationGuide 从 locale 读取。
export const automationGuideSteps: readonly AutomationGuideStep[] = [
  { id: 'extractor-rules', page: 'extractor-rules' },
  { id: 'external-accounts', page: 'external-accounts' },
  { id: 'advanced-mailboxes', page: 'advanced-mailboxes' },
  { id: 'api-keys', page: 'api-keys' }
];

export const AUTOMATION_GUIDE_KEY = 'jovemail.automationGuide.v1';

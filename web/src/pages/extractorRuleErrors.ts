import type { useText } from '../locales';

export function extractorErrorMessage(message: string, text: ReturnType<typeof useText>) {
  if (message === 'name and pattern are required') {
    return `${text.extractorRules.nameRequired} / ${text.extractorRules.patternRequired}`;
  }
  return message;
}

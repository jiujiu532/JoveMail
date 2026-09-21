import type { Language } from '../../store';
import { faqSectionsEn } from './en';
import type { FaqSection } from './types';
import { faqSectionsZh } from './zh';

export type { FaqQuestion, FaqSection } from './types';
export { faqSectionsEn } from './en';
export { faqSectionsZh } from './zh';

export function faqSectionsFor(language: Language): FaqSection[] {
  return language === 'en-US' ? faqSectionsEn : faqSectionsZh;
}

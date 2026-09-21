export type FaqQuestion = { id: string; question: string; answer: string };

export type FaqSection = {
  slug: string;
  title: string;
  questions: FaqQuestion[];
};

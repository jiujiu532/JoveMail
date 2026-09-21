export type BlogPost = {
  slug: string;
  title: string;
  date: string; // ISO YYYY-MM-DD
  readingMinutes: number;
  tags: string[];
  excerpt: string;
  category: string;
  locale: 'zh-CN' | 'en-US';
  draft?: boolean;
  markdown: string;
};

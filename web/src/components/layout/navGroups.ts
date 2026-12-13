import { currentText } from '../../locales';
import type { Page } from '../../store';

// 面包屑、命令面板和页签优先使用导航专用名称，其余沿用页面标题。
export function pageTitle(page: Page, text = currentText()): string {
  const labels: Partial<Record<Page, string>> = text.navLabels;
  return labels[page] ?? text.page[page];
}

import { currentText } from '../../locales';
import { normalizePathname, standardPathToPage } from '../../lib/routeCatalog';
import type { Page } from '../../store';

// 面包屑、命令面板和页签优先使用导航专用名称，其余沿用页面标题。
export function pageTitle(page: Page, text = currentText()): string {
  const labels: Partial<Record<Page, string>> = text.navLabels;
  return labels[page] ?? text.page[page];
}

// 按规范路径解析导航显示标题（覆盖 18 个人 + 28 管理 + D01–D04 对象子页）。
export function routeTitle(pathname: string, text = currentText()): string {
  const normalized = normalizePathname(pathname);
  const routeLabels = text.navRoutes as Record<string, string>;
  if (Object.prototype.hasOwnProperty.call(routeLabels, normalized)) {
    return routeLabels[normalized];
  }

  if (normalized === '/app/batch-review/new') {
    return text.navRoutes.batchReviewNew;
  }
  const batchTaskMatch = normalized.match(/^\/app\/batch-review\/([^/]+)$/);
  if (batchTaskMatch) {
    return text.navRoutes.batchReviewTask.replace('{id}', batchTaskMatch[1]);
  }
  const dnsAccountMatch = normalized.match(/^\/admin\/dns-providers\/([^/]+)$/);
  if (dnsAccountMatch) {
    return text.navRoutes.dnsAccount.replace('{id}', dnsAccountMatch[1]);
  }
  const dnsZoneMatch = normalized.match(/^\/admin\/dns-providers\/([^/]+)\/zones\/([^/]+)\/records$/);
  if (dnsZoneMatch) {
    let zone = dnsZoneMatch[2];
    try {
      zone = decodeURIComponent(zone);
    } catch {
      // 保留原段展示
    }
    return text.navRoutes.dnsZoneRecords.replace('{zone}', zone);
  }

  const page = standardPathToPage(normalized);
  if (page) return pageTitle(page, text);
  return normalized;
}

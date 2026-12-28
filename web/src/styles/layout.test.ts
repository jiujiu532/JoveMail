import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const appFrameCSS = readFileSync('src/styles/app-frame.css', 'utf8');
const indexCSS = readFileSync('src/styles/index.css', 'utf8');
const layoutCSS = readFileSync('src/styles/layout.css', 'utf8');
const billingWorkbenchCSS = readFileSync('src/styles/billing-workbench.css', 'utf8');
const extendedFeaturesCSS = readFileSync('src/styles/extended-features.css', 'utf8');
const adminCSS = readFileSync('src/styles/admin.css', 'utf8');

function cssRule(source: string, selector: string) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .match(new RegExp(`(?:^|})\\s*${escapedSelector}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? '';
}

function compact(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

describe('sidebar & topbar layout CSS', () => {
  it('offsets content with a sidebar shell gap instead of app-main padding', () => {
    const sidebarShell = compact(cssRule(layoutCSS, '.sidebar-shell'));
    const appMain = compact(cssRule(appFrameCSS, '.app-main'));

    expect(sidebarShell).toContain('flex: 0 0 var(--sidebar-shell-width);');
    expect(sidebarShell).toContain('width: var(--sidebar-shell-width);');
    expect(appMain).not.toContain('padding-left');
  });

  it('locks topbar height to 56px and collapsed icon rail width to 60px', () => {
    expect(indexCSS).toContain('--sidebar-width: 14.5rem;');
    expect(appFrameCSS).toContain('--app-header-height: 3.5rem;');
    expect(appFrameCSS).toContain('--sidebar-icon-size: 2.25rem;');
    expect(appFrameCSS).toContain('--sidebar-icon-shell-width: 3.75rem;');
    expect(appFrameCSS).not.toContain('margin-left: var(--app-inset-gap);');
  });

  it('keeps collapsed nav items strictly 36x36 square without vertical jump', () => {
    const collapsedNavItem = compact(cssRule(layoutCSS, '.sidebar-collapsed .nav-item'));
    const navItem = compact(cssRule(layoutCSS, '.nav-item'));
    const groupTitle = compact(cssRule(layoutCSS, '.sidebar-group-title'));
    const collapsedGroupTitle = compact(
      cssRule(layoutCSS, '.sidebar-collapsed .sidebar-group-title')
    );

    expect(navItem).toContain('height: var(--sidebar-icon-size);');
    expect(collapsedNavItem).toContain('width: var(--sidebar-icon-size);');
    expect(collapsedNavItem).toContain('height: var(--sidebar-icon-size);');
    expect(collapsedNavItem).toContain('justify-content: center;');
    expect(collapsedNavItem).toContain('padding: 0;');
    expect(groupTitle).toContain('height: 1.5rem;');
    expect(collapsedGroupTitle).toContain('width: var(--sidebar-icon-size);');
    expect(collapsedGroupTitle).not.toContain('height:');
    expect(compact(layoutCSS)).toContain('.sidebar-collapsed .sidebar-label { flex: 0 0 0;');
  });

  it('reserves the same 36px mode slot and 10px gap above both rails', () => {
    const switcher = compact(cssRule(layoutCSS, '.sidebar-mode-switcher'));
    const collapsed = compact(cssRule(layoutCSS, '.sidebar-collapsed .sidebar-mode-switcher'));
    const quick = compact(cssRule(layoutCSS, '.sidebar-mode-quick'));

    expect(switcher).toContain('flex: 0 0 var(--sidebar-icon-size);');
    expect(switcher).toContain('height: var(--sidebar-icon-size);');
    expect(switcher).toContain('margin-bottom: 0.625rem;');
    expect(collapsed).toContain('width: var(--sidebar-icon-size);');
    expect(collapsed).not.toMatch(/height:|margin/);
    expect(quick).toContain('width: var(--sidebar-icon-size);');
    expect(quick).toContain('height: var(--sidebar-icon-size);');
  });

  it('styles the spring active pill indicator and active text contrast', () => {
    const navActivePill = compact(cssRule(layoutCSS, '.nav-active-pill'));
    const activeNavItem = compact(cssRule(layoutCSS, '.nav-item-active'));

    expect(navActivePill).toContain('position: absolute;');
    expect(navActivePill).toContain(
      'background: color-mix(in srgb, var(--panel) 94%, var(--shell));'
    );
    expect(navActivePill).toContain('box-shadow:');
    expect(activeNavItem).toContain('color: var(--foreground);');
    expect(activeNavItem).toContain('font-weight: 600;');
  });

  it('scrolls the main groups independently without shrinking or overlapping the footer', () => {
    const sidebarNav = compact(cssRule(layoutCSS, '.sidebar-nav'));
    const footer = compact(cssRule(layoutCSS, '.sidebar-footer'));

    expect(cssRule(layoutCSS, '.sidebar-inner')).toContain('flex-direction: column;');
    expect(sidebarNav).toContain('min-height: 0;');
    expect(sidebarNav).toContain('flex: 1 1 auto;');
    expect(sidebarNav).toContain('overflow-y: auto;');
    expect(sidebarNav).toContain('overscroll-behavior-y: contain;');
    expect(cssRule(layoutCSS, '.sidebar-nav-group')).toContain('flex: 0 0 auto;');
    expect(footer).toContain('flex: 0 0 auto;');
    expect(footer).not.toContain('border-top');
    expect(footer).not.toContain('position:');
    expect(layoutCSS).not.toMatch(/\.nav-branch|\.nav-sub-item|\.sidebar-flyout/);
  });

  it('places brand and collapse toggle inside a full-height 50px Scheme A sidebar header with zero jump', () => {
    const appFrame = compact(cssRule(appFrameCSS, '.app-frame'));
    const sidebar = compact(cssRule(layoutCSS, '.sidebar'));
    const sidebarHeader = compact(cssRule(layoutCSS, '.sidebar-header'));
    const collapsedHeader = compact(cssRule(layoutCSS, '.sidebar-collapsed .sidebar-header'));
    const collapseBtn = compact(cssRule(layoutCSS, '.sidebar-collapse-btn'));
    const collapsedToggle = compact(cssRule(layoutCSS, '.sidebar-collapsed-toggle'));
    const headerTrigger = compact(cssRule(layoutCSS, '.app-header-trigger'));

    expect(appFrame).toContain('flex-direction: row;');
    expect(sidebar).toContain('top: 0;');
    expect(sidebarHeader).toContain('height: var(--app-header-height);');
    expect(sidebarHeader).toContain('flex: 0 0 var(--app-header-height);');
    expect(collapsedHeader).toContain('justify-content: center;');
    expect(collapsedHeader).not.toMatch(/height:|margin|padding/);
    expect(collapseBtn).toContain('width: 1.875rem;');
    expect(collapseBtn).toContain('height: 1.875rem;');
    expect(collapsedToggle).toContain('width: var(--sidebar-icon-size);');
    expect(collapsedToggle).toContain('height: var(--sidebar-icon-size);');
    expect(layoutCSS).toContain('.sidebar-collapsed:hover .sidebar-collapsed-expand');
    expect(headerTrigger).toContain('display: none;');
  });

  it('keeps the rail inside the gutter and only exposes the mobile drawer when open', () => {
    const rail = compact(cssRule(layoutCSS, '.sidebar-rail'));
    const closed = compact(cssRule(layoutCSS, '.sidebar-mobile-closed'));

    expect(rail).toContain('right: 0;');
    expect(rail).toContain('width: var(--sidebar-inline-padding);');
    expect(closed).toContain('visibility: hidden;');
    expect(closed).toContain('pointer-events: none;');
    expect(layoutCSS).toContain('env(safe-area-inset-bottom)');
    expect(cssRule(layoutCSS, '.sidebar-mobile-open .nav-item')).toContain('height: 2.5rem;');
  });

  it('avoids non-standard font weights and pure black/white literals in layout styles', () => {
    const combined = `${appFrameCSS}\n${layoutCSS}`;
    const weights = Array.from(combined.matchAll(/font-weight:\s*(\d+)/g)).map((m) => Number(m[1]));

    for (const weight of weights) {
      expect([400, 500, 600, 700]).toContain(weight);
    }
    expect(combined).not.toMatch(/rgba\(\s*0\s*,\s*0\s*,\s*0\s*,/i);
    expect(combined).not.toMatch(/rgba\(\s*255\s*,\s*255\s*,\s*255\s*,/i);
    expect(combined).not.toMatch(/#(?:000000|ffffff)\b/i);
  });

  it('pins billing KPI card actions to the top-right corner across full card width', () => {
    const kpiCard = compact(cssRule(billingWorkbenchCSS, '.billing-page .billing-kpi-card'));
    const kpiTop = compact(cssRule(billingWorkbenchCSS, '.billing-page .billing-kpi-top'));

    expect(kpiCard).toContain('grid-template-columns: minmax(0, 1fr);');
    expect(kpiCard).toContain('justify-content: stretch;');
    expect(kpiTop).toContain('width: 100%;');
    expect(kpiTop).toContain('justify-content: space-between;');
  });

  it('stretches single-table billing, redeem, and admin ledger boxes to fill desktop viewport height', () => {
    expect(appFrameCSS).toContain('.app-inset-content:has(.billing-page)');
    expect(appFrameCSS).toContain('.app-inset-content:has(.redeem-page)');
    expect(appFrameCSS).toContain('.app-inset-content:has(.admin-ledger-stack)');
    expect(extendedFeaturesCSS).toContain('.billing-record-block .console-list-table-box {');
    expect(extendedFeaturesCSS).toContain('flex: 1 1 0;');
    expect(adminCSS).toContain('.admin-ledger-stack > .console-list-table-box {');
    expect(adminCSS).toContain('.admin-ledger-stack > .console-list-pager-bar {');
  });
});

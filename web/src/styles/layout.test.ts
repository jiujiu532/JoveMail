import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const appFrameCSS = readFileSync('src/styles/app-frame.css', 'utf8');
const indexCSS = readFileSync('src/styles/index.css', 'utf8');
const layoutCSS = readFileSync('src/styles/layout.css', 'utf8');

function cssRule(source: string, selector: string) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(new RegExp(`(?:^|})\\s*${escapedSelector}\\s*\\{([^}]*)\\}`));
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

  it('locks topbar height to 50px and collapsed icon rail width to 60px', () => {
    expect(indexCSS).toContain('--sidebar-width: 13rem;');
    expect(appFrameCSS).toContain('--app-header-height: 3.125rem;');
    expect(appFrameCSS).toContain('--sidebar-icon-size: 2.25rem;');
    expect(appFrameCSS).toContain('--sidebar-icon-shell-width: 3.75rem;');
    expect(appFrameCSS).not.toContain('margin-left: var(--app-inset-gap);');
  });

  it('keeps collapsed nav items strictly 36x36 square without vertical jump', () => {
    const collapsedNavItem = compact(cssRule(layoutCSS, '.sidebar-collapsed .nav-item'));
    const navItem = compact(cssRule(layoutCSS, '.nav-item'));
    const groupTitle = compact(cssRule(layoutCSS, '.sidebar-group-title'));
    const collapsedGroupTitle = compact(cssRule(layoutCSS, '.sidebar-collapsed .sidebar-group-title'));

    expect(navItem).toContain('height: var(--sidebar-icon-size);');
    expect(collapsedNavItem).toContain('width: 2.25rem;');
    expect(collapsedNavItem).toContain('height: 2.25rem;');
    expect(collapsedNavItem).toContain('justify-content: center;');
    expect(collapsedNavItem).toContain('padding: 0;');
    expect(groupTitle).toContain('height: 1.5rem;');
    expect(collapsedGroupTitle).not.toContain('height: 0');
    expect(compact(layoutCSS)).toContain('.sidebar-collapsed .sidebar-label { flex: 0 0 0;');
  });

  it('styles the spring active pill indicator and active text contrast', () => {
    const navActivePill = compact(cssRule(layoutCSS, '.nav-active-pill'));
    const activeNavItem = compact(cssRule(layoutCSS, '.nav-item-active'));

    expect(navActivePill).toContain('position: absolute;');
    expect(navActivePill).toContain('background: color-mix(in srgb, var(--panel) 94%, var(--shell));');
    expect(navActivePill).toContain('box-shadow:');
    expect(activeNavItem).toContain('color: var(--foreground);');
    expect(activeNavItem).toContain('font-weight: 600;');
  });

  it('keeps long navigation scrollable in the expanded sidebar', () => {
    const sidebarNav = compact(cssRule(layoutCSS, '.sidebar-nav'));

    expect(sidebarNav).toContain('min-height: 0;');
    expect(sidebarNav).toContain('overflow-y: auto;');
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
});

import { describe, expect, it } from 'vitest';
import { computeTourPopoverLayout, expandSpotlightRect } from './tourPosition';

describe('tourPosition', () => {
  it('places sidebar targets to the right with an aligned pointer arrow', () => {
    const layout = computeTourPopoverLayout(
      { top: 260, left: 16, width: 200, height: 36 },
      { width: 380, height: 210 },
      { width: 1440, height: 900 }
    );
    expect(layout.placement).toBe('right');
    expect(layout.left).toBe(230);
    expect(layout.top).toBeGreaterThanOrEqual(14);
    expect(layout.arrowOffset).toBeGreaterThanOrEqual(24);
  });

  it('places in-page top targets below the element and flips to top when near bottom', () => {
    const below = computeTourPopoverLayout(
      { top: 140, left: 420, width: 320, height: 42 },
      { width: 380, height: 200 },
      { width: 1440, height: 900 }
    );
    expect(below.placement).toBe('bottom');
    expect(below.top).toBe(196);

    const above = computeTourPopoverLayout(
      { top: 760, left: 420, width: 320, height: 42 },
      { width: 380, height: 200 },
      { width: 1440, height: 900 }
    );
    expect(above.placement).toBe('top');
    expect(above.top).toBe(546);
  });

  it('falls back to floating bottom card on narrow viewports or missing targets', () => {
    const mobile = computeTourPopoverLayout(
      { top: 120, left: 20, width: 300, height: 40 },
      { width: 340, height: 200 },
      { width: 390, height: 844 }
    );
    expect(mobile.placement).toBe('floating');

    const none = computeTourPopoverLayout(null, { width: 360, height: 200 }, { width: 1440, height: 900 });
    expect(none.placement).toBe('floating');
  });

  it('expands spotlight rect with padding and clamps within viewport', () => {
    const ring = expandSpotlightRect(
      { top: 2, left: 2, width: 120, height: 32 },
      8,
      { width: 1440, height: 900 }
    );
    expect(ring.top).toBe(4);
    expect(ring.left).toBe(4);
    expect(ring.width).toBe(126);
    expect(ring.height).toBe(38);
  });
});

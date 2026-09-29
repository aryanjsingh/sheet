import test from 'node:test';
import assert from 'node:assert/strict';
import { fitView, recenterView, placeMenu } from '../public/app/viewport.mjs';

const centerInWorld = (view, area) => ({ x: (area.width / 2 - view.x) / view.zoom, y: (area.height / 2 - view.y) / view.zoom });
function assertFits(bounds, area, view) {
  const left = bounds.x * view.zoom + view.x, top = bounds.y * view.zoom + view.y;
  assert.ok(left >= 0 && top >= 0, 'top-left stays inside the canvas');
  assert.ok(left + bounds.width * view.zoom <= area.width, 'right edge stays inside the canvas');
  assert.ok(top + bounds.height * view.zoom <= area.height, 'bottom edge stays inside the canvas');
}
function assertMenuVisible(menu, size, viewport) {
  assert.ok(menu.left >= 8 && menu.top >= 8);
  assert.ok(menu.left + size.width <= viewport.width - 8);
  assert.ok(menu.top + size.height <= viewport.height - 8);
}

test('manual zoom and world center survive resizing and panel toggles', () => {
  const original = { zoom: 0.75, x: -374.5, y: 87 };
  const sizes = [{ width: 950, height: 830 }, { width: 428, height: 560 }, { width: 960, height: 560 }, { width: 950, height: 830 }];
  let view = original;
  for (let i = 1; i < sizes.length; i++) {
    view = recenterView(view, sizes[i - 1], sizes[i]);
    assert.equal(view.zoom, original.zoom);
    assert.deepEqual(centerInWorld(view, sizes[i]), centerInWorld(original, sizes[0]));
  }
  assert.deepEqual(view, original);
});

test('fit selection keeps an offset artboard visible as the canvas shrinks', () => {
  const bounds = { x: -2380, y: 960, width: 1440, height: 900 };
  const large = { width: 950, height: 830 }, small = { width: 428, height: 560 };
  const largeView = fitView(bounds, large), smallView = fitView(bounds, small);
  assertFits(bounds, large, largeView);
  assertFits(bounds, small, smallView);
  assert.ok(smallView.zoom < largeView.zoom);
  const center = centerInWorld(smallView, small);
  assert.ok(Math.abs(center.x - (bounds.x + bounds.width / 2)) < 1e-9);
  assert.ok(Math.abs(center.y - (bounds.y + bounds.height / 2)) < 1e-9);
});

test('a 40,824px imported page fits at the minimum Mac window size', () => {
  const bounds = { x: -8100, y: -2800, width: 40824, height: 11027 };
  const area = { width: 428, height: 560 };
  const view = fitView(bounds, area);
  assert.ok(view.zoom < 0.02, 'fitting is allowed below the old 2% floor');
  assertFits(bounds, area, view);
});

test('fit does not enlarge small selections and tolerates zero-size content', () => {
  const area = { width: 428, height: 560 };
  for (const bounds of [{ x: 10, y: 20, width: 40, height: 20 }, { x: 10, y: 20, width: 0, height: 0 }]) {
    const view = fitView(bounds, area);
    assert.equal(view.zoom, 1);
    assertFits(bounds, area, view);
  }
});

test('an open zoom menu follows its right-aligned anchor when the window shrinks', () => {
  const size = { width: 236, height: 280 };
  for (const viewport of [{ width: 1512, height: 870 }, { width: 960, height: 600 }]) {
    const anchor = { left: viewport.width - 120, right: viewport.width - 60, top: 50, bottom: 78 };
    const menu = placeMenu(anchor, size, viewport, 'end');
    assert.equal(menu.left + size.width, anchor.right);
    assert.equal(menu.top, anchor.bottom + 4);
    assertMenuVisible(menu, size, viewport);
  }
});

test('menus near the bottom flip above their anchor as content grows', () => {
  const viewport = { width: 960, height: 600 };
  const anchor = { left: 800, right: 840, top: 450, bottom: 480 };
  const short = placeMenu(anchor, { width: 240, height: 80 }, viewport);
  const size = { width: 240, height: 300 }, tall = placeMenu(anchor, size, viewport);
  assert.equal(short.top, 484);
  assert.equal(tall.top + size.height, anchor.top - 4);
  assert.equal(tall.origin, 'bottom left');
  assertMenuVisible(tall, size, viewport);
});

test('context menus stay within all four viewport edges', () => {
  const viewport = { width: 960, height: 600 }, size = { width: 200, height: 360 };
  for (const point of [{ x: 0, y: 0 }, { x: 960, y: 600 }, { x: 1200, y: -20 }]) {
    assertMenuVisible(placeMenu({ left: point.x, right: point.x, top: point.y, bottom: point.y }, size, viewport), size, viewport);
  }
});

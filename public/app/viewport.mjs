// Geometry shared by canvas resizing and floating editor controls. All values are CSS pixels.
export const MIN_ZOOM = 0.001;

export function recenterView(view, before, after) {
  return { zoom: view.zoom, x: view.x + (after.width - before.width) / 2, y: view.y + (after.height - before.height) / 2 };
}

export function fitView(bounds, area) {
  const pad = Math.min(48, area.width / 4, area.height / 4);
  const width = Math.max(1, bounds.width), height = Math.max(1, bounds.height);
  const zoom = Math.max(MIN_ZOOM, Math.min(1, Math.max(1, area.width - pad * 2) / width, Math.max(1, area.height - pad * 2 - 24) / height));
  return {
    zoom,
    x: (area.width - bounds.width * zoom) / 2 - bounds.x * zoom,
    y: (area.height - bounds.height * zoom) / 2 - bounds.y * zoom,
  };
}

export function placeMenu(anchor, size, viewport, align = 'start') {
  const margin = 8, gap = 4;
  const below = viewport.height - anchor.bottom - gap - margin;
  const above = anchor.top - gap - margin;
  const flip = size.height > below && above > below;
  const clamp = (value, max) => Math.max(margin, Math.min(value, max - margin));
  return {
    left: clamp(align === 'end' ? anchor.right - size.width : anchor.left, viewport.width - size.width),
    top: clamp(flip ? anchor.top - size.height - gap : anchor.bottom + gap, viewport.height - size.height),
    origin: `${flip ? 'bottom' : 'top'} ${align === 'end' ? 'right' : 'left'}`,
  };
}

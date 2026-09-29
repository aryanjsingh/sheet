// Headless Chromium: real layout measurement, screenshots and exports of artboards.
import { chromium } from 'playwright';
import { renderDocument, familiesIn, snapTextWidths } from '../core/render.mjs';
import { find } from '../core/document.mjs';

const MAX_EDGE = 2000; // screenshots are capped to fit model image limits

export function createBrowser(fonts) {
  let browserPromise = null;
  const contexts = new Map();
  const layoutCache = new Map();

  async function context(scale = 1) {
    browserPromise ||= chromium.launch({ headless: true }).catch(e => { browserPromise = null; throw e; });
    const key = String(scale);
    if (!contexts.has(key)) contexts.set(key, (await browserPromise).newContext({ deviceScaleFactor: scale, viewport: { width: 1440, height: 900 } }));
    return contexts.get(key);
  }

  // Open a page with the artboard rendered at the origin, fonts loaded.
  async function open(file, artboard, scale = 1, background) {
    // The file's own web fonts (from copied pages) take the place of same-named Google fonts.
    const own = new Set((file.fonts || []).map(f => f.family.toLowerCase()));
    const fontCSS = await fonts.css([...familiesIn(artboard)].filter(f => !own.has(String(f).toLowerCase())));
    const page = await (await context(scale)).newPage();
    const width = Math.max(1, Math.ceil(parseFloat(artboard.styles.width) || 1440));
    await page.setViewportSize({ width: Math.min(width, 8000), height: 900 });
    await page.setContent(renderDocument(file, artboard, { ids: true, fontCSS, background }), { waitUntil: 'load', timeout: 30000 });
    await page.evaluate(async () => { document.body.offsetHeight; await document.fonts.ready; await Promise.all([...document.images].map(i => i.decode().catch(() => {}))); });
    await page.evaluate(snapTextWidths);
    return page;
  }

  // Bounding boxes of every node in an artboard, relative to the artboard's top-left.
  async function layout(file, artboardId) {
    const artboard = find(file, artboardId).node;
    const key = JSON.stringify([artboard, file.tokens]);
    const cached = layoutCache.get(artboardId);
    if (cached?.key === key) return cached.boxes;
    const page = await open(file, artboard);
    try {
      const boxes = await page.evaluate(rootId => {
        const root = document.querySelector(`[data-id="${rootId}"]`).getBoundingClientRect();
        const out = {};
        for (const el of document.querySelectorAll('[data-id]')) {
          const r = el.getBoundingClientRect();
          const box = { x: r.left - root.left, y: r.top - root.top, width: r.width, height: r.height };
          // A rotated layer (or one inside a rotated layer) reports its own, unrotated size.
          let turned = false;
          for (let e = el; e && !turned; e = e.parentElement) turned = getComputedStyle(e).rotate !== 'none';
          if (turned) {
            const cs = getComputedStyle(el);
            if (el instanceof HTMLElement) Object.assign(box, { width: parseFloat(cs.width) || el.offsetWidth, height: parseFloat(cs.height) || el.offsetHeight });
          }
          out[el.dataset.id] = box;
        }
        return out;
      }, artboard.id);
      layoutCache.set(artboardId, { key, boxes });
      if (layoutCache.size > 200) layoutCache.delete(layoutCache.keys().next().value);
      return boxes;
    } finally { await page.close(); }
  }

  async function capture(file, nodeId, { scale = 1, type = 'png', quality, cap = false, background } = {}) {
    const { artboard, node } = find(file, nodeId);
    let boxes = await layout(file, artboard.id);
    const box = boxes[nodeId];
    if (!box || !box.width || !box.height) throw Error(`${node.name} has no visible size to capture`);
    if (cap) scale = Math.min(scale, MAX_EDGE / Math.max(box.width, box.height));
    scale = Math.max(0.05, Math.min(4, scale));
    const page = await open(file, artboard, +scale.toFixed(4), background);
    try {
      const el = page.locator(`[data-id="${nodeId}"]`);
      if (type === 'pdf') {
        // Lift the node out of its layout at its measured size, then print one page of exactly that size.
        const b = await el.boundingBox();
        await page.evaluate(({ id, w, h }) => {
          const el = document.querySelector(`[data-id="${id}"]`);
          Object.assign(el.style, { width: `${w}px`, height: `${h}px`, position: 'relative', left: '0', top: '0', margin: '0' });
          const root = Object.assign(document.createElement('div'), { className: 'sheet-root' });
          root.style.display = 'inline-block';
          root.append(el);
          document.body.replaceChildren(root);
        }, { id: nodeId, w: b.width, h: b.height });
        return await page.pdf({ width: `${Math.ceil(b.width)}px`, height: `${Math.ceil(b.height)}px`, printBackground: true, pageRanges: '1' });
      }
      const png = await el.screenshot({ type: type === 'jpg' ? 'jpeg' : 'png', quality: type === 'jpg' ? quality || 92 : undefined, animations: 'disabled', omitBackground: type === 'png' && !background });
      if (type === 'webp') return await page.evaluate(async b64 => {
        const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
        const c = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
        c.getContext('2d').drawImage(img, 0, 0);
        return c.toDataURL('image/webp', 0.92).split(',')[1];
      }, png.toString('base64')).then(b => Buffer.from(b, 'base64'));
      return png;
    } finally { await page.close(); }
  }

  // Frame-exact video: pause every animation, step the timeline, screenshot each frame.
  async function* frames(file, nodeId, { scale = 1, seconds = 10, fps = 30, background } = {}) {
    const { artboard, node } = find(file, nodeId);
    const box = (await layout(file, artboard.id))[nodeId];
    if (!box?.width || !box?.height) throw Error(`${node.name} has no visible size to record`);
    scale = Math.max(0.05, Math.min(4, Math.min(scale, 3840 / Math.max(box.width, box.height))));
    const page = await open(file, artboard, +scale.toFixed(4), background);
    try {
      const el = page.locator(`[data-id="${nodeId}"]`);
      await page.evaluate(() => document.getAnimations().forEach(a => { a.pause(); a.currentTime = 0; }));
      const total = Math.max(1, Math.round(seconds * fps));
      for (let i = 0; i < total; i++) {
        await page.evaluate(t => {
          for (const a of document.getAnimations()) { a.pause(); a.currentTime = t; }
        }, (i * 1000) / fps);
        yield await el.screenshot({ type: 'png', omitBackground: !background });
      }
    } finally { await page.close(); }
  }

  // Chromium's own sRGB → OKLab conversion (what gradients store), for 'RRGGBB' keys.
  let colorPage = null;
  async function oklab(keys) {
    if (!keys.length) return {};
    colorPage ||= (await context(1)).newPage();
    const page = await colorPage;
    return page.evaluate(list => {
      const el = document.body.appendChild(document.createElement('div'));
      const out = {};
      for (const k of list) {
        el.style.color = `oklab(from #${k} l a b)`;
        const m = getComputedStyle(el).color.match(/oklab\(([-\d.e]+) ([-\d.e]+) ([-\d.e]+)/);
        if (m) out[k] = [+m[1], +m[2], +m[3]];
      }
      el.remove();
      return out;
    }, keys);
  }

  // An image fill as JPEG sized for a model (longest edge ≤ 1568px), for get_fill_image.
  async function imageForAI(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw Error(`Could not load the image fill (${res.status})`);
    const type = (res.headers.get('content-type') || 'image/png').split(';')[0];
    const b64 = Buffer.from(await res.arrayBuffer()).toString('base64');
    colorPage ||= (await context(1)).newPage();
    const page = await colorPage;
    return page.evaluate(async ({ b64, type }) => {
      const img = new Image();
      img.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type }));
      await img.decode();
      const w0 = img.naturalWidth || 512, h0 = img.naturalHeight || 512, k = Math.min(1, 1568 / Math.max(w0, h0));
      const c = Object.assign(document.createElement('canvas'), { width: Math.round(w0 * k), height: Math.round(h0 * k) });
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#FFFFFF'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      return { data: c.toDataURL('image/jpeg', 0.85).split(',')[1], width: c.width, height: c.height, originalWidth: w0, originalHeight: h0 };
    }, { b64, type });
  }

  async function combinedPDF(file, nodeIds) {
    const { PDFDocument } = await import('pdf-lib').catch(() => ({}));
    const pdfs = [];
    for (const id of nodeIds) pdfs.push(await capture(file, id, { type: 'pdf' }));
    if (!PDFDocument) {
      if (pdfs.length === 1) return pdfs[0];
      throw Error('Combining PDFs requires the pdf-lib package (npm install pdf-lib)');
    }
    const out = await PDFDocument.create();
    for (const bytes of pdfs) {
      const doc = await PDFDocument.load(bytes);
      for (const p of await out.copyPages(doc, doc.getPageIndices())) out.addPage(p);
    }
    return Buffer.from(await out.save());
  }

  async function close() {
    if (browserPromise) await (await browserPromise).close().catch(() => {});
    browserPromise = null; contexts.clear(); colorPage = null;
  }

  return { layout, capture, frames, oklab, imageForAI, combinedPDF, close };
}

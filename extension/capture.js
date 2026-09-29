// Turns a live web page (or one element of it) into inline-styled HTML that Sheet pastes as editable layers.
// - Positions and sizes come from the rendered page, so the copy matches what's on screen.
// - Flex containers stay flex (with their gap, padding and alignment) so they remain auto layout in Sheet;
//   everything else is placed absolutely inside its parent.
// - Text blocks become text layers; inline links and emphasis are flattened into their paragraph.
// - Images outside https (http, blob:, same-origin paths) are embedded as data URLs.
// Exposes window.__sheetCapture = { page(), visible(), element(el) }, each resolving to { html, width, height, title }.
(() => {
  if (window.__sheetCapture) return;

  const SKIP = new Set(['script', 'style', 'noscript', 'template', 'link', 'meta', 'head', 'title', 'base', 'datalist']);
  const INLINE = new Set(['span', 'strong', 'em', 'b', 'i', 'a', 'small', 'code', 'sup', 'sub', 'mark', 'u', 's', 'label', 'abbr', 'cite', 'q', 'time', 'kbd', 'var', 'del', 'ins', 'font', 'bdi', 'bdo', 'data', 'dfn', 'samp', 'wbr']);
  const SVG_TEXT = ['font-family', 'font-size', 'font-weight', 'font-style', 'letter-spacing'];
  const SVG_PAINT = ['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'opacity', 'stop-color', 'stop-opacity'];
  const MAX_NODES = 15000;

  const px = v => parseFloat(v) || 0;
  const r2 = n => Math.round(n * 100) / 100;
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // Values go inside style="…", so their double quotes (font names, url("…")) become single quotes.
  const css = obj => Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}:${String(v).replace(/"/g, "'")}`).join(';');
  const transparent = c => !c || c === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(c) || /\/\s*0\)$/.test(c);

  // ---------- images ----------
  const dataUrls = new Map();
  async function toDataUrl(url) {
    if (dataUrls.has(url)) return dataUrls.get(url);
    const p = (async () => {
      try {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) return null;
        const blob = await res.blob();
        if (!/^image\//.test(blob.type) || blob.size > 8_000_000) return null;
        return await new Promise(ok => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => ok(null); r.readAsDataURL(blob); });
      } catch { return null; }
    })();
    dataUrls.set(url, p);
    return p;
  }
  // https and data: URLs work as they are; anything else is embedded (or dropped if it can't be fetched).
  const pending = [];
  // data: URLs that aren't base64 (inline SVG markup) are re-encoded, so no raw markup ends up in CSS.
  function base64Data(url) {
    const m = /^data:([^,;]+)((?:;[^,;]+)*),(.*)$/s.exec(url);
    if (!m || /;base64/i.test(m[2])) return url;
    try { return `data:${m[1]};base64,${btoa(String.fromCharCode(...new TextEncoder().encode(decodeURIComponent(m[3]))))}`; } catch { return url; }
  }
  function imageRef(url) {
    if (!url) return null;
    const abs = /^data:/i.test(url) ? base64Data(url) : new URL(url, location.href).href;
    if (/^(https:|data:image\/)/i.test(abs)) return abs;
    const token = `__sheet_img_${pending.length}__`;
    pending.push({ token, promise: toDataUrl(abs) });
    return token;
  }
  function backgroundImage(value) {
    return value.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/g, (_, q, url) => `url("${imageRef(url) || ''}")`);
  }

  // Canvas and video pixels, when the page lets us read them (not WebGL without a kept buffer, not cross-origin).
  function pixels(el) {
    try {
      const w = el.width || el.videoWidth, h = el.height || el.videoHeight;
      if (!w || !h) return null;
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const x = c.getContext('2d'); x.drawImage(el, 0, 0);
      const probe = document.createElement('canvas'); probe.width = probe.height = 16;
      const px16 = probe.getContext('2d'); px16.drawImage(c, 0, 0, 16, 16);
      if (!px16.getImageData(0, 0, 16, 16).data.some((v, i) => i % 4 === 3 && v > 0)) return null; // blank: unreadable
      return c.toDataURL('image/png');
    } catch { return null; }
  }
  // Everything else is photographed from the screen after the walk (see shootAll).
  const shots = [];
  function shotRef(el) {
    const token = `__sheet_shot_${shots.length}__`;
    shots.push({ token, el });
    return token;
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  async function loadImage(url) { const img = new Image(); img.src = url; await img.decode(); return img; }
  // While photographing an element, show only the element itself on a plain backdrop: whatever overlaps it is
  // hidden (it's copied as layers already) and its ancestors' backgrounds are cleared.
  function isolate(el) {
    const r = el.getBoundingClientRect(), changed = [];
    const set = (node, prop, value) => { changed.push({ node, prop, value: node.style.getPropertyValue(prop), priority: node.style.getPropertyPriority(prop) }); node.style.setProperty(prop, value, 'important'); };
    for (const other of document.body.querySelectorAll('*')) {
      if (other === el || other.contains(el) || el.contains(other) || other.id === '__sheet-picker') continue;
      const o = other.getBoundingClientRect();
      if (o.right <= r.left || o.left >= r.right || o.bottom <= r.top || o.top >= r.bottom || o.width === 0) continue;
      if (changed.some(h => h.node.contains(other))) continue;
      set(other, 'visibility', 'hidden');
    }
    for (let a = el.parentElement; a; a = a.parentElement) {
      for (const prop of ['background', 'box-shadow', 'border-color', 'backdrop-filter']) set(a, prop, prop === 'border-color' ? 'transparent' : 'none');
    }
    return {
      backdrop(color) { for (const n of [document.documentElement, document.body]) n.style.setProperty('background', color, 'important'); },
      restore() { for (const h of changed.reverse()) h.node.style.setProperty(h.prop, h.value, h.priority); },
    };
  }
  // Two shots of the same region, over black and over white, give back each pixel's color and transparency.
  async function unblend(blackUrl, whiteUrl) {
    const [b, w] = await Promise.all([loadImage(blackUrl), loadImage(whiteUrl)]);
    const c = document.createElement('canvas'); c.width = b.width; c.height = b.height;
    const x = c.getContext('2d');
    x.drawImage(b, 0, 0); const B = x.getImageData(0, 0, c.width, c.height);
    x.drawImage(w, 0, 0, c.width, c.height); const W = x.getImageData(0, 0, c.width, c.height);
    const out = x.createImageData(c.width, c.height);
    for (let i = 0; i < B.data.length; i += 4) {
      const a = 255 - Math.min(255, Math.max(0, ((W.data[i] - B.data[i]) + (W.data[i + 1] - B.data[i + 1]) + (W.data[i + 2] - B.data[i + 2])) / 3));
      out.data[i + 3] = a;
      for (let k = 0; k < 3; k++) out.data[i + k] = a ? Math.min(255, Math.round(B.data[i + k] * 255 / a)) : 0;
    }
    x.putImageData(out, 0, 0);
    return c.toDataURL('image/png');
  }
  async function shootAll() {
    if (!shots.length) return;
    // The benchmark provides a page screenshot hook; in the extension the background page captures the tab.
    if (window.__sheetShot) {
      for (const j of shots) {
        const r = j.el.getBoundingClientRect(), clip = { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height };
        const iso = isolate(j.el);
        try {
          iso.backdrop('#000'); const black = await window.__sheetShot(clip);
          iso.backdrop('#fff'); const white = await window.__sheetShot(clip);
          j.url = await unblend(black, white);
        } catch { j.url = null; } finally { iso.restore(); }
      }
      return;
    }
    if (!globalThis.chrome?.runtime?.sendMessage) return;
    const sx = scrollX, sy = scrollY, picker = document.getElementById('__sheet-picker');
    if (picker) picker.style.visibility = 'hidden';
    let last = 0;
    try {
      for (const j of shots) {
        if (j.url !== undefined) continue;
        let r = j.el.getBoundingClientRect();
        if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) {
          scrollTo(scrollX + r.left - Math.max(0, (innerWidth - r.width) / 2), scrollY + r.top - Math.max(0, (innerHeight - r.height) / 2));
          await frame(); await sleep(120);
        }
        const iso = isolate(j.el), grabs = [];
        try {
          for (const color of ['#000', '#fff']) {
            iso.backdrop(color);
            await frame();
            await sleep(Math.max(0, 560 - (performance.now() - last))); // captureVisibleTab allows two calls a second
            last = performance.now();
            grabs.push(await chrome.runtime.sendMessage({ type: 'sheet-shot' }).catch(() => null));
          }
        } finally { iso.restore(); }
        if (!grabs[0] || !grabs[1]) { j.url = null; continue; }
        r = j.el.getBoundingClientRect();
        const crop = async url => {
          const img = await loadImage(url), scale = img.width / innerWidth;
          const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(r.width * scale)); c.height = Math.max(1, Math.round(r.height * scale));
          c.getContext('2d').drawImage(img, r.left * scale, r.top * scale, r.width * scale, r.height * scale, 0, 0, c.width, c.height);
          return c.toDataURL('image/png');
        };
        j.url = await unblend(await crop(grabs[0]), await crop(grabs[1])).catch(() => null);
      }
    } finally {
      scrollTo(sx, sy);
      if (picker) picker.style.visibility = '';
    }
  }

  // ---------- helpers ----------
  const visible = s => s.display !== 'none' && s.visibility !== 'hidden' && s.visibility !== 'collapse' && s.contentVisibility !== 'hidden' && s.opacity !== '0';
  function nameOf(el) {
    const label = el.getAttribute('aria-label') || (el.id && !/^[\d:_-]|[:\d]{6,}/.test(el.id) ? `#${el.id}` : '');
    if (label) return label.slice(0, 40);
    const cls = [...el.classList].find(c => /^[a-z][\w-]{2,24}$/i.test(c) && !/^(css|sc|jsx|tw|svelte|astro)-/.test(c));
    const tag = el.localName;
    return cls ? `${tag}.${cls}` : tag;
  }
  // Paint of the box itself: background, border, radius, shadow, effects.
  function boxPaint(s) {
    const out = {};
    if (!transparent(s.backgroundColor)) out['background-color'] = s.backgroundColor;
    if (s.backgroundImage && s.backgroundImage !== 'none') {
      out['background-image'] = backgroundImage(s.backgroundImage);
      if (s.backgroundSize !== 'auto' && s.backgroundSize !== 'auto auto') out['background-size'] = s.backgroundSize;
      if (s.backgroundPosition !== '0% 0%') out['background-position'] = s.backgroundPosition;
      out['background-repeat'] = s.backgroundRepeat;
      if (s.backgroundClip === 'text' || s.webkitBackgroundClip === 'text') { out['-webkit-background-clip'] = 'text'; out['background-clip'] = 'text'; }
    }
    const sides = ['top', 'right', 'bottom', 'left'].map(side => ({ side, w: px(s.getPropertyValue(`border-${side}-width`)), style: s.getPropertyValue(`border-${side}-style`), color: s.getPropertyValue(`border-${side}-color`) }))
      .map(b => ({ ...b, on: b.w > 0 && b.style !== 'none' && b.style !== 'hidden' && !transparent(b.color) }));
    if (sides.every(b => b.on && b.w === sides[0].w && b.style === sides[0].style && b.color === sides[0].color)) out.border = `${r2(sides[0].w)}px ${sides[0].style} ${sides[0].color}`;
    else for (const b of sides) if (b.on) out[`border-${b.side}`] = `${r2(b.w)}px ${b.style} ${b.color}`;
    const radii = ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map(c => s.getPropertyValue(`border-${c}-radius`));
    if (radii.some(r => px(r) > 0)) out['border-radius'] = radii.every(r => r === radii[0]) ? radii[0] : radii.join(' ');
    if (s.boxShadow !== 'none') out['box-shadow'] = s.boxShadow;
    if (s.opacity !== '1') out.opacity = s.opacity;
    if (s.filter !== 'none') out.filter = s.filter;
    if (s.backdropFilter && s.backdropFilter !== 'none') out['backdrop-filter'] = s.backdropFilter;
    if (s.mixBlendMode !== 'normal') out['mix-blend-mode'] = s.mixBlendMode;
    if (s.clipPath && s.clipPath !== 'none') out['clip-path'] = s.clipPath;
    const mask = s.maskImage && s.maskImage !== 'none' ? s.maskImage : s.webkitMaskImage && s.webkitMaskImage !== 'none' ? s.webkitMaskImage : null;
    if (mask) {
      out['mask-image'] = backgroundImage(mask);
      for (const [k, v, d] of [['mask-size', s.maskSize || s.webkitMaskSize, 'auto'], ['mask-position', s.maskPosition || s.webkitMaskPosition, '0% 0%'], ['mask-repeat', s.maskRepeat || s.webkitMaskRepeat, 'repeat'], ['mask-mode', s.maskMode, 'match-source']]) if (v && v !== d) out[k] = v;
    }
    if (s.outlineStyle !== 'none' && px(s.outlineWidth) > 0) { out.outline = `${r2(px(s.outlineWidth))}px ${s.outlineStyle} ${s.outlineColor}`; if (px(s.outlineOffset)) out['outline-offset'] = s.outlineOffset; }
    if (/hidden|clip|auto|scroll/.test(s.overflowX + s.overflowY)) out.overflow = 'hidden';
    return out;
  }
  const usedFamilies = new Set();
  function textStyle(s) {
    for (const f of s.fontFamily.split(',')) usedFamilies.add(f.trim().replace(/^["']|["']$/g, '').toLowerCase());
    const out = {
      color: s.color,
      'font-family': s.fontFamily,
      'font-size': s.fontSize,
      'font-weight': s.fontWeight !== '400' ? s.fontWeight : undefined,
      'font-style': s.fontStyle !== 'normal' ? s.fontStyle : undefined,
      'letter-spacing': s.letterSpacing !== 'normal' && px(s.letterSpacing) ? s.letterSpacing : undefined,
      'text-align': /center|right|end|justify/.test(s.textAlign) ? s.textAlign.replace('end', 'right') : undefined,
      'text-decoration': s.textDecorationLine !== 'none' ? `${s.textDecorationLine} ${s.textDecorationColor}` : undefined,
      'text-shadow': s.textShadow !== 'none' ? s.textShadow : undefined,
      'font-feature-settings': s.fontFeatureSettings !== 'normal' ? s.fontFeatureSettings : undefined,
      'font-stretch': s.fontStretch && s.fontStretch !== '100%' && s.fontStretch !== 'normal' ? s.fontStretch : undefined,
      'font-variation-settings': s.fontVariationSettings && s.fontVariationSettings !== 'normal' ? s.fontVariationSettings : undefined,
      'overflow-wrap': s.overflowWrap !== 'anywhere' ? s.overflowWrap : undefined,
      'word-break': s.wordBreak !== 'normal' ? s.wordBreak : undefined,
      'text-wrap': /balance|pretty/.test(s.textWrap || s.textWrapStyle || '') ? (s.textWrapStyle || s.textWrap).replace(/^wrap /, '') : undefined,
    };
    if (s.webkitTextFillColor && s.webkitTextFillColor !== s.color && transparent(s.webkitTextFillColor)) out['-webkit-text-fill-color'] = 'transparent';
    return out;
  }
  const transformText = (text, s) => s.textTransform === 'uppercase' ? text.toUpperCase() : s.textTransform === 'lowercase' ? text.toLowerCase() : s.textTransform === 'capitalize' ? text.replace(/\b\p{L}/gu, c => c.toUpperCase()) : text;

  // An inline element with its own box paint (a badge, a pill link) is not plain text.
  function plainInline(el) {
    const s = getComputedStyle(el);
    if (!visible(s)) return true;
    if (!/^inline$/.test(s.display)) return false;
    return transparent(s.backgroundColor) && s.backgroundImage === 'none' && !px(s.borderTopWidth) && !px(s.borderBottomWidth) && !px(s.paddingLeft) && !px(s.paddingRight) && s.boxShadow === 'none';
  }
  function isTextOnly(el) {
    let text = false;
    for (const c of el.childNodes) {
      if (c.nodeType === 3) { if (c.textContent.trim()) text = true; continue; }
      if (c.nodeType !== 1) continue;
      if (c.localName === 'br' || c.localName === 'wbr') continue;
      if (!INLINE.has(c.localName) || !plainInline(c)) return false;
      if (!isTextOnly(c) && c.textContent.trim()) return false;
      if (c.textContent.trim()) text = true;
    }
    return text;
  }
  // The rendered text: collapsed whitespace, <br> kept, hidden inline parts skipped, text-transform applied.
  // Inline ::before/::after text ("→ ", "•") of an element.
  function pseudoText(el, which) {
    const p = getComputedStyle(el, which);
    if (!p || p.display === 'none' || /absolute|fixed/.test(p.position) || !/^inline/.test(p.display)) return '';
    const m = /^"((?:[^"\\]|\\.)*)"$/.exec(p.content || '');
    return m ? m[1].replace(/\\(.)/g, '$1') : '';
  }
  function flatText(el) {
    let out = '';
    const walk = node => {
      if (node.nodeType === 1) out += pseudoText(node, '::before');
      for (const c of node.childNodes) {
        if (c.nodeType === 3) {
          const s = getComputedStyle(c.parentElement);
          let t = c.textContent;
          if (!/^pre/.test(s.whiteSpace)) t = t.replace(/[ \t\r\n\f]+/g, ' ');
          out += transformText(t, s);
        } else if (c.nodeType === 1 && c.localName === 'br') out += '\n';
        else if (c.nodeType === 1 && visible(getComputedStyle(c))) walk(c);
      }
      if (node.nodeType === 1) out += pseudoText(node, '::after');
    };
    walk(el);
    return out.split('\n').map(l => l.replace(/ +/g, ' ').trim()).join('\n').trim();
  }
  // "normal" line height, measured: the tallest line fragment of the text (not the element, which may be stretched).
  function lineHeight(s, node, height) {
    if (s.lineHeight !== 'normal') return s.lineHeight;
    const range = document.createRange(); range.selectNodeContents(node);
    const heights = [...range.getClientRects()].filter(r => r.width > 0).map(r => r.height);
    return `${r2(heights.length ? Math.max(...heights) : height)}px`;
  }
  function lineCount(node) {
    const range = document.createRange(); range.selectNodeContents(node);
    return new Set([...range.getClientRects()].filter(r => r.width > 0).map(r => Math.round(r.top + r.height / 2))).size;
  }
  // Text cut off with an ellipsis on the page: keep the part that shows, plus "…".
  let measure;
  function ellipsize(text, s, width) {
    measure ||= document.createElement('canvas').getContext('2d');
    measure.font = s.font;
    const fits = t => measure.measureText(t).width <= width;
    if (fits(text)) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (fits(text.slice(0, mid).trimEnd() + '…')) lo = mid; else hi = mid - 1; }
    return text.slice(0, lo).trimEnd() + '…';
  }
  const textHTML = text => text.split('\n').map(esc).join('<br>');

  // ---------- SVG ----------
  // Computed paint as presentation attributes (class-based styles don't travel with the markup).
  const SVG_INITIAL = { 'fill-opacity': '1', 'fill-rule': 'nonzero', stroke: 'none', 'stroke-width': '1px', 'stroke-opacity': '1', 'stroke-linecap': 'butt', 'stroke-linejoin': 'miter', 'stroke-dasharray': 'none', 'stroke-dashoffset': '0px', 'stroke-miterlimit': '4', opacity: '1', 'stop-color': 'rgb(0, 0, 0)', 'stop-opacity': '1' };
  function paintAttrs(s, d) {
    for (const p of SVG_PAINT) {
      const v = s.getPropertyValue(p);
      if (!v || SVG_INITIAL[p] === v || (p.startsWith('stop-') && d.localName !== 'stop')) { d.removeAttribute(p); continue; }
      d.setAttribute(p, v.replace(/url\(\s*["']?(#[^"')]+)["']?\s*\)/, 'url($1)'));
    }
    if (d.localName === 'text' || d.localName === 'tspan') for (const p of SVG_TEXT) { const v = s.getPropertyValue(p); if (v && v !== 'normal') d.setAttribute(p, v); }
    d.removeAttribute('class'); d.removeAttribute('style');
  }
  function svgHTML(svg, box) {
    const clone = svg.cloneNode(true);
    const src = [svg, ...svg.querySelectorAll('*')], dst = [clone, ...clone.querySelectorAll('*')];
    src.forEach((el, i) => {
      const s = getComputedStyle(el), d = dst[i];
      paintAttrs(s, d);
    });
    // <use> pointing at a symbol elsewhere in the page: inline the symbol's drawing.
    clone.querySelectorAll('use').forEach(u => {
      const ref = (u.getAttribute('href') || u.getAttribute('xlink:href') || '').trim();
      if (!ref.startsWith('#')) return;
      const target = document.getElementById(ref.slice(1));
      if (!target) return;
      const holder = document.createElementNS('http://www.w3.org/2000/svg', target.localName === 'symbol' ? 'svg' : 'g');
      for (const a of ['x', 'y', 'width', 'height']) if (u.hasAttribute(a)) holder.setAttribute(a, u.getAttribute(a));
      if (target.localName === 'symbol' && target.getAttribute('viewBox')) holder.setAttribute('viewBox', target.getAttribute('viewBox'));
      for (const p of SVG_PAINT) if (u.hasAttribute(p)) holder.setAttribute(p, u.getAttribute(p));
      holder.innerHTML = target.localName === 'symbol' ? target.innerHTML : target.outerHTML;
      const from = target.localName === 'symbol' ? [...target.querySelectorAll('*')] : [target, ...target.querySelectorAll('*')];
      [...holder.querySelectorAll('*')].forEach((d, i) => from[i] && paintAttrs(getComputedStyle(from[i]), d));
      u.replaceWith(holder);
    });
    clone.querySelectorAll('image').forEach(img => { const h = img.getAttribute('href') || img.getAttribute('xlink:href'); const ref = imageRef(h); if (ref) img.setAttribute('href', ref); else img.remove(); });
    clone.querySelectorAll('script, foreignObject').forEach(n => n.remove());
    clone.setAttribute('width', r2(box.width)); clone.setAttribute('height', r2(box.height));
    if (!clone.getAttribute('viewBox') && svg.viewBox?.baseVal?.width) { const v = svg.viewBox.baseVal; clone.setAttribute('viewBox', `${v.x} ${v.y} ${v.width} ${v.height}`); }
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    return clone;
  }

  // ---------- web fonts ----------
  // The @font-face rules behind the text we copied, with their files embedded (so they work anywhere).
  async function fontFaces() {
    const faces = [];
    const seen = new Set();
    const add = (block, base) => {
      const get = name => (new RegExp(`(?:^|[;{\\s])${name}\\s*:\\s*([^;}]+)`, 'i').exec(block) || [])[1]?.trim();
      const family = get('font-family')?.replace(/^["']|["']$/g, '');
      if (!family || !usedFamilies.has(family.toLowerCase())) return;
      const srcs = [...(get('src') || '').matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)\s*(?:format\(\s*['"]?([\w-]+)['"]?\s*\))?/g)].map(m => ({ url: m[2], format: (m[3] || '').toLowerCase() }));
      const pick = srcs.find(x => /woff2/.test(x.format) || /\.woff2(\?|#|$)/i.test(x.url)) || srcs.find(x => /woff/.test(x.format) || /\.woff(\?|#|$)/i.test(x.url)) || srcs.find(x => !/svg|embedded-opentype/.test(x.format));
      if (!pick) return;
      let url;
      try { url = /^data:/.test(pick.url) ? pick.url : new URL(pick.url, base).href; } catch { return; }
      const face = { family, src: url, weight: get('font-weight') || '400', style: get('font-style') || 'normal', stretch: get('font-stretch') || undefined, unicodeRange: get('unicode-range') || undefined };
      const key = [face.family, face.weight, face.style, face.stretch, face.unicodeRange].join('|');
      if (!seen.has(key)) { seen.add(key); faces.push(face); }
    };
    const readRules = (rules, base) => {
      for (const rule of rules) {
        if (rule instanceof CSSFontFaceRule) add(rule.cssText, base);
        else if (rule instanceof CSSImportRule && rule.styleSheet) readSheet(rule.styleSheet);
        else if (rule.cssRules) readRules(rule.cssRules, base);
      }
    };
    const texts = [];
    const readSheet = sheet => {
      const base = sheet.href || location.href;
      try { readRules(sheet.cssRules, base); }
      catch { if (sheet.href) texts.push(fetch(sheet.href).then(r => r.ok ? r.text() : '').then(t => ({ t, base })).catch(() => null)); }
    };
    for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) readSheet(sheet);
    for (const got of await Promise.all(texts)) if (got?.t) for (const m of got.t.matchAll(/@font-face\s*\{[^}]*\}/g)) add(m[0], got.base);
    // Embed the files (up to ~8 MB in all); anything past that is left as a URL for Sheet to download.
    let budget = 8_000_000;
    await Promise.all(faces.slice(0, 80).map(async f => {
      if (/^data:/.test(f.src)) return;
      try {
        const res = await fetch(f.src);
        if (!res.ok) return;
        const buf = await res.arrayBuffer();
        if (buf.byteLength > budget) return;
        budget -= buf.byteLength;
        const bytes = new Uint8Array(buf); let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        f.src = `data:font/woff2;base64,${btoa(bin)}`;
      } catch {}
    }));
    return faces.slice(0, 80).filter(f => /^(https:|data:)/.test(f.src));
  }

  // ---------- the walk ----------
  let count = 0;
  // place: how the node sits in its parent. {mode:'abs', origin:{x,y}} or {mode:'flow'}.
  function node(el, place, depth) {
    if (++count > MAX_NODES || depth > 100) return '';
    const tag = el.localName;
    if (SKIP.has(tag) || el.id === '__sheet-picker' || (tag === 'dialog' && !el.open)) return '';
    const s = getComputedStyle(el);
    if (!visible(s)) return '';
    if (s.display === 'contents') return [...el.children].map(c => node(c, place, depth + 1)).join('');
    const rect = el.getBoundingClientRect();
    if (rect.width < 0.5 && rect.height < 0.5 && (s.overflow !== 'visible' || !el.children.length)) return '';

    // Geometry: an untransformed box plus the transform's linear part around its center.
    let w = rect.width, h = rect.height, x = rect.left, y = rect.top, transform;
    if (s.transform && s.transform !== 'none') {
      const m = new DOMMatrixReadOnly(s.transform);
      if (!(m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1)) {
        const cssSize = k => /px$/.test(s[k]) ? px(s[k]) : null;
        const ow = el.offsetWidth ?? cssSize('width') ?? (el.getBBox?.().width || w), oh = el.offsetHeight ?? cssSize('height') ?? (el.getBBox?.().height || h);
        const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
        w = ow; h = oh; x = cx - ow / 2; y = cy - oh / 2;
        transform = `matrix(${[m.a, m.b, m.c, m.d].map(v => r2(v * 10000) / 10000).join(', ')}, 0, 0)`;
      }
    }
    // Absolute layers turn about their top left in Sheet: place that corner where the page draws it.
    if (transform && place.mode === 'abs') {
      const m = new DOMMatrixReadOnly(s.transform);
      x += w / 2 - (m.a * w + m.c * h) / 2; y += h / 2 - (m.b * w + m.d * h) / 2;
    }
    const pos = place.mode === 'abs'
      ? { position: 'absolute', left: `${r2(x - place.origin.x)}px`, top: `${r2(y - place.origin.y)}px` }
      : { 'flex-shrink': '0', ...(['Top', 'Right', 'Bottom', 'Left'].some(k => px(s[`margin${k}`])) ? { margin: `${s.marginTop} ${s.marginRight} ${s.marginBottom} ${s.marginLeft}` } : {}), ...(s.alignSelf !== 'auto' ? { 'align-self': s.alignSelf } : {}), ...flowShift(s) };
    const size = { width: `${r2(w)}px`, height: `${r2(h)}px` };
    const extra = { ...(transform ? { transform, 'transform-origin': place.mode === 'abs' ? '0 0' : '50% 50%' } : {}), ...(s.zIndex !== 'auto' && s.position !== 'static' ? { 'z-index': s.zIndex } : {}) };
    const name = ` layer-name="${esc(nameOf(el))}"`;

    if (tag === 'svg') {
      const clone = svgHTML(el, { width: w, height: h });
      clone.setAttribute('style', css({ ...pos, ...size, ...extra, ...(s.opacity !== '1' ? { opacity: s.opacity } : {}) }));
      clone.setAttribute('layer-name', nameOf(el));
      return clone.outerHTML;
    }
    if (tag === 'img' || tag === 'canvas' || tag === 'video' || tag === 'iframe' || tag === 'embed' || tag === 'object' || (tag === 'input' && el.type === 'image')) {
      let src = null;
      if (tag === 'img' || tag === 'input') src = imageRef(el.currentSrc || el.src);
      else src = pixels(el) || shotRef(el);
      const paint = boxPaint(s);
      if (!src) return `<div${name} style="${css({ ...pos, ...size, ...paint, ...extra, ...(paint['background-color'] ? {} : { 'background-color': '#E5E5E5' }) })}"></div>`;
      return `<img${name} src="${esc(src)}" alt="${esc(el.alt || '')}" style="${css({ ...pos, ...size, ...paint, ...extra, 'object-fit': s.objectFit, 'object-position': s.objectPosition !== '50% 50%' ? s.objectPosition : undefined })}">`;
    }

    const paint = boxPaint(s);
    const padding = ['Top', 'Right', 'Bottom', 'Left'].map(k => s[`padding${k}`]);
    const pad = padding.some(v => px(v)) ? { padding: padding.join(' ') } : {};

    // Form fields: their value or placeholder as text.
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (el.type === 'hidden') return '';
      if (el.type === 'checkbox' || el.type === 'radio') {
        const on = el.checked, accent = s.accentColor && s.accentColor !== 'auto' ? s.accentColor : '#0075FF';
        const mark = !on ? '' : el.type === 'radio'
          ? `<svg viewBox="0 0 16 16" width="${r2(w)}" height="${r2(h)}" style="position:absolute;left:0px;top:0px"><circle cx="8" cy="8" r="3.5" fill="#FFFFFF"/></svg>`
          : `<svg viewBox="0 0 16 16" width="${r2(w)}" height="${r2(h)}" style="position:absolute;left:0px;top:0px"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
        return `<div${name} style="${css({ ...pos, ...size, ...extra, ...(pos.position === 'absolute' ? {} : { position: 'relative' }), border: on ? 'none' : '1px solid #767676', 'border-radius': el.type === 'radio' ? '50%' : '3px', 'background-color': on ? accent : '#FFFFFF' })}">${mark}</div>`;
      }
      const value = tag === 'select' ? el.selectedOptions?.[0]?.text || '' : el.value || el.placeholder || '';
      const ts = textStyle(s);
      if (!el.value && el.placeholder) {
        const ph = getComputedStyle(el, '::placeholder');
        if (ph.opacity === '0' || transparent(ph.color) || ph.visibility === 'hidden') return `<div${name} style="${css({ ...pos, ...size, ...paint, ...extra })}"></div>`;
        ts.color = ph.color || ts.color;
      }
      return `<div${name} style="${css({ ...pos, ...size, ...paint, ...pad, ...extra, display: 'flex', 'align-items': tag === 'textarea' ? 'start' : 'center', ...ts, 'line-height': lineHeight(s, el, h), 'white-space': 'nowrap', overflow: 'hidden' })}">${textHTML(value)}</div>`;
    }

    // A block of text. Mixed styles (bold words, colored links) become one text layer per run and line.
    if (isTextOnly(el) && richText(el, s)) {
      const origin = { x: x + px(s.borderLeftWidth), y: y + px(s.borderTopWidth) };
      const runs = [];
      const walk = n => { for (const c of n.childNodes) { if (c.nodeType === 3) runs.push(...textRuns(c, origin, el)); else if (c.nodeType === 1 && visible(getComputedStyle(c))) walk(c); } };
      walk(el);
      return `<div${name} style="${css({ ...pos, ...size, ...(pos.position === 'absolute' ? {} : { position: 'relative' }), ...paint, ...extra })}">${runs.join('')}</div>`;
    }
    if (isTextOnly(el)) {
      let text = flatText(el);
      if (s.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1 && !text.includes('\n')) text = ellipsize(text, s, el.clientWidth - px(s.paddingLeft) - px(s.paddingRight));
      if (!text) return `<div${name} style="${css({ ...pos, ...size, ...paint, ...extra })}"></div>`;
      const flexText = /flex/.test(s.display) ? { display: 'flex', 'align-items': s.alignItems, 'justify-content': s.justifyContent } : {};
      const nowrap = /nowrap|pre$/.test(s.whiteSpace) || lineCount(el) === 1 ? { 'white-space': 'nowrap' } : {};
      const lh = { 'line-height': lineHeight(s, el, h - px(s.paddingTop) - px(s.paddingBottom) - px(s.borderTopWidth) - px(s.borderBottomWidth)) };
      return `<div${name} style="${css({ ...pos, ...size, ...paint, ...pad, ...extra, ...flexText, ...textStyle(s), ...lh, ...nowrap })}">${textHTML(text)}</div>`;
    }

    // A container: flex stays flex when its children are in flow; anything else pins its children.
    const kids = [];
    for (const c of el.childNodes) {
      if (c.nodeType === 1) kids.push(c);
      else if (c.nodeType === 3 && c.textContent.trim()) kids.push(c);
    }
    if (el.shadowRoot) kids.push(...el.shadowRoot.children);
    const flex = /^(inline-)?flex$/.test(s.display) && kids.every(c => c.nodeType === 1 && (() => { const cs = getComputedStyle(c); return !visible(cs) || cs.display === 'none' || (/static|relative/.test(cs.position) && !px(cs.top) && !px(cs.left) && cs.order === '0' && cs.display !== 'contents' && !(cs.transform !== 'none' && !/^matrix\(1, 0, 0, 1,/.test(cs.transform))); })());
    const layout = flex
      ? { display: 'flex', 'flex-direction': s.flexDirection !== 'row' ? s.flexDirection : undefined, 'flex-wrap': s.flexWrap !== 'nowrap' ? s.flexWrap : undefined, 'justify-content': s.justifyContent !== 'normal' ? s.justifyContent : undefined, 'align-items': s.alignItems !== 'normal' ? s.alignItems : 'stretch', 'align-content': s.flexWrap !== 'nowrap' && s.alignContent !== 'normal' ? s.alignContent : undefined, 'row-gap': px(s.rowGap) ? s.rowGap : undefined, 'column-gap': px(s.columnGap) ? s.columnGap : undefined, ...pad }
      : pos.position === 'absolute' ? {} : { position: 'relative' };
    const origin = { x: x + px(s.borderLeftWidth), y: y + px(s.borderTopWidth) };
    const decor = s.position !== 'static' ? ['::before', '::after'].map(w => pseudoBox(el, w, origin, s)).join('') : '';
    const inner = decor + kids.map(c => {
      if (c.nodeType === 3) return flex ? textRun(c, s, { mode: 'flow' }) : lineCount(c) > 1 ? textRuns(c, origin, el).join('') : textRun(c, s, { mode: 'abs', origin });
      return node(c, flex ? { mode: 'flow' } : { mode: 'abs', origin }, depth + 1);
    }).join('');
    return `<div${name} style="${css({ ...pos, ...size, ...layout, ...paint, ...extra })}">${inner}</div>`;
  }

  // A decorative ::before/::after box, positioned against its (positioned) element.
  function pseudoBox(el, which, origin, es) {
    const p = getComputedStyle(el, which);
    if (!p || p.content === 'none' || p.content === 'normal' || p.display === 'none' || !/absolute/.test(p.position)) return '';
    const w = px(p.width), h = px(p.height);
    if (!(w > 0 && h > 0) || !/px$/.test(p.left) || !/px$/.test(p.top)) return '';
    const paint = boxPaint(p);
    if (!Object.keys(paint).some(k => /background|border|shadow/.test(k))) return '';
    return `<div layer-name="${which.slice(2)}" style="${css({ position: 'absolute', left: `${r2(px(p.left))}px`, top: `${r2(px(p.top))}px`, width: `${r2(w)}px`, height: `${r2(h)}px`, ...paint, ...(p.transform !== 'none' ? { transform: p.transform } : {}) })}"></div>`;
  }

  // Does any text inside el look different from el's own text?
  const TEXT_KEYS = ['color', 'fontSize', 'fontWeight', 'fontStyle', 'fontFamily', 'textDecorationLine', 'letterSpacing', 'textTransform', 'backgroundColor'];
  function richText(el, s) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (!t.textContent.trim() || t.parentElement === el) continue;
      const ps = getComputedStyle(t.parentElement);
      if (!visible(ps)) continue;
      if (TEXT_KEYS.some(k => k === 'backgroundColor' ? !transparent(ps[k]) : ps[k] !== s[k])) return true;
    }
    return false;
  }
  // One text layer per line of a text node, placed where the line renders.
  function textRuns(t, origin, stop) {
    const s = getComputedStyle(t.parentElement), str = t.textContent, range = document.createRange();
    let opacity = 1;
    for (let e = t.parentElement; e && e !== stop; e = e.parentElement) opacity *= parseFloat(getComputedStyle(e).opacity);
    const lines = [];
    let cur = null;
    for (let i = 0; i < str.length && i < 20000; i++) {
      if (/\s/.test(str[i])) continue;
      range.setStart(t, i); range.setEnd(t, i + 1);
      const r = range.getClientRects()[0];
      if (!r || r.width === 0 && r.height === 0) continue;
      const mid = r.top + r.height / 2;
      if (!cur || Math.abs(cur.mid - mid) > r.height / 2) { cur = { mid, start: i, end: i + 1 }; lines.push(cur); } else cur.end = i + 1;
    }
    return lines.map(line => {
      range.setStart(t, line.start); range.setEnd(t, line.end);
      const r = range.getBoundingClientRect();
      let text = str.slice(line.start, line.end);
      if (!/^pre/.test(s.whiteSpace)) text = text.replace(/[ \t\r\n\f]+/g, ' ');
      text = transformText(text, s);
      return `<div style="${css({ position: 'absolute', left: `${r2(r.left - origin.x)}px`, top: `${r2(r.top - origin.y)}px`, width: `${r2(r.width + 1)}px`, height: `${r2(r.height)}px`, ...textStyle(s), 'text-align': undefined, 'line-height': `${r2(r.height)}px`, 'white-space': 'nowrap', ...(opacity < 1 ? { opacity: r2(opacity) } : {}) })}">${textHTML(text)}</div>`;
    });
  }

  // A translate on an in-flow element (layout ignores it; the page shows it).
  function flowShift(s) {
    let dx = 0, dy = 0;
    const m = s.transform && s.transform !== 'none' ? new DOMMatrixReadOnly(s.transform) : null;
    if (m && m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1) { dx += m.e; dy += m.f; }
    if (s.translate && s.translate !== 'none') { const [tx, ty = '0px'] = s.translate.split(' '); if (/px$/.test(tx)) dx += px(tx); if (/px$/.test(ty)) dy += px(ty); }
    return dx || dy ? { transform: `translate(${r2(dx)}px, ${r2(dy)}px)` } : {};
  }

  // A loose text run between elements: its own text layer where it renders.
  function textRun(t, s, place) {
    const range = document.createRange(); range.selectNodeContents(t);
    const r = range.getBoundingClientRect();
    if (r.width < 0.5 || r.height < 0.5) return '';
    let text = t.textContent;
    if (!/^pre/.test(s.whiteSpace)) text = text.replace(/[ \t\r\n\f]+/g, ' ').trim();
    text = transformText(text, s);
    const lines = new Set([...range.getClientRects()].map(q => Math.round(q.top))).size;
    const pos = place.mode === 'abs' ? { position: 'absolute', left: `${r2(r.left - place.origin.x)}px`, top: `${r2(r.top - place.origin.y)}px` } : { 'flex-shrink': '0' };
    return `<div style="${css({ ...pos, width: `${r2(r.width + (lines === 1 ? 1 : 0))}px`, height: `${r2(r.height)}px`, ...textStyle(s), 'text-align': undefined, 'line-height': s.lineHeight !== 'normal' ? s.lineHeight : `${r2(r.height / Math.max(1, lines))}px`, ...(lines === 1 ? { 'white-space': 'nowrap' } : {}) })}">${textHTML(text)}</div>`;
  }

  // ---------- entry points ----------
  function pageBackground() {
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      const c = getComputedStyle(el).backgroundColor;
      if (!transparent(c)) return c;
    }
    return '#FFFFFF';
  }
  async function finish(inner, { width, height, title, background }) {
    await shootAll();
    for (const j of shots) inner = inner.split(j.token).join(j.url || '');
    shots.length = 0;
    const results = await Promise.all(pending.map(p => p.promise));
    pending.forEach((p, i) => { inner = inner.split(p.token).join(results[i] || ''); });
    pending.length = 0;
    // Images that couldn't be embedded are dropped rather than left broken.
    inner = inner.replace(/<img[^>]*src=""[^>]*>/g, '').replace(/background-image:url\(['"]{2}\)[^;"]*;?/g, '');
    const faces = await fontFaces().catch(() => []);
    usedFamilies.clear();
    const fontsAttr = faces.length ? ` data-sheet-fonts="${esc(JSON.stringify(faces))}"` : '';
    const html = `<div data-sheet-page="${esc(title)}" data-sheet-url="${esc(location.href)}"${fontsAttr} layer-name="${esc(title)}" style="${css({ position: 'relative', width: `${r2(width)}px`, height: `${r2(height)}px`, 'background-color': background, overflow: 'hidden' })}">${inner}</div>`;
    return { html, width: r2(width), height: r2(height), title, nodes: count, fonts: faces.length };
  }
  const siteTitle = () => (document.title || location.hostname).trim().slice(0, 80);

  // Scroll through the page once so lazy images load and scroll-triggered sections appear, then come back.
  async function preload() {
    const sx = scrollX, sy = scrollY, started = performance.now();
    for (let y = 0; y < document.documentElement.scrollHeight && performance.now() - started < 8000; y += Math.max(200, innerHeight * 0.8)) { scrollTo(sx, y); await sleep(80); }
    scrollTo(sx, sy);
    await frame();
    const loading = [...document.images].filter(i => !i.complete && i.loading !== 'lazy' || (!i.complete && i.getBoundingClientRect().width));
    await Promise.race([Promise.all(loading.map(i => i.decode().catch(() => {}))), sleep(3000)]);
    await sleep(500); // let reveal transitions finish
  }

  window.__sheetCapture = {
    // The whole page, top to bottom, at the current window width.
    async page({ preload: warm = true } = {}) {
      if (warm) await preload();
      count = 0;
      const width = document.documentElement.clientWidth;
      const height = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
      const origin = { x: -scrollX, y: -scrollY };
      const inner = node(document.body, { mode: 'abs', origin }, 0);
      return finish(inner, { width, height, title: siteTitle(), background: pageBackground() });
    },
    // Only what's on screen right now.
    async visible() {
      count = 0;
      const width = document.documentElement.clientWidth, height = document.documentElement.clientHeight;
      const inner = node(document.body, { mode: 'abs', origin: { x: 0, y: 0 } }, 0);
      return finish(inner, { width, height, title: `${siteTitle()} (visible)`, background: pageBackground() });
    },
    // One element, at its rendered size.
    async element(el) {
      count = 0;
      const r = el.getBoundingClientRect();
      let background = 'transparent';
      for (let p = el; p; p = p.parentElement) { const c = getComputedStyle(p).backgroundColor; if (!transparent(c)) { background = c; break; } }
      if (background === 'transparent') background = pageBackground();
      const inner = node(el, { mode: 'abs', origin: { x: r.left, y: r.top } }, 0);
      return finish(inner, { width: r.width, height: r.height, title: `${nameOf(el)} · ${location.hostname || siteTitle()}`, background });
    },
  };
})();

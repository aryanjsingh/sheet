// Core semantics: import rules, normalization and export, pinned against reference exports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { newFile, mutate, find, walk } from '../src/core/document.mjs';
import { normalizeStyles, defaultLineHeight, parseDeclarations, fontStack } from '../src/core/css.mjs';
import { renderNode } from '../src/core/render.mjs';
import { toJSX } from '../src/core/jsx.mjs';

const parse = html => parseHTML(`<!doctype html><html><body>${html}</body></html>`).document.body;
function setup(styles = {}) {
  const file = newFile('t');
  const { id } = mutate(file, 'create_artboard', { name: 'A', styles: { width: '600px', height: '600px', ...styles } });
  const write = (html, target = id) => mutate(file, 'write_html', { targetNodeId: target, mode: 'insert-children', html }, { parse });
  return { file, id, write, node: nid => find(file, nid).node };
}

test('rich text is flattened into one Text node; span styles are dropped', () => {
  const { write, node } = setup();
  const r = write('<div style="font-family:Inter;font-size:14px;color:#333">A <span style="color:red;font-weight:700">B</span> C</div>');
  const n = node(r.createdNodes[0].id);
  assert.equal(n.type, 'text');
  assert.equal(n.text, 'A B C');
  assert.equal(n.styles.color, '#333333');
  assert.equal(n.styles.fontWeight, '400');
  assert.equal(n.styles.lineHeight, '18px');
});

test('no browser defaults: h1, p and button are 16px system text in black', () => {
  const { write, node } = setup();
  for (const tag of ['h1', 'p', 'button']) {
    const n = node(write(`<${tag}>Hello</${tag}>`).createdNodes[0].id);
    assert.equal(n.type, 'text');
    assert.deepEqual([n.styles.fontSize, n.styles.lineHeight, n.styles.color, n.styles.fontFamily], ['16px', '20px', '#000000', 'system-ui, sans-serif']);
  }
});

test('default line height is 1.2× rounded up to an even pixel', () => {
  assert.deepEqual([9, 12, 13, 14, 15, 16, 20, 40].map(s => defaultLineHeight(`${s}px`)), ['12px', '16px', '16px', '18px', '18px', '20px', '24px', '48px']);
});

test('text styles are inherited into Text nodes and removed from frames', () => {
  const { write, node } = setup();
  const r = write('<div style="color:#0000ff;font-size:20px;font-family:Georgia;text-align:right;letter-spacing:0.1em;text-decoration:underline;opacity:0.5"><div>child</div></div>');
  const frame = node(r.createdNodes[0].id), text = node(r.createdNodes[1].id);
  assert.equal(frame.type, 'frame');
  assert.deepEqual(Object.keys(frame.styles), ['opacity']);
  assert.equal(text.styles.color, '#0000FF');
  assert.equal(text.styles.fontFamily, 'Georgia');
  assert.equal(text.styles.textAlign, 'right');
  assert.equal(text.styles.letterSpacing, '0.1em');
  assert.equal(text.styles.lineHeight, '24px');
  assert.equal(text.styles.textDecoration, undefined, 'decorations do not inherit');
});

test('text with padding/background becomes Frame + Text; layout styles stay on plain text', () => {
  const { write, node } = setup();
  const boxed = write('<div style="padding:1px 4px;background:#B3E0A8;border-radius:3px;font-size:11px">New</div>');
  const frame = node(boxed.createdNodes[0].id);
  assert.equal(frame.type, 'frame');
  assert.equal(frame.children[0].type, 'text');
  assert.equal(frame.styles.backgroundColor, '#B3E0A8');
  assert.equal(frame.children[0].styles.fontSize, '11px');
  const plain = node(write('<div style="position:absolute;right:14px;bottom:6px;font-size:8px">Feedback</div>').createdNodes[0].id);
  assert.equal(plain.type, 'text');
  assert.equal(plain.styles.whiteSpace, 'pre-wrap', 'absolute auto-width text keeps the default wrapping');
});

test('empty elements are Rectangles, flex containers too', () => {
  const { write, node } = setup();
  const r = write('<div style="width:5px;height:5px;background:red"></div><div style="display:flex"></div>');
  assert.equal(node(r.createdNodes[0].id).type, 'rectangle');
  assert.equal(node(r.createdNodes[1].id).type, 'rectangle');
});

test('fixed size on the parent main axis gets flex-shrink 0', () => {
  const { write, node } = setup();
  const r = write('<div style="height:20px;width:50px"></div><div style="width:50px"></div>');
  assert.equal(node(r.createdNodes[0].id).styles.flexShrink, '0', 'artboard is a column: fixed height');
  assert.equal(node(r.createdNodes[1].id).styles.flexShrink, undefined, 'width is the cross axis');
});

test('<br> becomes a newline, whitespace collapses', () => {
  const { write, node } = setup();
  const n = node(write('<div>  Develop   your apps<br/>with .local   domains </div>').createdNodes[0].id);
  assert.equal(n.text, 'Develop your apps\nwith .local domains');
});

test('SVG: drawing elements are layers, paint moves to the shapes, ids are unique per write', async () => {
  const { svgInner } = await import('../src/core/svg.mjs');
  const { write, node } = setup();
  const html = '<svg width="28" height="36" viewBox="0 0 28 36" fill="none" stroke="#111"><defs><linearGradient id="lc"><stop offset="0" stop-color="#B26BFF"/></linearGradient></defs><path d="M3 7v22" stroke="url(#lc)"/><g opacity=".5" fill="blue"><circle cx="4" cy="4" r="2"/></g><text x="1" y="30">Hi</text><image href="data:image/png;base64,AA=="/></svg>';
  const r = write(html);
  assert.deepEqual(r.createdNodes.map(n => [n.component, n.name]), [['SVG', 'SVG'], ['SVGVisualElement', 'Path'], ['SVGVisualElement', 'Group'], ['SVGVisualElement', 'Circle'], ['SVGVisualElement', 'Hi']]);
  const a = node(r.createdNodes[0].id), b = node(write(html).createdNodes[0].id);
  assert.equal(a.type, 'svg');
  assert.doesNotMatch(a.svg.attrs, /fill|stroke/, 'the root keeps no paint');
  const inner = svgInner(a);
  assert.match(inner, /linearGradient id="(_[a-z0-9]{6}\d+)"[\s\S]*url\(#\1\)/);
  assert.notEqual(inner.match(/id="(\w+)"/)[1], svgInner(b).match(/id="(\w+)"/)[1]);
  const [path, group] = a.children;
  assert.deepEqual(path.attrs.map(([k]) => k), ['d', 'fill', 'stroke']);
  assert.deepEqual([group.attrs, group.styles, group.children[0].attrs.slice(-2)], [[], { opacity: '0.5' }, [['fill', '#0000FF'], ['stroke', '#111111']]]);
  assert.equal(a.styles.width, '28px');
  assert.equal(a.styles.flexShrink, '0');
});

test('SVG elements: paint set through styles becomes attributes; they stay inside their SVG', () => {
  const { file, write, node } = setup();
  const svg = node(write('<svg width="10" height="10"><circle cx="5" cy="5" r="4"/><rect width="2" height="2"/></svg>').createdNodes[0].id);
  const [circle, rect] = svg.children.map(c => c.id);
  mutate(file, 'update_styles', { updates: [{ nodeIds: [circle], styles: { fill: 'red', stroke: 'green', opacity: '0.3' } }] });
  assert.deepEqual([node(circle).attrs.slice(-2), node(circle).styles], [[['fill', '#FF0000'], ['stroke', '#008000']], { opacity: '0.3' }]);
  mutate(file, 'move_nodes', { moves: [{ nodeId: rect, before: circle }] });
  assert.deepEqual(node(svg.id).children.map(c => c.id), [rect, circle]);
  assert.throws(() => mutate(file, 'move_nodes', { moves: [{ nodeId: circle, parentId: find(file, svg.id).artboard.id }] }), /within an SVG/);
  mutate(file, 'delete_nodes', { nodeIds: [rect] });
  assert.equal(node(svg.id).children.length, 1);
});

test('images become rectangles with a background image; unsafe sources are rejected', () => {
  const { write, node } = setup();
  const r = write('<img src="https://example.com/a.jpg" style="width:60px;height:40px;object-fit:cover"><img src="javascript:alert(1)">');
  const img = node(r.createdNodes[0].id);
  assert.equal(img.type, 'rectangle');
  assert.equal(img.name, 'a');
  assert.equal(img.styles.backgroundImage, 'url(https://example.com/a.jpg)');
  assert.equal(img.styles.backgroundSize, 'cover');
  assert.equal(r.createdNodes.length, 1);
  assert.ok(r.warnings.some(w => /img/.test(w)));
});

test('scripts, handlers and javascript urls never survive', () => {
  const { write, file } = setup();
  write('<script>alert(1)</script><div onclick="alert(1)" style="color:red">x</div><svg><script>alert(1)</script><a href="javascript:alert(1)"><path d="M0 0"/></a></svg>');
  const html = [...walk(file)].map(e => renderNode(e.node)).join('');
  assert.doesNotMatch(html, /script|onclick|javascript/i);
  assert.throws(() => normalizeStyles({ background: 'url(javascript:alert(1))' }), /Unsafe|url/);
});

test('style normalization: uppercase hex, oklab gradients, rotation and translation', () => {
  assert.deepEqual(normalizeStyles({ color: '#0f0', 'background-color': '#abcdef' }), { color: '#00FF00', backgroundColor: '#ABCDEF' });
  assert.equal(normalizeStyles({ backgroundImage: 'linear-gradient(90deg,#fff,#000)' }).backgroundImage, 'linear-gradient(in oklab 90deg, oklab(100% 0 0) 0%, oklab(0% 0 0) 100%)');
  assert.deepEqual(normalizeStyles({ transform: 'rotate(20deg)' }), { rotate: '20deg', transformOrigin: '50% 50%' });
  assert.deepEqual(normalizeStyles({ position: 'absolute', transform: 'rotate(20deg)' }), { position: 'absolute', rotate: '20deg', transformOrigin: '0% 0%' });
  assert.deepEqual(normalizeStyles({ transform: 'translate(5px, 6px) rotate(0.5turn) scale(2)' }), { translate: '5px 6px', rotate: '180deg', transformOrigin: '50% 50%' });
  assert.deepEqual(normalizeStyles({ transform: 'translateY(-50%)' }), { translate: '0px -50%' });
  assert.deepEqual(normalizeStyles({ inset: '2px 3px', gap: '4px 8px' }), { top: '2px', right: '3px', bottom: '2px', left: '3px', rowGap: '4px', columnGap: '8px' });
  assert.deepEqual(normalizeStyles({ border: '1.5px solid #3DA9C9' }), { borderWidth: '1.5px', borderStyle: 'solid', borderColor: '#3DA9C9' });
  assert.deepEqual(normalizeStyles({ width: 12, opacity: 0.5 }), { width: '12px', opacity: '0.5' });
});

test('declaration parser keeps semicolons inside url() and quotes', () => {
  assert.deepEqual(parseDeclarations('background:url(data:image/png;base64,AA==);font-family:"A;B", serif'), [['background', 'url(data:image/png;base64,AA==)'], ['font-family', '"A;B", serif']]);
});

test('font stack adds the system fallback', () => {
  assert.equal(fontStack('Inter'), '"Inter", system-ui, sans-serif');
  assert.equal(fontStack('system-ui, sans-serif'), 'system-ui, sans-serif');
});

test('x-sheet-clone copies a subtree with new ids and style overrides', () => {
  const { write, node } = setup();
  const src = write('<div layer-name="Card" style="display:flex;padding:8px"><div>Hi</div></div>').createdNodes[0].id;
  const copy = node(write(`<x-sheet-clone node-id="${src}" style="padding:20px"/>`).createdNodes[0].id);
  assert.equal(copy.name, 'Card');
  assert.equal(copy.styles.padding, '20px');
  assert.notEqual(copy.children[0].id, node(src).children[0].id);
});

test('update_styles reports typography on frames as ignored', () => {
  const { file, write } = setup();
  const id = write('<div style="display:flex"><div>t</div></div>').createdNodes[0].id;
  const r = mutate(file, 'update_styles', { updates: [{ nodeIds: [id], styles: { fontSize: '20px', gap: '4px' } }] });
  assert.deepEqual(r.updates[0].ignoredStyles, ['fontSize']);
  assert.equal(find(file, id).node.styles.gap, '4px');
});

test('move rejects cycles; duplicate returns a descendant id map', () => {
  const { file, write } = setup();
  const r = write('<div style="display:flex"><div style="display:flex"><div>x</div></div></div>');
  const [outer, inner, text] = r.createdNodes.map(n => n.id);
  assert.throws(() => mutate(file, 'move_nodes', { moves: [{ nodeId: outer, parentId: inner }] }), /inside itself/);
  const d = mutate(file, 'duplicate_nodes', { nodes: [{ id: outer }] });
  assert.ok(d.duplicatedNodes[0].descendantIdMap[text]);
  assert.equal(new Set([...walk(file)].map(e => e.node.id)).size, [...walk(file)].length);
});

test('group and ungroup keep order and parentage', () => {
  const { file, write, id } = setup();
  const r = write('<div>a</div><div>b</div><div>c</div>');
  const [a, b, c] = r.createdNodes.map(n => n.id);
  const g = mutate(file, 'group_nodes', { nodeIds: [b, a] });
  assert.deepEqual(find(file, g.id).node.children.map(n => n.id), [a, b]);
  assert.deepEqual(find(file, id).node.children.map(n => n.id), [g.id, c]);
  mutate(file, 'ungroup_nodes', { nodeIds: [g.id] });
  assert.deepEqual(find(file, id).node.children.map(n => n.id), [a, b, c]);
});

test('renaming a token rewrites var() references', () => {
  const { file, id } = setup();
  mutate(file, 'create_tokens', { tokens: [{ name: '--color-a', type: 'color', value: '#fff' }] });
  mutate(file, 'update_styles', { updates: [{ nodeIds: [id], styles: { backgroundColor: 'var(--color-a)' } }] });
  mutate(file, 'set_tokens', { tokens: [{ name: '--color-a', newName: '--color-bg' }] });
  assert.equal(find(file, id).node.styles.backgroundColor, 'var(--color-bg)');
});

test('JSX export: inline styles and Tailwind with arbitrary values', () => {
  const { write, node } = setup();
  const n = node(write('<div style="display:flex;gap:12px;padding:8px;background:#FFFFFF"><div style="font-family:Inter;font-size:14px">Hi {there}</div></div>').createdNodes[0].id);
  const inline = toJSX(n, { format: 'inline-styles' });
  assert.match(inline, /gap: '12px'/);
  assert.match(inline, /\n        Hi \{there\}\n/); // text is written verbatim
  const tw = toJSX(n);
  assert.match(tw, /className="\[font-synthesis:none\] wrap-anywhere flex p-2 gap-3 bg-white antialiased"/);
  assert.match(tw, /font-\['Inter',system-ui,sans-serif\] text-black text-sm\/4\.5/);
});

test('render adds hug markers only to content-sized text', () => {
  const { write, node } = setup();
  const row = node(write('<div style="display:flex"><div>hug</div><div style="flex-grow:1">fill</div></div>').createdNodes[0].id);
  const html = renderNode(row);
  assert.equal((html.match(/data-hug/g) || []).length, 1);
});

test('inline JSX export matches the reference byte for byte (LocalCan sidebar)', async () => {
  const fs = await import('node:fs');
  const { artboard, ops } = await import('../bench/localcan-hero.mjs');
  const file = newFile('bench');
  const ids = { root: mutate(file, 'create_artboard', { name: artboard.name, styles: artboard.styles }).id };
  for (const [k, p, html] of ops) ids[k] = mutate(file, 'write_html', { targetNodeId: ids[p], mode: 'insert-children', html }, { parse }).createdNodes[0].id;
  const expected = fs.readFileSync(new URL('./fixtures/reference/sidebar.inline-styles.jsx', import.meta.url), 'utf8').trim();
  assert.equal(toJSX(find(file, ids.sidebar).node, { format: 'inline-styles' }), expected);
});

test('JSX root rules: absolute root with text and an absolute child', async () => {
  const { importHTML } = await import('../src/core/html-import.mjs');
  const { parseHTML } = await import('linkedom');
  const { toJSX } = await import('../src/core/jsx.mjs');
  const body = parseHTML('<!doctype html><html><body><div layer-name="RootProbe" style="position:absolute;left:10px;top:12px;z-index:3;display:flex;padding:4px;background:#00FF00"><div style="font-size:12px;color:#000">Hi</div><div style="width:6px;height:6px;background:#000;position:absolute;right:2px;bottom:3px"></div></div></body></html>').document.body;
  let n = 0;
  const [node] = importHTML(body, { newId: () => `${n++}-0` });
  assert.equal(toJSX(node, { format: 'inline-styles' }), `(
    <div style={{ backgroundColor: '#00FF00', boxSizing: 'border-box', display: 'flex', fontSynthesis: 'none', MozOsxFontSmoothing: 'grayscale', overflowWrap: 'anywhere', padding: '4px', position: 'relative', WebkitFontSmoothing: 'antialiased' }}>
      <div style={{ boxSizing: 'border-box', color: '#000000', fontFamily: 'system-ui, sans-serif', fontSize: '12px', lineHeight: '16px' }}>
        Hi
      </div>
      <div style={{ backgroundColor: '#000000', bottom: '3px', boxSizing: 'border-box', height: '6px', position: 'absolute', right: '2px', width: '6px' }} />
    </div>
  )`);
});

test('animation shorthand leaves three reset longhands; transitions are dropped', async () => {
  const { normalizeStyles } = await import('../src/core/css.mjs');
  assert.deepEqual(normalizeStyles({ animation: 'spin 2s linear infinite', transition: 'opacity 200ms', backgroundColor: '#f00' }), { animationRangeEnd: 'normal', animationRangeStart: 'normal', animationTimeline: 'auto', backgroundColor: '#FF0000' });
});

test('gradients are rewritten into canonical oklab form', async () => {
  const { normalizeBackgroundImage, chromiumOklab } = await import('../src/core/gradient.mjs');
  // Chromium's conversions (captured with getComputedStyle 'oklab(from #… l a b)'); the server fills these live.
  for (const [k, v] of Object.entries({ '00FF00': [0.866435, -0.23384, 0.179502], '0000FF': [0.451981, -0.0324624, -0.311523], 'FF0000': [0.627966, 0.22488, 0.125859], '008000': [0.519749, -0.140274, 0.107678], '123456': [0.319161, -0.0233746, -0.0685691], 'ABCDEF': [0.83497, -0.0219596, -0.0559695], 'CBA135': [0.728954, 0.00767401, 0.13034], '808080': [0.599867, 0.0000273287, 0.0000119805], '1A1A1A': [0.217785, 0.00000996143, 0.00000435114], 'FFFFFF': [0.999994, 0.0000455678, 0.0000200868], '000000': [0, 0, 0] })) chromiumOklab.set(k, v);
  const cases = [
    ['linear-gradient(#FF0000, #0000FF)', 'linear-gradient(in oklab 180deg, oklab(62.8% 0.225 0.126) 0%, oklab(45.2% -0.032 -0.312) 100%)'],
    ['linear-gradient(to right, rgba(255,255,255,0.5) 10%, hsl(120 100% 25%) 60%, #CBA135)', 'linear-gradient(in oklab 90deg, oklab(100% 0 0 / 50%) 10%, oklab(52% -0.140 0.108) 60%, oklab(72.9% 0.008 0.130) 100%)'],
    ['radial-gradient(circle at 50% 40%, #FFFFFF 0%, transparent 70%)', 'radial-gradient(circle farthest-corner at 50% 40% in oklab, oklab(100% 0 0) 0%, oklab(0% 0 0 / 0%) 70%)'],
    ['radial-gradient(#123456, #ABCDEF)', 'radial-gradient(circle farthest-corner at 50% 50% in oklab, oklab(31.9% -0.023 -0.069) 0%, oklab(83.5% -0.022 -0.056) 100%)'],
    ['linear-gradient(45deg, var(--x, #000) 0%, red 100%), linear-gradient(to bottom right, #00000080, #FFF0)', 'linear-gradient(in oklab 45deg, oklab(0% 0 0) 0%, oklab(62.8% 0.225 0.126) 100%), linear-gradient(in oklab 135deg, oklab(0% 0 0 / 50.2%) 0%, oklab(100% 0 0 / 0%) 100%)'],
    ['conic-gradient(from 90deg at 30% 30%, #F00, #0F0, #00F)', 'conic-gradient(in oklab from 90deg at 30% 30.000000000000004%, oklab(62.8% 0.225 0.126) 0%, oklab(86.6% -0.234 0.180) 50%, oklab(45.2% -0.032 -0.312) 100%)'],
    ['radial-gradient(ellipse 40px 20px at top left, #808080, #1A1A1A)', 'radial-gradient(circle farthest-corner at 50% 50% in oklab, oklab(60% 0 0) 0%, oklab(21.8% 0 0) 100%)'],
    ['linear-gradient(in oklab 180deg, var(--color-gold), var(--color-gold))', 'linear-gradient(in oklab 180deg, var(--color-gold), var(--color-gold))'],
  ];
  for (const [input, expected] of cases) assert.equal(normalizeBackgroundImage(input).backgroundImage, expected, input);
  assert.deepEqual(normalizeBackgroundImage('linear-gradient(0.25turn, oklch(70% 0.1 200), color-mix(in srgb, #FF0000 50%, #0000FF))'), { backgroundColor: '#40B1B7' });
  assert.deepEqual(normalizeBackgroundImage('repeating-linear-gradient(45deg, #000 0 2px, transparent 2px 6px)'), {});
});

test('background shorthand splits into longhands', () => {
  assert.deepEqual(normalizeStyles({ background: 'url(https://x/y/80) center/cover no-repeat #112233' }), { backgroundColor: '#112233', backgroundImage: 'url(https://x/y/80)', backgroundPosition: '50%', backgroundSize: 'cover' });
  assert.deepEqual(normalizeStyles({ background: 'url(https://x/11/80) left top / 50% auto repeat-x' }), { backgroundImage: 'url(https://x/11/80)', backgroundPosition: 'left top', backgroundSize: '50%', backgroundRepeat: 'repeat-x' });
});

test('inline JSX export matches the reference byte for byte (designeer left rail: SVG paint defaults)', async () => {
  const { importHTML } = await import('../src/core/html-import.mjs');
  const { parseHTML } = await import('linkedom');
  const { toJSX } = await import('../src/core/jsx.mjs');
  const fs = await import('node:fs/promises');
  let d = ''; for (let y = 0; y <= 1020; y += 7) d += `M0 ${y + 17}L17 ${y}`;
  const html = `<div layer-name="Left rail" style="width:19px;flex-shrink:0;overflow:clip;border-left:1px solid #242424;border-right:1px solid #242424"><svg width="17" height="1000" viewBox="0 0 17 1000"><path d="${d}" stroke="#2B2B2B" stroke-width="1"/></svg></div>`;
  let n = 0;
  const [node] = importHTML(parseHTML(`<!doctype html><html><body>${html}</body></html>`).document.body, { newId: () => `${n++}-0`, parentStyles: { display: 'flex', flexDirection: 'row' } });
  assert.equal(toJSX(node, { format: 'inline-styles' }), await fs.readFile(new URL('./fixtures/reference/left-rail.inline-styles.jsx', import.meta.url), 'utf8'));
});

// Whole benchmark boards, built from their HTML ops, against reference exports.
// Allowed differences: random SVG gradient ids, two reformatted path numbers, and (Tailwind) class order.
for (const [design, fixture, maxInline, maxTailwind] of [['localcan-hero', 'localcan', 5, 40], ['designeer', 'designeer', 6, 30]]) {
  test(`benchmark board ${fixture}: get_jsx matches the reference line for line`, async () => {
    const fs = await import('node:fs/promises');
    const { artboard, ops } = await import(`../bench/${design}.mjs`);
    const file = newFile('bench');
    const board = mutate(file, 'create_artboard', { name: artboard.name, styles: artboard.styles });
    const ids = { root: board.id };
    for (const [key, parent, html] of ops) ids[key] = mutate(file, 'write_html', { targetNodeId: ids[parent], mode: 'insert-children', html }, { parse }).createdNodes[0].id;
    mutate(file, 'update_styles', { updates: [{ nodeIds: [board.id], styles: { height: 'fit-content' } }] });
    const root = find(file, board.id).node;
    for (const [format, max] of [['inline-styles', maxInline], ['tailwind', maxTailwind]]) {
      const reference = (await fs.readFile(new URL(`./fixtures/reference/${fixture}.${format}.jsx`, import.meta.url), 'utf8')).split('\n');
      const sheet = toJSX(root, { format }).split('\n');
      assert.equal(sheet.length, reference.length, `${format}: line count`);
      const differing = reference.filter((l, i) => l !== sheet[i]).length;
      assert.ok(differing <= max, `${format}: ${differing} lines differ from the reference (allowed ${max})`);
    }
  });
}

test('font stacks keep their own generic fallback; bare names fall back to system-ui', () => {
  assert.equal(fontStack('Inter'), '"Inter", system-ui, sans-serif');
  assert.equal(fontStack('Georgia, "Times New Roman", serif'), 'Georgia, "Times New Roman", serif');
  assert.equal(fontStack('sans-serif'), 'sans-serif');
  assert.equal(fontStack('system-ui, sans-serif'), 'system-ui, sans-serif');
  assert.equal(fontStack(''), 'system-ui, sans-serif');
});

test('add_fonts stores web fonts once each and renders them as @font-face', async () => {
  const { fontFaceCSS } = await import('../src/core/render.mjs');
  const file = newFile('t');
  const face = { family: 'Brand Sans', url: 'http://127.0.0.1:4317/file-assets/X/abc.woff2', weight: '300 700', style: 'normal', unicodeRange: 'U+0000-00FF' };
  assert.deepEqual(mutate(file, 'add_fonts', { fonts: [face, face, { family: 'No File' }] }), { added: 1, fonts: 1 });
  assert.equal(mutate(file, 'add_fonts', { fonts: [face] }).added, 0);
  assert.equal(fontFaceCSS(file.fonts), '@font-face{font-family:"Brand Sans";src:url("http://127.0.0.1:4317/file-assets/X/abc.woff2");font-weight:300 700;font-style:normal;font-display:block;unicode-range:U+0000-00FF}');
});

test('a copied web page imports as positioned layers with its flex rows kept', () => {
  const { write, node } = setup();
  const r = write(`<div data-sheet-page="Example" layer-name="Example" style="position:relative;width:400px;height:200px;background-color:rgb(255, 255, 255);overflow:hidden">
    <div layer-name="nav" style="position:absolute;left:0px;top:0px;width:400px;height:40px;display:flex;justify-content:space-between;align-items:center;padding:0px 16px 0px 16px">
      <div style="flex-shrink:0;width:60px;height:20px;color:rgb(17, 17, 17);font-family:'Helvetica Neue', Helvetica, sans-serif;font-size:16px;font-weight:700;line-height:20px;white-space:nowrap">Brand</div>
      <div style="flex-shrink:0;width:80px;height:32px;background-color:rgb(17, 17, 17);border-radius:999px"></div>
    </div>
  </div>`);
  const nav = node(r.createdNodes.find(n => n.name === 'nav').id);
  assert.equal(nav.styles.position, 'absolute');
  assert.equal(nav.styles.display, 'flex');
  assert.equal(nav.styles.justifyContent, 'space-between');
  // Non-wrapping text with a set width: the width stays on a Frame around content-sized text.
  assert.deepEqual([nav.children[0].type, nav.children[0].styles.width], ['frame', '60px']);
  const brand = nav.children[0].children[0];
  assert.equal(brand.type, 'text');
  assert.equal(brand.text, 'Brand');
  assert.deepEqual([brand.styles.width, brand.styles.whiteSpace], ['max-content', 'pre']);
  assert.equal(brand.styles.fontFamily.split(',')[0].replace(/["']/g, ''), 'Helvetica Neue');
});

test('text written into an artboard takes none of its styles: each Text is complete', () => {
  const { write, node } = setup({ color: '#202820', fontFamily: 'Inter' });
  const r = write('<div style="font-size:34px;font-weight:700">Notes</div>');
  const t = node(r.createdNodes[0].id);
  assert.equal(t.styles.color, '#000000');
  assert.equal(t.styles.fontFamily, 'system-ui, sans-serif');
});

test('children of a flex row stay separate layers instead of one run of text', () => {
  const { write, node } = setup();
  const r = write('<div layer-name="Nav" style="display:flex;gap:40px"><span>Coffee</span><span style="color:#2F6F62">Subscriptions</span></div>');
  const nav = node(r.createdNodes[0].id);
  assert.equal(nav.type, 'frame');
  assert.deepEqual(nav.children.map(c => [c.type, c.text]), [['text', 'Coffee'], ['text', 'Subscriptions']]);
  assert.equal(nav.children[1].styles.color, '#2F6F62');
});

test('duplicating one layer several times in a call keeps the copies in order', () => {
  const { file, write, node } = setup();
  const row = write('<div style="display:flex"><div layer-name="A" style="width:10px;height:10px;background:#000"></div></div>');
  const a = row.createdNodes[1].id;
  const r = mutate(file, 'duplicate_nodes', { nodes: [{ id: a }, { id: a }] });
  assert.deepEqual(node(row.createdNodes[0].id).children.map(c => c.id), [a, ...r.duplicatedNodes.map(d => d.newId)]);
});

test('import layout rules: content-sized non-wrapping text, lone inline children, tables, placement', () => {
  const { write, node } = setup();
  const [col, row] = write('<div style="white-space:nowrap">A</div><div style="display:flex"><div style="white-space:nowrap">B</div></div>').createdNodes.map(n => node(n.id));
  assert.deepEqual([col.styles.width, col.styles.whiteSpace], ['max-content', 'pre']);
  assert.deepEqual([row.children[0].styles.width, row.children[0].styles.whiteSpace], ['max-content', 'pre-wrap'], 'an item of a flex row wraps');
  const lone = node(write('<div><span>alone</span></div>').createdNodes[0].id);
  assert.deepEqual([lone.type, lone.children[0].styles.display], ['frame', 'inline-block']);
  assert.equal(node(write('<div><span>a</span><span>b</span></div>').createdNodes[0].id).text, 'ab');
  const label = node(write('<div><label>Name</label></div>').createdNodes[0].id);
  assert.equal(label.children[0].styles.display, undefined, 'a label is not inline-block');
  const table = node(write('<table><tr><td>A</td><td>B</td></tr></table>').createdNodes[0].id);
  assert.deepEqual([table.children.length, table.children[0].children[0].children.map(c => c.text)], [1, ['A', 'B']], 'rows sit in a table body');
  const box = node(write('<div style="position:relative;width:20px;height:20px"><div style="position:absolute;left:0;top:0;margin:5px;width:4px;height:4px;background:red"></div></div>').createdNodes[0].id);
  assert.deepEqual([box.styles.position, box.children[0].styles.left, box.children[0].styles.marginLeft], ['relative', '5px', undefined]);
  assert.equal(node(write('<div style="position:relative;width:4px;height:4px;background:red"></div>').createdNodes[0].id).styles.position, undefined);
});

test('JSX: a root holding inline-level layers carries the 12px/16px line font', () => {
  const { write, node } = setup();
  const n = node(write('<div style="padding:1px"><div style="display:inline-block;width:10px;height:10px;background:red"></div></div>').createdNodes[0].id);
  assert.match(toJSX(n, { format: 'inline-styles' }), /fontSize: '12px', lineHeight: '16px', padding: '1px'/);
  assert.match(toJSX(n, { format: 'tailwind' }), /className="p-px text-xs\/4"/);
});

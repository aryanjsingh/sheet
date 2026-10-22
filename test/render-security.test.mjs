import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { renderDocument, renderNode, tokenCSS, fontFaceCSS } from '../src/core/render.mjs';
import { safeSvgMarkup } from '../src/core/svg.mjs';
import { validMessage } from '../cloud/protocol.mjs';

const board = children => ({ id: 'board', name: 'Board', type: 'artboard', styles: { width: '200px', height: '100px' }, children });
const file = node => ({ id: 'file', name: 'Security fixture', pages: [{ id: 'page', name: 'Page', children: [node] }], tokens: [], fonts: [] });
const vector = (svg = {}, children = []) => ({ id: 'vector', name: 'Vector', type: 'svg', styles: {}, svg, children });

function assertInert(document) {
  assert.equal(document.querySelectorAll('script, iframe, object, embed, foreignObject, style style, img, meta[http-equiv], base, animate, set').length, 0);
  for (const element of document.querySelectorAll('*')) for (const attribute of element.attributes) {
    assert.doesNotMatch(attribute.name, /^on/i);
    if (/^(?:xlink:)?href$/i.test(attribute.name)) assert.match(attribute.value, /^#/);
  }
}

test('raw synced SVG fields cannot inject active elements, handlers or navigation into the editor', () => {
  const node = board([vector({
    attrs: 'viewBox="0 0 200 100" onload="window.__probe=1" xmlns:xlink="http://evil.invalid"',
    defs: '<defs><linearGradient id="paint"><stop offset="0" stop-color="#F00" onload="window.__probe=1"/></linearGradient><script>window.__probe=1</script><foreignObject><iframe src="https://evil.invalid"></iframe></foreignObject></defs></svg><img src="x" onerror="window.__probe=1"><svg>',
  }, [
    { id: 'path', type: 'svg-element', tag: 'path', styles: {}, attrs: [['d', 'M0 0L20 20'], ['stroke', 'url(#paint)'], ['onclick', 'window.__probe=1'], ['href', 'javascript:window.__probe=1']] },
    { id: 'text', type: 'svg-element', tag: 'text', styles: {}, attrs: [], content: '<tspan onmouseover="window.__probe=1">Safe &amp; sound</tspan><script>window.__probe=1</script>' },
    { id: 'active', type: 'svg-element', tag: 'script', styles: {}, attrs: [], content: 'window.__probe=1' },
  ])]);
  const source = file(node);
  assert.equal(validMessage({ t: 'create', file: source }), true, 'the renderer protects files that bypass HTML import');
  const before = JSON.stringify(source);
  const document = parseHTML(`<html><body><main>${renderNode(node, { ids: true })}</main><aside id="editor">Editor</aside></body></html>`).document;
  assertInert(document);
  assert.equal(document.querySelector('linearGradient').getAttribute('id'), 'paint');
  assert.equal(document.querySelector('path').getAttribute('stroke'), 'url(#paint)');
  assert.equal(document.querySelector('tspan').textContent, 'Safe & sound');
  assert.equal(document.querySelector('#editor').parentElement.localName, 'body');
  assert.equal(JSON.stringify(source), before, 'rendering leaves the file unchanged');
});

test('SVG reconstruction handles malformed tags, attribute entities and HTML integration points', () => {
  const attacks = [
    '<a href="&#x6a;avascript:alert(1)" onfocus="alert(1)"><path d="M0 0"/></a>',
    '<title><image src="x" onerror="alert(1)"></title>',
    '<desc><svg><foreignObject><img src=x onerror=alert(1)></foreignObject></svg></desc>',
    '<path d="M0 0" /onload=alert(1)><animate attributeName="href" values="javascript:alert(1)"/></path>',
    '</svg><script>alert(1)</script><svg><use href="data:image/svg+xml,&lt;svg onload=alert(1)&gt;"/>',
    '<path style="fill:red;behavior:url(x);-moz-binding:url(x)"/>',
  ];
  for (const attack of attacks) {
    const clean = safeSvgMarkup(attack);
    const document = parseHTML(`<html><body><svg>${clean}</svg></body></html>`).document;
    assertInert(document);
    assert.doesNotMatch(clean, /javascript:|behavior:|-moz-binding:|\son\w+=/i);
  }
});

test('SVG gradients, clipping, filters, fragment references and text remain intact', () => {
  const source = '<defs><clipPath id="clip"><rect width="20" height="20" rx="3"/></clipPath><linearGradient id="gold" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#CBA135"/></linearGradient><filter id="shadow"><feGaussianBlur stdDeviation="2"/><feOffset dy="1"/></filter></defs><g clip-path="url(#clip)"><path d="M0 0h20v20z" fill="url(#gold)" filter="url(#shadow)"/><use href="#shape"/><text><tspan x="1">A &amp; B</tspan></text></g>';
  const document = parseHTML(`<svg>${safeSvgMarkup(source)}</svg>`).document;
  assert.equal(document.querySelector('clipPath').getAttribute('id'), 'clip');
  assert.equal(document.querySelector('linearGradient').getAttribute('gradientUnits'), 'userSpaceOnUse');
  assert.equal(document.querySelector('feGaussianBlur').getAttribute('stdDeviation'), '2');
  assert.equal(document.querySelector('path').getAttribute('filter'), 'url(#shadow)');
  assert.equal(document.querySelector('use').getAttribute('href'), '#shape');
  assert.equal(document.querySelector('tspan').textContent, 'A & B');
});

test('tokens and font descriptors cannot create rules or break out of a style element', () => {
  assert.equal(tokenCSS([
    { name: '--safe', value: 'var(--other, #FFF)' },
    { name: '--bad', value: 'red}</style><script>window.__probe=1</script><style>' },
    { name: '--selector', value: 'red}body{display:none' },
    { name: '--declaration', value: 'red;--other:blue' },
    { name: '--comment', value: 'red/*(*/}body{display:none}/*)*/' },
    { name: '--newline', value: "'bad\n}body{display:none}/*'" },
    { name: '--bad}body{', value: 'red' },
  ]), ':root{--safe:var(--other, #FFF)}');
  // The editor scopes each design's tokens to its own page layers.
  assert.equal(tokenCSS([{ name: '--brand', value: '#F00' }], '[data-tokens="A1"]'), '[data-tokens="A1"]{--brand:#F00}');
  const base = { family: 'Brand', url: 'https://example.invalid/font.woff2' };
  assert.equal(fontFaceCSS([{ ...base, weight: '400}body{display:none}' }]), '');
  assert.match(fontFaceCSS([{ ...base, family: 'Name\n"}body{display:none}' }]), /font-family:"Name\\a \\"}body\{display:none\}"/);
  const node = board([]), source = file(node);
  source.tokens = [{ name: '--bad', value: 'red}</style><script>window.__probe=1</script><style>' }];
  const html = renderDocument(source, node, { fontCSS: '/* </STYLE><script>window.__probe=1</script><style> */', background: '</style><iframe src="x">' });
  const document = parseHTML(html).document;
  assert.equal(document.querySelectorAll('style').length, 1);
  assertInert(document);
  assert.match(html, /\\3c \/STYLE>/);
});

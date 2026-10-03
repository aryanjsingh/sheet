// One icon for the local loader and standalone releases.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const iconSVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3C3C3C"/><stop offset="1" stop-color="#1E1E1E"/></linearGradient>
    <linearGradient id="sheet" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F7F7F7"/><stop offset="1" stop-color="#E2E2E2"/></linearGradient>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="18" stdDeviation="22" flood-color="#000" flood-opacity="0.45"/></filter>
  </defs>
  <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)"/>
  <rect x="101" y="101" width="822" height="822" rx="184" fill="none" stroke="#FFFFFF" stroke-opacity="0.08" stroke-width="2"/>
  <g filter="url(#shadow)">
    <path d="M330 250h270l150 150v334a40 40 0 0 1-40 40H330a40 40 0 0 1-40-40V290a40 40 0 0 1 40-40Z" fill="url(#sheet)"/>
    <path d="M600 250v110a40 40 0 0 0 40 40h110Z" fill="#B8B8B8"/>
  </g>
  <rect x="360" y="470" width="220" height="30" rx="15" fill="#2A2A2A"/>
  <rect x="360" y="535" width="300" height="22" rx="11" fill="#9A9A9A"/>
  <rect x="360" y="585" width="260" height="22" rx="11" fill="#9A9A9A"/>
  <rect x="360" y="635" width="170" height="22" rx="11" fill="#9A9A9A"/>
</svg>`;

// ICO entries may store PNGs directly; 0 in the size byte means 256 pixels.
export function pngICO(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  for (const [i, { size, png }] of images.entries()) {
    if (![16, 32, 48, 256].includes(size)) throw Error('Unsupported icon size');
    const entry = 6 + i * 16;
    header[entry] = header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  }
  return Buffer.concat([header, ...images.map(i => i.png)]);
}

export async function createIcon(build, platform, chromium) {
  await fs.mkdir(build, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 1024 } });
    await page.setContent(`<body style="margin:0;background:transparent">${iconSVG}</body>`);
    if (platform === 'win32') {
      const images = [];
      for (const size of [16, 32, 48, 256]) {
        await page.setViewportSize({ width: size, height: size });
        await page.evaluate(size => { const svg = document.querySelector('svg'); svg.style.width = svg.style.height = `${size}px`; }, size);
        images.push({ size, png: await page.screenshot({ omitBackground: true }) });
      }
      const icon = path.join(build, 'Sheet.ico');
      await fs.writeFile(icon, pngICO(images));
      return icon;
    }
    const png = path.join(build, 'icon-1024.png');
    await page.screenshot({ path: png, omitBackground: true });
    const iconset = path.join(build, 'Sheet.iconset');
    await fs.mkdir(iconset, { recursive: true });
    for (const size of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
      const px = size * scale;
      execFileSync('sips', ['-z', String(px), String(px), png, '--out', path.join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`)], { stdio: 'ignore' });
    }
    const icon = path.join(build, 'Sheet.icns');
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', icon]);
    return icon;
  } finally { await browser.close(); }
}

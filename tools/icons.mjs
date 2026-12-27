// Draws every icon size from apps/web/public/icon.svg. Run again after changing the drawing.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const out = (p) => fileURLToPath(new URL(`../apps/web/public/${p}`, import.meta.url));
const svg = readFileSync(out('icon.svg'), 'utf8');
// iOS rounds the corners itself and shows transparent ones black.
const square = svg.replace(/ rx="14"/, '');
// macOS menu bar icons are black shapes on nothing.
const template = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22"><path d="M2 4.5h12v8.5H2zM5.5 15h5M16 8h4v8h-4z" fill="none" stroke="#000" stroke-width="1.5" stroke-linejoin="round"/></svg>`;

const browser = await chromium.launch();
const page = await browser.newPage();
const draw = async (source, size, name) => {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${source}`);
  writeFileSync(out(name), await page.screenshot({ omitBackground: true }));
};
await draw(square, 180, 'icon-180.png');
await draw(svg, 192, 'icon-192.png');
await draw(svg, 512, 'icon-512.png');
await draw(svg, 1024, 'icon-1024.png');
await draw(svg, 32, 'icon-32.png');
await draw(template, 22, 'trayTemplate.png');
await draw(template, 44, 'trayTemplate@2x.png');
await browser.close();

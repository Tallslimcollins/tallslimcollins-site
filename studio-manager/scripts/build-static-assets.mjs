import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const admin = fs.readFileSync(path.join(REPO_ROOT, 'studio-manager', 'public', 'admin.html'), 'utf8');
const widget = fs.readFileSync(path.join(REPO_ROOT, 'studio-manager', 'public', 'tsc-wall-art-widget.js'), 'utf8');
const rawWallArt = fs.readFileSync(path.join(REPO_ROOT, 'custom-wall-art.html'), 'utf8');
const stagedWallArt = rawWallArt
  .replace(/(src|href)="assets\//g, '$1="https://tallslimcollins.com/assets/')
  .replace("url('assets/", "url('https://tallslimcollins.com/assets/");

const out = [
  '// Auto-generated Web-Standard static assets for Cloudflare Worker',
  `export const ADMIN_HTML = ${JSON.stringify(admin)};`,
  `export const WIDGET_JS = ${JSON.stringify(widget)};`,
  `export const STOREFRONT_STAGING_HTML = ${JSON.stringify(stagedWallArt)};`,
  ''
].join('\n');

fs.writeFileSync(path.join(REPO_ROOT, 'studio-manager', 'src', 'static-assets.mjs'), out, 'utf8');
console.log('Generated studio-manager/src/static-assets.mjs');

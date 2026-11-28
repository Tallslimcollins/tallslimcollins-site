import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, seedFromCsv } from './db.mjs';
import { createD1DatabaseAdapter, createR2BucketAdapter } from './d1-r2-adapter.mjs';
import { createWorkerHandler, validateImageUploadBytes } from './worker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

export function validateImageUpload({ filename, mimeType, buffer, maxBytes = 8 * 1024 * 1024 }) {
  return validateImageUploadBytes({ filename, mimeType, bytes: buffer, maxBytes });
}

function readRawBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createStudioManagerApp({
  dbPath = path.join(REPO_ROOT, 'studio-manager', 'data', 'studio-manager.sqlite'),
  seedCsvPath = path.join(REPO_ROOT, 'docs', 'TSC_Studio_Inventory_Seed.csv'),
  r2RootDir = path.join(REPO_ROOT, 'studio-manager', 'data', 'r2_bucket'),
  adminPassword = process.env.TSC_ADMIN_PASSWORD ?? `tsc_test_admin_${crypto.randomBytes(12).toString('hex')}`,
  webhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? 'whsec_test_local_secret',
  stripeSecretKey = process.env.STRIPE_SECRET_KEY ?? '',
  allowLocalStripeMock = process.env.TSC_ALLOW_LOCAL_STRIPE_MOCK ?? 'true',
  notificationTransport = null,
  taxRateBps = Number(process.env.TSC_MEMPHIS_TAX_RATE_BPS ?? 975),
  stripeAdapter = null,
  baseUrl = 'http://localhost:8787'
} = {}) {
  fs.mkdirSync(r2RootDir, { recursive: true });

  const db = openDatabase(dbPath);
  if (fs.existsSync(seedCsvPath)) {
    seedFromCsv(db, seedCsvPath);
  }

  const d1 = createD1DatabaseAdapter(db);
  const r2 = createR2BucketAdapter(r2RootDir);
  const worker = createWorkerHandler();

  const workerEnv = {
    DB: d1,
    MEDIA_BUCKET: r2,
    TSC_ADMIN_PASSWORD: adminPassword,
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_SECRET_KEY: stripeSecretKey,
    TSC_ALLOW_LOCAL_STRIPE_MOCK: String(allowLocalStripeMock),
    TSC_MEMPHIS_TAX_RATE_BPS: String(taxRateBps),
    TSC_OWNER_ALERT_EMAIL: 'info@tallslimcollins.com',
    ...(notificationTransport ? { NOTIFICATION_TRANSPORT: notificationTransport } : {}),
    ...(stripeAdapter ? { STRIPE_ADAPTER: stripeAdapter } : {})
  };

  const server = http.createServer(async (req, res) => {
    try {
      const actualHost = req.headers.host ? `http://${req.headers.host}` : baseUrl;
      const fullUrl = new URL(req.url, actualHost);
      const pathname = fullUrl.pathname;

      const hasBody = !['GET', 'HEAD'].includes(req.method);
      const rawBody = hasBody ? await readRawBody(req) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else if (v !== undefined) headers.set(k, String(v));
      }

      const webReq = new Request(fullUrl.toString(), {
        method: req.method,
        headers,
        body: hasBody ? rawBody : undefined
      });

      const workerResp = await worker.fetch(webReq, workerEnv);
      const isWorkerUnmatched =
        workerResp && workerResp.status === 404 && workerResp.headers.get('x-worker-unmatched') === '1';

      if (workerResp && !isWorkerUnmatched) {
        const respHeaders = {};
        workerResp.headers.forEach((val, key) => {
          respHeaders[key] = val;
        });
        const ab = await workerResp.arrayBuffer();
        res.writeHead(workerResp.status, respHeaders);
        return res.end(Buffer.from(ab));
      }

      // Local static file fallback for repository root assets/pages during local staging preview
      if (req.method === 'GET') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(REPO_ROOT, relPath);
        if (resolved.startsWith(REPO_ROOT) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const base = path.basename(resolved);
          if (base.startsWith('.env') || base === 'PRINTIFY_KEY.txt' || base === 'THREADLESS_TERMINATION_EMAIL.txt') {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden' }));
          }
          const ext = path.extname(resolved).toLowerCase();
          const mimeMap = {
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8',
            '.webp': 'image/webp',
            '.png': 'image/png',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.svg': 'image/svg+xml'
          };
          res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
          return res.end(fs.readFileSync(resolved));
        }
      }

      if (workerResp) {
        const respHeaders = {};
        workerResp.headers.forEach((val, key) => {
          respHeaders[key] = val;
        });
        const ab = await workerResp.arrayBuffer();
        res.writeHead(workerResp.status, respHeaders);
        return res.end(Buffer.from(ab));
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Endpoint not found.' }));
    } catch (err) {
      res.writeHead(err.statusCode || 500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message || 'Server error.' }));
    }
  });

  return {
    db,
    d1,
    r2,
    worker,
    workerEnv,
    server,
    adminPassword,
    webhookSecret,
    taxRateBps
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const port = Number(process.env.PORT || 8787);
  const app = createStudioManagerApp({ baseUrl: `http://localhost:${port}` });
  app.server.listen(port, () => {
    console.log(`TSC Studio Manager Phase 1 (Hardened Milestone A3 · TEST MODE) listening on http://localhost:${port}`);
    console.log(`- Storefront Integration: http://localhost:${port}/custom-wall-art.html`);
    console.log(`- Private Studio Manager Admin: http://localhost:${port}/admin`);
  });
}

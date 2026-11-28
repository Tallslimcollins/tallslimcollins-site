import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, seedFromCsv, calculateBasketPricing, logAudit } from './db.mjs';
import {
  createStripeAdapter,
  verifyStripeWebhookSignature,
  reserveAndCreateCheckoutSession,
  processStripeWebhookEvent,
  reconcileStaleReservations,
  recordExternalManualSale,
  refundOrderAndOptionallyRestock
} from './checkout-service.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Validate uploaded image binary by magic bytes and size limit.
 * Rejects SVG, HTML, scripts, executables, and oversized buffers.
 */
export function validateImageUpload({ filename, mimeType, buffer, maxBytes = 8 * 1024 * 1024 }) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw Object.assign(new Error('Invalid or empty image file.'), { statusCode: 400, code: 'INVALID_UPLOAD' });
  }
  if (buffer.length > maxBytes) {
    throw Object.assign(new Error('Image exceeds maximum allowed size (8 MB).'), { statusCode: 413, code: 'UPLOAD_TOO_LARGE' });
  }
  const ext = path.extname(String(filename || '')).toLowerCase();
  const allowedExts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
  const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);

  if (!allowedExts.has(ext) || (mimeType && !allowedMimes.has(String(mimeType).toLowerCase()))) {
    throw Object.assign(new Error('Only .webp, .jpg, .jpeg, and .png photos are permitted.'), {
      statusCode: 400,
      code: 'DISALLOWED_FILE_TYPE'
    });
  }

  // Magic-byte verification
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  const isWebp =
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';

  if (!isJpeg && !isPng && !isWebp) {
    throw Object.assign(new Error('File magic bytes do not match a valid JPEG, PNG, or WebP image.'), {
      statusCode: 400,
      code: 'MALICIOUS_OR_CORRUPT_IMAGE'
    });
  }

  // Scan initial bytes for embedded script/HTML tags
  const headText = buffer.subarray(0, Math.min(512, buffer.length)).toString('utf8').toLowerCase();
  if (headText.includes('<script') || headText.includes('<!doctype html') || headText.includes('<svg')) {
    throw Object.assign(new Error('Embedded script or markup rejected.'), { statusCode: 400, code: 'MALICIOUS_PAYLOAD' });
  }

  return { ext, isJpeg, isPng, isWebp };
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

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...extraHeaders
  });
  res.end(body);
}

function toCsvRow(values) {
  return values
    .map(v => {
      const s = v === null || v === undefined ? '' : String(v);
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(',');
}

export function createStudioManagerApp({
  dbPath = path.join(REPO_ROOT, 'studio-manager', 'data', 'studio-manager.sqlite'),
  seedCsvPath = path.join(REPO_ROOT, 'docs', 'TSC_Studio_Inventory_Seed.csv'),
  uploadDir = path.join(REPO_ROOT, 'studio-manager', 'data', 'uploads'),
  privateUploadDir = path.join(REPO_ROOT, 'studio-manager', 'data', 'private_uploads'),
  backupDir = path.join(REPO_ROOT, 'studio-manager', 'data', 'backups'),
  adminPassword = process.env.TSC_ADMIN_PASSWORD || '',
  webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_test_local_secret',
  taxRateBps = Number(process.env.TSC_MEMPHIS_TAX_RATE_BPS ?? 975), // 9.75% Memphis/Shelby County TN default test rate
  stripeAdapter = null,
  baseUrl = 'http://localhost:8787'
} = {}) {
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(privateUploadDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const db = openDatabase(dbPath);
  if (fs.existsSync(seedCsvPath)) {
    seedFromCsv(db, seedCsvPath);
  }

  const effectiveAdminPassword = adminPassword || `tsc_test_admin_${crypto.randomBytes(12).toString('hex')}`;
  const sessionSecret = crypto.createHash('sha256').update(effectiveAdminPassword + ':session_key').digest();
  const stripe = stripeAdapter || createStripeAdapter({ baseUrl });

  function createAdminToken() {
    const exp = Date.now() + 12 * 60 * 60 * 1000;
    const payload = `admin.${exp}`;
    const sig = crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
    return `${payload}.${sig}`;
  }

  function verifyAdminAuth(req) {
    const authHeader = req.headers.authorization || '';
    let token = '';
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (req.headers.cookie) {
      const cookies = Object.fromEntries(
        req.headers.cookie.split(';').map(c => {
          const idx = c.indexOf('=');
          return idx > -1 ? [c.slice(0, idx).trim(), decodeURIComponent(c.slice(idx + 1).trim())] : [c.trim(), ''];
        })
      );
      token = cookies.tsc_admin_token || '';
    }
    if (!token) return false;
    // Allow direct password match in Bearer for CLI/testing or signed session token
    if (
      token.length === effectiveAdminPassword.length &&
      crypto.timingSafeEqual(Buffer.from(token), Buffer.from(effectiveAdminPassword))
    ) {
      return true;
    }
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [role, expStr, sig] = parts;
    if (role !== 'admin' || Number(expStr) < Date.now()) return false;
    const expectedSig = crypto.createHmac('sha256', sessionSecret).update(`${role}.${expStr}`).digest('hex');
    try {
      return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expectedSig, 'hex'));
    } catch {
      return false;
    }
  }

  function formatPublicArtwork(row) {
    return {
      sku: row.sku,
      title: row.title || row.descriptive_label,
      description: row.description,
      width_in: row.width_in,
      height_in: row.height_in,
      depth_in: row.depth_in,
      dimensions_display: `${row.width_in}" W × ${row.height_in}" H × ${row.depth_in}" D`,
      material: row.material,
      condition: row.condition,
      images: JSON.parse(row.image_refs_json || '[]'),
      price_cents: row.price_cents,
      prior_price_cents: row.prior_price_cents && row.prior_price_cents > row.price_cents ? row.prior_price_cents : null,
      pair_group: row.pair_group,
      pair_eligible: row.pair_group === 'SQUARE-2-FOR-100' && row.price_cents === 7500 && !row.prior_price_cents,
      stock_state: row.stock_state,
      available_to_buy: row.stock_state === 'available' && row.quantity === 1,
      schema_availability:
        row.stock_state === 'available' && row.quantity === 1
          ? 'https://schema.org/InStock'
          : 'https://schema.org/SoldOut',
      pickup_only_notice: 'Local Memphis pickup only · Pickup location and time arranged privately after payment confirmation.'
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, baseUrl);
      const pathname = urlObj.pathname;

      // 1. Stripe Webhook Endpoint (must verify raw request body!)
      if (req.method === 'POST' && pathname === '/api/webhooks/stripe') {
        const rawBody = await readRawBody(req);
        const sigHeader = req.headers['stripe-signature'];
        const event = verifyStripeWebhookSignature(rawBody, sigHeader, webhookSecret);
        const result = processStripeWebhookEvent(db, event);
        return sendJson(res, 200, { received: true, ...result });
      }

      // 2. Public Catalog Endpoint
      if (req.method === 'GET' && pathname === '/api/public/catalog') {
        const rows = db.prepare(`
          SELECT * FROM artworks
          WHERE published = 1 AND photo_verified = 1
          ORDER BY CASE WHEN sku = 'TSC-ORIG-001' THEN 0 ELSE 1 END, sku ASC
        `).all();
        const items = rows.map(formatPublicArtwork);
        return sendJson(res, 200, {
          status: 'ok',
          environment: 'test',
          tax_rate_bps: taxRateBps,
          pair_offer_rule: 'Any two eligible 16" × 16" stretched fabric pieces ($75 each) for $100 before tax.',
          pickup_notice: 'Local Memphis pickup only. Private pickup instructions are sent immediately after confirmed payment.',
          artworks: items
        });
      }

      // 3. Public Basket Quote Preview Endpoint (server-side pricing calculation)
      if (req.method === 'POST' && pathname === '/api/checkout/quote') {
        const raw = await readRawBody(req);
        const payload = JSON.parse(raw.toString('utf8') || '{}');
        const skus = Array.isArray(payload.skus) ? payload.skus : [];
        const stmt = db.prepare('SELECT * FROM artworks WHERE sku = ? AND published = 1 AND photo_verified = 1');
        const artworks = skus.map(sku => {
          const art = stmt.get(String(sku));
          if (!art) throw Object.assign(new Error(`Artwork ${sku} is not available.`), { statusCode: 404, code: 'UNKNOWN_SKU' });
          return art;
        });
        const pricing = calculateBasketPricing(artworks, { taxRateBps });
        return sendJson(res, 200, { status: 'ok', pricing });
      }

      // 4. Public Checkout Session Creation (atomic reservation + Stripe session)
      if (req.method === 'POST' && pathname === '/api/checkout/session') {
        const raw = await readRawBody(req);
        const payload = JSON.parse(raw.toString('utf8') || '{}');
        const sessionInfo = await reserveAndCreateCheckoutSession(db, stripe, payload, { taxRateBps });
        return sendJson(res, 201, { status: 'reserved', ...sessionInfo });
      }

      // 5. Public Non-Guessable Tokenized Order Status Endpoint
      if (req.method === 'GET' && pathname === '/api/order/status') {
        const token = urlObj.searchParams.get('token') || '';
        if (!token || token.length < 32) {
          return sendJson(res, 403, { error: 'Valid non-guessable order token required.' });
        }
        const order = db.prepare(`
          SELECT order_id, order_state, payment_state, fulfillment_state,
                 subtotal_cents, discount_cents, tax_cents, total_cents,
                 created_at, updated_at
          FROM orders WHERE public_token = ?
        `).get(token);
        if (!order) {
          return sendJson(res, 404, { error: 'Order not found.' });
        }
        const items = db.prepare(`
          SELECT sku, title_snapshot, unit_price_cents, discount_share_cents, effective_price_cents
          FROM order_items WHERE order_id = ?
        `).all(order.order_id);
        return sendJson(res, 200, {
          order_id: order.order_id,
          order_state: order.order_state,
          payment_state: order.payment_state,
          fulfillment_state: order.fulfillment_state,
          subtotal_cents: order.subtotal_cents,
          discount_cents: order.discount_cents,
          tax_cents: order.tax_cents,
          total_cents: order.total_cents,
          items,
          pickup_instructions:
            order.payment_state === 'paid'
              ? 'Payment confirmed. TallSlimCollins Studio (info@tallslimcollins.com) will coordinate your private Memphis pickup window directly. Please reference Order ID ' + order.order_id + '.'
              : 'Payment is processing. Your pickup confirmation will appear as soon as Stripe confirms payment.'
        });
      }

      // 6. Public Commission Inquiry Form Endpoint
      if (req.method === 'POST' && pathname === '/api/commissions/inquire') {
        const raw = await readRawBody(req);
        const payload = JSON.parse(raw.toString('utf8') || '{}');

        // Anti-spam honeypot
        if (payload.website_url_honeypot) {
          return sendJson(res, 200, { status: 'ok', message: 'Inquiry received.' });
        }

        const name = String(payload.name || '').trim();
        const email = String(payload.email || '').trim();
        const phone = String(payload.phone || '').trim();
        const description = String(payload.project_description || '').trim();
        const approxDimensions = String(payload.approx_dimensions || '').trim();

        const fieldErrors = {};
        if (name.length < 2) fieldErrors.name = 'Please enter your name.';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fieldErrors.email = 'Please enter a valid email address.';
        if (description.length < 10) fieldErrors.project_description = 'Please describe your custom artwork or framing project (at least 10 characters).';
        if (approxDimensions.length < 2) fieldErrors.approx_dimensions = 'Please include approximate wall or frame dimensions.';

        if (Object.keys(fieldErrors).length > 0) {
          return sendJson(res, 400, {
            error: 'Please check the highlighted form fields.',
            field_errors: fieldErrors,
            fallback_contact: 'info@tallslimcollins.com'
          });
        }

        const privateAssets = [];
        if (payload.photo_base64 && payload.photo_filename) {
          const buffer = Buffer.from(String(payload.photo_base64), 'base64');
          const { ext } = validateImageUpload({
            filename: payload.photo_filename,
            mimeType: payload.photo_mime,
            buffer
          });
          const safeName = `comm_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`;
          fs.writeFileSync(path.join(privateUploadDir, safeName), buffer);
          privateAssets.push(safeName);
        }

        const nowIso = new Date().toISOString();
        const commissionId = `TSC-COM-${nowIso.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

        db.prepare(`
          INSERT INTO commissions (
            commission_id, customer_name, customer_email, customer_phone,
            project_description, approx_dimensions, private_asset_refs_json,
            status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'inquired', ?, ?)
        `).run(
          commissionId,
          name,
          email,
          phone,
          description,
          approxDimensions,
          JSON.stringify(privateAssets),
          nowIso,
          nowIso
        );

        logAudit(db, {
          action: 'commission_inquiry_submitted',
          actor: email,
          affectedIds: [commissionId],
          reason: `Commission inquiry (${approxDimensions})`
        });

        return sendJson(res, 201, {
          status: 'submitted',
          commission_id: commissionId,
          message: `Thank you, ${name}. Your custom wall art inquiry (${commissionId}) has been logged for Stevan. All custom works are priced by individual quote.`,
          fallback_contact: 'info@tallslimcollins.com'
        });
      }

      // 7. Admin Login Endpoint
      if (req.method === 'POST' && pathname === '/api/admin/login') {
        const raw = await readRawBody(req);
        const payload = JSON.parse(raw.toString('utf8') || '{}');
        const pw = String(payload.password || '');
        const valid =
          pw.length === effectiveAdminPassword.length &&
          crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(effectiveAdminPassword));
        if (!valid) {
          return sendJson(res, 401, { error: 'Invalid Studio Manager credentials.' });
        }
        const token = createAdminToken();
        return sendJson(
          res,
          200,
          { status: 'authenticated', token },
          { 'Set-Cookie': `tsc_admin_token=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Strict` }
        );
      }

      // 8. Protect all /api/admin/* endpoints
      if (pathname.startsWith('/api/admin/')) {
        if (!verifyAdminAuth(req)) {
          return sendJson(res, 401, { error: 'Unauthorized: Owner authentication required.' });
        }

        // GET /api/admin/dashboard — full inventory, orders, commissions, financial summary
        if (req.method === 'GET' && pathname === '/api/admin/dashboard') {
          const artworks = db.prepare('SELECT * FROM artworks ORDER BY sku ASC').all().map(a => ({
            ...a,
            images: JSON.parse(a.image_refs_json || '[]')
          }));
          const orders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC').all().map(o => ({
            ...o,
            items: db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(o.order_id)
          }));
          const commissions = db.prepare('SELECT * FROM commissions ORDER BY created_at DESC').all();
          const expenses = db.prepare('SELECT * FROM studio_expenses ORDER BY incurred_date DESC').all();

          const paidOrders = orders.filter(o => o.payment_state === 'paid');
          const grossSalesBeforeTaxCents = paidOrders.reduce((s, o) => s + (o.total_cents - o.tax_cents), 0);
          const taxCollectedCents = paidOrders.reduce((s, o) => s + o.tax_cents, 0);
          const processorFeesCents = paidOrders.reduce((s, o) => s + o.processor_fee_cents, 0);
          const totalExpensesCents = expenses.reduce((s, e) => s + e.amount_cents, 0);
          const netProfitCents = grossSalesBeforeTaxCents - processorFeesCents - totalExpensesCents;

          return sendJson(res, 200, {
            environment: 'test',
            financials: {
              gross_revenue_ex_tax_cents: grossSalesBeforeTaxCents,
              sales_tax_collected_liability_cents: taxCollectedCents,
              processor_fees_cents: processorFeesCents,
              recorded_expenses_cents: totalExpensesCents,
              net_profit_cents: netProfitCents
            },
            artworks,
            orders,
            commissions,
            expenses
          });
        }

        // POST /api/admin/artworks — create or update artwork (usable from iPhone & laptop)
        if (req.method === 'POST' && pathname === '/api/admin/artworks') {
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}');
          const sku = String(payload.sku || '').trim().toUpperCase();
          if (!/^[A-Z0-9-]{3,32}$/.test(sku)) {
            return sendJson(res, 400, { error: 'Valid SKU (e.g. TSC-ORIG-002) is required.' });
          }

          const existing = db.prepare('SELECT * FROM artworks WHERE sku = ?').get(sku);
          const nowIso = new Date().toISOString();

          const title = String(payload.title ?? existing?.title ?? '').trim();
          const descriptiveLabel = String(payload.descriptive_label ?? existing?.descriptive_label ?? title).trim();
          const description = String(payload.description ?? existing?.description ?? '').trim();
          const widthIn = Number(payload.width_in ?? existing?.width_in ?? 16);
          const heightIn = Number(payload.height_in ?? existing?.height_in ?? 16);
          const depthIn = Number(payload.depth_in ?? existing?.depth_in ?? 1.5);
          const material = String(payload.material ?? existing?.material ?? 'Stretched Fabric over 1.5-inch Wood Stretcher Frame').trim();
          const condition = String(payload.condition ?? existing?.condition ?? 'NewCondition').trim();
          const priceCents = Number(payload.price_cents ?? existing?.price_cents ?? 0);
          if (!Number.isInteger(priceCents) || priceCents <= 0) {
            return sendJson(res, 400, { error: 'price_cents must be a positive integer.' });
          }

          const priorPriceCents =
            payload.prior_price_cents !== undefined && payload.prior_price_cents !== null && payload.prior_price_cents !== ''
              ? Number(payload.prior_price_cents)
              : existing?.prior_price_cents ?? null;

          if (priorPriceCents !== null && (!Number.isInteger(priorPriceCents) || priorPriceCents <= priceCents)) {
            return sendJson(res, 400, { error: 'prior_price_cents must be strictly greater than current price_cents (only display genuine prior prices).' });
          }

          const pairGroup = payload.pair_group !== undefined ? (payload.pair_group || null) : (existing?.pair_group ?? null);
          const images = Array.isArray(payload.images)
            ? payload.images
            : existing
              ? JSON.parse(existing.image_refs_json || '[]')
              : [];
          const photoVerified = payload.photo_verified !== undefined ? (payload.photo_verified ? 1 : 0) : (existing?.photo_verified ?? (images.length > 0 ? 1 : 0));
          const published = payload.published !== undefined ? (payload.published ? 1 : 0) : (existing?.published ?? 0);

          // Safety gate: cannot publish an item without verified photo + title/descriptive label
          if (published === 1 && (images.length === 0 || !photoVerified || (!title && !descriptiveLabel))) {
            return sendJson(res, 400, {
              error: 'Cannot publish artwork until at least one verified photo and a confirmed title or descriptive label are attached.'
            });
          }

          if (!existing) {
            db.prepare(`
              INSERT INTO artworks (
                sku, title, descriptive_label, description,
                width_in, height_in, depth_in, material, condition,
                image_refs_json, price_cents, prior_price_cents, pair_group,
                quantity, published, stock_state, photo_verified, notes,
                created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'available', ?, ?, ?, ?)
            `).run(
              sku,
              title,
              descriptiveLabel,
              description,
              widthIn,
              heightIn,
              depthIn,
              material,
              condition,
              JSON.stringify(images),
              priceCents,
              priorPriceCents,
              pairGroup,
              published,
              photoVerified,
              String(payload.notes || ''),
              nowIso,
              nowIso
            );
            logAudit(db, {
              action: 'create_artwork',
              actor: 'owner',
              affectedIds: [sku],
              reason: `Created ${sku} (${priceCents} cents, published=${published})`
            });
          } else {
            db.prepare(`
              UPDATE artworks
              SET title = ?, descriptive_label = ?, description = ?,
                  width_in = ?, height_in = ?, depth_in = ?,
                  material = ?, condition = ?, image_refs_json = ?,
                  price_cents = ?, prior_price_cents = ?, pair_group = ?,
                  published = ?, photo_verified = ?, notes = ?, updated_at = ?
              WHERE sku = ?
            `).run(
              title,
              descriptiveLabel,
              description,
              widthIn,
              heightIn,
              depthIn,
              material,
              condition,
              JSON.stringify(images),
              priceCents,
              priorPriceCents,
              pairGroup,
              published,
              photoVerified,
              String(payload.notes ?? existing.notes ?? ''),
              nowIso,
              sku
            );
            logAudit(db, {
              action: 'update_artwork',
              actor: 'owner',
              affectedIds: [sku],
              reason: `Updated ${sku} (price=${priceCents}, published=${published})`
            });
          }

          const updated = db.prepare('SELECT * FROM artworks WHERE sku = ?').get(sku);
          return sendJson(res, 200, { status: 'saved', artwork: { ...updated, images: JSON.parse(updated.image_refs_json || '[]') } });
        }

        // DELETE /api/admin/artworks — block permanent deletion of sold history!
        if (req.method === 'DELETE' && pathname.startsWith('/api/admin/artworks/')) {
          const sku = decodeURIComponent(pathname.replace('/api/admin/artworks/', '')).trim();
          const art = db.prepare('SELECT * FROM artworks WHERE sku = ?').get(sku);
          if (!art) return sendJson(res, 404, { error: 'Artwork not found.' });
          const hasOrderHistory = db.prepare('SELECT 1 FROM order_items WHERE sku = ? LIMIT 1').get(sku);
          if (art.stock_state === 'sold' || hasOrderHistory) {
            return sendJson(res, 409, {
              error: 'Permanent deletion of sold artwork history is prohibited. Sold works are retained in the permanent studio archive.'
            });
          }
          db.prepare('DELETE FROM artworks WHERE sku = ?').run(sku);
          logAudit(db, { action: 'delete_draft_artwork', actor: 'owner', affectedIds: [sku], reason: 'Deleted unsold draft SKU' });
          return sendJson(res, 200, { status: 'deleted', sku });
        }

        // POST /api/admin/upload-photo — upload optimized artwork photo with alt text
        if (req.method === 'POST' && pathname === '/api/admin/upload-photo') {
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}');
          const alt = String(payload.alt || '').trim();
          if (alt.length < 4) {
            return sendJson(res, 400, { error: 'Accessible alt text is required for every artwork photo.' });
          }
          const buffer = Buffer.from(String(payload.base64 || ''), 'base64');
          const { ext } = validateImageUpload({
            filename: payload.filename || 'photo.webp',
            mimeType: payload.mime_type,
            buffer
          });
          const fileName = `art_${Date.now()}_${crypto.randomBytes(5).toString('hex')}${ext}`;
          fs.writeFileSync(path.join(uploadDir, fileName), buffer);
          const publicUrl = `/studio-uploads/${fileName}`;
          logAudit(db, { action: 'upload_artwork_photo', actor: 'owner', affectedIds: [fileName], reason: alt });
          return sendJson(res, 201, { status: 'uploaded', image: { url: publicUrl, alt } });
        }

        // POST /api/admin/external-sale — record Venmo Business, PayPal, Cash, or Marketplace sale
        if (req.method === 'POST' && pathname === '/api/admin/external-sale') {
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}');
          const sale = recordExternalManualSale(db, {
            skus: payload.skus,
            channel: payload.channel,
            paymentReference: payload.payment_reference,
            actualAmountCents: payload.actual_amount_cents,
            taxCents: payload.tax_cents || 0,
            processorFeeCents: payload.processor_fee_cents || 0,
            customerName: payload.customer_name || '',
            customerEmail: payload.customer_email || '',
            customerPhone: payload.customer_phone || '',
            pickupNotes: payload.pickup_notes || ''
          });
          return sendJson(res, 201, { status: 'recorded', ...sale });
        }

        // POST /api/admin/orders/pickup — mark order scheduled or collected
        if (req.method === 'POST' && pathname === '/api/admin/orders/pickup') {
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}');
          const orderId = String(payload.order_id || '');
          const state = String(payload.fulfillment_state || '');
          if (!['pickup_pending', 'pickup_scheduled', 'collected'].includes(state)) {
            return sendJson(res, 400, { error: 'Invalid fulfillment_state.' });
          }
          const nowIso = new Date().toISOString();
          const result = db.prepare(`
            UPDATE orders
            SET fulfillment_state = ?, pickup_notes_private = COALESCE(?, pickup_notes_private), updated_at = ?
            WHERE order_id = ?
          `).run(state, payload.pickup_notes ?? null, nowIso, orderId);
          if (result.changes === 0) return sendJson(res, 404, { error: 'Order not found.' });
          logAudit(db, { action: 'update_pickup_status', actor: 'owner', affectedIds: [orderId], reason: `Fulfillment -> ${state}` });
          return sendJson(res, 200, { status: 'updated', order_id: orderId, fulfillment_state: state });
        }

        // POST /api/admin/orders/refund — record refund and optionally restock if owner confirms condition
        if (req.method === 'POST' && pathname === '/api/admin/orders/refund') {
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}');
          const result = refundOrderAndOptionallyRestock(db, {
            orderId: payload.order_id,
            confirmReturnCondition: payload.confirm_return_condition === true,
            reason: payload.reason || ''
          });
          return sendJson(res, 200, result);
        }

        // POST /api/admin/reconcile — run stale reservation reconciliation job
        if (req.method === 'POST' && pathname === '/api/admin/reconcile') {
          const results = await reconcileStaleReservations(db, stripe);
          return sendJson(res, 200, { status: 'reconciled', results });
        }

        // POST /api/admin/commissions/quote — set quote, deposit requirement, and payment status
        if (req.method === 'POST' && pathname === '/api/admin/commissions/quote') {
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}');
          const commId = String(payload.commission_id || '');
          const comm = db.prepare('SELECT * FROM commissions WHERE commission_id = ?').get(commId);
          if (!comm) return sendJson(res, 404, { error: 'Commission inquiry not found.' });

          const nowIso = new Date().toISOString();
          const quoteCents = payload.quote_cents !== undefined ? Number(payload.quote_cents) : comm.quote_cents;
          const depositReqCents = payload.deposit_required_cents !== undefined ? Number(payload.deposit_required_cents) : comm.deposit_required_cents;
          const depositPaidCents = payload.deposit_paid_cents !== undefined ? Number(payload.deposit_paid_cents) : comm.deposit_paid_cents;
          const balancePaidCents = payload.balance_paid_cents !== undefined ? Number(payload.balance_paid_cents) : comm.balance_paid_cents;
          const status = payload.status || comm.status;

          db.prepare(`
            UPDATE commissions
            SET quote_cents = ?, deposit_required_cents = ?, deposit_paid_cents = ?,
                balance_paid_cents = ?, status = ?, payment_reference = COALESCE(?, payment_reference),
                owner_notes = COALESCE(?, owner_notes), updated_at = ?
            WHERE commission_id = ?
          `).run(
            quoteCents,
            depositReqCents,
            depositPaidCents,
            balancePaidCents,
            status,
            payload.payment_reference ?? null,
            payload.owner_notes ?? null,
            nowIso,
            commId
          );

          logAudit(db, {
            action: 'update_commission_quote',
            actor: 'owner',
            affectedIds: [commId],
            reason: `Status=${status}, quote=${quoteCents}, deposit_req=${depositReqCents}`
          });
          return sendJson(res, 200, { status: 'updated', commission: db.prepare('SELECT * FROM commissions WHERE commission_id = ?').get(commId) });
        }

        // POST /api/admin/commissions/checkout — create hosted deposit/balance payment session ONLY after scope & quote accepted
        if (req.method === 'POST' && pathname === '/api/admin/commissions/checkout') {
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}');
          const commId = String(payload.commission_id || '');
          const comm = db.prepare('SELECT * FROM commissions WHERE commission_id = ?').get(commId);
          if (!comm) return sendJson(res, 404, { error: 'Commission not found.' });
          if (!comm.quote_cents || comm.quote_cents <= 0 || !['accepted', 'deposit_paid', 'in_progress'].includes(comm.status)) {
            return sendJson(res, 409, {
              error: 'Commission checkout is blocked until owner sets a quote and marks scope accepted.'
            });
          }
          const stage = payload.stage === 'balance' ? 'balance' : 'deposit';
          const amountCents =
            stage === 'deposit'
              ? Number(comm.deposit_required_cents || Math.round(comm.quote_cents / 2))
              : Number(comm.quote_cents - comm.deposit_paid_cents);
          if (amountCents <= 0) {
            return sendJson(res, 400, { error: 'Positive payment amount required for commission checkout.' });
          }
          const orderId = `TSC-COMORD-${Date.now()}`;
          const publicToken = crypto.randomBytes(24).toString('hex');
          const idempotencyKey = `comm_${commId}_${stage}_${amountCents}`;
          const session = await stripe.createCheckoutSession({
            orderId,
            publicToken,
            idempotencyKey,
            pricing: {
              net_before_tax_cents: amountCents,
              discount_cents: 0,
              tax_cents: 0,
              total_cents: amountCents,
              line_items: [
                {
                  sku: commId,
                  title: `Custom Wall Art Commission (${stage.toUpperCase()}) — ${comm.customer_name}`,
                  effective_price_cents: amountCents,
                  paired_discount_applied: false
                }
              ]
            },
            expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
            customerEmail: comm.customer_email
          });
          return sendJson(res, 201, { status: 'created', commission_id: commId, stage, amount_cents: amountCents, checkout_url: session.url });
        }

        // POST /api/admin/expenses — record studio expense
        if (req.method === 'POST' && pathname === '/api/admin/expenses') {
          const raw = await readRawBody(req);
          const payload = JSON.parse(raw.toString('utf8') || '{}');
          const expenseId = `EXP-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
          const nowIso = new Date().toISOString();
          db.prepare(`
            INSERT INTO studio_expenses (expense_id, category, description, amount_cents, incurred_date, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(
            expenseId,
            String(payload.category || 'Materials'),
            String(payload.description || ''),
            Number(payload.amount_cents || 0),
            String(payload.incurred_date || nowIso.slice(0, 10)),
            nowIso
          );
          logAudit(db, { action: 'record_expense', actor: 'owner', affectedIds: [expenseId], reason: payload.description || '' });
          return sendJson(res, 201, { status: 'recorded', expense_id: expenseId });
        }

        // GET /api/admin/export/:type — export inventory, orders, or tax totals to CSV
        if (req.method === 'GET' && pathname.startsWith('/api/admin/export/')) {
          const type = pathname.replace('/api/admin/export/', '').trim();
          let csvLines = [];
          if (type === 'inventory') {
            csvLines.push(toCsvRow(['sku', 'title', 'descriptive_label', 'width_in', 'height_in', 'depth_in', 'price_cents', 'prior_price_cents', 'pair_group', 'published', 'stock_state', 'photo_verified', 'updated_at']));
            for (const r of db.prepare('SELECT * FROM artworks ORDER BY sku ASC').all()) {
              csvLines.push(toCsvRow([r.sku, r.title, r.descriptive_label, r.width_in, r.height_in, r.depth_in, r.price_cents, r.prior_price_cents, r.pair_group, r.published, r.stock_state, r.photo_verified, r.updated_at]));
            }
          } else if (type === 'orders') {
            csvLines.push(toCsvRow(['order_id', 'channel', 'order_state', 'payment_state', 'fulfillment_state', 'subtotal_cents', 'discount_cents', 'tax_cents', 'total_cents', 'processor_fee_cents', 'payment_reference', 'customer_name', 'customer_email', 'created_at']));
            for (const o of db.prepare('SELECT * FROM orders ORDER BY created_at DESC').all()) {
              csvLines.push(toCsvRow([o.order_id, o.channel, o.order_state, o.payment_state, o.fulfillment_state, o.subtotal_cents, o.discount_cents, o.tax_cents, o.total_cents, o.processor_fee_cents, o.payment_reference, o.customer_name, o.customer_email, o.created_at]));
            }
          } else if (type === 'tax') {
            csvLines.push(toCsvRow(['order_id', 'channel', 'net_sales_ex_tax_cents', 'tax_collected_cents', 'gross_total_cents', 'created_at']));
            for (const o of db.prepare(`SELECT * FROM orders WHERE payment_state = 'paid' ORDER BY created_at DESC`).all()) {
              csvLines.push(toCsvRow([o.order_id, o.channel, o.total_cents - o.tax_cents, o.tax_cents, o.total_cents, o.created_at]));
            }
          } else {
            return sendJson(res, 400, { error: 'Unsupported export type. Use inventory, orders, or tax.' });
          }
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="tsc_${type}_${new Date().toISOString().slice(0, 10)}.csv"`
          });
          return res.end(csvLines.join('\n'));
        }

        // POST /api/admin/backup — create consistent SQLite snapshot backup
        if (req.method === 'POST' && pathname === '/api/admin/backup') {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const backupFile = path.join(backupDir, `studio-manager-backup-${stamp}.sqlite`);
          const escaped = backupFile.replace(/'/g, "''");
          db.exec(`VACUUM INTO '${escaped}'`);
          logAudit(db, { action: 'create_backup', actor: 'owner', affectedIds: [ path.basename(backupFile) ], reason: 'On-demand SQLite VACUUM INTO backup' });
          return sendJson(res, 201, { status: 'backed_up', backup_file: backupFile, size_bytes: fs.statSync(backupFile).size });
        }
      }

      // 9. Serve uploaded artwork images
      if (req.method === 'GET' && pathname.startsWith('/studio-uploads/')) {
        const fileName = path.basename(pathname.replace('/studio-uploads/', ''));
        const filePath = path.join(uploadDir, fileName);
        if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'Image not found.' });
        const ext = path.extname(fileName).toLowerCase();
        const mime = ext === '.webp' ? 'image/webp' : ext === '.png' ? 'image/png' : 'image/jpeg';
        res.writeHead(200, { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff' });
        return res.end(fs.readFileSync(filePath));
      }

      // 10. Serve Studio Manager Admin UI at /admin
      if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
        const adminHtml = fs.readFileSync(path.join(REPO_ROOT, 'studio-manager', 'public', 'admin.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(adminHtml);
      }

      // 11. Serve Widget JS at /studio-manager/tsc-wall-art-widget.js
      if (req.method === 'GET' && pathname === '/studio-manager/tsc-wall-art-widget.js') {
        const js = fs.readFileSync(path.join(REPO_ROOT, 'studio-manager', 'public', 'tsc-wall-art-widget.js'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(js);
      }

      // 12. Staged preview of custom-wall-art.html: injects the non-destructive Studio Manager widget at runtime
      // so root custom-wall-art.html remains 100% untouched on disk until Stevan gives explicit line-by-line approval!
      if (req.method === 'GET' && pathname === '/custom-wall-art.html') {
        const origHtml = fs.readFileSync(path.join(REPO_ROOT, 'custom-wall-art.html'), 'utf8');
        const injectedHtml = origHtml.replace(
          '</body>',
          '  <script src="/studio-manager/tsc-wall-art-widget.js" defer></script>\n</body>'
        );
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(injectedHtml);
      }

      // 13. Static fallback for existing repo assets/pages in local staging server
      if (req.method === 'GET') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(REPO_ROOT, relPath);
        if (resolved.startsWith(REPO_ROOT) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          // Never serve sensitive files from repo root
          const base = path.basename(resolved);
          if (base.startsWith('.env') || base === 'PRINTIFY_KEY.txt' || base === 'THREADLESS_TERMINATION_EMAIL.txt') {
            return sendJson(res, 403, { error: 'Forbidden' });
          }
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
          res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
          return res.end(fs.readFileSync(resolved));
        }
      }

      return sendJson(res, 404, { error: 'Endpoint not found.' });
    } catch (err) {
      const status = err.statusCode || 500;
      return sendJson(res, status, {
        error: err.message || 'Internal Studio Manager error.',
        code: err.code || 'INTERNAL_ERROR'
      });
    }
  });

  return {
    db,
    server,
    stripe,
    adminPassword: effectiveAdminPassword,
    webhookSecret,
    taxRateBps
  };
}

// Allow running directly via `node studio-manager/src/server.mjs`
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const port = Number(process.env.PORT || 8787);
  const app = createStudioManagerApp({ baseUrl: `http://localhost:${port}` });
  app.server.listen(port, () => {
    console.log(`TSC Studio Manager Phase 1 (TEST MODE) listening on http://localhost:${port}`);
    console.log(`- Staged Storefront Preview: http://localhost:${port}/custom-wall-art.html`);
    console.log(`- Private Studio Manager Admin: http://localhost:${port}/admin`);
  });
}

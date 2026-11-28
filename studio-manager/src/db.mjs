import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function openDatabase(dbPath) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  initSchema(db);
  return db;
}

export function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS artworks (
      sku TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      descriptive_label TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      width_in REAL NOT NULL,
      height_in REAL NOT NULL,
      depth_in REAL NOT NULL,
      material TEXT NOT NULL DEFAULT 'Stretched Fabric over 1.5-inch Wood Stretcher Frame',
      condition TEXT NOT NULL DEFAULT 'NewCondition',
      image_refs_json TEXT NOT NULL DEFAULT '[]',
      price_cents INTEGER NOT NULL CHECK (price_cents > 0),
      prior_price_cents INTEGER NULL CHECK (prior_price_cents IS NULL OR prior_price_cents > price_cents),
      pair_group TEXT NULL,
      quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity IN (0, 1)),
      published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
      stock_state TEXT NOT NULL DEFAULT 'available' CHECK (stock_state IN ('available', 'reserved', 'sold', 'archived')),
      photo_verified INTEGER NOT NULL DEFAULT 0 CHECK (photo_verified IN (0, 1)),
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      order_id TEXT PRIMARY KEY,
      public_token TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL CHECK (channel IN ('stripe_checkout', 'venmo_business', 'paypal', 'cash', 'marketplace', 'commission_payment')),
      environment TEXT NOT NULL DEFAULT 'test' CHECK (environment IN ('test', 'live')),
      currency TEXT NOT NULL DEFAULT 'usd' CHECK (currency = 'usd'),
      order_state TEXT NOT NULL CHECK (order_state IN ('pending_payment', 'paid', 'expired', 'cancelled', 'refunded', 'needs_review')),
      payment_state TEXT NOT NULL CHECK (payment_state IN ('unpaid', 'paid', 'refunded', 'partially_refunded', 'failed', 'disputed')),
      fulfillment_state TEXT NOT NULL DEFAULT 'pickup_pending' CHECK (fulfillment_state IN ('pickup_pending', 'pickup_scheduled', 'collected', 'cancelled', 'returned')),
      subtotal_cents INTEGER NOT NULL,
      discount_cents INTEGER NOT NULL DEFAULT 0,
      tax_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL,
      processor_fee_cents INTEGER NOT NULL DEFAULT 0,
      payment_provider TEXT NOT NULL,
      payment_reference TEXT NULL,
      stripe_session_id TEXT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      customer_name TEXT NOT NULL DEFAULT '',
      customer_email TEXT NOT NULL DEFAULT '',
      customer_phone TEXT NOT NULL DEFAULT '',
      marketing_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (marketing_opt_in IN (0, 1)),
      pickup_notes_private TEXT NOT NULL DEFAULT '',
      customer_receipt_sent INTEGER NOT NULL DEFAULT 0,
      owner_alert_sent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL REFERENCES orders(order_id) ON DELETE RESTRICT,
      sku TEXT NOT NULL REFERENCES artworks(sku) ON DELETE RESTRICT,
      title_snapshot TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL,
      discount_share_cents INTEGER NOT NULL DEFAULT 0,
      effective_price_cents INTEGER NOT NULL,
      tax_share_cents INTEGER NOT NULL DEFAULT 0,
      pair_group_snapshot TEXT NULL,
      UNIQUE(order_id, sku)
    );

    CREATE TABLE IF NOT EXISTS reservations (
      reservation_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(order_id) ON DELETE RESTRICT,
      sku TEXT NOT NULL REFERENCES artworks(sku) ON DELETE RESTRICT,
      stripe_session_id TEXT NULL,
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'converted_to_sale', 'released', 'held_for_review')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_active_reservation_per_sku
      ON reservations(sku) WHERE status IN ('active', 'held_for_review');

    CREATE TABLE IF NOT EXISTS payment_events (
      provider_event_id TEXT PRIMARY KEY,
      order_id TEXT NULL,
      event_type TEXT NOT NULL,
      environment TEXT NOT NULL DEFAULT 'test',
      processing_state TEXT NOT NULL CHECK (processing_state IN ('processed', 'ignored_duplicate', 'flagged_mismatch', 'failed')),
      summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS commissions (
      commission_id TEXT PRIMARY KEY,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      customer_phone TEXT NOT NULL DEFAULT '',
      project_description TEXT NOT NULL,
      approx_dimensions TEXT NOT NULL,
      private_asset_refs_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'inquired' CHECK (status IN ('inquired', 'quoted', 'accepted', 'deposit_paid', 'in_progress', 'balance_paid', 'completed', 'Archived')),
      quote_cents INTEGER NULL,
      deposit_required_cents INTEGER NULL,
      deposit_paid_cents INTEGER NOT NULL DEFAULT 0,
      balance_paid_cents INTEGER NOT NULL DEFAULT 0,
      payment_reference TEXT NULL,
      owner_notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS studio_expenses (
      expense_id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      incurred_date TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      actor TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      affected_ids TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT ''
    );
  `);
}

export function logAudit(db, { action, actor = 'system', affectedIds = [], reason = '' }) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason)
    VALUES (?, ?, ?, ?, ?)
  `);
  stmt.run(action, actor, now, JSON.stringify(affectedIds), reason);
}

export function parseCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

export function seedFromCsv(db, csvFilePath) {
  const raw = fs.readFileSync(csvFilePath, 'utf8').trim();
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return { inserted: 0, skipped: 0 };

  const headers = parseCsvLine(lines[0]).map(h => h.trim());
  const now = new Date().toISOString();
  let inserted = 0;
  let skipped = 0;

  const checkStmt = db.prepare('SELECT sku FROM artworks WHERE sku = ?');
  const insertStmt = db.prepare(`
    INSERT INTO artworks (
      sku, title, descriptive_label, description,
      width_in, height_in, depth_in, material, condition,
      image_refs_json, price_cents, prior_price_cents, pair_group,
      quantity, published, stock_state, photo_verified, notes,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 'available', ?, ?, ?, ?)
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      const row = {};
      headers.forEach((h, idx) => { row[h] = (cols[idx] ?? '').trim(); });
      if (!row.sku) continue;

      const existing = checkStmt.get(row.sku);
      if (existing) {
        skipped++;
        continue;
      }

      const isOrig001 = row.sku === 'TSC-ORIG-001';
      const title = row.title || '';
      const descriptiveLabel = title || `16" × 16" Stretched Fabric Studio Work (${row.sku} · Title Pending Verification)`;
      const description = isOrig001
        ? 'An original composition by Memphis artist Stevan Collins Lazich, printed in black on natural linen and gallery-wrapped over a substantial 1.5-inch stretcher frame (23" W × 38" H × 1.5" D). A vintage pickup truck sits in an open Southern field, rendered in bold, vintage-inspired halftone. Ready to hang. Available for local pickup in Memphis, TN (no shipping).'
        : 'Finished physical stretched fabric artwork hand-stretched over a 1.5-inch wood stretcher frame in the Memphis studio. Local Memphis pickup only.';
      const imageRefs = isOrig001
        ? [
            {
              url: '/assets/workshop-fabric-art/put-out-to-pasture-stretched-full.webp',
              alt: 'Put Out to Pasture — Original 23x38 Stretched Natural Linen Wall Art in Memphis Workshop by Stevan Collins Lazich'
            },
            {
              url: '/assets/workshop-fabric-art/put-out-to-pasture-edge-detail.webp',
              alt: 'Put Out to Pasture — 1.5-Inch Deep Wood Gallery Stretcher Frame Continuous Natural Linen Edge Wrap Detail'
            },
            {
              url: '/assets/workshop-fabric-art/put-out-to-pasture-definition.webp',
              alt: 'Put Out to Pasture — Dictionary Definition Card for Original Memphis Stretched Linen Artwork'
            }
          ]
        : [];

      const priceCents = Math.round(Number(row.price_usd) * 100);
      const pairGroup = row.pair_group || null;
      const quantity = Number(row.quantity || 1) > 0 ? 1 : 0;
      const photoVerified = isOrig001 ? 1 : 0;

      insertStmt.run(
        row.sku,
        title,
        descriptiveLabel,
        description,
        Number(row.width_in),
        Number(row.height_in),
        Number(row.depth_in),
        isOrig001
          ? 'Black ink printed on natural linen, gallery-wrapped over 1.5-inch wood stretcher frame'
          : 'Printed fabric gallery-wrapped over 1.5-inch wood stretcher frame',
        'NewCondition',
        JSON.stringify(imageRefs),
        priceCents,
        pairGroup,
        quantity,
        photoVerified,
        row.notes || '',
        now,
        now
      );
      inserted++;
    }
    logAudit(db, {
      action: 'seed_import',
      actor: 'system',
      affectedIds: ['TSC-ORIG-001', 'TSC-SQ-001..006'],
      reason: `Seeded ${inserted} draft artworks from ${path.basename(csvFilePath)}`
    });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { inserted, skipped };
}

/**
 * Pure server-side pricing engine.
 * Rule from brief:
 * - Backend owns pricing and bundle eligibility.
 * - Each complete pair of eligible $75 square pieces (pair_group === 'SQUARE-2-FOR-100'
 *   and not individually discounted via prior_price_cents) costs $100 ($50 each effective).
 * - An unmatched eligible piece costs $75.
 * - No stacking with individually discounted artwork unless specifically approved.
 * - Reject duplicate SKU, unavailable item, unknown ID, or empty selection.
 */
export function calculateBasketPricing(artworks, { taxRateBps = 0 } = {}) {
  if (!Array.isArray(artworks) || artworks.length === 0) {
    throw Object.assign(new Error('At least one artwork SKU must be selected.'), { statusCode: 400, code: 'EMPTY_BASKET' });
  }

  const seenSkus = new Set();
  for (const art of artworks) {
    if (!art || !art.sku) {
      throw Object.assign(new Error('Invalid SKU selection.'), { statusCode: 400, code: 'INVALID_SKU' });
    }
    if (seenSkus.has(art.sku)) {
      throw Object.assign(new Error(`Duplicate SKU in request: ${art.sku}`), { statusCode: 400, code: 'DUPLICATE_SKU' });
    }
    seenSkus.add(art.sku);
  }

  // Identify items eligible for SQUARE-2-FOR-100 pair discount:
  // Must have pair_group === 'SQUARE-2-FOR-100', price_cents === 7500, and NO individual reduction (prior_price_cents == null)
  const pairEligibleSkus = artworks
    .filter(a => a.pair_group === 'SQUARE-2-FOR-100' && a.price_cents === 7500 && !a.prior_price_cents)
    .map(a => a.sku);

  const pairCount = Math.floor(pairEligibleSkus.length / 2);
  const discountedPairSkuSet = new Set(pairEligibleSkus.slice(0, pairCount * 2));

  let subtotalCents = 0;
  let discountCents = 0;
  const lineItems = [];

  for (const art of artworks) {
    const unitPriceCents = Number(art.price_cents);
    subtotalCents += unitPriceCents;

    let itemDiscountCents = 0;
    if (discountedPairSkuSet.has(art.sku)) {
      // Pair of $75 items ($150) becomes $100 -> $25 (2500 cents) discount per paired piece
      itemDiscountCents = 2500;
    }
    discountCents += itemDiscountCents;
    const effectivePriceCents = unitPriceCents - itemDiscountCents;

    lineItems.push({
      sku: art.sku,
      title: art.title || art.descriptive_label || art.sku,
      unit_price_cents: unitPriceCents,
      discount_share_cents: itemDiscountCents,
      effective_price_cents: effectivePriceCents,
      pair_group: art.pair_group || null,
      paired_discount_applied: itemDiscountCents > 0
    });
  }

  const netBeforeTaxCents = subtotalCents - discountCents;
  const taxCents = Math.round((netBeforeTaxCents * Number(taxRateBps || 0)) / 10000);

  // Distribute tax share across line items so item tax shares sum to taxCents
  let remainingTax = taxCents;
  lineItems.forEach((item, idx) => {
    if (idx === lineItems.length - 1) {
      item.tax_share_cents = remainingTax;
    } else if (netBeforeTaxCents > 0) {
      const share = Math.round((item.effective_price_cents / netBeforeTaxCents) * taxCents);
      item.tax_share_cents = share;
      remainingTax -= share;
    } else {
      item.tax_share_cents = 0;
    }
  });

  const totalCents = netBeforeTaxCents + taxCents;

  return {
    currency: 'usd',
    pair_count: pairCount,
    subtotal_cents: subtotalCents,
    discount_cents: discountCents,
    net_before_tax_cents: netBeforeTaxCents,
    tax_rate_bps: Number(taxRateBps || 0),
    tax_cents: taxCents,
    total_cents: totalCents,
    line_items: lineItems
  };
}

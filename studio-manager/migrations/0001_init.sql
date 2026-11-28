-- Cloudflare D1 / SQLite Schema Migration 0001
-- TallSlimCollins Studio Manager — Phase 1 (Hardened Milestone A3)

CREATE TABLE IF NOT EXISTS studio_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO studio_settings (key, value, updated_at) VALUES
  ('maintenance_mode', '0', '2026-11-28T00:00:00.000Z'),
  ('requires_post_restore_reconciliation', '0', '2026-11-28T00:00:00.000Z'),
  ('last_backup_snapshot_id', '', '2026-11-28T00:00:00.000Z'),
  ('last_backup_at', '', '2026-11-28T00:00:00.000Z');

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start_ms INTEGER NOT NULL
);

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
  order_state TEXT NOT NULL CHECK (order_state IN ('pending_payment', 'paid', 'expired', 'cancelled', 'refunded', 'payment_failed', 'needs_review')),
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

-- Atomic D1/SQLite trigger: aborts any DB.batch() reservation if the target SKU is not published, verified, and available
CREATE TRIGGER IF NOT EXISTS trg_reservations_require_available_artwork
BEFORE INSERT ON reservations
FOR EACH ROW
WHEN (
  SELECT COUNT(*) FROM artworks
  WHERE sku = NEW.sku
    AND stock_state = 'available'
    AND quantity = 1
    AND (NEW.status = 'converted_to_sale' OR (published = 1 AND photo_verified = 1))
) = 0
BEGIN
  SELECT RAISE(ABORT, 'SKU_UNAVAILABLE');
END;

CREATE TABLE IF NOT EXISTS payment_events (
  provider_event_id TEXT PRIMARY KEY,
  order_id TEXT NULL,
  event_type TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'test',
  processing_state TEXT NOT NULL CHECK (processing_state IN ('processed', 'ignored_duplicate', 'flagged_mismatch', 'failed')),
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  notification_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(order_id) ON DELETE RESTRICT,
  notification_type TEXT NOT NULL CHECK (notification_type IN ('customer_receipt', 'owner_alert')),
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'queued' CHECK (delivery_status IN ('queued', 'pending', 'sent', 'failed', 'suppressed_duplicate')),
  provider_message_id TEXT NULL,
  error_message TEXT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(order_id, notification_type)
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

-- Cloudflare D1 / SQLite Seed Migration 0002
-- Seeds the 7 initial studio artworks from docs/TSC_Studio_Inventory_Seed.csv in draft state (published = 0).
-- No unverified item is published by default.

INSERT OR IGNORE INTO artworks (
  sku, title, descriptive_label, description,
  width_in, height_in, depth_in, material, condition,
  image_refs_json, price_cents, prior_price_cents, pair_group,
  quantity, published, stock_state, photo_verified, notes,
  created_at, updated_at
) VALUES
(
  'TSC-ORIG-001',
  'Put Out to Pasture',
  'Put Out to Pasture',
  'An original composition by Memphis artist Stevan Collins Lazich, printed in black on natural linen and gallery-wrapped over a substantial 1.5-inch stretcher frame (23" W × 38" H × 1.5" D). A vintage pickup truck sits in an open Southern field, rendered in bold, vintage-inspired halftone. Ready to hang. Available for local pickup in Memphis, TN (no shipping).',
  23, 38, 1.5,
  'Black ink printed on natural linen, gallery-wrapped over 1.5-inch wood stretcher frame',
  'NewCondition',
  '[{"url":"/assets/workshop-fabric-art/put-out-to-pasture-stretched-full.webp","alt":"Put Out to Pasture — Original 23x38 Stretched Natural Linen Wall Art in Memphis Workshop by Stevan Collins Lazich"},{"url":"/assets/workshop-fabric-art/put-out-to-pasture-edge-detail.webp","alt":"Put Out to Pasture — 1.5-Inch Deep Wood Gallery Stretcher Frame Continuous Natural Linen Edge Wrap Detail"},{"url":"/assets/workshop-fabric-art/put-out-to-pasture-definition.webp","alt":"Put Out to Pasture — Dictionary Definition Card for Original Memphis Stretched Linen Artwork"}]',
  22500, NULL, NULL,
  1, 0, 'available', 1,
  'Verify stock and existing photos before publishing',
  '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z'
),
(
  'TSC-SQ-001', '', '16" × 16" Stretched Fabric Studio Work (TSC-SQ-001 · Title Pending Verification)',
  'Finished physical stretched fabric artwork hand-stretched over a 1.5-inch wood stretcher frame in the Memphis studio. Local Memphis pickup only.',
  16, 16, 1.5, 'Printed fabric gallery-wrapped over 1.5-inch wood stretcher frame', 'NewCondition',
  '[]', 7500, NULL, 'SQUARE-2-FOR-100', 1, 0, 'available', 0,
  'Confirm individual title/photo match; do not publish until verified',
  '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z'
),
(
  'TSC-SQ-002', '', '16" × 16" Stretched Fabric Studio Work (TSC-SQ-002 · Title Pending Verification)',
  'Finished physical stretched fabric artwork hand-stretched over a 1.5-inch wood stretcher frame in the Memphis studio. Local Memphis pickup only.',
  16, 16, 1.5, 'Printed fabric gallery-wrapped over 1.5-inch wood stretcher frame', 'NewCondition',
  '[]', 7500, NULL, 'SQUARE-2-FOR-100', 1, 0, 'available', 0,
  'Confirm individual title/photo match; do not publish until verified',
  '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z'
),
(
  'TSC-SQ-003', '', '16" × 16" Stretched Fabric Studio Work (TSC-SQ-003 · Title Pending Verification)',
  'Finished physical stretched fabric artwork hand-stretched over a 1.5-inch wood stretcher frame in the Memphis studio. Local Memphis pickup only.',
  16, 16, 1.5, 'Printed fabric gallery-wrapped over 1.5-inch wood stretcher frame', 'NewCondition',
  '[]', 7500, NULL, 'SQUARE-2-FOR-100', 1, 0, 'available', 0,
  'Confirm individual title/photo match; do not publish until verified',
  '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z'
),
(
  'TSC-SQ-004', '', '16" × 16" Stretched Fabric Studio Work (TSC-SQ-004 · Title Pending Verification)',
  'Finished physical stretched fabric artwork hand-stretched over a 1.5-inch wood stretcher frame in the Memphis studio. Local Memphis pickup only.',
  16, 16, 1.5, 'Printed fabric gallery-wrapped over 1.5-inch wood stretcher frame', 'NewCondition',
  '[]', 7500, NULL, 'SQUARE-2-FOR-100', 1, 0, 'available', 0,
  'Confirm individual title/photo match; do not publish until verified',
  '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z'
),
(
  'TSC-SQ-005', '', '16" × 16" Stretched Fabric Studio Work (TSC-SQ-005 · Title Pending Verification)',
  'Finished physical stretched fabric artwork hand-stretched over a 1.5-inch wood stretcher frame in the Memphis studio. Local Memphis pickup only.',
  16, 16, 1.5, 'Printed fabric gallery-wrapped over 1.5-inch wood stretcher frame', 'NewCondition',
  '[]', 7500, NULL, 'SQUARE-2-FOR-100', 1, 0, 'available', 0,
  'Confirm individual title/photo match; do not publish until verified',
  '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z'
),
(
  'TSC-SQ-006', '', '16" × 16" Stretched Fabric Studio Work (TSC-SQ-006 · Title Pending Verification)',
  'Finished physical stretched fabric artwork hand-stretched over a 1.5-inch wood stretcher frame in the Memphis studio. Local Memphis pickup only.',
  16, 16, 1.5, 'Printed fabric gallery-wrapped over 1.5-inch wood stretcher frame', 'NewCondition',
  '[]', 7500, NULL, 'SQUARE-2-FOR-100', 1, 0, 'available', 0,
  'Confirm individual title/photo match; do not publish until verified',
  '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z'
);

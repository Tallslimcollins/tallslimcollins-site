# TSC Studio Manager — Phase 1 Architecture, Cost, Runbook & Acceptance Report

**Branch:** `feature/studio-manager-phase-1`  
**Tracker:** [GitHub Issue #1](https://github.com/Tallslimcollins/tallslimcollins-site/issues/1)  
**Mode:** Stripe Test Mode Only (`sk_test_...` enforced; `sk_live_...` rejected in code)

---

## 1. Existing Repository & Hosting Capabilities Comparison

### Current Infrastructure Findings
1. **GitHub Pages (`tallslimcollins.com`):**
   - `tallslimcollins.com` A records point to GitHub Pages (`185.199.108.153` – `185.199.111.153`), served from `main` via `CNAME` and `.nojekyll`.
   - `.github/workflows` does not exist; pushing to `feature/studio-manager-phase-1` does **not** trigger any automated production deployment.
   - GitHub Pages serves static HTML/CSS/JS/WebP only and cannot execute server-side code, hold Stripe secrets, verify webhooks, or run a transactional database.
2. **Hostinger DNS & Sibling Domain Redirect (`ns1.dns-parking.com` / `ns2.dns-parking.com`):**
   - `tallslimcollins.com` uses Hostinger nameservers, and `tallslimcollins.shop` (`2.57.91.91` / `2a02:4780:84::32`) uses Hostinger redirect/shared web infrastructure.
   - While Hostinger shared hosting supports PHP/MySQL on paid plans, standard shared plans do not provide native edge SQLite/D1 bindings or isolated zero-maintenance serverless workers without either a VPS or PHP rewrite.

### Hosting Comparison Matrix (Before Provisioning Any New Infrastructure)

| Criterion | Existing GitHub Pages Only | Existing Hostinger Shared/DNS | Cloudflare Workers + D1 + R2 (Recommended) |
| :--- | :--- | :--- | :--- |
| **Static Storefront (`tallslimcollins.com`)** | Keep as-is (`$0/mo`) | Keep DNS pointing to GitHub Pages | Keep frontend on GitHub Pages (`$0/mo`); Worker serves API only |
| **Server-Side Stripe Secrets & Raw Webhooks** | Not supported (static only) | Requires PHP or paid Node VPS | Native Web-Standard Worker (`crypto.subtle` HMAC verification) |
| **Atomic Single-Unit Inventory Locking** | Not supported | Requires external MySQL setup | Native SQLite via Cloudflare D1 `env.DB.batch([...])` + SQLite triggers |
| **Photo Uploads & Backup Snapshots** | Requires Git commits | Shared disk / FTP | Native Cloudflare R2 (`env.MEDIA_BUCKET`, 10 GB free/mo, zero egress fee) |
| **Monthly Operating Cost** | `$0.00 / mo` | `$0.00` (if existing plan) or VPS fee | **`$0.00 / mo`** (Free tier: 100k Worker req/day, 5 GB D1, 10 GB R2) |
| **Maintenance & Security Isolation** | N/A | Shared server patching | Serverless edge isolation; secrets stored via `wrangler secret put` |

---

## 2. How Node.js SQLite Was Adapted to Cloudflare Workers + D1 + R2 Without Rebuilding

Why raw `node:sqlite` (`DatabaseSync` + `fs` + `node:http`) is not directly portable to Cloudflare Workers, and the exact adaptations implemented in Phase 1:

1. **Web-Standard Worker Entrypoint (`studio-manager/src/worker.mjs`):**
   - Uses 100% Web-Standard APIs (`Request`, `Response`, `URL`, `TextEncoder`, `crypto.subtle` HMAC-SHA256) and Cloudflare bindings (`env.DB` for D1, `env.MEDIA_BUCKET` for R2) with zero Node-only modules inside `worker.mjs`.
2. **Preserving Atomic Inventory Reservations on D1 (`migrations/0001_init.sql` + `env.DB.batch([...])`):**
   - Cloudflare D1 uses async prepared statements (`env.DB.prepare(sql).bind(...).first()/all()/run()`) and executes `await env.DB.batch([stmt1, stmt2, ...])` as a single atomic SQLite transaction on the primary D1 instance.
   - To guarantee that a multi-statement reservation batch aborts and rolls back atomically if **any** selected SKU (including an overlapping 2-for-$100 pair) is already reserved, sold, or unpublished, we added the SQLite engine trigger `trg_reservations_require_available_artwork` alongside the partial unique index `idx_active_reservation_per_sku`:
     ```sql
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
     ```
   - When two buyers simultaneously request the same SKU or overlapping pairs (`[TSC-SQ-001, TSC-SQ-002]` and `[TSC-SQ-002, TSC-SQ-003]`), the second `env.DB.batch([...])` hits `RAISE(ABORT, 'SKU_UNAVAILABLE')` or `idx_active_reservation_per_sku`, rolling back the entire batch and leaving `TSC-SQ-003` available.
   - External manual sales (`venmo_business`, `paypal`, `cash`, `marketplace`) insert a `converted_to_sale` reservation inside their D1 `batch()`, sharing the exact same atomic trigger lock.
3. **Portable D1 + R2 Backup & Restoration (`studio-manager/src/d1-r2-adapter.mjs`):**
   - Because Cloudflare Workers cannot write local `.sqlite` files via `VACUUM INTO` on a local disk, `createD1AndR2BackupSnapshot(d1, r2)` exports all 9 D1 relational tables (`artworks`, `orders`, `order_items`, `reservations`, `payment_events`, `notifications`, `commissions`, `studio_expenses`, `audit_log`) AND copies all uploaded R2 photos (`uploads/*` and `private_uploads/*`) into an immutable R2 snapshot bundle (`backups/snap_<timestamp>/snapshot.json` + `backups/snap_<timestamp>/media/...`).
   - `restoreD1AndR2BackupSnapshot(d1, r2, snapshotId)` atomically restores all D1 tables in foreign-key dependency order via `d1.batch([...])` and restores all R2 photo objects.
4. **Unified Local + Edge Execution (`studio-manager/src/server.mjs`):**
   - `server.mjs` wraps local `node:sqlite` and a local R2 directory in `createD1DatabaseAdapter(db)` and `createR2BucketAdapter(dir)` and routes all API/Worker requests directly through `worker.fetch(webRequest, workerEnv)`.

---

## 3. Storefront Integration on `feature/studio-manager-phase-1`

- Minimal 2-line progressive enhancement added before `</body>` in `custom-wall-art.html`:
  ```html
  <!-- TallSlimCollins Studio Manager — Direct Sales & Commissions Progressive Enhancement (Phase 1) -->
  <script src="studio-manager/public/tsc-wall-art-widget.js" data-api-base="" defer></script>
  ```
- When hosted on GitHub Pages with the Worker on an isolated subdomain, set `data-api-base="https://tsc-studio-manager.<account>.workers.dev"` (or `https://api-staging.tallslimcollins.com`).
- Preserves all existing typography, colors, navigation, Schema.org JSON-LD, and commission examples while rendering **Division 01: Studio Works Available for Sale** and **Division 02: Commissions**.

---

## 4. Acceptance Test Suite Evidence (`node --test studio-manager/test/acceptance.test.mjs`)

All 6 automated acceptance test suites pass against the Cloudflare Workers + D1 + R2 runtime (`6 passed, 0 failed`):

- [x] **Test 1 — Seed Safety & Mobile Owner Workflow (D1 + R2):** All 7 CSV seed items remain unpublished `draft`s initially; unverified publish blocked (`400`); owner uploads photo to R2 (`POST /api/admin/upload-photo`), serves from `/studio-uploads/`, creates 8th piece (`TSC-SQ-007`), and toggles publish/price without Git commits.
- [x] **Test 2 — Server-Side Pricing Matrix:** Single `$75`, pair `$100`, three `$175`, two pairs `$200`, *Put Out to Pasture* `$225`, mixed basket `$325` before tax, and non-stacking individual reduction (`$65 + $75 = $140`) verified.
- [x] **Test 3 — D1 Atomic Batch Concurrency & Anti-Tampering:** Simultaneous checkouts for `TSC-ORIG-001` → `[201, 409]`; simultaneous overlapping pairs (`[TSC-SQ-001, TSC-SQ-002]` vs `[TSC-SQ-002, TSC-SQ-003]`) → `[201, 409]` with `TSC-SQ-003` rolled back cleanly; duplicate SKUs and client price overrides rejected (`400`).
- [x] **Test 4 — Hosted Stripe Test Transaction, Payment Verification, Receipts, Failed/Interrupted/Delayed/Expired Flows:**
  - Hosted test checkout page (`/test-stripe-checkout/:sessionId`) renders line items, order ID, and tax/total (`$246.94`).
  - Forged/mismatched amount webhook (`amount_total: 1000` vs `24694`) is flagged (`flagged_mismatch`) and does **not** mark the artwork sold.
  - Completed Stripe test transaction verifies `payment_status === 'paid'`, amount, and identifiers before marking `TSC-ORIG-001` `sold`.
  - Generates **exactly one** `customer_receipt` (with Order ID, line items, tax, and private Memphis pickup coordination instructions) and **exactly one** `owner_alert` (`info@tallslimcollins.com`).
  - Declined card payment (`payment_intent.payment_failed`) records `payment_failed`; interrupted checkout (`?checkout=cancelled`) displays clear buyer status; expired session (`checkout.session.expired`) releases reservation back to `available`.
  - Delayed/missing webhook (`simulate_delayed_webhook: true`) is reconciled via Stripe Session API (`POST /api/admin/reconcile`), confirming payment, marking stock `sold`, and dispatching the customer receipt.
- [x] **Test 5 — Security, Commissions, and D1 + R2 Database & Photo Backup/Restore:** Unauthorized admin calls return `401`; public artwork photo + private commission inquiry photo uploaded to R2; `POST /api/admin/backup` snapshots all 9 D1 tables + 2 R2 photos; simulated deletion of R2 photo (`404`) and D1 SKU (`TSC-SQ-006`) is 100% restored via `POST /api/admin/restore` (`200 OK`).
- [x] **Test 6 — Storefront Integration, iPhone Viewport Readiness, SEO Preservation & Secret Protection:** `custom-wall-art.html` preserves canonical URL, JSON-LD, and archive navigation; widget enforces `min-height: 44px` touch targets and `font-size: 16px` mobile inputs; `.env` and `PRINTIFY_KEY.txt` return `403 Forbidden`.

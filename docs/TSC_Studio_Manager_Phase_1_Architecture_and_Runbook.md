# TSC Studio Manager — Phase 1 Architecture, Cost, Runbook & Acceptance Report

**Branch:** `feature/studio-manager-phase-1`  
**Tracker:** [GitHub Issue #1](https://github.com/Tallslimcollins/tallslimcollins-site/issues/1)  
**Mode:** Stripe Test Mode Only (`sk_test_...` enforced; `sk_live_...` rejected in code)

---

## 1. Existing Repository & Hosting Assessment

1. **Current Production Hosting:**
   - `tallslimcollins.com` resolves to GitHub Pages (`185.199.108.153` – `185.199.111.153`) served directly from the `main` branch via `CNAME` (`tallslimcollins.com`) and `.nojekyll`.
   - The front-end is zero-framework static HTML5/CSS3/vanilla JS with embedded Schema.org JSON-LD (`LocalBusiness`, `ArtGallery`, `Service`, `Product`/`VisualArtwork`), Google Analytics 4 (`G-K0EF9GFWT9`), and WebP-optimized imagery.
2. **Current Payment & Inquiry Mechanisms:**
   - `index.html` uses FormSubmit AJAX (`https://formsubmit.co/ajax/info@tallslimcollins.com`) with a `mailto:` fallback for Dispatch list signups.
   - `custom-wall-art.html` currently features *"Put Out to Pasture"* (`TSC-ORIG-001`, 23" × 38" × 1.5", `$225`) with a Facebook Marketplace link and `mailto:info@tallslimcollins.com` links intercepted by a copy-to-clipboard + Gmail compose toast script.
3. **Uncommitted Local Work Protected:**
   - Three untracked asset files (`assets/future-concepts/tsc-country-toile-concept.png`, `assets/future-concepts/tsc-country-toile-fullres.jpg`, `assets/storefronts/navets-flapper-bomber.jpg`) were preserved untouched on disk.
   - Root `index.html` and `custom-wall-art.html` remain 100% untouched on disk pending owner line-by-line review; the staging preview server (`studio-manager/src/server.mjs`) injects `tsc-wall-art-widget.js` dynamically at runtime.

---

## 2. Backend, Database, Auth & Hosting Architecture Decision

Because GitHub Pages serves static files only, the "cash register" requires an HTTPS API endpoint with durable ACID transactional storage to enforce atomic single-unit SKU locking and verify raw Stripe webhooks.

| Layer | Phase 1 Implementation (`studio-manager/`) | Production / Public Staging Target ($0/mo) |
| :--- | :--- | :--- |
| **Frontend Storefront** | Existing static `tallslimcollins.com` (`custom-wall-art.html`) + progressive enhancement widget (`studio-manager/public/tsc-wall-art-widget.js`) | Remains on **GitHub Pages (`$0/mo`)** — zero framework rewrite, zero SEO regression |
| **API & Webhook Service** | Zero-dependency Node.js 22 (`node:http`, `node:crypto`, `node:fs`) in `studio-manager/src/server.mjs` | **Option A (Recommended, `$0/mo`):** Cloudflare Workers + D1 (SQLite) + R2 on `api.tallslimcollins.com`<br>**Option B (`$0/mo`):** Self-hosted Node 22 + `node:sqlite` behind Cloudflare Tunnel |
| **Transactional Storage** | Built-in `node:sqlite` (`WAL` mode, `BEGIN IMMEDIATE` write lock, partial unique index `idx_active_reservation_per_sku`) | SQLite / Cloudflare D1 (identical SQL schema in `studio-manager/src/db.mjs`) |
| **Owner Authentication** | Timing-safe password verification + HMAC-SHA256 signed `HttpOnly; SameSite=Strict` session cookie & `Bearer` token | Same + optional Cloudflare Access OTP gate on `/admin` (`$0/mo` for up to 50 users) |
| **Checkout & Payments** | Stripe-hosted Checkout Sessions (`mode=payment`, `payment_method_types=['card']`, 30-min `expires_at`, server-side pricing & `Idempotency-Key`) | Stripe Test Mode now; Live Mode gated on owner tax & policy sign-off |

### Monthly Operating Cost
- **Fixed Monthly Infrastructure Cost:** **`$0.00 / month`** (GitHub Pages free + Cloudflare Workers/D1/R2 free tier or local Node 22 host).
- **Transaction Cost:** **`2.9% + $0.30`** per successful Stripe card charge (charged by Stripe only when revenue is collected; `$0` for manually recorded Cash/Venmo/PayPal/Marketplace entries in Studio Manager).
- **New Recurring Subscriptions:** **None (`$0.00`).**

---

## 3. Environment Secrets & Local / Staging Startup

Never commit secrets to GitHub. Configure environment variables server-side only:

```powershell
$env:TSC_ADMIN_PASSWORD = "<strong-owner-password>"
$env:STRIPE_SECRET_KEY = "sk_test_..."          # Live keys (sk_live_...) are hard-blocked in Phase 1
$env:STRIPE_WEBHOOK_SECRET = "whsec_..."        # Stripe CLI or dashboard test webhook secret
$env:TSC_MEMPHIS_TAX_RATE_BPS = "975"           # 9.75% Memphis / Shelby County TN default test rate (confirm with TN Dept of Revenue)
$env:PORT = "8787"

node studio-manager/src/server.mjs
```

- **Staged Storefront Preview:** `http://localhost:8787/custom-wall-art.html`
- **Private Studio Manager Admin:** `http://localhost:8787/admin`
- **Run Automated Acceptance Tests:** `node --test studio-manager/test/acceptance.test.mjs`

---

## 4. Backup, Restore & Rollback Procedure

1. **Automated / On-Demand SQLite Backup:**
   - Click **Create SQLite Backup** in `/admin` or call `POST /api/admin/backup`.
   - Executes `VACUUM INTO 'studio-manager/data/backups/studio-manager-backup-<timestamp>.sqlite'`, producing a transactionally consistent single-file snapshot even while the database is online in WAL mode.
2. **CSV Exports:**
   - `/api/admin/export/inventory`
   - `/api/admin/export/orders`
   - `/api/admin/export/tax`
3. **Database Restore Procedure:**
   - Stop the Studio Manager process.
   - Copy the verified backup file over `studio-manager/data/studio-manager.sqlite` (removing `-wal` and `-shm` sidecars if present).
   - Start `node studio-manager/src/server.mjs` and verify via `/api/admin/dashboard`.
4. **Storefront Rollback Procedure:**
   - Because `custom-wall-art.html` on `main` is unmodified and progressive enhancement is loaded via a single `<script src="/studio-manager/tsc-wall-art-widget.js" defer></script>` tag, removing that single `<script>` tag or reverting the branch commit restores the static page instantaneously with zero downtime.

---

## 5. Acceptance Test Evidence Summary (`node --test studio-manager/test/acceptance.test.mjs`)

- [x] **Test 1 — Seed Safety & Mobile Owner Workflow:** All 7 CSV items seed as `draft` (`published = 0`). Unverified items without photos/titles cannot be published (`400`). Owner can upload a verified photo, add an 8th piece (`TSC-SQ-007`), publish/unpublish, and update prices/prior prices without Git commits.
- [x] **Test 2 — Server-Side Pricing Matrix:** Single square (`$75.00`), Pair of eligible squares (`$100.00`), Three squares (`$175.00`), Two pairs (`$200.00`), *Put Out to Pasture* (`$225.00`), Mixed basket (`$325.00` before tax), and non-stacking of individually discounted pieces (`prior_price_cents`) verified.
- [x] **Test 3 — Concurrency & Anti-Tampering:** Simultaneous checkout requests for `TSC-ORIG-001` result in `[201, 409]`. Simultaneous overlapping pair requests (`[TSC-SQ-001, TSC-SQ-002]` vs `[TSC-SQ-002, TSC-SQ-003]`) result in `[201, 409]` with `TSC-SQ-003` cleanly remaining `available`. Duplicate SKUs and client price overrides return `400`.
- [x] **Test 4 — Webhook Lifecycle, External Sales, Refunds & Pickup:** Signed `checkout.session.completed` transitions stock `reserved` → `sold`, updates Schema.org availability to `SoldOut`, and dispatches 1 customer receipt + 1 owner alert. Duplicate webhook (`evt_test_paid_001`) is ignored (`duplicate_ignored`). Out-of-order `checkout.session.expired` after payment is ignored (`ignored_already_paid`). External manual sales are blocked while a SKU is reserved (`409`) and lock stock when recorded on available SKUs (`201`). Refunds keep stock `sold` until owner confirms `confirm_return_condition: true`. Permanent deletion of sold artwork is blocked (`409`).
- [x] **Test 5 — Security, Malicious Uploads, Commissions & Backup/Restore:** Unauthenticated `/api/admin/*` requests return `401`. Public order lookup without a 48-char token returns `403`. Script/XSS payload disguised as `.png` is rejected by magic-byte inspection (`400`). Commission inquiries validate fields, return `info@tallslimcollins.com` fallback on error, and block commission checkout (`409`) until the owner sets an accepted quote. `VACUUM INTO` backup and restore verified.

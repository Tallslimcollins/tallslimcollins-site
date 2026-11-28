# TSC Studio Manager — Phase 1 Architecture, Cost, Runbook & Acceptance Report (Milestone A3 Hardened)

**Branch:** `feature/studio-manager-phase-1`  
**Tracker:** [GitHub Issue #1](https://github.com/Tallslimcollins/tallslimcollins-site/issues/1)  
**Mode:** Stripe Test Mode Only (`sk_test_...` enforced; `sk_live_...` hard-blocked in code)

---

## 1. Milestone A3 Hardening Summary (Addressing All 5 Independent Source Review Items)

1. **Web-Native Stripe REST Adapter & Zero Node-Only Dependencies in Worker Graph:**
   - Extracted pure Web-Standard modules (`studio-manager/src/pricing.mjs`, `studio-manager/src/stripe-web.mjs`, `studio-manager/src/backup-service.mjs`, `studio-manager/src/notification-service.mjs`, `studio-manager/src/static-assets.mjs`) so `studio-manager/src/worker.mjs` and its entire import graph contain **zero `node:*` imports** and bundle cleanly into the Cloudflare `workerd` runtime.
   - `defaultWorker` in `worker.mjs` automatically initializes `createWebStripeAdapter({ secretKey: env.STRIPE_SECRET_KEY, baseUrl, allowLocalMock })` using Web-Standard `fetch('https://api.stripe.com/v1/checkout/sessions')` with `Idempotency-Key`.
   - Enforces a **`>= 35-minute` (`2100s`) reservation expiry buffer** (`MIN_STRIPE_EXPIRY_BUFFER_SEC`) so network latency never violates Stripe's 30-minute minimum `expires_at` cutoff.
   - Standalone Worker explicitly serves `/admin`, `/studio-manager/public/tsc-wall-art-widget.js`, `/studio-manager/tsc-wall-art-widget.js`, and returns a valid `404 JSON Response` (`new Response(...)`) for unmatched routes.
2. **Simulator Lockdown & Fail-Closed Security Hardening:**
   - `/test-stripe-checkout/*` and `POST /api/test-stripe/complete` are **hard-blocked (`403 Forbidden — SIMULATOR_DISABLED`)** whenever `STRIPE_SECRET_KEY` (`sk_test_...`) is configured, or `TSC_ALLOW_LOCAL_STRIPE_MOCK !== 'true'` (`"false"` by default in `wrangler.toml`), or the request host is not `localhost` / `127.0.0.1`.
   - Removed the fallback webhook secret in `worker.mjs`: if `env.STRIPE_WEBHOOK_SECRET` is unset, `POST /api/webhooks/stripe` fails closed (`503 WEBHOOK_SECRET_NOT_CONFIGURED`).
   - If `env.TSC_ADMIN_PASSWORD` is unset or shorter than 12 characters, `/api/admin/*` fails closed (`503 ADMIN_AUTH_NOT_CONFIGURED`).
   - HTTPS requests (`https:` or `x-forwarded-proto: https`) append `; Secure` to `Set-Cookie: tsc_admin_token=...; HttpOnly; Path=/; SameSite=Strict; Secure`.
   - Added D1-backed sliding-window rate limiting (`rate_limits` table) on `/api/admin/login` (`429 Too Many Requests` after 5 failed attempts per 15 minutes), `/api/commissions/inquire`, and `/api/checkout/session`, plus strict CORS origin allowlisting (`TSC_ALLOWED_ORIGINS`).
3. **Actual Notification Delivery Lifecycle (`queued` → `sent` / `pending` / `failed`):**
   - `processStripeWebhookEventD1` inserts `customer_receipt` and `owner_alert` into `notifications` with `delivery_status = 'queued'` (never falsely inserted as `'sent'`) and `orders.customer_receipt_sent = 0, owner_alert_sent = 0`.
   - `dispatchQueuedNotificationsD1(d1, env)` transmits each notification via `env.RESEND_API_KEY` (`https://api.resend.com/emails`), `env.TSC_NOTIFICATION_WEBHOOK_URL`, or `env.NOTIFICATION_TRANSPORT`.
   - Only when the delivery provider confirms receipt (`HTTP 2xx` + `provider_message_id`) does `delivery_status` transition to `'sent'` and `delivered_at` / `customer_receipt_sent = 1` update. Failed deliveries record `delivery_status = 'failed'` with `error_message` and `attempt_count + 1` and are retried via `POST /api/admin/notifications/retry` or `POST /api/admin/reconcile`.
4. **Hardened D1 + R2 Backup/Restore & Anti-Resurrection of Post-Backup Sold Inventory:**
   - Added `studio_settings` table (`maintenance_mode`, `requires_post_restore_reconciliation`, `last_backup_snapshot_id`, `last_backup_at`).
   - Public checkout (`POST /api/checkout/session`) is blocked (`503 MAINTENANCE_LOCK_ACTIVE`) whenever `maintenance_mode === '1'` or `requires_post_restore_reconciliation === '1'`.
   - `POST /api/admin/restore` requires `maintenance_mode === '1'` (`409` if not in maintenance mode), enforces a 24-hour snapshot freshness check unless `allow_older_snapshot: true`, takes an automatic `prerestore_safety_*` backup first, and **preserves all paid orders (`payment_state = 'paid'`) and sold artworks (`stock_state = 'sold', quantity = 0`)** so restoring an older snapshot never resurrects sold stock.
   - Exiting Maintenance Mode after a restore is blocked (`409`) until `POST /api/admin/reconcile` runs against Stripe (including scanning `stripe.listRecentSessions()` to lock any SKUs paid on Stripe after the snapshot was taken).
5. **Cloudflare Free Tier & Stripe Sandbox Readiness:**
   - **Cloudflare Free Allowances & Prerequisites:** Workers Free (`100,000` req/day), D1 Free (`5 GB` total storage, `5M` rows read/day, `100k` rows written/day), R2 Free (`10 GB` storage/month, `1M` Class A ops/month, `10M` Class B ops/month, `$0` egress; Cloudflare requires a payment method on file in the Cloudflare dashboard to activate R2 even on the `$0/mo` free tier).
   - **Tallslimcollins Design Stripe Sandbox Notes:** Configured to use the dedicated **Tallslimcollins Design** sandbox (`sk_test_...`, `whsec_...`) only. Before production launch, update the sandbox/account business URL from the Home Revival domain to `https://tallslimcollins.com` in the Stripe Dashboard.

---

## 2. Isolated Cloudflare Staging Provisioning & Secret Commands

No credentials are stored in the repository. To provision and deploy the isolated `tsc-studio-manager-staging` Worker:

```powershell
cd studio-manager

# 1. Authenticate Wrangler (one-time interactive browser login)
npx.cmd wrangler login

# 2. Create isolated staging D1 database and R2 bucket
npx.cmd wrangler d1 create tsc-studio-manager-staging
# (Copy the returned database_id into studio-manager/wrangler.toml under [[env.staging.d1_databases]])
npx.cmd wrangler r2 bucket create tsc-studio-media-staging

# 3. Apply D1 SQL schema migration to staging
npx.cmd wrangler d1 migrations apply tsc-studio-manager-staging --env staging --remote

# 4. Set isolated staging secrets (never in files or Git)
npx.cmd wrangler secret put TSC_ADMIN_PASSWORD --env staging
npx.cmd wrangler secret put STRIPE_SECRET_KEY --env staging       # Tallslimcollins Design sandbox sk_test_...
npx.cmd wrangler secret put STRIPE_WEBHOOK_SECRET --env staging   # Sandbox webhook whsec_...
npx.cmd wrangler secret put RESEND_API_KEY --env staging          # Optional email receipt delivery key

# 5. Deploy isolated staging Worker (*.workers.dev only — zero production DNS change)
npx.cmd wrangler deploy --env staging
```

# TallSlimCollins Studio — Live Stripe, Google Merchant Center, Meta Feed & Store Policies SSOT

> **DECEMBER 14, 2026 — CURRENT FULFILLMENT RULE (supersedes all earlier shipping instructions below):** All physical wall art sold directly by TallSlimCollins Studio is Memphis local only: free studio pickup by appointment or $40 local delivery by arrangement; no shipping. Existing artwork prices and single-sale restrictions remain unchanged. The seven current website Stripe links now offer free pickup only with a checkout message directing customers to contact the studio for $40 delivery. A dedicated $40 local delivery checkout rate still needs to be configured in Stripe Dashboard. Do not restore nationwide shipping or old rates. External merchandise storefronts retain their own shipping policies.



**Last Verified:** December 4, 2026  
**Business Lane:** TallSlimCollins Studio (`tallslimcollins.com`) — strictly separate from Home Revival by Stevan Collins Lazich (`stevancollinslazich.com`)  
**Repository:** `Tallslimcollins/tallslimcollins-site` (branch `main`, GitHub Pages live at `https://tallslimcollins.com`)  
**Key Live Commits (`origin/main`):**
- `4e1d233` (and 12 prior commits) — Meta Pixel `1878397962803415` (*TSC Product dataset*) across site pages
- `dce030d` — Added 3 store policy pages (`shipping-policy.html`, `return-policy.html`, `privacy-terms.html` with GA + Meta Pixel), footer links, synced `custom-wall-art.html` & `index.html` JSON-LD, updated `sitemap.xml` & `merchant-feed.xml`
- `b2c41eb` — Updated six 16"×16" stretched fabric works to `$20.00` flat-rate US shipping (plus free local Memphis pickup)
- `a75dbb0` — Wired all 7 new Dashboard-editable Stripe Payment Links into `custom-wall-art.html`

---

## 1. Live Store Policy URLs & Locked Commerce Terms (`[live]`)

All three policy pages are live (`HTTP 200 OK`), linked in site footers (`index.html`, `custom-wall-art.html`, `custom-merch-design.html`), indexed in `sitemap.xml`, and linked inside Stripe Checkout & Google Merchant Center:

| Policy | Live Public URL | Locked Terms |
| :--- | :--- | :--- |
| **Shipping & Local Pickup** | `https://tallslimcollins.com/shipping-policy.html` | **16"×16" works (`$75`):** `$20.00` flat-rate US shipping (2–3 business days handling + 3–7 business days transit = 5–10 business days). **Oversized 23"×38" (*Put Out to Pasture*, `$225`):** `$40.00` flat-rate US shipping (2–4 business days handling + 3–7 business days transit = 5–11 business days). **Local Memphis Studio Pickup:** Free (`$0.00`) by private email appointment on all 7 works (no walk-in street address published). |
| **14-Day Return & Refund** | `https://tallslimcollins.com/return-policy.html` | **14 calendar days** from delivery or pickup; new, unaltered condition; `$0` restocking fee; customer pays mail return shipping (or free Memphis drop-off by appointment); original outbound shipping non-refundable unless damaged in transit; refund to original Stripe payment method within **5–7 business days** of receipt/inspection; 48-hour photo claim for transit damage; custom commissions final sale once fabrication begins. |
| **Privacy, Terms & Contact** | `https://tallslimcollins.com/privacy-terms.html` | USD pricing, **tax-exclusive** (applicable sales tax added at checkout); Stripe descriptor **`TALLSLIMCOLLINS`**; GA (`G-K0EF9GFWT9`) + Meta Pixel (`1878397962803415`) disclosed; no data sold; Contact: `info@tallslimcollins.com` + on-site inquiry forms (`#terms`, `#privacy`, `#contact` anchors live). |

---

## 2. Live Direct-Sale Artwork Catalog & Stripe Payment Links (`[live]`)

All 7 buttons on `https://tallslimcollins.com/custom-wall-art.html` point to **Dashboard-editable, single-product, single-use (`Limit payments = 1`) Stripe Payment Links** with uploaded artwork photos, descriptions, US shipping address collection, matching shipping rates, and automatic TN tax calculation.

> **Locked Pricing Rule (Stevan, Dec 4, 2026):** **NO 2-for-$100 bundle discount.** All six 16"×16"×1.5" stretched fabric works are strictly **`$75.00` each** (+ `$20.00` US shipping or `$0` Memphis pickup, + applicable sales tax). Do not re-introduce any 2-for-$100 offer on the site, feeds, or future `studio-manager` deployments.

| SKU | Artwork Title | Dimensions | Price (excl. tax) | US Shipping / Pickup | Landing Anchor (`tallslimcollins.com`) | Live Stripe Payment Link (`buy.stripe.com`) |
| :--- | :--- | :--- | ---: | :--- | :--- | :--- |
| `TSC-ORIG-001` | **Put Out to Pasture** | 23" × 38" × 1.5" | `$225.00` | `$40.00` US / `$0` Memphis Pickup | `https://tallslimcollins.com/custom-wall-art.html#put-out-to-pasture` | `https://buy.stripe.com/6oUeVd8Vc7vF0Imb043Ru0a` |
| `TSC-SQ-001` | **Jerry Lee Lewis** | 16" × 16" × 1.5" | `$75.00` | `$20.00` US / `$0` Memphis Pickup | `https://tallslimcollins.com/custom-wall-art.html#tsc-sq-001` | `https://buy.stripe.com/cNi9AT5J06rB0Im1pu3Ru0h` |
| `TSC-SQ-002` | **Elvis** | 16" × 16" × 1.5" | `$75.00` | `$20.00` US / `$0` Memphis Pickup | `https://tallslimcollins.com/custom-wall-art.html#tsc-sq-002` | `https://buy.stripe.com/aFa00jfjA5nxgHk5FK3Ru0f` |
| `TSC-SQ-003` | **Screamin’ Jay Hawkins** | 16" × 16" × 1.5" | `$75.00` | `$20.00` US / `$0` Memphis Pickup | `https://tallslimcollins.com/custom-wall-art.html#tsc-sq-003` | `https://buy.stripe.com/14A4gz0oG3fp2Qu3xC3Ru0e` |
| `TSC-SQ-004` | **Bo Diddley** | 16" × 16" × 1.5" | `$75.00` | `$20.00` US / `$0` Memphis Pickup | `https://tallslimcollins.com/custom-wall-art.html#tsc-sq-004` | `https://buy.stripe.com/fZu3cvfjAdU38aO2ty3Ru0b` |
| `TSC-SQ-005` | **Ike & Tina** | 16" × 16" × 1.5" | `$75.00` | `$20.00` US / `$0` Memphis Pickup | `https://tallslimcollins.com/custom-wall-art.html#tsc-sq-005` | `https://buy.stripe.com/6oU8wP4EW17h4YC6JO3Ru0g` |
| `TSC-SQ-006` | **James Brown** | 16" × 16" × 1.5" | `$75.00` | `$20.00` US / `$0` Memphis Pickup | `https://tallslimcollins.com/custom-wall-art.html#tsc-sq-006` | `https://buy.stripe.com/28EbJ13AS3fp9eS1pu3Ru0d` |

> **Note for Meta Commerce / Instagram Shop / Pinterest Agents:**
> - **Product Data Feed URL:** `https://tallslimcollins.com/merchant-feed.xml` (valid RSS 2.0 XML with `g:` namespace attributes — directly compatible with **Google Merchant Center**, **Meta Commerce Manager**, and **Pinterest Catalogs**).
> - **Meta Pixel ID:** `1878397962803415` (installed across all pages including the 3 policy pages).
> - **External POD Storefronts (separate checkout & policies — do NOT mix into the `tallslimcollins.com` Merchant Center feed):**
>   - Artist Shop: `https://tallslimcollins.shop` *(never label "Threadless")*
>   - NAVETS LAZICH: `https://navets.tallslimcollins.shop`
>   - PopUpCollins: `https://popup.tallslimcollins.shop`

---

## 3. Stripe Live Configuration Summary (`Tallslimcollins Studio`)

- **[live] Account & Business Identity:**
  - Mode: **Live Mode** (Payments & Payouts Active, Automatic Daily USD payouts, zero holds/reserves, zero monthly subscriptions or paid add-ons).
  - Website: `https://tallslimcollins.com` · Support Email: `info@tallslimcollins.com` · Statement Descriptor: `TALLSLIMCOLLINS`.
  - Public URLs configured: Support (`.../privacy-terms.html#contact`), Privacy (`.../privacy-terms.html#privacy`), Terms (`.../privacy-terms.html#terms`).
- **[live] Branding & Checkout Policies:**
  - Branding: TallSlimCollins seal/logo uploaded, Brand color `#517A71` (Deep Sage), Accent `#C5A059` (Antique Gold).
  - Store Policies ON: 14-day Return & Refund policy (`https://tallslimcollins.com/return-policy.html`), Terms & Privacy links ON, Contact Info shows email + website only (phone & street address hidden on Checkout).
- **[live] Payment Methods (6 US-relevant ON / 32 OFF):**
  - **ON (6 US-only):** Cards, Apple Pay, **Google Pay** (enabled Dec 3), Link, Cash App Pay, Amazon Pay.
  - **OFF (32):** **Affirm** & **Klarna** (disabled Dec 3 — reserved for future `$650+` works), all 6 non-US wallets (`MB WAY`, `Satispay`, `Bancontact`, `BLIK`, `EPS`, `Pix` disabled Dec 4), Afterpay/Clearpay, ACH Direct Debit.
- **[live] Fraud / Radar Standard (Pay-As-You-Go — ZERO paid add-ons):**
  - Free built-in rules **ON**: `3D Secure` (`Request 3DS`), `Block CVC mismatch`, `Block ZIP/postal mismatch`, `Default Stripe block lists` (plus active Fraudulent Dispute & Fraudulent Non-Card risk controls).
- **[live] Tax (Pay-As-You-Go — `$0/month` subscription):**
  - `Include tax in prices` = **No (tax-exclusive)**; `Taxes on shipping` = **Determine automatically**.
  - **Tennessee** registration = **Collecting** (Tax Basic pay-as-you-go: `0.5%` on TN Payment Link orders, `$0.00` on out-of-state orders; Automatic Tax Filing = **OFF**, annual TNTAP filing due Jan 20).
  - All 7 active products in Stripe Product Catalog have uploaded artwork photos, synced descriptions, and tax code `General - Tangible Goods` (`txcd_99999999`).
- **[live] Active Shipping Rates (3 total; old `$0` Free US Shipping archived):**
  1. `Standard US Shipping` — `$20.00 USD` (5–10 business days, tax: Determine automatically)
  2. `Oversized Flat-Rate US Shipping` — `$40.00 USD` (5–11 business days, tax: Determine automatically)
  3. `Local Memphis Studio Pickup (By Appointment)` — `$0.00 USD` (1–2 business days)
- **[live] Receipts & Alerts:** Customer **Successful payment receipts = ON** & **Refund receipts = ON** (`info@tallslimcollins.com` reply-to); Owner alerts (`tallslimcollins@gmail.com`) = **ON** for payments, disputes, fraud, **elevated-risk payments**, and payouts.

---

## 4. Google Merchant Center Configuration (`Tallslimcollins Studio`, ID `5332843006`)

- **[live] Website:** `https://tallslimcollins.com` — **Verified and Claimed**.
- **[live] Primary Feed (`PRODUCTS SOURCE 1`):** `https://tallslimcollins.com/merchant-feed.xml` (daily 12:00 AM fetch; last manual fetch Dec 3, 2026 11:05 PM CST — **7 updated products, 0 errors, all attributes recognized**).
  - `Free_local_listings` and `Local_inventory_ads` are explicitly excluded so no public home/walk-in Google Business Profile storefront is required.
- **[live] Shipping Policies (2 Complete US policies; old `"Agent Assisted policy 03 : 25"` deleted):**
  1. `Standard US Shipping` — Flat `$20.00 USD`, 2–3d handling + 3–7d transit (**5–10 business days**), filtered by `shipping_label = standard-us-shipping` (**6 products**).
  2. `Oversized Wall Art US Shipping` — Flat `$40.00 USD`, 2–4d handling + 3–7d transit (**5–11 business days**), filtered by `shipping_label = oversized-wall-art` (**1 product**).
- **[live] Return Policy (`Standard for United States` — Verified, 7 products):** **14 days**, By mail / Customer responsibility, `$0` restocking fee, **7-day** refund processing, URL `https://tallslimcollins.com/return-policy.html`.
- **[needs-review] Policy Review Status:** Active **Misrepresentation** flag from Nov 30, 2026 is currently **Under review** (no duplicate review clicked). Once that review resolves (or if it opens **Request review**), all website, feed, Merchant Center, and Stripe settings now match 100%.

---

## 5. Remaining Housekeeping (`[needs-review]`)

1. **Stripe Payment Links:** Deactivate the 7 legacy `Nov 29` API links so only the 7 new Dec 3–4 links remain active.
2. **Merchant Center Access:** Accept pending `info@tallslimcollins.com` email-access invite in inbox.
3. **TNTAP Housekeeping:** Log into `tntap.tn.gov/eservices/` to update business location address and check the Shopify-era balance ahead of annual Jan 20 filing.
4. **Future Milestone A/B (`studio-manager`):** Worktree branch `tsc_stripe_merchant_setup` / `feature/studio-manager-phase-1` remains parked untouched for later iPhone inventory publishing + direct Printify fulfillment (**must strip the legacy `2-for-$100` bundle pricing before ever deploying**).

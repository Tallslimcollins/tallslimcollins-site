/**
 * TallSlimCollins Studio — Non-Destructive Direct Sales & Commissions Widget
 * Progressive enhancement for custom-wall-art.html:
 * - Preserves existing typography, colors, navigation, and portfolio sections.
 * - Supports configurable API origin via `data-api-base` or `window.TSC_STUDIO_API_BASE`
 *   (allowing static GitHub Pages frontend to call the Cloudflare Workers + D1 + R2 backend).
 * - Enforces the two approved public divisions:
 *   1. Studio Works Available for Sale (live inventory, 2-for-$100 pair selector, Stripe Checkout, local Memphis pickup only)
 *   2. Commissions (tested commission inquiry form with accessible validation and visible info@tallslimcollins.com fallback)
 * - Disables checkout safely if the inventory service is unreachable rather than using stale stock.
 * - Updates Product JSON-LD availability dynamically so sold works are never labeled InStock.
 */
(function () {
  const scriptEl = document.currentScript || document.querySelector('script[src*="tsc-wall-art-widget.js"]');
  const API_BASE = String(
    window.TSC_STUDIO_API_BASE || (scriptEl && scriptEl.getAttribute('data-api-base')) || ''
  ).replace(/\/+$/, '');

  const apiUrl = path => `${API_BASE}${path}`;
  const fmtUsd = cents => '$' + (Number(cents || 0) / 100).toFixed(2);
  const selectedSkus = new Set();
  let catalogData = null;

  function injectMobileStyles() {
    if (document.getElementById('tsc-studio-widget-styles')) return;
    const style = document.createElement('style');
    style.id = 'tsc-studio-widget-styles';
    style.textContent = `
      #tsc-live-studio-manager-mount .btn { min-height: 44px; }
      #tsc-live-studio-manager-mount input,
      #tsc-live-studio-manager-mount textarea { font-size: 16px; min-height: 44px; }
      @media (max-width: 768px) {
        .tsc-basket-bar { flex-direction: column; align-items: stretch !important; }
        .tsc-basket-bar .btn { width: 100%; }
      }
    `;
    document.head.appendChild(style);
  }

  function updateJsonLdAvailability(artworks) {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    scripts.forEach(scr => {
      try {
        const data = JSON.parse(scr.textContent);
        const graph = Array.isArray(data['@graph']) ? data['@graph'] : [data];
        let modified = false;
        graph.forEach(node => {
          if (node.sku) {
            const match = artworks.find(a => a.sku === node.sku);
            if (match && node.offers) {
              node.offers.availability = match.schema_availability;
              modified = true;
            }
          }
        });
        if (modified) scr.textContent = JSON.stringify(data, null, 2);
      } catch (_) {}
    });
  }

  async function renderOrderReturnBanner() {
    const params = new URLSearchParams(window.location.search);
    const token = params.get('order_token');
    const checkoutState = params.get('checkout') || '';
    if (!token) return;

    const target = document.getElementById('put-out-to-pasture') || document.querySelector('.page-hero');
    if (!target) return;

    const banner = document.createElement('div');
    banner.id = 'tsc-order-status-banner';
    banner.style.cssText = 'background:#243B35;color:#F4F1EA;border:2px solid #C5A059;border-radius:8px;padding:18px 22px;margin:20px auto;max-width:1132px;';
    banner.innerHTML = '<strong>Checking your order status...</strong>';
    target.parentNode.insertBefore(banner, target);

    try {
      const res = await fetch(apiUrl(`/api/order/status?token=${encodeURIComponent(token)}&checkout=${encodeURIComponent(checkoutState)}`));
      const data = await res.json();
      if (!res.ok) {
        banner.innerHTML = `<strong>Order Status:</strong> Could not load order details. Please contact <a href="mailto:info@tallslimcollins.com" style="color:#DFC08C;text-decoration:underline;">info@tallslimcollins.com</a>.`;
        return;
      }
      const isCancelled = checkoutState === 'cancelled' && data.payment_state !== 'paid';
      const heading = data.payment_state === 'paid'
        ? 'Thank You — Your Studio Artwork is Reserved for Local Memphis Pickup'
        : isCancelled
          ? 'Checkout Interrupted — Payment Was Not Completed'
          : 'Order Pending Confirmation';
      banner.innerHTML = `
        <div style="font-family:var(--font-mono);font-size:0.78rem;color:#DFC08C;text-transform:uppercase;">Order Reference: ${data.order_id} · Payment Status: ${data.payment_state.toUpperCase()}</div>
        <h3 style="font-family:var(--font-display);font-size:1.6rem;margin:6px 0;">${heading}</h3>
        <p style="font-size:0.95rem;margin-bottom:8px;">${data.pickup_instructions}</p>
        <div style="font-size:0.86rem;color:#DFC08C;">Total: ${fmtUsd(data.total_cents)} (includes ${fmtUsd(data.tax_cents)} TN sales tax) · Contact: <a href="mailto:info@tallslimcollins.com" style="color:#FFF;text-decoration:underline;">info@tallslimcollins.com</a></div>
      `;
    } catch (_) {
      banner.innerHTML = '<strong>Order Status:</strong> Unable to reach studio server. Please email <a href="mailto:info@tallslimcollins.com" style="color:#DFC08C;text-decoration:underline;">info@tallslimcollins.com</a>.';
    }
  }

  function buildStorefrontSection() {
    const existingSection = document.getElementById('put-out-to-pasture');
    if (!existingSection) return null;

    let mount = document.getElementById('tsc-live-studio-manager-mount');
    if (!mount) {
      mount = document.createElement('div');
      mount.id = 'tsc-live-studio-manager-mount';
      existingSection.parentNode.insertBefore(mount, existingSection.nextSibling);
    }
    return mount;
  }

  async function updateBasketSummary() {
    const summaryEl = document.getElementById('tsc-basket-summary');
    const checkoutBtn = document.getElementById('tsc-checkout-btn');
    if (!summaryEl || !checkoutBtn) return;

    const skus = Array.from(selectedSkus);
    if (skus.length === 0) {
      summaryEl.innerHTML = 'Select one or more available studio works above to see your total (including the <strong>Any 2 Eligible 16"×16" Works for $100</strong> studio pair price and Memphis sales tax).';
      checkoutBtn.disabled = true;
      checkoutBtn.style.opacity = '0.5';
      return;
    }

    try {
      const res = await fetch(apiUrl('/api/checkout/quote'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus })
      });
      const data = await res.json();
      if (!res.ok) {
        summaryEl.innerHTML = `<span style="color:#C0392B;font-weight:700;">${data.error || 'Could not calculate quote.'}</span>`;
        checkoutBtn.disabled = true;
        return;
      }
      const p = data.pricing;
      summaryEl.innerHTML = `
        <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:center;">
          <span><strong>Selected (${skus.length}):</strong> ${skus.join(', ')}</span>
          <span>Subtotal: ${fmtUsd(p.subtotal_cents)}</span>
          ${p.discount_cents > 0 ? `<span style="color:#243B35;font-weight:700;">2-for-$100 Pair Savings: -${fmtUsd(p.discount_cents)}</span>` : ''}
          <span>Est. Memphis/TN Tax: ${fmtUsd(p.tax_cents)}</span>
          <span style="font-size:1.1rem;font-weight:700;color:#121212;">Total: ${fmtUsd(p.total_cents)}</span>
        </div>
      `;
      checkoutBtn.disabled = false;
      checkoutBtn.style.opacity = '1';
    } catch (_) {
      summaryEl.innerHTML = '<span style="color:#C0392B;">Inventory service unreachable — live checkout disabled.</span>';
      checkoutBtn.disabled = true;
    }
  }

  window.tscToggleSku = function (sku) {
    if (selectedSkus.has(sku)) selectedSkus.delete(sku);
    else selectedSkus.add(sku);
    document.querySelectorAll('[data-tsc-sku-btn]').forEach(btn => {
      const s = btn.getAttribute('data-tsc-sku-btn');
      const active = selectedSkus.has(s);
      btn.textContent = active ? '✓ Selected for Checkout' : 'Select for Local Pickup Checkout';
      btn.className = active ? 'btn btn-gold' : 'btn btn-dark';
    });
    updateBasketSummary();
  };

  window.tscStartCheckout = async function () {
    const checkoutBtn = document.getElementById('tsc-checkout-btn');
    const msgEl = document.getElementById('tsc-checkout-error');
    if (selectedSkus.size === 0) return;
    checkoutBtn.disabled = true;
    checkoutBtn.textContent = 'Reserving Inventory...';
    msgEl.textContent = '';

    const expectedPrices = {};
    if (catalogData && Array.isArray(catalogData.artworks)) {
      catalogData.artworks.forEach(a => {
        if (selectedSkus.has(a.sku)) expectedPrices[a.sku] = a.price_cents;
      });
    }

    try {
      const res = await fetch(apiUrl('/api/checkout/session'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          skus: Array.from(selectedSkus),
          expected_prices_cents: expectedPrices
        })
      });
      const data = await res.json();
      if (!res.ok) {
        msgEl.textContent = data.error || 'Could not start checkout.';
        checkoutBtn.disabled = false;
        checkoutBtn.textContent = 'Proceed to Stripe Checkout (Local Pickup) →';
        return;
      }
      window.location.href = data.checkout_url;
    } catch (_) {
      msgEl.textContent = 'Inventory service unavailable. Checkout is disabled to prevent stale stock purchase.';
      checkoutBtn.disabled = false;
      checkoutBtn.textContent = 'Proceed to Stripe Checkout (Local Pickup) →';
    }
  };

  async function init() {
    injectMobileStyles();
    await renderOrderReturnBanner();
    const mount = buildStorefrontSection();
    if (!mount) return;

    let catalogHtml = '';
    try {
      const res = await fetch(apiUrl('/api/public/catalog'));
      if (!res.ok) throw new Error('Catalog HTTP ' + res.status);
      catalogData = await res.json();
      updateJsonLdAvailability(catalogData.artworks || []);

      const cards = (catalogData.artworks || []).map(art => {
        const img = (art.images && art.images[0]) || {
          url: 'assets/workshop-fabric-art/put-out-to-pasture-stretched-full.webp',
          alt: art.title
        };
        const imgSrc = img.url.startsWith('/studio-uploads/') ? apiUrl(img.url) : img.url.replace(/^\/+/, '');
        const statusBadge = art.available_to_buy
          ? '<span style="background:#E3F5EC;color:#176A3F;padding:3px 10px;border-radius:4px;font-family:var(--font-mono);font-size:0.72rem;font-weight:700;">AVAILABLE · 1 OF 1</span>'
          : `<span style="background:#FDE8E8;color:#9B1C1C;padding:3px 10px;border-radius:4px;font-family:var(--font-mono);font-size:0.72rem;font-weight:700;">${art.stock_state.toUpperCase()}</span>`;

        return `
          <div class="card" data-tsc-card-sku="${art.sku}" style="display:flex;flex-direction:column;justify-content:space-between;">
            <div>
              <img src="${imgSrc}" alt="${img.alt}" loading="lazy">
              <div class="card-body">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
                  <span style="font-family:var(--font-mono);font-size:0.72rem;color:var(--text-muted);">${art.sku} · ${art.dimensions_display}</span>
                  ${statusBadge}
                </div>
                <h3>${art.title}</h3>
                <p style="margin-bottom:10px;">${art.description}</p>
                <div style="font-family:var(--font-mono);font-size:1.05rem;font-weight:700;margin-bottom:6px;">
                  ${fmtUsd(art.price_cents)}
                  ${art.prior_price_cents ? `<s style="color:#777;font-size:0.86rem;margin-left:6px;">${fmtUsd(art.prior_price_cents)}</s>` : ''}
                  ${art.pair_eligible ? `<span style="display:inline-block;background:#FFF4D6;color:#7D5D1E;font-size:0.72rem;padding:2px 8px;border-radius:4px;margin-left:6px;">Eligible: Any 2 for $100</span>` : ''}
                </div>
                <p style="font-size:0.78rem;color:var(--c1-sage-deep);font-weight:600;">${art.pickup_only_notice}</p>
              </div>
            </div>
            <div style="padding:0 18px 18px;">
              ${art.available_to_buy
                ? `<button type="button" class="btn btn-dark" style="width:100%;" data-tsc-sku-btn="${art.sku}" onclick="tscToggleSku('${art.sku}')">Select for Local Pickup Checkout</button>`
                : `<button type="button" class="btn" style="width:100%;background:#DDD4C3;color:#4A443B;cursor:not-allowed;" disabled>${art.stock_state === 'sold' ? 'Sold · In Permanent Studio Archive' : 'Currently Reserved in Checkout'}</button>`
              }
            </div>
          </div>
        `;
      }).join('');

      catalogHtml = `
        <div class="grid-3" style="margin-bottom:24px;">${cards}</div>
        <div class="tsc-basket-bar" style="background:#FFFFFF;border:2px solid #C5A059;border-radius:8px;padding:18px 22px;display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;">
          <div id="tsc-basket-summary" style="font-size:0.94rem;">
            Select one or more available studio works above to see your total (including the <strong>Any 2 Eligible 16"×16" Works for $100</strong> studio pair price and Memphis sales tax).
          </div>
          <div>
            <button type="button" id="tsc-checkout-btn" class="btn btn-crimson" disabled style="opacity:0.5;" onclick="tscStartCheckout()">
              Proceed to Stripe Checkout (Local Pickup) &rarr;
            </button>
            <div id="tsc-checkout-error" style="color:#C0392B;font-size:0.82rem;margin-top:6px;"></div>
          </div>
        </div>
      `;
    } catch (_) {
      catalogHtml = `
        <div style="background:#FFF4D6;border:1.5px solid #C5A059;border-radius:8px;padding:18px 22px;">
          <strong>Live Inventory Service Temporarily Offline:</strong> Direct online checkout is paused so you never purchase stale or unavailable stock. To check availability or arrange local Memphis pickup directly with Stevan, email <a href="mailto:info@tallslimcollins.com" style="text-decoration:underline;font-weight:700;">info@tallslimcollins.com</a>.
        </div>
      `;
    }

    mount.innerHTML = `
      <section class="section" id="studio-works-for-sale">
        <div class="container">
          <span class="kicker">Division 01 · Finished Physical Studio Inventory · Local Memphis Pickup Only</span>
          <h2>Studio Works Available for Sale</h2>
          <p class="section-sub">
            One-of-one finished physical artworks stretched in the Memphis studio. Direct Stripe checkout reserves your piece immediately; private pickup details in Memphis are arranged directly after payment confirmation.
          </p>
          ${catalogHtml}
        </div>
      </section>

      <section class="section" id="commissions" style="background:#FAF8F5;">
        <div class="container">
          <span class="kicker">Division 02 · Custom Artwork &amp; Gallery-Stretcher Framing · Priced by Individual Quote</span>
          <h2>Commissions</h2>
          <p class="section-sub">
            Commission a custom graphic composition or bring your high-resolution imagery for large-scale fabric printing and hand-built, cross-braced 1.5-inch wood gallery stretcher framing. Every commission is priced by custom quote based on dimensions and scope.
          </p>
          <div class="card" style="padding:24px;max-width:780px;">
            <form id="tsc-commission-form" novalidate>
              <input type="text" name="website_url_honeypot" style="display:none;" tabindex="-1" autocomplete="off">
              <div class="grid-2" style="margin-bottom:14px;">
                <div>
                  <label for="comm-name" style="display:block;font-weight:600;font-size:0.86rem;margin-bottom:4px;">Your Name *</label>
                  <input id="comm-name" name="name" type="text" required style="width:100%;padding:10px;border:1px solid #C5B89E;border-radius:4px;">
                </div>
                <div>
                  <label for="comm-email" style="display:block;font-weight:600;font-size:0.86rem;margin-bottom:4px;">Email Address *</label>
                  <input id="comm-email" name="email" type="email" required style="width:100%;padding:10px;border:1px solid #C5B89E;border-radius:4px;">
                </div>
              </div>
              <div class="grid-2" style="margin-bottom:14px;">
                <div>
                  <label for="comm-dims" style="display:block;font-weight:600;font-size:0.86rem;margin-bottom:4px;">Approximate Wall or Frame Dimensions *</label>
                  <input id="comm-dims" name="approx_dimensions" type="text" required placeholder="e.g. 36&quot; × 48&quot; over sofa" style="width:100%;padding:10px;border:1px solid #C5B89E;border-radius:4px;">
                </div>
                <div>
                  <label for="comm-phone" style="display:block;font-weight:600;font-size:0.86rem;margin-bottom:4px;">Phone (Optional, for Memphis consultation)</label>
                  <input id="comm-phone" name="phone" type="tel" style="width:100%;padding:10px;border:1px solid #C5B89E;border-radius:4px;">
                </div>
              </div>
              <div style="margin-bottom:14px;">
                <label for="comm-desc" style="display:block;font-weight:600;font-size:0.86rem;margin-bottom:4px;">Project Description &amp; Idea *</label>
                <textarea id="comm-desc" name="project_description" rows="4" required placeholder="Tell Stevan about your space, artwork concept, or customer-supplied image..." style="width:100%;padding:10px;border:1px solid #C5B89E;border-radius:4px;"></textarea>
              </div>
              <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;">
                <button type="submit" class="btn btn-crimson">Request Custom Commission Quote &rarr;</button>
                <span style="font-size:0.84rem;color:var(--text-muted);">
                  Prefer direct email? Reach Stevan at <a href="mailto:info@tallslimcollins.com?subject=Custom%20Wall%20Art%20Commission%20Inquiry" style="text-decoration:underline;font-weight:700;color:var(--ink-dark);">info@tallslimcollins.com</a>
                </span>
              </div>
              <div id="tsc-comm-feedback" role="alert" style="margin-top:12px;font-size:0.9rem;"></div>
            </form>
          </div>
        </div>
      </section>
    `;

    const commForm = document.getElementById('tsc-commission-form');
    if (commForm) {
      commForm.addEventListener('submit', async e => {
        e.preventDefault();
        const fb = document.getElementById('tsc-comm-feedback');
        fb.style.color = '#121212';
        fb.textContent = 'Sending inquiry...';
        const fd = new FormData(commForm);
        try {
          const res = await fetch(apiUrl('/api/commissions/inquire'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: fd.get('name'),
              email: fd.get('email'),
              phone: fd.get('phone'),
              approx_dimensions: fd.get('approx_dimensions'),
              project_description: fd.get('project_description'),
              website_url_honeypot: fd.get('website_url_honeypot')
            })
          });
          const out = await res.json();
          if (!res.ok) {
            fb.style.color = '#C0392B';
            const details = out.field_errors ? Object.values(out.field_errors).join(' ') : (out.error || 'Submission failed.');
            fb.textContent = `${details} (Fallback: email info@tallslimcollins.com)`;
            return;
          }
          fb.style.color = '#176A3F';
          fb.textContent = out.message;
          commForm.reset();
        } catch (_) {
          fb.style.color = '#C0392B';
          fb.innerHTML = 'Could not reach inquiry service. Please email <a href="mailto:info@tallslimcollins.com" style="text-decoration:underline;font-weight:700;">info@tallslimcollins.com</a> directly.';
        }
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

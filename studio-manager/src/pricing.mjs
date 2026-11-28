/**
 * Pure Web-Standard server-side basket pricing engine (zero Node.js dependencies).
 * Shared by Cloudflare Workers (`worker.mjs`) and Node (`db.mjs`).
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

  const pairEligibleSkus = artworks
    .filter(a => a.pair_group === 'SQUARE-2-FOR-100' && Number(a.price_cents) === 7500 && !a.prior_price_cents)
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

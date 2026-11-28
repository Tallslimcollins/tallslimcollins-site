import crypto from 'node:crypto';
import { calculateBasketPricing, logAudit } from './db.mjs';

/**
 * Verify Stripe-Signature header against raw payload using HMAC-SHA256.
 */
export function verifyStripeWebhookSignature(rawBodyBuffer, sigHeader, webhookSecret, toleranceSec = 300) {
  if (!sigHeader || !webhookSecret) {
    throw Object.assign(new Error('Missing Stripe signature or webhook secret.'), { statusCode: 400, code: 'INVALID_SIGNATURE' });
  }
  const parts = String(sigHeader).split(',').map(s => s.trim());
  let timestamp = null;
  const signatures = [];
  for (const part of parts) {
    const [k, v] = part.split('=');
    if (k === 't') timestamp = Number(v);
    if (k === 'v1' && v) signatures.push(v);
  }
  if (!timestamp || signatures.length === 0) {
    throw Object.assign(new Error('Malformed Stripe-Signature header.'), { statusCode: 400, code: 'MALFORMED_SIGNATURE' });
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestamp) > toleranceSec) {
    throw Object.assign(new Error('Stripe webhook timestamp outside tolerance.'), { statusCode: 400, code: 'TIMESTAMP_EXPIRED' });
  }

  const rawString = Buffer.isBuffer(rawBodyBuffer) ? rawBodyBuffer.toString('utf8') : String(rawBodyBuffer);
  const signedPayload = `${timestamp}.${rawString}`;
  const expectedSig = crypto.createHmac('sha256', webhookSecret).update(signedPayload, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');

  const valid = signatures.some(sig => {
    try {
      const buf = Buffer.from(sig, 'hex');
      return buf.length === expectedBuf.length && crypto.timingSafeEqual(buf, expectedBuf);
    } catch {
      return false;
    }
  });

  if (!valid) {
    throw Object.assign(new Error('Stripe webhook signature verification failed.'), { statusCode: 400, code: 'SIGNATURE_MISMATCH' });
  }
  return JSON.parse(rawString);
}

/**
 * Helper to generate a valid Stripe-Signature header for test suite & test-mode simulation.
 */
export function signStripePayloadForTest(payloadObj, webhookSecret, timestamp = Math.floor(Date.now() / 1000)) {
  const rawString = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
  const sig = crypto.createHmac('sha256', webhookSecret).update(`${timestamp}.${rawString}`, 'utf8').digest('hex');
  return { rawString, header: `t=${timestamp},v1=${sig}` };
}

/**
 * Default Stripe Adapter:
 * - If STRIPE_SECRET_KEY (sk_test_...) is configured and no mock is forced, calls Stripe REST API.
 * - Always restricted to test mode in Phase 1 (rejects sk_live_ keys explicitly).
 * - In local test mode without network keys, uses a deterministic in-memory test session store.
 */
export function createStripeAdapter({ secretKey = process.env.STRIPE_SECRET_KEY || '', baseUrl = 'http://localhost:8787' } = {}) {
  if (secretKey && secretKey.startsWith('sk_live_')) {
    throw new Error('LIVE STRIPE KEYS ARE BLOCKED IN PHASE 1 TEST MODE.');
  }

  const localSessionsByIdempotency = new Map();
  const localSessionsById = new Map();

  return {
    mode: secretKey.startsWith('sk_test_') ? 'stripe_test_api' : 'local_test_simulator',
    localSessionsById,
    localSessionsByIdempotency,

    async createCheckoutSession({ orderId, publicToken, idempotencyKey, pricing, expiresAtUnix, customerEmail, originUrl }) {
      const effectiveBaseUrl = originUrl || baseUrl;
      if (!secretKey.startsWith('sk_test_')) {
        if (localSessionsByIdempotency.has(idempotencyKey)) {
          return localSessionsByIdempotency.get(idempotencyKey);
        }
        const sessionId = `cs_test_${crypto.randomBytes(12).toString('hex')}`;
        const session = {
          id: sessionId,
          object: 'checkout.session',
          livemode: false,
          status: 'open',
          payment_status: 'unpaid',
          currency: 'usd',
          amount_subtotal: pricing.net_before_tax_cents,
          amount_total: pricing.total_cents,
          total_details: {
            amount_discount: pricing.discount_cents,
            amount_tax: pricing.tax_cents,
            amount_shipping: 0
          },
          client_reference_id: orderId,
          metadata: {
            order_id: orderId,
            skus: pricing.line_items.map(i => i.sku).join(',')
          },
          expires_at: expiresAtUnix,
          url: `${effectiveBaseUrl}/test-stripe-checkout/${encodeURIComponent(sessionId)}?order_token=${encodeURIComponent(publicToken)}`
        };
        localSessionsByIdempotency.set(idempotencyKey, session);
        localSessionsById.set(sessionId, session);
        return session;
      }

      // Real Stripe Test API call via form-urlencoded POST
      const params = new URLSearchParams();
      params.set('mode', 'payment');
      params.set('payment_method_types[0]', 'card');
      params.set('client_reference_id', orderId);
      params.set('expires_at', String(expiresAtUnix));
      params.set('success_url', `${baseUrl}/custom-wall-art.html?checkout=success&order_token=${encodeURIComponent(publicToken)}`);
      params.set('cancel_url', `${baseUrl}/custom-wall-art.html?checkout=cancelled&order_token=${encodeURIComponent(publicToken)}`);
      params.set('metadata[order_id]', orderId);
      params.set('metadata[skus]', pricing.line_items.map(i => i.sku).join(','));
      if (customerEmail) {
        params.set('customer_email', customerEmail);
      }

      pricing.line_items.forEach((item, idx) => {
        params.set(`line_items[${idx}][quantity]`, '1');
        params.set(`line_items[${idx}][price_data][currency]`, 'usd');
        params.set(`line_items[${idx}][price_data][unit_amount]`, String(item.effective_price_cents));
        params.set(`line_items[${idx}][price_data][product_data][name]`, `${item.title} (${item.sku}) — Local Memphis Pickup`);
        params.set(
          `line_items[${idx}][price_data][product_data][description]`,
          item.paired_discount_applied
            ? 'Studio stretched fabric artwork · 2-for-$100 pair price applied · Local Memphis pickup only'
            : 'Studio stretched fabric artwork · Local Memphis pickup only'
        );
      });

      if (pricing.tax_cents > 0) {
        const taxIdx = pricing.line_items.length;
        params.set(`line_items[${taxIdx}][quantity]`, '1');
        params.set(`line_items[${taxIdx}][price_data][currency]`, 'usd');
        params.set(`line_items[${taxIdx}][price_data][unit_amount]`, String(pricing.tax_cents));
        params.set(`line_items[${taxIdx}][price_data][product_data][name]`, 'Tennessee / Memphis Sales Tax (Local Pickup)');
      }

      const resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': idempotencyKey
        },
        body: params.toString()
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw Object.assign(new Error(data?.error?.message || 'Stripe session creation failed.'), {
          statusCode: resp.status,
          code: 'STRIPE_API_ERROR'
        });
      }
      return data;
    },

    async findSessionByIdempotencyKey(idempotencyKey) {
      if (localSessionsByIdempotency.has(idempotencyKey)) {
        return localSessionsByIdempotency.get(idempotencyKey);
      }
      return null;
    },

    async getSession(sessionId) {
      if (!secretKey.startsWith('sk_test_')) {
        return localSessionsById.get(sessionId) || null;
      }
      const resp = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
        headers: { Authorization: `Bearer ${secretKey}` }
      });
      if (!resp.ok) return null;
      return await resp.json();
    },

    async expireSession(sessionId) {
      if (!secretKey.startsWith('sk_test_')) {
        const sess = localSessionsById.get(sessionId);
        if (sess && sess.status === 'open' && sess.payment_status === 'unpaid') {
          sess.status = 'expired';
        }
        return sess || null;
      }
      const resp = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secretKey}` }
      });
      if (!resp.ok) return null;
      return await resp.json();
    }
  };
}

/**
 * Atomic reservation + Stripe Checkout Session creation.
 */
export async function reserveAndCreateCheckoutSession(db, stripeAdapter, payload, { taxRateBps = 0, reservationMinutes = 30 } = {}) {
  // Reject any client attempt to forge prices, quantities, discounts, or currency
  if (
    payload.price !== undefined ||
    payload.price_cents !== undefined ||
    payload.total_cents !== undefined ||
    payload.discount_cents !== undefined ||
    payload.quantities !== undefined ||
    (payload.currency && String(payload.currency).toLowerCase() !== 'usd')
  ) {
    throw Object.assign(
      new Error('Client-supplied price, quantity, discount, or non-USD currency overrides are forbidden.'),
      { statusCode: 400, code: 'CLIENT_TAMPER_REJECTED' }
    );
  }

  const requestedSkus = Array.isArray(payload.skus) ? payload.skus.map(s => String(s || '').trim()) : [];
  if (requestedSkus.length === 0) {
    throw Object.assign(new Error('No artwork SKUs provided.'), { statusCode: 400, code: 'EMPTY_BASKET' });
  }

  // Check duplicate SKUs up front
  const uniqueCheck = new Set();
  for (const sku of requestedSkus) {
    if (!sku) throw Object.assign(new Error('Blank SKU provided.'), { statusCode: 400, code: 'INVALID_SKU' });
    if (uniqueCheck.has(sku)) {
      throw Object.assign(new Error(`Duplicate SKU cannot be purchased twice: ${sku}`), { statusCode: 400, code: 'DUPLICATE_SKU' });
    }
    uniqueCheck.add(sku);
  }

  const now = new Date();
  const nowIso = now.toISOString();
  // Stripe requires expires_at >= 30 minutes from creation
  const effectiveMinutes = Math.max(30, Number(reservationMinutes) || 30);
  const expiresAtDate = new Date(now.getTime() + effectiveMinutes * 60 * 1000);
  const expiresAtIso = expiresAtDate.toISOString();
  const expiresAtUnix = Math.floor(expiresAtDate.getTime() / 1000);

  const orderId = `TSC-ORD-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const publicToken = crypto.randomBytes(24).toString('hex');
  const idempotencyKey = payload.idempotency_key
    ? String(payload.idempotency_key)
    : `idem_${orderId}_${crypto.randomBytes(6).toString('hex')}`;

  const customerName = String(payload.customer_name || '').trim();
  const customerEmail = String(payload.customer_email || '').trim();
  const customerPhone = String(payload.customer_phone || '').trim();
  const marketingOptIn = payload.marketing_opt_in === true ? 1 : 0;

  let pricing;

  // Step 1: Atomic database reservation inside BEGIN IMMEDIATE
  db.exec('BEGIN IMMEDIATE');
  try {
    const getArtworkStmt = db.prepare('SELECT * FROM artworks WHERE sku = ?');
    const selectedArtworks = [];

    for (const sku of requestedSkus) {
      const art = getArtworkStmt.get(sku);
      if (!art) {
        throw Object.assign(new Error(`Unknown artwork SKU: ${sku}`), { statusCode: 404, code: 'UNKNOWN_SKU' });
      }
      if (!art.published || !art.photo_verified) {
        throw Object.assign(new Error(`Artwork ${sku} is not published for sale.`), { statusCode: 409, code: 'UNPUBLISHED_SKU' });
      }
      if (art.stock_state !== 'available' || art.quantity < 1) {
        throw Object.assign(new Error(`Artwork ${sku} is currently ${art.stock_state} and cannot be reserved.`), {
          statusCode: 409,
          code: 'SKU_UNAVAILABLE'
        });
      }
      selectedArtworks.push(art);
    }

    // Optional expected_prices_cents check to guard against mid-browse price edits
    if (payload.expected_prices_cents && typeof payload.expected_prices_cents === 'object') {
      for (const art of selectedArtworks) {
        const expected = payload.expected_prices_cents[art.sku];
        if (expected !== undefined && Number(expected) !== Number(art.price_cents)) {
          throw Object.assign(new Error(`Price for ${art.sku} changed since page load. Please refresh.`), {
            statusCode: 409,
            code: 'PRICE_CHANGED'
          });
        }
      }
    }

    pricing = calculateBasketPricing(selectedArtworks, { taxRateBps });

    // Insert Order
    db.prepare(`
      INSERT INTO orders (
        order_id, public_token, channel, environment, currency,
        order_state, payment_state, fulfillment_state,
        subtotal_cents, discount_cents, tax_cents, total_cents,
        payment_provider, idempotency_key,
        customer_name, customer_email, customer_phone, marketing_opt_in,
        created_at, updated_at
      ) VALUES (?, ?, 'stripe_checkout', 'test', 'usd',
        'pending_payment', 'unpaid', 'pickup_pending',
        ?, ?, ?, ?, 'stripe', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      orderId,
      publicToken,
      pricing.subtotal_cents,
      pricing.discount_cents,
      pricing.tax_cents,
      pricing.total_cents,
      idempotencyKey,
      customerName,
      customerEmail,
      customerPhone,
      marketingOptIn,
      nowIso,
      nowIso
    );

    const insertItemStmt = db.prepare(`
      INSERT INTO order_items (
        order_id, sku, title_snapshot, unit_price_cents,
        discount_share_cents, effective_price_cents, tax_share_cents, pair_group_snapshot
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertResStmt = db.prepare(`
      INSERT INTO reservations (
        reservation_id, order_id, sku, stripe_session_id, expires_at, status, created_at, updated_at
      ) VALUES (?, ?, ?, NULL, ?, 'active', ?, ?)
    `);

    const updateArtStmt = db.prepare(`
      UPDATE artworks
      SET stock_state = 'reserved', updated_at = ?
      WHERE sku = ? AND stock_state = 'available' AND quantity = 1
    `);

    for (const item of pricing.line_items) {
      insertItemStmt.run(
        orderId,
        item.sku,
        item.title,
        item.unit_price_cents,
        item.discount_share_cents,
        item.effective_price_cents,
        item.tax_share_cents,
        item.pair_group
      );

      const resId = `RES-${orderId}-${item.sku}`;
      insertResStmt.run(resId, orderId, item.sku, expiresAtIso, nowIso, nowIso);

      const res = updateArtStmt.run(nowIso, item.sku);
      if (res.changes !== 1) {
        throw Object.assign(new Error(`Concurrent lock conflict reserving ${item.sku}`), {
          statusCode: 409,
          code: 'SKU_UNAVAILABLE'
        });
      }
    }

    logAudit(db, {
      action: 'reserve_inventory_for_checkout',
      actor: customerEmail || 'public_buyer',
      affectedIds: [orderId, ...requestedSkus],
      reason: `Reserved ${requestedSkus.join(', ')} until ${expiresAtIso}`
    });

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // Step 2: Create Stripe Checkout Session using idempotency key
  try {
    const session = await stripeAdapter.createCheckoutSession({
      orderId,
      publicToken,
      idempotencyKey,
      pricing,
      expiresAtUnix,
      customerEmail
    });

    const updatedIso = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE orders SET stripe_session_id = ?, payment_reference = ?, updated_at = ? WHERE order_id = ?')
        .run(session.id, session.id, updatedIso, orderId);
      db.prepare('UPDATE reservations SET stripe_session_id = ?, updated_at = ? WHERE order_id = ?')
        .run(session.id, updatedIso, orderId);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    return {
      order_id: orderId,
      public_token: publicToken,
      stripe_session_id: session.id,
      checkout_url: session.url,
      expires_at: expiresAtIso,
      pricing
    };
  } catch (sessionErr) {
    // Ambiguous failure reconciliation: check if session was actually created on Stripe by idempotency key
    const reconciled = await stripeAdapter.findSessionByIdempotencyKey(idempotencyKey).catch(() => null);
    if (reconciled && reconciled.id) {
      const updatedIso = new Date().toISOString();
      db.prepare('UPDATE orders SET stripe_session_id = ?, payment_reference = ?, updated_at = ? WHERE order_id = ?')
        .run(reconciled.id, reconciled.id, updatedIso, orderId);
      db.prepare('UPDATE reservations SET stripe_session_id = ?, updated_at = ? WHERE order_id = ?')
        .run(reconciled.id, updatedIso, orderId);
      return {
        order_id: orderId,
        public_token: publicToken,
        stripe_session_id: reconciled.id,
        checkout_url: reconciled.url,
        expires_at: expiresAtIso,
        pricing
      };
    }

    // If definitely not created (or ambiguous timeout), handle safely
    if (sessionErr.code === 'AMBIGUOUS_TIMEOUT') {
      const updatedIso = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`UPDATE orders SET order_state = 'needs_review', updated_at = ? WHERE order_id = ?`).run(updatedIso, orderId);
        db.prepare(`UPDATE reservations SET status = 'held_for_review', updated_at = ? WHERE order_id = ?`).run(updatedIso, orderId);
        logAudit(db, {
          action: 'checkout_session_ambiguous_hold',
          actor: 'system',
          affectedIds: [orderId, ...requestedSkus],
          reason: 'Ambiguous Stripe timeout; holding stock for reconciliation/review'
        });
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
      }
      throw sessionErr;
    }

    // Confirmed terminal creation error -> release reservation immediately
    const updatedIso = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE orders SET order_state = 'cancelled', updated_at = ? WHERE order_id = ?`).run(updatedIso, orderId);
      db.prepare(`UPDATE reservations SET status = 'released', updated_at = ? WHERE order_id = ?`).run(updatedIso, orderId);
      for (const sku of requestedSkus) {
        db.prepare(`UPDATE artworks SET stock_state = 'available', updated_at = ? WHERE sku = ? AND stock_state = 'reserved'`).run(updatedIso, sku);
      }
      logAudit(db, {
        action: 'release_reservation_on_stripe_create_error',
        actor: 'system',
        affectedIds: [orderId, ...requestedSkus],
        reason: sessionErr.message
      });
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
    }
    throw sessionErr;
  }
}

/**
 * Process verified Stripe webhook events idempotently.
 */
export function processStripeWebhookEvent(db, event) {
  if (!event || !event.id || !event.type) {
    throw Object.assign(new Error('Invalid Stripe event payload.'), { statusCode: 400, code: 'INVALID_EVENT' });
  }
  if (event.livemode === true) {
    throw Object.assign(new Error('Live-mode webhook rejected in test environment.'), { statusCode: 400, code: 'ENVIRONMENT_MISMATCH' });
  }

  const nowIso = new Date().toISOString();
  const existingEvent = db.prepare('SELECT * FROM payment_events WHERE provider_event_id = ?').get(event.id);
  if (existingEvent) {
    return { status: 'duplicate_ignored', event_id: event.id, order_id: existingEvent.order_id };
  }

  const obj = event.data?.object || {};
  const orderId = obj.client_reference_id || obj.metadata?.order_id || null;

  db.exec('BEGIN IMMEDIATE');
  try {
    const order = orderId
      ? db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId)
      : obj.id
        ? db.prepare('SELECT * FROM orders WHERE stripe_session_id = ?').get(obj.id)
        : null;

    if (!order) {
      db.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'flagged_mismatch', 'Order not found for event', ?)
      `).run(event.id, orderId, event.type, nowIso);
      db.exec('COMMIT');
      return { status: 'flagged_mismatch', reason: 'order_not_found', event_id: event.id };
    }

    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.order_id);
    const skus = items.map(i => i.sku);

    if (event.type === 'checkout.session.completed') {
      // Verify currency, amount, and paid status
      const eventCurrency = String(obj.currency || '').toLowerCase();
      const eventTotal = Number(obj.amount_total);
      const isPaid = obj.payment_status === 'paid';

      if (eventCurrency !== 'usd' || eventTotal !== order.total_cents || !isPaid) {
        db.prepare(`
          UPDATE orders SET order_state = 'needs_review', updated_at = ? WHERE order_id = ?
        `).run(nowIso, order.order_id);
        db.prepare(`
          UPDATE reservations SET status = 'held_for_review', updated_at = ? WHERE order_id = ? AND status = 'active'
        `).run(nowIso, order.order_id);
        db.prepare(`
          INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
          VALUES (?, ?, ?, 'test', 'flagged_mismatch', ?, ?)
        `).run(
          event.id,
          order.order_id,
          event.type,
          `Mismatch: currency=${eventCurrency}, amount_total=${eventTotal} vs expected=${order.total_cents}, payment_status=${obj.payment_status}`,
          nowIso
        );
        logAudit(db, {
          action: 'webhook_payment_mismatch_flagged',
          actor: 'stripe_webhook',
          affectedIds: [order.order_id, ...skus],
          reason: `Amount/status mismatch on ${event.id}`
        });
        db.exec('COMMIT');
        return { status: 'flagged_mismatch', order_id: order.order_id, event_id: event.id };
      }

      // Estimate standard Stripe fee (2.9% + 30c) if not explicitly provided
      const feeCents = Math.round(order.total_cents * 0.029) + 30;
      const customerEmail = obj.customer_details?.email || order.customer_email || '';
      const customerName = obj.customer_details?.name || order.customer_name || '';

      // Move order -> paid, Send exactly 1 customer receipt & 1 owner alert (tracked atomically by flags)
      const sendReceiptNow = order.customer_receipt_sent === 0 ? 1 : 0;
      const sendOwnerAlertNow = order.owner_alert_sent === 0 ? 1 : 0;

      db.prepare(`
        UPDATE orders
        SET order_state = 'paid',
            payment_state = 'paid',
            processor_fee_cents = ?,
            payment_reference = COALESCE(?, payment_reference),
            customer_email = CASE WHEN ? != '' THEN ? ELSE customer_email END,
            customer_name = CASE WHEN ? != '' THEN ? ELSE customer_name END,
            customer_receipt_sent = 1,
            owner_alert_sent = 1,
            updated_at = ?
        WHERE order_id = ?
      `).run(
        feeCents,
        obj.payment_intent || obj.id,
        customerEmail,
        customerEmail,
        customerName,
        customerName,
        nowIso,
        order.order_id
      );

      db.prepare(`
        UPDATE reservations
        SET status = 'converted_to_sale', updated_at = ?
        WHERE order_id = ?
      `).run(nowIso, order.order_id);

      for (const sku of skus) {
        db.prepare(`
          UPDATE artworks
          SET stock_state = 'sold', quantity = 0, updated_at = ?
          WHERE sku = ?
        `).run(nowIso, sku);
      }

      db.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'processed', ?, ?)
      `).run(
        event.id,
        order.order_id,
        event.type,
        `Confirmed paid (${order.total_cents} cents); receipt_dispatched=${sendReceiptNow}; owner_alert_dispatched=${sendOwnerAlertNow}`,
        nowIso
      );

      logAudit(db, {
        action: 'payment_confirmed_inventory_sold',
        actor: 'stripe_webhook',
        affectedIds: [order.order_id, ...skus],
        reason: `Event ${event.id} confirmed payment; SKUs marked sold.`
      });

      db.exec('COMMIT');
      return {
        status: 'paid',
        order_id: order.order_id,
        skus_sold: skus,
        customer_receipt_dispatched: Boolean(sendReceiptNow),
        owner_alert_dispatched: Boolean(sendOwnerAlertNow)
      };
    }

    if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      // NEVER release inventory if order was already paid (handles out-of-order webhooks!)
      if (order.payment_state === 'paid' || order.order_state === 'paid') {
        db.prepare(`
          INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
          VALUES (?, ?, ?, 'test', 'processed', 'Ignored expiration because order is already paid', ?)
        `).run(event.id, order.order_id, event.type, nowIso);
        db.exec('COMMIT');
        return { status: 'ignored_already_paid', order_id: order.order_id };
      }

      db.prepare(`
        UPDATE orders SET order_state = 'expired', updated_at = ? WHERE order_id = ?
      `).run(nowIso, order.order_id);

      db.prepare(`
        UPDATE reservations SET status = 'released', updated_at = ? WHERE order_id = ? AND status = 'active'
      `).run(nowIso, order.order_id);

      for (const sku of skus) {
        db.prepare(`
          UPDATE artworks
          SET stock_state = 'available', quantity = 1, updated_at = ?
          WHERE sku = ? AND stock_state = 'reserved'
        `).run(nowIso, sku);
      }

      db.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'processed', 'Session expired; reservation released and stock returned to available', ?)
      `).run(event.id, order.order_id, event.type, nowIso);

      logAudit(db, {
        action: 'session_expired_stock_released',
        actor: 'stripe_webhook',
        affectedIds: [order.order_id, ...skus],
        reason: `Event ${event.id} expired unpaid session.`
      });

      db.exec('COMMIT');
      return { status: 'expired_released', order_id: order.order_id, skus_released: skus };
    }

    if (event.type === 'charge.refunded') {
      // Refund is tracked, but restock NEVER happens automatically—requires owner confirmation of return/condition
      db.prepare(`
        UPDATE orders SET order_state = 'refunded', payment_state = 'refunded', updated_at = ? WHERE order_id = ?
      `).run(nowIso, order.order_id);

      db.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'processed', 'Order marked refunded; artwork remains sold until owner confirms return/condition', ?)
      `).run(event.id, order.order_id, event.type, nowIso);

      logAudit(db, {
        action: 'order_refunded_awaiting_owner_restock_decision',
        actor: 'stripe_webhook',
        affectedIds: [order.order_id, ...skus],
        reason: `Event ${event.id} recorded refund without auto-restocking.`
      });

      db.exec('COMMIT');
      return { status: 'refunded_no_autorestock', order_id: order.order_id };
    }

    // Other events recorded safely
    db.prepare(`
      INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
      VALUES (?, ?, ?, 'test', 'processed', 'Recorded event', ?)
    `).run(event.id, order.order_id, event.type, nowIso);
    db.exec('COMMIT');
    return { status: 'recorded', order_id: order.order_id };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Reconcile stale reservations against Stripe session status.
 * Never releases stock solely on local timer: verifies terminal unpaid/expired state with Stripe,
 * or holds for owner review if uncertain. Paid orders never return to available.
 */
export async function reconcileStaleReservations(db, stripeAdapter, { now = new Date() } = {}) {
  const nowIso = now.toISOString();
  const expiredActive = db.prepare(`
    SELECT r.*, o.payment_state, o.order_state, o.total_cents
    FROM reservations r
    JOIN orders o ON o.order_id = r.order_id
    WHERE r.status = 'active' AND r.expires_at <= ?
  `).all(nowIso);

  const results = [];

  for (const res of expiredActive) {
    if (res.payment_state === 'paid' || res.order_state === 'paid') {
      db.prepare(`UPDATE reservations SET status = 'converted_to_sale', updated_at = ? WHERE reservation_id = ?`)
        .run(nowIso, res.reservation_id);
      results.push({ order_id: res.order_id, sku: res.sku, action: 'kept_sold_already_paid' });
      continue;
    }

    let session = null;
    if (res.stripe_session_id) {
      session = await stripeAdapter.getSession(res.stripe_session_id).catch(() => null);
      if (session && session.status === 'open' && session.payment_status === 'unpaid') {
        session = await stripeAdapter.expireSession(res.stripe_session_id).catch(() => session);
      }
    }

    if (session && session.payment_status === 'paid') {
      // Missing webhook reconciled via API!
      processStripeWebhookEvent(db, {
        id: `evt_reconcile_paid_${res.order_id}`,
        type: 'checkout.session.completed',
        livemode: false,
        data: { object: session }
      });
      results.push({ order_id: res.order_id, sku: res.sku, action: 'reconciled_paid' });
    } else if (session && session.status === 'expired' && session.payment_status === 'unpaid') {
      processStripeWebhookEvent(db, {
        id: `evt_reconcile_expired_${res.order_id}`,
        type: 'checkout.session.expired',
        livemode: false,
        data: { object: session }
      });
      results.push({ order_id: res.order_id, sku: res.sku, action: 'released_confirmed_expired' });
    } else {
      // Uncertain state -> Hold stock for owner review rather than blindly releasing
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`UPDATE reservations SET status = 'held_for_review', updated_at = ? WHERE reservation_id = ?`)
          .run(nowIso, res.reservation_id);
        db.prepare(`UPDATE orders SET order_state = 'needs_review', updated_at = ? WHERE order_id = ?`)
          .run(nowIso, res.order_id);
        logAudit(db, {
          action: 'stale_reservation_held_for_review',
          actor: 'reconciler',
          affectedIds: [res.order_id, res.sku],
          reason: 'Stripe session state uncertain after expiry window; held for owner review.'
        });
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
      }
      results.push({ order_id: res.order_id, sku: res.sku, action: 'held_for_owner_review' });
    }
  }

  return results;
}

/**
 * Record an external manual sale (Venmo Business, PayPal, Cash, Facebook Marketplace).
 * Uses the exact same inventory transaction lock as website checkout:
 * cannot sell a reserved or sold item without resolving the reservation first.
 */
export function recordExternalManualSale(db, {
  skus,
  channel,
  paymentReference,
  actualAmountCents,
  taxCents = 0,
  processorFeeCents = 0,
  customerName = '',
  customerEmail = '',
  customerPhone = '',
  pickupNotes = '',
  actor = 'owner'
}) {
  const validChannels = new Set(['venmo_business', 'paypal', 'cash', 'marketplace']);
  if (!validChannels.has(channel)) {
    throw Object.assign(new Error(`Invalid external channel: ${channel}`), { statusCode: 400, code: 'INVALID_CHANNEL' });
  }
  if (!paymentReference || !String(paymentReference).trim()) {
    throw Object.assign(new Error('Payment reference is required for manual sales.'), { statusCode: 400, code: 'MISSING_REFERENCE' });
  }
  if (!Array.isArray(skus) || skus.length === 0) {
    throw Object.assign(new Error('At least one SKU is required.'), { statusCode: 400, code: 'EMPTY_BASKET' });
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const orderId = `TSC-EXT-${nowIso.slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const publicToken = crypto.randomBytes(24).toString('hex');

  db.exec('BEGIN IMMEDIATE');
  try {
    const getArtworkStmt = db.prepare('SELECT * FROM artworks WHERE sku = ?');
    const artworks = [];

    for (const sku of skus) {
      const art = getArtworkStmt.get(sku);
      if (!art) {
        throw Object.assign(new Error(`Unknown SKU: ${sku}`), { statusCode: 404, code: 'UNKNOWN_SKU' });
      }
      if (art.stock_state !== 'available' || art.quantity < 1) {
        throw Object.assign(
          new Error(`Cannot record external sale: ${sku} is currently ${art.stock_state}. Resolve active reservation first.`),
          { statusCode: 409, code: 'SKU_NOT_AVAILABLE' }
        );
      }
      artworks.push(art);
    }

    const pricing = calculateBasketPricing(artworks, { taxRateBps: 0 });
    const finalTotalCents = actualAmountCents !== undefined && actualAmountCents !== null
      ? Number(actualAmountCents)
      : pricing.total_cents;

    if (!Number.isInteger(finalTotalCents) || finalTotalCents <= 0) {
      throw Object.assign(new Error('Actual paid amount (in cents) must be a positive integer.'), { statusCode: 400, code: 'INVALID_AMOUNT' });
    }

    const discountCents = Math.max(0, pricing.subtotal_cents - (finalTotalCents - Number(taxCents || 0)));

    db.prepare(`
      INSERT INTO orders (
        order_id, public_token, channel, environment, currency,
        order_state, payment_state, fulfillment_state,
        subtotal_cents, discount_cents, tax_cents, total_cents, processor_fee_cents,
        payment_provider, payment_reference, idempotency_key,
        customer_name, customer_email, customer_phone, pickup_notes_private,
        customer_receipt_sent, owner_alert_sent, created_at, updated_at
      ) VALUES (?, ?, ?, 'test', 'usd',
        'paid', 'paid', 'pickup_pending',
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
    `).run(
      orderId,
      publicToken,
      channel,
      pricing.subtotal_cents,
      discountCents,
      Number(taxCents || 0),
      finalTotalCents,
      Number(processorFeeCents || 0),
      channel,
      String(paymentReference).trim(),
      `manual_${orderId}`,
      customerName,
      customerEmail,
      customerPhone,
      pickupNotes,
      nowIso,
      nowIso
    );

    const insertItemStmt = db.prepare(`
      INSERT INTO order_items (
        order_id, sku, title_snapshot, unit_price_cents,
        discount_share_cents, effective_price_cents, tax_share_cents, pair_group_snapshot
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const updateArtStmt = db.prepare(`
      UPDATE artworks
      SET stock_state = 'sold', quantity = 0, updated_at = ?
      WHERE sku = ? AND stock_state = 'available' AND quantity = 1
    `);

    for (const item of pricing.line_items) {
      insertItemStmt.run(
        orderId,
        item.sku,
        item.title,
        item.unit_price_cents,
        item.discount_share_cents,
        item.effective_price_cents,
        item.tax_share_cents,
        item.pair_group
      );
      const updated = updateArtStmt.run(nowIso, item.sku);
      if (updated.changes !== 1) {
        throw Object.assign(new Error(`Failed to lock ${item.sku} for manual sale.`), { statusCode: 409, code: 'LOCK_CONFLICT' });
      }
    }

    logAudit(db, {
      action: 'record_external_manual_sale',
      actor,
      affectedIds: [orderId, ...skus],
      reason: `Manual ${channel} sale (${finalTotalCents} cents, ref=${paymentReference})`
    });

    db.exec('COMMIT');
    return { order_id: orderId, channel, total_cents: finalTotalCents, skus };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Owner refund + explicit restock confirmation.
 */
export function refundOrderAndOptionallyRestock(db, {
  orderId,
  confirmReturnCondition = false,
  reason = '',
  actor = 'owner'
}) {
  const nowIso = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const order = db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderId);
    if (!order) {
      throw Object.assign(new Error(`Order not found: ${orderId}`), { statusCode: 404, code: 'ORDER_NOT_FOUND' });
    }
    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);
    const skus = items.map(i => i.sku);

    db.prepare(`
      UPDATE orders
      SET order_state = 'refunded',
          payment_state = 'refunded',
          fulfillment_state = CASE WHEN ? = 1 THEN 'returned' ELSE fulfillment_state END,
          updated_at = ?
      WHERE order_id = ?
    `).run(confirmReturnCondition ? 1 : 0, nowIso, orderId);

    const restockedSkus = [];
    if (confirmReturnCondition === true) {
      for (const sku of skus) {
        db.prepare(`
          UPDATE artworks
          SET stock_state = 'available', quantity = 1, updated_at = ?
          WHERE sku = ?
        `).run(nowIso, sku);
        restockedSkus.push(sku);
      }
      db.prepare(`
        UPDATE reservations SET status = 'released', updated_at = ? WHERE order_id = ?
      `).run(nowIso, orderId);
    }

    logAudit(db, {
      action: confirmReturnCondition ? 'order_refunded_and_restocked' : 'order_refunded_held_sold',
      actor,
      affectedIds: [orderId, ...skus],
      reason: reason || (confirmReturnCondition ? 'Owner verified return condition and restocked' : 'Refund recorded; awaiting physical return check')
    });

    db.exec('COMMIT');
    return {
      order_id: orderId,
      order_state: 'refunded',
      restocked: confirmReturnCondition === true,
      restocked_skus: restockedSkus
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

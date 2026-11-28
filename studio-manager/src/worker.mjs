/**
 * Hardened TallSlimCollins Studio Manager — Cloudflare Workers + D1 + R2 Entrypoint (Milestone A3)
 *
 * 100% Web-Standard implementation (zero `node:*` imports in this module or its dependency graph).
 */
import { calculateBasketPricing } from './pricing.mjs';
import { createWebStripeAdapter } from './stripe-web.mjs';
import {
  getStudioSettingsMap,
  setStudioSetting,
  createD1AndR2BackupSnapshot,
  restoreD1AndR2BackupSnapshot
} from './backup-service.mjs';
import {
  buildOrderNotificationMessages,
  dispatchQueuedNotificationsD1
} from './notification-service.mjs';
import { ADMIN_HTML, WIDGET_JS, STOREFRONT_STAGING_HTML } from './static-assets.mjs';

const encoder = new TextEncoder();

function randomHex(bytes = 12) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Hex(secret, message) {
  const keyData = typeof secret === 'string' ? encoder.encode(secret) : secret;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message));
  return Array.from(new Uint8Array(sigBuf), b => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqualHex(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (strA.length !== strB.length) return false;
  let diff = 0;
  for (let i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyStripeWebhookSignatureWeb(rawBodyText, sigHeader, webhookSecret, toleranceSec = 300) {
  // Fail closed if webhook secret is missing or blank!
  if (!webhookSecret || String(webhookSecret).trim().length < 8) {
    throw Object.assign(
      new Error('Stripe webhook secret is not configured. Failing closed.'),
      { statusCode: 503, code: 'WEBHOOK_SECRET_NOT_CONFIGURED' }
    );
  }
  if (!sigHeader) {
    throw Object.assign(new Error('Missing Stripe-Signature header.'), { statusCode: 400, code: 'INVALID_SIGNATURE' });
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
  const expectedSig = await hmacSha256Hex(webhookSecret, `${timestamp}.${rawBodyText}`);
  const valid = signatures.some(sig => timingSafeEqualHex(sig, expectedSig));
  if (!valid) {
    throw Object.assign(new Error('Stripe webhook signature verification failed.'), { statusCode: 400, code: 'SIGNATURE_MISMATCH' });
  }
  return JSON.parse(rawBodyText);
}

export function validateImageUploadBytes({ filename, mimeType, bytes, maxBytes = 8 * 1024 * 1024 }) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (u8.byteLength < 12) {
    throw Object.assign(new Error('Invalid or empty image file.'), { statusCode: 400, code: 'INVALID_UPLOAD' });
  }
  if (u8.byteLength > maxBytes) {
    throw Object.assign(new Error('Image exceeds maximum allowed size (8 MB).'), { statusCode: 413, code: 'UPLOAD_TOO_LARGE' });
  }
  const lowerName = String(filename || '').toLowerCase();
  const dotIdx = lowerName.lastIndexOf('.');
  const ext = dotIdx > -1 ? lowerName.slice(dotIdx) : '';
  const allowedExts = new Set(['.jpg', '.jpeg', '.png', '.webp']);
  const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);

  if (!allowedExts.has(ext) || (mimeType && !allowedMimes.has(String(mimeType).toLowerCase()))) {
    throw Object.assign(new Error('Only .webp, .jpg, .jpeg, and .png photos are permitted.'), {
      statusCode: 400,
      code: 'DISALLOWED_FILE_TYPE'
    });
  }

  const isJpeg = u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff;
  const isPng =
    u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47 &&
    u8[4] === 0x0d && u8[5] === 0x0a && u8[6] === 0x1a && u8[7] === 0x0a;
  const riff = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  const webp = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]);
  const isWebp = riff === 'RIFF' && webp === 'WEBP';

  if (!isJpeg && !isPng && !isWebp) {
    throw Object.assign(new Error('File magic bytes do not match a valid JPEG, PNG, or WebP image.'), {
      statusCode: 400,
      code: 'MALICIOUS_OR_CORRUPT_IMAGE'
    });
  }

  const headText = new TextDecoder().decode(u8.subarray(0, Math.min(512, u8.byteLength))).toLowerCase();
  if (headText.includes('<script') || headText.includes('<!doctype html') || headText.includes('<svg')) {
    throw Object.assign(new Error('Embedded script or markup rejected.'), { statusCode: 400, code: 'MALICIOUS_PAYLOAD' });
  }

  const contentType = isWebp ? 'image/webp' : isPng ? 'image/png' : 'image/jpeg';
  return { ext, contentType };
}

function base64ToUint8Array(b64) {
  const binary = atob(String(b64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function resolveCorsOrigin(request, env) {
  const reqOrigin = request.headers.get('origin') || '';
  const allowedList = String(
    env?.TSC_ALLOWED_ORIGINS || 'https://tallslimcollins.com,http://localhost:8787,http://127.0.0.1:8787'
  )
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (reqOrigin && (allowedList.includes(reqOrigin) || reqOrigin.startsWith('http://127.0.0.1:') || reqOrigin.startsWith('http://localhost:'))) {
    return reqOrigin;
  }
  return allowedList[0] || 'https://tallslimcollins.com';
}

function jsonResponse(statusCode, payload, extraHeaders = {}, request = null, env = null) {
  const allowOrigin = request ? resolveCorsOrigin(request, env) : 'https://tallslimcollins.com';
  return new Response(JSON.stringify(payload), {
    status: statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, Stripe-Signature',
      'Vary': 'Origin',
      ...extraHeaders
    }
  });
}

function toCsvRow(values) {
  return values
    .map(v => {
      const s = v === null || v === undefined ? '' : String(v);
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(',');
}

function fmtUsd(cents) {
  return '$' + (Number(cents || 0) / 100).toFixed(2);
}

/**
 * D1-backed sliding window rate limiter.
 */
async function enforceRateLimitD1(d1, bucketKey, { maxRequests = 10, windowMs = 15 * 60 * 1000 } = {}) {
  const nowMs = Date.now();
  const row = await d1.prepare('SELECT count, window_start_ms FROM rate_limits WHERE bucket_key = ?').bind(bucketKey).first();
  if (!row || nowMs - Number(row.window_start_ms) >= windowMs) {
    await d1.prepare(`
      INSERT INTO rate_limits (bucket_key, count, window_start_ms)
      VALUES (?, 1, ?)
      ON CONFLICT(bucket_key) DO UPDATE SET count = 1, window_start_ms = excluded.window_start_ms
    `).bind(bucketKey, nowMs).run();
    return;
  }
  if (Number(row.count) >= maxRequests) {
    throw Object.assign(new Error('Too many requests. Please wait before retrying.'), {
      statusCode: 429,
      code: 'RATE_LIMITED'
    });
  }
  await d1.prepare('UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?').bind(bucketKey).run();
}

/**
 * Process a verified Stripe webhook event idempotently on D1 (`env.DB`),
 * queueing notifications with `delivery_status = 'queued'` and then dispatching via `dispatchQueuedNotificationsD1`.
 */
export async function processStripeWebhookEventD1(d1, event, env = {}) {
  const ownerAlertEmail = env.TSC_OWNER_ALERT_EMAIL || 'info@tallslimcollins.com';
  if (!event || !event.id || !event.type) {
    throw Object.assign(new Error('Invalid Stripe event payload.'), { statusCode: 400, code: 'INVALID_EVENT' });
  }
  if (event.livemode === true) {
    throw Object.assign(new Error('Live-mode webhook rejected in test environment.'), { statusCode: 400, code: 'ENVIRONMENT_MISMATCH' });
  }

  const nowIso = new Date().toISOString();
  const existingEvent = await d1.prepare('SELECT * FROM payment_events WHERE provider_event_id = ?').bind(event.id).first();
  if (existingEvent) {
    return { status: 'duplicate_ignored', event_id: event.id, order_id: existingEvent.order_id };
  }

  const obj = event.data?.object || {};
  const orderId = obj.client_reference_id || obj.metadata?.order_id || null;

  let order = null;
  if (orderId) {
    order = await d1.prepare('SELECT * FROM orders WHERE order_id = ?').bind(orderId).first();
  }
  if (!order && obj.id) {
    order = await d1.prepare('SELECT * FROM orders WHERE stripe_session_id = ?').bind(obj.id).first();
  }

  if (!order) {
    await d1.prepare(`
      INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
      VALUES (?, ?, ?, 'test', 'flagged_mismatch', 'Order not found for event', ?)
    `).bind(event.id, orderId, event.type, nowIso).run();
    return { status: 'flagged_mismatch', reason: 'order_not_found', event_id: event.id };
  }

  const { results: items } = await d1.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(order.order_id).all();
  const skus = items.map(i => i.sku);

  if (event.type === 'checkout.session.completed') {
    const eventCurrency = String(obj.currency || '').toLowerCase();
    const eventTotal = Number(obj.amount_total);
    const isPaid = obj.payment_status === 'paid';
    const sessionMatches = !order.stripe_session_id || !obj.id || order.stripe_session_id === obj.id;
    const orderIdMatches = !obj.client_reference_id || obj.client_reference_id === order.order_id;

    if (eventCurrency !== 'usd' || eventTotal !== Number(order.total_cents) || !isPaid || !sessionMatches || !orderIdMatches) {
      await d1.batch([
        d1.prepare(`UPDATE orders SET order_state = 'needs_review', updated_at = ? WHERE order_id = ?`).bind(nowIso, order.order_id),
        d1.prepare(`UPDATE reservations SET status = 'held_for_review', updated_at = ? WHERE order_id = ? AND status = 'active'`).bind(nowIso, order.order_id),
        d1.prepare(`
          INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
          VALUES (?, ?, ?, 'test', 'flagged_mismatch', ?, ?)
        `).bind(
          event.id,
          order.order_id,
          event.type,
          `Mismatch: currency=${eventCurrency}, amount_total=${eventTotal} vs expected=${order.total_cents}, payment_status=${obj.payment_status}, sessionMatches=${sessionMatches}`,
          nowIso
        ),
        d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
          'webhook_payment_mismatch_flagged',
          'stripe_webhook',
          nowIso,
          JSON.stringify([order.order_id, ...skus]),
          `Amount/identifier mismatch on ${event.id}`
        )
      ]);
      return { status: 'flagged_mismatch', order_id: order.order_id, event_id: event.id };
    }

    const feeCents = Math.round(Number(order.total_cents) * 0.029) + 30;
    const customerEmail = obj.customer_details?.email || order.customer_email || 'buyer@example.com';
    const customerName = obj.customer_details?.name || order.customer_name || 'Studio Collector';
    const paymentRef = obj.payment_intent || obj.id || order.payment_reference;

    const updatedOrderForMsg = {
      ...order,
      customer_email: customerEmail,
      customer_name: customerName,
      payment_reference: paymentRef
    };
    const msgs = buildOrderNotificationMessages(updatedOrderForMsg, items, ownerAlertEmail);

    // Note: customer_receipt_sent / owner_alert_sent stay 0 until dispatchQueuedNotificationsD1 confirms delivery!
    const batchStmts = [
      d1.prepare(`
        UPDATE orders
        SET order_state = 'paid',
            payment_state = 'paid',
            processor_fee_cents = ?,
            payment_reference = COALESCE(?, payment_reference),
            customer_email = ?,
            customer_name = ?,
            updated_at = ?
        WHERE order_id = ?
      `).bind(feeCents, paymentRef, customerEmail, customerName, nowIso, order.order_id),
      d1.prepare(`UPDATE reservations SET status = 'converted_to_sale', updated_at = ? WHERE order_id = ?`).bind(nowIso, order.order_id)
    ];

    for (const sku of skus) {
      batchStmts.push(
        d1.prepare(`UPDATE artworks SET stock_state = 'sold', quantity = 0, updated_at = ? WHERE sku = ?`).bind(nowIso, sku)
      );
    }

    batchStmts.push(
      d1.prepare(`
        INSERT OR IGNORE INTO notifications (notification_id, order_id, notification_type, recipient, subject, body_text, delivery_status, created_at)
        VALUES (?, ?, 'customer_receipt', ?, ?, ?, 'queued', ?)
      `).bind(`NTF-RCPT-${order.order_id}`, order.order_id, customerEmail, msgs.customerSubject, msgs.customerBody, nowIso),
      d1.prepare(`
        INSERT OR IGNORE INTO notifications (notification_id, order_id, notification_type, recipient, subject, body_text, delivery_status, created_at)
        VALUES (?, ?, 'owner_alert', ?, ?, ?, 'queued', ?)
      `).bind(`NTF-OWN-${order.order_id}`, order.order_id, ownerAlertEmail, msgs.ownerSubject, msgs.ownerBody, nowIso),
      d1.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'processed', ?, ?)
      `).bind(
        event.id,
        order.order_id,
        event.type,
        `Confirmed paid (${order.total_cents} cents); notifications queued for delivery`,
        nowIso
      ),
      d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
        'payment_confirmed_inventory_sold',
        'stripe_webhook',
        nowIso,
        JSON.stringify([order.order_id, ...skus]),
        `Event ${event.id} confirmed payment; SKUs marked sold.`
      )
    );

    await d1.batch(batchStmts);

    // Attempt actual notification delivery via configured transport
    const deliveryOutcomes = await dispatchQueuedNotificationsD1(d1, env, { orderId: order.order_id });
    const receiptOutcome = deliveryOutcomes.find(o => o.notification_type === 'customer_receipt');
    const ownerOutcome = deliveryOutcomes.find(o => o.notification_type === 'owner_alert');

    return {
      status: 'paid',
      order_id: order.order_id,
      skus_sold: skus,
      customer_receipt_delivery: receiptOutcome?.status || 'queued',
      owner_alert_delivery: ownerOutcome?.status || 'queued',
      customer_receipt_dispatched: receiptOutcome?.status === 'sent',
      owner_alert_dispatched: ownerOutcome?.status === 'sent'
    };
  }

  if (event.type === 'payment_intent.payment_failed' || event.type === 'checkout.session.async_payment_failed') {
    if (order.payment_state === 'paid' || order.order_state === 'paid') {
      await d1.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'processed', 'Ignored failed payment event because order is already paid', ?)
      `).bind(event.id, order.order_id, event.type, nowIso).run();
      return { status: 'ignored_already_paid', order_id: order.order_id };
    }

    const releaseOnFail = event.type === 'checkout.session.async_payment_failed' || obj.release_reservation === true;
    const stmts = [
      d1.prepare(`
        UPDATE orders
        SET payment_state = 'failed',
            order_state = CASE WHEN ? = 1 THEN 'payment_failed' ELSE order_state END,
            updated_at = ?
        WHERE order_id = ?
      `).bind(releaseOnFail ? 1 : 0, nowIso, order.order_id),
      d1.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'processed', ?, ?)
      `).bind(event.id, order.order_id, event.type, `Payment attempt failed (${obj.last_payment_error?.message || 'card_declined'})`, nowIso),
      d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
        'payment_attempt_failed',
        'stripe_webhook',
        nowIso,
        JSON.stringify([order.order_id, ...skus]),
        `Payment failed on ${event.id}`
      )
    ];

    if (releaseOnFail) {
      stmts.push(
        d1.prepare(`UPDATE reservations SET status = 'released', updated_at = ? WHERE order_id = ? AND status = 'active'`).bind(nowIso, order.order_id)
      );
      for (const sku of skus) {
        stmts.push(
          d1.prepare(`UPDATE artworks SET stock_state = 'available', quantity = 1, updated_at = ? WHERE sku = ? AND stock_state = 'reserved'`).bind(nowIso, sku)
        );
      }
    }

    await d1.batch(stmts);
    return { status: 'payment_failed_recorded', order_id: order.order_id, reservation_released: releaseOnFail };
  }

  if (event.type === 'checkout.session.expired') {
    if (order.payment_state === 'paid' || order.order_state === 'paid') {
      await d1.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'processed', 'Ignored expiration because order is already paid', ?)
      `).bind(event.id, order.order_id, event.type, nowIso).run();
      return { status: 'ignored_already_paid', order_id: order.order_id };
    }

    const stmts = [
      d1.prepare(`UPDATE orders SET order_state = 'expired', updated_at = ? WHERE order_id = ?`).bind(nowIso, order.order_id),
      d1.prepare(`UPDATE reservations SET status = 'released', updated_at = ? WHERE order_id = ? AND status = 'active'`).bind(nowIso, order.order_id)
    ];
    for (const sku of skus) {
      stmts.push(
        d1.prepare(`UPDATE artworks SET stock_state = 'available', quantity = 1, updated_at = ? WHERE sku = ? AND stock_state = 'reserved'`).bind(nowIso, sku)
      );
    }
    stmts.push(
      d1.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'processed', 'Session expired; reservation released and stock returned to available', ?)
      `).bind(event.id, order.order_id, event.type, nowIso),
      d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
        'session_expired_stock_released',
        'stripe_webhook',
        nowIso,
        JSON.stringify([order.order_id, ...skus]),
        `Event ${event.id} expired unpaid session.`
      )
    );
    await d1.batch(stmts);
    return { status: 'expired_released', order_id: order.order_id, skus_released: skus };
  }

  if (event.type === 'charge.refunded') {
    await d1.batch([
      d1.prepare(`UPDATE orders SET order_state = 'refunded', payment_state = 'refunded', updated_at = ? WHERE order_id = ?`).bind(nowIso, order.order_id),
      d1.prepare(`
        INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
        VALUES (?, ?, ?, 'test', 'processed', 'Order marked refunded; artwork remains sold until owner confirms return/condition', ?)
      `).bind(event.id, order.order_id, event.type, nowIso),
      d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
        'order_refunded_awaiting_owner_restock_decision',
        'stripe_webhook',
        nowIso,
        JSON.stringify([order.order_id, ...skus]),
        `Event ${event.id} recorded refund without auto-restocking.`
      )
    ]);
    return { status: 'refunded_no_autorestock', order_id: order.order_id };
  }

  await d1.prepare(`
    INSERT INTO payment_events (provider_event_id, order_id, event_type, environment, processing_state, summary, created_at)
    VALUES (?, ?, ?, 'test', 'processed', 'Recorded event', ?)
  `).bind(event.id, order.order_id, event.type, nowIso).run();
  return { status: 'recorded', order_id: order.order_id };
}

/**
 * Atomic D1 reservation + Stripe Checkout Session creation (with 35-minute expiry buffer and maintenance lock check).
 */
export async function reserveAndCreateCheckoutSessionD1(
  d1,
  stripe,
  payload,
  { taxRateBps = 975, reservationMinutes = 35, originUrl = '' } = {}
) {
  // Check maintenance mode & post-restore reconciliation gate first!
  const settings = await getStudioSettingsMap(d1);
  if (settings.maintenance_mode === '1' || settings.requires_post_restore_reconciliation === '1') {
    throw Object.assign(
      new Error('Studio checkout is temporarily paused for inventory maintenance and Stripe reconciliation.'),
      { statusCode: 503, code: 'MAINTENANCE_LOCK_ACTIVE' }
    );
  }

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

  const uniqueCheck = new Set();
  for (const sku of requestedSkus) {
    if (!sku) throw Object.assign(new Error('Blank SKU provided.'), { statusCode: 400, code: 'INVALID_SKU' });
    if (uniqueCheck.has(sku)) {
      throw Object.assign(new Error(`Duplicate SKU cannot be purchased twice: ${sku}`), { statusCode: 400, code: 'DUPLICATE_SKU' });
    }
    uniqueCheck.add(sku);
  }

  const selectedArtworks = [];
  for (const sku of requestedSkus) {
    const art = await d1.prepare('SELECT * FROM artworks WHERE sku = ?').bind(sku).first();
    if (!art) {
      throw Object.assign(new Error(`Unknown artwork SKU: ${sku}`), { statusCode: 404, code: 'UNKNOWN_SKU' });
    }
    if (!art.published || !art.photo_verified) {
      throw Object.assign(new Error(`Artwork ${sku} is not published for sale.`), { statusCode: 409, code: 'UNPUBLISHED_SKU' });
    }
    if (art.stock_state !== 'available' || Number(art.quantity) < 1) {
      throw Object.assign(new Error(`Artwork ${sku} is currently ${art.stock_state} and cannot be reserved.`), {
        statusCode: 409,
        code: 'SKU_UNAVAILABLE'
      });
    }
    selectedArtworks.push(art);
  }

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

  const pricing = calculateBasketPricing(selectedArtworks, { taxRateBps });
  const now = new Date();
  const nowIso = now.toISOString();
  // Minimum 35-minute buffer to avoid Stripe's 30-minute cutoff during network latency
  const effectiveMinutes = Math.max(35, Number(reservationMinutes) || 35);
  const expiresAtDate = new Date(now.getTime() + effectiveMinutes * 60 * 1000);
  const expiresAtIso = expiresAtDate.toISOString();
  const expiresAtUnix = Math.floor(expiresAtDate.getTime() / 1000);

  const orderId = `TSC-ORD-${nowIso.slice(0, 10).replace(/-/g, '')}-${randomHex(4).toUpperCase()}`;
  const publicToken = randomHex(24);
  const idempotencyKey = payload.idempotency_key
    ? String(payload.idempotency_key)
    : `idem_${orderId}_${randomHex(6)}`;

  const customerName = String(payload.customer_name || '').trim();
  const customerEmail = String(payload.customer_email || '').trim();
  const customerPhone = String(payload.customer_phone || '').trim();
  const marketingOptIn = payload.marketing_opt_in === true ? 1 : 0;

  const reserveStmts = [
    d1.prepare(`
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
    `).bind(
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
    )
  ];

  for (const item of pricing.line_items) {
    const resId = `RES-${orderId}-${item.sku}`;
    reserveStmts.push(
      d1.prepare(`
        INSERT INTO reservations (
          reservation_id, order_id, sku, stripe_session_id, expires_at, status, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, ?, 'active', ?, ?)
      `).bind(resId, orderId, item.sku, expiresAtIso, nowIso, nowIso),
      d1.prepare(`
        UPDATE artworks
        SET stock_state = 'reserved', updated_at = ?
        WHERE sku = ? AND stock_state = 'available' AND quantity = 1
      `).bind(nowIso, item.sku),
      d1.prepare(`
        INSERT INTO order_items (
          order_id, sku, title_snapshot, unit_price_cents,
          discount_share_cents, effective_price_cents, tax_share_cents, pair_group_snapshot
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        orderId,
        item.sku,
        item.title,
        item.unit_price_cents,
        item.discount_share_cents,
        item.effective_price_cents,
        item.tax_share_cents,
        item.pair_group
      )
    );
  }

  reserveStmts.push(
    d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
      'reserve_inventory_for_checkout',
      customerEmail || 'public_buyer',
      nowIso,
      JSON.stringify([orderId, ...requestedSkus]),
      `Reserved ${requestedSkus.join(', ')} until ${expiresAtIso}`
    )
  );

  try {
    await d1.batch(reserveStmts);
  } catch (err) {
    const msg = String(err.message || '');
    if (msg.includes('SKU_UNAVAILABLE') || msg.includes('UNIQUE constraint failed')) {
      throw Object.assign(new Error('One or more selected artworks were just reserved by another buyer.'), {
        statusCode: 409,
        code: 'SKU_UNAVAILABLE'
      });
    }
    throw err;
  }

  try {
    const session = await stripe.createCheckoutSession({
      orderId,
      publicToken,
      idempotencyKey,
      pricing,
      expiresAtUnix,
      customerEmail,
      originUrl
    });
    const updatedIso = new Date().toISOString();
    await d1.batch([
      d1.prepare('UPDATE orders SET stripe_session_id = ?, payment_reference = ?, updated_at = ? WHERE order_id = ?')
        .bind(session.id, session.id, updatedIso, orderId),
      d1.prepare('UPDATE reservations SET stripe_session_id = ?, updated_at = ? WHERE order_id = ?')
        .bind(session.id, updatedIso, orderId)
    ]);

    return {
      order_id: orderId,
      public_token: publicToken,
      stripe_session_id: session.id,
      checkout_url: session.url,
      expires_at: expiresAtIso,
      pricing
    };
  } catch (sessionErr) {
    const reconciled = await stripe.findSessionByIdempotencyKey(idempotencyKey, orderId).catch(() => null);
    if (reconciled && reconciled.id) {
      const updatedIso = new Date().toISOString();
      await d1.batch([
        d1.prepare('UPDATE orders SET stripe_session_id = ?, payment_reference = ?, updated_at = ? WHERE order_id = ?')
          .bind(reconciled.id, reconciled.id, updatedIso, orderId),
        d1.prepare('UPDATE reservations SET stripe_session_id = ?, updated_at = ? WHERE order_id = ?')
          .bind(reconciled.id, updatedIso, orderId)
      ]);
      return {
        order_id: orderId,
        public_token: publicToken,
        stripe_session_id: reconciled.id,
        checkout_url: reconciled.url,
        expires_at: expiresAtIso,
        pricing
      };
    }

    const updatedIso = new Date().toISOString();
    if (sessionErr.code === 'AMBIGUOUS_TIMEOUT') {
      await d1.batch([
        d1.prepare(`UPDATE orders SET order_state = 'needs_review', updated_at = ? WHERE order_id = ?`).bind(updatedIso, orderId),
        d1.prepare(`UPDATE reservations SET status = 'held_for_review', updated_at = ? WHERE order_id = ?`).bind(updatedIso, orderId),
        d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
          'checkout_session_ambiguous_hold',
          'system',
          updatedIso,
          JSON.stringify([orderId, ...requestedSkus]),
          'Ambiguous Stripe timeout; holding stock for reconciliation/review'
        )
      ]);
      throw sessionErr;
    }

    const releaseStmts = [
      d1.prepare(`UPDATE orders SET order_state = 'cancelled', updated_at = ? WHERE order_id = ?`).bind(updatedIso, orderId),
      d1.prepare(`UPDATE reservations SET status = 'released', updated_at = ? WHERE order_id = ?`).bind(updatedIso, orderId)
    ];
    for (const sku of requestedSkus) {
      releaseStmts.push(
        d1.prepare(`UPDATE artworks SET stock_state = 'available', updated_at = ? WHERE sku = ? AND stock_state = 'reserved'`).bind(updatedIso, sku)
      );
    }
    releaseStmts.push(
      d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
        'release_reservation_on_stripe_create_error',
        'system',
        updatedIso,
        JSON.stringify([orderId, ...requestedSkus]),
        sessionErr.message
      )
    );
    await d1.batch(releaseStmts);
    throw sessionErr;
  }
}

/**
 * Reconcile stale reservations, delayed webhooks, post-backup Stripe sessions, and pending notifications on D1.
 */
export async function reconcileStaleReservationsD1(
  d1,
  stripe,
  { now = new Date(), env = {}, includeActiveUnexpired = false } = {}
) {
  const nowIso = now.toISOString();
  const query = includeActiveUnexpired
    ? `SELECT r.*, o.payment_state, o.order_state, o.total_cents
       FROM reservations r
       JOIN orders o ON o.order_id = r.order_id
       WHERE r.status IN ('active', 'held_for_review')`
    : `SELECT r.*, o.payment_state, o.order_state, o.total_cents
       FROM reservations r
       JOIN orders o ON o.order_id = r.order_id
       WHERE r.status = 'active' AND r.expires_at <= ?`;

  const stmt = includeActiveUnexpired ? d1.prepare(query) : d1.prepare(query).bind(nowIso);
  const { results: candidates } = await stmt.all();
  const results = [];

  for (const res of candidates || []) {
    if (res.payment_state === 'paid' || res.order_state === 'paid') {
      await d1.prepare(`UPDATE reservations SET status = 'converted_to_sale', updated_at = ? WHERE reservation_id = ?`)
        .bind(nowIso, res.reservation_id)
        .run();
      results.push({ order_id: res.order_id, sku: res.sku, action: 'kept_sold_already_paid' });
      continue;
    }

    const isPastExpiry = res.expires_at <= nowIso;
    let session = null;
    if (res.stripe_session_id) {
      session = await stripe.getSession(res.stripe_session_id).catch(() => null);
      if (isPastExpiry && session && session.status === 'open' && session.payment_status === 'unpaid') {
        session = await stripe.expireSession(res.stripe_session_id).catch(() => session);
      }
    }

    if (session && session.payment_status === 'paid') {
      await processStripeWebhookEventD1(d1, {
        id: `evt_reconcile_paid_${res.order_id}`,
        type: 'checkout.session.completed',
        livemode: false,
        data: { object: session }
      }, env);
      results.push({ order_id: res.order_id, sku: res.sku, action: 'reconciled_paid' });
    } else if (session && session.status === 'expired' && session.payment_status === 'unpaid') {
      await processStripeWebhookEventD1(d1, {
        id: `evt_reconcile_expired_${res.order_id}`,
        type: 'checkout.session.expired',
        livemode: false,
        data: { object: session }
      }, env);
      results.push({ order_id: res.order_id, sku: res.sku, action: 'released_confirmed_expired' });
    } else if (isPastExpiry) {
      await d1.batch([
        d1.prepare(`UPDATE reservations SET status = 'held_for_review', updated_at = ? WHERE reservation_id = ?`).bind(nowIso, res.reservation_id),
        d1.prepare(`UPDATE orders SET order_state = 'needs_review', updated_at = ? WHERE order_id = ?`).bind(nowIso, res.order_id),
        d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
          'stale_reservation_held_for_review',
          'reconciler',
          nowIso,
          JSON.stringify([res.order_id, res.sku]),
          'Stripe session state uncertain after expiry window; held for owner review.'
        )
      ]);
      results.push({ order_id: res.order_id, sku: res.sku, action: 'held_for_owner_review' });
    }
  }

  // Post-restore & recent Stripe session scan:
  // If a backup snapshot was restored from before a Stripe checkout session was even created/completed,
  // scan recent Stripe sessions (`stripe.listRecentSessions()`) and lock any paid SKUs as `sold`!
  if (typeof stripe.listRecentSessions === 'function') {
    const recentSessions = await stripe.listRecentSessions({ limit: 25 }).catch(() => []);
    for (const sess of recentSessions || []) {
      if (sess && sess.payment_status === 'paid') {
        const orderId = sess.client_reference_id || sess.metadata?.order_id;
        const skusStr = sess.metadata?.skus || '';
        const sessionSkus = skusStr.split(',').map(s => s.trim()).filter(Boolean);
        const existingOrder = orderId
          ? await d1.prepare('SELECT order_id, payment_state FROM orders WHERE order_id = ?').bind(orderId).first()
          : null;

        if (existingOrder && existingOrder.payment_state !== 'paid') {
          await processStripeWebhookEventD1(d1, {
            id: `evt_reconcile_scan_${sess.id}`,
            type: 'checkout.session.completed',
            livemode: false,
            data: { object: sess }
          }, env);
          results.push({ order_id: existingOrder.order_id, action: 'reconciled_paid_from_stripe_scan' });
        } else if (!existingOrder && sessionSkus.length > 0) {
          // Order was created after the restored snapshot! Re-lock the sold SKUs immediately so they can NEVER be double-sold!
          const stmts = [];
          for (const sku of sessionSkus) {
            stmts.push(
              d1.prepare(`UPDATE artworks SET stock_state = 'sold', quantity = 0, updated_at = ? WHERE sku = ?`).bind(nowIso, sku)
            );
          }
          stmts.push(
            d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
              'post_restore_stripe_session_sold_lock',
              'reconciler',
              nowIso,
              JSON.stringify([sess.id, ...sessionSkus]),
              `Locked SKUs sold from post-snapshot paid Stripe session ${sess.id}`
            )
          );
          await d1.batch(stmts);
          results.push({ stripe_session_id: sess.id, skus: sessionSkus, action: 'locked_post_snapshot_paid_skus' });
        }
      }
    }
  }

  // Retry any queued/pending/failed notifications
  const notificationOutcomes = await dispatchQueuedNotificationsD1(d1, env);

  // Clear requires_post_restore_reconciliation flag after successful reconciliation
  await setStudioSetting(d1, 'requires_post_restore_reconciliation', '0');

  return { reservations: results, notifications: notificationOutcomes };
}

export async function recordExternalManualSaleD1(d1, {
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

  const artworks = [];
  for (const sku of skus) {
    const art = await d1.prepare('SELECT * FROM artworks WHERE sku = ?').bind(sku).first();
    if (!art) {
      throw Object.assign(new Error(`Unknown SKU: ${sku}`), { statusCode: 404, code: 'UNKNOWN_SKU' });
    }
    if (art.stock_state !== 'available' || Number(art.quantity) < 1) {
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
  const nowIso = new Date().toISOString();
  const orderId = `TSC-EXT-${nowIso.slice(0, 10).replace(/-/g, '')}-${randomHex(4).toUpperCase()}`;
  const publicToken = randomHex(24);

  const stmts = [
    d1.prepare(`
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
    `).bind(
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
    )
  ];

  for (const item of pricing.line_items) {
    stmts.push(
      d1.prepare(`
        INSERT INTO reservations (
          reservation_id, order_id, sku, stripe_session_id, expires_at, status, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, ?, 'converted_to_sale', ?, ?)
      `).bind(`RES-${orderId}-${item.sku}`, orderId, item.sku, nowIso, nowIso, nowIso),
      d1.prepare(`
        UPDATE artworks SET stock_state = 'sold', quantity = 0, updated_at = ?
        WHERE sku = ? AND stock_state = 'available' AND quantity = 1
      `).bind(nowIso, item.sku),
      d1.prepare(`
        INSERT INTO order_items (
          order_id, sku, title_snapshot, unit_price_cents,
          discount_share_cents, effective_price_cents, tax_share_cents, pair_group_snapshot
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        orderId,
        item.sku,
        item.title,
        item.unit_price_cents,
        item.discount_share_cents,
        item.effective_price_cents,
        item.tax_share_cents,
        item.pair_group
      )
    );
  }

  stmts.push(
    d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
      'record_external_manual_sale',
      actor,
      nowIso,
      JSON.stringify([orderId, ...skus]),
      `Manual ${channel} sale (${finalTotalCents} cents, ref=${paymentReference})`
    )
  );

  try {
    await d1.batch(stmts);
  } catch (err) {
    if (String(err.message || '').includes('SKU_UNAVAILABLE')) {
      throw Object.assign(new Error('One or more SKUs are no longer available.'), { statusCode: 409, code: 'SKU_NOT_AVAILABLE' });
    }
    throw err;
  }

  return { order_id: orderId, channel, total_cents: finalTotalCents, skus };
}

export async function refundOrderAndOptionallyRestockD1(d1, {
  orderId,
  confirmReturnCondition = false,
  reason = '',
  actor = 'owner'
}) {
  const order = await d1.prepare('SELECT * FROM orders WHERE order_id = ?').bind(orderId).first();
  if (!order) {
    throw Object.assign(new Error(`Order not found: ${orderId}`), { statusCode: 404, code: 'ORDER_NOT_FOUND' });
  }
  const { results: items } = await d1.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(orderId).all();
  const skus = items.map(i => i.sku);
  const nowIso = new Date().toISOString();

  const stmts = [
    d1.prepare(`
      UPDATE orders
      SET order_state = 'refunded',
          payment_state = 'refunded',
          fulfillment_state = CASE WHEN ? = 1 THEN 'returned' ELSE fulfillment_state END,
          updated_at = ?
      WHERE order_id = ?
    `).bind(confirmReturnCondition ? 1 : 0, nowIso, orderId)
  ];

  const restockedSkus = [];
  if (confirmReturnCondition === true) {
    for (const sku of skus) {
      stmts.push(
        d1.prepare(`UPDATE artworks SET stock_state = 'available', quantity = 1, updated_at = ? WHERE sku = ?`).bind(nowIso, sku)
      );
      restockedSkus.push(sku);
    }
    stmts.push(
      d1.prepare(`UPDATE reservations SET status = 'released', updated_at = ? WHERE order_id = ?`).bind(nowIso, orderId)
    );
  }

  stmts.push(
    d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
      confirmReturnCondition ? 'order_refunded_and_restocked' : 'order_refunded_held_sold',
      actor,
      nowIso,
      JSON.stringify([orderId, ...skus]),
      reason || (confirmReturnCondition ? 'Owner verified return condition and restocked' : 'Refund recorded; awaiting physical return check')
    )
  );

  await d1.batch(stmts);
  return {
    order_id: orderId,
    order_state: 'refunded',
    restocked: confirmReturnCondition === true,
    restocked_skus: restockedSkus
  };
}

function renderTestStripeCheckoutHtml(session, order, items) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Local Mock Checkout · TallSlimCollins Studio</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #F6F9FC; color: #1A1F36; margin: 0; padding: 24px; }
    .checkout-shell { max-width: 860px; margin: 0 auto; display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
    @media (max-width: 720px) { .checkout-shell { grid-template-columns: 1fr; } }
    .panel { background: #FFF; border-radius: 10px; padding: 24px; box-shadow: 0 6px 20px rgba(0,0,0,0.06); }
    .test-pill { display: inline-block; background: #FFAB00; color: #1A1F36; font-weight: 700; font-size: 0.75rem; padding: 3px 8px; border-radius: 4px; text-transform: uppercase; margin-bottom: 12px; }
    .line-item { display: flex; justify-content: space-between; padding: 10px 0; border-bottom: 1px solid #E3E8EE; font-size: 0.92rem; }
    .total-row { display: flex; justify-content: space-between; padding-top: 14px; font-size: 1.15rem; font-weight: 700; }
    label { display: block; font-size: 0.82rem; font-weight: 600; margin-bottom: 4px; margin-top: 10px; }
    input { width: 100%; padding: 10px; border: 1px solid #C1C9D2; border-radius: 6px; font-size: 0.95rem; box-sizing: border-box; }
    .btn { width: 100%; padding: 12px 16px; border: none; border-radius: 6px; font-weight: 700; font-size: 0.92rem; cursor: pointer; margin-top: 12px; }
    .btn-pay { background: #243B35; color: #FFF; }
    .btn-decline { background: #C0392B; color: #FFF; }
    .btn-cancel { background: #E3E8EE; color: #1A1F36; }
  </style>
</head>
<body>
  <div class="checkout-shell">
    <div class="panel">
      <span class="test-pill">Isolated Local Mock Only · Not Active in Staging</span>
      <h2 style="margin:0 0 6px;">TallSlimCollins Studio</h2>
      <p style="font-size:0.86rem;color:#4F566B;margin-top:0;">Order Reference: <strong>${order.order_id}</strong><br>Session: <code>${session.id}</code></p>
      ${items.map(i => `
        <div class="line-item">
          <span><strong>${i.title_snapshot}</strong> (${i.sku})<br><small style="color:#4F566B;">Local Memphis Pickup Only</small></span>
          <span>${fmtUsd(i.effective_price_cents)}</span>
        </div>
      `).join('')}
      <div class="line-item"><span>Subtotal (After Pair Discount)</span><span>${fmtUsd(order.subtotal_cents - order.discount_cents)}</span></div>
      <div class="line-item"><span>Tennessee / Memphis Sales Tax</span><span>${fmtUsd(order.tax_cents)}</span></div>
      <div class="total-row"><span>Total Due</span><span>${fmtUsd(order.total_cents)}</span></div>
    </div>
    <div class="panel">
      <h3 style="margin-top:0;">Complete Isolated Local Mock Checkout</h3>
      <label for="buyer-name">Full Name</label>
      <input id="buyer-name" type="text" value="${order.customer_name || 'Memphis Art Collector'}">
      <label for="buyer-email">Email for Receipt &amp; Private Pickup Coordination</label>
      <input id="buyer-email" type="email" value="${order.customer_email || 'collector@example.com'}">
      <button type="button" class="btn btn-pay" id="btn-sim-pay">Pay ${fmtUsd(order.total_cents)} (Mock Card 4242)</button>
      <button type="button" class="btn btn-decline" id="btn-sim-decline">Simulate Declined Card (4000...0002)</button>
      <button type="button" class="btn btn-cancel" id="btn-sim-cancel">Cancel &amp; Return to Storefront</button>
      <p id="sim-status" style="font-size:0.85rem;margin-top:12px;color:#4F566B;"></p>
    </div>
  </div>
  <script>
    async function triggerAction(action) {
      const statusEl = document.getElementById('sim-status');
      statusEl.textContent = 'Processing mock checkout action...';
      const res = await fetch('/api/test-stripe/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: '${session.id}',
          order_id: '${order.order_id}',
          action,
          customer_name: document.getElementById('buyer-name').value,
          customer_email: document.getElementById('buyer-email').value
        })
      });
      const out = await res.json();
      if (out.redirect_url) {
        window.location.href = out.redirect_url;
      } else {
        statusEl.textContent = out.message || JSON.stringify(out);
      }
    }
    document.getElementById('btn-sim-pay').addEventListener('click', () => triggerAction('pay'));
    document.getElementById('btn-sim-decline').addEventListener('click', () => triggerAction('decline'));
    document.getElementById('btn-sim-cancel').addEventListener('click', () => {
      window.location.href = '/custom-wall-art.html?checkout=cancelled&order_token=${encodeURIComponent(order.public_token)}';
    });
  </script>
</body>
</html>`;
}

export function createWorkerHandler({ stripeAdapterFactory } = {}) {
  return {
    async fetch(request, env = {}) {
      if (request.method === 'OPTIONS') {
        return jsonResponse(204, {}, {}, request, env);
      }

      const urlObj = new URL(request.url);
      const pathname = urlObj.pathname;
      const baseUrl = `${urlObj.protocol}//${urlObj.host}`;
      const isHttps = urlObj.protocol === 'https:' || request.headers.get('x-forwarded-proto') === 'https';
      const isLocalhost = urlObj.hostname === '127.0.0.1' || urlObj.hostname === 'localhost';
      const clientIp = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '127.0.0.1';

      const d1 = env.DB;
      const r2 = env.MEDIA_BUCKET;
      const adminPassword = String(env.TSC_ADMIN_PASSWORD || '').trim();
      // Fail-closed: no default fallback webhook secret!
      const webhookSecret = String(env.STRIPE_WEBHOOK_SECRET || '').trim();
      const taxRateBps = Number(env.TSC_MEMPHIS_TAX_RATE_BPS ?? 975);
      const ownerAlertEmail = env.TSC_OWNER_ALERT_EMAIL || 'info@tallslimcollins.com';

      const allowLocalMock =
        env.TSC_ALLOW_LOCAL_STRIPE_MOCK === 'true' &&
        isLocalhost &&
        !String(env.STRIPE_SECRET_KEY || '').trim().startsWith('sk_test_');

      // Default Web-native Stripe adapter wired directly to Worker secrets!
      const stripe =
        env.STRIPE_ADAPTER ||
        (stripeAdapterFactory
          ? stripeAdapterFactory(baseUrl, env)
          : createWebStripeAdapter({
              secretKey: env.STRIPE_SECRET_KEY || '',
              baseUrl,
              allowLocalMock
            }));

      const reply = (status, data, headers = {}) => jsonResponse(status, data, headers, request, env);

      async function createAdminToken() {
        const exp = Date.now() + 12 * 60 * 60 * 1000;
        const payload = `admin.${exp}`;
        const sig = await hmacSha256Hex(adminPassword + ':session_key', payload);
        return `${payload}.${sig}`;
      }

      async function verifyAdminAuth() {
        // Fail closed if admin password is missing or too short
        if (!adminPassword || adminPassword.length < 12) {
          throw Object.assign(new Error('Studio Manager admin password is not configured. Failing closed.'), {
            statusCode: 503,
            code: 'ADMIN_AUTH_NOT_CONFIGURED'
          });
        }
        const authHeader = request.headers.get('authorization') || '';
        let token = '';
        if (authHeader.startsWith('Bearer ')) {
          token = authHeader.slice(7).trim();
        } else {
          const cookieHeader = request.headers.get('cookie') || '';
          if (cookieHeader) {
            const cookies = Object.fromEntries(
              cookieHeader.split(';').map(c => {
                const idx = c.indexOf('=');
                return idx > -1 ? [c.slice(0, idx).trim(), decodeURIComponent(c.slice(idx + 1).trim())] : [c.trim(), ''];
              })
            );
            token = cookies.tsc_admin_token || '';
          }
        }
        if (!token) return false;
        if (timingSafeEqualHex(token, adminPassword)) return true;
        const parts = token.split('.');
        if (parts.length !== 3) return false;
        const [role, expStr, sig] = parts;
        if (role !== 'admin' || Number(expStr) < Date.now()) return false;
        const expectedSig = await hmacSha256Hex(adminPassword + ':session_key', `${role}.${expStr}`);
        return timingSafeEqualHex(sig, expectedSig);
      }

      function formatPublicArtwork(row) {
        return {
          sku: row.sku,
          title: row.title || row.descriptive_label,
          description: row.description,
          width_in: row.width_in,
          height_in: row.height_in,
          depth_in: row.depth_in,
          dimensions_display: `${row.width_in}" W × ${row.height_in}" H × ${row.depth_in}" D`,
          material: row.material,
          condition: row.condition,
          images: JSON.parse(row.image_refs_json || '[]'),
          price_cents: row.price_cents,
          prior_price_cents: row.prior_price_cents && row.prior_price_cents > row.price_cents ? row.prior_price_cents : null,
          pair_group: row.pair_group,
          pair_eligible: row.pair_group === 'SQUARE-2-FOR-100' && Number(row.price_cents) === 7500 && !row.prior_price_cents,
          stock_state: row.stock_state,
          available_to_buy: row.stock_state === 'available' && Number(row.quantity) === 1,
          schema_availability:
            row.stock_state === 'available' && Number(row.quantity) === 1
              ? 'https://schema.org/InStock'
              : 'https://schema.org/SoldOut',
          pickup_only_notice: 'Local Memphis pickup only · Pickup location and time arranged privately after payment confirmation.'
        };
      }

      try {
        // 0. Non-Sensitive Staging Readiness & Binding Health Probe
        if (request.method === 'GET' && pathname === '/api/health') {
          let d1Ready = false;
          let seededCount = 0;
          try {
            const row = await d1.prepare('SELECT COUNT(*) AS cnt FROM artworks').first();
            d1Ready = true;
            seededCount = Number(row?.cnt ?? 0);
          } catch (_) {}
          let r2Ready = false;
          try {
            if (r2 && typeof r2.list === 'function') {
              await r2.list({ prefix: 'uploads/' });
              r2Ready = true;
            }
          } catch (_) {}
          const settings = d1Ready ? await getStudioSettingsMap(d1) : {};
          return reply(200, {
            status: d1Ready && r2Ready ? 'ok' : 'degraded',
            environment: env.TSC_ENVIRONMENT || 'test',
            d1_ready: d1Ready,
            r2_ready: r2Ready,
            seeded_artwork_count: seededCount,
            stripe_mode: stripe.mode,
            stripe_test_key_configured: stripe.isRealStripe === true,
            stripe_webhook_secret_configured: webhookSecret.length >= 8,
            admin_password_configured: adminPassword.length >= 12,
            notification_transport_configured: Boolean(
              env.RESEND_API_KEY || env.TSC_NOTIFICATION_WEBHOOK_URL || typeof env.NOTIFICATION_TRANSPORT === 'function'
            ),
            simulator_disabled: !allowLocalMock || stripe.isRealStripe,
            maintenance_mode: settings.maintenance_mode === '1' || settings.requires_post_restore_reconciliation === '1'
          });
        }

        // 1. Stripe Webhook Endpoint (fails closed if STRIPE_WEBHOOK_SECRET is missing)
        if (request.method === 'POST' && pathname === '/api/webhooks/stripe') {
          const rawText = await request.text();
          const sigHeader = request.headers.get('stripe-signature');
          const event = await verifyStripeWebhookSignatureWeb(rawText, sigHeader, webhookSecret);
          const result = await processStripeWebhookEventD1(d1, event, env);
          return reply(200, { received: true, ...result });
        }

        // 2. Public Catalog Endpoint
        if (request.method === 'GET' && pathname === '/api/public/catalog') {
          const settings = await getStudioSettingsMap(d1);
          const { results: rows } = await d1.prepare(`
            SELECT * FROM artworks
            WHERE published = 1 AND photo_verified = 1
            ORDER BY CASE WHEN sku = 'TSC-ORIG-001' THEN 0 ELSE 1 END, sku ASC
          `).all();
          return reply(200, {
            status: 'ok',
            environment: 'test',
            stripe_mode: stripe.mode,
            maintenance_mode: settings.maintenance_mode === '1' || settings.requires_post_restore_reconciliation === '1',
            tax_rate_bps: taxRateBps,
            pair_offer_rule: 'Any two eligible 16" × 16" stretched fabric pieces ($75 each) for $100 before tax.',
            pickup_notice: 'Local Memphis pickup only. Private pickup instructions are sent immediately after confirmed payment.',
            artworks: (rows || []).map(formatPublicArtwork)
          });
        }

        // 3. Public Basket Quote Endpoint
        if (request.method === 'POST' && pathname === '/api/checkout/quote') {
          const payload = await request.json();
          const skus = Array.isArray(payload.skus) ? payload.skus : [];
          const artworks = [];
          for (const sku of skus) {
            const art = await d1.prepare('SELECT * FROM artworks WHERE sku = ? AND published = 1 AND photo_verified = 1').bind(String(sku)).first();
            if (!art) throw Object.assign(new Error(`Artwork ${sku} is not available.`), { statusCode: 404, code: 'UNKNOWN_SKU' });
            artworks.push(art);
          }
          const pricing = calculateBasketPricing(artworks, { taxRateBps });
          return reply(200, { status: 'ok', pricing });
        }

        // 4. Public Checkout Session Endpoint
        if (request.method === 'POST' && pathname === '/api/checkout/session') {
          await enforceRateLimitD1(d1, `checkout:${clientIp}`, { maxRequests: 30, windowMs: 15 * 60 * 1000 });
          const payload = await request.json();
          const sessionInfo = await reserveAndCreateCheckoutSessionD1(d1, stripe, payload, { taxRateBps, originUrl: baseUrl });
          return reply(201, { status: 'reserved', ...sessionInfo });
        }

        // 4b. Isolated Local Mock Checkout Routes — HARD-BLOCKED (403) when real Stripe is configured or outside local mock mode!
        if (pathname.startsWith('/test-stripe-checkout/') || pathname === '/api/test-stripe/complete') {
          if (!allowLocalMock || stripe.isRealStripe) {
            return reply(403, {
              error: 'Simulated payment endpoints are disabled outside isolated localhost mock mode.',
              code: 'SIMULATOR_DISABLED'
            });
          }

          if (request.method === 'GET' && pathname.startsWith('/test-stripe-checkout/')) {
            const sessionId = decodeURIComponent(pathname.replace('/test-stripe-checkout/', '')).trim();
            const order = await d1.prepare('SELECT * FROM orders WHERE stripe_session_id = ?').bind(sessionId).first();
            if (!order) return reply(404, { error: 'Test checkout session not found.' });
            const { results: items } = await d1.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(order.order_id).all();
            const session = (await stripe.getSession(sessionId)) || { id: sessionId };
            return new Response(renderTestStripeCheckoutHtml(session, order, items), {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
            });
          }

          if (request.method === 'POST' && pathname === '/api/test-stripe/complete') {
            const payload = await request.json();
            const { session_id, order_id, action, customer_name, customer_email, simulate_delayed_webhook } = payload;
            const order = await d1.prepare('SELECT * FROM orders WHERE order_id = ?').bind(order_id).first();
            if (!order) return reply(404, { error: 'Order not found.' });

            if (action === 'pay') {
              const sess = await stripe.getSession(session_id);
              if (sess) {
                sess.status = 'complete';
                sess.payment_status = 'paid';
                sess.payment_intent = `pi_test_${randomHex(8)}`;
                sess.customer_details = {
                  name: customer_name || order.customer_name || 'Memphis Collector',
                  email: customer_email || order.customer_email || 'collector@example.com'
                };
              }
              if (!simulate_delayed_webhook) {
                await processStripeWebhookEventD1(d1, {
                  id: `evt_test_hosted_${randomHex(8)}`,
                  type: 'checkout.session.completed',
                  livemode: false,
                  data: {
                    object: sess || {
                      id: session_id,
                      client_reference_id: order_id,
                      currency: 'usd',
                      amount_total: order.total_cents,
                      payment_status: 'paid',
                      payment_intent: `pi_test_${randomHex(8)}`,
                      customer_details: {
                        name: customer_name || order.customer_name || 'Memphis Collector',
                        email: customer_email || order.customer_email || 'collector@example.com'
                      }
                    }
                  }
                }, env);
              }
              return reply(200, {
                status: simulate_delayed_webhook ? 'paid_on_stripe_webhook_delayed' : 'paid_and_webhook_processed',
                redirect_url: `/custom-wall-art.html?checkout=success&order_token=${encodeURIComponent(order.public_token)}`
              });
            }

            if (action === 'decline') {
              await processStripeWebhookEventD1(d1, {
                id: `evt_test_fail_${randomHex(8)}`,
                type: 'payment_intent.payment_failed',
                livemode: false,
                data: {
                  object: {
                    id: session_id,
                    client_reference_id: order_id,
                    last_payment_error: { message: 'Your card was declined (test card 4000...0002).' },
                    release_reservation: payload.release_reservation === true
                  }
                }
              }, env);
              return reply(200, {
                status: 'payment_failed',
                message: 'Your card was declined. Please try another payment method.'
              });
            }

            return reply(400, { error: 'Unsupported test checkout action.' });
          }
        }

        // 5. Public Non-Guessable Tokenized Order Status Endpoint
        if (request.method === 'GET' && pathname === '/api/order/status') {
          const token = urlObj.searchParams.get('token') || '';
          if (!token || token.length < 32) {
            return reply(403, { error: 'Valid non-guessable order token required.' });
          }
          const order = await d1.prepare(`
            SELECT order_id, order_state, payment_state, fulfillment_state,
                   subtotal_cents, discount_cents, tax_cents, total_cents,
                   created_at, updated_at
            FROM orders WHERE public_token = ?
          `).bind(token).first();
          if (!order) return reply(404, { error: 'Order not found.' });
          const { results: items } = await d1.prepare(`
            SELECT sku, title_snapshot, unit_price_cents, discount_share_cents, effective_price_cents
            FROM order_items WHERE order_id = ?
          `).bind(order.order_id).all();
          const receipt = await d1.prepare(`
            SELECT subject, body_text, delivery_status, provider_message_id, delivered_at, created_at
            FROM notifications
            WHERE order_id = ? AND notification_type = 'customer_receipt'
          `).bind(order.order_id).first();

          return reply(200, {
            order_id: order.order_id,
            order_state: order.order_state,
            payment_state: order.payment_state,
            fulfillment_state: order.fulfillment_state,
            subtotal_cents: order.subtotal_cents,
            discount_cents: order.discount_cents,
            tax_cents: order.tax_cents,
            total_cents: order.total_cents,
            items,
            receipt: receipt || null,
            pickup_instructions:
              order.payment_state === 'paid'
                ? `Payment confirmed. TallSlimCollins Studio (${ownerAlertEmail}) will coordinate your private Memphis pickup window directly. Please reference Order ID ${order.order_id}.`
                : order.order_state === 'cancelled' || urlObj.searchParams.get('checkout') === 'cancelled'
                  ? 'Checkout was interrupted before payment completed. Any active reservation will expire automatically if unpaid.'
                  : 'Payment is processing. Your pickup confirmation will appear as soon as Stripe confirms payment.'
          });
        }

        // 6. Public Commission Inquiry Form Endpoint
        if (request.method === 'POST' && pathname === '/api/commissions/inquire') {
          await enforceRateLimitD1(d1, `commission:${clientIp}`, { maxRequests: 15, windowMs: 15 * 60 * 1000 });
          const payload = await request.json();
          if (payload.website_url_honeypot) {
            return reply(200, { status: 'ok', message: 'Inquiry received.' });
          }
          const name = String(payload.name || '').trim();
          const email = String(payload.email || '').trim();
          const phone = String(payload.phone || '').trim();
          const description = String(payload.project_description || '').trim();
          const approxDimensions = String(payload.approx_dimensions || '').trim();

          const fieldErrors = {};
          if (name.length < 2) fieldErrors.name = 'Please enter your name.';
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fieldErrors.email = 'Please enter a valid email address.';
          if (description.length < 10) fieldErrors.project_description = 'Please describe your custom artwork or framing project (at least 10 characters).';
          if (approxDimensions.length < 2) fieldErrors.approx_dimensions = 'Please include approximate wall or frame dimensions.';

          if (Object.keys(fieldErrors).length > 0) {
            return reply(400, {
              error: 'Please check the highlighted form fields.',
              field_errors: fieldErrors,
              fallback_contact: ownerAlertEmail
            });
          }

          const privateAssets = [];
          if (payload.photo_base64 && payload.photo_filename) {
            const bytes = base64ToUint8Array(payload.photo_base64);
            const { ext, contentType } = validateImageUploadBytes({
              filename: payload.photo_filename,
              mimeType: payload.photo_mime,
              bytes
            });
            const safeKey = `private_uploads/comm_${Date.now()}_${randomHex(6)}${ext}`;
            await r2.put(safeKey, bytes, { httpMetadata: { contentType } });
            privateAssets.push(safeKey);
          }

          const nowIso = new Date().toISOString();
          const commissionId = `TSC-COM-${nowIso.slice(0, 10).replace(/-/g, '')}-${randomHex(3).toUpperCase()}`;

          await d1.batch([
            d1.prepare(`
              INSERT INTO commissions (
                commission_id, customer_name, customer_email, customer_phone,
                project_description, approx_dimensions, private_asset_refs_json,
                status, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 'inquired', ?, ?)
            `).bind(commissionId, name, email, phone, description, approxDimensions, JSON.stringify(privateAssets), nowIso, nowIso),
            d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
              'commission_inquiry_submitted',
              email,
              nowIso,
              JSON.stringify([commissionId]),
              `Commission inquiry (${approxDimensions})`
            )
          ]);

          return reply(201, {
            status: 'submitted',
            commission_id: commissionId,
            message: `Thank you, ${name}. Your custom wall art inquiry (${commissionId}) has been logged for Stevan. All custom works are priced by individual quote.`,
            fallback_contact: ownerAlertEmail
          });
        }

        // 7. Admin Login Endpoint (with rate limiting, fail-closed secret check, and Secure cookie in HTTPS)
        if (request.method === 'POST' && pathname === '/api/admin/login') {
          if (!adminPassword || adminPassword.length < 12) {
            return reply(503, { error: 'Studio Manager admin password is not configured. Failing closed.' });
          }
          const payload = await request.json();
          const pw = String(payload.password || '');
          if (!timingSafeEqualHex(pw, adminPassword)) {
            await enforceRateLimitD1(d1, `admin_login_fail:${clientIp}`, { maxRequests: 5, windowMs: 15 * 60 * 1000 });
            return reply(401, { error: 'Invalid Studio Manager credentials.' });
          }
          const token = await createAdminToken();
          const cookieFlags = `tsc_admin_token=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Strict${isHttps ? '; Secure' : ''}`;
          return reply(200, { status: 'authenticated', token }, { 'Set-Cookie': cookieFlags });
        }

        // 8. Protected Admin Endpoints
        if (pathname.startsWith('/api/admin/')) {
          if (!(await verifyAdminAuth())) {
            return reply(401, { error: 'Unauthorized: Owner authentication required.' });
          }

          if (request.method === 'GET' && pathname === '/api/admin/dashboard') {
            const settings = await getStudioSettingsMap(d1);
            const { results: rawArtworks } = await d1.prepare('SELECT * FROM artworks ORDER BY sku ASC').all();
            const artworks = (rawArtworks || []).map(a => ({ ...a, images: JSON.parse(a.image_refs_json || '[]') }));

            const { results: rawOrders } = await d1.prepare('SELECT * FROM orders ORDER BY created_at DESC').all();
            const orders = [];
            for (const o of rawOrders || []) {
              const { results: items } = await d1.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(o.order_id).all();
              orders.push({ ...o, items: items || [] });
            }

            const { results: commissions } = await d1.prepare('SELECT * FROM commissions ORDER BY created_at DESC').all();
            const { results: expenses } = await d1.prepare('SELECT * FROM studio_expenses ORDER BY incurred_date DESC').all();
            const { results: notifications } = await d1.prepare('SELECT * FROM notifications ORDER BY created_at DESC').all();

            const paidOrders = orders.filter(o => o.payment_state === 'paid');
            const grossSalesBeforeTaxCents = paidOrders.reduce((s, o) => s + (Number(o.total_cents) - Number(o.tax_cents)), 0);
            const taxCollectedCents = paidOrders.reduce((s, o) => s + Number(o.tax_cents), 0);
            const processorFeesCents = paidOrders.reduce((s, o) => s + Number(o.processor_fee_cents), 0);
            const totalExpensesCents = (expenses || []).reduce((s, e) => s + Number(e.amount_cents), 0);
            const netProfitCents = grossSalesBeforeTaxCents - processorFeesCents - totalExpensesCents;

            return reply(200, {
              environment: 'test',
              stripe_mode: stripe.mode,
              settings,
              financials: {
                gross_revenue_ex_tax_cents: grossSalesBeforeTaxCents,
                sales_tax_collected_liability_cents: taxCollectedCents,
                processor_fees_cents: processorFeesCents,
                recorded_expenses_cents: totalExpensesCents,
                net_profit_cents: netProfitCents
              },
              artworks,
              orders,
              commissions: commissions || [],
              expenses: expenses || [],
              notifications: notifications || []
            });
          }

          // Toggle Maintenance Mode
          if (request.method === 'POST' && pathname === '/api/admin/maintenance') {
            const payload = await request.json();
            const enable = payload.enabled === true;
            const settings = await getStudioSettingsMap(d1);
            if (!enable && settings.requires_post_restore_reconciliation === '1') {
              return reply(409, {
                error: 'Cannot exit Maintenance Mode after a backup restore until Stripe reconciliation (`POST /api/admin/reconcile`) completes.'
              });
            }
            await setStudioSetting(d1, 'maintenance_mode', enable ? '1' : '0');
            const nowIso = new Date().toISOString();
            await d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`)
              .bind(enable ? 'enable_maintenance_mode' : 'disable_maintenance_mode', 'owner', nowIso, JSON.stringify(['studio_settings']), payload.reason || '')
              .run();
            return reply(200, { status: 'updated', maintenance_mode: enable });
          }

          // Retry pending/failed notifications
          if (request.method === 'POST' && pathname === '/api/admin/notifications/retry') {
            let body = {};
            try { body = await request.json(); } catch (_) {}
            const outcomes = await dispatchQueuedNotificationsD1(d1, env, { orderId: body.order_id || null });
            return reply(200, { status: 'dispatched', outcomes });
          }

          if (request.method === 'POST' && pathname === '/api/admin/artworks') {
            const payload = await request.json();
            const sku = String(payload.sku || '').trim().toUpperCase();
            if (!/^[A-Z0-9-]{3,32}$/.test(sku)) {
              return reply(400, { error: 'Valid SKU (e.g. TSC-ORIG-002) is required.' });
            }
            const existing = await d1.prepare('SELECT * FROM artworks WHERE sku = ?').bind(sku).first();
            const nowIso = new Date().toISOString();

            const title = String(payload.title ?? existing?.title ?? '').trim();
            const descriptiveLabel = String(payload.descriptive_label ?? existing?.descriptive_label ?? title).trim();
            const description = String(payload.description ?? existing?.description ?? '').trim();
            const widthIn = Number(payload.width_in ?? existing?.width_in ?? 16);
            const heightIn = Number(payload.height_in ?? existing?.height_in ?? 16);
            const depthIn = Number(payload.depth_in ?? existing?.depth_in ?? 1.5);
            const material = String(payload.material ?? existing?.material ?? 'Stretched Fabric over 1.5-inch Wood Stretcher Frame').trim();
            const condition = String(payload.condition ?? existing?.condition ?? 'NewCondition').trim();
            const priceCents = Number(payload.price_cents ?? existing?.price_cents ?? 0);
            if (!Number.isInteger(priceCents) || priceCents <= 0) {
              return reply(400, { error: 'price_cents must be a positive integer.' });
            }

            const priorPriceCents =
              payload.prior_price_cents !== undefined && payload.prior_price_cents !== null && payload.prior_price_cents !== ''
                ? Number(payload.prior_price_cents)
                : existing?.prior_price_cents ?? null;

            if (priorPriceCents !== null && (!Number.isInteger(priorPriceCents) || priorPriceCents <= priceCents)) {
              return reply(400, { error: 'prior_price_cents must be strictly greater than current price_cents.' });
            }

            const pairGroup = payload.pair_group !== undefined ? (payload.pair_group || null) : (existing?.pair_group ?? null);
            const images = Array.isArray(payload.images)
              ? payload.images
              : existing
                ? JSON.parse(existing.image_refs_json || '[]')
                : [];
            const photoVerified = payload.photo_verified !== undefined ? (payload.photo_verified ? 1 : 0) : (existing?.photo_verified ?? (images.length > 0 ? 1 : 0));
            const published = payload.published !== undefined ? (payload.published ? 1 : 0) : (existing?.published ?? 0);

            if (published === 1 && (images.length === 0 || !photoVerified || (!title && !descriptiveLabel))) {
              return reply(400, {
                error: 'Cannot publish artwork until at least one verified photo and a confirmed title or descriptive label are attached.'
              });
            }

            if (!existing) {
              await d1.batch([
                d1.prepare(`
                  INSERT INTO artworks (
                    sku, title, descriptive_label, description,
                    width_in, height_in, depth_in, material, condition,
                    image_refs_json, price_cents, prior_price_cents, pair_group,
                    quantity, published, stock_state, photo_verified, notes,
                    created_at, updated_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'available', ?, ?, ?, ?)
                `).bind(sku, title, descriptiveLabel, description, widthIn, heightIn, depthIn, material, condition, JSON.stringify(images), priceCents, priorPriceCents, pairGroup, published, photoVerified, String(payload.notes || ''), nowIso, nowIso),
                d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
                  'create_artwork', 'owner', nowIso, JSON.stringify([sku]), `Created ${sku} (${priceCents} cents, published=${published})`
                )
              ]);
            } else {
              await d1.batch([
                d1.prepare(`
                  UPDATE artworks
                  SET title = ?, descriptive_label = ?, description = ?,
                      width_in = ?, height_in = ?, depth_in = ?,
                      material = ?, condition = ?, image_refs_json = ?,
                      price_cents = ?, prior_price_cents = ?, pair_group = ?,
                      published = ?, photo_verified = ?, notes = ?, updated_at = ?
                  WHERE sku = ?
                `).bind(title, descriptiveLabel, description, widthIn, heightIn, depthIn, material, condition, JSON.stringify(images), priceCents, priorPriceCents, pairGroup, published, photoVerified, String(payload.notes ?? existing.notes ?? ''), nowIso, sku),
                d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
                  'update_artwork', 'owner', nowIso, JSON.stringify([sku]), `Updated ${sku} (price=${priceCents}, published=${published})`
                )
              ]);
            }

            const updated = await d1.prepare('SELECT * FROM artworks WHERE sku = ?').bind(sku).first();
            return reply(200, { status: 'saved', artwork: { ...updated, images: JSON.parse(updated.image_refs_json || '[]') } });
          }

          if (request.method === 'DELETE' && pathname.startsWith('/api/admin/artworks/')) {
            const sku = decodeURIComponent(pathname.replace('/api/admin/artworks/', '')).trim();
            const art = await d1.prepare('SELECT * FROM artworks WHERE sku = ?').bind(sku).first();
            if (!art) return reply(404, { error: 'Artwork not found.' });
            const hasOrderHistory = await d1.prepare('SELECT 1 FROM order_items WHERE sku = ? LIMIT 1').bind(sku).first();
            if (art.stock_state === 'sold' || hasOrderHistory) {
              return reply(409, {
                error: 'Permanent deletion of sold artwork history is prohibited. Sold works are retained in the permanent studio archive.'
              });
            }
            const nowIso = new Date().toISOString();
            await d1.batch([
              d1.prepare('DELETE FROM artworks WHERE sku = ?').bind(sku),
              d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
                'delete_draft_artwork', 'owner', nowIso, JSON.stringify([sku]), 'Deleted unsold draft SKU'
              )
            ]);
            return reply(200, { status: 'deleted', sku });
          }

          if (request.method === 'POST' && pathname === '/api/admin/upload-photo') {
            const payload = await request.json();
            const alt = String(payload.alt || '').trim();
            if (alt.length < 4) {
              return reply(400, { error: 'Accessible alt text is required for every artwork photo.' });
            }
            const bytes = base64ToUint8Array(payload.base64);
            const { ext, contentType } = validateImageUploadBytes({
              filename: payload.filename || 'photo.webp',
              mimeType: payload.mime_type,
              bytes
            });
            const fileName = `art_${Date.now()}_${randomHex(5)}${ext}`;
            const r2Key = `uploads/${fileName}`;
            await r2.put(r2Key, bytes, {
              httpMetadata: { contentType },
              customMetadata: { alt }
            });
            const publicUrl = `/studio-uploads/${fileName}`;
            const nowIso = new Date().toISOString();
            await d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`)
              .bind('upload_artwork_photo', 'owner', nowIso, JSON.stringify([r2Key]), alt)
              .run();
            return reply(201, { status: 'uploaded', image: { url: publicUrl, r2_key: r2Key, alt } });
          }

          if (request.method === 'POST' && pathname === '/api/admin/external-sale') {
            const payload = await request.json();
            const sale = await recordExternalManualSaleD1(d1, {
              skus: payload.skus,
              channel: payload.channel,
              paymentReference: payload.payment_reference,
              actualAmountCents: payload.actual_amount_cents,
              taxCents: payload.tax_cents || 0,
              processorFeeCents: payload.processor_fee_cents || 0,
              customerName: payload.customer_name || '',
              customerEmail: payload.customer_email || '',
              customerPhone: payload.customer_phone || '',
              pickupNotes: payload.pickup_notes || ''
            });
            return reply(201, { status: 'recorded', ...sale });
          }

          if (request.method === 'POST' && pathname === '/api/admin/orders/pickup') {
            const payload = await request.json();
            const orderId = String(payload.order_id || '');
            const state = String(payload.fulfillment_state || '');
            if (!['pickup_pending', 'pickup_scheduled', 'collected'].includes(state)) {
              return reply(400, { error: 'Invalid fulfillment_state.' });
            }
            const nowIso = new Date().toISOString();
            const result = await d1.prepare(`
              UPDATE orders
              SET fulfillment_state = ?, pickup_notes_private = COALESCE(?, pickup_notes_private), updated_at = ?
              WHERE order_id = ?
            `).bind(state, payload.pickup_notes ?? null, nowIso, orderId).run();
            if (!result.meta?.changes) return reply(404, { error: 'Order not found.' });
            await d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`)
              .bind('update_pickup_status', 'owner', nowIso, JSON.stringify([orderId]), `Fulfillment -> ${state}`)
              .run();
            return reply(200, { status: 'updated', order_id: orderId, fulfillment_state: state });
          }

          if (request.method === 'POST' && pathname === '/api/admin/orders/refund') {
            const payload = await request.json();
            const result = await refundOrderAndOptionallyRestockD1(d1, {
              orderId: payload.order_id,
              confirmReturnCondition: payload.confirm_return_condition === true,
              reason: payload.reason || ''
            });
            return reply(200, result);
          }

          if (request.method === 'POST' && pathname === '/api/admin/reconcile') {
            let body = {};
            try { body = await request.json(); } catch (_) {}
            const outcome = await reconcileStaleReservationsD1(d1, stripe, {
              env,
              includeActiveUnexpired: body.include_active_unexpired === true
            });
            return reply(200, {
              status: 'reconciled',
              results: outcome.reservations,
              notifications: outcome.notifications
            });
          }

          if (request.method === 'POST' && pathname === '/api/admin/commissions/quote') {
            const payload = await request.json();
            const commId = String(payload.commission_id || '');
            const comm = await d1.prepare('SELECT * FROM commissions WHERE commission_id = ?').bind(commId).first();
            if (!comm) return reply(404, { error: 'Commission inquiry not found.' });

            const nowIso = new Date().toISOString();
            const quoteCents = payload.quote_cents !== undefined ? Number(payload.quote_cents) : comm.quote_cents;
            const depositReqCents = payload.deposit_required_cents !== undefined ? Number(payload.deposit_required_cents) : comm.deposit_required_cents;
            const depositPaidCents = payload.deposit_paid_cents !== undefined ? Number(payload.deposit_paid_cents) : comm.deposit_paid_cents;
            const balancePaidCents = payload.balance_paid_cents !== undefined ? Number(payload.balance_paid_cents) : comm.balance_paid_cents;
            const status = payload.status || comm.status;

            await d1.batch([
              d1.prepare(`
                UPDATE commissions
                SET quote_cents = ?, deposit_required_cents = ?, deposit_paid_cents = ?,
                    balance_paid_cents = ?, status = ?, payment_reference = COALESCE(?, payment_reference),
                    owner_notes = COALESCE(?, owner_notes), updated_at = ?
                WHERE commission_id = ?
              `).bind(quoteCents, depositReqCents, depositPaidCents, balancePaidCents, status, payload.payment_reference ?? null, payload.owner_notes ?? null, nowIso, commId),
              d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
                'update_commission_quote', 'owner', nowIso, JSON.stringify([commId]), `Status=${status}, quote=${quoteCents}`
              )
            ]);
            const updated = await d1.prepare('SELECT * FROM commissions WHERE commission_id = ?').bind(commId).first();
            return reply(200, { status: 'updated', commission: updated });
          }

          if (request.method === 'POST' && pathname === '/api/admin/commissions/checkout') {
            const payload = await request.json();
            const commId = String(payload.commission_id || '');
            const comm = await d1.prepare('SELECT * FROM commissions WHERE commission_id = ?').bind(commId).first();
            if (!comm) return reply(404, { error: 'Commission not found.' });
            if (!comm.quote_cents || comm.quote_cents <= 0 || !['accepted', 'deposit_paid', 'in_progress'].includes(comm.status)) {
              return reply(409, {
                error: 'Commission checkout is blocked until owner sets a quote and marks scope accepted.'
              });
            }
            const stage = payload.stage === 'balance' ? 'balance' : 'deposit';
            const amountCents =
              stage === 'deposit'
                ? Number(comm.deposit_required_cents || Math.round(comm.quote_cents / 2))
                : Number(comm.quote_cents - comm.deposit_paid_cents);
            if (amountCents <= 0) {
              return reply(400, { error: 'Positive payment amount required for commission checkout.' });
            }
            const orderId = `TSC-COMORD-${Date.now()}`;
            const publicToken = randomHex(24);
            const idempotencyKey = `comm_${commId}_${stage}_${amountCents}`;
            const session = await stripe.createCheckoutSession({
              orderId,
              publicToken,
              idempotencyKey,
              pricing: {
                net_before_tax_cents: amountCents,
                discount_cents: 0,
                tax_cents: 0,
                total_cents: amountCents,
                line_items: [
                  {
                    sku: commId,
                    title: `Custom Wall Art Commission (${stage.toUpperCase()}) — ${comm.customer_name}`,
                    effective_price_cents: amountCents,
                    paired_discount_applied: false
                  }
                ]
              },
              expiresAtUnix: Math.floor(Date.now() / 1000) + 3600,
              customerEmail: comm.customer_email,
              originUrl: baseUrl
            });
            return reply(201, { status: 'created', commission_id: commId, stage, amount_cents: amountCents, checkout_url: session.url });
          }

          if (request.method === 'POST' && pathname === '/api/admin/expenses') {
            const payload = await request.json();
            const expenseId = `EXP-${Date.now()}-${randomHex(3)}`;
            const nowIso = new Date().toISOString();
            await d1.batch([
              d1.prepare(`
                INSERT INTO studio_expenses (expense_id, category, description, amount_cents, incurred_date, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
              `).bind(expenseId, String(payload.category || 'Materials'), String(payload.description || ''), Number(payload.amount_cents || 0), String(payload.incurred_date || nowIso.slice(0, 10)), nowIso),
              d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`).bind(
                'record_expense', 'owner', nowIso, JSON.stringify([expenseId]), payload.description || ''
              )
            ]);
            return reply(201, { status: 'recorded', expense_id: expenseId });
          }

          if (request.method === 'GET' && pathname.startsWith('/api/admin/export/')) {
            const type = pathname.replace('/api/admin/export/', '').trim();
            const csvLines = [];
            if (type === 'inventory') {
              csvLines.push(toCsvRow(['sku', 'title', 'descriptive_label', 'width_in', 'height_in', 'depth_in', 'price_cents', 'prior_price_cents', 'pair_group', 'published', 'stock_state', 'photo_verified', 'updated_at']));
              const { results } = await d1.prepare('SELECT * FROM artworks ORDER BY sku ASC').all();
              for (const r of results || []) {
                csvLines.push(toCsvRow([r.sku, r.title, r.descriptive_label, r.width_in, r.height_in, r.depth_in, r.price_cents, r.prior_price_cents, r.pair_group, r.published, r.stock_state, r.photo_verified, r.updated_at]));
              }
            } else if (type === 'orders') {
              csvLines.push(toCsvRow(['order_id', 'channel', 'order_state', 'payment_state', 'fulfillment_state', 'subtotal_cents', 'discount_cents', 'tax_cents', 'total_cents', 'processor_fee_cents', 'payment_reference', 'customer_name', 'customer_email', 'created_at']));
              const { results } = await d1.prepare('SELECT * FROM orders ORDER BY created_at DESC').all();
              for (const o of results || []) {
                csvLines.push(toCsvRow([o.order_id, o.channel, o.order_state, o.payment_state, o.fulfillment_state, o.subtotal_cents, o.discount_cents, o.tax_cents, o.total_cents, o.processor_fee_cents, o.payment_reference, o.customer_name, o.customer_email, o.created_at]));
              }
            } else if (type === 'tax') {
              csvLines.push(toCsvRow(['order_id', 'channel', 'net_sales_ex_tax_cents', 'tax_collected_cents', 'gross_total_cents', 'created_at']));
              const { results } = await d1.prepare(`SELECT * FROM orders WHERE payment_state = 'paid' ORDER BY created_at DESC`).all();
              for (const o of results || []) {
                csvLines.push(toCsvRow([o.order_id, o.channel, o.total_cents - o.tax_cents, o.tax_cents, o.total_cents, o.created_at]));
              }
            } else {
              return reply(400, { error: 'Unsupported export type. Use inventory, orders, or tax.' });
            }
            return new Response(csvLines.join('\n'), {
              status: 200,
              headers: {
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': `attachment; filename="tsc_${type}_${new Date().toISOString().slice(0, 10)}.csv"`
              }
            });
          }

          if (request.method === 'POST' && pathname === '/api/admin/backup') {
            const snap = await createD1AndR2BackupSnapshot(d1, r2);
            const nowIso = new Date().toISOString();
            await d1.prepare(`INSERT INTO audit_log (action, actor, timestamp, affected_ids, reason) VALUES (?, ?, ?, ?, ?)`)
              .bind('create_d1_r2_backup', 'owner', nowIso, JSON.stringify([snap.snapshot_id]), `D1+R2 backup (${snap.media_count} media files)`)
              .run();
            return reply(201, { status: 'backed_up', ...snap });
          }

          if (request.method === 'POST' && pathname === '/api/admin/restore') {
            const payload = await request.json();
            const restored = await restoreD1AndR2BackupSnapshot(d1, r2, String(payload.snapshot_id || ''), {
              maxAgeHours: Number(payload.max_age_hours ?? 24),
              allowOlderSnapshot: payload.allow_older_snapshot === true
            });
            return reply(200, restored);
          }
        }

        // 9. Serve uploaded artwork images from R2
        if (request.method === 'GET' && pathname.startsWith('/studio-uploads/')) {
          const fileName = pathname.replace('/studio-uploads/', '').replace(/[^a-zA-Z0-9._-]/g, '');
          const obj = await r2.get(`uploads/${fileName}`);
          if (!obj) return reply(404, { error: 'Image not found in R2.' });
          const ab = await obj.arrayBuffer();
          return new Response(ab, {
            status: 200,
            headers: {
              'Content-Type': obj.httpMetadata?.contentType || 'image/webp',
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'public, max-age=31536000, immutable'
            }
          });
        }

        // 10. Explicitly serve Admin UI and Storefront Widget JS directly from the Cloudflare Worker!
        if (request.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
          return new Response(ADMIN_HTML, {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Frame-Options': 'DENY',
              'X-Content-Type-Options': 'nosniff'
            }
          });
        }

        if (
          request.method === 'GET' &&
          (pathname === '/studio-manager/tsc-wall-art-widget.js' || pathname === '/studio-manager/public/tsc-wall-art-widget.js')
        ) {
          return new Response(WIDGET_JS, {
            status: 200,
            headers: {
              'Content-Type': 'application/javascript; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Access-Control-Allow-Origin': '*'
            }
          });
        }

        if (request.method === 'GET' && (pathname === '/custom-wall-art.html' || pathname === '/staging-storefront')) {
          return new Response(STOREFRONT_STAGING_HTML, {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff'
            }
          });
        }

        // 11. Always return a valid 404 Response for unmatched routes in Cloudflare Workers
        return reply(404, { error: 'Endpoint not found.', path: pathname }, { 'X-Worker-Unmatched': '1' });
      } catch (err) {
        return reply(err.statusCode || 500, {
          error: err.message || 'Internal Studio Manager Worker error.',
          code: err.code || 'INTERNAL_ERROR'
        });
      }
    }
  };
}

const defaultWorker = createWorkerHandler();
export default defaultWorker;

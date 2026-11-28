/**
 * Web-Native Stripe Test REST Adapter (100% Web Standards: `fetch`, `crypto.getRandomValues`, `URLSearchParams`).
 * Zero Node-only (`node:*`) dependencies — runs natively inside Cloudflare Workers (`workerd`) and Node 22.
 *
 * Security & Isolation Rules:
 * - Hard-blocks `sk_live_` keys in Phase 1.
 * - When `secretKey` (`sk_test_...`) is configured, talks directly to `https://api.stripe.com/v1/checkout/sessions`.
 * - Enforces a >= 35-minute reservation expiry buffer (`MIN_STRIPE_EXPIRY_BUFFER_SEC = 2100`) so network latency
 *   never violates Stripe's 30-minute minimum cutoff.
 * - Local mock mode is ONLY permitted when `allowLocalMock === true` AND no `sk_test_...` key is configured.
 *   In remote/exposed staging without `allowLocalMock`, missing `STRIPE_SECRET_KEY` fails closed (503).
 */

function randomHexWeb(bytes = 12) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

const MIN_STRIPE_EXPIRY_BUFFER_SEC = 35 * 60; // 35 minutes (>= Stripe 30m minimum + 5m latency safety margin)
const sharedMockSessionsByIdempotency = new Map();
const sharedMockSessionsById = new Map();

export function createWebStripeAdapter({
  secretKey = '',
  baseUrl = 'http://localhost:8787',
  allowLocalMock = false,
  fetchImpl = globalThis.fetch
} = {}) {
  const trimmedKey = String(secretKey || '').trim();
  if (trimmedKey.startsWith('sk_live_')) {
    throw new Error('LIVE STRIPE KEYS ARE HARD-BLOCKED IN PHASE 1 TEST MODE.');
  }

  const hasRealTestKey = trimmedKey.startsWith('sk_test_');
  const isMockAllowed = !hasRealTestKey && allowLocalMock === true;

  const localSessionsByIdempotency = sharedMockSessionsByIdempotency;
  const localSessionsById = sharedMockSessionsById;

  function assertConfigured() {
    if (!hasRealTestKey && !isMockAllowed) {
      throw Object.assign(
        new Error('Stripe test secret key (sk_test_...) is not configured. Checkout is disabled (fail-closed).'),
        { statusCode: 503, code: 'STRIPE_NOT_CONFIGURED' }
      );
    }
  }

  return {
    mode: hasRealTestKey ? 'stripe_test_api' : isMockAllowed ? 'isolated_local_mock' : 'unconfigured_fail_closed',
    isRealStripe: hasRealTestKey,
    isMockAllowed,
    localSessionsById,
    localSessionsByIdempotency,

    async createCheckoutSession({
      orderId,
      publicToken,
      idempotencyKey,
      pricing,
      expiresAtUnix,
      customerEmail,
      originUrl,
      returnBaseUrl
    }) {
      assertConfigured();
      const effectiveBaseUrl = (returnBaseUrl || originUrl || baseUrl).replace(/\/+$/, '');
      const nowSec = Math.floor(Date.now() / 1000);
      const safeExpiresAtUnix = Math.max(Number(expiresAtUnix || 0), nowSec + MIN_STRIPE_EXPIRY_BUFFER_SEC);

      if (!hasRealTestKey) {
        if (localSessionsByIdempotency.has(idempotencyKey)) {
          return localSessionsByIdempotency.get(idempotencyKey);
        }
        const sessionId = `cs_test_${randomHexWeb(12)}`;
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
            idempotency_key: idempotencyKey,
            skus: pricing.line_items.map(i => i.sku).join(',')
          },
          created: nowSec,
          expires_at: safeExpiresAtUnix,
          url: `${effectiveBaseUrl}/test-stripe-checkout/${encodeURIComponent(sessionId)}?order_token=${encodeURIComponent(publicToken)}`
        };
        localSessionsByIdempotency.set(idempotencyKey, session);
        localSessionsById.set(sessionId, session);
        return session;
      }

      const params = new URLSearchParams();
      params.set('mode', 'payment');
      params.set('payment_method_types[0]', 'card');
      params.set('client_reference_id', orderId);
      params.set('expires_at', String(safeExpiresAtUnix));
      params.set('success_url', `${effectiveBaseUrl}/custom-wall-art.html?checkout=success&order_token=${encodeURIComponent(publicToken)}`);
      params.set('cancel_url', `${effectiveBaseUrl}/custom-wall-art.html?checkout=cancelled&order_token=${encodeURIComponent(publicToken)}`);
      params.set('metadata[order_id]', orderId);
      params.set('metadata[idempotency_key]', idempotencyKey);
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

      const resp = await fetchImpl('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${trimmedKey}`,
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

    async findSessionByIdempotencyKey(idempotencyKey, orderId = null) {
      if (!hasRealTestKey) {
        if (localSessionsByIdempotency.has(idempotencyKey)) {
          return localSessionsByIdempotency.get(idempotencyKey);
        }
        return null;
      }
      const resp = await fetchImpl('https://api.stripe.com/v1/checkout/sessions?limit=25', {
        headers: { Authorization: `Bearer ${trimmedKey}` }
      });
      if (!resp.ok) return null;
      const body = await resp.json();
      const list = Array.isArray(body?.data) ? body.data : [];
      return (
        list.find(
          s =>
            s.metadata?.idempotency_key === idempotencyKey ||
            (orderId && (s.client_reference_id === orderId || s.metadata?.order_id === orderId))
        ) || null
      );
    },

    async getSession(sessionId) {
      if (!hasRealTestKey) {
        return localSessionsById.get(sessionId) || null;
      }
      const resp = await fetchImpl(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
        headers: { Authorization: `Bearer ${trimmedKey}` }
      });
      if (!resp.ok) return null;
      return await resp.json();
    },

    async expireSession(sessionId) {
      if (!hasRealTestKey) {
        const sess = localSessionsById.get(sessionId);
        if (sess && sess.status === 'open' && sess.payment_status === 'unpaid') {
          sess.status = 'expired';
        }
        return sess || null;
      }
      const resp = await fetchImpl(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${trimmedKey}` }
      });
      if (!resp.ok) return null;
      return await resp.json();
    },

    async listRecentSessions({ limit = 25 } = {}) {
      if (!hasRealTestKey) {
        return Array.from(localSessionsById.values()).slice(-limit);
      }
      const resp = await fetchImpl(`https://api.stripe.com/v1/checkout/sessions?limit=${Number(limit) || 25}`, {
        headers: { Authorization: `Bearer ${trimmedKey}` }
      });
      if (!resp.ok) return [];
      const body = await resp.json();
      return Array.isArray(body?.data) ? body.data : [];
    }
  };
}

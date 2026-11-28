/**
 * Actual Notification & Receipt Delivery Service (100% Web-Standard, zero `node:*` imports).
 *
 * Lifecycle states in `notifications.delivery_status`:
 * - `queued`: Created atomically inside the D1 payment confirmation batch; not yet transmitted.
 * - `pending`: Delivery attempted when no external transport (Webhook/Resend/custom) was configured; held in outbox.
 * - `sent`: Confirmed delivered by the configured transport (records `provider_message_id` and `delivered_at`).
 * - `failed`: Transport returned an error; eligible for retry via `POST /api/admin/notifications/retry` or `/api/admin/reconcile`.
 */

function fmtUsd(cents) {
  return '$' + (Number(cents || 0) / 100).toFixed(2);
}

export function buildOrderNotificationMessages(order, items, ownerEmail = 'info@tallslimcollins.com') {
  const itemLines = items
    .map(
      i =>
        `- ${i.title_snapshot} (${i.sku}): ${fmtUsd(i.effective_price_cents)}${
          Number(i.discount_share_cents) > 0 ? ` (2-for-$100 pair savings -${fmtUsd(i.discount_share_cents)})` : ''
        }`
    )
    .join('\n');

  const customerSubject = `TallSlimCollins Studio Receipt & Local Memphis Pickup — Order ${order.order_id}`;
  const customerBody = [
    `Thank you for collecting original work from TallSlimCollins Studio.`,
    ``,
    `Order ID: ${order.order_id}`,
    `Payment Status: PAID (${fmtUsd(order.total_cents)})`,
    `Payment Reference: ${order.payment_reference || order.stripe_session_id || 'Confirmed'}`,
    ``,
    `Purchased Studio Artwork:`,
    itemLines,
    ``,
    `Subtotal: ${fmtUsd(order.subtotal_cents)}`,
    Number(order.discount_cents) > 0 ? `Pair Discount: -${fmtUsd(order.discount_cents)}` : null,
    `Tennessee / Memphis Sales Tax: ${fmtUsd(order.tax_cents)}`,
    `Total Paid: ${fmtUsd(order.total_cents)}`,
    ``,
    `LOCAL MEMPHIS PICKUP ARRANGEMENT:`,
    `Your artwork is reserved for you at the Memphis studio. Stevan will contact you directly to schedule your private pickup window. To coordinate immediately, reply or email ${ownerEmail} and reference Order ID ${order.order_id}.`
  ]
    .filter(Boolean)
    .join('\n');

  const ownerSubject = `[TSC STUDIO SALE] Order ${order.order_id} — ${fmtUsd(order.total_cents)} (${items.map(i => i.sku).join(', ')})`;
  const ownerBody = [
    `Confirmed Studio Artwork Sale (${order.channel})`,
    `Order ID: ${order.order_id}`,
    `Buyer: ${order.customer_name || 'Customer'} <${order.customer_email || 'no-email'}> ${order.customer_phone || ''}`.trim(),
    `SKUs Sold: ${items.map(i => i.sku).join(', ')}`,
    `Net Before Tax: ${fmtUsd(Number(order.total_cents) - Number(order.tax_cents))}`,
    `Tax Collected: ${fmtUsd(order.tax_cents)}`,
    `Total Paid: ${fmtUsd(order.total_cents)}`,
    `Action Required: Contact buyer to arrange private Memphis pickup and mark collected in Studio Manager (/admin).`
  ].join('\n');

  return { customerSubject, customerBody, ownerSubject, ownerBody };
}

/**
 * Deliver a single notification via the configured transport in `env`.
 * Supported transports:
 * 1. `env.NOTIFICATION_TRANSPORT` (function for direct Worker/test binding or custom provider)
 * 2. `env.RESEND_API_KEY` (Resend Email REST API `https://api.resend.com/emails`)
 * 3. `env.TSC_NOTIFICATION_WEBHOOK_URL` (HTTPS webhook endpoint for email/SMS relay)
 */
async function transmitSingleNotification(notif, env) {
  const fetchImpl = env.FETCH_IMPL || globalThis.fetch;

  if (typeof env.NOTIFICATION_TRANSPORT === 'function') {
    const res = await env.NOTIFICATION_TRANSPORT(notif);
    if (!res || res.ok === false) {
      throw new Error(res?.error || 'Custom notification transport failed.');
    }
    return {
      delivered: true,
      provider_message_id: res.provider_message_id || `msg_${notif.notification_id}`
    };
  }

  if (env.RESEND_API_KEY) {
    const fromAddr = env.TSC_NOTIFICATION_FROM_EMAIL || 'TallSlimCollins Studio <info@tallslimcollins.com>';
    const resp = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: fromAddr,
        to: [notif.recipient],
        subject: notif.subject,
        text: notif.body_text
      })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.message || `Resend HTTP ${resp.status}`);
    }
    return {
      delivered: true,
      provider_message_id: data.id || `resend_${notif.notification_id}`
    };
  }

  if (env.TSC_NOTIFICATION_WEBHOOK_URL) {
    const resp = await fetchImpl(env.TSC_NOTIFICATION_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env.TSC_NOTIFICATION_WEBHOOK_TOKEN
          ? { Authorization: `Bearer ${env.TSC_NOTIFICATION_WEBHOOK_TOKEN}` }
          : {})
      },
      body: JSON.stringify({
        notification_id: notif.notification_id,
        order_id: notif.order_id,
        notification_type: notif.notification_type,
        recipient: notif.recipient,
        subject: notif.subject,
        body_text: notif.body_text
      })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error || `Webhook HTTP ${resp.status}`);
    }
    return {
      delivered: true,
      provider_message_id: data.message_id || data.id || `wh_${notif.notification_id}`
    };
  }

  return {
    delivered: false,
    unconfigured: true,
    reason: 'No external notification transport configured (set RESEND_API_KEY or TSC_NOTIFICATION_WEBHOOK_URL); held in pending outbox.'
  };
}

/**
 * Dispatch all queued/pending/failed notifications for a specific order (or all orders if orderId is null).
 * Never marks a notification `sent` unless an actual transport confirms delivery.
 */
export async function dispatchQueuedNotificationsD1(d1, env, { orderId = null } = {}) {
  const query = orderId
    ? `SELECT * FROM notifications WHERE order_id = ? AND delivery_status IN ('queued', 'pending', 'failed') ORDER BY created_at ASC`
    : `SELECT * FROM notifications WHERE delivery_status IN ('queued', 'pending', 'failed') ORDER BY created_at ASC LIMIT 50`;

  const stmt = orderId ? d1.prepare(query).bind(orderId) : d1.prepare(query);
  const { results: rows } = await stmt.all();
  const outcomes = [];

  for (const notif of rows || []) {
    const nowIso = new Date().toISOString();
    try {
      const res = await transmitSingleNotification(notif, env);
      if (res.delivered) {
        await d1.prepare(`
          UPDATE notifications
          SET delivery_status = 'sent',
              provider_message_id = ?,
              error_message = NULL,
              attempt_count = attempt_count + 1,
              delivered_at = ?
          WHERE notification_id = ?
        `).bind(res.provider_message_id, nowIso, notif.notification_id).run();

        if (notif.notification_type === 'customer_receipt') {
          await d1.prepare(`UPDATE orders SET customer_receipt_sent = 1, updated_at = ? WHERE order_id = ?`)
            .bind(nowIso, notif.order_id)
            .run();
        } else if (notif.notification_type === 'owner_alert') {
          await d1.prepare(`UPDATE orders SET owner_alert_sent = 1, updated_at = ? WHERE order_id = ?`)
            .bind(nowIso, notif.order_id)
            .run();
        }

        outcomes.push({
          notification_id: notif.notification_id,
          notification_type: notif.notification_type,
          status: 'sent',
          provider_message_id: res.provider_message_id
        });
      } else {
        await d1.prepare(`
          UPDATE notifications
          SET delivery_status = 'pending',
              error_message = ?,
              attempt_count = attempt_count + 1
          WHERE notification_id = ?
        `).bind(res.reason, notif.notification_id).run();
        outcomes.push({
          notification_id: notif.notification_id,
          notification_type: notif.notification_type,
          status: 'pending',
          reason: res.reason
        });
      }
    } catch (err) {
      const errMsg = String(err.message || 'Delivery transport error');
      await d1.prepare(`
        UPDATE notifications
        SET delivery_status = 'failed',
            error_message = ?,
            attempt_count = attempt_count + 1
        WHERE notification_id = ?
      `).bind(errMsg, notif.notification_id).run();
      outcomes.push({
        notification_id: notif.notification_id,
        notification_type: notif.notification_type,
        status: 'failed',
        error: errMsg
      });
    }
  }

  return outcomes;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStudioManagerApp } from '../src/server.mjs';
import defaultWorker from '../src/worker.mjs';
import { createWebStripeAdapter } from '../src/stripe-web.mjs';
import { signStripePayloadForTest } from '../src/checkout-service.mjs';

function createTestEnv({ notificationTransport = null, allowLocalStripeMock = 'true', stripeSecretKey = '' } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-studio-a3-test-'));
  const deliveredMessages = [];
  const defaultTransport =
    notificationTransport !== undefined && notificationTransport !== null
      ? notificationTransport
      : async (notif) => {
          deliveredMessages.push(notif);
          return { ok: true, provider_message_id: `msg_verified_${notif.notification_id}` };
        };

  const app = createStudioManagerApp({
    dbPath: path.join(tmpDir, 'd1-local.sqlite'),
    r2RootDir: path.join(tmpDir, 'r2_bucket'),
    adminPassword: 'test_owner_secret_password_901',
    webhookSecret: 'whsec_test_901_secret',
    stripeSecretKey,
    allowLocalStripeMock,
    notificationTransport: defaultTransport,
    taxRateBps: 975 // 9.75% Memphis TN sales tax
  });
  return new Promise((resolve) => {
    app.server.listen(0, '127.0.0.1', () => {
      const { port } = app.server.address();
      const baseUrl = `http://127.0.0.1:${port}`;
      resolve({
        app,
        baseUrl,
        tmpDir,
        deliveredMessages,
        adminHeaders: {
          Authorization: 'Bearer test_owner_secret_password_901',
          'Content-Type': 'application/json'
        },
        async close() {
          await new Promise(r => app.server.close(r));
          app.db.close();
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      });
    });
  });
}

const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('1. Seed safety & Owner mobile workflow on Cloudflare Workers + D1 + R2 runtime', async () => {
  const env = await createTestEnv();
  try {
    const pub0 = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    assert.equal(pub0.artworks.length, 0, 'All 7 seeded items must remain unpublished drafts initially');

    const badPub = await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-SQ-001', published: true })
    });
    assert.equal(badPub.status, 400);

    const pubOrig = await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-ORIG-001', published: true, photo_verified: true })
    });
    assert.equal(pubOrig.status, 200);

    const uploadRes = await fetch(`${env.baseUrl}/api/admin/upload-photo`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        filename: 'eighth-piece.png',
        mime_type: 'image/png',
        alt: 'Eighth Stretched Fabric Studio Piece 16x16',
        base64: VALID_1X1_PNG_BASE64
      })
    });
    assert.equal(uploadRes.status, 201);
    const { image } = await uploadRes.json();

    const imgFetch = await fetch(`${env.baseUrl}${image.url}`);
    assert.equal(imgFetch.status, 200);
    assert.equal(imgFetch.headers.get('content-type'), 'image/png');

    const create8th = await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        sku: 'TSC-SQ-007',
        title: 'Spottswood Study No. 7',
        width_in: 16,
        height_in: 16,
        depth_in: 1.5,
        price_cents: 7500,
        pair_group: 'SQUARE-2-FOR-100',
        images: [image],
        photo_verified: true,
        published: true
      })
    });
    assert.equal(create8th.status, 200);

    const pub1 = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    assert.equal(pub1.artworks.length, 2);
  } finally {
    await env.close();
  }
});

test('2. Pricing Matrix: Single $75, Pair $100, Three $175, Two Pairs $200, Put Out to Pasture $225, Mixed Basket $325, No Discount Stacking', async () => {
  const env = await createTestEnv();
  try {
    const img = [{ url: '/assets/workshop-fabric-art/put-out-to-pasture-stretched-full.webp', alt: 'Verified Studio Photo' }];
    await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-ORIG-001', published: true, photo_verified: true })
    });
    for (let i = 1; i <= 5; i++) {
      await fetch(`${env.baseUrl}/api/admin/artworks`, {
        method: 'POST',
        headers: env.adminHeaders,
        body: JSON.stringify({
          sku: `TSC-SQ-00${i}`,
          title: `Square Fabric Work #${i}`,
          images: img,
          photo_verified: true,
          published: true
        })
      });
    }
    await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        sku: 'TSC-SQ-006',
        title: 'Square Fabric Work #6 (Individual Discount)',
        price_cents: 6500,
        prior_price_cents: 7500,
        images: img,
        photo_verified: true,
        published: true
      })
    });

    const quote = async (skus) => {
      const r = await fetch(`${env.baseUrl}/api/checkout/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus })
      });
      assert.equal(r.status, 200);
      return (await r.json()).pricing;
    };

    assert.equal((await quote(['TSC-SQ-001'])).net_before_tax_cents, 7500);
    assert.equal((await quote(['TSC-SQ-001', 'TSC-SQ-002'])).net_before_tax_cents, 10000);
    assert.equal((await quote(['TSC-SQ-001', 'TSC-SQ-002', 'TSC-SQ-003'])).net_before_tax_cents, 17500);
    assert.equal((await quote(['TSC-SQ-001', 'TSC-SQ-002', 'TSC-SQ-003', 'TSC-SQ-004'])).net_before_tax_cents, 20000);
    assert.equal((await quote(['TSC-ORIG-001'])).net_before_tax_cents, 22500);
    assert.equal((await quote(['TSC-ORIG-001', 'TSC-SQ-001', 'TSC-SQ-002'])).net_before_tax_cents, 32500);
    assert.equal((await quote(['TSC-SQ-001', 'TSC-SQ-006'])).net_before_tax_cents, 14000);
  } finally {
    await env.close();
  }
});

test('3. D1 Atomic Batch Concurrency: Simultaneous Single & Overlapping Pair Reservations, Duplicate SKUs, and Tampering Rejection', async () => {
  const env = await createTestEnv();
  try {
    const img = [{ url: '/assets/workshop-fabric-art/put-out-to-pasture-stretched-full.webp', alt: 'Verified Studio Photo' }];
    await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-ORIG-001', published: true, photo_verified: true })
    });
    for (let i = 1; i <= 3; i++) {
      await fetch(`${env.baseUrl}/api/admin/artworks`, {
        method: 'POST',
        headers: env.adminHeaders,
        body: JSON.stringify({
          sku: `TSC-SQ-00${i}`,
          title: `Square Fabric Work #${i}`,
          images: img,
          photo_verified: true,
          published: true
        })
      });
    }

    assert.equal(
      (await fetch(`${env.baseUrl}/api/checkout/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus: ['TSC-SQ-001', 'TSC-SQ-001'] })
      })).status,
      400
    );

    assert.equal(
      (await fetch(`${env.baseUrl}/api/checkout/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus: ['TSC-ORIG-001'], price_cents: 100 })
      })).status,
      400
    );

    const [attemptA, attemptB] = await Promise.all([
      fetch(`${env.baseUrl}/api/checkout/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus: ['TSC-ORIG-001'] })
      }),
      fetch(`${env.baseUrl}/api/checkout/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus: ['TSC-ORIG-001'] })
      })
    ]);
    assert.deepEqual([attemptA.status, attemptB.status].sort(), [201, 409]);

    const [pairA, pairB] = await Promise.all([
      fetch(`${env.baseUrl}/api/checkout/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus: ['TSC-SQ-001', 'TSC-SQ-002'] })
      }),
      fetch(`${env.baseUrl}/api/checkout/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus: ['TSC-SQ-002', 'TSC-SQ-003'] })
      })
    ]);
    assert.deepEqual([pairA.status, pairB.status].sort(), [201, 409]);

    const catalog = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    const availableSquares = catalog.artworks.filter(a => a.sku.startsWith('TSC-SQ-') && a.available_to_buy);
    assert.equal(availableSquares.length, 1);
  } finally {
    await env.close();
  }
});

test('4. Payment Verification, Actual Notification Delivery (Queued -> Sent & Failure Retry), Failed Payments, Interrupted Checkout, Delayed Webhooks & Expired Reservations', async () => {
  let shouldFailTransport = true;
  const delivered = [];
  const flakyTransport = async (notif) => {
    if (shouldFailTransport) {
      throw new Error('Simulated SMTP/Resend temporary outage');
    }
    delivered.push(notif);
    return { ok: true, provider_message_id: `resend_live_${notif.notification_id}` };
  };

  const env = await createTestEnv({ notificationTransport: flakyTransport });
  try {
    const img = [{ url: '/assets/workshop-fabric-art/put-out-to-pasture-stretched-full.webp', alt: 'Verified Studio Photo' }];
    await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-ORIG-001', published: true, photo_verified: true })
    });
    for (let i = 1; i <= 2; i++) {
      await fetch(`${env.baseUrl}/api/admin/artworks`, {
        method: 'POST',
        headers: env.adminHeaders,
        body: JSON.stringify({
          sku: `TSC-SQ-00${i}`,
          title: `Square Fabric Work #${i}`,
          images: img,
          photo_verified: true,
          published: true
        })
      });
    }

    // A. Reserve TSC-ORIG-001 ($246.94 with tax) and verify >= 35-minute expiry buffer
    const beforeMs = Date.now();
    const startRes = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        skus: ['TSC-ORIG-001'],
        customer_name: 'Memphis Collector',
        customer_email: 'collector@example.com'
      })
    });
    assert.equal(startRes.status, 201);
    const sessionData = await startRes.json();
    const expiryDiffMin = (Date.parse(sessionData.expires_at) - beforeMs) / 60000;
    assert.ok(expiryDiffMin >= 34.5, `Reservation expiry buffer must be >= 35 minutes (got ${expiryDiffMin.toFixed(1)}m)`);

    // B. Forged amount webhook must be flagged and NOT mark artwork sold
    const forgedEvent = {
      id: 'evt_test_forged_amount_001',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: sessionData.stripe_session_id,
          client_reference_id: sessionData.order_id,
          currency: 'usd',
          amount_total: 1000,
          payment_status: 'paid'
        }
      }
    };
    const signedForged = signStripePayloadForTest(forgedEvent, 'whsec_test_901_secret');
    const forgedOut = await fetch(`${env.baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signedForged.header },
      body: signedForged.rawString
    }).then(r => r.json());
    assert.equal(forgedOut.status, 'flagged_mismatch');

    // C. Complete payment while notification transport is experiencing temporary outage:
    //    Order must transition to paid, but notifications MUST be recorded as `failed` (never falsely marked `sent`!)
    const validEvent = {
      id: 'evt_test_paid_real_001',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: sessionData.stripe_session_id,
          client_reference_id: sessionData.order_id,
          currency: 'usd',
          amount_total: 24694,
          payment_status: 'paid',
          payment_intent: 'pi_test_901_verified',
          customer_details: { name: 'Memphis Collector', email: 'collector@example.com' }
        }
      }
    };
    const signedValid = signStripePayloadForTest(validEvent, 'whsec_test_901_secret');
    const paidOut = await fetch(`${env.baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signedValid.header },
      body: signedValid.rawString
    }).then(r => r.json());

    assert.equal(paidOut.status, 'paid');
    assert.equal(paidOut.customer_receipt_delivery, 'failed', 'Must not claim sent when transport failed');
    assert.equal(paidOut.customer_receipt_dispatched, false);

    // D. Restore transport health and trigger retry via `/api/admin/notifications/retry` -> transitions `failed -> sent`
    shouldFailTransport = false;
    const retryOut = await fetch(`${env.baseUrl}/api/admin/notifications/retry`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ order_id: sessionData.order_id })
    }).then(r => r.json());
    assert.equal(retryOut.outcomes.length, 2);
    assert.ok(retryOut.outcomes.every(o => o.status === 'sent' && o.provider_message_id.startsWith('resend_live_')));
    assert.equal(delivered.length, 2);

    const statusData = await fetch(`${env.baseUrl}/api/order/status?token=${encodeURIComponent(sessionData.public_token)}`).then(r => r.json());
    assert.equal(statusData.receipt.delivery_status, 'sent');
    assert.ok(statusData.receipt.provider_message_id.startsWith('resend_live_'));

    // E. Test Failed Payment, Interrupted Checkout & Expired Reservation on TSC-SQ-001
    const sq1Session = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-SQ-001'] })
    }).then(r => r.json());

    const declineRes = await fetch(`${env.baseUrl}/api/test-stripe/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: sq1Session.stripe_session_id,
        order_id: sq1Session.order_id,
        action: 'decline'
      })
    }).then(r => r.json());
    assert.equal(declineRes.status, 'payment_failed');

    const expireEvent = {
      id: 'evt_test_expire_sq1',
      type: 'checkout.session.expired',
      livemode: false,
      data: { object: { id: sq1Session.stripe_session_id, client_reference_id: sq1Session.order_id } }
    };
    const signedExpire = signStripePayloadForTest(expireEvent, 'whsec_test_901_secret');
    await fetch(`${env.baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signedExpire.header },
      body: signedExpire.rawString
    });

    const catAfterExpire = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    assert.equal(catAfterExpire.artworks.find(a => a.sku === 'TSC-SQ-001').stock_state, 'available');

    // F. Delayed webhook reconciled via `/api/admin/reconcile` on TSC-SQ-002
    const sq2Session = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-SQ-002'], customer_email: 'delayed@example.com' })
    }).then(r => r.json());

    await fetch(`${env.baseUrl}/api/test-stripe/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: sq2Session.stripe_session_id,
        order_id: sq2Session.order_id,
        action: 'pay',
        simulate_delayed_webhook: true
      })
    });

    const recOut = await fetch(`${env.baseUrl}/api/admin/reconcile`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ include_active_unexpired: true })
    }).then(r => r.json());
    assert.ok(recOut.results.some(r => r.order_id === sq2Session.order_id && r.action === 'reconciled_paid'));
  } finally {
    await env.close();
  }
});

test('5. Hardened D1 + R2 Backup/Restore: Maintenance Mode Gate, Anti-Resurrection of Post-Backup Sold Stock, and Partial Failure Protection', async () => {
  const env = await createTestEnv();
  try {
    // Publish TSC-ORIG-001 and TSC-SQ-001
    const img = [{ url: '/assets/workshop-fabric-art/put-out-to-pasture-stretched-full.webp', alt: 'Verified Studio Photo' }];
    await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-ORIG-001', published: true, photo_verified: true })
    });
    await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-SQ-001', title: 'Square Work #1', images: img, published: true, photo_verified: true })
    });

    // Upload an R2 artwork photo
    const upRes = await fetch(`${env.baseUrl}/api/admin/upload-photo`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        filename: 'backup-test-art.png',
        mime_type: 'image/png',
        alt: 'Backup Rehearsal Artwork Photo',
        base64: VALID_1X1_PNG_BASE64
      })
    });
    const { image } = await upRes.json();

    // 1. Take D1 + R2 Backup Snapshot while TSC-ORIG-001 is still AVAILABLE
    const backupRes = await fetch(`${env.baseUrl}/api/admin/backup`, {
      method: 'POST',
      headers: env.adminHeaders
    });
    assert.equal(backupRes.status, 201);
    const backupData = await backupRes.json();

    // 2. AFTER the backup is taken, TSC-ORIG-001 is SOLD via manual Venmo sale (or Stripe payment)!
    const postBackupSale = await fetch(`${env.baseUrl}/api/admin/external-sale`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        skus: ['TSC-ORIG-001'],
        channel: 'venmo_business',
        payment_reference: 'VENMO-POST-BACKUP-SALE',
        actual_amount_cents: 22500,
        customer_name: 'Post-Backup Buyer'
      })
    });
    assert.equal(postBackupSale.status, 201);

    // 3. Attempting to restore WITHOUT enabling Maintenance Mode MUST be rejected (409)
    const unmaintainedRestore = await fetch(`${env.baseUrl}/api/admin/restore`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ snapshot_id: backupData.snapshot_id })
    });
    assert.equal(unmaintainedRestore.status, 409, 'Restore without maintenance mode must be blocked');

    // 4. Enable Maintenance Mode -> public checkout is immediately blocked (503)
    const maintOn = await fetch(`${env.baseUrl}/api/admin/maintenance`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ enabled: true, reason: 'Testing snapshot restore' })
    });
    assert.equal(maintOn.status, 200);

    const blockedCheckout = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-SQ-001'] })
    });
    assert.equal(blockedCheckout.status, 503, 'Public checkout must be blocked during maintenance mode');

    // 5. Simulate accidental deletion of R2 photo and draft SKU TSC-SQ-005, then restore from the pre-sale snapshot
    await env.app.r2.delete(image.r2_key);
    await fetch(`${env.baseUrl}/api/admin/artworks/TSC-SQ-005`, {
      method: 'DELETE',
      headers: env.adminHeaders
    });

    const restoreRes = await fetch(`${env.baseUrl}/api/admin/restore`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ snapshot_id: backupData.snapshot_id })
    });
    assert.equal(restoreRes.status, 200);
    const restoreOut = await restoreRes.json();

    // CRITICAL VERIFICATION: Even though TSC-ORIG-001 was 'available' inside the snapshot,
    // the post-backup sale MUST NOT be resurrected! TSC-ORIG-001 must remain 'sold'!
    assert.ok(restoreOut.protected_post_backup_sold_skus.includes('TSC-ORIG-001'), 'Post-backup sold SKU must be protected');
    const dashAfterRestore = await fetch(`${env.baseUrl}/api/admin/dashboard`, { headers: env.adminHeaders }).then(r => r.json());
    assert.equal(dashAfterRestore.artworks.find(a => a.sku === 'TSC-ORIG-001').stock_state, 'sold');
    assert.ok(dashAfterRestore.artworks.some(a => a.sku === 'TSC-SQ-005'), 'Deleted draft SKU restored');
    assert.equal((await fetch(`${env.baseUrl}${image.url}`)).status, 200, 'Deleted R2 photo restored');

    // 6. Attempting to exit Maintenance Mode BEFORE running post-restore Stripe reconciliation MUST be blocked (409)
    const prematureExit = await fetch(`${env.baseUrl}/api/admin/maintenance`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(prematureExit.status, 409, 'Cannot exit maintenance mode until post-restore Stripe reconciliation completes');

    // 7. Run Stripe reconciliation (`POST /api/admin/reconcile`), then exit Maintenance Mode -> checkout resumes!
    await fetch(`${env.baseUrl}/api/admin/reconcile`, {
      method: 'POST',
      headers: env.adminHeaders
    });
    const exitMaint = await fetch(`${env.baseUrl}/api/admin/maintenance`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ enabled: false })
    });
    assert.equal(exitMaint.status, 200);

    // Verify TSC-ORIG-001 cannot be bought after restore, while TSC-SQ-001 can now be reserved
    assert.equal(
      (await fetch(`${env.baseUrl}/api/checkout/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skus: ['TSC-ORIG-001'] })
      })).status,
      409
    );
  } finally {
    await env.close();
  }
});

test('6. Storefront Integration (custom-wall-art.html), Mobile iPhone Viewport Readiness, SEO Preservation & Secret File Protection', async () => {
  const env = await createTestEnv();
  try {
    const htmlRes = await fetch(`${env.baseUrl}/custom-wall-art.html`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();

    assert.ok(html.includes('<link rel="canonical" href="https://tallslimcollins.com/custom-wall-art.html">'));
    assert.ok(html.includes('"@type": ["Product", "VisualArtwork"]'));
    assert.ok(html.includes('href="timeline-dossier.html"'));
    assert.ok(html.includes('src="studio-manager/public/tsc-wall-art-widget.js"'));

    const widgetRes = await fetch(`${env.baseUrl}/studio-manager/public/tsc-wall-art-widget.js`);
    assert.equal(widgetRes.status, 200);
    const widgetJs = await widgetRes.text();
    assert.ok(widgetJs.includes('min-height: 44px'));
    assert.ok(widgetJs.includes('font-size: 16px'));

    assert.equal((await fetch(`${env.baseUrl}/.env`)).status, 403);
    assert.equal((await fetch(`${env.baseUrl}/PRINTIFY_KEY.txt`)).status, 403);
  } finally {
    await env.close();
  }
});

test('7. Milestone A3 Cloudflare Worker Hardening: Zero Node Imports, Web-Native Stripe REST Adapter, Simulator Lockdown, Fail-Closed Secrets, HTTPS Cookie & Rate Limiting', async () => {
  const env = await createTestEnv();
  try {
    // A. Verify worker.mjs and all its imported modules have ZERO `node:*` imports
    const workerGraphFiles = [
      'worker.mjs',
      'pricing.mjs',
      'stripe-web.mjs',
      'backup-service.mjs',
      'notification-service.mjs',
      'static-assets.mjs'
    ];
    for (const file of workerGraphFiles) {
      const src = fs.readFileSync(path.join(process.cwd(), 'studio-manager', 'src', file), 'utf8');
      assert.equal(/from\s+['"]node:/.test(src), false, `${file} must have zero node:* imports for Cloudflare Workers`);
    }

    // B. Execute defaultWorker.fetch(request, workerEnv) directly against a staging hostname (`https://tsc-studio-manager-staging.workers.dev`)
    //    WITHOUT injecting `STRIPE_ADAPTER`, verifying Web-native Stripe REST adapter & simulator lockdown!
    const stripeApiCalls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('https://api.stripe.com/v1/checkout/sessions')) {
        stripeApiCalls.push({ url: String(url), init });
        return new Response(
          JSON.stringify({
            id: 'cs_test_real_stripe_api_session_001',
            object: 'checkout.session',
            livemode: false,
            status: 'open',
            payment_status: 'unpaid',
            url: 'https://checkout.stripe.com/c/pay/cs_test_real_stripe_api_session_001'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return origFetch(url, init);
    };

    try {
      // Publish TSC-ORIG-001
      await origFetch(`${env.baseUrl}/api/admin/artworks`, {
        method: 'POST',
        headers: env.adminHeaders,
        body: JSON.stringify({ sku: 'TSC-ORIG-001', published: true, photo_verified: true })
      });

      const stagingEnv = {
        DB: env.app.d1,
        MEDIA_BUCKET: env.app.r2,
        TSC_ADMIN_PASSWORD: 'staging_owner_secret_password_901',
        STRIPE_SECRET_KEY: 'sk_test_sandbox_tallslimcollins_design_key',
        STRIPE_WEBHOOK_SECRET: 'whsec_staging_verified_secret',
        TSC_ALLOW_LOCAL_STRIPE_MOCK: 'false',
        TSC_MEMPHIS_TAX_RATE_BPS: '975'
      };

      // 1. Direct Worker checkout call uses Web-native Stripe REST adapter (`https://api.stripe.com/v1/checkout/sessions`)
      const coResp = await defaultWorker.fetch(
        new Request('https://tsc-studio-manager-staging.workers.dev/api/checkout/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10' },
          body: JSON.stringify({ skus: ['TSC-ORIG-001'], customer_email: 'sandbox@tallslimcollins.com' })
        }),
        stagingEnv
      );
      assert.equal(coResp.status, 201);
      const coData = await coResp.json();
      assert.equal(coData.checkout_url, 'https://checkout.stripe.com/c/pay/cs_test_real_stripe_api_session_001');
      assert.equal(stripeApiCalls.length, 1, 'Web-native Stripe adapter called https://api.stripe.com/v1/checkout/sessions');
      assert.ok(stripeApiCalls[0].init.headers['Idempotency-Key'], 'Idempotency-Key header sent to Stripe REST API');

      // 2. Simulator endpoints (`/api/test-stripe/complete` and `/test-stripe-checkout/...`) MUST be hard-blocked (403) in staging!
      const simBlocked1 = await defaultWorker.fetch(
        new Request('https://tsc-studio-manager-staging.workers.dev/api/test-stripe/complete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: coData.stripe_session_id, order_id: coData.order_id, action: 'pay' })
        }),
        stagingEnv
      );
      assert.equal(simBlocked1.status, 403, 'Simulator endpoint must return 403 Forbidden when real Stripe is configured');

      // 3. Fail-closed webhook when STRIPE_WEBHOOK_SECRET is missing (503)
      const noSecretWh = await defaultWorker.fetch(
        new Request('https://tsc-studio-manager-staging.workers.dev/api/webhooks/stripe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=123,v1=abc' },
          body: '{}'
        }),
        { ...stagingEnv, STRIPE_WEBHOOK_SECRET: '' }
      );
      assert.equal(noSecretWh.status, 503, 'Missing webhook secret must fail closed with 503');

      // 4. HTTPS Admin Login sets `; Secure` flag on session cookie
      const loginResp = await defaultWorker.fetch(
        new Request('https://tsc-studio-manager-staging.workers.dev/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.11' },
          body: JSON.stringify({ password: 'staging_owner_secret_password_901' })
        }),
        stagingEnv
      );
      assert.equal(loginResp.status, 200);
      const setCookie = loginResp.headers.get('set-cookie') || '';
      assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict') && setCookie.includes('Secure'));

      // 5. Rate limiting on repeated failed admin logins -> 429 Too Many Requests
      for (let i = 0; i < 5; i++) {
        const failLogin = await defaultWorker.fetch(
          new Request('https://tsc-studio-manager-staging.workers.dev/api/admin/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.99' },
            body: JSON.stringify({ password: 'wrong_password' })
          }),
          stagingEnv
        );
        assert.equal(failLogin.status, 401);
      }
      const rateLimitedLogin = await defaultWorker.fetch(
        new Request('https://tsc-studio-manager-staging.workers.dev/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.99' },
          body: JSON.stringify({ password: 'wrong_password' })
        }),
        stagingEnv
      );
      assert.equal(rateLimitedLogin.status, 429, '6th failed admin login from same IP must return 429 Too Many Requests');

      // 6. Standalone Worker serves `/api/health`, `/admin`, `/custom-wall-art.html`, `/studio-manager/public/tsc-wall-art-widget.js`, and returns 404 Response for unmatched routes
      const healthRes = await defaultWorker.fetch(
        new Request('https://tsc-studio-manager-staging.workers.dev/api/health'),
        stagingEnv
      );
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.status, 'ok');
      assert.equal(healthJson.d1_ready, true);
      assert.equal(healthJson.r2_ready, true);
      assert.equal(healthJson.stripe_test_key_configured, true);
      assert.equal(healthJson.simulator_disabled, true);

      const workerStorefrontRes = await defaultWorker.fetch(
        new Request('https://tsc-studio-manager-staging.workers.dev/custom-wall-art.html'),
        stagingEnv
      );
      assert.equal(workerStorefrontRes.status, 200);
      assert.ok((await workerStorefrontRes.text()).includes('tsc-wall-art-widget.js'));

      const workerAdminRes = await defaultWorker.fetch(
        new Request('https://tsc-studio-manager-staging.workers.dev/admin'),
        stagingEnv
      );
      assert.equal(workerAdminRes.status, 200);
      assert.ok((await workerAdminRes.text()).includes('TallSlimCollins Studio Manager'));

      const workerUnmatchedRes = await defaultWorker.fetch(
        new Request('https://tsc-studio-manager-staging.workers.dev/non-existent-route'),
        stagingEnv
      );
      assert.ok(workerUnmatchedRes instanceof Response, 'Unmatched route must return a valid Web Response object');
      assert.equal(workerUnmatchedRes.status, 404);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    await env.close();
  }
});

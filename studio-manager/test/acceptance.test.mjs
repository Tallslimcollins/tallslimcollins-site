import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStudioManagerApp } from '../src/server.mjs';
import { signStripePayloadForTest } from '../src/checkout-service.mjs';

function createTestEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-studio-d1r2-test-'));
  const app = createStudioManagerApp({
    dbPath: path.join(tmpDir, 'd1-local.sqlite'),
    r2RootDir: path.join(tmpDir, 'r2_bucket'),
    adminPassword: 'test_owner_secret_password_901',
    webhookSecret: 'whsec_test_901_secret',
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

    // Attempt to publish TSC-SQ-001 without verified photo/title must be blocked (400)
    const badPub = await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-SQ-001', published: true })
    });
    assert.equal(badPub.status, 400);

    // Publish TSC-ORIG-001 (Put Out to Pasture)
    const pubOrig = await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-ORIG-001', published: true, photo_verified: true })
    });
    assert.equal(pubOrig.status, 200);

    // Owner uploads photo to R2 and adds 8th piece (TSC-SQ-007) from iPhone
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

    // Verify uploaded photo is served from R2 bucket via /studio-uploads/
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

    // Duplicate SKU rejected
    const dupRes = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-SQ-001', 'TSC-SQ-001'] })
    });
    assert.equal(dupRes.status, 400);

    // Client price tampering rejected
    const tamperRes = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-ORIG-001'], price_cents: 100 })
    });
    assert.equal(tamperRes.status, 400);

    // Two simultaneous checkout attempts for TSC-ORIG-001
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

    // Overlapping pair attempts on D1 batch: [TSC-SQ-001, TSC-SQ-002] vs [TSC-SQ-002, TSC-SQ-003]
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
    assert.equal(availableSquares.length, 1, 'D1 trigger rolled back the rejected overlapping pair cleanly');
  } finally {
    await env.close();
  }
});

test('4. Hosted Stripe Test Transaction, Payment/Amount Verification, Customer Receipts, Owner Notifications, Failed Payments, Interrupted Checkout, Delayed Webhooks & Expired Reservations', async () => {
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

    // A. Start Stripe-hosted test checkout session for TSC-ORIG-001 ($225 + $21.94 tax = 24694 cents)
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

    // Verify hosted test checkout page renders with order ID, SKU, and total
    const hostedHtml = await fetch(sessionData.checkout_url).then(r => r.text());
    assert.ok(hostedHtml.includes(sessionData.order_id));
    assert.ok(hostedHtml.includes('TSC-ORIG-001'));
    assert.ok(hostedHtml.includes('$246.94'));

    // B. Verify mismatched amount webhook does NOT mark artwork sold!
    const forgedAmountEvent = {
      id: 'evt_test_forged_amount_001',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: sessionData.stripe_session_id,
          client_reference_id: sessionData.order_id,
          currency: 'usd',
          amount_total: 1000, // Wrong amount! Expected 24694
          payment_status: 'paid'
        }
      }
    };
    const signedForged = signStripePayloadForTest(forgedAmountEvent, 'whsec_test_901_secret');
    const forgedOut = await fetch(`${env.baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signedForged.header },
      body: signedForged.rawString
    }).then(r => r.json());
    assert.equal(forgedOut.status, 'flagged_mismatch');

    // Artwork must still NOT be sold after forged webhook
    const dashAfterForged = await fetch(`${env.baseUrl}/api/admin/dashboard`, { headers: env.adminHeaders }).then(r => r.json());
    assert.notEqual(dashAfterForged.artworks.find(a => a.sku === 'TSC-ORIG-001').stock_state, 'sold');

    // C. Complete the actual Stripe-hosted test transaction with verified amount & identifiers
    const payRes = await fetch(`${env.baseUrl}/api/test-stripe/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: sessionData.stripe_session_id,
        order_id: sessionData.order_id,
        action: 'pay',
        customer_name: 'Memphis Collector',
        customer_email: 'collector@example.com'
      })
    });
    assert.equal(payRes.status, 200);
    const payOut = await payRes.json();
    assert.equal(payOut.status, 'paid_and_webhook_processed');

    // D. Verify Customer Receipt & Owner Notification were generated (exactly 1 each)
    const statusData = await fetch(`${env.baseUrl}/api/order/status?token=${encodeURIComponent(sessionData.public_token)}`).then(r => r.json());
    assert.equal(statusData.payment_state, 'paid');
    assert.ok(statusData.receipt, 'Customer receipt must be attached to tokenized order confirmation');
    assert.ok(statusData.receipt.body_text.includes(sessionData.order_id));
    assert.ok(statusData.receipt.body_text.includes('LOCAL MEMPHIS PICKUP ARRANGEMENT'));

    const dashPaid = await fetch(`${env.baseUrl}/api/admin/dashboard`, { headers: env.adminHeaders }).then(r => r.json());
    const orderNotifications = dashPaid.notifications.filter(n => n.order_id === sessionData.order_id);
    assert.equal(orderNotifications.length, 2, 'Exactly 1 customer_receipt and 1 owner_alert must exist');
    assert.ok(orderNotifications.some(n => n.notification_type === 'customer_receipt' && n.recipient === 'collector@example.com'));
    assert.ok(orderNotifications.some(n => n.notification_type === 'owner_alert' && n.recipient === 'info@tallslimcollins.com'));

    // E. Test Failed Payment & Expired Reservation on TSC-SQ-001
    const sq1Session = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-SQ-001'] })
    }).then(r => r.json());

    // Simulate declined card on hosted checkout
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

    // Simulate interrupted checkout status check (`?checkout=cancelled`)
    const interruptedStatus = await fetch(
      `${env.baseUrl}/api/order/status?token=${encodeURIComponent(sq1Session.public_token)}&checkout=cancelled`
    ).then(r => r.json());
    assert.ok(interruptedStatus.pickup_instructions.includes('Checkout was interrupted'));

    // Now expire the unpaid session via checkout.session.expired webhook -> stock returns to available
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

    // F. Test Delayed Webhook Reconciled via Stripe Session API on TSC-SQ-002
    const sq2Session = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-SQ-002'], customer_email: 'delayed@example.com' })
    }).then(r => r.json());

    // Complete payment on Stripe with `simulate_delayed_webhook: true`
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

    // Before reconciliation, order is still pending_payment and TSC-SQ-002 is reserved
    const beforeRec = await fetch(`${env.baseUrl}/api/order/status?token=${encodeURIComponent(sq2Session.public_token)}`).then(r => r.json());
    assert.equal(beforeRec.payment_state, 'unpaid');

    // Run reconciliation (`include_active_unexpired: true`) -> pulls paid state from Stripe Session API!
    const recOut = await fetch(`${env.baseUrl}/api/admin/reconcile`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ include_active_unexpired: true })
    }).then(r => r.json());
    assert.ok(recOut.results.some(r => r.order_id === sq2Session.order_id && r.action === 'reconciled_paid'));

    const afterRec = await fetch(`${env.baseUrl}/api/order/status?token=${encodeURIComponent(sq2Session.public_token)}`).then(r => r.json());
    assert.equal(afterRec.payment_state, 'paid');
    assert.ok(afterRec.receipt, 'Delayed webhook reconciliation must also dispatch the customer receipt');
  } finally {
    await env.close();
  }
});

test('5. Security, Commissions, and Full D1 + R2 Database & Photo Backup/Restoration Rehearsal', async () => {
  const env = await createTestEnv();
  try {
    // 1. Unauthorized admin access denied (401)
    assert.equal((await fetch(`${env.baseUrl}/api/admin/dashboard`)).status, 401);

    // 2. Upload an artwork photo to R2 and submit a commission inquiry with a private R2 photo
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
    assert.equal(upRes.status, 201);
    const { image } = await upRes.json();

    const commRes = await fetch(`${env.baseUrl}/api/commissions/inquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Cooper-Young Client',
        email: 'cy@example.com',
        approx_dimensions: '36" × 48" × 1.5"',
        project_description: 'Custom large-scale stretched fabric piece for dining room.',
        photo_filename: 'wall-ref.png',
        photo_mime: 'image/png',
        photo_base64: VALID_1X1_PNG_BASE64
      })
    });
    assert.equal(commRes.status, 201);
    const { commission_id } = await commRes.json();

    // 3. Create D1 + R2 Snapshot Backup
    const backupRes = await fetch(`${env.baseUrl}/api/admin/backup`, {
      method: 'POST',
      headers: env.adminHeaders
    });
    assert.equal(backupRes.status, 201);
    const backupData = await backupRes.json();
    assert.equal(backupData.media_count, 2, 'Both public artwork photo and private commission photo must be backed up in R2');

    // 4. Simulate accidental data & photo loss: delete the uploaded photo from R2 and delete a draft artwork from D1
    await env.app.r2.delete(image.r2_key);
    assert.equal((await fetch(`${env.baseUrl}${image.url}`)).status, 404, 'Deleted R2 photo returns 404 before restore');

    await fetch(`${env.baseUrl}/api/admin/artworks/TSC-SQ-006`, {
      method: 'DELETE',
      headers: env.adminHeaders
    });

    // 5. Execute D1 + R2 Restore from snapshot_id
    const restoreRes = await fetch(`${env.baseUrl}/api/admin/restore`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ snapshot_id: backupData.snapshot_id })
    });
    assert.equal(restoreRes.status, 200);
    const restoreOut = await restoreRes.json();
    assert.equal(restoreOut.restored_media_count, 2);

    // Verify both the deleted D1 row (TSC-SQ-006) AND the deleted R2 photo binary are restored!
    const restoredImgRes = await fetch(`${env.baseUrl}${image.url}`);
    assert.equal(restoredImgRes.status, 200, 'Restored R2 photo is served with 200 OK');

    const dashRestored = await fetch(`${env.baseUrl}/api/admin/dashboard`, { headers: env.adminHeaders }).then(r => r.json());
    assert.ok(dashRestored.artworks.some(a => a.sku === 'TSC-SQ-006'), 'Deleted SKU restored in D1');
    assert.ok(dashRestored.commissions.some(c => c.commission_id === commission_id), 'Commission inquiry preserved in D1');
  } finally {
    await env.close();
  }
});

test('6. Storefront Integration (custom-wall-art.html), Mobile iPhone Viewport Readiness, SEO Preservation & Secret File Protection', async () => {
  const env = await createTestEnv();
  try {
    // 1. Verify custom-wall-art.html serves with existing SEO, Schema.org JSON-LD, navigation, and minimal widget script
    const htmlRes = await fetch(`${env.baseUrl}/custom-wall-art.html`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();

    assert.ok(html.includes('<link rel="canonical" href="https://tallslimcollins.com/custom-wall-art.html">'), 'Canonical SEO tag preserved');
    assert.ok(html.includes('"@type": ["Product", "VisualArtwork"]'), 'Product/VisualArtwork JSON-LD preserved');
    assert.ok(html.includes('href="timeline-dossier.html"'), 'Archive navigation preserved');
    assert.ok(html.includes('src="studio-manager/public/tsc-wall-art-widget.js"'), 'Minimal widget integration present');

    // 2. Verify widget JS serves and includes iPhone mobile touch-target & 16px input rules (prevents iOS Safari auto-zoom)
    const widgetRes = await fetch(`${env.baseUrl}/studio-manager/public/tsc-wall-art-widget.js`);
    assert.equal(widgetRes.status, 200);
    const widgetJs = await widgetRes.text();
    assert.ok(widgetJs.includes('min-height: 44px'), 'iPhone 44px minimum touch target rule present');
    assert.ok(widgetJs.includes('font-size: 16px'), 'iPhone 16px input font-size rule present');
    assert.ok(widgetJs.includes('Studio Works Available for Sale'), 'Division 1 heading present');
    assert.ok(widgetJs.includes('Commissions'), 'Division 2 heading present');

    // 3. Verify sensitive local files are strictly blocked (403 Forbidden)
    assert.equal((await fetch(`${env.baseUrl}/.env`)).status, 403);
    assert.equal((await fetch(`${env.baseUrl}/PRINTIFY_KEY.txt`)).status, 403);
  } finally {
    await env.close();
  }
});

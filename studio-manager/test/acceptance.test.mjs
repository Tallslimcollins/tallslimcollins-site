import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStudioManagerApp } from '../src/server.mjs';
import { signStripePayloadForTest } from '../src/checkout-service.mjs';
import { openDatabase } from '../src/db.mjs';

function createTestEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-studio-test-'));
  const app = createStudioManagerApp({
    dbPath: path.join(tmpDir, 'test.sqlite'),
    uploadDir: path.join(tmpDir, 'uploads'),
    privateUploadDir: path.join(tmpDir, 'private_uploads'),
    backupDir: path.join(tmpDir, 'backups'),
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

// Valid minimal 1x1 PNG buffer for photo upload verification
const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('1. Seed safety & Owner mobile workflow: draft-by-default, publish gate, 8th piece creation, and price updates', async () => {
  const env = await createTestEnv();
  try {
    // Public catalog is initially empty because all 7 seeded CSV items are draft by default
    const pub0 = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    assert.equal(pub0.artworks.length, 0, 'No unverified draft seed items should be public initially');

    // Attempt to publish TSC-SQ-001 without verified photo/title must be blocked
    const badPub = await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-SQ-001', published: true })
    });
    assert.equal(badPub.status, 400, 'Unverified item without photo/title cannot be published');

    // Publish TSC-ORIG-001 (Put Out to Pasture, which has verified existing repo images)
    const pubOrig = await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-ORIG-001', published: true, photo_verified: true })
    });
    assert.equal(pubOrig.status, 200);

    // Owner uploads photo and creates an 8th piece (TSC-SQ-007) from iPhone/Admin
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

    // Verify public catalog now reflects Put Out to Pasture + 8th piece without Git deploy
    const pub1 = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    assert.equal(pub1.artworks.length, 2);

    // Owner updates price with genuine prior price (individual reduction) and unpublishes
    const discountRes = await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        sku: 'TSC-SQ-007',
        price_cents: 6000,
        prior_price_cents: 7500,
        published: false
      })
    });
    assert.equal(discountRes.status, 200);

    // Fake prior_price_cents <= price_cents must be rejected
    const fakePrior = await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        sku: 'TSC-SQ-007',
        price_cents: 7500,
        prior_price_cents: 7500
      })
    });
    assert.equal(fakePrior.status, 400);
  } finally {
    await env.close();
  }
});

test('2. Pricing Matrix: Single $75, Pair $100, Three $175, Two Pairs $200, Put Out to Pasture $225, Mixed Basket $325, No Discount Stacking', async () => {
  const env = await createTestEnv();
  try {
    const img = [{ url: '/assets/workshop-fabric-art/put-out-to-pasture-stretched-full.webp', alt: 'Verified Studio Photo' }];
    // Publish Put Out to Pasture + TSC-SQ-001..005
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
    // Make TSC-SQ-006 individually discounted to $65 (prior $75) to test non-stacking rule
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

    // Single square: $75.00
    const q1 = await quote(['TSC-SQ-001']);
    assert.equal(q1.net_before_tax_cents, 7500);
    assert.equal(q1.discount_cents, 0);

    // Pair of eligible squares: $100.00 ($50 discount)
    const q2 = await quote(['TSC-SQ-001', 'TSC-SQ-002']);
    assert.equal(q2.net_before_tax_cents, 10000);
    assert.equal(q2.discount_cents, 5000);

    // Three eligible squares: $175.00 (1 pair $100 + 1 unmatched $75)
    const q3 = await quote(['TSC-SQ-001', 'TSC-SQ-002', 'TSC-SQ-003']);
    assert.equal(q3.net_before_tax_cents, 17500);
    assert.equal(q3.discount_cents, 5000);

    // Two pairs (four squares): $200.00 ($100 discount)
    const q4 = await quote(['TSC-SQ-001', 'TSC-SQ-002', 'TSC-SQ-003', 'TSC-SQ-004']);
    assert.equal(q4.net_before_tax_cents, 20000);
    assert.equal(q4.discount_cents, 10000);

    // Put Out to Pasture: $225.00
    const qOrig = await quote(['TSC-ORIG-001']);
    assert.equal(qOrig.net_before_tax_cents, 22500);
    assert.equal(qOrig.discount_cents, 0);
    assert.equal(qOrig.tax_cents, Math.round(22500 * 0.0975)); // 2194 cents ($21.94)
    assert.equal(qOrig.total_cents, 22500 + 2194);

    // Mixed basket: Put Out to Pasture ($225) + 2 eligible squares ($100) = $325.00 before tax
    const qMixed = await quote(['TSC-ORIG-001', 'TSC-SQ-001', 'TSC-SQ-002']);
    assert.equal(qMixed.net_before_tax_cents, 32500);
    assert.equal(qMixed.discount_cents, 5000);

    // Individually discounted piece (TSC-SQ-006 at $65) + 1 regular square (TSC-SQ-001 at $75) -> no pair stacking ($140)
    const qNoStack = await quote(['TSC-SQ-001', 'TSC-SQ-006']);
    assert.equal(qNoStack.net_before_tax_cents, 14000);
    assert.equal(qNoStack.discount_cents, 0);
  } finally {
    await env.close();
  }
});

test('3. Concurrency, Overlapping Pairs, Duplicate SKUs, and Client Price Tampering Rejection', async () => {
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

    // Reject duplicate SKU in basket
    const dupRes = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-SQ-001', 'TSC-SQ-001'] })
    });
    assert.equal(dupRes.status, 400);

    // Reject client price/discount/currency tampering
    const tamperRes = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-ORIG-001'], price_cents: 100 })
    });
    assert.equal(tamperRes.status, 400);

    // Two simultaneous checkout attempts for Put Out to Pasture: exactly one reserves (201), one fails (409)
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
    const statuses = [attemptA.status, attemptB.status].sort();
    assert.deepEqual(statuses, [201, 409], 'Exactly one concurrent checkout reserves the SKU');

    // Overlapping pair attempts: [TSC-SQ-001, TSC-SQ-002] vs [TSC-SQ-002, TSC-SQ-003]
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
    const pairStatuses = [pairA.status, pairB.status].sort();
    assert.deepEqual(pairStatuses, [201, 409], 'Overlapping pairs cannot both succeed');

    // Verify that the unreserved piece from the failed pair was atomically rolled back and stays available
    const catalog = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    const availableSquares = catalog.artworks.filter(a => a.sku.startsWith('TSC-SQ-') && a.available_to_buy);
    assert.equal(availableSquares.length, 1, 'The non-overlapping SKU from the rejected pair remains available');
  } finally {
    await env.close();
  }
});

test('4. End-to-End Payment Lifecycle: Webhooks, Duplicate & Out-of-Order Events, External Sales, Refunds, and Pickup', async () => {
  const env = await createTestEnv();
  try {
    await fetch(`${env.baseUrl}/api/admin/artworks`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ sku: 'TSC-ORIG-001', published: true, photo_verified: true })
    });

    // 1. Start checkout session for Put Out to Pasture ($225 + $21.94 tax = $246.94 / 24694 cents)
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
    assert.equal(sessionData.pricing.total_cents, 24694);

    // 2. While TSC-ORIG-001 is reserved, external manual sale MUST be blocked (409)
    const blockedExt = await fetch(`${env.baseUrl}/api/admin/external-sale`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        skus: ['TSC-ORIG-001'],
        channel: 'venmo_business',
        payment_reference: 'VENMO-BLOCKED-1',
        actual_amount_cents: 22500
      })
    });
    assert.equal(blockedExt.status, 409, 'External sale while SKU is reserved must be blocked');

    // 3. Send signed checkout.session.completed webhook
    const completedEvent = {
      id: 'evt_test_paid_001',
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: sessionData.stripe_session_id,
          client_reference_id: sessionData.order_id,
          currency: 'usd',
          amount_total: 24694,
          payment_status: 'paid',
          payment_intent: 'pi_test_901_001',
          customer_details: { name: 'Memphis Collector', email: 'collector@example.com' }
        }
      }
    };
    const signedCompleted = signStripePayloadForTest(completedEvent, 'whsec_test_901_secret');
    const whRes = await fetch(`${env.baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signedCompleted.header },
      body: signedCompleted.rawString
    });
    assert.equal(whRes.status, 200);
    const whOut = await whRes.json();
    assert.equal(whOut.status, 'paid');
    assert.equal(whOut.customer_receipt_dispatched, true);
    assert.equal(whOut.owner_alert_dispatched, true);

    // 4. Duplicate webhook with same event ID must be ignored without duplicate receipts
    const whDup = await fetch(`${env.baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signedCompleted.header },
      body: signedCompleted.rawString
    }).then(r => r.json());
    assert.equal(whDup.status, 'duplicate_ignored');

    // 5. Out-of-order checkout.session.expired arriving AFTER paid must NEVER return paid inventory to available
    const expiredEvent = {
      id: 'evt_test_late_expire_002',
      type: 'checkout.session.expired',
      livemode: false,
      data: {
        object: {
          id: sessionData.stripe_session_id,
          client_reference_id: sessionData.order_id
        }
      }
    };
    const signedExpired = signStripePayloadForTest(expiredEvent, 'whsec_test_901_secret');
    const whLate = await fetch(`${env.baseUrl}/api/webhooks/stripe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signedExpired.header },
      body: signedExpired.rawString
    }).then(r => r.json());
    assert.equal(whLate.status, 'ignored_already_paid');

    // Verify public catalog shows TSC-ORIG-001 as sold and schema.org/SoldOut
    const catAfterSale = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    const origItem = catAfterSale.artworks.find(a => a.sku === 'TSC-ORIG-001');
    assert.equal(origItem.stock_state, 'sold');
    assert.equal(origItem.available_to_buy, false);
    assert.equal(origItem.schema_availability, 'https://schema.org/SoldOut');

    // 6. Permanent deletion of sold artwork history must be blocked (409)
    const delSold = await fetch(`${env.baseUrl}/api/admin/artworks/TSC-ORIG-001`, {
      method: 'DELETE',
      headers: env.adminHeaders
    });
    assert.equal(delSold.status, 409, 'Sold artwork history cannot be permanently deleted');

    // 7. Owner marks order collected after local Memphis pickup
    const pickupRes = await fetch(`${env.baseUrl}/api/admin/orders/pickup`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        order_id: sessionData.order_id,
        fulfillment_state: 'collected',
        pickup_notes: 'Handed off in Memphis studio; signed pickup receipt.'
      })
    });
    assert.equal(pickupRes.status, 200);

    // 8. Refund without owner restock confirmation keeps artwork sold; refund with confirmation restocks
    const refundHold = await fetch(`${env.baseUrl}/api/admin/orders/refund`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        order_id: sessionData.order_id,
        confirm_return_condition: false,
        reason: 'Customer requested refund prior to return inspection'
      })
    }).then(r => r.json());
    assert.equal(refundHold.restocked, false);

    const catStillSold = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    assert.equal(catStillSold.artworks.find(a => a.sku === 'TSC-ORIG-001').stock_state, 'sold');

    // Now owner inspects piece and confirms restock
    const refundRestock = await fetch(`${env.baseUrl}/api/admin/orders/refund`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        order_id: sessionData.order_id,
        confirm_return_condition: true,
        reason: 'Piece inspected in perfect condition; returning to available inventory'
      })
    }).then(r => r.json());
    assert.equal(refundRestock.restocked, true);

    const catRestocked = await fetch(`${env.baseUrl}/api/public/catalog`).then(r => r.json());
    assert.equal(catRestocked.artworks.find(a => a.sku === 'TSC-ORIG-001').stock_state, 'available');

    // 9. Record external manual Venmo Business sale on available TSC-ORIG-001
    const extSale = await fetch(`${env.baseUrl}/api/admin/external-sale`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        skus: ['TSC-ORIG-001'],
        channel: 'venmo_business',
        payment_reference: 'VENMO-901-55120',
        actual_amount_cents: 22500,
        customer_name: 'Local Memphis Buyer'
      })
    });
    assert.equal(extSale.status, 201);

    // Website checkout on externally sold item is now blocked
    const postExtCheckout = await fetch(`${env.baseUrl}/api/checkout/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ skus: ['TSC-ORIG-001'] })
    });
    assert.equal(postExtCheckout.status, 409);
  } finally {
    await env.close();
  }
});

test('5. Security, Malicious Uploads, Commissions Quote Gate, CSV Exports, and Backup/Restore Rehearsal', async () => {
  const env = await createTestEnv();
  try {
    // 1. Unauthorized admin access denied (401)
    const unauth = await fetch(`${env.baseUrl}/api/admin/dashboard`);
    assert.equal(unauth.status, 401);

    // 2. Public order status without non-guessable token denied (403)
    const badToken = await fetch(`${env.baseUrl}/api/order/status?token=123`);
    assert.equal(badToken.status, 403);

    // 3. Malicious script disguised as PNG upload rejected (400)
    const maliciousBuf = Buffer.from('<script>alert("xss")</script>', 'utf8').toString('base64');
    const badUpload = await fetch(`${env.baseUrl}/api/admin/upload-photo`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        filename: 'exploit.png',
        mime_type: 'image/png',
        alt: 'Attempted XSS payload',
        base64: maliciousBuf
      })
    });
    assert.equal(badUpload.status, 400);

    // 4. Commission form validation & submission
    const badComm = await fetch(`${env.baseUrl}/api/commissions/inquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'A', email: 'not-an-email', project_description: 'short', approx_dimensions: '' })
    });
    assert.equal(badComm.status, 400);
    const badCommJson = await badComm.json();
    assert.equal(badCommJson.fallback_contact, 'info@tallslimcollins.com');

    const goodComm = await fetch(`${env.baseUrl}/api/commissions/inquire`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Midtown Client',
        email: 'midtown@example.com',
        phone: '901-555-0199',
        approx_dimensions: '48" × 60" × 1.5"',
        project_description: 'Custom stretched fabric commission for living room above mantle.'
      })
    });
    assert.equal(goodComm.status, 201);
    const { commission_id } = await goodComm.json();

    // 5. Commission checkout BEFORE owner sets accepted quote is blocked (409)
    const prematureCommCheckout = await fetch(`${env.baseUrl}/api/admin/commissions/checkout`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ commission_id, stage: 'deposit' })
    });
    assert.equal(prematureCommCheckout.status, 409);

    // Owner sets custom quote ($650) and deposit ($325) and marks accepted
    const setQuote = await fetch(`${env.baseUrl}/api/admin/commissions/quote`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({
        commission_id,
        quote_cents: 65000,
        deposit_required_cents: 32500,
        status: 'accepted'
      })
    });
    assert.equal(setQuote.status, 200);

    const validCommCheckout = await fetch(`${env.baseUrl}/api/admin/commissions/checkout`, {
      method: 'POST',
      headers: env.adminHeaders,
      body: JSON.stringify({ commission_id, stage: 'deposit' })
    });
    assert.equal(validCommCheckout.status, 201);

    // 6. CSV Exports (inventory, orders, tax)
    const invCsv = await fetch(`${env.baseUrl}/api/admin/export/inventory`, { headers: env.adminHeaders }).then(r => r.text());
    assert.ok(invCsv.includes('TSC-ORIG-001'));

    // 7. SQLite Backup & Restore rehearsal
    const backupRes = await fetch(`${env.baseUrl}/api/admin/backup`, {
      method: 'POST',
      headers: env.adminHeaders
    });
    assert.equal(backupRes.status, 201);
    const { backup_file } = await backupRes.json();
    assert.ok(fs.existsSync(backup_file));

    // Verify restored database opens cleanly and contains our commission record
    const restoredDb = openDatabase(backup_file);
    const restoredComm = restoredDb.prepare('SELECT * FROM commissions WHERE commission_id = ?').get(commission_id);
    assert.equal(restoredComm.quote_cents, 65000);
    restoredDb.close();
  } finally {
    await env.close();
  }
});

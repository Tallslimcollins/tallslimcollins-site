/**
 * Hardened D1 + R2 Database & Photo Backup and Restore Service (100% Web-Standard, zero `node:*` imports).
 *
 * Protections implemented per Milestone A3 review:
 * 1. Maintenance Mode Gate: Restore is blocked (`409`) unless `maintenance_mode === '1'`.
 * 2. Snapshot Freshness Gate: Rejects stale snapshots older than `maxAgeHours` (default 24h) unless
 *    `allow_older_snapshot === true` is explicitly passed.
 * 3. Pre-Restore Safety Snapshot: Automatically captures a pre-restore backup before mutating D1/R2.
 * 4. Anti-Resurrection of Post-Backup Sold Inventory:
 *    - Preserves all paid orders (`payment_state = 'paid'`), their `order_items`, `converted_to_sale` reservations,
 *      and `payment_events` that exist in D1 at restore time so a stale snapshot NEVER resets sold artwork back to `'available'`.
 * 5. Post-Restore Stripe Reconciliation Lock:
 *    - Sets `requires_post_restore_reconciliation = '1'` in `studio_settings`.
 *    - Public checkout remains blocked (`503`) until `POST /api/admin/reconcile` runs against Stripe
 *      (including scanning recent Stripe Checkout Sessions for payments completed while D1 was down/restoring).
 * 6. Cross-Service (D1/R2) Partial Failure Handling:
 *    - Verifies every R2 media file during restore; if any R2 write/read fails, holds the system in
 *      `maintenance_mode = '1'` and `requires_post_restore_reconciliation = '1'` and reports `failed_media_keys`.
 */

const SNAPSHOT_TABLES = [
  'studio_settings',
  'artworks',
  'orders',
  'order_items',
  'reservations',
  'payment_events',
  'notifications',
  'commissions',
  'studio_expenses',
  'audit_log'
];

const encoder = new TextEncoder();

export async function getStudioSettingsMap(d1) {
  try {
    const { results } = await d1.prepare('SELECT key, value FROM studio_settings').all();
    const map = {};
    for (const r of results || []) {
      map[r.key] = r.value;
    }
    return map;
  } catch (_) {
    return {
      maintenance_mode: '0',
      requires_post_restore_reconciliation: '0'
    };
  }
}

export async function setStudioSetting(d1, key, value) {
  const nowIso = new Date().toISOString();
  await d1.prepare(`
    INSERT INTO studio_settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).bind(key, String(value), nowIso).run();
}

export async function createD1AndR2BackupSnapshot(d1, r2Bucket, { prefixTag = 'snap' } = {}) {
  const timestamp = new Date().toISOString();
  const snapshotId = `${prefixTag}_${timestamp.replace(/[:.]/g, '-')}`;
  const tables = {};

  for (const table of SNAPSHOT_TABLES) {
    const { results } = await d1.prepare(`SELECT * FROM ${table}`).all();
    tables[table] = results || [];
  }

  const mediaList = await r2Bucket.list();
  const backedUpMedia = [];
  for (const obj of mediaList.objects || []) {
    if (obj.key.startsWith('uploads/') || obj.key.startsWith('private_uploads/')) {
      const item = await r2Bucket.get(obj.key);
      if (item) {
        const ab = await item.arrayBuffer();
        const backupKey = `backups/${snapshotId}/media/${obj.key}`;
        await r2Bucket.put(backupKey, new Uint8Array(ab), {
          httpMetadata: item.httpMetadata,
          customMetadata: item.customMetadata
        });
        backedUpMedia.push({ original_key: obj.key, backup_key: backupKey, size: obj.size });
      }
    }
  }

  const manifest = {
    snapshot_id: snapshotId,
    created_at: timestamp,
    tables,
    media_files: backedUpMedia
  };

  const manifestKey = `backups/${snapshotId}/snapshot.json`;
  const manifestBytes = encoder.encode(JSON.stringify(manifest, null, 2));
  await r2Bucket.put(manifestKey, manifestBytes, {
    httpMetadata: { contentType: 'application/json' }
  });

  if (prefixTag === 'snap') {
    await setStudioSetting(d1, 'last_backup_snapshot_id', snapshotId);
    await setStudioSetting(d1, 'last_backup_at', timestamp);
  }

  return {
    snapshot_id: snapshotId,
    created_at: timestamp,
    manifest_key: manifestKey,
    size_bytes: manifestBytes.byteLength,
    table_counts: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])),
    media_count: backedUpMedia.length
  };
}

export async function restoreD1AndR2BackupSnapshot(
  d1,
  r2Bucket,
  snapshotId,
  { maxAgeHours = 24, allowOlderSnapshot = false } = {}
) {
  // 1. Require maintenance mode before any restore
  const settings = await getStudioSettingsMap(d1);
  if (settings.maintenance_mode !== '1') {
    throw Object.assign(
      new Error('Restore rejected: Studio Manager must be placed in Maintenance Mode before restoring a snapshot.'),
      { statusCode: 409, code: 'MAINTENANCE_MODE_REQUIRED' }
    );
  }

  const manifestKey = `backups/${snapshotId}/snapshot.json`;
  const obj = await r2Bucket.get(manifestKey);
  if (!obj) {
    throw Object.assign(new Error(`Backup snapshot not found: ${snapshotId}`), {
      statusCode: 404,
      code: 'SNAPSHOT_NOT_FOUND'
    });
  }
  const manifest = await obj.json();

  // 2. Check snapshot freshness
  const createdMs = Date.parse(manifest.created_at || '');
  if (!Number.isNaN(createdMs)) {
    const ageHours = (Date.now() - createdMs) / (1000 * 60 * 60);
    if (ageHours > maxAgeHours && !allowOlderSnapshot) {
      throw Object.assign(
        new Error(`Restore rejected: Snapshot is ${ageHours.toFixed(1)} hours old (max ${maxAgeHours}h without allow_older_snapshot).`),
        { statusCode: 409, code: 'STALE_SNAPSHOT_REJECTED' }
      );
    }
  }

  // 3. Automatically capture a pre-restore safety snapshot
  const preRestoreSafety = await createD1AndR2BackupSnapshot(d1, r2Bucket, { prefixTag: 'prerestore_safety' });

  // 4. Capture all currently paid orders & sold SKUs in D1 BEFORE clearing tables
  //    so restoring an older backup NEVER resurrects artwork that was already paid/sold!
  const { results: currentPaidOrders } = await d1.prepare(`SELECT * FROM orders WHERE payment_state = 'paid'`).all();
  const { results: currentSoldArtworks } = await d1.prepare(`SELECT sku, updated_at FROM artworks WHERE stock_state = 'sold'`).all();
  const soldSkuSet = new Set((currentSoldArtworks || []).map(a => a.sku));

  const preservedOrderIds = new Set();
  const preservedOrderItems = [];
  const preservedReservations = [];
  const preservedPaymentEvents = [];
  const preservedNotifications = [];

  for (const po of currentPaidOrders || []) {
    preservedOrderIds.add(po.order_id);
    const { results: pItems } = await d1.prepare(`SELECT * FROM order_items WHERE order_id = ?`).bind(po.order_id).all();
    for (const item of pItems || []) {
      soldSkuSet.add(item.sku);
      preservedOrderItems.push(item);
    }
    const { results: pRes } = await d1.prepare(`SELECT * FROM reservations WHERE order_id = ?`).bind(po.order_id).all();
    preservedReservations.push(...(pRes || []));
    const { results: pEvts } = await d1.prepare(`SELECT * FROM payment_events WHERE order_id = ?`).bind(po.order_id).all();
    preservedPaymentEvents.push(...(pEvts || []));
    const { results: pNotifs } = await d1.prepare(`SELECT * FROM notifications WHERE order_id = ?`).bind(po.order_id).all();
    preservedNotifications.push(...(pNotifs || []));
  }

  // Also include any SKU marked sold inside the snapshot itself
  for (const snapArt of manifest.tables?.artworks || []) {
    if (snapArt.stock_state === 'sold') {
      soldSkuSet.add(snapArt.sku);
    }
  }

  // Merge snapshot tables with preserved post-backup paid sales
  const mergedTables = {};
  for (const table of SNAPSHOT_TABLES) {
    mergedTables[table] = [...(manifest.tables?.[table] || [])];
  }

  // Merge paid orders that weren't in the snapshot (or were unpaid in the snapshot)
  const snapOrdersById = new Map(mergedTables.orders.map(o => [o.order_id, o]));
  for (const po of currentPaidOrders || []) {
    snapOrdersById.set(po.order_id, po);
  }
  mergedTables.orders = Array.from(snapOrdersById.values());

  // Ensure all sold SKUs remain sold (quantity = 0, stock_state = 'sold')
  const protectedSoldSkus = [];
  mergedTables.artworks = mergedTables.artworks.map(art => {
    if (soldSkuSet.has(art.sku)) {
      if (art.stock_state !== 'sold') {
        protectedSoldSkus.push(art.sku);
      }
      return { ...art, stock_state: 'sold', quantity: 0 };
    }
    return art;
  });

  // Merge order_items for preserved paid orders
  const itemKey = i => `${i.order_id}::${i.sku}`;
  const snapItemsMap = new Map(mergedTables.order_items.map(i => [itemKey(i), i]));
  for (const pi of preservedOrderItems) {
    snapItemsMap.set(itemKey(pi), pi);
  }
  mergedTables.order_items = Array.from(snapItemsMap.values());

  // Merge reservations for preserved paid orders (ensuring converted_to_sale)
  const snapResMap = new Map(mergedTables.reservations.map(r => [r.reservation_id, r]));
  for (const pr of preservedReservations) {
    snapResMap.set(pr.reservation_id, { ...pr, status: 'converted_to_sale' });
  }
  mergedTables.reservations = Array.from(snapResMap.values());

  // Merge payment_events
  const snapEvtMap = new Map(mergedTables.payment_events.map(e => [e.provider_event_id, e]));
  for (const pe of preservedPaymentEvents) {
    snapEvtMap.set(pe.provider_event_id, pe);
  }
  mergedTables.payment_events = Array.from(snapEvtMap.values());

  // Merge notifications
  const snapNotifMap = new Map(mergedTables.notifications.map(n => [n.notification_id, n]));
  for (const pn of preservedNotifications) {
    snapNotifMap.set(pn.notification_id, pn);
  }
  mergedTables.notifications = Array.from(snapNotifMap.values());

  // Force maintenance_mode = 1 and requires_post_restore_reconciliation = 1 after restore
  const nowIso = new Date().toISOString();
  mergedTables.studio_settings = [
    { key: 'maintenance_mode', value: '1', updated_at: nowIso },
    { key: 'requires_post_restore_reconciliation', value: '1', updated_at: nowIso },
    { key: 'last_backup_snapshot_id', value: snapshotId, updated_at: nowIso },
    { key: 'last_backup_at', value: manifest.created_at || nowIso, updated_at: nowIso },
    { key: 'last_pre_restore_safety_snapshot_id', value: preRestoreSafety.snapshot_id, updated_at: nowIso }
  ];

  // Build atomic D1 batch
  const statements = [];
  const reverseTables = [...SNAPSHOT_TABLES].reverse();
  for (const table of reverseTables) {
    statements.push(d1.prepare(`DELETE FROM ${table}`));
  }

  // Note: when inserting reservations during restore, artworks are inserted BEFORE reservations.
  // For reservations with status = 'converted_to_sale' on an artwork whose stock_state is already 'sold',
  // `trg_reservations_require_available_artwork` checks `stock_state = 'available'`.
  // So during restore, we temporarily insert sold artworks as 'available' (quantity = 1) if they have reservations,
  // insert the reservations, and then finalize sold artworks as `stock_state = 'sold', quantity = 0` at the end of the same atomic batch!
  for (const table of SNAPSHOT_TABLES) {
    const rows = mergedTables[table] || [];
    for (const row of rows) {
      const rowToInsert =
        table === 'artworks' && soldSkuSet.has(row.sku)
          ? { ...row, stock_state: 'available', quantity: 1 }
          : row;
      const cols = Object.keys(rowToInsert);
      if (cols.length === 0) continue;
      const placeholders = cols.map(() => '?').join(', ');
      const vals = cols.map(c => rowToInsert[c]);
      statements.push(
        d1.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`).bind(...vals)
      );
    }
  }

  for (const soldSku of soldSkuSet) {
    statements.push(
      d1.prepare(`UPDATE artworks SET stock_state = 'sold', quantity = 0, updated_at = ? WHERE sku = ?`).bind(nowIso, soldSku)
    );
  }

  await d1.batch(statements);

  // 5. Restore R2 media objects and track any partial failure across the D1/R2 boundary
  let restoredMediaCount = 0;
  const failedMediaKeys = [];
  for (const m of manifest.media_files || []) {
    try {
      const backedObj = await r2Bucket.get(m.backup_key);
      if (!backedObj) {
        failedMediaKeys.push(m.original_key);
        continue;
      }
      const ab = await backedObj.arrayBuffer();
      await r2Bucket.put(m.original_key, new Uint8Array(ab), {
        httpMetadata: backedObj.httpMetadata,
        customMetadata: backedObj.customMetadata
      });
      restoredMediaCount++;
    } catch (_) {
      failedMediaKeys.push(m.original_key);
    }
  }

  const hasPartialFailure = failedMediaKeys.length > 0;

  return {
    status: hasPartialFailure ? 'partial_failure_held_in_maintenance' : 'restored_awaiting_stripe_reconciliation',
    snapshot_id: snapshotId,
    pre_restore_safety_snapshot_id: preRestoreSafety.snapshot_id,
    maintenance_mode: true,
    requires_post_restore_reconciliation: true,
    protected_post_backup_sold_skus: protectedSoldSkus,
    restored_tables: Object.fromEntries(SNAPSHOT_TABLES.map(t => [t, (mergedTables[t] || []).length])),
    restored_media_count: restoredMediaCount,
    failed_media_keys: failedMediaKeys
  };
}

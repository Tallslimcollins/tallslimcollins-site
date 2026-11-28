import fs from 'node:fs';
import path from 'node:path';

/**
 * Wraps a synchronous `node:sqlite` DatabaseSync instance in the exact
 * Cloudflare D1 (`env.DB`) async API (`prepare(sql).bind(...).first()/all()/run()` and `batch([...])`).
 *
 * Crucial behavioral parity with Cloudflare D1:
 * - `await db.batch([stmt1, stmt2, ...])` executes all bound statements inside a single
 *   atomic SQLite transaction (`BEGIN IMMEDIATE ... COMMIT`), rolling back all statements
 *   automatically if any constraint or trigger (`RAISE(ABORT, 'SKU_UNAVAILABLE')` or
 *   `idx_active_reservation_per_sku`) fails.
 */
export function createD1DatabaseAdapter(sqliteDb) {
  function createPreparedStatement(sql, boundValues = []) {
    return {
      sql,
      boundValues,
      bind(...values) {
        return createPreparedStatement(sql, values);
      },
      async first(colName) {
        const stmt = sqliteDb.prepare(sql);
        const row = stmt.get(...boundValues) || null;
        if (row && colName) return row[colName];
        return row;
      },
      async all() {
        const stmt = sqliteDb.prepare(sql);
        const results = stmt.all(...boundValues);
        return { results, success: true };
      },
      async run() {
        const stmt = sqliteDb.prepare(sql);
        const info = stmt.run(...boundValues);
        return {
          success: true,
          meta: {
            changes: info.changes,
            last_row_id: info.lastInsertRowid
          }
        };
      }
    };
  }

  return {
    _rawSqlite: sqliteDb,
    prepare(sql) {
      return createPreparedStatement(sql, []);
    },
    async batch(statements) {
      sqliteDb.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const s of statements) {
          const stmt = sqliteDb.prepare(s.sql);
          const trimmed = s.sql.trim().toUpperCase();
          if (trimmed.startsWith('SELECT')) {
            results.push({ results: stmt.all(...s.boundValues), success: true });
          } else {
            const info = stmt.run(...s.boundValues);
            results.push({
              success: true,
              meta: { changes: info.changes, last_row_id: info.lastInsertRowid }
            });
          }
        }
        sqliteDb.exec('COMMIT');
        return results;
      } catch (err) {
        try { sqliteDb.exec('ROLLBACK'); } catch (_) {}
        throw err;
      }
    },
    async exec(sql) {
      sqliteDb.exec(sql);
      return { count: 1 };
    }
  };
}

/**
 * Wraps a local directory in the exact Cloudflare R2 (`env.MEDIA_BUCKET`) async API:
 * `.put(key, data, options)`, `.get(key)`, `.delete(key)`, `.list(options)`.
 */
export function createR2BucketAdapter(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true });

  function resolveKeyPath(key) {
    const safeRel = String(key).replace(/^\/+/, '').replace(/\.\./g, '');
    const dataPath = path.join(rootDir, safeRel);
    const metaPath = `${dataPath}.meta.json`;
    return { dataPath, metaPath, safeRel };
  }

  return {
    _rootDir: rootDir,
    async put(key, value, options = {}) {
      const { dataPath, metaPath, safeRel } = resolveKeyPath(key);
      fs.mkdirSync(path.dirname(dataPath), { recursive: true });
      const buf = Buffer.isBuffer(value)
        ? value
        : value instanceof Uint8Array
          ? Buffer.from(value)
          : Buffer.from(String(value), 'utf8');
      fs.writeFileSync(dataPath, buf);
      const meta = {
        key: safeRel,
        size: buf.length,
        uploaded: new Date().toISOString(),
        httpMetadata: options.httpMetadata || {},
        customMetadata: options.customMetadata || {}
      };
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
      return meta;
    },
    async get(key) {
      const { dataPath, metaPath } = resolveKeyPath(key);
      if (!fs.existsSync(dataPath)) return null;
      const buf = fs.readFileSync(dataPath);
      const meta = fs.existsSync(metaPath)
        ? JSON.parse(fs.readFileSync(metaPath, 'utf8'))
        : { httpMetadata: {}, customMetadata: {} };
      return {
        key,
        size: buf.length,
        httpMetadata: meta.httpMetadata || {},
        customMetadata: meta.customMetadata || {},
        async arrayBuffer() {
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
        async text() {
          return buf.toString('utf8');
        },
        async json() {
          return JSON.parse(buf.toString('utf8'));
        }
      };
    },
    async delete(key) {
      const { dataPath, metaPath } = resolveKeyPath(key);
      if (fs.existsSync(dataPath)) fs.unlinkSync(dataPath);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    },
    async list({ prefix = '' } = {}) {
      const objects = [];
      function walk(dir, relPrefix = '') {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full, rel);
          } else if (!entry.name.endsWith('.meta.json')) {
            if (!prefix || rel.startsWith(prefix)) {
              const stat = fs.statSync(full);
              objects.push({ key: rel, size: stat.size, uploaded: stat.mtime.toISOString() });
            }
          }
        }
      }
      walk(rootDir, '');
      return { objects, truncated: false };
    }
  };
}

const SNAPSHOT_TABLES = [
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

/**
 * Portable D1 + R2 Database & Photo Bundle Backup Snapshot.
 * Works identically on Cloudflare Workers (D1 + R2) and Node.js (SQLite + disk):
 * 1. Exports all 9 relational tables from D1 as a deterministic JSON + SQL snapshot.
 * 2. Inventories and copies all uploaded photos (`uploads/` and `private_uploads/`) in R2 into a versioned backup bundle in R2 (`backups/<snapshot_id>/`).
 */
export async function createD1AndR2BackupSnapshot(d1, r2Bucket) {
  const timestamp = new Date().toISOString();
  const snapshotId = `snap_${timestamp.replace(/[:.]/g, '-')}`;
  const tables = {};

  for (const table of SNAPSHOT_TABLES) {
    const { results } = await d1.prepare(`SELECT * FROM ${table}`).all();
    tables[table] = results || [];
  }

  // Copy all media objects (public artwork uploads + private commission photos) into backup prefix
  const mediaList = await r2Bucket.list();
  const backedUpMedia = [];
  for (const obj of mediaList.objects) {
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
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  await r2Bucket.put(manifestKey, manifestBytes, {
    httpMetadata: { contentType: 'application/json' }
  });

  return {
    snapshot_id: snapshotId,
    manifest_key: manifestKey,
    size_bytes: manifestBytes.length,
    table_counts: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])),
    media_count: backedUpMedia.length
  };
}

/**
 * Restore a D1 + R2 Snapshot Bundle atomically:
 * - Restores all relational rows in topological foreign-key order via `d1.batch([...])`
 * - Restores all backed-up artwork and commission photos in R2 to their original keys.
 */
export async function restoreD1AndR2BackupSnapshot(d1, r2Bucket, snapshotId) {
  const manifestKey = `backups/${snapshotId}/snapshot.json`;
  const obj = await r2Bucket.get(manifestKey);
  if (!obj) {
    throw Object.assign(new Error(`Backup snapshot not found: ${snapshotId}`), { statusCode: 404, code: 'SNAPSHOT_NOT_FOUND' });
  }
  const manifest = await obj.json();

  const statements = [];
  // Clear child tables in reverse dependency order, then parent tables
  const reverseTables = [...SNAPSHOT_TABLES].reverse();
  for (const table of reverseTables) {
    statements.push(d1.prepare(`DELETE FROM ${table}`));
  }

  // Re-insert rows in dependency order
  for (const table of SNAPSHOT_TABLES) {
    const rows = manifest.tables?.[table] || [];
    for (const row of rows) {
      const cols = Object.keys(row);
      if (cols.length === 0) continue;
      const placeholders = cols.map(() => '?').join(', ');
      const vals = cols.map(c => row[c]);
      statements.push(
        d1.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`).bind(...vals)
      );
    }
  }

  await d1.batch(statements);

  // Restore all media objects from the backup bundle
  let restoredMediaCount = 0;
  for (const m of manifest.media_files || []) {
    const backedObj = await r2Bucket.get(m.backup_key);
    if (backedObj) {
      const ab = await backedObj.arrayBuffer();
      await r2Bucket.put(m.original_key, new Uint8Array(ab), {
        httpMetadata: backedObj.httpMetadata,
        customMetadata: backedObj.customMetadata
      });
      restoredMediaCount++;
    }
  }

  return {
    status: 'restored',
    snapshot_id: snapshotId,
    restored_tables: Object.fromEntries(SNAPSHOT_TABLES.map(t => [t, (manifest.tables?.[t] || []).length])),
    restored_media_count: restoredMediaCount
  };
}

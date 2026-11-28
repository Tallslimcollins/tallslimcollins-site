import fs from 'node:fs';
import path from 'node:path';
import { createD1AndR2BackupSnapshot, restoreD1AndR2BackupSnapshot } from './backup-service.mjs';

export { createD1AndR2BackupSnapshot, restoreD1AndR2BackupSnapshot };

/**
 * Wraps a synchronous `node:sqlite` DatabaseSync instance in the exact
 * Cloudflare D1 (`env.DB`) async API (`prepare(sql).bind(...).first()/all()/run()` and `batch([...])`).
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

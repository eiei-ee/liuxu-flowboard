import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { databaseLocation } from './local-settings.mjs';

export function openLocalDB() {
  const location = databaseLocation();
  if (location !== ':memory:') mkdirSync(path.dirname(location), { recursive: true });
  const sqlite = new DatabaseSync(location);
  sqlite.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  return sqlite;
}

export function ensureMemberTables(sqlite) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS local_members(name TEXT PRIMARY KEY, salt TEXT NOT NULL, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS local_managers(
      name TEXT PRIMARY KEY REFERENCES local_members(name) ON DELETE CASCADE ON UPDATE CASCADE
    );
  `);
}

// The shared API uses the same prepared-statement interface on SQLite and D1.
export function d1Adapter(sqlite) {
  class Statement {
    constructor(sql, args = []) { this.sql = sql; this.args = args; }
    bind(...args) { return new Statement(this.sql, args); }
    first(column) {
      const row = sqlite.prepare(this.sql).get(...this.args);
      return column ? row?.[column] ?? null : row ?? null;
    }
    all() {
      const results = sqlite.prepare(this.sql).all(...this.args);
      return { results, success: true };
    }
    run() {
      const result = sqlite.prepare(this.sql).run(...this.args);
      return { success: true, results: [], meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    }
  }
  return {
    prepare: sql => new Statement(sql),
    exec: sql => sqlite.exec(sql),
    batch(statements) {
      // A batch of plain SELECTs pins one WAL snapshot without reserving the writer.
      // Mixed batches and statements with unknown side effects keep write serialization.
      const readOnly = statements.every(statement => /^\s*SELECT\b/i.test(statement.sql));
      sqlite.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
      try {
        const results = statements.map(stmt => /^\s*(SELECT|WITH|PRAGMA)\b/i.test(stmt.sql) ? stmt.all() : stmt.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    }
  };
}

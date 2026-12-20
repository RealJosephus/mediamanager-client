import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema, type SqlRow, type SqlValue } from '../../packages/sqlite-engine/src/index.ts';

export async function libraryDatabase(t: import('node:test').TestContext) {
  const raw = new DatabaseSync(':memory:');
  t.after(() => raw.close());
  const sqlite = {
    exec: (sql: string) => raw.exec(sql),
    query: (sql: string, values: readonly SqlValue[] = []) => raw.prepare(sql).all(...values) as SqlRow[],
    run(sql: string, values: readonly SqlValue[] = []) { raw.prepare(sql).run(...values); },
  };
  await initializeSchema(sqlite, await readFile(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url), 'utf8'));
  return sqlite;
}

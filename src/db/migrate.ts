import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';

try {
  process.loadEnvFile('.env.local');
} catch {
  // Absent on fresh clones and served machines configured via systemd.
}

const path = process.env.YOMU_DB_PATH ?? './yomu.db';
const sqlite = new Database(path);
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('busy_timeout = 5000');
sqlite.pragma('foreign_keys = ON');

migrate(drizzle(sqlite), { migrationsFolder: './drizzle' });
sqlite.close();

console.log(`migrated ${path}`);

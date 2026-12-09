import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const RETENTION_MS = 24 * 60 * 60 * 1000;

export interface VybeBotDedupeStore {
  has(deliveryId: string): boolean | Promise<boolean>;
  complete(deliveryId: string): void | Promise<void>;
}

export function createVybeBotMemoryDedupeStore(): VybeBotDedupeStore {
  const completed = new Map<string, number>();
  return {
    has(deliveryId) {
      const now = Date.now();
      for (const [id, expiresAt] of completed) {
        if (expiresAt > now) break;
        completed.delete(id);
      }
      return (completed.get(deliveryId) ?? 0) > now;
    },
    complete(deliveryId) {
      completed.delete(deliveryId);
      completed.set(deliveryId, Date.now() + RETENTION_MS);
    },
  };
}

export function createVybeBotSqliteDedupeStore(path: string): VybeBotDedupeStore & { close(): void } {
  const database = new DatabaseSync(path);
  try {
    database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS vybebot_completed_deliveries (
        delivery_id TEXT PRIMARY KEY NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS vybebot_completed_expiry ON vybebot_completed_deliveries(expires_at);
    `);
    const exists = database.prepare("SELECT 1 FROM vybebot_completed_deliveries WHERE delivery_id = ? AND expires_at > ?");
    const prune = database.prepare("DELETE FROM vybebot_completed_deliveries WHERE expires_at <= ?");
    const complete = database.prepare("INSERT OR REPLACE INTO vybebot_completed_deliveries VALUES (?, ?)");
    return {
      has: (id) => !!exists.get(id, Date.now()),
      complete(id) {
        const now = Date.now();
        prune.run(now);
        complete.run(id, now + RETENTION_MS);
      },
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

export function createDefaultDedupeStore(): VybeBotDedupeStore {
  const directory = process.env.PERSISTENT_DATA_DIR;
  if (directory) {
    mkdirSync(directory, { recursive: true });
    return createVybeBotSqliteDedupeStore(join(directory, "vybebot-events.sqlite"));
  }
  console.warn("[VybeBot SDK] Event dedupe is in memory. Completed delivery IDs reset when the bot restarts.");
  return createVybeBotMemoryDedupeStore();
}

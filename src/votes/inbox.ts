import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { VoteWebhookError, type VoteEventV1 } from "./protocol.js";

/** Synchronous SQL work only, against this database and inside its transaction. */
export type VoteRewardHandler = (database: DatabaseSync, event: VoteEventV1) => void;
export type VoteInboxResult = "processed" | "duplicate" | "test_recorded";

export class VoteInbox {
  readonly database: DatabaseSync;
  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS vybebot_vote_inbox (
        event_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        vote_id TEXT NOT NULL,
        is_test INTEGER NOT NULL CHECK (is_test IN (0, 1)),
        payload_hash TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        UNIQUE(project_id, vote_id, is_test)
      );
    `);
  }

  process(event: VoteEventV1, reward: VoteRewardHandler): VoteInboxResult {
    // Excluding the transport event ID also deduplicates a reissued event for the same vote.
    const { id: _eventId, ...payload } = event;
    const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.database.prepare(`
        SELECT payload_hash FROM vybebot_vote_inbox
        WHERE event_id = ? OR (project_id = ? AND vote_id = ? AND is_test = ?)
      `).all(event.id, event.data.projectId, event.data.voteId, Number(event.test));
      if (existing.length) {
        if (existing.some((row) => row.payload_hash !== hash)) {
          throw new VoteWebhookError(409, "event_conflict");
        }
        this.database.exec("COMMIT");
        return "duplicate";
      }
      this.database.prepare(`
        INSERT INTO vybebot_vote_inbox(event_id, project_id, vote_id, is_test, payload_hash, processed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(event.id, event.data.projectId, event.data.voteId, Number(event.test), hash, new Date().toISOString());
      if (!event.test) {
        const result: unknown = reward(this.database, event);
        if (result !== undefined) {
          throw new Error("Reward handler must return void and perform synchronous SQL only");
        }
      }
      this.database.exec("COMMIT");
      return event.test ? "test_recorded" : "processed";
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void { this.database.close(); }
}

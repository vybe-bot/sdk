import { createHmac, timingSafeEqual } from "node:crypto";

export const VOTE_WEBHOOK_PATH = "/votes/webhook";
export const VOTE_WEBHOOK_MAX_BYTES = 16 * 1024;
export const VOTE_WEBHOOK_TOLERANCE_SECONDS = 300;

export interface VoteEventV1 {
  id: string;
  type: "vote.accepted";
  version: 1;
  /** Signed tests exercise verification/inbox without invoking the reward. */
  test: boolean;
  occurredAt: string;
  data: {
    voteId: string;
    listingId: string;
    projectId: string;
    bot: { platform: "discord"; id: string };
    voter: { platform: "discord"; id: string };
    context?: { guildId: string };
    nextEligibleAt: string;
  };
}

export class VoteWebhookError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = "VoteWebhookError";
  }
}

function invalid(): never { throw new VoteWebhookError(422, "invalid_event"); }
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !keys.includes(key))) invalid();
  return result;
}
function id(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) invalid();
  return value;
}
function snowflake(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9]{17,20}$/.test(value)) invalid();
  return value;
}
function instant(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) invalid();
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString().replace(".000Z", "Z") !== value.replace(".000Z", "Z")) invalid();
  return new Date(time).toISOString();
}

export function parseVoteEvent(value: unknown): VoteEventV1 {
  const event = object(value, ["id", "type", "version", "test", "occurredAt", "data"]);
  if (event.type !== "vote.accepted" || event.version !== 1 || typeof event.test !== "boolean") invalid();
  const data = object(event.data, ["voteId", "listingId", "projectId", "bot", "voter", "context", "nextEligibleAt"]);
  const bot = object(data.bot, ["platform", "id"]);
  const voter = object(data.voter, ["platform", "id"]);
  if (bot.platform !== "discord" || voter.platform !== "discord") invalid();
  const context = data.context === undefined ? undefined : object(data.context, ["guildId"]);
  const occurredAt = instant(event.occurredAt);
  const nextEligibleAt = instant(data.nextEligibleAt);
  if (Date.parse(nextEligibleAt) <= Date.parse(occurredAt)) invalid();
  return {
    id: id(event.id), type: "vote.accepted", version: 1, test: event.test,
    occurredAt,
    data: {
      voteId: id(data.voteId), listingId: id(data.listingId), projectId: id(data.projectId),
      bot: { platform: "discord", id: snowflake(bot.id) },
      voter: { platform: "discord", id: snowflake(voter.id) },
      ...(context ? { context: { guildId: snowflake(context.guildId) } } : {}),
      nextEligibleAt,
    },
  };
}

export function signVoteBody(secret: string, timestamp: string, rawBody: Buffer): string {
  const hash = createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
  return `v1=${hash}`;
}

export function verifyVoteSignature(options: {
  secret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: Buffer;
  nowSeconds: number;
}): void {
  const { timestamp, signature, rawBody, secret, nowSeconds } = options;
  if (!timestamp || !/^\d{10}$/.test(timestamp) || !signature || !/^v1=[a-f0-9]{64}$/.test(signature) ||
    Math.abs(nowSeconds - Number(timestamp)) > VOTE_WEBHOOK_TOLERANCE_SECONDS) {
    throw new VoteWebhookError(401, "invalid_signature");
  }
  const expected = Buffer.from(signVoteBody(secret, timestamp, rawBody).slice(3), "hex");
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"))) {
    throw new VoteWebhookError(401, "invalid_signature");
  }
}

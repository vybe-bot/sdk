import { createHmac, timingSafeEqual } from "node:crypto";

export const DEFAULT_EVENTS_PATH = "/vybebot/events";
export const MAX_BODY_BYTES = 64 * 1024;
export const SIGNATURE_WINDOW_SECONDS = 300;

export interface EventEnvelope {
  id: string;
  schemaVersion: 1;
  deliveryId: string;
  source: string;
  type: string;
  occurredAt: string;
  data: Record<string, unknown>;
  test?: boolean;
}

interface WatchEvent extends EventEnvelope {
  watchId: string;
  target: { id: string; name: string; url: string; avatarUrl?: string };
  config?: Record<string, unknown>;
}

export interface TwitchStreamOnlineEvent extends WatchEvent {
  source: "twitch";
  type: "stream.online";
  data: {
    startedAt: string;
    url: string;
    title?: string;
    category?: string;
    thumbnailUrl?: string;
  };
}

export interface TwitchStreamOfflineEvent extends WatchEvent {
  source: "twitch";
  type: "stream.offline";
  data: Record<string, unknown>;
}

export interface YouTubeVideoUploadedEvent extends WatchEvent {
  source: "youtube";
  type: "video.uploaded";
  data: {
    videoId: string;
    title: string;
    url: string;
    thumbnailUrl: string | null;
  };
}

export type VybeBotEvent = TwitchStreamOnlineEvent | TwitchStreamOfflineEvent | YouTubeVideoUploadedEvent;

export function signBody(secret: string, timestamp: string, rawBody: Buffer): string {
  return createHmac("sha256", secret).update(timestamp + ".").update(rawBody).digest("hex");
}

export function verifySignature(secret: string, rawBody: Buffer, signature: string | undefined): boolean {
  const match = /^t=(\d{1,15})((?:,v1=[a-f0-9]{64})+)$/.exec(signature ?? "");
  if (!match || Math.abs(Math.floor(Date.now() / 1000) - Number(match[1])) > SIGNATURE_WINDOW_SECONDS) {
    return false;
  }
  const expected = Buffer.from(signBody(secret, match[1], rawBody), "hex");
  return match[2].slice(4).split(",v1=").some((digest) => timingSafeEqual(expected, Buffer.from(digest, "hex")));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isSupportedEvent(source: string, type: string): boolean {
  return (source === "twitch" && (type === "stream.online" || type === "stream.offline")) ||
    (source === "youtube" && type === "video.uploaded");
}

export function isWatchEvent(event: EventEnvelope & Record<string, unknown>): event is VybeBotEvent & Record<string, unknown> {
  const { target, data, config } = event;
  if (typeof event.watchId !== "string" || !event.watchId || !isRecord(target) ||
    typeof target.id !== "string" || typeof target.name !== "string" || typeof target.url !== "string" ||
    (target.avatarUrl !== undefined && typeof target.avatarUrl !== "string") ||
    (config !== undefined && !isRecord(config))) return false;
  if (event.source === "youtube" && event.type === "video.uploaded") {
    return typeof data.videoId === "string" && typeof data.title === "string" && typeof data.url === "string" &&
      (data.thumbnailUrl === null || typeof data.thumbnailUrl === "string");
  }
  if (event.source !== "twitch") return false;
  if (event.type === "stream.offline") return true;
  return event.type === "stream.online" && typeof data.startedAt === "string" && typeof data.url === "string" &&
    [data.title, data.category, data.thumbnailUrl].every((value) => value === undefined || typeof value === "string");
}

import { signBody, type EventEnvelope, type TwitchStreamOnlineEvent } from "../events/protocol.js";

export const eventTypes = {
  twitch: { "stream.online": ["startedAt", "url", "title", "category", "thumbnailUrl"], "stream.offline": [] },
  youtube: { "video.uploaded": ["videoId", "title", "url", "thumbnailUrl"] },
} as const;

export function signEnvelope<T extends EventEnvelope>(event: T, secret: string, timestamp = Math.floor(Date.now() / 1000)) {
  const rawBody = Buffer.from(JSON.stringify(event));
  return {
    rawBody,
    headers: {
      "content-type": "application/json",
      "x-vybebot-signature": "t=" + timestamp + ",v1=" + signBody(secret, String(timestamp), rawBody),
      "x-vybebot-event-id": event.id,
      "x-vybebot-source": event.source,
    },
  };
}

const timestamp = 1795629600;
const secret = "vybebot-test-signing-secret";
const event: TwitchStreamOnlineEvent = {
  id: "evt_example",
  schemaVersion: 1,
  deliveryId: "del_example",
  source: "twitch",
  type: "stream.online",
  occurredAt: "2026-11-25T18:00:00Z",
  watchId: "ew_example",
  target: { id: "12826", name: "examplestreamer", url: "https://twitch.tv/examplestreamer" },
  data: { startedAt: "2026-11-25T18:00:00Z", url: "https://twitch.tv/examplestreamer" },
};
const badDigest = "0".repeat(64);
const verifyEvent: EventEnvelope = { ...event, source: "vybebot", type: "endpoint.verify", data: { challenge: "example-challenge" } };

export const signingVectors = {
  timestamp, secret, event, verifyEvent,
  valid: signEnvelope(event, secret, timestamp),
  invalidSignature: "t=" + timestamp + ",v1=" + badDigest,
  expired: signEnvelope(event, secret, timestamp - 301),
  multipleSignatures: "t=" + timestamp + ",v1=" + badDigest + ",v1=" +
    signBody(secret, String(timestamp), Buffer.from(JSON.stringify(event))),
  oversized: signEnvelope({ ...event, data: { ...event.data, title: "x".repeat(64 * 1024) } }, secret, timestamp),
  verify: signEnvelope(verifyEvent, secret, timestamp),
};


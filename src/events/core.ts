import { createDefaultDedupeStore, type VybeBotDedupeStore } from "./dedupe.js";
import { isRecord, isSupportedEvent, isWatchEvent, MAX_BODY_BYTES, verifySignature, type EventEnvelope, type VybeBotEvent } from "./protocol.js";

type Handler = (event: VybeBotEvent) => unknown;
type HeaderMap = Record<string, string | readonly string[] | undefined>;
type HeadersInput = HeaderMap | Headers;

export interface VybeBotResponse {
  status: number;
  body?: { challenge?: string; error?: string };
}

let ready = false;
const handlers = new Map<string, Handler>();
let dedupe: VybeBotDedupeStore | undefined;
const running = new Set<string>();

export function onVybeBotEvent<
  S extends VybeBotEvent["source"],
  T extends Extract<VybeBotEvent, { source: S }>["type"],
>(source: S, type: T, callback: (event: Extract<VybeBotEvent, { source: S; type: T }>) => unknown): () => void {
  if (!isSupportedEvent(source, type)) throw new Error("Unsupported VybeBot event");
  const key = source + "/" + type;
  if (handlers.has(key)) throw new Error("A handler is already registered for " + source + " / " + type);
  handlers.set(key, callback as Handler);
  return () => {
    if (handlers.get(key) === callback) handlers.delete(key);
  };
}

export function setVybeBotReady(value: boolean): void {
  ready = value;
}

export function setVybeBotDedupeStore(store: VybeBotDedupeStore): void {
  if (running.size) throw new Error("Cannot change dedupe storage while a delivery is running");
  dedupe = store;
}

export function requireSecret(): string {
  const secret = process.env.VYBEBOT_EVENTS_SECRET;
  if (!secret?.trim()) throw new Error("VYBEBOT_EVENTS_SECRET is required to receive VybeBot events");
  return secret;
}

function readHeader(headers: HeadersInput, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const matches = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (matches.length !== 1) return undefined;
  const value = matches[0][1];
  return typeof value === "string" ? value : undefined;
}

function isEnvelope(value: Record<string, unknown>): value is EventEnvelope & Record<string, unknown> {
  return value.schemaVersion === 1 && typeof value.deliveryId === "string" && value.deliveryId.length > 0 &&
    typeof value.source === "string" && typeof value.type === "string" && typeof value.id === "string" &&
    typeof value.occurredAt === "string" && Number.isFinite(Date.parse(value.occurredAt)) && isRecord(value.data) &&
    (value.test === undefined || typeof value.test === "boolean");
}

export async function handleVybeBotRequest({ rawBody, headers }: {
  rawBody: Buffer;
  headers: HeadersInput;
}): Promise<VybeBotResponse> {
  if (rawBody.length > MAX_BODY_BYTES) return { status: 413, body: { error: "payload_too_large" } };
  if (!verifySignature(requireSecret(), rawBody, readHeader(headers, "x-vybebot-signature"))) {
    return { status: 401, body: { error: "invalid_signature" } };
  }

  let event: unknown;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { status: 422, body: { error: "invalid_event" } };
  }
  if (isRecord(event) && typeof event.schemaVersion === "number" && event.schemaVersion !== 1) {
    console.warn("[VybeBot SDK] Ignoring an unsupported event schema version.");
    return { status: 200 };
  }
  if (!isRecord(event) || !isEnvelope(event)) return { status: 422, body: { error: "invalid_event" } };
  if (event.source === "vybebot" && event.type === "endpoint.verify") {
    const { challenge } = event.data;
    return typeof challenge === "string" && challenge.length > 0
      ? { status: 200, body: { challenge } }
      : { status: 422, body: { error: "invalid_event" } };
  }
  if (!isSupportedEvent(event.source, event.type)) return { status: 200 };
  if (!isWatchEvent(event)) return { status: 422, body: { error: "invalid_event" } };
  const callback = handlers.get(event.source + "/" + event.type);
  if (!callback) return ready ? { status: 200 } : { status: 503, body: { error: "not_ready" } };

  const { deliveryId } = event;
  if (running.has(deliveryId)) return { status: 503, body: { error: "delivery_in_progress" } };
  running.add(deliveryId);
  try {
    const store = dedupe ??= createDefaultDedupeStore();
    if (await store.has(deliveryId)) return { status: 200 };
    if (!ready) return { status: 503, body: { error: "not_ready" } };
    await callback(event);
    await store.complete(deliveryId);
    return { status: 200 };
  } catch {
    console.error("[VybeBot SDK] Event processing failed. VybeBot can retry this delivery.");
    return { status: 500, body: { error: "handler_failed" } };
  } finally {
    running.delete(deliveryId);
  }
}

import { setTimeout as sleep } from "node:timers/promises";

type EventTypes = { twitch: "stream.online" | "stream.offline"; youtube: "video.uploaded" };
export type ConnectorId = keyof EventTypes;
export type ConnectorEventType<C extends ConnectorId = ConnectorId> = EventTypes[C];
export type SubscriptionStatus = "pending" | "active" | "failed" | "revoked";

export interface WatchTarget {
  id: string;
  name: string;
  url?: string;
  avatarUrl?: string;
}

export interface RuntimeWatch {
  id: string;
  target: WatchTarget;
  eventType: ConnectorEventType;
  status: "active" | "paused";
  subscriptionStatus: SubscriptionStatus;
}

export interface WatchPage {
  watches: RuntimeWatch[];
  nextCursor: string | null;
}

export interface WatchProvisioning {
  id: string;
  target: WatchTarget;
  eventType: ConnectorEventType;
  status: SubscriptionStatus;
}

export class WatchApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "WatchApiError";
  }
}

function watchEndpoint(connectorId: ConnectorId, watchId?: string) {
  const value = process.env.VYBEBOT_WATCH_API_BASE_URL;
  const token = process.env.VYBEBOT_WATCH_API_TOKEN;
  if (!value || !token) throw new Error("VYBEBOT_WATCH_API_BASE_URL and VYBEBOT_WATCH_API_TOKEN are required for runtime watches");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.pathname !== "/api/runtime/event-connectors" ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("VYBEBOT_WATCH_API_BASE_URL must be an HTTPS URL ending in /api/runtime/event-connectors");
  }
  if (connectorId !== "twitch" && connectorId !== "youtube") throw new Error("Unsupported watch connector");
  url.pathname += "/" + connectorId + "/watches";
  if (watchId !== undefined) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(watchId)) throw new Error("Invalid watch ID");
    url.pathname += "/" + watchId;
  }
  return { url, token };
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

async function requestWatch<T>(
  connectorId: ConnectorId,
  method: "GET" | "POST" | "DELETE",
  options: { body?: object; watchId?: string; cursor?: string; signal?: AbortSignal },
): Promise<T> {
  const { url, token } = watchEndpoint(connectorId, options.watchId);
  if (options.cursor) url.searchParams.set("cursor", options.cursor);
  const headers = new Headers({ authorization: "Bearer " + token, accept: "application/json" });
  if (options.body) headers.set("content-type", "application/json");
  const body = options.body ? JSON.stringify(options.body) : undefined;
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(10_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetch(url, { method, headers, body, signal, redirect: "error" });
    if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;
    const delayHint = retryAfterMs(response.headers.get("retry-after"));
    const retryable = response.status === 429 || response.status >= 500;
    const delay = Math.max(delayHint ?? 0, 250 * 2 ** attempt);
    if (retryable && attempt < 2 && delay <= 5_000) {
      await response.body?.cancel();
      await sleep(delay, undefined, { signal: options.signal });
      continue;
    }
    const error = await response.json().catch(() => null);
    throw new WatchApiError(
      typeof error?.error === "string" ? error.error : "Watch API request failed",
      response.status,
      typeof error?.code === "string" ? error.code : "watch_api_error",
      delayHint,
    );
  }
}

export const watches = {
  add<C extends ConnectorId>(connectorId: C, input: { target: string; eventType: ConnectorEventType<NoInfer<C>>; signal?: AbortSignal }) {
    return requestWatch<WatchProvisioning>(connectorId, "POST", {
      body: { target: input.target, eventType: input.eventType }, signal: input.signal,
    });
  },
  list(connectorId: ConnectorId, options: { cursor?: string; signal?: AbortSignal } = {}) {
    return requestWatch<WatchPage>(connectorId, "GET", options);
  },
  remove(connectorId: ConnectorId, watchId: string, options: { signal?: AbortSignal } = {}) {
    return requestWatch<void>(connectorId, "DELETE", { watchId, signal: options.signal });
  },
};
